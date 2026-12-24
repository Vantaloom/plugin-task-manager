import { useViewState } from "./view-state"
// 任务管理器（L72）：设置弹窗里「资源看门狗」那一格改成的整页（占满内容区）。样子照文件选择器：灰外框上一行是名字与机器标签，
// 左边自己的导航窗格（进程、性能、插件、详细信息；最下面单独一项「看门狗」，相当于 Windows 任务管理器左下角的「设置」），
// 右边嵌一块圆角面板。切机器后所有请求都发给那台机器（离线的灰着、点不了）。只有当前这一页在拉数据，关掉就停。

import * as React from "react"
import { ActivityIcon, ChartSplineIcon, DogIcon, ListIcon, PuzzleIcon } from "lucide-react"

import { cn } from "@vantaloom/ui/lib/utils"
import { useWorkbench } from "@vantaloom/workbench-kernel"
import { SETTINGS_DIALOG_IDS, SETTINGS_EVENTS } from "@vantaloom/plugin-sdk/plugins/settings/extension-points"
import { useT } from "@vantaloom/plugin-sdk/shared/i18n"

import { HostActions } from "./host-actions"
import { DetailsView } from "./details-view"
import { type FocusRequest, type PageKey, peekFocus, subscribeFocus, takeFocus } from "./focus"
import { GcDialog, type GcTarget } from "./gc-dialog"
import { NS } from "./i18n"
import { PerformanceView } from "./performance-view"
import { PluginsView } from "./plugins-view"
import { ProcessesView } from "./processes-view"
import { useTaskActions } from "./task-actions"
import type { TaskManagerClient, TaskPluginsView } from "./task-manager-client"
import { usePoll } from "./table-parts"
import type { WatchdogClient } from "./watchdog-client"
import { WatchdogView } from "./watchdog-view"

const TOP: ReadonlyArray<{ key: PageKey; icon: React.ComponentType<{ className?: string }> }> = [
  { key: "processes", icon: ActivityIcon },
  { key: "performance", icon: ChartSplineIcon },
  { key: "plugins", icon: PuzzleIcon },
  { key: "details", icon: ListIcon },
]

/** 拉数据的间隔：任务管理器开着时高频（后端两次采样至少隔 750ms，几页一起看也只采一次）。 */
const POLL_MS = 1000

export function TaskManagerPage({ client, watchdog }: { client: TaskManagerClient; watchdog: WatchdogClient }) {
  const _t = useT(NS)
  const ctx = useWorkbench()
  const node = ctx.backend?.nodeId || "local"
  const [initial] = React.useState(() => peekFocus())
  React.useEffect(() => {
    if (!initial) return
    takeFocus()
    const target = initial.machine || "local"
    if (target !== node) {
      ctx.emit(SETTINGS_EVENTS.open, SETTINGS_DIALOG_IDS.settings, "task-manager", target)
    }
  }, [ctx, initial, node])
  const [page, setPage] = useViewState<PageKey>("page", raw =>
    raw === "performance" || raw === "plugins" || raw === "details" || raw === "watchdog" ? raw : "processes")
  React.useEffect(() => {
    if (initial?.page) setPage(initial.page)
  }, [initial, setPage])
  const [focusKey, setFocusKey] = React.useState<string | undefined>(initial?.rowKey)

  // 页开着时又从别处点进来（标题后的图标）。
  React.useEffect(
    () =>
      subscribeFocus(() => {
        const f: FocusRequest | null = takeFocus()
        if (!f) return
        const target = f.machine || "local"
        if (target !== node) {
          ctx.emit(SETTINGS_EVENTS.open, SETTINGS_DIALOG_IDS.settings, "task-manager", target)
        }
        setPage(f.page)
        setFocusKey(f.rowKey)
      }),
    [ctx, node]
  )

  return (
    <div className="flex size-full min-h-0 flex-col bg-sidebar">
      <div className="flex h-12 shrink-0 items-center gap-2 pr-14 pl-4">
        <h2 className="w-48 shrink-0 truncate text-body font-semibold text-foreground">{_t("page.title")}</h2>
        {(ctx.backend?.normalizeNodeId?.(node) ?? node) === "local" && <HostActions />}
      </div>
      <div className="flex min-h-0 flex-1 gap-1.5 px-2 pb-2">
        <nav aria-label={_t("nav.aria")} className="flex w-52 shrink-0 flex-col gap-0.5">
          {TOP.map((item) => (
            <NavItem key={item.key} icon={item.icon} label={_t(`nav.${item.key}`)} active={page === item.key} onClick={() => setPage(item.key)} />
          ))}
          <span className="flex-1" />
          <NavItem icon={DogIcon} label={_t("nav.watchdog")} active={page === "watchdog"} onClick={() => setPage("watchdog")} />
        </nav>
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-background">
          <PageBody
            key={`${node}:${page}`}
            page={page}
            node={node}
            client={client}
            watchdog={watchdog}
            focusKey={focusKey}
            onFocused={() => setFocusKey(undefined)}
            onLocate={(rowKey) => {
              setFocusKey(rowKey)
              setPage("processes")
            }}
          />
        </div>
      </div>
    </div>
  )
}

