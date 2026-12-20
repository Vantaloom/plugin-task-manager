package service

import (
	"sort"

	kernelv1 "vantaloom.dev/proto/gen/vantaloom/kernel/v1"
	resourcesv1 "vantaloom.dev/proto/gen/vantaloom/resources/v1"
	"vantaloom.dev/sdk/go/proc"
	"vantaloom.dev/sdk/go/procstat"
)

// The task manager's process list (L72): a pass turned into rows — one per conversation (its agent, commands and
// terminals below it), one for the user's own terminals, one for Vantaloom itself (the kernel, every running plugin
// process, the pty daemon, Chromium, the MCP servers). Each row carries what may be done with it; the boundaries live
// here: the kernel can never be ended, an agent (and its conversation) is stopped through its session, only commands,
// terminals and plugin processes are ended.

const (
	vantaloomKey     = "vantaloom"
	userTerminalsKey = "terminals"
	kernelKey        = "kernel"
)

func conversationKey(id string) string { return "conversation:" + id }

func groupRowKind(k resourcesv1.ProcessGroupKind) resourcesv1.TaskRowKind {
	switch k {
	case resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_AGENT:
		return resourcesv1.TaskRowKind_TASK_ROW_KIND_AGENT
	case resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_COMMAND:
		return resourcesv1.TaskRowKind_TASK_ROW_KIND_COMMAND
	case resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_TERMINAL:
		return resourcesv1.TaskRowKind_TASK_ROW_KIND_TERMINAL
	case resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_BROWSER:
		return resourcesv1.TaskRowKind_TASK_ROW_KIND_BROWSER
	case resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_MCP_SERVER:
		return resourcesv1.TaskRowKind_TASK_ROW_KIND_MCP_SERVER
	}
	return resourcesv1.TaskRowKind_TASK_ROW_KIND_SERVICE
}

// actionsFor is what a row of a kind allows.
func actionsFor(kind resourcesv1.TaskRowKind) []resourcesv1.TaskAction {
	A := func(a ...resourcesv1.TaskAction) []resourcesv1.TaskAction { return a }
	switch kind {
	case resourcesv1.TaskRowKind_TASK_ROW_KIND_CONVERSATION:
		return A(resourcesv1.TaskAction_TASK_ACTION_STOP_SESSION)
	case resourcesv1.TaskRowKind_TASK_ROW_KIND_AGENT:
		return A(resourcesv1.TaskAction_TASK_ACTION_STOP_SESSION, resourcesv1.TaskAction_TASK_ACTION_SET_PRIORITY)
	case resourcesv1.TaskRowKind_TASK_ROW_KIND_COMMAND, resourcesv1.TaskRowKind_TASK_ROW_KIND_TERMINAL:
		return A(resourcesv1.TaskAction_TASK_ACTION_END_TASK, resourcesv1.TaskAction_TASK_ACTION_SET_PRIORITY)
	case resourcesv1.TaskRowKind_TASK_ROW_KIND_VANTALOOM, resourcesv1.TaskRowKind_TASK_ROW_KIND_KERNEL:
		return A(resourcesv1.TaskAction_TASK_ACTION_RELEASE_MEMORY)
	case resourcesv1.TaskRowKind_TASK_ROW_KIND_PLUGIN:
		return A(resourcesv1.TaskAction_TASK_ACTION_END_TASK, resourcesv1.TaskAction_TASK_ACTION_RELEASE_MEMORY,
			resourcesv1.TaskAction_TASK_ACTION_SET_PRIORITY, resourcesv1.TaskAction_TASK_ACTION_SLEEP_PLUGIN,
			resourcesv1.TaskAction_TASK_ACTION_RESTART_PLUGIN, resourcesv1.TaskAction_TASK_ACTION_TUNE_GC)
	case resourcesv1.TaskRowKind_TASK_ROW_KIND_BROWSER:
		return A(resourcesv1.TaskAction_TASK_ACTION_RELEASE_MEMORY, resourcesv1.TaskAction_TASK_ACTION_SET_PRIORITY)
	case resourcesv1.TaskRowKind_TASK_ROW_KIND_SERVICE, resourcesv1.TaskRowKind_TASK_ROW_KIND_MCP_SERVER:
		return A(resourcesv1.TaskAction_TASK_ACTION_SET_PRIORITY)
	}
	return nil
}

func allows(row *resourcesv1.TaskRow, a resourcesv1.TaskAction) bool {
	for _, x := range row.GetActions() {
		if x == a {
			return true
		}
	}
	return false
}

func int32s(v []int) []int32 {
	out := make([]int32, len(v))
	for i, n := range v {
		out[i] = int32(n)
	}
	return out
}

