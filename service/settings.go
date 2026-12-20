package service

import (
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"time"

	resourcesv1 "vantaloom.dev/proto/gen/vantaloom/resources/v1"
)

// Settings are the watchdog's thresholds as stored (task-manager/watchdog.json). A zero threshold is not watched.
type Settings struct {
	CPUPercent            float64 `json:"cpuPercent"`
	MemoryValue           float64 `json:"memoryValue"`
	MemoryUnit            string  `json:"memoryUnit"` // "mb" | "percent"
	GPUPercent            float64 `json:"gpuPercent"`
	SustainSeconds        uint32  `json:"sustainSeconds"`
	ClearRatioPercent     float64 `json:"clearRatioPercent"`
	ClearSeconds          uint32  `json:"clearSeconds"`
	SampleIntervalSeconds uint32  `json:"sampleIntervalSeconds"`
}

const (
	memoryUnitMB      = "mb"
	memoryUnitPercent = "percent"
)

// DefaultSettings: a conversation's process tree using half the machine's CPU, a quarter of its memory or most of
// a GPU engine for half a minute is "high"; it calms down below 85 % of that for 15 s. Sampled every 5 s.
var DefaultSettings = Settings{
	CPUPercent:            50,
	MemoryValue:           25,
	MemoryUnit:            memoryUnitPercent,
	GPUPercent:            80,
	SustainSeconds:        30,
	ClearRatioPercent:     85,
	ClearSeconds:          15,
	SampleIntervalSeconds: 5,
}

// Ranges (inclusive). The sample interval has a floor: the watchdog's own cost is bounded.
const (
	maxSeconds        = 3600
	minIntervalSecond = 2
	maxIntervalSecond = 60
	minClearRatio     = 50
	maxMemoryMB       = 16 * 1024 * 1024
)

func (s Settings) validate() error {
	finite := func(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }
	switch {
	case !finite(s.CPUPercent) || s.CPUPercent < 0 || s.CPUPercent > 100:
		return fmt.Errorf("CPU threshold %v: 0–100", s.CPUPercent)
	case !finite(s.GPUPercent) || s.GPUPercent < 0 || s.GPUPercent > 100:
		return fmt.Errorf("GPU threshold %v: 0–100", s.GPUPercent)
	case s.MemoryUnit != memoryUnitMB && s.MemoryUnit != memoryUnitPercent:
		return fmt.Errorf("memory unit %q: mb or percent", s.MemoryUnit)
	case !finite(s.MemoryValue) || s.MemoryValue < 0:
		return fmt.Errorf("memory threshold %v: not negative", s.MemoryValue)
	case s.MemoryUnit == memoryUnitPercent && s.MemoryValue > 100:
		return fmt.Errorf("memory threshold %v%%: 0–100", s.MemoryValue)
	case s.MemoryUnit == memoryUnitMB && s.MemoryValue > maxMemoryMB:
		return fmt.Errorf("memory threshold %v MB: at most %d", s.MemoryValue, maxMemoryMB)
	case s.SustainSeconds > maxSeconds:
		return fmt.Errorf("sustain %d s: 0–%d", s.SustainSeconds, maxSeconds)
	case s.ClearSeconds > maxSeconds:
		return fmt.Errorf("clear time %d s: 0–%d", s.ClearSeconds, maxSeconds)
	case !finite(s.ClearRatioPercent) || s.ClearRatioPercent < minClearRatio || s.ClearRatioPercent > 100:
		return fmt.Errorf("clear ratio %v%%: %d–100", s.ClearRatioPercent, minClearRatio)
	case s.SampleIntervalSeconds < minIntervalSecond || s.SampleIntervalSeconds > maxIntervalSecond:
		return fmt.Errorf("sample interval %d s: %d–%d", s.SampleIntervalSeconds, minIntervalSecond, maxIntervalSecond)
	}
	return nil
}

