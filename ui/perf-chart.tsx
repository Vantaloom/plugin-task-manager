// 性能页的曲线：一张图一条线（不需要图例），最近 60 秒，横轴按时间、纵轴从 0 到 max；线 2px、下面淡淡的面积、横向网格很淡。
// 大图悬停有竖线和这一刻的读数；左边小图不带悬停。颜色用设计令牌（currentColor），数字用文字颜色。

import * as React from "react"

import { cn } from "@vantaloom/ui/lib/utils"

export interface ChartPoint {
  at: number
  /** null：这一刻读不到（线断开）。 */
  value: number | null
}

const WINDOW_MS = 60_000

function segments(points: readonly ChartPoint[], now: number, max: number, w: number, h: number): Array<Array<[number, number]>> {
  const out: Array<Array<[number, number]>> = []
  let cur: Array<[number, number]> = []
  for (const p of points) {
    const x = w - ((now - p.at) / WINDOW_MS) * w
    if (x < -w * 0.05) continue
    if (p.value === null || max <= 0) {
      if (cur.length) out.push(cur)
      cur = []
      continue
    }
    const y = h - Math.min(1, Math.max(0, p.value / max)) * h
    cur.push([x, y])
  }
  if (cur.length) out.push(cur)
  return out
}

export function PerfChart({
  points,
  max,
  colorClass,
  format,
  hover = false,
  className,
}: {
  points: readonly ChartPoint[]
  max: number
  /** 曲线颜色（text-* 令牌）。 */
  colorClass: string
  format?: (v: number) => string
  hover?: boolean
  className?: string
}) {
  const W = 600
  const H = 200
  const now = points.length ? points[points.length - 1]!.at : 0
  const segs = segments(points, now, max, W, H)
  const [hoverX, setHoverX] = React.useState<number | null>(null)
  const ref = React.useRef<SVGSVGElement>(null)

  let readout: { x: number; y: number; text: string } | null = null
  if (hover && hoverX !== null && points.length && format) {
    const at = now - ((W - hoverX) / W) * WINDOW_MS
    let best: ChartPoint | null = null
    for (const p of points) if (!best || Math.abs(p.at - at) < Math.abs(best.at - at)) best = p
    if (best && best.value !== null) {
      const x = W - ((now - best.at) / WINDOW_MS) * W
      const y = H - Math.min(1, Math.max(0, best.value / Math.max(max, 1e-9))) * H
      readout = { x, y, text: format(best.value) }
    }
  }

  return (
    <div className={cn("relative", className)}>
      <svg
        ref={ref}
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        role="img"
        className={cn("block size-full overflow-visible", colorClass)}
        onPointerMove={
          hover
            ? (event) => {
                const rect = ref.current?.getBoundingClientRect()
                if (rect && rect.width > 0) setHoverX(((event.clientX - rect.left) / rect.width) * W)
              }
            : undefined
        }
        onPointerLeave={hover ? () => setHoverX(null) : undefined}
      >
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={f} x1={0} x2={W} y1={H * f} y2={H * f} className="stroke-border" strokeWidth={1} vectorEffect="non-scaling-stroke" />
        ))}
        {segs.map((seg, i) => {
          const d = seg.map(([x, y], j) => `${j === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ")
          const area = `${d} L${seg[seg.length - 1]![0].toFixed(1)},${H} L${seg[0]![0].toFixed(1)},${H} Z`
          return (
            <g key={i}>
              <path d={area} fill="currentColor" fillOpacity={0.12} stroke="none" />
              <path d={d} fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            </g>
          )
        })}
        {readout ? (
          <line x1={readout.x} x2={readout.x} y1={0} y2={H} className="stroke-muted-foreground" strokeWidth={1} vectorEffect="non-scaling-stroke" />
        ) : null}
      </svg>
      {readout ? (
        <span
          className="pointer-events-none absolute top-1 rounded-md border border-border bg-popover px-1.5 text-label text-foreground tabular-nums"
          style={{ left: `${(readout.x / W) * 100}%`, transform: readout.x > W * 0.8 ? "translateX(-105%)" : "translateX(6px)" }}
        >
          {readout.text}
        </span>
      ) : null}
    </div>
  )
}
