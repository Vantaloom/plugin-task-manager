package service

import (
	"context"
	"errors"
	"sort"
	"strings"
	"time"

	"connectrpc.com/connect"

	kernelv1 "vantaloom.dev/proto/gen/vantaloom/kernel/v1"
	resourcesv1 "vantaloom.dev/proto/gen/vantaloom/resources/v1"
	"vantaloom.dev/sdk/go/procstat"
)

// pluginMemory is a plugin row's private memory in a pass.
func pluginMemory(snap *snapshot, id string) *resourcesv1.Reading {
	if snap == nil || snap.result == nil {
		return &resourcesv1.Reading{Reason: procstat.ReasonWarmingUp}
	}
	g, ok := snap.result.Groups[pluginKey(id)]
	if !ok {
		return &resourcesv1.Reading{Available: true}
	}
	return readingProto(g.Usage.Memory)
}

func pluginIDArg(id string) (string, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return "", connect.NewError(connect.CodeInvalidArgument, errors.New("plugin id required"))
	}
	return id, nil
}

func (s *Service) SleepPlugin(ctx context.Context, req *connect.Request[resourcesv1.SleepPluginRequest]) (*connect.Response[resourcesv1.SleepPluginResponse], error) {
	id, err := pluginIDArg(req.Msg.GetPluginId())
	if err != nil {
		return nil, err
	}
	if err := s.needKernel(); err != nil {
		return nil, err
	}
	var before *resourcesv1.Reading
	_ = s.withLatest(ctx, func(snap *snapshot) { before = pluginMemory(snap, id) })
	if id == s.selfID {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("the task manager holds a lease while it watches: it does not go to sleep"))
	}
	cctx, cancel := context.WithTimeout(ctx, actionTimeout)
	defer cancel()
	res, err := s.kernel.SleepPluginProcess(cctx, connect.NewRequest(&kernelv1.SleepPluginProcessRequest{PluginId: id}))
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&resourcesv1.SleepPluginResponse{Plugin: res.Msg.GetPlugin(), MemoryBefore: before}), nil
}

func (s *Service) RestartPlugin(ctx context.Context, req *connect.Request[resourcesv1.RestartPluginRequest]) (*connect.Response[resourcesv1.RestartPluginResponse], error) {
	id, err := pluginIDArg(req.Msg.GetPluginId())
	if err != nil {
		return nil, err
	}
	if err := s.needKernel(); err != nil {
		return nil, err
	}
	if id == s.selfID {
		s.selfLater(func(ctx context.Context) {
			_, _ = s.kernel.RestartPluginProcess(ctx, connect.NewRequest(&kernelv1.RestartPluginProcessRequest{PluginId: id}))
		})
		return connect.NewResponse(&resourcesv1.RestartPluginResponse{}), nil
	}
	cctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	res, err := s.kernel.RestartPluginProcess(cctx, connect.NewRequest(&kernelv1.RestartPluginProcessRequest{PluginId: id}))
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&resourcesv1.RestartPluginResponse{Plugin: res.Msg.GetPlugin()}), nil
}

func (s *Service) SleepIdlePlugins(ctx context.Context, _ *connect.Request[resourcesv1.SleepIdlePluginsRequest]) (*connect.Response[resourcesv1.SleepIdlePluginsResponse], error) {
	if err := s.needKernel(); err != nil {
		return nil, err
	}
	before, err := s.freshPass(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeUnavailable, err)
	}
	cctx, cancel := context.WithTimeout(ctx, actionTimeout)
	defer cancel()
	res, err := s.kernel.SleepIdlePluginProcesses(cctx, connect.NewRequest(&kernelv1.SleepIdlePluginProcessesRequest{}))
	if err != nil {
		return nil, err
	}
	sum := procstat.Reading{OK: true}
	for _, id := range res.Msg.GetPluginIds() {
		addReading(&sum, readingOf(pluginMemory(before, id)))
	}
	return connect.NewResponse(&resourcesv1.SleepIdlePluginsResponse{PluginIds: res.Msg.GetPluginIds(), MemoryBefore: readingProto(sum)}), nil
}

