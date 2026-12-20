package service

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	resourcesv1 "vantaloom.dev/proto/gen/vantaloom/resources/v1"
	"vantaloom.dev/sdk/go/procstat"
)

func ok(v float64) procstat.Reading { return procstat.Reading{OK: true, Value: v} }

func usage(cpu, mem float64) procstat.ProcessUsage {
	return procstat.ProcessUsage{CPU: ok(cpu), Memory: ok(mem)}
}

type countingMarker struct{ n int }

func (m *countingMarker) Mark() { m.n++ }

func group(id, conv string, kind resourcesv1.ProcessGroupKind, root int32, members ...int32) *resourcesv1.OwnedProcessGroup {
	return &resourcesv1.OwnedProcessGroup{Id: id, ConversationId: conv, Kind: kind, Label: id, RootPid: root, MemberPids: members}
}

const (
	kindAgent    = resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_AGENT
	kindCommand  = resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_COMMAND
	kindTerminal = resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_TERMINAL
	kindService  = resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_SERVICE
)

func TestConversationUsageAddsUpItsAgentCommandsAndTerminals(t *testing.T) {
	clock := t0
	owners := fakeOwners{
		"builtin.acp": {res: &resourcesv1.ListOwnedProcessesResponse{Groups: []*resourcesv1.OwnedProcessGroup{
			group("agent:a", "conv-a", kindAgent, 10, 10, 11),
			group("agent:b", "conv-b", kindAgent, 20),
		}}},
		"builtin.terminal-sessions": {res: &resourcesv1.ListOwnedProcessesResponse{
			Groups: []*resourcesv1.OwnedProcessGroup{
				group("terminal:t1", "conv-a", kindTerminal, 30),
				group("command:s1", "conv-a", kindCommand, 40),
				group("pty-daemon", "", kindService, 50),
			},
			Problems: []string{"1 command(s): their processes could not be listed"},
		}},
		"market.broken": {err: errors.New("boom")},
	}
	sampler := &fakeSampler{at: t0, procs: map[int]procstat.ProcessUsage{
		1: usage(1, 100), 10: usage(10, 1000), 11: usage(5, 500), 20: usage(1, 1),
		30: usage(2, 200), 40: usage(30, 300), 50: usage(1, 50),
	}}
	svc := newTestService(t, owners, sampler, &clock)

	res, err := svc.GetConversationUsage(context.Background(), connect.NewRequest(&resourcesv1.GetConversationUsageRequest{ConversationId: "conv-a"}))
	if err != nil {
		t.Fatal(err)
	}
	m := res.Msg
	if !m.Running || m.NodeId != "local" || m.Total.GetProcessCount() != 4 {
		t.Fatalf("usage = %+v", m)
	}
	if got := m.Total.GetCpuPercent().GetValue(); got != 47 {
		t.Fatalf("total cpu = %v (10 + 5 + 2 + 30)", got)
	}
	if got := m.Total.GetMemoryBytes().GetValue(); got != 2000 {
		t.Fatalf("total memory = %v", got)
	}
	var kinds []resourcesv1.ProcessGroupKind
	for _, g := range m.Groups {
		kinds = append(kinds, g.GetGroup().GetKind())
	}
	if len(kinds) != 3 || kinds[0] != kindAgent || kinds[1] != kindCommand || kinds[2] != kindTerminal {
		t.Fatalf("groups in order agent, command, terminal: %v", kinds)
	}
	// Vantaloom itself: the kernel (1) and the pty daemon (a SERVICE group is one of its roots).
	if got := m.Vantaloom.GetMemoryBytes().GetValue(); got != 150 {
		t.Fatalf("vantaloom memory = %v", got)
	}
	if len(m.Problems) != 2 {
		t.Fatalf("problems = %v", m.Problems)
	}

	idle, err := svc.GetConversationUsage(context.Background(), connect.NewRequest(&resourcesv1.GetConversationUsageRequest{ConversationId: "conv-z"}))
	if err != nil {
		t.Fatal(err)
	}
	if idle.Msg.Running || idle.Msg.Total != nil || len(idle.Msg.Groups) != 0 {
		t.Fatalf("a conversation without processes is not running: %+v", idle.Msg)
	}
	if len(sampler.reqs) != 1 {
		t.Fatalf("both polls within %v share one sample: %d samples", freshFor, len(sampler.reqs))
	}
}

