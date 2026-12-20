package service

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"connectrpc.com/connect"

	kernelv1 "vantaloom.dev/proto/gen/vantaloom/kernel/v1"
	resourcesv1 "vantaloom.dev/proto/gen/vantaloom/resources/v1"
	"vantaloom.dev/sdk/go/proc"
	"vantaloom.dev/sdk/go/procstat"
)

// TaskManagerService (L72): the process list, the whole machine, plugins and their GC, insight, and the relief
// actions. Every action only touches a row of the latest pass (a process Vantaloom runs); nothing is ended by pid.

// kernelPluginID is the kernel in the kernel's runtime / GC / release calls.
const kernelPluginID = "kernel"

// actionTimeout bounds an owner's or the kernel's part of an action.
const actionTimeout = 10 * time.Second

func (s *Service) GetTaskSnapshot(ctx context.Context, req *connect.Request[resourcesv1.GetTaskSnapshotRequest]) (*connect.Response[resourcesv1.GetTaskSnapshotResponse], error) {
	var out *resourcesv1.GetTaskSnapshotResponse
	if err := s.withLatest(ctx, func(snap *snapshot) {
		rows := buildRows(snap)
		total, _ := s.sampler.TotalMemory()
		out = &resourcesv1.GetTaskSnapshotResponse{
			NodeId:           s.effectiveNodeID(),
			SampledAtUnixMs:  snap.at.UnixMilli(),
			Rows:             rows,
			Problems:         append([]string(nil), snap.problems...),
			TotalMemoryBytes: total,
		}
		if req.Msg.GetWithProcesses() {
			out.Processes = s.processInfos(snap, rows, req.Msg.GetWithCommandLines())
		}
	}); err != nil {
		return nil, connect.NewError(connect.CodeUnavailable, err)
	}
	return connect.NewResponse(out), nil
}

func (s *Service) GetSystemPerformance(ctx context.Context, _ *connect.Request[resourcesv1.GetSystemPerformanceRequest]) (*connect.Response[resourcesv1.GetSystemPerformanceResponse], error) {
	if err := s.withLatest(ctx, func(*snapshot) {}); err != nil {
		return nil, connect.NewError(connect.CodeUnavailable, err)
	}
	samples, total := s.perf.list()
	if total == 0 {
		total, _ = s.sampler.TotalMemory()
	}
	return connect.NewResponse(&resourcesv1.GetSystemPerformanceResponse{NodeId: s.effectiveNodeID(), Samples: samples, TotalMemoryBytes: total}), nil
}

func (s *Service) GetInsight(_ context.Context, req *connect.Request[resourcesv1.GetInsightRequest]) (*connect.Response[resourcesv1.GetInsightResponse], error) {
	minutes := req.Msg.GetWindowMinutes()
	switch minutes {
	case 5, 15, 60:
	case 0:
		minutes = 15
	default:
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("window %d min: 5, 15 or 60", minutes))
	}
	metric := req.Msg.GetMetric()
	if metric == resourcesv1.ResourceMetric_RESOURCE_METRIC_UNSPECIFIED {
		metric = resourcesv1.ResourceMetric_RESOURCE_METRIC_CPU
	}
	limit := int(req.Msg.GetLimit())
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	th := s.currentThresholds()
	threshold := th.CPU
	switch metric {
	case resourcesv1.ResourceMetric_RESOURCE_METRIC_MEMORY:
		threshold = th.Memory
	case resourcesv1.ResourceMetric_RESOURCE_METRIC_GPU:
		threshold = th.GPU
	}
	return connect.NewResponse(&resourcesv1.GetInsightResponse{
		NodeId: s.effectiveNodeID(), WindowMinutes: minutes, Metric: metric, Threshold: threshold,
		Entries: s.insight.query(s.now(), time.Duration(minutes)*time.Minute, metric, limit),
	}), nil
}

// rowOf finds a row of the latest pass (taking one when there is none yet).
func (s *Service) rowOf(ctx context.Context, key string) (*resourcesv1.TaskRow, *snapshot, error) {
	key = strings.TrimSpace(key)
	if key == "" {
		return nil, nil, connect.NewError(connect.CodeInvalidArgument, errors.New("row key required"))
	}
	var row *resourcesv1.TaskRow
	var snap *snapshot
	if err := s.withLatest(ctx, func(sn *snapshot) {
		snap = sn
		row = findRow(buildRows(sn), key)
	}); err != nil {
		return nil, nil, connect.NewError(connect.CodeUnavailable, err)
	}
	if row == nil {
		return nil, nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("no row %q in the latest pass (it ended, or it is not one of Vantaloom's processes)", key))
	}
	return row, snap, nil
}

func (s *Service) groupOf(snap *snapshot, key string) (ownedGroup, bool) {
	for _, g := range snap.groups {
		if g.key == key {
			return g, true
		}
	}
	return ownedGroup{}, false
}

