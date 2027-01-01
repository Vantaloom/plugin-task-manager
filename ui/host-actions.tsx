import * as React from "react"
import { PowerIcon, RefreshCwIcon } from "lucide-react"
import { create } from "@bufbuild/protobuf"
import { KernelHostService, MaintainHostRequestSchema, type MaintainHostResponse } from "@vantaloom/contracts"
import { Button } from "@vantaloom/ui/components/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@vantaloom/ui/components/dialog"
import { toast } from "@vantaloom/ui/components/sonner"
import { cn } from "@vantaloom/ui/lib/utils"
import { useWorkbench } from "@vantaloom/workbench-kernel"
import { Hint } from "@vantaloom/plugin-sdk/shared/hint"
import { HoldConfirmItem } from "@vantaloom/plugin-sdk/shared/hold-confirm-item"
import { useT } from "@vantaloom/plugin-sdk/shared/i18n"
import { NS } from "./i18n"

// HoldConfirmItem 提供菜单行的事件，按钮获得焦点后键盘事件也会冒泡到这一行。
const HoldButton: React.ComponentProps<typeof HoldConfirmItem>["item"] = ({
  onSelect: _onSelect, className, disabled, children, ...events
}) => {
  return (
    <div {...events}>
      <button
        type="button"
        disabled={disabled}
        className={cn(
          className,
          "flex h-8 w-full select-none items-center gap-2.5 rounded-lg px-2.5 text-left text-body text-foreground/80 outline-none transition-colors",
          "enabled:hover:bg-foreground/[0.06] enabled:hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50",
          "[&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground"
        )}
      >
        {children}
      </button>
    </div>
  )
}

export function HostActions() {
  const ctx = useWorkbench()
  const _t = useT(NS)
  const [state, setState] = React.useState<MaintainHostResponse>()
  const [showResults, setShowResults] = React.useState(false)
  const [pending, setPending] = React.useState(false)
  const [restarting, setRestarting] = React.useState(false)
  const request = React.useCallback((action: string, bootId = "") =>
    ctx.backend.transport.client(KernelHostService).maintainHost(
      create(MaintainHostRequestSchema, { action, bootId })
    ), [ctx.backend])

  React.useEffect(() => {
    if (restarting || pending) return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const next = await request("status")
        if (live) setState(next)
      } catch (e) {
        if (live) setState(undefined)
      } finally {
        if (live) timer = setTimeout(poll, 1600)
      }
    }
    void poll()
    return () => { live = false; clearTimeout(timer) }
  }, [pending, request, restarting])

  const busy = !state || pending || restarting
  const canRefresh = !busy && !state.checking
  const canRestart = !busy && state.canRestart
  const restartHint = state && !state.canRestart
    ? state.blockers.join(" · ") || _t("host.development")
    : _t("host.confirm")

  const act = async (action: "refresh" | "restart") => {
    if (!state || !(action === "refresh" ? canRefresh : canRestart)) return
    setPending(true)
    try {
      const res = await request(action, state.bootId)
      setState(res)
      if (action === "refresh") {
        setShowResults(true)
        return
      }
      if (!res.restarting) throw new Error(_t("host.failed"))
      setRestarting(true)
      // Wait for a different boot ID. Never navigate into the shutdown gap.
      const end = Date.now() + 90000
      while (Date.now() < end) {
        await new Promise((resolve) => setTimeout(resolve, 800))
        try {
          const response = await fetch("/healthz", { cache: "no-store", signal: AbortSignal.timeout(1800) })
          if (!response.ok) continue
          const health = await response.json()
          if (health.ok && health.bootId && health.bootId !== res.bootId) {
            window.location.reload()
            return
          }
        } catch { /* The listener goes away during restart. */ }
      }
      throw new Error(_t("host.failed"))
    } catch (err) {
      setRestarting(false)
      toast.error(err instanceof Error ? err.message : String(err))
    } finally { setPending(false) }
  }

  return (
    <div className="flex w-full shrink-0 flex-col gap-0.5">
      {!!state?.failures.length && (
        <Button size="sm" variant="ghost" className="justify-start text-warning-ink" onClick={() => setShowResults(true)}>
          {_t("host.issues", { n: String(state.failures.length) })}
        </Button>
      )}
      <Hint label={_t("host.refresh")} side="right">
        <div>
          <HoldConfirmItem
            item={HoldButton}
            icon={RefreshCwIcon}
            label={_t(state?.checking ? "host.checking" : "host.refresh")}
            status={canRefresh ? _t("action.hold") : ""}
            disabled={!canRefresh}
            onConfirm={() => void act("refresh")}
          />
        </div>
      </Hint>
      <Hint label={restartHint} side="right">
        <div>
          <HoldConfirmItem
            item={HoldButton}
            icon={PowerIcon}
            label={_t("host.restart")}
            status={canRestart ? _t("action.hold") : ""}
            disabled={!canRestart}
            onConfirm={() => void act("restart")}
          />
        </div>
      </Hint>
      <Dialog open={showResults || restarting} onOpenChange={setShowResults}>
        <DialogContent aria-describedby={undefined} className="max-w-lg gap-4 p-5">
          <DialogHeader><DialogTitle>{_t(restarting ? "host.restart" : "host.state")}</DialogTitle></DialogHeader>
          {restarting ? (
            <div role="status" className="text-body">{_t("host.wait")}</div>
          ) : (
            <div role="status" className="max-h-72 overflow-y-auto text-body">
              {state?.checking ? _t("host.checking") : _t("host.checked", { n: String(state?.checked ?? 0) })}
              {state?.failures.map((msg, i) => <p className="mt-2 break-all text-warning-ink" key={i}>{msg}</p>)}
            </div>
          )}
          {!restarting && (
            <DialogFooter>
              <Button variant="outline" onClick={() => setShowResults(false)}>{_t("host.cancel")}</Button>
              {!!state?.failures.length && (
                <HoldConfirmItem
                  item={HoldButton}
                  icon={RefreshCwIcon}
                  label={_t("host.retry")}
                  status={_t("action.hold")}
                  disabled={!canRefresh}
                  onConfirm={() => void act("refresh")}
                />
              )}
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
