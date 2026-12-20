package service

import (
	"context"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"

	kernelv1 "vantaloom.dev/proto/gen/vantaloom/kernel/v1"
	resourcesv1 "vantaloom.dev/proto/gen/vantaloom/resources/v1"
	"vantaloom.dev/proto/gen/vantaloom/resources/v1/resourcesv1connect"
	runtimev1 "vantaloom.dev/proto/gen/vantaloom/runtime/v1"
	"vantaloom.dev/sdk/go/proc"
	"vantaloom.dev/sdk/go/procstat"
)

// ---- owners ----

type fakeOwner struct {
	resourcesv1connect.UnimplementedProcessOwnerServiceHandler
	res       *resourcesv1.ListOwnedProcessesResponse
	err       error
	mu        sync.Mutex
	ended     []string
	released  []string
	onEnd     func(id string) error
	onRelease func(id string)
}

func (f *fakeOwner) ListOwnedProcesses(context.Context, *connect.Request[resourcesv1.ListOwnedProcessesRequest]) (*connect.Response[resourcesv1.ListOwnedProcessesResponse], error) {
	if f.err != nil {
		return nil, f.err
	}
	return connect.NewResponse(f.res), nil
}

func (f *fakeOwner) EndOwnedProcessGroup(_ context.Context, req *connect.Request[resourcesv1.EndOwnedProcessGroupRequest]) (*connect.Response[resourcesv1.EndOwnedProcessGroupResponse], error) {
	f.mu.Lock()
	f.ended = append(f.ended, req.Msg.GetGroupId())
	f.mu.Unlock()
	if f.onEnd != nil {
		if err := f.onEnd(req.Msg.GetGroupId()); err != nil {
			return nil, err
		}
	}
	return connect.NewResponse(&resourcesv1.EndOwnedProcessGroupResponse{Detail: "ended " + req.Msg.GetGroupId()}), nil
}

func (f *fakeOwner) ReleaseOwnedMemory(_ context.Context, req *connect.Request[resourcesv1.ReleaseOwnedMemoryRequest]) (*connect.Response[resourcesv1.ReleaseOwnedMemoryResponse], error) {
	f.mu.Lock()
	f.released = append(f.released, req.Msg.GetGroupId())
	f.mu.Unlock()
	if f.onRelease != nil {
		f.onRelease(req.Msg.GetGroupId())
	}
	return connect.NewResponse(&resourcesv1.ReleaseOwnedMemoryResponse{}), nil
}

// fakeOwners maps plugin id → owner; it records whether each List asked sleeping owners too.
type fakeOwners map[string]*fakeOwner

var askedLog = struct {
	sync.Mutex
	m map[*fakeOwner][]bool
}{m: map[*fakeOwner][]bool{}}

func (f fakeOwners) List(_ context.Context, withSleeping bool) ([]Owner, error) {
	var out []Owner
	for id, o := range f {
		out = append(out, Owner{Capability: OwnerCapabilityPrefix + id, PluginID: id})
		askedLog.Lock()
		askedLog.m[o] = append(askedLog.m[o], withSleeping)
		askedLog.Unlock()
	}
	sort.Slice(out, func(i, j int) bool { return out[i].PluginID < out[j].PluginID })
	return out, nil
}

// asked is what the List calls asked for (the first owner's record: every owner is asked the same).
func (f fakeOwners) asked() []bool {
	askedLog.Lock()
	defer askedLog.Unlock()
	for _, o := range f {
		return append([]bool(nil), askedLog.m[o]...)
	}
	return nil
}

func (f fakeOwners) Client(capability string) resourcesv1connect.ProcessOwnerServiceClient {
	return ownerClient{f[strings.TrimPrefix(capability, OwnerCapabilityPrefix)]}
}

type ownerClient struct{ o *fakeOwner }

func (c ownerClient) ListOwnedProcesses(ctx context.Context, req *connect.Request[resourcesv1.ListOwnedProcessesRequest]) (*connect.Response[resourcesv1.ListOwnedProcessesResponse], error) {
	return c.o.ListOwnedProcesses(ctx, req)
}

func (c ownerClient) EndOwnedProcessGroup(ctx context.Context, req *connect.Request[resourcesv1.EndOwnedProcessGroupRequest]) (*connect.Response[resourcesv1.EndOwnedProcessGroupResponse], error) {
	return c.o.EndOwnedProcessGroup(ctx, req)
}

func (c ownerClient) ReleaseOwnedMemory(ctx context.Context, req *connect.Request[resourcesv1.ReleaseOwnedMemoryRequest]) (*connect.Response[resourcesv1.ReleaseOwnedMemoryResponse], error) {
	return c.o.ReleaseOwnedMemory(ctx, req)
}

// ---- sampler ----

