package service

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	kernelv1 "vantaloom.dev/proto/gen/vantaloom/kernel/v1"
	resourcesv1 "vantaloom.dev/proto/gen/vantaloom/resources/v1"
	runtimev1 "vantaloom.dev/proto/gen/vantaloom/runtime/v1"
	"vantaloom.dev/sdk/go/proc"
	"vantaloom.dev/sdk/go/procstat"
)

const (
	kindBrowser = resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_BROWSER
	kindMCP     = resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_MCP_SERVER
	selfID      = "builtin.task-manager"
)

type fixture struct {
	svc     *Service
	owners  fakeOwners
	sampler *fakeSampler
	kernel  *fakeKernel
	prio    *fakePriorities
	clock   *time.Time
}

func named(name string, cpu, mem float64) procstat.ProcessUsage {
	u := usage(cpu, mem)
	u.Name, u.StartKey, u.Start = name, int64(len(name)), t0.Add(-time.Hour)
	return u
}

// newFixture: conversation a (agent 10 + its child 11, an ACP terminal command 12, a vantaloom_exec command 40),
// conversation b (a terminal 61), a user terminal 60, the pty daemon 50, Chromium 70, an MCP server 80, the kernel 1
// and four running plugin processes (5–8; core.settings sleeps).
func newFixture(t *testing.T) *fixture {
	t.Helper()
	clock := t0
	owners := fakeOwners{
		"builtin.acp-host": {res: &resourcesv1.ListOwnedProcessesResponse{Groups: []*resourcesv1.OwnedProcessGroup{
			group("agent:conv-a", "conv-a", kindAgent, 10, 10, 11),
			group("acp-terminal:s9", "conv-a", kindCommand, 12),
		}}},
		"builtin.terminal-sessions": {res: &resourcesv1.ListOwnedProcessesResponse{Groups: []*resourcesv1.OwnedProcessGroup{
			group("command:s1", "conv-a", kindCommand, 40),
			group("terminal:t1@conv-b", "conv-b", kindTerminal, 61),
			group("terminal:t3", "", kindTerminal, 60),
			group("pty-daemon", "", kindService, 50),
		}}},
		"builtin.browser-sessions": {res: &resourcesv1.ListOwnedProcessesResponse{Groups: []*resourcesv1.OwnedProcessGroup{
			group("chromium", "", kindBrowser, 70),
		}}},
		"builtin.agent-mcp": {res: &resourcesv1.ListOwnedProcessesResponse{Groups: []*resourcesv1.OwnedProcessGroup{
			group("mcp:files", "", kindMCP, 80),
		}}},
	}
	sampler := &fakeSampler{at: t0, procs: map[int]procstat.ProcessUsage{
		1: named("vantaloom-kernel.exe", 1, 100), 5: named("acp-host.exe", 2, 1000), 6: named("terminal.exe", 1, 600),
		7: named("browser.exe", 1, 700), 8: named("task-manager.exe", 1, 200),
		10: named("claude.exe", 40, 4000), 11: named("node.exe", 5, 500), 12: named("bash.exe", 1, 10), 40: named("npm.exe", 30, 300),
		50: named("vantaloom-pty.exe", 1, 50), 60: named("pwsh.exe", 1, 60), 61: named("bash.exe", 1, 61),
		70: named("chrome.exe", 3, 5000), 80: named("mcp-files.exe", 1, 80),
	}, cmdLines: map[int]string{10: "claude --acp"}}
	plugin := func(id, name string, pid int32) *kernelv1.PluginProcess {
		state := kernelv1.PluginRuntimeState_PLUGIN_RUNTIME_STATE_ACTIVE
		if pid == 0 {
			state = kernelv1.PluginRuntimeState_PLUGIN_RUNTIME_STATE_SLEEPING
		}
		return &kernelv1.PluginProcess{PluginId: id, Name: name, Pid: pid, HasBackend: true, Enabled: true, RuntimeState: state}
	}
	gc200, limit := int32(200), int64(512<<20)
	defGC, defLimit := int32(100), int64(0)
	kernel := &fakeKernel{
		plugins: []*kernelv1.PluginProcess{
			plugin("builtin.acp-host", "智能体宿主", 5), plugin("builtin.terminal-sessions", "终端", 6),
			plugin("builtin.browser-sessions", "浏览器会话", 7), plugin(selfID, "任务管理器", 8), plugin("core.settings", "设置", 0),
		},
		gc: &kernelv1.GcSettings{
			Global:    &kernelv1.GcTuning{GcPercent: &gc200},
			Overrides: map[string]*kernelv1.GcTuning{"builtin.acp-host": {MemoryLimitBytes: &limit}},
		},
		defaults: &kernelv1.GcTuning{GcPercent: &defGC, MemoryLimitBytes: &defLimit},
	}
	prio := &fakePriorities{prio: map[int]proc.Priority{}, fail: map[int]bool{}}
	svc, err := New(Options{DataDir: t.TempDir(), Owners: owners, Sampler: sampler, Kernel: kernel, Priorities: prio,
		KernelPID: 1, SelfID: selfID, Now: func() time.Time { return clock }})
	if err != nil {
		t.Fatal(err)
	}
	f := &fixture{svc: svc, owners: owners, sampler: sampler, kernel: kernel, prio: prio, clock: &clock}
	return f
}