func (s *Service) needKernel() error {
	if s.kernel == nil {
		return connect.NewError(connect.CodeUnavailable, errors.New("no kernel"))
	}
	return nil
}

// selfLater runs a kernel action on this very plugin after answering (restarting / ending ourselves would cut the
// answer off).
func (s *Service) selfLater(do func(context.Context)) {
	go func() {
		time.Sleep(200 * time.Millisecond)
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		do(ctx)
	}()
}

func (s *Service) EndTask(ctx context.Context, req *connect.Request[resourcesv1.EndTaskRequest]) (*connect.Response[resourcesv1.EndTaskResponse], error) {
	row, snap, err := s.rowOf(ctx, req.Msg.GetRowKey())
	if err != nil {
		return nil, err
	}
	out := &resourcesv1.EndTaskResponse{RowKey: row.GetKey(), MemoryBefore: row.GetUsage().GetMemoryBytes()}
	switch {
	case row.GetKind() == resourcesv1.TaskRowKind_TASK_ROW_KIND_KERNEL:
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("kernel: the kernel cannot be ended"))
	case allows(row, resourcesv1.TaskAction_TASK_ACTION_STOP_SESSION):
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("stop-session: an agent is stopped through its session"))
	case !allows(row, resourcesv1.TaskAction_TASK_ACTION_END_TASK):
		return nil, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("not-endable: a %s row is not ended from the task manager", row.GetKind()))
	}
	if row.GetKind() == resourcesv1.TaskRowKind_TASK_ROW_KIND_PLUGIN {
		if err := s.needKernel(); err != nil {
			return nil, err
		}
		id := row.GetPluginId()
		if id == s.selfID {
			s.selfLater(func(ctx context.Context) {
				_, _ = s.kernel.EndPluginProcess(ctx, connect.NewRequest(&kernelv1.EndPluginProcessRequest{PluginId: id}))
			})
			out.Detail = "the task manager ends itself after answering"
			return connect.NewResponse(out), nil
		}
		cctx, cancel := context.WithTimeout(ctx, actionTimeout)
		defer cancel()
		res, err := s.kernel.EndPluginProcess(cctx, connect.NewRequest(&kernelv1.EndPluginProcessRequest{PluginId: id}))
		if err != nil {
			return nil, err
		}
		out.Detail = fmt.Sprintf("plugin %s ended (pid %d)", id, res.Msg.GetStoppedPid())
		return connect.NewResponse(out), nil
	}
	g, ok := s.groupOf(snap, row.GetKey())
	if !ok {
		return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("no owner for %q", row.GetKey()))
	}
	cctx, cancel := context.WithTimeout(ctx, actionTimeout)
	defer cancel()
	res, err := s.owners.Client(g.capability).EndOwnedProcessGroup(cctx, connect.NewRequest(&resourcesv1.EndOwnedProcessGroupRequest{GroupId: g.group.GetId()}))
	if err != nil {
		return nil, err
	}
	out.Detail = res.Msg.GetDetail()
	return connect.NewResponse(out), nil
}

// releaseTargets resolves which rows a release covers: none asked = Vantaloom itself (the kernel, every plugin process
// and Chromium); the Vantaloom header stands for the same.
func releaseTargets(rows []*resourcesv1.TaskRow, keys []string) ([]*resourcesv1.TaskRow, error) {
	all := len(keys) == 0
	for _, k := range keys {
		if k == vantaloomKey {
			all = true
		}
	}
	var out []*resourcesv1.TaskRow
	if all {
		for _, r := range leafRows(rows) {
			if allows(r, resourcesv1.TaskAction_TASK_ACTION_RELEASE_MEMORY) {
				out = append(out, r)
			}
		}
		return out, nil
	}
	for _, k := range keys {
		r := findRow(rows, k)
		if r == nil {
			return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("no row %q in the latest pass", k))
		}
		if !allows(r, resourcesv1.TaskAction_TASK_ACTION_RELEASE_MEMORY) {
			return nil, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("a %s row has no memory release", r.GetKind()))
		}
		out = append(out, r)
	}
	return out, nil
}

