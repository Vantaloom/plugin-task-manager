// 「插件」：每个后端插件的状态（运行 / 休眠 / 熔断…）、占用、Go 堆、GC（现在的值，带「设过」的标记）、最近一次唤醒、租约；
// 行右键 / 命令条：休眠、重启、结束任务、释放内存、GC 设置（按住确认，GC 在弹窗里填好再应用）。

import * as React from "react"
import { ChevronDownIcon, GaugeIcon, MemoryStickIcon, MoonIcon, PlayIcon, RotateCwIcon, XCircleIcon } from "lucide-react"

import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@vantaloom/ui/components/context-menu"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@vantaloom/ui/components/dropdown-menu"
import { cn } from "@vantaloom/ui/lib/utils"
import { EmptyState } from "@vantaloom/plugin-sdk/shared/empty-state"
import { SearchField } from "@vantaloom/plugin-sdk/shared/gallery"
import { Hint } from "@vantaloom/plugin-sdk/shared/hint"
import { HoldConfirmItem } from "@vantaloom/plugin-sdk/shared/hold-confirm-item"
import { useT } from "@vantaloom/plugin-sdk/shared/i18n"
import { MENU_CONTENT_CLASS } from "@vantaloom/plugin-sdk/shared/menu"

import { formatGogc, formatLimit, type GcTarget } from "./gc-model"
import { NS } from "./i18n"
import type { TaskActions } from "./task-actions"
import type { TaskPluginsView, TaskPluginView } from "./task-manager-client"
import type { TaskRowView } from "./task-model"
import { CommandButton, ErrorLine, LoadingLine, MetricCell, type Poll } from "./table-parts"
import { formatBytes } from "./usage-model"

function formatTime(ms: number): string {
  if (!ms) return "—"
  return new Date(ms).toLocaleTimeString(undefined, { hour12: false })
}

/** 插件行当成进程列表里的那一行（结束任务 / 释放内存按行 key 走）。 */
function pluginRow(p: TaskPluginView): TaskRowView {
  const none = { ok: false, value: 0, reason: "" }
  return {
    key: p.rowKey,
    kind: "plugin",
    label: p.name,
    groupKey: "vantaloom",
    conversationId: "",
    pluginId: p.id,
    background: false,
    rootPid: p.pid,
    pids: p.pid ? [p.pid] : [],
    usage: p.usage ?? { cpu: none, memory: none, gpu: none, disk: none, network: none, processes: 0 },
    actions: [],
    pluginState: p.state,
  }
}