// buildRows turns a sampled pass into the process list: header rows first in each section, their children after,
// sections in the order conversations (by id), user terminals, Vantaloom itself.
func buildRows(snap *snapshot) []*resourcesv1.TaskRow {
	if snap.result == nil {
		return nil
	}
	res := snap.result
	byConv := map[string][]ownedGroup{}
	var convIDs []string
	var userTerminals, services []ownedGroup
	for _, g := range snap.groups {
		if res.Groups[g.key].Usage.Processes == 0 {
			continue
		}
		switch {
		case g.tier() == tierService:
			services = append(services, g)
		case g.group.GetConversationId() != "":
			c := g.group.GetConversationId()
			if _, ok := byConv[c]; !ok {
				convIDs = append(convIDs, c)
			}
			byConv[c] = append(byConv[c], g)
		default:
			userTerminals = append(userTerminals, g)
		}
	}
	sort.Strings(convIDs)

	groupRow := func(g ownedGroup, header string) *resourcesv1.TaskRow {
		kind := groupRowKind(g.group.GetKind())
		grp := res.Groups[g.key]
		return &resourcesv1.TaskRow{
			Key:            g.key,
			Kind:           kind,
			Label:          g.group.GetLabel(),
			GroupKey:       header,
			ConversationId: g.group.GetConversationId(),
			PluginId:       g.plugin,
			Background:     g.group.GetBackground(),
			RootPid:        g.group.GetRootPid(),
			Pids:           int32s(grp.PIDs),
			Usage:          usageProto(grp.Usage),
			Actions:        actionsFor(kind),
		}
	}
	sortGroups := func(gs []ownedGroup) {
		sort.SliceStable(gs, func(i, j int) bool {
			a, b := kindOrder(gs[i].group.GetKind()), kindOrder(gs[j].group.GetKind())
			if a != b {
				return a < b
			}
			return gs[i].key < gs[j].key
		})
	}

	var out []*resourcesv1.TaskRow
	for _, c := range convIDs {
		gs := byConv[c]
		sortGroups(gs)
		keys := make([]string, 0, len(gs))
		for _, g := range gs {
			keys = append(keys, g.key)
		}
		header := &resourcesv1.TaskRow{
			Key:            conversationKey(c),
			Kind:           resourcesv1.TaskRowKind_TASK_ROW_KIND_CONVERSATION,
			ConversationId: c,
			Usage:          usageProto(res.Union(keys...)),
		}
		for _, g := range gs {
			if g.group.GetKind() == resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_AGENT {
				header.Actions = actionsFor(header.Kind)
				break
			}
		}
		out = append(out, header)
		for _, g := range gs {
			out = append(out, groupRow(g, header.Key))
		}
	}

	if len(userTerminals) > 0 {
		sortGroups(userTerminals)
		keys := make([]string, 0, len(userTerminals))
		for _, g := range userTerminals {
			keys = append(keys, g.key)
		}
		out = append(out, &resourcesv1.TaskRow{
			Key: userTerminalsKey, Kind: resourcesv1.TaskRowKind_TASK_ROW_KIND_USER_TERMINALS, Usage: usageProto(res.Union(keys...)),
		})
		for _, g := range userTerminals {
			out = append(out, groupRow(g, userTerminalsKey))
		}
	}

	out = append(out, &resourcesv1.TaskRow{
		Key: vantaloomKey, Kind: resourcesv1.TaskRowKind_TASK_ROW_KIND_VANTALOOM, Usage: usageProto(vantaloomUsage(snap)),
		Actions: actionsFor(resourcesv1.TaskRowKind_TASK_ROW_KIND_VANTALOOM),
	})
	kernelLabel := ""
	if p, ok := res.Processes[snap.kernelPID]; ok {
		kernelLabel = p.Name
	}
	kernelRoot := int32(snap.kernelPID)
	out = append(out, &resourcesv1.TaskRow{
		Key: kernelKey, Kind: resourcesv1.TaskRowKind_TASK_ROW_KIND_KERNEL, Label: kernelLabel, GroupKey: vantaloomKey,
		RootPid: kernelRoot, Pids: int32s(res.SelfPIDs), Usage: usageProto(res.Aggregate(res.SelfPIDs)),
		Actions: actionsFor(resourcesv1.TaskRowKind_TASK_ROW_KIND_KERNEL),
	})
	plugins := append([]*kernelv1.PluginProcess(nil), snap.plugins...)
	sort.Slice(plugins, func(i, j int) bool { return plugins[i].GetPluginId() < plugins[j].GetPluginId() })
	for _, p := range plugins {
		if p.GetPid() <= 0 {
			continue
		}
		grp := res.Groups[pluginKey(p.GetPluginId())]
		label := p.GetName()
		if label == "" {
			label = p.GetPluginId()
		}
		out = append(out, &resourcesv1.TaskRow{
			Key: pluginKey(p.GetPluginId()), Kind: resourcesv1.TaskRowKind_TASK_ROW_KIND_PLUGIN, Label: label,
			GroupKey: vantaloomKey, PluginId: p.GetPluginId(), RootPid: p.GetPid(), Pids: int32s(grp.PIDs),
			Usage: usageProto(grp.Usage), Actions: actionsFor(resourcesv1.TaskRowKind_TASK_ROW_KIND_PLUGIN),
			PluginState: p.GetRuntimeState(),
		})
	}
	sort.SliceStable(services, func(i, j int) bool { return services[i].key < services[j].key })
	for _, g := range services {
		out = append(out, groupRow(g, vantaloomKey))
	}
	return out
}

