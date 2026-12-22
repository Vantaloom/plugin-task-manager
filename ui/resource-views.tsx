// 资源占用的几处界面件：会话详情（「…」菜单底部统计）里这个会话的 CPU / 内存 / GPU（Vantaloom 自身在任务管理器里，L72），
// 和会话名后面的占用很高图标（点了进任务管理器、选中这个会话）。

import * as React from "react"
import { FlameIcon } from "lucide-react"

import { cn } from "@vantaloom/ui/lib/utils"
import { Hint } from "@vantaloom/plugin-sdk/shared/hint"
import { useT } from "@vantaloom/plugin-sdk/shared/i18n"

import type { AlertsStore } from "./alerts-store"
import { NS } from "./i18n"
import { type ConversationUsageView, type LineView, type MetricKey, metricLine } from "./usage-model"
import { type UsageStore, useConversationUsage } from "./usage-store"

interface ValueProps {
  store: UsageStore
  conversationId: string
  machine?: string
}

function LineValue({ line }: { line: LineView }) {
  if (!line.hint) return <span className="tabular-nums">{line.text}</span>
  return (
    <Hint label={line.hint} side="left">
      <span className="tabular-nums">{line.text}</span>
    </Hint>
  )
}

function useLine(props: ValueProps, pick: (view: ConversationUsageView) => LineView): LineView {
  const _t = useT(NS)
  const state = useConversationUsage(props.store, props.conversationId, props.machine)
  if (state.status === "loading") return { text: _t("value.sampling"), hint: "" }
  if (state.status === "error") return { text: "—", hint: state.message }
  return pick(state.view)
}

/** 会话这一项：当前 · 峰值；读不到「—」+ 原因；没进程「未运行」。 */
export function UsageMetricValue(props: ValueProps & { metric: MetricKey }) {
  const _t = useT(NS)
  const line = useLine(props, (view) => metricLine(view, props.metric, _t))
  return <LineValue line={line} />
}

/** 这个会话的告警行；没有为空数组。 */
export function useAlertLines(alerts: AlertsStore, conversationId: string): string[] {
  const _t = useT(NS)
  const joined = React.useSyncExternalStore(
    alerts.subscribe,
    () => {
      void _t
      return alerts.badgeFor(conversationId)?.join("\n") ?? ""
    },
    () => ""
  )
  return React.useMemo(() => (joined ? joined.split("\n") : []), [joined])
}

/** 会话名后面的「占用很高」图标：与字同高（1em），危险色；悬停写谁 · 哪项 · 多少；点了进任务管理器、选中这个会话（L72）。 */
export function UsageAlertIcon({
  alerts,
  conversationId,
  onOpen,
  className,
}: {
  alerts: AlertsStore
  conversationId: string
  onOpen: () => void
  className?: string
}) {
  const _t = useT(NS)
  const lines = useAlertLines(alerts, conversationId)
  if (lines.length === 0) return null
  return (
    <Hint label={[...lines, _t("alert.open")].join("\n")}>
      <span
        role="button"
        tabIndex={-1}
        aria-label={_t("alert.icon")}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          onOpen()
        }}
        className={cn("inline-flex shrink-0 cursor-pointer text-destructive", className)}
      >
        <FlameIcon className="size-[1em]" />
      </span>
    </Hint>
  )
}