// advance moves the clock (a new pass is taken on the next call).
func (f *fixture) advance(d time.Duration) {
	*f.clock = f.clock.Add(d)
	f.sampler.mu.Lock()
	f.sampler.at = *f.clock
	f.sampler.mu.Unlock()
}

func (f *fixture) snapshot(t *testing.T, req *resourcesv1.GetTaskSnapshotRequest) *resourcesv1.GetTaskSnapshotResponse {
	t.Helper()
	res, err := f.svc.GetTaskSnapshot(context.Background(), connect.NewRequest(req))
	if err != nil {
		t.Fatal(err)
	}
	return res.Msg
}

func rowByKey(rows []*resourcesv1.TaskRow, key string) *resourcesv1.TaskRow {
	return findRow(rows, key)
}

// Classification: every process in exactly one row, sections in order, the kernel and the plugins under Vantaloom
// itself, a sleeping plugin not listed, each row with the actions its kind allows.
func TestRowsClassifyEveryProcessOnce(t *testing.T) {
	f := newFixture(t)
	snap := f.snapshot(t, &resourcesv1.GetTaskSnapshotRequest{})
	var keys []string
	for _, r := range snap.GetRows() {
		keys = append(keys, r.GetKey())
	}
	want := []string{
		"conversation:conv-a", "builtin.acp-host/agent:conv-a", "builtin.acp-host/acp-terminal:s9", "builtin.terminal-sessions/command:s1",
		"conversation:conv-b", "builtin.terminal-sessions/terminal:t1@conv-b",
		"terminals", "builtin.terminal-sessions/terminal:t3",
		"vantaloom", "kernel", "plugin:builtin.acp-host", "plugin:builtin.browser-sessions", "plugin:builtin.task-manager", "plugin:builtin.terminal-sessions",
		"builtin.agent-mcp/mcp:files", "builtin.browser-sessions/chromium", "builtin.terminal-sessions/pty-daemon",
	}
	if !slices.Equal(keys, want) {
		t.Fatalf("rows:\n got %v\nwant %v", keys, want)
	}
	seen := map[int32]string{}
	for _, r := range leafRows(snap.GetRows()) {
		for _, pid := range r.GetPids() {
			if other, dup := seen[pid]; dup {
				t.Fatalf("pid %d in %s and %s", pid, other, r.GetKey())
			}
			seen[pid] = r.GetKey()
		}
	}
	if len(seen) != len(f.sampler.procs) {
		t.Fatalf("%d of %d processes in a row: %v", len(seen), len(f.sampler.procs), seen)
	}
	rows := snap.GetRows()
	if r := rowByKey(rows, "kernel"); r.GetLabel() != "vantaloom-kernel.exe" || r.GetRootPid() != 1 || r.GetGroupKey() != "vantaloom" ||
		allows(r, resourcesv1.TaskAction_TASK_ACTION_END_TASK) || allows(r, resourcesv1.TaskAction_TASK_ACTION_SET_PRIORITY) {
		t.Fatalf("kernel row: %+v", r)
	}
	if r := rowByKey(rows, "builtin.acp-host/agent:conv-a"); !slices.Equal(r.GetPids(), []int32{10, 11}) || r.GetGroupKey() != "conversation:conv-a" ||
		allows(r, resourcesv1.TaskAction_TASK_ACTION_END_TASK) || !allows(r, resourcesv1.TaskAction_TASK_ACTION_STOP_SESSION) {
		t.Fatalf("agent row: %+v", r)
	}
	if r := rowByKey(rows, "conversation:conv-a"); r.GetUsage().GetMemoryBytes().GetValue() != 4000+500+10+300 ||
		!allows(r, resourcesv1.TaskAction_TASK_ACTION_STOP_SESSION) {
		t.Fatalf("conversation a: %+v", r)
	}
	if r := rowByKey(rows, "conversation:conv-b"); len(r.GetActions()) != 0 {
		t.Fatalf("a conversation without an agent has nothing to stop: %+v", r)
	}
	if r := rowByKey(rows, "plugin:builtin.acp-host"); r.GetLabel() != "智能体宿主" || r.GetPluginState() != kernelv1.PluginRuntimeState_PLUGIN_RUNTIME_STATE_ACTIVE ||
		!allows(r, resourcesv1.TaskAction_TASK_ACTION_END_TASK) || !allows(r, resourcesv1.TaskAction_TASK_ACTION_TUNE_GC) {
		t.Fatalf("plugin row: %+v", r)
	}
	if r := rowByKey(rows, "builtin.browser-sessions/chromium"); r.GetKind() != resourcesv1.TaskRowKind_TASK_ROW_KIND_BROWSER ||
		allows(r, resourcesv1.TaskAction_TASK_ACTION_END_TASK) || !allows(r, resourcesv1.TaskAction_TASK_ACTION_RELEASE_MEMORY) {
		t.Fatalf("chromium row: %+v", r)
	}
	if r := rowByKey(rows, "vantaloom"); r.GetUsage().GetMemoryBytes().GetValue() != 100+1000+600+700+200+50+5000+80 {
		t.Fatalf("Vantaloom itself: %+v", r.GetUsage())
	}
	if rowByKey(rows, "plugin:core.settings") != nil {
		t.Fatal("a sleeping plugin has no process row")
	}
	if !slices.Equal(f.owners.asked(), []bool{true}) {
		t.Fatalf("the task manager asks every owner (sleeping ones too): %v", f.owners.asked())
	}
}

