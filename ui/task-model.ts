// 任务管理器的显示规则（L72）：行怎么分组、怎么排、哪一格高亮、读数怎么写。纯函数，有单测（task-model.test.ts）。
// 文案经 Translate 从词典取（i18n.ts）。

import { formatBytes, formatPercent, type ReadingView, type Translate } from "./usage-model"

export type RowKind =
  | "conversation"
  | "agent"
  | "command"
  | "terminal"
  | "userTerminals"
  | "vantaloom"
  | "kernel"
  | "plugin"
  | "service"
  | "browser"
  | "mcp"
  | "unknown"

export type ActionKey = "endTask" | "stopSession" | "releaseMemory" | "setPriority" | "sleepPlugin" | "restartPlugin" | "tuneGc"

export type PluginStateView = "disabled" | "sleeping" | "starting" | "active" | "superseded" | "circuitOpen" | "unknown"

export type PriorityView = "normal" | "belowNormal" | "idle" | "aboveNormal" | "high" | "realtime" | "unknown"

export type ColumnMetric = "cpu" | "memory" | "gpu" | "disk" | "network"
export const COLUMN_METRICS: readonly ColumnMetric[] = ["cpu", "memory", "gpu", "disk", "network"]

export interface TaskUsageView {
  cpu: ReadingView
  memory: ReadingView
  gpu: ReadingView
  disk: ReadingView
  network: ReadingView
  processes: number
}

export interface TaskRowView {
  key: string
  kind: RowKind
  label: string
  /** 分组行的 key；分组行自己为空。 */
  groupKey: string
  conversationId: string
  pluginId: string
  background: boolean
  rootPid: number
  pids: number[]
  usage: TaskUsageView
  actions: ActionKey[]
  pluginState: PluginStateView
}

export const HEADER_KINDS: ReadonlySet<RowKind> = new Set(["conversation", "userTerminals", "vantaloom"])

export function isHeader(row: Pick<TaskRowView, "kind">): boolean {
  return HEADER_KINDS.has(row.kind)
}

/* ---------------------------------------------------------------- 读数 */

const DASH = "—"

export function formatRate(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return "0 B/s"
  return `${formatBytes(v)}/s`
}

export function formatColumn(metric: ColumnMetric, r: ReadingView): string {
  if (!r.ok) return DASH
  switch (metric) {
    case "cpu":
    case "gpu":
      return formatPercent(r.value)
    case "memory":
      return formatBytes(r.value)
    default:
      return formatRate(r.value)
  }
}

/** 秒数 → 「45 秒」「12 分」「2 小时 5 分」。 */
export function formatSeconds(seconds: number, tr: Translate): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return tr("duration.seconds", { n: s })
  const m = Math.round(s / 60)
  if (m < 60) return tr("duration.minutes", { n: m })
  return tr("duration.hours", { h: Math.floor(m / 60), m: m % 60 })
}

/* ---------------------------------------------------------------- 高亮 */

/** 0 = 不高亮，1–3 越来越深（照 Windows 任务管理器：占得越多那一格越黄）。totalMemory 读不到时内存按绝对值。 */
export function heatLevel(metric: ColumnMetric, r: ReadingView, totalMemory: number): 0 | 1 | 2 | 3 {
  if (!r.ok) return 0
  const steps = (v: number, a: number, b: number, c: number): 0 | 1 | 2 | 3 => (v >= c ? 3 : v >= b ? 2 : v >= a ? 1 : 0)
  const MB = 1024 * 1024
  switch (metric) {
    case "cpu":
      return steps(r.value, 10, 25, 50)
    case "gpu":
      return steps(r.value, 15, 40, 80)
    case "memory":
      return totalMemory > 0
        ? steps(r.value / totalMemory, 0.05, 0.1, 0.25)
        : steps(r.value, 512 * MB, 1024 * MB, 2048 * MB)
    case "disk":
      return steps(r.value, 1 * MB, 10 * MB, 50 * MB)
    case "network":
      return steps(r.value, 100 * 1024, 1 * MB, 10 * MB)
  }
}

/* ---------------------------------------------------------------- 排序与分组 */

export type SortKey = "name" | ColumnMetric
export interface SortState {
  key: SortKey
  desc: boolean
}

/** 默认按 CPU 从高到低（高消耗排前面）。 */
export const DEFAULT_SORT: SortState = { key: "cpu", desc: true }

export interface DisplayRow {
  row: TaskRowView
  depth: 0 | 1
  /** 分组行：收起了没有、下面几行。 */
  collapsed: boolean
  childCount: number
}

const SECTION_ORDER: Record<string, number> = { conversation: 0, userTerminals: 1, vantaloom: 2 }

function compareValues(a: TaskRowView, b: TaskRowView, sort: SortState, nameOf: (row: TaskRowView) => string): number {
  if (sort.key === "name") {
    const c = nameOf(a).localeCompare(nameOf(b), undefined, { numeric: true, sensitivity: "base" })
    return sort.desc ? -c : c
  }
  const ra = a.usage[sort.key]
  const rb = b.usage[sort.key]
  // 读不到的总在最后（不管升降序）。
  if (!ra.ok || !rb.ok) return ra.ok === rb.ok ? 0 : ra.ok ? -1 : 1
  const c = ra.value - rb.value
  return sort.desc ? -c : c
}

