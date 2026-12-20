package service

import (
	"sort"
	"time"

	resourcesv1 "vantaloom.dev/proto/gen/vantaloom/resources/v1"
	"vantaloom.dev/sdk/go/procstat"
)

// The watchdog's rule, per (group of processes, metric):
//   - a reading at or over the threshold, sample after sample, for the sustain time → alert;
//   - an alert ends once readings stay under threshold × clear ratio for the clear time; readings between the two
//     keep it (hysteresis: no flicker around the threshold);
//   - a missing reading is never "over": it breaks a run towards an alert, and during an alert it counts as "not
//     over" (without evidence the alert does not stay forever);
//   - a group that is gone (its processes exited) loses its alert at once.

// Thresholds are the settings in the units readings come in. A zero threshold is not watched.
type Thresholds struct {
	CPU        float64 // percent of the whole machine
	Memory     float64 // bytes
	GPU        float64 // percent of the busiest engine
	Sustain    time.Duration
	Clear      time.Duration
	ClearRatio float64 // 0–1
}

// Watched is one group of processes as one sample saw it.
type Watched struct {
	Key            string
	ConversationID string
	GroupID        string
	Kind           resourcesv1.ProcessGroupKind
	Label          string
	Background     bool
	Usage          procstat.Usage
}

type stateKey struct {
	group  string
	metric resourcesv1.ResourceMetric
}

type alertState struct {
	aboveSince time.Time
	alerting   bool
	since      time.Time
	belowSince time.Time
	value      float64
}

// Watchdog keeps the per-(group, metric) states between samples. Not safe for concurrent use.
type Watchdog struct {
	states map[stateKey]*alertState
}

func NewWatchdog() *Watchdog { return &Watchdog{states: map[stateKey]*alertState{}} }

var metrics = []resourcesv1.ResourceMetric{
	resourcesv1.ResourceMetric_RESOURCE_METRIC_CPU,
	resourcesv1.ResourceMetric_RESOURCE_METRIC_MEMORY,
	resourcesv1.ResourceMetric_RESOURCE_METRIC_GPU,
}

func pick(u procstat.Usage, th Thresholds, m resourcesv1.ResourceMetric) (procstat.Reading, float64) {
	switch m {
	case resourcesv1.ResourceMetric_RESOURCE_METRIC_CPU:
		return u.CPU, th.CPU
	case resourcesv1.ResourceMetric_RESOURCE_METRIC_MEMORY:
		return u.Memory, th.Memory
	default:
		return u.GPU, th.GPU
	}
}

// Observe feeds one sample and returns the alerts that stand after it (conversation, group, metric order).
func (w *Watchdog) Observe(at time.Time, watched []Watched, th Thresholds) []*resourcesv1.WatchdogAlert {
	seen := map[stateKey]bool{}
	var out []*resourcesv1.WatchdogAlert
	for _, g := range watched {
		for _, m := range metrics {
			r, limit := pick(g.Usage, th, m)
			if limit <= 0 {
				continue
			}
			k := stateKey{g.Key, m}
			seen[k] = true
			st := w.states[k]
			if st == nil {
				st = &alertState{}
				w.states[k] = st
			}
			st.step(at, r, limit, th)
			if st.alerting {
				out = append(out, &resourcesv1.WatchdogAlert{
					ConversationId: g.ConversationID,
					GroupId:        g.GroupID,
					Kind:           g.Kind,
					Label:          g.Label,
					Background:     g.Background,
					Metric:         m,
					Value:          st.value,
					Threshold:      limit,
					SinceUnixMs:    st.since.UnixMilli(),
				})
			}
		}
	}
	for k := range w.states {
		if !seen[k] {
			delete(w.states, k)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.ConversationId != b.ConversationId {
			return a.ConversationId < b.ConversationId
		}
		if a.GroupId != b.GroupId {
			return a.GroupId < b.GroupId
		}
		return a.Metric < b.Metric
	})
	return out
}

func (st *alertState) step(at time.Time, r procstat.Reading, limit float64, th Thresholds) {
	if !st.alerting {
		if r.OK && r.Value >= limit {
			if st.aboveSince.IsZero() {
				st.aboveSince = at
			}
			st.value = r.Value
			if at.Sub(st.aboveSince) >= th.Sustain {
				st.alerting, st.since, st.belowSince = true, st.aboveSince, time.Time{}
			}
			return
		}
		st.aboveSince = time.Time{}
		return
	}
	if r.OK {
		st.value = r.Value
	}
	if r.OK && r.Value >= limit*th.ClearRatio {
		st.belowSince = time.Time{}
		return
	}
	if st.belowSince.IsZero() {
		st.belowSince = at
	}
	if at.Sub(st.belowSince) >= th.Clear {
		*st = alertState{}
	}
}
