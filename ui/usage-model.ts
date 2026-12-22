// 资源占用与看门狗的显示规则：读数怎么写、读不到怎么说、告警一行怎么拼、阈值的范围。纯函数，有单测（usage-model.test.ts）。
// 文案经 Translate 从词典取（i18n.ts），这里不写死任何一种语言。

export type MetricKey = "cpu" | "memory" | "gpu"
export const METRICS: readonly MetricKey[] = ["cpu", "memory", "gpu"]

export interface ReadingView {
  ok: boolean
  value: number
  /** 读不到时的原因码（"code" 或 "code: 细节"）。 */
  reason: string
}

export interface UsageView {
  cpu: ReadingView
  memory: ReadingView
  gpu: ReadingView
  processes: number
}

export type GroupKindView = "agent" | "command" | "terminal" | "service" | "unknown"

export interface GroupView {
  id: string
  kind: GroupKindView
  label: string
  background: boolean
  usage: UsageView
  peak: UsageView
}

export interface ConversationUsageView {
  running: boolean
  total?: UsageView
  peak?: UsageView
  groups: GroupView[]
  vantaloom?: UsageView
  sampledAt: number
  problems: string[]
}

export interface AlertView {
  conversationId: string
  groupId: string
  kind: GroupKindView
  label: string
  background: boolean
  metric: MetricKey
  value: number
  threshold: number
  since: number
}

export type Translate = (key: string, params?: Record<string, string | number>) => string

/** 后端的原因码（sdk/go/procstat 的 Reason*）；不认识的码按「读不到」说，细节照抄。 */
export const REASON_CODES = [
  "warming-up",
  "access-denied",
  "too-many-processes",
  "platform-unsupported",
  "gpu-no-per-process-api",
  "gpu-counters-unavailable",
  "gpu-nvidia-proprietary",
  "gpu-no-engine-data",
  "disk-needs-etw",
  "net-no-per-process-api",
  "system-no-api",
  "gpu-no-system-counter",
  "read-failed",
] as const

export function formatPercent(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return "0%"
  return v < 10 ? `${v.toFixed(1)}%` : `${Math.round(v)}%`
}

export function formatBytes(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return "0 B"
  if (v < 1024) return `${Math.round(v)} B`
  if (v < 1024 * 1024) return `${Math.round(v / 1024)} KB`
  if (v < 1024 * 1024 * 1024) return `${Math.round(v / (1024 * 1024))} MB`
  const gb = v / (1024 * 1024 * 1024)
  return `${gb >= 100 ? Math.round(gb) : gb.toFixed(1)} GB`
}

export function formatMetric(metric: MetricKey, value: number): string {
  return metric === "memory" ? formatBytes(value) : formatPercent(value)
}

export function reasonText(reason: string, tr: Translate): string {
  const [code, ...rest] = reason.split(": ")
  const detail = rest.join(": ").trim()
  const known = (REASON_CODES as readonly string[]).includes(code ?? "")
  const base = tr(known ? `reason.${code}` : "reason.unknown")
  if (detail) return tr("reason.withDetail", { reason: base, detail })
  if (!known && reason) return tr("reason.withDetail", { reason: base, detail: reason })
  return base
}

/** 一组进程是谁：智能体 / 后台命令 npm run dev / 命令 … / 终端 …（命令太长截断）。 */
export function whoText(kind: GroupKindView, label: string, background: boolean, tr: Translate): string {
  const short = label.length > 40 ? `${label.slice(0, 39)}…` : label
  switch (kind) {
    case "agent":
      return tr("who.agent")
    case "command":
      return tr(background ? "who.background" : "who.command", { label: short })
    case "terminal":
      return tr("who.terminal", { label: short })
    default:
      return short
  }
}

/** 告警一行：谁 · 哪项 多少（「后台命令 npm run dev · CPU 92%」）。 */
export function alertLine(a: AlertView, tr: Translate): string {
  return tr("alert.line", {
    who: whoText(a.kind, a.label, a.background, tr),
    metric: tr(`metric.${a.metric}`),
    value: formatMetric(a.metric, a.value),
  })
}

