import * as React from "react"
import { create } from "@bufbuild/protobuf"
import { KernelHostService, MaintainHostRequestSchema, type MaintainHostResponse } from "@vantaloom/contracts"
import { Button } from "@vantaloom/ui/components/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@vantaloom/ui/components/dialog"
import { toast } from "@vantaloom/ui/components/sonner"
import { useWorkbench } from "@vantaloom/workbench-kernel"
import { useT } from "@vantaloom/plugin-sdk/shared/i18n"
import { NS } from "./i18n"

export function HostActions() {
  const ctx = useWorkbench()
  const _t = useT(NS)
  const [state, setState] = React.useState<MaintainHostResponse>()
  const [panel, setPanel] = React.useState<"restart" | "refresh" | null>(null)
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

  const act = async (action: "refresh" | "restart") => {
    if (!state || pending || restarting) return
    setPending(true)
    try {
      const res = await request(action, state.bootId)
      setState(res)
      if (action === "refresh") { setPanel("refresh"); return }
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
    <div className="ml-auto flex min-w-0 items-center gap-2">
      {!!state?.failures.length && <Button size="sm" variant="ghost" className="text-warning-ink" onClick={() => setPanel("refresh")}>
        {_t("host.issues", { n: String(state.failures.length) })}
      </Button>}
      <Button size="sm" variant="outline" disabled={!state || pending || state.checking} onClick={() => void act("refresh")}>
        {_t(state?.checking ? "host.checking" : "host.refresh")}
      </Button>
      <Button size="sm" variant="outline" disabled={!state || pending} onClick={() => setPanel("restart")}>
        {_t("host.restart")}
      </Button>
      <Dialog open={panel !== null} onOpenChange={(open) => { if (!open && !restarting) setPanel(null) }}>
        <DialogContent aria-describedby={undefined} className="max-w-lg gap-4 p-5">
          <DialogHeader><DialogTitle>{_t(panel === "restart" ? "host.restart" : "host.state")}</DialogTitle></DialogHeader>
          {panel === "restart" ? (
            <div role="status" className="text-body">
              {_t(restarting ? "host.wait" : "host.confirm")}
              {!restarting && !state?.canRestart && <p className="mt-2 text-warning-ink">
                {state?.blockers.join(" · ") || _t("host.development")}
              </p>}
            </div>
          ) : (
            <div role="status" className="max-h-72 overflow-y-auto text-body">
              {state?.checking ? _t("host.checking") : _t("host.checked", { n: String(state?.checked ?? 0) })}
              {state?.failures.map((msg, i) => <p className="mt-2 break-all text-warning-ink" key={i}>{msg}</p>)}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={restarting} onClick={() => setPanel(null)}>{_t("host.cancel")}</Button>
            {panel === "restart" ?
              <Button disabled={!state?.canRestart || pending} onClick={() => void act("restart")}>{_t("host.restart")}</Button> :
              !!state?.failures.length && <Button disabled={pending || state.checking} onClick={() => void act("refresh")}>{_t("host.retry")}</Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