func (s *Service) UpdateGcSettings(ctx context.Context, req *connect.Request[resourcesv1.UpdateGcSettingsRequest]) (*connect.Response[resourcesv1.UpdateGcSettingsResponse], error) {
	if err := s.needKernel(); err != nil {
		return nil, err
	}
	cctx, cancel := context.WithTimeout(ctx, actionTimeout)
	defer cancel()
	res, err := s.kernel.UpdatePluginGcSettings(cctx, connect.NewRequest(&kernelv1.UpdatePluginGcSettingsRequest{Settings: req.Msg.GetSettings()}))
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&resourcesv1.UpdateGcSettingsResponse{Settings: res.Msg.GetSettings(), Applied: res.Msg.GetApplied()}), nil
}

func gcView(settings *kernelv1.GcSettings, defaults *kernelv1.GcTuning, id string) *resourcesv1.GcView {
	v := &resourcesv1.GcView{GcPercent: defaults.GetGcPercent(), MemoryLimitBytes: defaults.GetMemoryLimitBytes()}
	apply := func(t *kernelv1.GcTuning) {
		if t == nil {
			return
		}
		if t.GcPercent != nil {
			v.GcPercent, v.GcPercentOverridden = t.GetGcPercent(), true
		}
		if t.MemoryLimitBytes != nil {
			v.MemoryLimitBytes, v.MemoryLimitOverridden = t.GetMemoryLimitBytes(), true
		}
	}
	apply(settings.GetGlobal())
	apply(settings.GetOverrides()[id])
	return v
}

func (s *Service) ListTaskPlugins(ctx context.Context, _ *connect.Request[resourcesv1.ListTaskPluginsRequest]) (*connect.Response[resourcesv1.ListTaskPluginsResponse], error) {
	if err := s.needKernel(); err != nil {
		return nil, err
	}
	var snap *snapshot
	if err := s.withLatest(ctx, func(sn *snapshot) { snap = sn }); err != nil {
		return nil, connect.NewError(connect.CodeUnavailable, err)
	}
	cctx, cancel := context.WithTimeout(ctx, actionTimeout)
	defer cancel()
	gcRes, err := s.kernel.GetPluginGcSettings(cctx, connect.NewRequest(&kernelv1.GetPluginGcSettingsRequest{}))
	if err != nil {
		return nil, err
	}
	rtRes, err := s.kernel.GetPluginRuntimes(cctx, connect.NewRequest(&kernelv1.GetPluginRuntimesRequest{}))
	if err != nil {
		return nil, err
	}
	runtimes := map[string]*kernelv1.PluginRuntime{}
	for _, r := range rtRes.Msg.GetRuntimes() {
		runtimes[r.GetPluginId()] = r
	}
	settings, defaults := gcRes.Msg.GetSettings(), gcRes.Msg.GetDefaults()
	out := &resourcesv1.ListTaskPluginsResponse{
		NodeId: s.effectiveNodeID(), GcSettings: settings, GcDefaults: defaults, KernelGc: gcView(settings, defaults, kernelPluginID),
	}
	if r := runtimes[kernelPluginID]; r != nil {
		out.KernelRuntime = r.GetStats()
	}
	for _, p := range snap.plugins {
		if !p.GetHasBackend() {
			continue
		}
		tp := &resourcesv1.TaskPlugin{Process: p, Gc: gcView(settings, defaults, p.GetPluginId()), RowKey: pluginKey(p.GetPluginId())}
		if g, ok := snap.result.Groups[pluginKey(p.GetPluginId())]; ok && p.GetPid() > 0 {
			tp.Usage = usageProto(g.Usage)
		}
		if r := runtimes[p.GetPluginId()]; r != nil {
			tp.Runtime, tp.RuntimeError = r.GetStats(), r.GetError()
		}
		out.Plugins = append(out.Plugins, tp)
	}
	sort.Slice(out.Plugins, func(i, j int) bool {
		return out.Plugins[i].GetProcess().GetPluginId() < out.Plugins[j].GetProcess().GetPluginId()
	})
	return connect.NewResponse(out), nil
}