// fakeSampler gives each process the readings in procs; a group is its root plus its members (no process tree);
// tiers claim in order like procstat; Self is the self roots no group claimed.
type fakeSampler struct {
	mu       sync.Mutex
	procs    map[int]procstat.ProcessUsage
	reqs     []procstat.Request
	at       time.Time
	system   procstat.SystemUsage
	cmdLines map[int]string
	cmdAsked []map[int]int64
}

func (f *fakeSampler) TotalMemory() (uint64, error) { return 8000, nil }

func (f *fakeSampler) CommandLines(procs map[int]int64) map[int]procstat.CommandLine {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.cmdAsked = append(f.cmdAsked, procs)
	out := map[int]procstat.CommandLine{}
	for pid := range procs {
		if text, ok := f.cmdLines[pid]; ok {
			out[pid] = procstat.CommandLine{Text: text}
		} else {
			out[pid] = procstat.CommandLine{Problem: procstat.ReasonAccessDenied}
		}
	}
	return out
}

func (f *fakeSampler) Sample(req procstat.Request) (*procstat.Result, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reqs = append(f.reqs, req)
	procs := make(map[int]procstat.ProcessUsage, len(f.procs))
	for pid, p := range f.procs {
		procs[pid] = p
	}
	res := &procstat.Result{At: f.at, Groups: map[string]procstat.Group{}, Processes: procs, System: f.system}
	tiers := map[int]bool{}
	for _, g := range req.Groups {
		tiers[g.Tier] = true
	}
	var order []int
	for t := range tiers {
		order = append(order, t)
	}
	sort.Ints(order)
	claimed := map[int]bool{}
	for _, tier := range order {
		before := map[int]bool{}
		for pid := range claimed {
			before[pid] = true
		}
		for _, g := range req.Groups {
			if g.Tier != tier {
				continue
			}
			var pids []int
			for _, pid := range append([]int{g.RootPID}, g.MemberPIDs...) {
				if _, ok := procs[pid]; ok && !containsInt(pids, pid) && !before[pid] {
					pids = append(pids, pid)
					claimed[pid] = true
				}
			}
			sort.Ints(pids)
			res.Groups[g.Key] = procstat.Group{Usage: res.Aggregate(pids), PIDs: pids}
		}
	}
	for _, pid := range req.SelfRoots {
		if _, ok := procs[pid]; ok && !claimed[pid] {
			res.SelfPIDs = append(res.SelfPIDs, pid)
		}
	}
	res.Self = res.Aggregate(res.SelfPIDs)
	return res, nil
}

func (f *fakeSampler) set(pid int, cpu, mem float64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	p := f.procs[pid]
	p.CPU, p.Memory = ok(cpu), ok(mem)
	f.procs[pid] = p
}

func containsInt(v []int, n int) bool {
	for _, x := range v {
		if x == n {
			return true
		}
	}
	return false
}

// ---- kernel ----

// fakeKernel is the kernel's plugin process control.
type fakeKernel struct {
	mu        sync.Mutex
	plugins   []*kernelv1.PluginProcess
	calls     []string
	gc        *kernelv1.GcSettings
	defaults  *kernelv1.GcTuning
	onRelease func(ids []string) []*kernelv1.PluginMemoryRelease
	sleepErr  error
	idle      []string
}

func (k *fakeKernel) record(call string) {
	k.mu.Lock()
	k.calls = append(k.calls, call)
	k.mu.Unlock()
}

func (k *fakeKernel) callLog() []string {
	k.mu.Lock()
	defer k.mu.Unlock()
	return append([]string(nil), k.calls...)
}

func (k *fakeKernel) find(id string) *kernelv1.PluginProcess {
	for _, p := range k.plugins {
		if p.GetPluginId() == id {
			return p
		}
	}
	return &kernelv1.PluginProcess{PluginId: id}
}

func (k *fakeKernel) ListPluginProcesses(context.Context, *connect.Request[kernelv1.ListPluginProcessesRequest]) (*connect.Response[kernelv1.ListPluginProcessesResponse], error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	return connect.NewResponse(&kernelv1.ListPluginProcessesResponse{KernelPid: 1, Plugins: k.plugins}), nil
}

func (k *fakeKernel) SleepPluginProcess(_ context.Context, req *connect.Request[kernelv1.SleepPluginProcessRequest]) (*connect.Response[kernelv1.SleepPluginProcessResponse], error) {
	k.record("sleep " + req.Msg.GetPluginId())
	if k.sleepErr != nil {
		return nil, k.sleepErr
	}
	return connect.NewResponse(&kernelv1.SleepPluginProcessResponse{Plugin: k.find(req.Msg.GetPluginId())}), nil
}

