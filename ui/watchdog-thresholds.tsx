// 任务管理器 → 看门狗里的阈值（所选机器的看门狗）：CPU / 内存 / GPU / 持续就地改、失焦即存；回落比例、回落持续、采样周期收在
// 「高级」里。

import * as React from "react"
import { AlertTriangleIcon, ChevronRightIcon, Loader2Icon, RotateCcwIcon } from "lucide-react"

import { Button } from "@vantaloom/ui/components/button"
import { Input } from "@vantaloom/ui/components/input"
import { SettingsCard, SettingsRow, SettingsRowLabel } from "@vantaloom/ui/components/settings-card"
import { toast } from "@vantaloom/ui/components/sonner"
import { cn } from "@vantaloom/ui/lib/utils"
import { Hint } from "@vantaloom/plugin-sdk/shared/hint"
import { useT } from "@vantaloom/plugin-sdk/shared/i18n"

import { NS } from "./i18n"
import { fieldRange, type MemoryUnit, type NumericField, parseField, type SettingsView } from "./usage-model"
import type { WatchdogClient, WatchdogSettingsState } from "./watchdog-client"

const MIB = 1024 * 1024

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** 换内存单位时把阈值换算过去（总内存读不到就用默认值）。 */
function convertMemory(value: number, from: MemoryUnit, to: MemoryUnit, total: number, defaults: SettingsView): number {
  if (from === to) return value
  if (total <= 0) return to === defaults.memoryUnit ? defaults.memoryValue : 0
  if (to === "mb") return Math.round(((value / 100) * total) / MIB)
  return Math.min(100, Math.round(((value * MIB) / total) * 1000) / 10)
}