export function PluginsView({
  poll,
  actions,
  onGc,
}: {
  poll: Poll<TaskPluginsView>
  actions: TaskActions
  onGc: (target: GcTarget) => void
}) {
  const _t = useT(NS)
  const [query, setQuery] = React.useState("")
  const data = poll.data
  const list = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    const all = data?.plugins ?? []
    const hits = q ? all.filter((p) => p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q) || String(p.pid) === q) : all
    // 醒着的在前，各自按内存从高到低，再按名字。
    return [...hits].sort((a, b) => {
      const ra = a.pid > 0 ? 0 : 1
      const rb = b.pid > 0 ? 0 : 1
      if (ra !== rb) return ra - rb
      const ma = a.usage?.memory.ok ? a.usage.memory.value : 0
      const mb = b.usage?.memory.ok ? b.usage.memory.value : 0
      return mb - ma || a.name.localeCompare(b.name)
    })
  }, [data, query])

  const recoverableList = React.useMemo(() => {
    const all = data?.plugins ?? []
    const rank = (p: TaskPluginView) => {
      if (p.state === "circuitOpen") return 0
      if (p.pid === 0) return 1
      return 2
    }
    return [...all].sort((a, b) => rank(a) - rank(b) || (a.name || a.id).localeCompare(b.name || b.id))
  }, [data])

  const hold = _t("action.hold")
  const items = (Item: typeof DropdownMenuItem, p: TaskPluginView, Sep: React.ComponentType) => {
    const running = p.pid > 0
    return (
      <>
        {running ? (
          <HoldConfirmItem item={Item} icon={MemoryStickIcon} label={_t("action.releaseMemory")} status={hold} onConfirm={() => actions.release([p.rowKey])} />
        ) : null}
        <Item onSelect={() => onGc({ id: p.id, name: p.name || p.id })}>
          <GaugeIcon />
          {_t("action.gc")}
        </Item>
        {running ? (
          <HoldConfirmItem item={Item} icon={MoonIcon} label={_t("action.sleep")} status={hold} onConfirm={() => actions.sleepPlugin(p.id, p.name || p.id)} />
        ) : null}
        <HoldConfirmItem
          item={Item}
          icon={running ? RotateCwIcon : PlayIcon}
          label={running ? _t("action.restart") : _t("action.startOrRecover")}
          status={hold}
          onConfirm={() => actions.restartPlugin(p.id, p.name || p.id)}
        />
        {running ? (
          <>
            <Sep />
            <HoldConfirmItem
              item={Item}
              icon={XCircleIcon}
              label={_t("action.endTask")}
              status={hold}
              onConfirm={() => actions.endTask(pluginRow(p), p.name || p.id)}
            />
          </>
        ) : null}
      </>
    )
  }

  // 插件页没有整机总内存：内存格按绝对值高亮。
  const total = 0
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-2">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <CommandButton disabled={!data || recoverableList.length === 0}>
              <PlayIcon className="text-muted-foreground" />
              {_t("action.startOrRecover")}
              <ChevronDownIcon className="text-muted-foreground" />
            </CommandButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className={cn(MENU_CONTENT_CLASS, "max-h-80 w-72 overflow-y-auto")}>
            {recoverableList.map((p) => (
              <DropdownMenuItem
                key={p.id}
                onSelect={() => actions.restartPlugin(p.id, p.name || p.id)}
              >
                {p.pid > 0 ? <RotateCwIcon /> : <PlayIcon />}
                <span className="min-w-0 flex-1 truncate">{p.name || p.id}</span>
                <span className={cn("ml-2 shrink-0 text-caption", p.state === "circuitOpen" ? "text-destructive" : "text-muted-foreground")}>
                  {_t(`pluginState.${p.state}`)}
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <CommandButton disabled={!data}>
              <MoonIcon className="text-muted-foreground" />
              {_t("action.sleepIdle")}
              <ChevronDownIcon className="text-muted-foreground" />
            </CommandButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className={MENU_CONTENT_CLASS}>
            <HoldConfirmItem item={DropdownMenuItem} icon={MoonIcon} label={_t("action.sleepIdle")} status={hold} onConfirm={actions.sleepIdle} />
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <CommandButton disabled={!data}>
              <GaugeIcon className="text-muted-foreground" />
              {_t("action.gc")}
              <ChevronDownIcon className="text-muted-foreground" />
            </CommandButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className={MENU_CONTENT_CLASS}>
            <DropdownMenuItem onSelect={() => onGc({ id: null, name: _t("gc.global") })}>
              <GaugeIcon />
              {_t("action.gcGlobal")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onGc({ id: "kernel", name: _t("row.kernel") })}>
              <GaugeIcon />
              {_t("row.kernel")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <span className="flex-1" />
        <SearchField value={query} onChange={setQuery} placeholder={_t("search.placeholder")} className="w-56" />
      </div>
      <div className="@container flex min-h-0 flex-1 flex-col">
        <div className="flex h-8 shrink-0 items-center border-b border-border px-1.5 text-label text-muted-foreground">
          <span className="min-w-0 flex-1 px-3">{_t("col.name")}</span>
          <span className="w-20 shrink-0 px-3">{_t("col.state")}</span>
          <span className="w-20 shrink-0 px-3 text-right">{_t("col.cpu")}</span>
          <span className="w-24 shrink-0 px-3 text-right">{_t("col.memory")}</span>
          <span className="hidden w-24 shrink-0 px-3 text-right @2xl:block">{_t("col.goHeap")}</span>
          <span className="w-20 shrink-0 px-3 text-right">{_t("col.gc")}</span>
          <span className="w-24 shrink-0 px-3 text-right">{_t("col.memoryLimit")}</span>
          <span className="hidden w-24 shrink-0 px-3 @3xl:block">{_t("col.wokeAt")}</span>
          <span className="hidden w-16 shrink-0 px-3 text-right @3xl:block">{_t("col.leases")}</span>
        </div>
        <div role="grid" aria-label={_t("nav.plugins")} className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
          {!data ? (
            poll.error ? <ErrorLine message={poll.error} /> : <LoadingLine />
          ) : list.length === 0 ? (
            <EmptyState compact description={_t("empty.plugins")} className="h-full" />
          ) : (
            list.map((p) => (
              <ContextMenu key={p.id}>
                <ContextMenuTrigger asChild>
                  <div role="row" className="flex h-8 cursor-default items-stretch rounded-lg text-body select-none hover:bg-muted/50">
                    <span className="flex min-w-0 flex-1 items-center px-3">
                      <Hint label={p.id} side="top">
                        <span className={cn("truncate", p.pid > 0 ? "text-foreground" : "text-muted-foreground")}>{p.name || p.id}</span>
                      </Hint>
                    </span>
                    <span className={cn("flex w-20 shrink-0 items-center px-3", p.state === "circuitOpen" ? "text-destructive" : "text-muted-foreground")}>
                      {p.recentCrashes > 0 && p.state !== "circuitOpen" ? (
                        <Hint label={String(p.recentCrashes)} side="top">
                          <span>{_t(`pluginState.${p.state}`)}</span>
                        </Hint>
                      ) : (
                        _t(`pluginState.${p.state}`)
                      )}
                    </span>
                    {p.usage ? (
                      <>
                        <MetricCell metric="cpu" reading={p.usage.cpu} totalMemory={total} className="w-20" />
                        <MetricCell metric="memory" reading={p.usage.memory} totalMemory={total} className="w-24" />
                      </>
                    ) : (
                      <>
                        <span className="flex w-20 shrink-0 items-center justify-end px-3 text-muted-foreground">—</span>
                        <span className="flex w-24 shrink-0 items-center justify-end px-3 text-muted-foreground">—</span>
                      </>
                    )}
                    <span className="hidden w-24 shrink-0 items-center justify-end px-3 text-muted-foreground tabular-nums @2xl:flex">
                      {p.runtime ? formatBytes(p.runtime.heapAlloc) : p.runtimeError ? <Hint label={p.runtimeError} side="top"><span>—</span></Hint> : "—"}
                    </span>
                    <span className={cn("flex w-20 shrink-0 items-center justify-end px-3 tabular-nums", p.gc.gcPercentOverridden ? "text-info-ink" : "text-muted-foreground")}>
                      {formatGogc(p.gc.gcPercent, _t)}
                    </span>
                    <span className={cn("flex w-24 shrink-0 items-center justify-end px-3 tabular-nums", p.gc.memoryLimitOverridden ? "text-info-ink" : "text-muted-foreground")}>
                      {formatLimit(p.gc.memoryLimit, _t)}
                    </span>
                    <span className="hidden w-24 shrink-0 items-center px-3 text-muted-foreground tabular-nums @3xl:flex">{formatTime(p.wokeAt)}</span>
                    <span className="hidden w-16 shrink-0 items-center justify-end px-3 text-muted-foreground tabular-nums @3xl:flex">
                      {p.leaseReasons.length > 0 ? (
                        <Hint label={p.leaseReasons.join("\n")} side="left">
                          <span>{p.leaseReasons.length}</span>
                        </Hint>
                      ) : (
                        "0"
                      )}
                    </span>
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent menuTarget={{ kind: "task-manager.plugin", id: p.id }} className={MENU_CONTENT_CLASS}>
                  {items(ContextMenuItem as unknown as typeof DropdownMenuItem, p, ContextMenuSeparator)}
                </ContextMenuContent>
              </ContextMenu>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