func endTask(f *fixture, key string) (*resourcesv1.EndTaskResponse, error) {
	res, err := f.svc.EndTask(context.Background(), connect.NewRequest(&resourcesv1.EndTaskRequest{RowKey: key}))
	if err != nil {
		return nil, err
	}
	return res.Msg, nil
}

// End task: the kernel never; an agent and its conversation through stop session; commands and terminals by their
// owner; plugin processes by the kernel (this plugin itself after answering); a row that is not in the pass is refused.
func TestEndTaskBoundaries(t *testing.T) {
	f := newFixture(t)
	if _, err := endTask(f, "kernel"); connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "kernel") {
		t.Fatalf("kernel: %v", err)
	}
	for _, key := range []string{"builtin.acp-host/agent:conv-a", "conversation:conv-a"} {
		if _, err := endTask(f, key); connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "stop-session") {
			t.Fatalf("%s: %v", key, err)
		}
	}
	for _, key := range []string{"builtin.browser-sessions/chromium", "builtin.terminal-sessions/pty-daemon", "builtin.agent-mcp/mcp:files", "vantaloom"} {
		if _, err := endTask(f, key); connect.CodeOf(err) != connect.CodeFailedPrecondition {
			t.Fatalf("%s: %v", key, err)
		}
	}
	if _, err := endTask(f, "builtin.terminal-sessions/command:999"); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("a row not in the pass: %v", err)
	}
	res, err := endTask(f, "builtin.terminal-sessions/command:s1")
	if err != nil {
		t.Fatal(err)
	}
	if got := f.owners["builtin.terminal-sessions"].ended; !slices.Equal(got, []string{"command:s1"}) || res.GetMemoryBefore().GetValue() != 300 {
		t.Fatalf("command ended by its owner: %v, %+v", got, res)
	}
	if _, err := endTask(f, "builtin.terminal-sessions/terminal:t1@conv-b"); err != nil {
		t.Fatal(err)
	}
	if _, err := endTask(f, "plugin:builtin.acp-host"); err != nil {
		t.Fatal(err)
	}
	if _, err := endTask(f, "plugin:"+selfID); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for !slices.Contains(f.kernel.callLog(), "end "+selfID) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if got := f.kernel.callLog(); !slices.Equal(got, []string{"end builtin.acp-host", "end " + selfID}) {
		t.Fatalf("kernel calls: %v", got)
	}
	if got := f.owners["builtin.terminal-sessions"].ended; !slices.Equal(got, []string{"command:s1", "terminal:t1@conv-b"}) {
		t.Fatalf("owner calls: %v", got)
	}
}