export function WatchdogThresholds({ client, machine }: { client: WatchdogClient; machine: string }) {
  const _t = useT(NS)
  const [state, setState] = React.useState<WatchdogSettingsState | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [advanced, setAdvanced] = React.useState(false)

  React.useEffect(() => {
    let disposed = false
    setState(null)
    setError(null)
    client
      .settings(machine)
      .then((s) => !disposed && setState(s))
      .catch((err: unknown) => !disposed && setError(errorText(err)))
    return () => {
      disposed = true
    }
  }, [client, machine])

  const save = (next: SettingsView) => {
    if (!state) return
    const prev = state
    setState({ ...state, settings: next })
    client
      .saveSettings(next, machine)
      .then((saved) => setState((cur) => (cur ? { ...cur, settings: saved } : cur)))
      .catch((err: unknown) => {
        setState(prev)
        toast.error(errorText(err))
      })
  }

  if (error) return <p className="px-1 text-body text-destructive">{error}</p>
  if (!state) {
    return (
      <div className="flex items-center gap-2 px-1 text-body text-muted-foreground">
        <Loader2Icon className="size-4 animate-spin" />
        {_t("state.loading")}
      </div>
    )
  }
  const s = state.settings
  const field = (name: NumericField, label: string, unit: React.ReactNode, zeroIsOff = false) => (
    <NumberRow
      key={name}
      label={label}
      value={s[name]}
      unit={unit}
      off={zeroIsOff && s[name] === 0 ? _t("unit.off") : undefined}
      onCommit={(raw) => {
        const v = parseField(name, raw, s.memoryUnit)
        if (v === null) {
          const { min, max } = fieldRange(name, s.memoryUnit)
          toast.error(_t("error.range", { field: label, min, max }))
          return false
        }
        if (v !== s[name]) save({ ...s, [name]: v })
        return true
      }}
    />
  )

  const memoryUnit = (
    <div className="inline-flex items-center rounded-lg border border-border bg-muted/50 p-0.5">
      {(["percent", "mb"] as const).map((u) => (
        <button
          key={u}
          type="button"
          aria-pressed={s.memoryUnit === u}
          onClick={() =>
            u !== s.memoryUnit &&
            save({ ...s, memoryUnit: u, memoryValue: convertMemory(s.memoryValue, s.memoryUnit, u, state.totalMemory, state.defaults) })
          }
          className={cn(
            "h-7 rounded-md px-2.5 text-label transition-colors duration-150",
            s.memoryUnit === u ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
          )}
        >
          {_t(u === "mb" ? "unit.mb" : "unit.percentOfTotal")}
        </button>
      ))}
    </div>
  )

  return (
    <div className="flex flex-col gap-3">
      {state.schedulingPriority ? (
        <div className="flex flex-wrap items-center gap-1.5 px-1 text-label text-muted-foreground">
          <span>{_t("watchdog.schedulingPriority")}</span>
          <span className="rounded-md bg-muted px-1.5 font-mono text-micro leading-5 text-foreground">
            {state.schedulingPriority}
          </span>
          {state.schedulingPriorityNote ? (
            <Hint label={state.schedulingPriorityNote} side="top">
              <span className="inline-flex items-center gap-1 rounded-sm bg-warning/10 px-1.5 text-caption leading-5 text-warning-ink">
                <AlertTriangleIcon className="size-3 shrink-0" />
                {_t("watchdog.priorityUnraised")}
              </span>
            </Hint>
          ) : null}
        </div>
      ) : null}
      <SettingsCard
        title={_t("section.thresholds")}
        action={
          <Button type="button" size="sm" variant="outline" onClick={() => save(state.defaults)}>
            <RotateCcwIcon />
            {_t("action.restoreDefaults")}
          </Button>
        }
      >
        {field("cpuPercent", _t("field.cpu"), _t("unit.percent"), true)}
        {field("memoryValue", _t("field.memory"), memoryUnit, true)}
        {field("gpuPercent", _t("field.gpu"), _t("unit.percent"), true)}
        {field("sustainSeconds", _t("field.sustain"), _t("unit.seconds"))}
        <div className="flex flex-col">
          <button
            type="button"
            aria-expanded={advanced}
            onClick={() => setAdvanced((v) => !v)}
            className="flex min-h-12 items-center gap-2 border-b border-border px-4 text-left text-body text-foreground last:border-b-0"
          >
            <ChevronRightIcon className="vtl-disclosure size-4 shrink-0 text-muted-foreground" data-open={advanced} />
            {_t("section.advanced")}
          </button>
          {advanced ? (
            <>
              {field("clearRatioPercent", _t("field.clearRatio"), _t("unit.percent"))}
              {field("clearSeconds", _t("field.clearSeconds"), _t("unit.seconds"))}
              {field("sampleIntervalSeconds", _t("field.interval"), _t("unit.seconds"))}
            </>
          ) : null}
        </div>
      </SettingsCard>
    </div>
  )
}

function NumberRow({
  label,
  value,
  unit,
  off,
  onCommit,
}: {
  label: string
  value: number
  unit: React.ReactNode
  /** 0 = 不看这一项时的标注。 */
  off?: string
  /** 存不了（越界）返回 false：输入框回到原值。 */
  onCommit: (raw: string) => boolean
}) {
  const [draft, setDraft] = React.useState(String(value))
  React.useEffect(() => setDraft(String(value)), [value])
  const commit = () => {
    if (draft.trim() === String(value)) return
    if (!onCommit(draft)) setDraft(String(value))
  }
  return (
    <SettingsRow>
      <SettingsRowLabel>{label}</SettingsRowLabel>
      <div className="flex shrink-0 items-center gap-2">
        <Input
          type="number"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === "Enter" && commit()}
          aria-label={label}
          className="h-8 w-24 text-right tabular-nums"
        />
        {typeof unit === "string" ? <span className="min-w-12 text-label text-muted-foreground">{unit}</span> : unit}
        {off ? <span className="rounded-md bg-muted px-1.5 text-caption leading-5 text-muted-foreground">{off}</span> : null}
      </div>
    </SettingsRow>
  )
}
