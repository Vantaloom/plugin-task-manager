// 「看门狗」（导航最下面那一项，L51 的看门狗是任务管理器的子功能）：所选机器的当前告警、一段时间内的高消耗排行（洞察）、阈值。
// 告警与排行的每一行点了 = 跳到「进程」选中那一行。

import * as React from "react"
import { ChevronDownIcon, FlameIcon } from "lucide-react"

import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@vantaloom/ui/components/dropdown-menu"
import { useT } from "@vantaloom/plugin-sdk/shared/i18n"
import { Menu, MENU_CONTENT_CLASS } from "@vantaloom/plugin-sdk/shared/menu"

import { NS } from "./i18n"
import { useConversationTitles } from "./processes-view"
import type { InsightView, TaskManagerClient } from "./task-manager-client"
import { formatSeconds, rowName, type TaskRowView } from "./task-model"
import { CommandButton, ErrorLine, LoadingLine, SectionTitle, usePoll } from "./table-parts"
import { alertLine, type AlertView, formatMetric, type MetricKey } from "./usage-model"
import type { WatchdogClient } from "./watchdog-client"
import { WatchdogThresholds } from "./watchdog-thresholds"

const WINDOWS = [5, 15, 60] as const
const METRICS: readonly MetricKey[] = ["cpu", "memory", "gpu"]

export function WatchdogView({
  client,
  watchdog,
  machine,
  onLocate,
}: {
  client: TaskManagerClient
  watchdog: WatchdogClient
  machine: string
  /** 跳到「进程」选中这一行。 */
  onLocate: (rowKey: string) => void
}) {
  const _t = useT(NS)
  const titleOf = useConversationTitles()
  const [windowMin, setWindowMin] = React.useState<(typeof WINDOWS)[number]>(15)
  const [metric, setMetric] = React.useState<MetricKey>("cpu")
  const alerts = usePoll<AlertView[]>(() => client.alerts(machine), [client, machine], 2000)
  const insight = usePoll<InsightView>(() => client.insight(machine, windowMin, metric), [client, machine, windowMin, metric], 5000)

  const entryName = (e: InsightView["entries"][number]) =>
    rowName(
      { kind: e.kind, label: e.label, background: e.background, conversationId: e.conversationId, key: e.rowKey } as TaskRowView,
      _t,
      titleOf
    )

  return (
    <div className="min-h-0 flex-1 overflow-y-auto pb-6">
      <SectionTitle>{_t("watchdog.alerts")}</SectionTitle>
      <div className="px-1.5">
        {!alerts.data ? (
          alerts.error ? <ErrorLine message={alerts.error} /> : <LoadingLine />
        ) : alerts.data.length === 0 ? (
          <p className="px-3 py-2 text-body text-muted-foreground">{_t("empty.alerts")}</p>
        ) : (
          alerts.data.map((a) => (
            <button
              key={`${a.groupId}:${a.metric}`}
              type="button"
              onClick={() => onLocate(a.groupId)}
              className="flex h-8 w-full items-center gap-2.5 rounded-lg px-3 text-left text-body hover:bg-muted/50"
            >
              <FlameIcon className="size-4 shrink-0 text-destructive" />
              <span className="w-56 shrink-0 truncate text-foreground">{titleOf(a.conversationId) || a.conversationId}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{alertLine(a, _t)}</span>
              <span className="shrink-0 text-label text-muted-foreground tabular-nums">
                {formatSeconds((Date.now() - a.since) / 1000, _t)}
              </span>
            </button>
          ))
        )}
      </div>

      <SectionTitle
        action={
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <CommandButton aria-label={_t("insight.metric")}>
                  {_t(`metric.${metric}`)}
                  <ChevronDownIcon className="text-muted-foreground" />
                </CommandButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className={MENU_CONTENT_CLASS}>
                {METRICS.map((m) => (
                  <Menu.ChoiceItem key={m} label={_t(`metric.${m}`)} selected={metric === m} onSelect={() => setMetric(m)} closeOnSelect />
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <CommandButton aria-label={_t("insight.window")}>
                  {_t(`insight.window${windowMin}`)}
                  <ChevronDownIcon className="text-muted-foreground" />
                </CommandButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className={MENU_CONTENT_CLASS}>
                {WINDOWS.map((w) => (
                  <Menu.ChoiceItem key={w} label={_t(`insight.window${w}`)} selected={windowMin === w} onSelect={() => setWindowMin(w)} closeOnSelect />
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      >
        {_t("watchdog.insight")}
      </SectionTitle>
      <div className="px-1.5">
        <div className="flex h-8 items-center px-3 text-label text-muted-foreground">
          <span className="min-w-0 flex-1">{_t("col.name")}</span>
          <span className="w-24 shrink-0 text-right">{_t("col.average")}</span>
          <span className="w-24 shrink-0 text-right">{_t("col.peak")}</span>
          <span className="w-24 shrink-0 text-right">{_t("col.highFor")}</span>
          <span className="w-24 shrink-0 text-right">{_t("col.observed")}</span>
        </div>
        {!insight.data ? (
          insight.error ? <ErrorLine message={insight.error} /> : <LoadingLine />
        ) : insight.data.entries.length === 0 ? (
          <p className="px-3 py-2 text-body text-muted-foreground">{_t("empty.insight")}</p>
        ) : (
          insight.data.entries.map((e) => (
            <button
              key={e.rowKey}
              type="button"
              onClick={() => onLocate(e.rowKey)}
              className="flex h-8 w-full items-center rounded-lg px-3 text-left text-body hover:bg-muted/50"
            >
              <span className="min-w-0 flex-1 truncate contain-inline-size text-foreground">{entryName(e)}</span>
              <span className="w-24 shrink-0 text-right text-foreground tabular-nums">{formatMetric(metric, e.average)}</span>
              <span className="w-24 shrink-0 text-right text-muted-foreground tabular-nums">{formatMetric(metric, e.peak)}</span>
              <span className="w-24 shrink-0 text-right text-muted-foreground tabular-nums">
                {insight.data && insight.data.threshold > 0 ? formatSeconds(e.highSeconds, _t) : "—"}
              </span>
              <span className="w-24 shrink-0 text-right text-muted-foreground tabular-nums">{formatSeconds(e.observedSeconds, _t)}</span>
            </button>
          ))
        )}
      </div>

      <div className="mx-auto mt-6 w-full max-w-2xl px-4">
        <WatchdogThresholds client={watchdog} machine={machine} />
      </div>
    </div>
  )
}
