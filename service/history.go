package service

import (
	"sort"
	"sync"
	"time"

	resourcesv1 "vantaloom.dev/proto/gen/vantaloom/resources/v1"
	"vantaloom.dev/sdk/go/procstat"
)

// perfPoints is how many whole-machine samples the performance page gets (a minute at the task manager's 1 s).
const perfPoints = 60

// perfHistory keeps the latest whole-machine samples (each machine its own: the page has a curve at once after
// switching machines).
type perfHistory struct {
	mu      sync.Mutex
	samples []*resourcesv1.SystemSample
	limit   int
	total   uint64
}

func newPerfHistory(limit int) *perfHistory { return &perfHistory{limit: limit} }

func (p *perfHistory) add(at time.Time, sys procstat.SystemUsage) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.samples = append(p.samples, &resourcesv1.SystemSample{
		AtUnixMs:                     at.UnixMilli(),
		CpuPercent:                   readingProto(sys.CPU),
		MemoryUsedBytes:              readingProto(sys.MemoryUsed),
		GpuPercent:                   readingProto(sys.GPU),
		DiskReadBytesPerSecond:       readingProto(sys.DiskRead),
		DiskWriteBytesPerSecond:      readingProto(sys.DiskWrite),
		NetworkReceiveBytesPerSecond: readingProto(sys.NetReceive),
		NetworkSendBytesPerSecond:    readingProto(sys.NetSend),
	})
	if sys.MemoryTotal > 0 {
		p.total = sys.MemoryTotal
	}
	if over := len(p.samples) - p.limit; over > 0 {
		p.samples = append(p.samples[:0:0], p.samples[over:]...)
	}
}

func (p *perfHistory) list() ([]*resourcesv1.SystemSample, uint64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]*resourcesv1.SystemSample(nil), p.samples...), p.total
}

// ---- insight ----

const (
	insightMinutes = 60
	insightMaxRows = 512
	// maxStep caps how much time one sample stands for (a pass after a long pause must not count as the whole pause).
	maxStep = time.Minute
)

// metricTotals is one metric over a stretch of time.
type metricTotals struct {
	weighted float64 // value × seconds, over the seconds the value was readable
	seconds  float64 // seconds the value was readable
	peak     float64
	seenPeak bool
	high     float64 // seconds at or over the watchdog threshold
}

func (m *metricTotals) add(r procstat.Reading, dt float64, threshold float64) {
	if !r.OK {
		return
	}
	if !m.seenPeak || r.Value > m.peak {
		m.peak, m.seenPeak = r.Value, true
	}
	m.weighted += r.Value * dt
	m.seconds += dt
	if threshold > 0 && r.Value >= threshold {
		m.high += dt
	}
}

func (m *metricTotals) merge(o metricTotals) {
	m.weighted += o.weighted
	m.seconds += o.seconds
	m.high += o.high
	if o.seenPeak && (!m.seenPeak || o.peak > m.peak) {
		m.peak, m.seenPeak = o.peak, true
	}
}

type minuteBucket struct {
	minute   int64
	observed float64
	cpu      metricTotals
	memory   metricTotals
	gpu      metricTotals
}

type insightRow struct {
	kind         resourcesv1.TaskRowKind
	label        string
	conversation string
	plugin       string
	background   bool
	lastSeen     time.Time
	buckets      []*minuteBucket // oldest first, at most insightMinutes
}

// insightStore keeps, per row, one bucket a minute for the last hour: time-weighted sums, peaks and the seconds over
// the watchdog's thresholds. Each sample stands for the time since the previous one, so a task manager polling every
// second does not outweigh the watchdog's every five.
type insightStore struct {
	mu   sync.Mutex
	rows map[string]*insightRow
}

func newInsightStore() *insightStore { return &insightStore{rows: map[string]*insightRow{}} }

func readingOf(r *resourcesv1.Reading) procstat.Reading {
	if r == nil || !r.GetAvailable() {
		return procstat.Reading{Reason: r.GetReason()}
	}
	return procstat.Reading{OK: true, Value: r.GetValue()}
}

