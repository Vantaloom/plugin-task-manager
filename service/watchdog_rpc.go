package service

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"

	"connectrpc.com/connect"

	resourcesv1 "vantaloom.dev/proto/gen/vantaloom/resources/v1"
	"vantaloom.dev/sdk/go/procstat"
)

func (s *Service) GetConversationUsage(ctx context.Context, req *connect.Request[resourcesv1.GetConversationUsageRequest]) (*connect.Response[resourcesv1.GetConversationUsageResponse], error) {
	conv := strings.TrimSpace(req.Msg.GetConversationId())
	if conv == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("conversation id required"))
	}
	var out *resourcesv1.GetConversationUsageResponse
	if err := s.withLatest(ctx, func(snap *snapshot) { out = s.conversationUsage(snap, conv) }); err != nil {
		return nil, connect.NewError(connect.CodeUnavailable, err)
	}
	return connect.NewResponse(out), nil
}

// kindOrder puts the agent first, then commands, then terminals.
func kindOrder(k resourcesv1.ProcessGroupKind) int {
	switch k {
	case resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_AGENT:
		return 0
	case resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_COMMAND:
		return 1
	default:
		return 2
	}
}

// vantaloomUsage is Vantaloom itself: the kernel, the plugin processes and the resident services together.
func vantaloomUsage(snap *snapshot) procstat.Usage {
	var keys []string
	for _, g := range snap.groups {
		if g.tier() == tierService {
			keys = append(keys, g.key)
		}
	}
	for _, p := range snap.plugins {
		if p.GetPid() > 0 {
			keys = append(keys, pluginKey(p.GetPluginId()))
		}
	}
	pids := append([]int(nil), snap.result.SelfPIDs...)
	seen := map[int]bool{}
	for _, pid := range pids {
		seen[pid] = true
	}
	for _, k := range keys {
		for _, pid := range snap.result.Groups[k].PIDs {
			if !seen[pid] {
				seen[pid] = true
				pids = append(pids, pid)
			}
		}
	}
	return snap.result.Aggregate(pids)
}

// conversationUsage is one conversation's part of a pass. collectMu is held (peaks).
func (s *Service) conversationUsage(snap *snapshot, conv string) *resourcesv1.GetConversationUsageResponse {
	out := &resourcesv1.GetConversationUsageResponse{
		NodeId:          s.effectiveNodeID(),
		ConversationId:  conv,
		Vantaloom:       usageProto(vantaloomUsage(snap)),
		SampledAtUnixMs: snap.at.UnixMilli(),
		Problems:        append([]string(nil), snap.problems...),
	}
	var mine []ownedGroup
	for _, g := range snap.groups {
		if g.group.GetConversationId() == conv && g.tier() == tierConversation && snap.result.Groups[g.key].Usage.Processes > 0 {
			mine = append(mine, g)
		}
	}
	sort.SliceStable(mine, func(i, j int) bool {
		a, b := kindOrder(mine[i].group.GetKind()), kindOrder(mine[j].group.GetKind())
		if a != b {
			return a < b
		}
		return mine[i].key < mine[j].key
	})
	keys := make([]string, 0, len(mine))
	for _, g := range mine {
		keys = append(keys, g.key)
		u := snap.result.Groups[g.key].Usage
		out.Groups = append(out.Groups, &resourcesv1.GroupUsage{
			Group: g.group,
			Usage: usageProto(u),
			Peak:  s.peaks[g.key].proto(u),
		})
	}
	if len(keys) > 0 {
		total := snap.result.Union(keys...)
		out.Running = total.Processes > 0
		out.Total = usageProto(total)
		out.Peak = s.peaks["conversation:"+conv].proto(total)
	}
	return out
}

func (s *Service) GetWatchdogAlerts(context.Context, *connect.Request[resourcesv1.GetWatchdogAlertsRequest]) (*connect.Response[resourcesv1.GetWatchdogAlertsResponse], error) {
	s.mu.Lock()
	alerts := s.alerts.CloneVT()
	s.mu.Unlock()
	return connect.NewResponse(&resourcesv1.GetWatchdogAlertsResponse{Alerts: alerts}), nil
}

func (s *Service) GetWatchdogSettings(context.Context, *connect.Request[resourcesv1.GetWatchdogSettingsRequest]) (*connect.Response[resourcesv1.GetWatchdogSettingsResponse], error) {
	cur, _ := s.settings.Get()
	total, _ := s.sampler.TotalMemory()
	return connect.NewResponse(&resourcesv1.GetWatchdogSettingsResponse{
		Settings:               cur.toProto(),
		Defaults:               DefaultSettings.toProto(),
		TotalMemoryBytes:       total,
		SchedulingPriority:     s.schedulingPriority,
		SchedulingPriorityNote: s.schedulingPriorityNote,
	}), nil
}

