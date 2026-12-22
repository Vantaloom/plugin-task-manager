// 「性能」：所选机器整机的 CPU / 内存 / GPU / 磁盘 / 网络——左边一列小图 + 当前值，右边选中那一项的大图（最近 60 秒）与几项数字。
// 读不到的项写「—」，悬停说原因。约 1 秒刷新一次（后端留着最近 60 个点，切机器马上有曲线）。

import * as React from "react"

import { cn } from "@vantaloom/ui/lib/utils"
import { Hint } from "@vantaloom/plugin-sdk/shared/hint"
import { useT } from "@vantaloom/plugin-sdk/shared/i18n"

import { NS } from "./i18n"
import { type ChartPoint, PerfChart } from "./perf-chart"
import type { PerformanceView as PerfData, SystemSampleView } from "./task-manager-client"
import { formatRate } from "./task-model"
import { ErrorLine, LoadingLine, type Poll } from "./table-parts"
import { formatBytes, formatPercent, peakReadingOf, type ReadingView, reasonText } from "./usage-model"

type PerfKey = "cpu" | "memory" | "gpu" | "disk" | "network"
const KEYS: readonly PerfKey[] = ["cpu", "memory", "gpu", "disk", "network"]

const COLOR: Record<PerfKey, string> = {
  cpu: "text-info",
  memory: "text-vivid-violet",
  gpu: "text-sky-teal",
  disk: "text-success",
  network: "text-hot-pink",
}

const sum = (a: ReadingView, b: ReadingView): ReadingView =>
  a.ok && b.ok ? { ok: true, value: a.value + b.value, reason: "" } : a.ok ? b : a

/** 一项在一次采样里画在图上的值（磁盘 = 读 + 写，网络 = 收 + 发）。 */
function plotted(key: PerfKey, s: SystemSampleView): ReadingView {
  switch (key) {
    case "cpu":
      return s.cpu
    case "memory":
      return s.memoryUsed
    case "gpu":
      return s.gpu
    case "disk":
      return sum(s.diskRead, s.diskWrite)
    case "network":
      return sum(s.netReceive, s.netSend)
  }
}

function formatOf(key: PerfKey): (v: number) => string {
  return key === "cpu" || key === "gpu" ? formatPercent : key === "memory" ? formatBytes : formatRate
}

function scaleOf(key: PerfKey, points: readonly ChartPoint[], totalMemory: number): number {
  if (key === "cpu" || key === "gpu") return 100
  if (key === "memory") return totalMemory > 0 ? totalMemory : Math.max(1, ...points.map((p) => p.value ?? 0)) * 1.2
  return Math.max(1024 * 1024, ...points.map((p) => (p.value ?? 0) * 1.2))
}

function Value({ reading, format }: { reading: ReadingView | undefined; format: (v: number) => string }) {
  const _t = useT(NS)
  if (!reading) return <span className="tabular-nums">—</span>
  if (reading.ok) return <span className="tabular-nums">{format(reading.value)}</span>
  return (
    <Hint label={reasonText(reading.reason, _t)} side="top">
      <span className="tabular-nums">—</span>
    </Hint>
  )
}

export function PerformanceView({ poll }: { poll: Poll<PerfData> }) {
  const _t = useT(NS)
  const [selected, setSelected] = React.useState<PerfKey>("cpu")
  const data = poll.data
  if (!data) return poll.error ? <ErrorLine message={poll.error} /> : <LoadingLine />
  const samples = data.samples
  const last = samples[samples.length - 1]
  const series = (key: PerfKey): ChartPoint[] =>
    samples.map((s) => {
      const r = plotted(key, s)
      return { at: s.at, value: r.ok ? r.value : null }
    })
  const points = series(selected)
  const format = formatOf(selected)

  const stats: Array<{ label: string; reading?: ReadingView; format: (v: number) => string }> = (() => {
    switch (selected) {
      case "cpu":
        return [
          { label: _t("perf.utilization"), reading: last?.cpu, format: formatPercent },
          { label: _t("perf.peak"), reading: peakReadingOf(points, last?.cpu), format: formatPercent },
        ]
      case "gpu":
        return [
          { label: _t("perf.utilization"), reading: last?.gpu, format: formatPercent },
          { label: _t("perf.peak"), reading: peakReadingOf(points, last?.gpu), format: formatPercent },
        ]
      case "memory": {
        const used = last?.memoryUsed
        const total = data.totalMemory
        const avail: ReadingView | undefined =
          used && used.ok && total > 0 ? { ok: true, value: Math.max(0, total - used.value), reason: "" } : used
        return [
          { label: _t("perf.inUse"), reading: used, format: formatBytes },
          { label: _t("perf.available"), reading: avail, format: formatBytes },
          { label: _t("perf.total"), reading: total > 0 ? { ok: true, value: total, reason: "" } : undefined, format: formatBytes },
        ]
      }
      case "disk":
        return [
          { label: _t("perf.read"), reading: last?.diskRead, format: formatRate },
          { label: _t("perf.write"), reading: last?.diskWrite, format: formatRate },
        ]
      case "network":
        return [
          { label: _t("perf.receive"), reading: last?.netReceive, format: formatRate },
          { label: _t("perf.send"), reading: last?.netSend, format: formatRate },
        ]
    }
  })()

  return (
    <div className="flex min-h-0 flex-1">
      <div role="tablist" aria-orientation="vertical" className="flex w-56 shrink-0 flex-col gap-1 overflow-y-auto border-r border-border p-1.5">
        {KEYS.map((key) => {
          const pts = series(key)
          const now = last ? plotted(key, last) : undefined
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={selected === key}
              onClick={() => setSelected(key)}
              className={cn(
                "flex items-center gap-2.5 rounded-lg p-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                selected === key ? "bg-muted" : "hover:bg-muted/50"
              )}
            >
              <PerfChart
                points={pts}
                max={scaleOf(key, pts, data.totalMemory)}
                colorClass={COLOR[key]}
                className="h-10 w-16 shrink-0 rounded border border-border"
              />
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-body font-medium text-foreground">{_t(`perf.${key}`)}</span>
                <span className="truncate text-label text-muted-foreground">
                  <Value reading={now} format={formatOf(key)} />
                </span>
              </span>
            </button>
          )
        })}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
        <div className="flex items-baseline gap-3">
          <h3 className="text-xl font-semibold text-foreground">{_t(`perf.${selected}`)}</h3>
          <span className="flex-1" />
          <span className="text-label text-muted-foreground tabular-nums">{format(scaleOf(selected, points, data.totalMemory))}</span>
        </div>
        <PerfChart
          points={points}
          max={scaleOf(selected, points, data.totalMemory)}
          colorClass={COLOR[selected]}
          format={format}
          hover
          className="h-56 w-full rounded-lg border border-border"
        />
        <div className="flex justify-between text-label text-muted-foreground">
          <span>{_t("perf.window")}</span>
          <span>0</span>
        </div>
        <dl className="grid grid-cols-3 gap-x-6 gap-y-3">
          {stats.map((s) => (
            <div key={s.label} className="flex flex-col">
              <dt className="text-label text-muted-foreground">{s.label}</dt>
              <dd className="text-lead text-foreground">
                <Value reading={s.reading} format={s.format} />
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  )
}