// leafRows are the rows that stand for processes (not section headers).
func leafRows(rows []*resourcesv1.TaskRow) []*resourcesv1.TaskRow {
	out := rows[:0:0]
	for _, r := range rows {
		switch r.GetKind() {
		case resourcesv1.TaskRowKind_TASK_ROW_KIND_CONVERSATION, resourcesv1.TaskRowKind_TASK_ROW_KIND_USER_TERMINALS,
			resourcesv1.TaskRowKind_TASK_ROW_KIND_VANTALOOM:
			continue
		}
		out = append(out, r)
	}
	return out
}

func findRow(rows []*resourcesv1.TaskRow, key string) *resourcesv1.TaskRow {
	for _, r := range rows {
		if r.GetKey() == key {
			return r
		}
	}
	return nil
}

var priorityProtos = map[proc.Priority]resourcesv1.ProcessPriority{
	proc.PriorityNormal:      resourcesv1.ProcessPriority_PROCESS_PRIORITY_NORMAL,
	proc.PriorityBelowNormal: resourcesv1.ProcessPriority_PROCESS_PRIORITY_BELOW_NORMAL,
	proc.PriorityIdle:        resourcesv1.ProcessPriority_PROCESS_PRIORITY_IDLE,
	proc.PriorityAboveNormal: resourcesv1.ProcessPriority_PROCESS_PRIORITY_ABOVE_NORMAL,
	proc.PriorityHigh:        resourcesv1.ProcessPriority_PROCESS_PRIORITY_HIGH,
	proc.PriorityRealtime:    resourcesv1.ProcessPriority_PROCESS_PRIORITY_REALTIME,
}

func priorityProto(p proc.Priority) resourcesv1.ProcessPriority { return priorityProtos[p] }

// processInfos are the processes of the rows (Details page): who each is, its readings, its priority and, when asked,
// its command line.
func (s *Service) processInfos(snap *snapshot, rows []*resourcesv1.TaskRow, withCommandLines bool) []*resourcesv1.ProcessInfo {
	res := snap.result
	var out []*resourcesv1.ProcessInfo
	starts := map[int]int64{}
	for _, r := range leafRows(rows) {
		for _, pid32 := range r.GetPids() {
			pid := int(pid32)
			p, ok := res.Processes[pid]
			if !ok {
				continue
			}
			info := &resourcesv1.ProcessInfo{
				Pid:       pid32,
				ParentPid: int32(p.PPID),
				Name:      p.Name,
				RowKey:    r.GetKey(),
				Usage:     usageProto(res.Aggregate([]int{pid})),
			}
			if !p.Start.IsZero() {
				info.StartedAtUnixMs = p.Start.UnixMilli()
			}
			if prio, err := s.prio.Get(pid); err == nil {
				info.Priority = priorityProto(prio)
			}
			starts[pid] = p.StartKey
			out = append(out, info)
		}
	}
	if withCommandLines && len(starts) > 0 {
		lines := s.sampler.CommandLines(starts)
		for _, info := range out {
			cl := lines[int(info.GetPid())]
			info.CommandLine, info.CommandLineProblem = cl.Text, cl.Problem
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].GetPid() < out[j].GetPid() })
	return out
}

// memoryOf is a row's private memory as a reading (before / after accounting).
func memoryOf(row *resourcesv1.TaskRow) procstat.Reading {
	m := row.GetUsage().GetMemoryBytes()
	if m == nil || !m.GetAvailable() {
		return procstat.Reading{Reason: m.GetReason()}
	}
	return procstat.Reading{OK: true, Value: m.GetValue()}
}
