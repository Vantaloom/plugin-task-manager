// Package service is the task manager (L72; the resource watchdog L51 is its sub-function) and the collector behind
// conversation resources (L50). Each pass asks every process owner (`resources.processes.*`) which processes it runs
// and the kernel which process each plugin has, measures them in one system sample (sdk/go/procstat) with every
// process claimed by exactly one row (conversation groups first, then Vantaloom's resident services, then the plugin
// processes, then the kernel), keeps per-run peaks, feeds the watchdog, the performance history and the insight
// buckets — and carries out the relief actions (end task, release memory, priority, plugin sleep / restart, GC).
package service

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/encoding/protojson"

	kernelv1 "vantaloom.dev/proto/gen/vantaloom/kernel/v1"
	"vantaloom.dev/proto/gen/vantaloom/kernel/v1/kernelv1connect"
	resourcesv1 "vantaloom.dev/proto/gen/vantaloom/resources/v1"
	"vantaloom.dev/proto/gen/vantaloom/resources/v1/resourcesv1connect"
	"vantaloom.dev/sdk/go/config"
	"vantaloom.dev/sdk/go/node"
	"vantaloom.dev/sdk/go/proc"
	"vantaloom.dev/sdk/go/procstat"
)

// AlertsTopic carries the watchdog alerts of this machine (protojson of WatchdogAlerts); the kernel retracts it when
// the plugin stops (= no alerts).
const AlertsTopic = "task-manager.watchdog-alerts"

const (
	// freshFor: the task manager polls about every second, a conversation's details about every 1.5 s; samples
	// closer than this are shared.
	freshFor = 750 * time.Millisecond
	// ownerTimeout bounds one owner's answer (a sample waits for all of them); kernelTimeout the kernel's.
	ownerTimeout  = 3 * time.Second
	kernelTimeout = 3 * time.Second
	// slowSample: a pass (owners + sample) slower than this stretches the next wait to 20× its duration (≤ 5 % duty).
	slowSample  = 200 * time.Millisecond
	minBaseline = 15 * time.Second
)

// Claiming tiers (procstat.GroupSpec.Tier): a process belongs to the first tier that reaches it.
const (
	tierConversation = 0 // agent, command, terminal groups
	tierService      = 1 // pty daemon, Chromium, MCP servers
	tierPlugin       = 2 // plugin process trees
)

// Sampler measures processes (procstat.Sampler; fakes in tests).
type Sampler interface {
	Sample(procstat.Request) (*procstat.Result, error)
	TotalMemory() (uint64, error)
	CommandLines(map[int]int64) map[int]procstat.CommandLine
}

// Priorities reads and sets process scheduling priorities (sdk/go/proc; fakes in tests).
type Priorities interface {
	Set(pid int, p proc.Priority) error
	Get(pid int) (proc.Priority, error)
}

type osPriorities struct{}

func (osPriorities) Set(pid int, p proc.Priority) error { return proc.SetProcessPriority(pid, p) }
func (osPriorities) Get(pid int) (proc.Priority, error) { return proc.ProcessPriority(pid) }

// OSPriorities is the real priority control.
func OSPriorities() Priorities { return osPriorities{} }

// Marker is told when the alerts changed (plugin.TopicPublisher).
type Marker interface{ Mark() }

// Options wires a Service.
type Options struct {
	DataDir string
	NodeID  string
	Owners  Owners
	Sampler Sampler
	// Kernel is the kernel's plugin process control (nil: no plugin rows, plugin actions fail).
	Kernel     kernelv1connect.KernelProcessServiceClient
	Priorities Priorities
	// KernelPID roots "Vantaloom itself" (the kernel; every plugin below it has its own row).
	KernelPID int
	// SelfID is this plugin's id: restarting or ending it answers first and acts afterwards.
	SelfID string
	// ReleaseSettle is how long a memory release waits before measuring again (Chromium purges asynchronously).
	ReleaseSettle time.Duration
	// SchedulingPriority is this watchdog process's own OS scheduling priority (e.g. "HIGH_PRIORITY_CLASS", "nice 0").
	SchedulingPriority string
	// SchedulingPriorityNote explains why priority could not be raised (e.g. non-root POSIX without CAP_SYS_NICE).
	SchedulingPriorityNote string
	Now                    func() time.Time
}

type ownedGroup struct {
	key        string // owner plugin + "/" + group id: unique across owners
	plugin     string
	capability string
	group      *resourcesv1.OwnedProcessGroup
}

func (g ownedGroup) tier() int {
	switch g.group.GetKind() {
	case resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_SERVICE, resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_BROWSER,
		resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_MCP_SERVER:
		return tierService
	}
	return tierConversation
}

type snapshot struct {
	at        time.Time
	groups    []ownedGroup
	plugins   []*kernelv1.PluginProcess // every plugin the kernel listed
	kernelPID int
	result    *procstat.Result // nil: not sampled; result.SelfPIDs = the kernel and what no plugin row claimed
	problems  []string
}

