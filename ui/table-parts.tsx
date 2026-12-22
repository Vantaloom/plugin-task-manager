// 任务管理器几页共用的界面件：按间隔拉数据（上一次回来了才发下一次，页面关了就停）、可排序的表头、带高亮与原因提示的读数格、
// 命令条上的按钮、读取中 / 读不到。

import * as React from "react"
import { ChevronDownIcon, ChevronUpIcon, Loader2Icon } from "lucide-react"

import { cn } from "@vantaloom/ui/lib/utils"
import { Hint } from "@vantaloom/plugin-sdk/shared/hint"
import { useT } from "@vantaloom/plugin-sdk/shared/i18n"

import { NS } from "./i18n"
import { type ColumnMetric, formatColumn, heatLevel } from "./task-model"
import { type ReadingView, reasonText } from "./usage-model"

export interface Poll<T> {
  data?: T
  error?: string
  /** 马上再拉一次（动作做完后）。 */
  refresh: () => void
}

/** 每 intervalMs 拉一次 load；deps 变了重新开始；卸载就停。 */
export function usePoll<T>(load: () => Promise<T>, deps: React.DependencyList, intervalMs: number): Poll<T> {
  const [state, setState] = React.useState<{ data?: T; error?: string }>({})
  const [tick, setTick] = React.useState(0)
  const loadRef = React.useRef(load)
  loadRef.current = load
  React.useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const run = async () => {
      try {
        const data = await loadRef.current()
        if (!stopped) setState({ data })
      } catch (err) {
        if (!stopped) setState((prev) => ({ data: prev.data, error: err instanceof Error ? err.message : String(err) }))
      }
      if (!stopped) timer = setTimeout(() => void run(), intervalMs)
    }
    void run()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, intervalMs])
  React.useEffect(() => setState({}), deps) // eslint-disable-line react-hooks/exhaustive-deps
  const refresh = React.useCallback(() => setTick((n) => n + 1), [])
  return { ...state, refresh }
}

export function SortHeader<K extends string>({
  label,
  sortKey,
  sort,
  onSort,
  className,
  defaultDesc = false,
}: {
  label: string
  sortKey: K
  sort: { key: K; desc: boolean }
  onSort: (sort: { key: K; desc: boolean }) => void
  className?: string
  /** 第一次点这一列时降序（数值列：高的在前）。 */
  defaultDesc?: boolean
}) {
  const active = sort.key === sortKey
  const Chevron = sort.desc ? ChevronDownIcon : ChevronUpIcon
  return (
    <button
      type="button"
      aria-sort={active ? (sort.desc ? "descending" : "ascending") : undefined}
      onClick={() => onSort({ key: sortKey, desc: active ? !sort.desc : defaultDesc })}
      className={cn("flex shrink-0 items-center gap-1 px-3 hover:text-foreground", active && "text-foreground/85", className)}
    >
      <span className="truncate">{label}</span>
      {active ? <Chevron aria-hidden className="size-3 shrink-0" /> : null}
    </button>
  )
}

const HEAT = ["", "bg-warning/10", "bg-warning/20", "bg-warning/35"] as const

/** 一格读数：右对齐、等宽数字；占得越多底色越黄；读不到写「—」，悬停说原因。 */
export function MetricCell({
  metric,
  reading,
  totalMemory,
  className,
  heat = true,
}: {
  metric: ColumnMetric
  reading: ReadingView
  totalMemory: number
  className?: string
  heat?: boolean
}) {
  const _t = useT(NS)
  const level = heat ? heatLevel(metric, reading, totalMemory) : 0
  const text = formatColumn(metric, reading)
  const cell = (
    <span className={cn("flex h-full shrink-0 items-center justify-end px-3 tabular-nums", HEAT[level], className)}>{text}</span>
  )
  if (reading.ok) return cell
  return (
    <Hint label={reasonText(reading.reason, _t)} side="left">
      {cell}
    </Hint>
  )
}

export const CommandButton = React.forwardRef<HTMLButtonElement, React.ComponentProps<"button">>(function CommandButton(
  { className, ...props },
  ref
) {
  return (
    <button
      ref={ref}
      type="button"
      {...props}
      className={cn(
        "vtl-press flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-body text-foreground/85 outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-35 data-[state=open]:bg-muted [&_svg]:size-4",
        className
      )}
    />
  )
})

export function LoadingLine() {
  const _t = useT(NS)
  return (
    <div className="flex items-center gap-2 px-4 py-3 text-body text-muted-foreground">
      <Loader2Icon className="size-4 animate-spin" />
      {_t("state.loading")}
    </div>
  )
}

export function ErrorLine({ message }: { message: string }) {
  const _t = useT(NS)
  return <p className="px-4 py-3 text-body text-destructive">{_t("state.error", { message })}</p>
}

/** 一行一节的小标题（看门狗页、性能页的分节）。 */
export function SectionTitle({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 px-4">
      <h3 className="min-w-0 flex-1 truncate text-label font-medium text-muted-foreground">{children}</h3>
      {action}
    </div>
  )
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