func (s *Service) UpdateWatchdogSettings(_ context.Context, req *connect.Request[resourcesv1.UpdateWatchdogSettingsRequest]) (*connect.Response[resourcesv1.UpdateWatchdogSettingsResponse], error) {
	next, err := settingsFromProto(req.Msg.GetSettings())
	if err != nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, err)
	}
	saved, _, err := s.settings.Update(0, func(Settings) (Settings, error) { return next, nil })
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	select {
	case s.wake <- struct{}{}:
	default:
	}
	return connect.NewResponse(&resourcesv1.UpdateWatchdogSettingsResponse{Settings: saved.toProto()}), nil
}

func readingProto(r procstat.Reading) *resourcesv1.Reading {
	if !r.OK {
		return &resourcesv1.Reading{Reason: r.Reason}
	}
	return &resourcesv1.Reading{Available: true, Value: r.Value}
}

func usageProto(u procstat.Usage) *resourcesv1.ResourceUsage {
	return &resourcesv1.ResourceUsage{
		CpuPercent:            readingProto(u.CPU),
		MemoryBytes:           readingProto(u.Memory),
		GpuPercent:            readingProto(u.GPU),
		ProcessCount:          uint32(u.Processes),
		DiskBytesPerSecond:    readingProto(u.Disk),
		NetworkBytesPerSecond: readingProto(u.Network),
	}
}

type peak struct {
	cpu, memory, gpu procstat.Reading
}

func higher(prev, cur procstat.Reading) procstat.Reading {
	if !cur.OK || (prev.OK && prev.Value >= cur.Value) {
		return prev
	}
	return cur
}

func (p *peak) with(u procstat.Usage) *peak {
	next := &peak{}
	if p != nil {
		*next = *p
	}
	next.cpu = higher(next.cpu, u.CPU)
	next.memory = higher(next.memory, u.Memory)
	next.gpu = higher(next.gpu, u.GPU)
	return next
}

func (p *peak) proto(cur procstat.Usage) *resourcesv1.ResourceUsage {
	if p == nil {
		p = &peak{}
	}
	pick := func(peak, now procstat.Reading) procstat.Reading {
		if peak.OK {
			return peak
		}
		return procstat.Reading{Reason: now.Reason}
	}
	return usageProto(procstat.Usage{
		CPU:       pick(p.cpu, cur.CPU),
		Memory:    pick(p.memory, cur.Memory),
		GPU:       pick(p.gpu, cur.GPU),
		Disk:      cur.Disk,
		Network:   cur.Network,
		Processes: cur.Processes,
	})
}

// updatePeaks folds a sample into the per-run peaks (per group and per conversation); a group or conversation without
// processes starts over.
func (s *Service) updatePeaks(snap *snapshot) {
	next := map[string]*peak{}
	byConv := map[string][]string{}
	for _, g := range snap.groups {
		u := snap.result.Groups[g.key].Usage
		if u.Processes == 0 {
			continue
		}
		next[g.key] = s.peaks[g.key].with(u)
		if c := g.group.GetConversationId(); c != "" {
			byConv[c] = append(byConv[c], g.key)
		}
	}
	for conv, keys := range byConv {
		k := "conversation:" + conv
		next[k] = s.peaks[k].with(snap.result.Union(keys...))
	}
	s.peaks = next
}

// evaluate runs the watchdog over a pass and publishes when the alerts changed.
func (s *Service) evaluate(snap *snapshot, th Thresholds) {
	var watched []Watched
	if snap.result != nil {
		for _, g := range snap.groups {
			if g.group.GetConversationId() == "" || g.tier() != tierConversation {
				continue // nowhere to show it
			}
			u := snap.result.Groups[g.key].Usage
			if u.Processes == 0 {
				continue
			}
			watched = append(watched, Watched{
				Key:            g.key,
				ConversationID: g.group.GetConversationId(),
				GroupID:        g.key,
				Kind:           g.group.GetKind(),
				Label:          g.group.GetLabel(),
				Background:     g.group.GetBackground(),
				Usage:          u,
			})
		}
	}

	s.mu.Lock()
	list := s.watchdog.Observe(snap.at, watched, th)
	sig := alertSignature(list)
	changed := sig != s.signature
	if changed {
		nID := s.effectiveNodeID()
		s.signature = sig
		s.alerts = &resourcesv1.WatchdogAlerts{NodeId: nID, Alerts: list, UpdatedAtUnixMs: snap.at.UnixMilli()}
		for _, a := range list {
			a.NodeId = nID
		}
	}
	marker := s.marker
	s.mu.Unlock()
	if changed && marker != nil {
		marker.Mark()
	}
}

// alertSignature changes when an alert comes or goes or its shown value changes (whole percent, whole MB).
func alertSignature(list []*resourcesv1.WatchdogAlert) string {
	var b strings.Builder
	for _, a := range list {
		v := a.GetValue()
		if a.GetMetric() == resourcesv1.ResourceMetric_RESOURCE_METRIC_MEMORY {
			v /= 1024 * 1024
		}
		fmt.Fprintf(&b, "%s|%s|%d|%.0f;", a.GetConversationId(), a.GetGroupId(), a.GetMetric(), v)
	}
	return b.String()
}