// Release memory: measured before, every Go process collects (the kernel's call), Chromium through its owner, measured
// again after; per row and in total.
func TestReleaseMemoryAccountsBeforeAndAfter(t *testing.T) {
	f := newFixture(t)
	f.kernel.onRelease = func(ids []string) []*kernelv1.PluginMemoryRelease {
		f.sampler.set(1, 1, 60)
		f.sampler.set(5, 2, 400)
		var out []*kernelv1.PluginMemoryRelease
		for _, id := range ids {
			out = append(out, &kernelv1.PluginMemoryRelease{PluginId: id,
				Before: &runtimev1.GoRuntimeStats{NumGc: 1, HeapReleasedBytes: 0}, After: &runtimev1.GoRuntimeStats{NumGc: 2, HeapReleasedBytes: 600}})
		}
		return out
	}
	f.owners["builtin.browser-sessions"].onRelease = func(string) { f.sampler.set(70, 3, 2000) }

	res, err := f.svc.ReleaseMemory(context.Background(), connect.NewRequest(&resourcesv1.ReleaseMemoryRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	byKey := map[string]*resourcesv1.MemoryRelease{}
	for _, r := range res.Msg.GetResults() {
		byKey[r.GetRowKey()] = r
		if r.GetError() != "" {
			t.Fatalf("%s: %s", r.GetRowKey(), r.GetError())
		}
	}
	if len(byKey) != 6 {
		t.Fatalf("the kernel, four plugins and Chromium: %v", byKey)
	}
	check := func(key string, before, after float64) {
		t.Helper()
		r := byKey[key]
		if r.GetBefore().GetValue() != before || r.GetAfter().GetValue() != after {
			t.Fatalf("%s: %v → %v, want %v → %v", key, r.GetBefore().GetValue(), r.GetAfter().GetValue(), before, after)
		}
	}
	check("kernel", 100, 60)
	check("plugin:builtin.acp-host", 1000, 400)
	check("builtin.browser-sessions/chromium", 5000, 2000)
	check("plugin:builtin.terminal-sessions", 600, 600)
	if byKey["plugin:builtin.acp-host"].GetGoAfter().GetHeapReleasedBytes() != 600 {
		t.Fatalf("Go heap before / after carried: %+v", byKey["plugin:builtin.acp-host"])
	}
	if res.Msg.GetTotalBefore().GetValue() != 100+1000+600+700+200+5000 || res.Msg.GetTotalAfter().GetValue() != 60+400+600+700+200+2000 {
		t.Fatalf("totals: %v → %v", res.Msg.GetTotalBefore().GetValue(), res.Msg.GetTotalAfter().GetValue())
	}
	if got := f.kernel.callLog(); len(got) != 1 || got[0] != "release kernel,builtin.acp-host,builtin.browser-sessions,builtin.task-manager,builtin.terminal-sessions" {
		t.Fatalf("kernel release: %v", got)
	}
	if got := f.owners["builtin.browser-sessions"].released; !slices.Equal(got, []string{"chromium"}) {
		t.Fatalf("chromium release: %v", got)
	}

	one, err := f.svc.ReleaseMemory(context.Background(), connect.NewRequest(&resourcesv1.ReleaseMemoryRequest{RowKeys: []string{"plugin:builtin.acp-host"}}))
	if err != nil || len(one.Msg.GetResults()) != 1 {
		t.Fatalf("one plugin: %v %+v", err, one)
	}
	if _, err := f.svc.ReleaseMemory(context.Background(), connect.NewRequest(&resourcesv1.ReleaseMemoryRequest{RowKeys: []string{"builtin.acp-host/agent:conv-a"}})); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("an agent row has no release: %v", err)
	}
}

func TestSetTaskPriority(t *testing.T) {
	f := newFixture(t)
	set := func(key string, p resourcesv1.ProcessPriority) (*resourcesv1.SetTaskPriorityResponse, error) {
		res, err := f.svc.SetTaskPriority(context.Background(), connect.NewRequest(&resourcesv1.SetTaskPriorityRequest{RowKey: key, Priority: p}))
		if err != nil {
			return nil, err
		}
		return res.Msg, nil
	}
	res, err := set("builtin.acp-host/agent:conv-a", resourcesv1.ProcessPriority_PROCESS_PRIORITY_BELOW_NORMAL)
	if err != nil {
		t.Fatal(err)
	}
	if res.GetChanged() != 2 || res.GetActual() != resourcesv1.ProcessPriority_PROCESS_PRIORITY_BELOW_NORMAL ||
		f.prio.prio[10] != proc.PriorityBelowNormal || f.prio.prio[11] != proc.PriorityBelowNormal {
		t.Fatalf("agent tree lowered: %+v %v", res, f.prio.prio)
	}
	if _, err := set("kernel", resourcesv1.ProcessPriority_PROCESS_PRIORITY_IDLE); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("kernel: %v", err)
	}
	if _, err := set("plugin:builtin.acp-host", resourcesv1.ProcessPriority_PROCESS_PRIORITY_HIGH); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("raising above normal is not offered: %v", err)
	}
	f.prio.fail[50] = true
	if _, err := set("builtin.terminal-sessions/pty-daemon", resourcesv1.ProcessPriority_PROCESS_PRIORITY_IDLE); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("nothing changed is an error with the reason: %v", err)
	}
}