// pluginKey is a plugin process's row key.
func pluginKey(id string) string { return "plugin:" + id }

// Service implements ResourceWatchdogService and TaskManagerService and runs the watchdog loop.
type Service struct {
	resourcesv1connect.UnimplementedResourceWatchdogServiceHandler
	resourcesv1connect.UnimplementedTaskManagerServiceHandler

	owners                 Owners
	nodeID                 string
	sampler                Sampler
	kernel        kernelv1connect.KernelProcessServiceClient
	prio          Priorities
	kernelPID              int
	selfID                 string
	releaseSettle          time.Duration
	schedulingPriority     string
	schedulingPriorityNote string
	now                    func() time.Time
	settings      *config.Store[Settings]
	wake          chan struct{}

	// collectMu makes passes one at a time (a poll that finds a fresh pass reuses it).
	collectMu sync.Mutex
	last      *snapshot
	peaks     map[string]*peak
	perf      *perfHistory
	insight   *insightStore

	mu        sync.Mutex
	watchdog  *Watchdog
	alerts    *resourcesv1.WatchdogAlerts
	signature string
	marker    Marker
	lastLog   string
}

func New(opts Options) (*Service, error) {
	if err := migrateLegacySettings(opts.DataDir); err != nil {
		return nil, fmt.Errorf("carry the resource watchdog's settings over: %w", err)
	}
	store, err := config.LoadStore(settingsPath(opts.DataDir), DefaultSettings)
	if err != nil {
		return nil, err
	}
	if cur, _ := store.Get(); cur.validate() != nil {
		return nil, fmt.Errorf("watchdog settings: %w", cur.validate())
	}
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	prio := opts.Priorities
	if prio == nil {
		prio = osPriorities{}
	}
	resolvedNodeID := strings.TrimSpace(opts.NodeID)
	if resolvedNodeID == "" {
		resolvedNodeID = node.LocalID
	}
	return &Service{
		owners:                 opts.Owners,
		nodeID:                 resolvedNodeID,
		sampler:                opts.Sampler,
		kernel:                 opts.Kernel,
		prio:                   prio,
		kernelPID:              opts.KernelPID,
		selfID:                 opts.SelfID,
		releaseSettle:          opts.ReleaseSettle,
		schedulingPriority:     opts.SchedulingPriority,
		schedulingPriorityNote: opts.SchedulingPriorityNote,
		now:                    now,
		settings:               store,
		wake:                   make(chan struct{}, 1),
		peaks:                  map[string]*peak{},
		perf:                   newPerfHistory(perfPoints),
		insight:                newInsightStore(),
		watchdog:               NewWatchdog(),
		alerts:                 &resourcesv1.WatchdogAlerts{NodeId: resolvedNodeID},
	}, nil
}

func (s *Service) effectiveNodeID() string {
	if id := strings.TrimSpace(s.nodeID); id != "" {
		return id
	}
	return node.LocalID
}

func settingsPath(dataDir string) string {
	return filepath.Join(dataDir, "task-manager", "watchdog.json")
}

// SetMarker installs who hears about alert changes (the topic publisher).
func (s *Service) SetMarker(m Marker) {
	s.mu.Lock()
	s.marker = m
	s.mu.Unlock()
}

// AlertsPayload is the topic payload: protojson of the current alerts.
func (s *Service) AlertsPayload() any {
	s.mu.Lock()
	b, err := protojson.Marshal(s.alerts)
	s.mu.Unlock()
	if err != nil {
		return json.RawMessage(`{}`)
	}
	return json.RawMessage(b)
}

// Run samples on the configured interval until ctx ends.
func (s *Service) Run(ctx context.Context) {
	for {
		began := time.Now()
		if err := s.Tick(ctx); err != nil && ctx.Err() == nil {
			s.logOnce(fmt.Sprintf("watch pass failed: %v", err))
		}
		took := time.Since(began)
		cur, _ := s.settings.Get()
		wait := cur.interval()
		if took > slowSample {
			wait = max(wait, 20*took)
			log.Printf("[task-manager] a pass took %v; next one in %v", took, wait)
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-s.wake:
			timer.Stop()
		case <-timer.C:
		}
	}
}

func (s *Service) logOnce(line string) {
	s.mu.Lock()
	same := s.lastLog == line
	s.lastLog = line
	s.mu.Unlock()
	if !same {
		log.Printf("[task-manager] %s", line)
	}
}

// Tick is one watchdog pass: ask the running owners and the kernel, sample, update alerts, history and insight.
func (s *Service) Tick(ctx context.Context) error {
	s.collectMu.Lock()
	defer s.collectMu.Unlock()
	snap, err := s.collectLocked(ctx, false)
	if err != nil {
		return err
	}
	s.commitLocked(snap)
	return nil
}

// withLatest runs read on a pass no older than freshFor (taking a new one, asking every owner, if needed), with the
// pass and the peaks held still.
func (s *Service) withLatest(ctx context.Context, read func(*snapshot)) error {
	s.collectMu.Lock()
	defer s.collectMu.Unlock()
	if s.last == nil || s.last.result == nil || s.now().Sub(s.last.at) >= freshFor {
		snap, err := s.collectLocked(ctx, true)
		if err != nil {
			return err
		}
		s.commitLocked(snap)
	}
	read(s.last)
	return nil
}