func TestPeaksLastForTheRun(t *testing.T) {
	clock := t0
	owners := fakeOwners{"builtin.acp": {res: &resourcesv1.ListOwnedProcessesResponse{Groups: []*resourcesv1.OwnedProcessGroup{
		group("agent:a", "conv-a", kindAgent, 10),
	}}}}
	sampler := &fakeSampler{at: t0, procs: map[int]procstat.ProcessUsage{10: usage(80, 1000)}}
	svc := newTestService(t, owners, sampler, &clock)
	ask := func() *resourcesv1.GetConversationUsageResponse {
		res, err := svc.GetConversationUsage(context.Background(), connect.NewRequest(&resourcesv1.GetConversationUsageRequest{ConversationId: "conv-a"}))
		if err != nil {
			t.Fatal(err)
		}
		return res.Msg
	}
	ask()
	clock = t0.Add(2 * time.Second)
	sampler.procs = map[int]procstat.ProcessUsage{10: usage(20, 3000)}
	m := ask()
	if m.Total.GetCpuPercent().GetValue() != 20 || m.Peak.GetCpuPercent().GetValue() != 80 || m.Peak.GetMemoryBytes().GetValue() != 3000 {
		t.Fatalf("now %+v, peak %+v", m.Total, m.Peak)
	}
	// The agent stopped: the next run starts its own peaks.
	clock = t0.Add(4 * time.Second)
	sampler.procs = map[int]procstat.ProcessUsage{}
	ask()
	clock = t0.Add(6 * time.Second)
	sampler.procs = map[int]procstat.ProcessUsage{10: usage(5, 10)}
	m = ask()
	if m.Peak.GetCpuPercent().GetValue() != 5 {
		t.Fatalf("peak carried over from the last run: %+v", m.Peak)
	}
}

// L72: the watchdog's own pass samples every time (the insight and the performance history need Vantaloom itself too),
// asking only the running owners.
func TestTheWatchdogPassAlwaysSamplesAndAsksOnlyRunningOwners(t *testing.T) {
	clock := t0
	owner := &fakeOwner{res: &resourcesv1.ListOwnedProcessesResponse{Groups: []*resourcesv1.OwnedProcessGroup{
		group("pty-daemon", "", kindService, 50),
		group("terminal:x", "", kindTerminal, 60),
	}}}
	owners := fakeOwners{"builtin.terminal-sessions": owner}
	sampler := &fakeSampler{at: t0, procs: map[int]procstat.ProcessUsage{50: usage(1, 1), 60: usage(99, 1)}}
	svc := newTestService(t, owners, sampler, &clock)
	if err := svc.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(sampler.reqs) != 1 {
		t.Fatalf("one system sample per pass, got %d", len(sampler.reqs))
	}
	if got := owners.asked(); len(got) != 1 || got[0] {
		t.Fatalf("the pass asks running owners only: %v", got)
	}
	if samples, _ := svc.perf.list(); len(samples) != 1 {
		t.Fatalf("performance history: %d", len(samples))
	}
}

