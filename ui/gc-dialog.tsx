// GC 设置弹窗（L72）：一个插件、内核或「全部插件」的 GOGC 与内存上限。写清现在的值与默认值；空着 = 沿用上一级（插件 → 全部插件
// → 默认）。「应用」即时生效并存下（插件重启后仍生效），「恢复默认」去掉这一级的设定。

import * as React from "react"

import { Button } from "@vantaloom/ui/components/button"
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@vantaloom/ui/components/dialog"
import { Input } from "@vantaloom/ui/components/input"
import { toast } from "@vantaloom/ui/components/sonner"
import { useT } from "@vantaloom/plugin-sdk/shared/i18n"

import { NS } from "./i18n"
import type { GcSettingsView, GcTuningView, GcViewModel, TaskManagerClient } from "./task-manager-client"
import { formatGogc, formatLimit, type GcTarget, MB, parseTuning } from "./gc-model"
import { errorText } from "./table-parts"

export type { GcTarget }

export function GcDialog({
  target,
  machine,
  client,
  settings,
  defaults,
  current,
  onClose,
  onSaved,
}: {
  target: GcTarget | null
  machine: string
  client: TaskManagerClient
  settings: GcSettingsView
  defaults: { gcPercent: number; memoryLimit: number }
  /** 现在生效的值（全部插件那一级没有，用默认值）。 */
  current: GcViewModel | undefined
  onClose: () => void
  onSaved: () => void
}) {
  const _t = useT(NS)
  const level: GcTuningView = target ? (target.id === null ? settings.global : settings.overrides[target.id] ?? {}) : {}
  const [gogc, setGogc] = React.useState("")
  const [limit, setLimit] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  React.useEffect(() => {
    setGogc(level.gcPercent === undefined ? "" : level.gcPercent < 0 ? "off" : String(level.gcPercent))
    setLimit(level.memoryLimit === undefined ? "" : String(Math.round(level.memoryLimit / MB)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.id])

  const save = (tuning: GcTuningView) => {
    if (!target) return
    const next: GcSettingsView = { global: { ...settings.global }, overrides: { ...settings.overrides } }
    if (target.id === null) next.global = tuning
    else next.overrides[target.id] = tuning
    const effectiveGc = tuning.gcPercent ?? (target.id === null ? defaults.gcPercent : settings.global.gcPercent ?? defaults.gcPercent)
    const effectiveLimit = tuning.memoryLimit ?? (target.id === null ? defaults.memoryLimit : settings.global.memoryLimit ?? defaults.memoryLimit)
    if (effectiveGc < 0 && effectiveLimit <= 0) {
      toast.error(_t("gc.errorOff"))
      return
    }
    setBusy(true)
    client
      .updateGc(machine, next)
      .then(({ failed }) => {
        if (failed.length) toast.warning(_t("toast.gcPartial", { n: failed.length, message: failed.map((f) => `${f.id}: ${f.error}`).join("; ") }))
        else toast(_t("toast.gcSaved"))
        onSaved()
        onClose()
      })
      .catch((err: unknown) => toast.error(_t("toast.gcFailed", { message: errorText(err) })))
      .finally(() => setBusy(false))
  }

  const apply = () => {
    const parsed = parseTuning(gogc, limit)
    if ("error" in parsed) {
      toast.error(_t(parsed.error))
      return
    }
    save(parsed.tuning)
  }

  const now = current ?? { gcPercent: defaults.gcPercent, memoryLimit: defaults.memoryLimit, gcPercentOverridden: false, memoryLimitOverridden: false }
  const field = (label: string, value: string, set: (v: string) => void, nowText: string, defText: string, unit?: string) => (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-3">
        <span className="w-24 shrink-0 text-body text-foreground">{label}</span>
        <Input
          value={value}
          onChange={(e) => set(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && apply()}
          placeholder={defText}
          aria-label={label}
          className="h-8 w-32 tabular-nums"
        />
        {unit ? <span className="text-label text-muted-foreground">{unit}</span> : null}
      </div>
      <span className="pl-27 text-label text-muted-foreground tabular-nums">
        {_t("gc.now", { value: nowText })} · {_t("gc.default", { value: defText })}
      </span>
    </div>
  )

  return (
    <Dialog open={Boolean(target)} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent aria-describedby={undefined} className="w-96">
        <DialogHeader>
          <DialogTitle>{target ? _t("gc.title", { name: target.name }) : ""}</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          {field(_t("gc.gogc"), gogc, setGogc, formatGogc(now.gcPercent, _t), formatGogc(defaults.gcPercent, _t))}
          {field(_t("gc.memoryLimit"), limit, setLimit, formatLimit(now.memoryLimit, _t), formatLimit(defaults.memoryLimit, _t), _t("unit.mb"))}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" disabled={busy || (level.gcPercent === undefined && level.memoryLimit === undefined)} onClick={() => save({})}>
            {_t("gc.reset")}
          </Button>
          <span className="flex-1" />
          <Button variant="outline" onClick={onClose}>
            {_t("gc.cancel")}
          </Button>
          <Button disabled={busy} onClick={apply}>
            {_t("gc.apply")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
