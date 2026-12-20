package service

import (
	"testing"
	"time"

	resourcesv1 "vantaloom.dev/proto/gen/vantaloom/resources/v1"
	"vantaloom.dev/sdk/go/procstat"
)

var t0 = time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)

var testThresholds = Thresholds{
	CPU:        50,
	Memory:     1000,
	GPU:        0, // not watched
	Sustain:    30 * time.Second,
	Clear:      15 * time.Second,
	ClearRatio: 0.85,
}

func cpuGroup(v float64, ok bool) []Watched {
	r := procstat.Reading{OK: ok, Value: v}
	if !ok {
		r.Reason = procstat.ReasonWarmingUp
	}
	return []Watched{{
		Key: "terminal/command:1", ConversationID: "conv", GroupID: "terminal/command:1",
		Kind: resourcesv1.ProcessGroupKind_PROCESS_GROUP_KIND_COMMAND, Label: "npm run dev", Background: true,
		Usage: procstat.Usage{CPU: r, Memory: procstat.Reading{OK: true, Value: 10}, GPU: procstat.Reading{OK: true, Value: 99}, Processes: 1},
	}}
}

// feed observes one CPU reading every 5 s from t0 + start; it returns the alerts after the last one.
func feed(w *Watchdog, start time.Duration, values ...float64) []*resourcesv1.WatchdogAlert {
	var out []*resourcesv1.WatchdogAlert
	for i, v := range values {
		at := t0.Add(start + time.Duration(i)*5*time.Second)
		if v < 0 {
			out = w.Observe(at, cpuGroup(0, false), testThresholds)
		} else {
			out = w.Observe(at, cpuGroup(v, true), testThresholds)
		}
	}
	return out
}

func TestAnAlertNeedsTheReadingOverTheThresholdForTheWholeSustainTime(t *testing.T) {
	w := NewWatchdog()
	// 25 s over: not yet (t = 0 … 25).
	if got := feed(w, 0, 60, 70, 80, 90, 92, 95); len(got) != 0 {
		t.Fatalf("alert before the sustain time: %+v", got)
	}
	got := feed(w, 30*time.Second, 92)
	if len(got) != 1 {
		t.Fatalf("30 s over the threshold: %+v", got)
	}
	a := got[0]
	if a.Metric != resourcesv1.ResourceMetric_RESOURCE_METRIC_CPU || a.Value != 92 || a.Threshold != 50 ||
		a.SinceUnixMs != t0.UnixMilli() || a.Label != "npm run dev" || !a.Background || a.ConversationId != "conv" {
		t.Fatalf("alert = %+v", a)
	}
}

func TestADipUnderTheThresholdStartsTheRunOver(t *testing.T) {
	w := NewWatchdog()
	if got := feed(w, 0, 90, 90, 90, 40, 90, 90, 90, 90, 90, 90); len(got) != 0 {
		t.Fatalf("the dip at 15 s restarts the 30 s: %+v", got)
	}
	if got := feed(w, 50*time.Second, 90); len(got) != 1 {
		t.Fatalf("30 s after the dip: %+v", got)
	}
}

func TestMissingDataIsNeverAnAlarm(t *testing.T) {
	w := NewWatchdog()
	// Over, then a missing reading in the middle: the run does not survive it.
	if got := feed(w, 0, 90, 90, 90, -1, 90, 90, 90, 90, 90, 90); len(got) != 0 {
		t.Fatalf("missing data counted as over: %+v", got)
	}
	// Only missing readings: nothing, ever.
	w2 := NewWatchdog()
	if got := feed(w2, 0, -1, -1, -1, -1, -1, -1, -1, -1); len(got) != 0 {
		t.Fatalf("missing data raised an alert: %+v", got)
	}
}

func TestHysteresisKeepsTheAlertUntilItCalmsDown(t *testing.T) {
	w := NewWatchdog()
	feed(w, 0, 90, 90, 90, 90, 90, 90, 90) // alert at 30 s
	// 45 (≥ 42.5 = 85 % of 50) is under the threshold but in the band: stays, for as long as it lasts.
	if got := feed(w, 35*time.Second, 45, 45, 45, 45, 45, 45, 45, 45); len(got) != 1 || got[0].Value != 45 {
		t.Fatalf("in the hysteresis band: %+v", got)
	}
	// Under 42.5 for 10 s: still on.
	if got := feed(w, 75*time.Second, 30, 30, 30); len(got) != 1 {
		t.Fatalf("calm for less than the clear time: %+v", got)
	}
	// 15 s calm: cleared.
	if got := feed(w, 90*time.Second, 30); len(got) != 0 {
		t.Fatalf("calm for the clear time: %+v", got)
	}
	// And a new alert needs a whole new sustain run.
	if got := feed(w, 95*time.Second, 90, 90); len(got) != 0 {
		t.Fatalf("re-alerted without the sustain time: %+v", got)
	}
}

func TestAnAlertWithoutReadingsEndsAfterTheClearTime(t *testing.T) {
	w := NewWatchdog()
	feed(w, 0, 90, 90, 90, 90, 90, 90, 90)
	if got := feed(w, 35*time.Second, -1, -1, -1); len(got) != 1 || got[0].Value != 90 {
		t.Fatalf("missing for 10 s keeps the last measured value: %+v", got)
	}
	if got := feed(w, 50*time.Second, -1); len(got) != 0 {
		t.Fatalf("no evidence for the clear time: %+v", got)
	}
}

func TestAGroupThatIsGoneLosesItsAlertAtOnce(t *testing.T) {
	w := NewWatchdog()
	feed(w, 0, 90, 90, 90, 90, 90, 90, 90)
	if got := w.Observe(t0.Add(35*time.Second), nil, testThresholds); len(got) != 0 {
		t.Fatalf("exited group still alerted: %+v", got)
	}
	// Its state is gone too: coming back starts from zero.
	if got := feed(w, 40*time.Second, 90); len(got) != 0 {
		t.Fatalf("state survived the group: %+v", got)
	}
}

func TestEachMetricHasItsOwnThresholdAndZeroIsNotWatched(t *testing.T) {
	w := NewWatchdog()
	th := testThresholds
	th.Sustain = 0
	g := cpuGroup(10, true)
	g[0].Usage.Memory = procstat.Reading{OK: true, Value: 5000}
	got := w.Observe(t0, g, th)
	if len(got) != 1 || got[0].Metric != resourcesv1.ResourceMetric_RESOURCE_METRIC_MEMORY || got[0].Threshold != 1000 {
		t.Fatalf("memory over, CPU under, GPU (99 %%) not watched: %+v", got)
	}
}