/** 每个会话的告警行（同一会话几条按原顺序）。 */
export function alertLinesByConversation(alerts: readonly AlertView[], tr: Translate): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const a of alerts) {
    if (!a.conversationId) continue
    const lines = out.get(a.conversationId) ?? []
    lines.push(alertLine(a, tr))
    out.set(a.conversationId, lines)
  }
  return out
}

export interface LineView {
  text: string
  /** 悬停气泡（空 = 不弹）。 */
  hint: string
}

const DASH = "—"

/** 曲线一段时间内的峰值：只要有一个有效采样点就取最大；全读不到时沿用当前那一项的不可用原因（写「—」，不假报 0%）。 */
export function peakReadingOf(
  points: ReadonlyArray<{ value: number | null }>,
  current: ReadingView | undefined
): ReadingView | undefined {
  const valid: number[] = []
  for (const p of points) {
    if (p.value !== null && Number.isFinite(p.value)) valid.push(p.value)
  }
  if (valid.length === 0) return current && !current.ok ? current : undefined
  return { ok: true, value: Math.max(...valid), reason: "" }
}

/** 会话这一项（CPU / 内存 / GPU）：当前 · 峰值；读不到「—」+ 原因；没进程「未运行」。悬停是各组分项与没列全的主人。 */
export function metricLine(view: ConversationUsageView, metric: MetricKey, tr: Translate): LineView {
  if (!view.running || !view.total) return { text: tr("value.notRunning"), hint: "" }
  const now = view.total[metric]
  const problems = view.problems.map((p) => tr("hint.problem", { text: p })).join("\n")
  if (!now.ok) {
    return { text: DASH, hint: [reasonText(now.reason, tr), problems].filter(Boolean).join("\n") }
  }
  const peak = view.peak?.[metric]
  const text =
    peak?.ok && peak.value > now.value
      ? tr("value.withPeak", { now: formatMetric(metric, now.value), peak: formatMetric(metric, peak.value) })
      : formatMetric(metric, now.value)
  const parts = view.groups.map((g) => {
    const r = g.usage[metric]
    const who = whoText(g.kind, g.label, g.background, tr)
    return `${who} ${r.ok ? formatMetric(metric, r.value) : DASH}`
  })
  return { text, hint: [...parts, problems].filter(Boolean).join("\n") }
}

/* ---------------------------------------------------------------- 阈值 */

export type MemoryUnit = "mb" | "percent"

export interface SettingsView {
  cpuPercent: number
  memoryValue: number
  memoryUnit: MemoryUnit
  gpuPercent: number
  sustainSeconds: number
  clearRatioPercent: number
  clearSeconds: number
  sampleIntervalSeconds: number
}

export type NumericField = Exclude<keyof SettingsView, "memoryUnit">

/** 与后端（独立仓 plugin-task-manager）同一套范围。 */
export function fieldRange(field: NumericField, unit: MemoryUnit): { min: number; max: number } {
  switch (field) {
    case "cpuPercent":
    case "gpuPercent":
      return { min: 0, max: 100 }
    case "memoryValue":
      return unit === "percent" ? { min: 0, max: 100 } : { min: 0, max: 16 * 1024 * 1024 }
    case "sustainSeconds":
    case "clearSeconds":
      return { min: 0, max: 3600 }
    case "clearRatioPercent":
      return { min: 50, max: 100 }
    case "sampleIntervalSeconds":
      return { min: 2, max: 60 }
  }
}

/** 输入框里的字 → 合法的值，不合法给 null。秒数取整。 */
export function parseField(field: NumericField, raw: string, unit: MemoryUnit): number | null {
  const n = Number(raw.trim())
  if (raw.trim() === "" || !Number.isFinite(n)) return null
  const { min, max } = fieldRange(field, unit)
  const v = field.endsWith("Seconds") ? Math.round(n) : n
  return v < min || v > max ? null : v
}