function NavItem({
  icon: Icon,
  label,
  active,
  onClick,
}: {
  icon: React.ComponentType<{ className?: string }>
  label: string
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      onClick={onClick}
      className={cn(
        "flex h-8 w-full shrink-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-body outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40",
        active ? "bg-muted font-medium text-foreground" : "text-foreground/80 hover:bg-foreground/[0.06] hover:text-foreground"
      )}
    >
      <Icon className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  )
}

function PageBody({
  page,
  node,
  client,
  watchdog,
  focusKey,
  onFocused,
  onLocate,
}: {
  page: PageKey
  node: string
  client: TaskManagerClient
  watchdog: WatchdogClient
  focusKey?: string
  onFocused: () => void
  onLocate: (rowKey: string) => void
}) {
  const [gcTarget, setGcTarget] = React.useState<GcTarget | null>(null)
  // GC 弹窗要现在的设定：插件页自己在拉；别的页打开弹窗时现拉一次。
  const [gcData, setGcData] = React.useState<TaskPluginsView | undefined>()
  const openGc = React.useCallback(
    (target: GcTarget, data?: TaskPluginsView) => {
      setGcTarget(target)
      if (data) setGcData(data)
      else void client.plugins(node).then(setGcData, () => undefined)
    },
    [client, node]
  )

  let body: React.ReactNode
  if (page === "processes") {
    body = <ProcessesPage client={client} node={node} focusKey={focusKey} onFocused={onFocused} onGc={(target) => openGc(target)} />
  } else if (page === "details") {
    body = <DetailsPage client={client} node={node} />
  } else if (page === "performance") {
    body = <PerformancePage client={client} node={node} />
  } else if (page === "plugins") {
    body = <PluginsPage client={client} node={node} onGc={openGc} />
  } else {
    body = <WatchdogView client={client} watchdog={watchdog} machine={node} onLocate={onLocate} />
  }

  const current =
    gcTarget && gcData
      ? gcTarget.id === "kernel"
        ? gcData.kernelGc
        : gcTarget.id
          ? gcData.plugins.find((p) => p.id === gcTarget.id)?.gc
          : undefined
      : undefined
  return (
    <>
      {body}
      {gcData ? (
        <GcDialog
          target={gcTarget}
          machine={node}
          client={client}
          settings={gcData.settings}
          defaults={gcData.defaults}
          current={current}
          onClose={() => setGcTarget(null)}
          onSaved={() => void client.plugins(node).then(setGcData, () => undefined)}
        />
      ) : null}
    </>
  )
}

function ProcessesPage({
  client,
  node,
  focusKey,
  onFocused,
  onGc,
}: {
  client: TaskManagerClient
  node: string
  focusKey?: string
  onFocused: () => void
  onGc: (target: GcTarget) => void
}) {
  const poll = usePoll(() => client.snapshot(node), [client, node], POLL_MS)
  const actions = useTaskActions(client, node, poll.refresh)
  return (
    <ProcessesView poll={poll} actions={actions} focusKey={focusKey} onFocused={onFocused} onGc={(pluginId, name) => onGc({ id: pluginId, name })} />
  )
}

function DetailsPage({ client, node }: { client: TaskManagerClient; node: string }) {
  const poll = usePoll(() => client.snapshot(node, { withProcesses: true, withCommandLines: true }), [client, node], POLL_MS)
  return <DetailsView poll={poll} />
}

function PerformancePage({ client, node }: { client: TaskManagerClient; node: string }) {
  const poll = usePoll(() => client.performance(node), [client, node], POLL_MS)
  return <PerformanceView poll={poll} />
}

function PluginsPage({
  client,
  node,
  onGc,
}: {
  client: TaskManagerClient
  node: string
  onGc: (target: GcTarget, data?: TaskPluginsView) => void
}) {
  const poll = usePoll(() => client.plugins(node), [client, node], POLL_MS * 2)
  const actions = useTaskActions(client, node, poll.refresh)
  return <PluginsView poll={poll} actions={actions} onGc={(target) => onGc(target, poll.data)} />
}