// Plugins and GC: the effective setting of each plugin with where it comes from; an update goes to the kernel.
func TestPluginsAndGCSettings(t *testing.T) {
	f := newFixture(t)
	res, err := f.svc.ListTaskPlugins(context.Background(), connect.NewRequest(&resourcesv1.ListTaskPluginsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string]*resourcesv1.TaskPlugin{}
	for _, p := range res.Msg.GetPlugins() {
		byID[p.GetProcess().GetPluginId()] = p
	}
	acp := byID["builtin.acp-host"]
	if g := acp.GetGc(); g.GetGcPercent() != 200 || !g.GetGcPercentOverridden() || g.GetMemoryLimitBytes() != 512<<20 || !g.GetMemoryLimitOverridden() {
		t.Fatalf("acp-host gc: %+v", g)
	}
	if acp.GetUsage().GetMemoryBytes().GetValue() != 1000 || acp.GetRuntime().GetPid() != 5 || acp.GetRowKey() != "plugin:builtin.acp-host" {
		t.Fatalf("acp-host: %+v", acp)
	}
	if g := byID["builtin.terminal-sessions"].GetGc(); g.GetGcPercent() != 200 || g.GetMemoryLimitBytes() != 0 || g.GetMemoryLimitOverridden() {
		t.Fatalf("terminal gc: %+v", g)
	}
	if s := byID["core.settings"]; s.GetUsage() != nil || s.GetRuntime() != nil || s.GetProcess().GetRuntimeState() != kernelv1.PluginRuntimeState_PLUGIN_RUNTIME_STATE_SLEEPING {
		t.Fatalf("sleeping plugin: %+v", s)
	}
	if res.Msg.GetKernelGc().GetGcPercent() != 200 || res.Msg.GetKernelRuntime().GetPid() != 1 {
		t.Fatalf("kernel: %+v %+v", res.Msg.GetKernelGc(), res.Msg.GetKernelRuntime())
	}
	fifty := int32(50)
	upd, err := f.svc.UpdateGcSettings(context.Background(), connect.NewRequest(&resourcesv1.UpdateGcSettingsRequest{
		Settings: &kernelv1.GcSettings{Overrides: map[string]*kernelv1.GcTuning{"builtin.acp-host": {GcPercent: &fifty}}},
	}))
	if err != nil {
		t.Fatal(err)
	}
	if len(upd.Msg.GetApplied()) != 1 || f.kernel.gc.GetOverrides()["builtin.acp-host"].GetGcPercent() != 50 {
		t.Fatalf("delivered to the kernel: %+v", f.kernel.gc)
	}
}

func TestSleepRestartAndIdlePlugins(t *testing.T) {
	f := newFixture(t)
	if _, err := f.svc.SleepPlugin(context.Background(), connect.NewRequest(&resourcesv1.SleepPluginRequest{PluginId: selfID})); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("the task manager does not sleep itself: %v", err)
	}
	slept, err := f.svc.SleepPlugin(context.Background(), connect.NewRequest(&resourcesv1.SleepPluginRequest{PluginId: "builtin.acp-host"}))
	if err != nil || slept.Msg.GetMemoryBefore().GetValue() != 1000 {
		t.Fatalf("sleep: %v %+v", err, slept)
	}
	f.kernel.sleepErr = connect.NewError(connect.CodeFailedPrecondition, nil)
	if _, err := f.svc.SleepPlugin(context.Background(), connect.NewRequest(&resourcesv1.SleepPluginRequest{PluginId: "builtin.terminal-sessions"})); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("the kernel's refusal comes back: %v", err)
	}
	if _, err := f.svc.RestartPlugin(context.Background(), connect.NewRequest(&resourcesv1.RestartPluginRequest{PluginId: selfID})); err != nil {
		t.Fatal(err)
	}
	f.kernel.idle = []string{"builtin.browser-sessions", "builtin.terminal-sessions"}
	idle, err := f.svc.SleepIdlePlugins(context.Background(), connect.NewRequest(&resourcesv1.SleepIdlePluginsRequest{}))
	if err != nil || idle.Msg.GetMemoryBefore().GetValue() != 700+600 {
		t.Fatalf("sleep idle: %v %+v", err, idle)
	}
	deadline := time.Now().Add(3 * time.Second)
	for !slices.Contains(f.kernel.callLog(), "restart "+selfID) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if !slices.Contains(f.kernel.callLog(), "restart "+selfID) {
		t.Fatalf("self restart after answering: %v", f.kernel.callLog())
	}
}