// freshPass takes a new pass whatever the last one's age (before / after an action).
func (s *Service) freshPass(ctx context.Context) (*snapshot, error) {
	s.collectMu.Lock()
	defer s.collectMu.Unlock()
	snap, err := s.collectLocked(ctx, true)
	if err != nil {
		return nil, err
	}
	s.commitLocked(snap)
	return snap, nil
}

// commitLocked makes a pass the latest one and feeds the watchdog, the performance history and the insight.
func (s *Service) commitLocked(snap *snapshot) {
	prevAt := time.Time{}
	if s.last != nil && s.last.result != nil {
		prevAt = s.last.at
	}
	s.last = snap
	th := s.currentThresholds()
	s.evaluate(snap, th)
	if snap.result == nil {
		return
	}
	s.perf.add(snap.at, snap.result.System)
	s.insight.observe(snap.at, prevAt, leafRows(buildRows(snap)), th)
}

func (s *Service) currentThresholds() Thresholds {
	cur, _ := s.settings.Get()
	total, _ := s.sampler.TotalMemory()
	return cur.thresholds(total)
}

// listPlugins asks the kernel for the plugin processes (nil without a kernel).
func (s *Service) listPlugins(ctx context.Context) ([]*kernelv1.PluginProcess, error) {
	if s.kernel == nil {
		return nil, nil
	}
	cctx, cancel := context.WithTimeout(ctx, kernelTimeout)
	defer cancel()
	res, err := s.kernel.ListPluginProcesses(cctx, connect.NewRequest(&kernelv1.ListPluginProcessesRequest{}))
	if err != nil {
		return nil, err
	}
	return res.Msg.GetPlugins(), nil
}

// collectLocked asks the owners (all of them when force; otherwise the running ones) and the kernel, and samples.
func (s *Service) collectLocked(ctx context.Context, force bool) (*snapshot, error) {
	owners, err := s.owners.List(ctx, force)
	if err != nil {
		return nil, fmt.Errorf("list process owners: %w", err)
	}
	snap := &snapshot{kernelPID: s.kernelPID}
	type answer struct {
		owner Owner
		res   *resourcesv1.ListOwnedProcessesResponse
		err   error
	}
	answers := make([]answer, len(owners))
	var wg sync.WaitGroup
	for i, o := range owners {
		wg.Add(1)
		go func(i int, o Owner) {
			defer wg.Done()
			cCtx, cancel := context.WithTimeout(ctx, ownerTimeout)
			defer cancel()
			res, err := s.owners.Client(o.Capability).ListOwnedProcesses(cCtx, connect.NewRequest(&resourcesv1.ListOwnedProcessesRequest{}))
			if err != nil {
				answers[i] = answer{owner: o, err: err}
				return
			}
			answers[i] = answer{owner: o, res: res.Msg}
		}(i, o)
	}
	plugins, perr := s.listPlugins(ctx)
	wg.Wait()
	if perr != nil {
		snap.problems = append(snap.problems, fmt.Sprintf("kernel: %v", perr))
	}
	snap.plugins = plugins

	req := procstat.Request{}
	if s.kernelPID > 0 {
		req.SelfRoots = []int{s.kernelPID}
	}
	for _, a := range answers {
		if a.err != nil {
			snap.problems = append(snap.problems, fmt.Sprintf("%s: %v", a.owner.PluginID, a.err))
			continue
		}
		for _, p := range a.res.GetProblems() {
			snap.problems = append(snap.problems, a.owner.PluginID+": "+p)
		}
		for _, g := range a.res.GetGroups() {
			if g.GetRootPid() <= 0 {
				continue
			}
			og := ownedGroup{key: a.owner.PluginID + "/" + g.GetId(), plugin: a.owner.PluginID, capability: a.owner.Capability, group: g}
			snap.groups = append(snap.groups, og)
			members := make([]int, 0, len(g.GetMemberPids()))
			for _, pid := range g.GetMemberPids() {
				members = append(members, int(pid))
			}
			req.Groups = append(req.Groups, procstat.GroupSpec{Key: og.key, RootPID: int(g.GetRootPid()), MemberPIDs: members, Tier: og.tier()})
		}
	}
	for _, p := range plugins {
		if p.GetPid() > 0 {
			req.Groups = append(req.Groups, procstat.GroupSpec{Key: pluginKey(p.GetPluginId()), RootPID: int(p.GetPid()), Tier: tierPlugin})
		}
	}
	cur, _ := s.settings.Get()
	req.MaxBaselineAge = max(minBaseline, 3*cur.interval())
	res, err := s.sampler.Sample(req)
	if err != nil {
		return nil, fmt.Errorf("sample processes: %w", err)
	}
	snap.at = res.At
	snap.result = res
	s.updatePeaks(snap)
	return snap, nil
}
