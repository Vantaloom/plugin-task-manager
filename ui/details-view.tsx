import { useViewState, sortDecoder } from "./view-state"
// 「详细信息」：逐个进程——名称、PID、所属（会话 / 插件 / Vantaloom 自身）、CPU、内存、优先级、启动时间、命令行；可排序、可搜。

import * as React from "react"

import { cn } from "@vantaloom/ui/lib/utils"
import { EmptyState } from "@vantaloom/plugin-sdk/shared/empty-state"
import { SearchField } from "@vantaloom/plugin-sdk/shared/gallery"
import { Hint } from "@vantaloom/plugin-sdk/shared/hint"
import { useT } from "@vantaloom/plugin-sdk/shared/i18n"

import { NS } from "./i18n"
import { useConversationTitles } from "./processes-view"
import type { TaskSnapshotView } from "./task-manager-client"
import { type DetailSortKey, type ProcessView, rowName, sortProcesses, type TaskRowView } from "./task-model"
import { ErrorLine, LoadingLine, MetricCell, type Poll, SortHeader } from "./table-parts"
import { reasonText } from "./usage-model"

function formatStarted(ms: number): string {
  if (!ms) return "—"
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function DetailsView({ poll }: { poll: Poll<TaskSnapshotView> }) {
  const _t = useT(NS)
  const titleOf = useConversationTitles()
  const [sort, setSort] = useViewState("detailSort", sortDecoder<DetailSortKey>(["name", "pid", "owner", "cpu", "memory", "priority", "started"], { key: "cpu", desc: true }))
  const [query, setQuery] = React.useState("")
  const snap = poll.data

  const rows = React.useMemo(() => new Map<string, TaskRowView>((snap?.rows ?? []).map((r) => [r.key, r])), [snap])
  const ownerOf = React.useCallback(
    (p: ProcessView) => {
      const row = rows.get(p.rowKey)
      if (!row) return ""
      const group = row.groupKey ? rows.get(row.groupKey) : undefined
      const own = rowName(row, _t, titleOf)
      return group ? `${rowName(group, _t, titleOf)} · ${own}` : own
    },
    [rows, _t, titleOf]
  )
  const list = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    const all = snap?.processes ?? []
    const hits = q
      ? all.filter((p) => p.name.toLowerCase().includes(q) || String(p.pid) === q || p.commandLine.toLowerCase().includes(q) || ownerOf(p).toLowerCase().includes(q))
      : all
    return sortProcesses(hits, sort, ownerOf)
  }, [snap, query, sort, ownerOf])

  const total = snap?.totalMemory ?? 0
  const header = (key: DetailSortKey, label: string, className: string, desc = false) => (
    <SortHeader label={label} sortKey={key} sort={sort} onSort={setSort} defaultDesc={desc} className={className} />
  )
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-2">
        <span className="flex-1" />
        <SearchField value={query} onChange={setQuery} placeholder={_t("search.placeholder")} className="w-56" />
      </div>
      <div className="@container flex min-h-0 flex-1 flex-col">
        <div className="flex h-8 shrink-0 items-stretch border-b border-border px-1.5 text-label text-muted-foreground">
          {header("name", _t("col.name"), "w-44")}
          {header("pid", _t("col.pid"), "w-20 justify-end")}
          {header("owner", _t("col.owner"), "w-56")}
          {header("cpu", _t("col.cpu"), "w-20 justify-end", true)}
          {header("memory", _t("col.memory"), "w-24 justify-end", true)}
          {header("priority", _t("col.priority"), "hidden w-24 @3xl:flex")}
          {header("started", _t("col.started"), "hidden w-32 @3xl:flex", true)}
          <span className="flex min-w-0 flex-1 items-center px-3">{_t("col.commandLine")}</span>
        </div>
        <div role="grid" aria-label={_t("nav.details")} className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
          {!snap ? (
            poll.error ? <ErrorLine message={poll.error} /> : <LoadingLine />
          ) : list.length === 0 ? (
            <EmptyState compact description={query.trim() ? _t("empty.match") : _t("empty.processes")} className="h-full" />
          ) : (
            list.map((p) => (
              <div key={p.pid} role="row" className="flex h-8 items-stretch rounded-lg text-body hover:bg-muted/50">
                <span className="flex w-44 shrink-0 items-center truncate px-3 text-foreground">{p.name || "—"}</span>
                <span className="flex w-20 shrink-0 items-center justify-end px-3 text-muted-foreground tabular-nums">{p.pid}</span>
                <span className="flex w-56 shrink-0 items-center px-3 text-muted-foreground">
                  <span className="truncate">{ownerOf(p)}</span>
                </span>
                <MetricCell metric="cpu" reading={p.usage.cpu} totalMemory={total} className="w-20" />
                <MetricCell metric="memory" reading={p.usage.memory} totalMemory={total} className="w-24" />
                <span className="hidden w-24 shrink-0 items-center px-3 text-muted-foreground @3xl:flex">{_t(`priority.${p.priority}`)}</span>
                <span className="hidden w-32 shrink-0 items-center px-3 text-muted-foreground tabular-nums @3xl:flex">{formatStarted(p.startedAt)}</span>
                <span className={cn("flex min-w-0 flex-1 items-center px-3", p.commandLine ? "text-muted-foreground" : "text-muted-foreground/60")}>
                  {p.commandLine ? (
                    <Hint label={p.commandLine} side="top">
                      <span className="truncate font-mono text-label">{p.commandLine}</span>
                    </Hint>
                  ) : p.commandLineProblem ? (
                    <Hint label={reasonText(p.commandLineProblem, _t)} side="top">
                      <span>—</span>
                    </Hint>
                  ) : (
                    "—"
                  )}
                </span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