// Details: every process of every row with who it is, its priority and, when asked, its command line (asked only for
// the processes on the list, with their start keys).
func TestDetailsListEveryProcess(t *testing.T) {
	f := newFixture(t)
	f.prio.prio[40] = proc.PriorityIdle
	snap := f.snapshot(t, &resourcesv1.GetTaskSnapshotRequest{WithProcesses: true, WithCommandLines: true})
	byPID := map[int32]*resourcesv1.ProcessInfo{}
	for _, p := range snap.GetProcesses() {
		byPID[p.GetPid()] = p
	}
	if len(byPID) != len(f.sampler.procs) {
		t.Fatalf("%d processes listed", len(byPID))
	}
	p := byPID[10]
	if p.GetName() != "claude.exe" || p.GetRowKey() != "builtin.acp-host/agent:conv-a" || p.GetCommandLine() != "claude --acp" ||
		p.GetStartedAtUnixMs() != t0.Add(-time.Hour).UnixMilli() || p.GetPriority() != resourcesv1.ProcessPriority_PROCESS_PRIORITY_NORMAL ||
		p.GetUsage().GetMemoryBytes().GetValue() != 4000 {
		t.Fatalf("agent process: %+v", p)
	}
	if byPID[40].GetPriority() != resourcesv1.ProcessPriority_PROCESS_PRIORITY_IDLE || byPID[40].GetCommandLineProblem() != procstat.ReasonAccessDenied {
		t.Fatalf("command process: %+v", byPID[40])
	}
	if len(f.sampler.cmdAsked) != 1 || f.sampler.cmdAsked[0][10] != int64(len("claude.exe")) {
		t.Fatalf("command lines asked with start keys: %v", f.sampler.cmdAsked)
	}
	plain := f.snapshot(t, &resourcesv1.GetTaskSnapshotRequest{})
	if len(plain.GetProcesses()) != 0 || len(f.sampler.cmdAsked) != 1 {
		t.Fatal("the process list and command lines only when asked")
	}
}