func (s *Service) ReleaseMemory(ctx context.Context, req *connect.Request[resourcesv1.ReleaseMemoryRequest]) (*connect.Response[resourcesv1.ReleaseMemoryResponse], error) {
	before, err := s.freshPass(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeUnavailable, err)
	}
	beforeRows := buildRows(before)
	targets, err := releaseTargets(beforeRows, req.Msg.GetRowKeys())
	if err != nil {
		return nil, err
	}
	results := map[string]*resourcesv1.MemoryRelease{}
	var goIDs []string
	goRow := map[string]string{} // plugin id (or "kernel") → row key
	for _, r := range targets {
		results[r.GetKey()] = &resourcesv1.MemoryRelease{RowKey: r.GetKey(), Label: r.GetLabel(), Kind: r.GetKind(), Before: r.GetUsage().GetMemoryBytes()}
		switch r.GetKind() {
		case resourcesv1.TaskRowKind_TASK_ROW_KIND_KERNEL:
			goIDs = append(goIDs, kernelPluginID)
			goRow[kernelPluginID] = r.GetKey()
		case resourcesv1.TaskRowKind_TASK_ROW_KIND_PLUGIN:
			goIDs = append(goIDs, r.GetPluginId())
			goRow[r.GetPluginId()] = r.GetKey()
		}
	}
	if len(goIDs) > 0 {
		if s.kernel == nil {
			for _, id := range goIDs {
				results[goRow[id]].Error = "no kernel"
			}
		} else {
			cctx, cancel := context.WithTimeout(ctx, actionTimeout)
			res, err := s.kernel.ReleasePluginMemory(cctx, connect.NewRequest(&kernelv1.ReleasePluginMemoryRequest{PluginIds: goIDs}))
			cancel()
			if err != nil {
				for _, id := range goIDs {
					results[goRow[id]].Error = err.Error()
				}
			} else {
				for _, pr := range res.Msg.GetResults() {
					if m := results[goRow[pr.GetPluginId()]]; m != nil {
						m.GoBefore, m.GoAfter, m.Error = pr.GetBefore(), pr.GetAfter(), pr.GetError()
					}
				}
			}
		}
	}
	for _, r := range targets {
		if r.GetKind() != resourcesv1.TaskRowKind_TASK_ROW_KIND_BROWSER {
			continue
		}
		g, ok := s.groupOf(before, r.GetKey())
		if !ok {
			results[r.GetKey()].Error = "no owner"
			continue
		}
		cctx, cancel := context.WithTimeout(ctx, actionTimeout)
		_, err := s.owners.Client(g.capability).ReleaseOwnedMemory(cctx, connect.NewRequest(&resourcesv1.ReleaseOwnedMemoryRequest{GroupId: g.group.GetId()}))
		cancel()
		if err != nil {
			results[r.GetKey()].Error = err.Error()
		}
	}
	if s.releaseSettle > 0 {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(s.releaseSettle):
		}
	}
	after, err := s.freshPass(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeUnavailable, err)
	}
	afterRows := buildRows(after)
	out := &resourcesv1.ReleaseMemoryResponse{}
	var tb, ta procstat.Reading
	tb, ta = procstat.Reading{OK: true}, procstat.Reading{OK: true}
	for _, r := range targets {
		m := results[r.GetKey()]
		if ar := findRow(afterRows, r.GetKey()); ar != nil {
			m.After = ar.GetUsage().GetMemoryBytes()
		} else {
			m.After = &resourcesv1.Reading{Available: true} // the process went away
		}
		addReading(&tb, readingOf(m.GetBefore()))
		addReading(&ta, readingOf(m.GetAfter()))
		out.Results = append(out.Results, m)
	}
	out.TotalBefore, out.TotalAfter = readingProto(tb), readingProto(ta)
	return connect.NewResponse(out), nil
}

// addReading sums readings; one missing makes the sum missing (no partial sum passed off as the whole).
func addReading(sum *procstat.Reading, r procstat.Reading) {
	if !sum.OK {
		return
	}
	if !r.OK {
		*sum = procstat.Reading{Reason: r.Reason}
		return
	}
	sum.Value += r.Value
}

var priorityOfProto = map[resourcesv1.ProcessPriority]proc.Priority{
	resourcesv1.ProcessPriority_PROCESS_PRIORITY_NORMAL:       proc.PriorityNormal,
	resourcesv1.ProcessPriority_PROCESS_PRIORITY_BELOW_NORMAL: proc.PriorityBelowNormal,
	resourcesv1.ProcessPriority_PROCESS_PRIORITY_IDLE:         proc.PriorityIdle,
}

func (s *Service) SetTaskPriority(ctx context.Context, req *connect.Request[resourcesv1.SetTaskPriorityRequest]) (*connect.Response[resourcesv1.SetTaskPriorityResponse], error) {
	p, ok := priorityOfProto[req.Msg.GetPriority()]
	if !ok {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("priority: normal, below normal or idle"))
	}
	row, _, err := s.rowOf(ctx, req.Msg.GetRowKey())
	if err != nil {
		return nil, err
	}
	if !allows(row, resourcesv1.TaskAction_TASK_ACTION_SET_PRIORITY) {
		return nil, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("a %s row keeps its priority", row.GetKind()))
	}
	out := &resourcesv1.SetTaskPriorityResponse{RowKey: row.GetKey()}
	for _, pid := range row.GetPids() {
		if err := s.prio.Set(int(pid), p); err != nil {
			out.Problems = append(out.Problems, err.Error())
			continue
		}
		out.Changed++
	}
	if actual, err := s.prio.Get(int(row.GetRootPid())); err == nil {
		out.Actual = priorityProto(actual)
	}
	if out.Changed == 0 {
		return nil, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("no process changed: %s", strings.Join(out.Problems, "; ")))
	}
	return connect.NewResponse(out), nil
}