// thresholds turns the settings into reading units. A memory threshold in percent of a total memory that cannot be
// read is not watched (missing data never alarms).
func (s Settings) thresholds(totalMemory uint64) Thresholds {
	th := Thresholds{
		CPU:        s.CPUPercent,
		GPU:        s.GPUPercent,
		Sustain:    time.Duration(s.SustainSeconds) * time.Second,
		Clear:      time.Duration(s.ClearSeconds) * time.Second,
		ClearRatio: s.ClearRatioPercent / 100,
	}
	switch s.MemoryUnit {
	case memoryUnitMB:
		th.Memory = s.MemoryValue * 1024 * 1024
	case memoryUnitPercent:
		if totalMemory > 0 {
			th.Memory = s.MemoryValue / 100 * float64(totalMemory)
		}
	}
	return th
}

func (s Settings) interval() time.Duration {
	return time.Duration(max(s.SampleIntervalSeconds, minIntervalSecond)) * time.Second
}

func (s Settings) toProto() *resourcesv1.WatchdogSettings {
	unit := resourcesv1.MemoryThresholdUnit_MEMORY_THRESHOLD_UNIT_PERCENT_OF_TOTAL
	if s.MemoryUnit == memoryUnitMB {
		unit = resourcesv1.MemoryThresholdUnit_MEMORY_THRESHOLD_UNIT_MEGABYTES
	}
	return &resourcesv1.WatchdogSettings{
		CpuPercent:            s.CPUPercent,
		MemoryValue:           s.MemoryValue,
		MemoryUnit:            unit,
		GpuPercent:            s.GPUPercent,
		SustainSeconds:        s.SustainSeconds,
		ClearRatioPercent:     s.ClearRatioPercent,
		ClearSeconds:          s.ClearSeconds,
		SampleIntervalSeconds: s.SampleIntervalSeconds,
	}
}

func settingsFromProto(p *resourcesv1.WatchdogSettings) (Settings, error) {
	if p == nil {
		return Settings{}, fmt.Errorf("no settings")
	}
	s := Settings{
		CPUPercent:            p.GetCpuPercent(),
		MemoryValue:           p.GetMemoryValue(),
		GPUPercent:            p.GetGpuPercent(),
		SustainSeconds:        p.GetSustainSeconds(),
		ClearRatioPercent:     p.GetClearRatioPercent(),
		ClearSeconds:          p.GetClearSeconds(),
		SampleIntervalSeconds: p.GetSampleIntervalSeconds(),
	}
	switch p.GetMemoryUnit() {
	case resourcesv1.MemoryThresholdUnit_MEMORY_THRESHOLD_UNIT_MEGABYTES:
		s.MemoryUnit = memoryUnitMB
	case resourcesv1.MemoryThresholdUnit_MEMORY_THRESHOLD_UNIT_PERCENT_OF_TOTAL:
		s.MemoryUnit = memoryUnitPercent
	default:
		return Settings{}, fmt.Errorf("memory unit not given")
	}
	return s, s.validate()
}

// migrateLegacySettings carries the resource watchdog's thresholds over to the task manager (L72 renamed the plugin):
// <data>/resource-watchdog/settings.json moves to <data>/task-manager/watchdog.json and the old folder goes when it is
// empty. A task manager file that already exists is never overwritten (then the old file stays where it is).
func migrateLegacySettings(dataDir string) error {
	oldDir := filepath.Join(dataDir, "resource-watchdog")
	oldPath := filepath.Join(oldDir, "settings.json")
	newPath := settingsPath(dataDir)
	if _, err := os.Stat(oldPath); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	if _, err := os.Stat(newPath); err == nil {
		return nil
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(newPath), 0o755); err != nil {
		return err
	}
	if err := os.Rename(oldPath, newPath); err != nil {
		return err
	}
	if entries, err := os.ReadDir(oldDir); err == nil && len(entries) == 0 {
		_ = os.Remove(oldDir)
	}
	return nil
}