// Insight: time-weighted averages, peaks and the time over the watchdog threshold, per window.
func TestInsightRanksByTimeWeightedAverage(t *testing.T) {
	f := newFixture(t)
	tick := func() {
		if err := f.svc.Tick(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	f.sampler.set(10, 80, 4000)
	tick() // t0: peak only
	for i := 0; i < 2; i++ {
		f.advance(10 * time.Second)
		tick()
	}
	f.sampler.set(10, 20, 4000)
	f.advance(10 * time.Second)
	tick()
	res, err := f.svc.GetInsight(context.Background(), connect.NewRequest(&resourcesv1.GetInsightRequest{WindowMinutes: 5}))
	if err != nil {
		t.Fatal(err)
	}
	top := res.Msg.GetEntries()[0]
	if top.GetRowKey() != "builtin.acp-host/agent:conv-a" || top.GetAverage() != 65 || top.GetPeak() != 85 ||
		top.GetHighSeconds() != 20 || top.GetObservedSeconds() != 30 || top.GetConversationId() != "conv-a" {
		t.Fatalf("top consumer: %+v", top)
	}
	if res.Msg.GetThreshold() != 50 {
		t.Fatalf("threshold: %v", res.Msg.GetThreshold())
	}
	mem, err := f.svc.GetInsight(context.Background(), connect.NewRequest(&resourcesv1.GetInsightRequest{WindowMinutes: 5, Metric: resourcesv1.ResourceMetric_RESOURCE_METRIC_MEMORY, Limit: 2}))
	if err != nil {
		t.Fatal(err)
	}
	if e := mem.Msg.GetEntries(); len(e) != 2 || e[0].GetRowKey() != "builtin.browser-sessions/chromium" {
		t.Fatalf("memory ranking: %+v", e)
	}
	*f.clock = f.clock.Add(10 * time.Minute)
	later, err := f.svc.GetInsight(context.Background(), connect.NewRequest(&resourcesv1.GetInsightRequest{WindowMinutes: 5}))
	if err != nil {
		t.Fatal(err)
	}
	if len(later.Msg.GetEntries()) != 0 {
		t.Fatalf("outside the window: %+v", later.Msg.GetEntries())
	}
	if _, err := f.svc.GetInsight(context.Background(), connect.NewRequest(&resourcesv1.GetInsightRequest{WindowMinutes: 7})); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("odd window: %v", err)
	}
}

func TestPerformanceHistoryKeepsTheLatestMinute(t *testing.T) {
	f := newFixture(t)
	f.sampler.system = procstat.SystemUsage{CPU: ok(12), MemoryUsed: ok(4000), MemoryTotal: 8000, GPU: ok(3),
		DiskRead: ok(1), DiskWrite: ok(2), NetReceive: ok(3), NetSend: procstat.Reading{Reason: procstat.ReasonWarmingUp}}
	for i := 0; i < perfPoints+5; i++ {
		f.advance(time.Second)
		if _, err := f.svc.GetSystemPerformance(context.Background(), connect.NewRequest(&resourcesv1.GetSystemPerformanceRequest{})); err != nil {
			t.Fatal(err)
		}
	}
	res, err := f.svc.GetSystemPerformance(context.Background(), connect.NewRequest(&resourcesv1.GetSystemPerformanceRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	s := res.Msg.GetSamples()
	if len(s) != perfPoints || res.Msg.GetTotalMemoryBytes() != 8000 || s[len(s)-1].GetAtUnixMs() != f.clock.UnixMilli() {
		t.Fatalf("history: %d samples, total %d", len(s), res.Msg.GetTotalMemoryBytes())
	}
	last := s[len(s)-1]
	if last.GetCpuPercent().GetValue() != 12 || last.GetNetworkSendBytesPerSecond().GetReason() != procstat.ReasonWarmingUp {
		t.Fatalf("sample: %+v", last)
	}
}

// The rename (L72): the resource watchdog's thresholds move to the task manager's file; a task manager file that is
// already there is kept.
func TestWatchdogSettingsSurviveTheRename(t *testing.T) {
	write := func(t *testing.T, path, cpu string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		body := `{"revision":4,"updatedAtUnixMs":1,"data":{"cpuPercent":` + cpu + `,"memoryValue":3000,"memoryUnit":"mb","gpuPercent":0,` +
			`"sustainSeconds":45,"clearRatioPercent":90,"clearSeconds":20,"sampleIntervalSeconds":10}}`
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	settingsOf := func(t *testing.T, dataDir string) *resourcesv1.WatchdogSettings {
		t.Helper()
		svc, err := New(Options{DataDir: dataDir, Owners: fakeOwners{}, Sampler: &fakeSampler{}})
		if err != nil {
			t.Fatal(err)
		}
		res, err := svc.GetWatchdogSettings(context.Background(), connect.NewRequest(&resourcesv1.GetWatchdogSettingsRequest{}))
		if err != nil {
			t.Fatal(err)
		}
		return res.Msg.GetSettings()
	}

	dataDir := t.TempDir()
	write(t, filepath.Join(dataDir, "resource-watchdog", "settings.json"), "70")
	s := settingsOf(t, dataDir)
	if s.GetCpuPercent() != 70 || s.GetMemoryValue() != 3000 || s.GetMemoryUnit() != resourcesv1.MemoryThresholdUnit_MEMORY_THRESHOLD_UNIT_MEGABYTES ||
		s.GetSustainSeconds() != 45 || s.GetSampleIntervalSeconds() != 10 {
		t.Fatalf("carried over: %+v", s)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "resource-watchdog")); !os.IsNotExist(err) {
		t.Fatalf("the empty old folder goes: %v", err)
	}
	if s := settingsOf(t, dataDir); s.GetCpuPercent() != 70 {
		t.Fatalf("second start: %+v", s)
	}

	both := t.TempDir()
	write(t, filepath.Join(both, "resource-watchdog", "settings.json"), "70")
	write(t, filepath.Join(both, "task-manager", "watchdog.json"), "33")
	if s := settingsOf(t, both); s.GetCpuPercent() != 33 {
		t.Fatalf("an existing task manager file wins: %+v", s)
	}
	if _, err := os.Stat(filepath.Join(both, "resource-watchdog", "settings.json")); err != nil {
		t.Fatalf("the old file is left alone then: %v", err)
	}
}