// observe folds one pass in. prevAt is the previous pass (zero: this one counts for its peaks only).
func (s *insightStore) observe(at, prevAt time.Time, rows []*resourcesv1.TaskRow, th Thresholds) {
	dt := 0.0
	if !prevAt.IsZero() && at.After(prevAt) {
		dt = min(at.Sub(prevAt), maxStep).Seconds()
	}
	minute := at.Unix() / 60
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range rows {
		ir := s.rows[r.GetKey()]
		if ir == nil {
			ir = &insightRow{}
			s.rows[r.GetKey()] = ir
		}
		ir.kind, ir.label, ir.conversation, ir.plugin, ir.background = r.GetKind(), r.GetLabel(), r.GetConversationId(), r.GetPluginId(), r.GetBackground()
		ir.lastSeen = at
		var b *minuteBucket
		if n := len(ir.buckets); n > 0 && ir.buckets[n-1].minute == minute {
			b = ir.buckets[n-1]
		} else {
			b = &minuteBucket{minute: minute}
			ir.buckets = append(ir.buckets, b)
		}
		b.observed += dt
		u := r.GetUsage()
		b.cpu.add(readingOf(u.GetCpuPercent()), dt, th.CPU)
		b.memory.add(readingOf(u.GetMemoryBytes()), dt, th.Memory)
		b.gpu.add(readingOf(u.GetGpuPercent()), dt, th.GPU)
	}
	s.pruneLocked(at)
}

func (s *insightStore) pruneLocked(at time.Time) {
	oldest := at.Unix()/60 - insightMinutes + 1
	for key, ir := range s.rows {
		i := 0
		for i < len(ir.buckets) && ir.buckets[i].minute < oldest {
			i++
		}
		ir.buckets = ir.buckets[i:]
		if len(ir.buckets) == 0 {
			delete(s.rows, key)
		}
	}
	if over := len(s.rows) - insightMaxRows; over > 0 {
		keys := make([]string, 0, len(s.rows))
		for k := range s.rows {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool { return s.rows[keys[i]].lastSeen.Before(s.rows[keys[j]].lastSeen) })
		for _, k := range keys[:over] {
			delete(s.rows, k)
		}
	}
}

// query ranks the rows by their average of a metric over the last window minutes.
func (s *insightStore) query(now time.Time, window time.Duration, metric resourcesv1.ResourceMetric, limit int) []*resourcesv1.InsightEntry {
	since := now.Add(-window).Unix() / 60
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []*resourcesv1.InsightEntry
	for key, ir := range s.rows {
		var tot metricTotals
		observed := 0.0
		for _, b := range ir.buckets {
			if b.minute < since {
				continue
			}
			observed += b.observed
			switch metric {
			case resourcesv1.ResourceMetric_RESOURCE_METRIC_MEMORY:
				tot.merge(b.memory)
			case resourcesv1.ResourceMetric_RESOURCE_METRIC_GPU:
				tot.merge(b.gpu)
			default:
				tot.merge(b.cpu)
			}
		}
		if !tot.seenPeak {
			continue
		}
		avg := tot.peak
		if tot.seconds > 0 {
			avg = tot.weighted / tot.seconds
		}
		out = append(out, &resourcesv1.InsightEntry{
			RowKey: key, Kind: ir.kind, Label: ir.label, ConversationId: ir.conversation, PluginId: ir.plugin,
			Background: ir.background, Average: avg, Peak: tot.peak, HighSeconds: uint32(tot.high + 0.5),
			ObservedSeconds: uint32(observed + 0.5), LastSeenUnixMs: ir.lastSeen.UnixMilli(),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].GetAverage() != out[j].GetAverage() {
			return out[i].GetAverage() > out[j].GetAverage()
		}
		return out[i].GetRowKey() < out[j].GetRowKey()
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}