/**
 * 分组 + 排序：三节固定先后（会话、用户终端、Vantaloom 自身）；会话之间、每组里的行按当前列排；
 * 排序值相同按 key 稳定。收起的分组只留分组行。
 */
export function arrangeRows(
  rows: readonly TaskRowView[],
  sort: SortState,
  nameOf: (row: TaskRowView) => string,
  collapsed: ReadonlySet<string>
): DisplayRow[] {
  const headers = rows.filter(isHeader)
  const children = new Map<string, TaskRowView[]>()
  for (const r of rows) {
    if (isHeader(r)) continue
    const list = children.get(r.groupKey) ?? []
    list.push(r)
    children.set(r.groupKey, list)
  }
  const cmp = (a: TaskRowView, b: TaskRowView) => compareValues(a, b, sort, nameOf) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  const sortedHeaders = [...headers].sort((a, b) => {
    const sa = SECTION_ORDER[a.kind] ?? 3
    const sb = SECTION_ORDER[b.kind] ?? 3
    return sa !== sb ? sa - sb : cmp(a, b)
  })
  const out: DisplayRow[] = []
  for (const h of sortedHeaders) {
    const kids = [...(children.get(h.key) ?? [])].sort(cmp)
    const isCollapsed = collapsed.has(h.key)
    out.push({ row: h, depth: 0, collapsed: isCollapsed, childCount: kids.length })
    if (!isCollapsed) for (const k of kids) out.push({ row: k, depth: 1, collapsed: false, childCount: 0 })
  }
  return out
}

/** 搜索：名字或 pid 命中的行连同它的分组行留下（分组行命中则整组留下）。 */
export function filterRows(rows: readonly TaskRowView[], query: string, nameOf: (row: TaskRowView) => string): TaskRowView[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...rows]
  const hit = (r: TaskRowView) => nameOf(r).toLowerCase().includes(q) || r.pids.some((p) => String(p) === q)
  const keepGroups = new Set<string>()
  const keep = new Set<string>()
  for (const r of rows) {
    if (isHeader(r) && hit(r)) keepGroups.add(r.key)
    if (!isHeader(r) && hit(r)) {
      keep.add(r.key)
      keep.add(r.groupKey)
    }
  }
  return rows.filter((r) => keep.has(r.key) || keepGroups.has(r.key) || keepGroups.has(r.groupKey))
}

/* ---------------------------------------------------------------- 名字 */

/** 一行给人看的名字。conversationTitle：会话 id → 标题（拿不到用 id）。 */
export function rowName(row: TaskRowView, tr: Translate, conversationTitle: (id: string) => string | undefined): string {
  switch (row.kind) {
    case "conversation":
      return conversationTitle(row.conversationId) || row.conversationId
    case "userTerminals":
      return tr("row.userTerminals")
    case "vantaloom":
      return tr("row.vantaloom")
    case "kernel":
      return tr("row.kernel")
    case "agent":
      return row.label ? tr("row.agentOf", { label: row.label }) : tr("row.agent")
    case "command":
      return tr(row.background ? "row.background" : "row.command", { label: row.label })
    case "terminal":
      return tr("row.terminal", { label: row.label })
    case "browser":
      return tr("row.browser")
    case "mcp":
      return tr("row.mcp", { label: row.label })
    case "service":
      return row.label === "vantaloom-pty" ? tr("row.pty") : row.label
    default:
      return row.label || row.key
  }
}

/* ---------------------------------------------------------------- 详细信息 */

export interface ProcessView {
  pid: number
  parentPid: number
  name: string
  commandLine: string
  commandLineProblem: string
  startedAt: number
  rowKey: string
  usage: TaskUsageView
  priority: PriorityView
}

export type DetailSortKey = "name" | "pid" | "owner" | "cpu" | "memory" | "priority" | "started"

export function sortProcesses(
  list: readonly ProcessView[],
  sort: { key: DetailSortKey; desc: boolean },
  ownerOf: (p: ProcessView) => string
): ProcessView[] {
  const val = (p: ProcessView): number | string => {
    switch (sort.key) {
      case "name":
        return p.name.toLowerCase()
      case "pid":
        return p.pid
      case "owner":
        return ownerOf(p).toLowerCase()
      case "cpu":
        return p.usage.cpu.ok ? p.usage.cpu.value : -1
      case "memory":
        return p.usage.memory.ok ? p.usage.memory.value : -1
      case "priority":
        return p.priority
      case "started":
        return p.startedAt
    }
  }
  return [...list].sort((a, b) => {
    const va = val(a)
    const vb = val(b)
    const c = typeof va === "number" && typeof vb === "number" ? va - vb : String(va).localeCompare(String(vb))
    return (sort.desc ? -c : c) || a.pid - b.pid
  })
}