func TestAlertsArePublishedWhenTheyChange(t *testing.T) {
	clock := t0
	owners := fakeOwners{"builtin.terminal-sessions": {res: &resourcesv1.ListOwnedProcessesResponse{Groups: []*resourcesv1.OwnedProcessGroup{
		{Id: "command:s1", ConversationId: "conv-a", Kind: kindCommand, Label: "npm run dev", RootPid: 40, Background: true},
	}}}}
	sampler := &fakeSampler{at: t0, procs: map[int]procstat.ProcessUsage{40: usage(92, 10)}}
	svc := newTestService(t, owners, sampler, &clock)
	marker := &countingMarker{}
	svc.SetMarker(marker)
	set := DefaultSettings
	set.SustainSeconds = 10
	if _, err := svc.UpdateWatchdogSettings(context.Background(), connect.NewRequest(&resourcesv1.UpdateWatchdogSettingsRequest{Settings: set.toProto()})); err != nil {
		t.Fatal(err)
	}
	tick := func(at time.Duration) {
		clock = t0.Add(at)
		sampler.at = clock
		if err := svc.Tick(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	tick(0)
	tick(5 * time.Second)
	if marker.n != 0 {
		t.Fatalf("published before the sustain time: %d", marker.n)
	}
	tick(10 * time.Second)
	tick(15 * time.Second) // same value: no new publish
	if marker.n != 1 {
		t.Fatalf("publishes = %d, want 1", marker.n)
	}
	res, err := svc.GetWatchdogAlerts(context.Background(), connect.NewRequest(&resourcesv1.GetWatchdogAlertsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	alerts := res.Msg.GetAlerts().GetAlerts()
	if len(alerts) != 1 || alerts[0].ConversationId != "conv-a" || alerts[0].Label != "npm run dev" || alerts[0].NodeId != "local" {
		t.Fatalf("alerts = %+v", alerts)
	}
	if !strings.Contains(string(svc.AlertsPayload().(json.RawMessage)), "npm run dev") {
		t.Fatalf("topic payload: %s", svc.AlertsPayload())
	}
	// The command exits: the alert goes at once.
	owners["builtin.terminal-sessions"].res = &resourcesv1.ListOwnedProcessesResponse{}
	tick(20 * time.Second)
	if marker.n != 2 {
		t.Fatalf("publishes = %d, want 2", marker.n)
	}
}

func TestSettingsAreValidatedAndKept(t *testing.T) {
	clock := t0
	svc := newTestService(t, fakeOwners{}, &fakeSampler{}, &clock)
	bad := DefaultSettings
	bad.SampleIntervalSeconds = 1
	_, err := svc.UpdateWatchdogSettings(context.Background(), connect.NewRequest(&resourcesv1.UpdateWatchdogSettingsRequest{Settings: bad.toProto()}))
	if connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("interval under the floor: %v", err)
	}
	good := DefaultSettings
	good.MemoryUnit, good.MemoryValue, good.CPUPercent = memoryUnitMB, 2048, 0
	if _, err := svc.UpdateWatchdogSettings(context.Background(), connect.NewRequest(&resourcesv1.UpdateWatchdogSettingsRequest{Settings: good.toProto()})); err != nil {
		t.Fatal(err)
	}
	got, err := svc.GetWatchdogSettings(context.Background(), connect.NewRequest(&resourcesv1.GetWatchdogSettingsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	s := got.Msg.Settings
	if s.MemoryUnit != resourcesv1.MemoryThresholdUnit_MEMORY_THRESHOLD_UNIT_MEGABYTES || s.MemoryValue != 2048 || s.CpuPercent != 0 {
		t.Fatalf("saved = %+v", s)
	}
	if got.Msg.Defaults.GetCpuPercent() != 50 || got.Msg.TotalMemoryBytes != 8000 {
		t.Fatalf("defaults / total: %+v", got.Msg)
	}
	th := good.thresholds(8000)
	if th.Memory != 2048*1024*1024 || th.CPU != 0 {
		t.Fatalf("thresholds = %+v", th)
	}
	if pct := DefaultSettings.thresholds(8000).Memory; pct != 2000 {
		t.Fatalf("25 %% of 8000 = %v", pct)
	}
	if DefaultSettings.thresholds(0).Memory != 0 {
		t.Fatal("percent of an unknown total is not watched")
	}
}

func TestGetWatchdogSettingsExposesSchedulingPriority(t *testing.T) {
	svc, err := New(Options{
		DataDir:                t.TempDir(),
		Owners:                 fakeOwners{},
		Sampler:                &fakeSampler{},
		SchedulingPriority:     "nice 10",
		SchedulingPriorityNote: "set nice -20: permission denied",
	})
	if err != nil {
		t.Fatal(err)
	}
	res, err := svc.GetWatchdogSettings(context.Background(), connect.NewRequest(&resourcesv1.GetWatchdogSettingsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	if res.Msg.GetSchedulingPriority() != "nice 10" || res.Msg.GetSchedulingPriorityNote() != "set nice -20: permission denied" {
		t.Fatalf("unexpected priority status: %+v", res.Msg)
	}
}