func (k *fakeKernel) RestartPluginProcess(_ context.Context, req *connect.Request[kernelv1.RestartPluginProcessRequest]) (*connect.Response[kernelv1.RestartPluginProcessResponse], error) {
	k.record("restart " + req.Msg.GetPluginId())
	return connect.NewResponse(&kernelv1.RestartPluginProcessResponse{Plugin: k.find(req.Msg.GetPluginId())}), nil
}

func (k *fakeKernel) EndPluginProcess(_ context.Context, req *connect.Request[kernelv1.EndPluginProcessRequest]) (*connect.Response[kernelv1.EndPluginProcessResponse], error) {
	k.record("end " + req.Msg.GetPluginId())
	return connect.NewResponse(&kernelv1.EndPluginProcessResponse{Plugin: k.find(req.Msg.GetPluginId()), StoppedPid: k.find(req.Msg.GetPluginId()).GetPid()}), nil
}

func (k *fakeKernel) SleepIdlePluginProcesses(context.Context, *connect.Request[kernelv1.SleepIdlePluginProcessesRequest]) (*connect.Response[kernelv1.SleepIdlePluginProcessesResponse], error) {
	k.record("sleep-idle")
	return connect.NewResponse(&kernelv1.SleepIdlePluginProcessesResponse{PluginIds: k.idle}), nil
}

func (k *fakeKernel) GetPluginRuntimes(_ context.Context, req *connect.Request[kernelv1.GetPluginRuntimesRequest]) (*connect.Response[kernelv1.GetPluginRuntimesResponse], error) {
	out := []*kernelv1.PluginRuntime{{PluginId: "kernel", Stats: &runtimev1.GoRuntimeStats{Pid: 1, GcPercent: 100}}}
	for _, p := range k.plugins {
		if p.GetPid() > 0 {
			out = append(out, &kernelv1.PluginRuntime{PluginId: p.GetPluginId(), Stats: &runtimev1.GoRuntimeStats{Pid: p.GetPid(), GcPercent: 100, HeapAllocBytes: 10}})
		}
	}
	return connect.NewResponse(&kernelv1.GetPluginRuntimesResponse{Runtimes: out}), nil
}

func (k *fakeKernel) ReleasePluginMemory(_ context.Context, req *connect.Request[kernelv1.ReleasePluginMemoryRequest]) (*connect.Response[kernelv1.ReleasePluginMemoryResponse], error) {
	ids := req.Msg.GetPluginIds()
	k.record("release " + strings.Join(ids, ","))
	var out []*kernelv1.PluginMemoryRelease
	if k.onRelease != nil {
		out = k.onRelease(ids)
	}
	return connect.NewResponse(&kernelv1.ReleasePluginMemoryResponse{Results: out}), nil
}

func (k *fakeKernel) GetPluginGcSettings(context.Context, *connect.Request[kernelv1.GetPluginGcSettingsRequest]) (*connect.Response[kernelv1.GetPluginGcSettingsResponse], error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	gc := k.gc
	if gc == nil {
		gc = &kernelv1.GcSettings{}
	}
	return connect.NewResponse(&kernelv1.GetPluginGcSettingsResponse{Settings: gc, Defaults: k.defaults}), nil
}

func (k *fakeKernel) UpdatePluginGcSettings(_ context.Context, req *connect.Request[kernelv1.UpdatePluginGcSettingsRequest]) (*connect.Response[kernelv1.UpdatePluginGcSettingsResponse], error) {
	k.record("gc")
	k.mu.Lock()
	k.gc = req.Msg.GetSettings()
	k.mu.Unlock()
	return connect.NewResponse(&kernelv1.UpdatePluginGcSettingsResponse{Settings: req.Msg.GetSettings(),
		Applied: []*kernelv1.PluginRuntime{{PluginId: "kernel", Stats: &runtimev1.GoRuntimeStats{GcPercent: 100}}}}), nil
}

// ---- priorities ----

type fakePriorities struct {
	mu   sync.Mutex
	prio map[int]proc.Priority
	fail map[int]bool
}

func (f *fakePriorities) Set(pid int, p proc.Priority) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.fail[pid] {
		return errAccess
	}
	f.prio[pid] = p
	return nil
}

func (f *fakePriorities) Get(pid int) (proc.Priority, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if p, ok := f.prio[pid]; ok {
		return p, nil
	}
	return proc.PriorityNormal, nil
}

var errAccess = connect.NewError(connect.CodePermissionDenied, nil)

// ---- service ----

func newTestService(t *testing.T, owners fakeOwners, sampler *fakeSampler, clock *time.Time) *Service {
	t.Helper()
	svc, err := New(Options{DataDir: t.TempDir(), Owners: owners, Sampler: sampler, KernelPID: 1, Now: func() time.Time { return *clock }})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}
