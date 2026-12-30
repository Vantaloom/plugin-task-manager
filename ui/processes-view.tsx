import { useViewState, useCollapsed, sortDecoder } from "./view-state"
// 「进程」：按会话分组（智能体、它的命令、它的终端）、用户终端、Vantaloom 自身（内核、插件、终端守护进程、浏览器内核、MCP 服务）；
// 列可排序，默认 CPU 从高到低，占得多的那一格高亮。行右键 / 命令条下拉里是能做的动作（按住确认）。约 1 秒刷新一次。

import * as React from "react"
import { AlertTriangleIcon, ChevronDownIcon, ChevronRightIcon, MemoryStickIcon, XCircleIcon } from "lucide-react"

import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@vantaloom/ui/components/context-menu"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@vantaloom/ui/components/dropdown-menu"
import { cn } from "@vantaloom/ui/lib/utils"
import { useConversationList } from "@vantaloom/plugin-sdk/plugins/conversation-data/api"
import { EmptyState } from "@vantaloom/plugin-sdk/shared/empty-state"
import { SearchField } from "@vantaloom/plugin-sdk/shared/gallery"
import { Hint } from "@vantaloom/plugin-sdk/shared/hint"
import { HoldConfirmItem } from "@vantaloom/plugin-sdk/shared/hold-confirm-item"
import { useT } from "@vantaloom/plugin-sdk/shared/i18n"
import { MENU_CONTENT_CLASS } from "@vantaloom/plugin-sdk/shared/menu"

import { NS } from "./i18n"
import { RowActionItems, type TaskActions } from "./task-actions"
import type { TaskSnapshotView } from "./task-manager-client"
import {
  arrangeRows,
  COLUMN_METRICS,
  DEFAULT_SORT,
  type DisplayRow,
  filterRows,
  isHeader,
  rowName,
  type SortState,
  type TaskRowView,
} from "./task-model"
import { CommandButton, ErrorLine, LoadingLine, MetricCell, type Poll, SortHeader } from "./table-parts"

/** 会话 id → 标题（会话列表里有的）。 */
export function useConversationTitles(): (id: string) => string | undefined {
  const list = useConversationList()
  return React.useMemo(() => {
    const titles = new Map(list.map((c) => [c.id, c.title]))
    return (id: string) => titles.get(id)
  }, [list])
}

export function ProcessesView({
  poll,
  actions,
  focusKey,
  onFocused,
  onGc,
}: {
  poll: Poll<TaskSnapshotView>
  actions: TaskActions
  /** 从告警 / 排行点进来时要选中的行。 */
  focusKey?: string
  onFocused: () => void
  onGc: (pluginId: string, name: string) => void
}) {
  const _t = useT(NS)
  const titleOf = useConversationTitles()
  const [sort, setSort] = useViewState<SortState>("processSort", sortDecoder(["cpu", "memory", "gpu", "disk", "network", "name"], DEFAULT_SORT))
  const [query, setQuery] = React.useState("")
  const [collapsed, setCollapsed] = useCollapsed()
  const [selected, setSelected] = React.useState<string | null>(null)
  const listRef = React.useRef<HTMLDivElement>(null)

  const nameOf = React.useCallback((row: TaskRowView) => rowName(row, _t, titleOf), [_t, titleOf])
  const snap = poll.data
  const display = React.useMemo<DisplayRow[]>(
    () => (snap ? arrangeRows(filterRows(snap.rows, query, nameOf), sort, nameOf, query.trim() ? new Set() : collapsed) : []),
    [snap, query, nameOf, sort, collapsed]
  )

  // 点进来定位：选中、展开它的组、滚到它。会话分组的 key 由会话 id 拼成（告警给的是会话）。
  React.useEffect(() => {
    if (!focusKey || !snap) return
    const row = snap.rows.find((r) => r.key === focusKey) ?? snap.rows.find((r) => r.conversationId && `conversation:${r.conversationId}` === focusKey)
    if (!row) return
    setSelected(row.key)
    if (row.groupKey) setCollapsed((prev) => (prev.has(row.groupKey) ? new Set([...prev].filter((k) => k !== row.groupKey)) : prev))
    setQuery("")
    onFocused()
    requestAnimationFrame(() => {
      listRef.current?.querySelector(`[data-row-key="${CSS.escape(row.key)}"]`)?.scrollIntoView({ block: "center" })
    })
  }, [focusKey, snap, onFocused])

  const selectedRow = snap?.rows.find((r) => r.key === selected) ?? null
  const toggle = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  const total = snap?.totalMemory ?? 0

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-2">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <CommandButton disabled={!selectedRow || !(selectedRow.actions.includes("endTask") || selectedRow.actions.includes("stopSession"))}>
              <XCircleIcon className="text-muted-foreground" />
              {_t("action.endTask")}
              <ChevronDownIcon className="text-muted-foreground" />
            </CommandButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className={MENU_CONTENT_CLASS}>
            {selectedRow ? (
              selectedRow.actions.includes("endTask") ? (
                <HoldConfirmItem
                  item={DropdownMenuItem}
                  icon={XCircleIcon}
                  label={_t("action.endTask")}
                  status={_t("action.hold")}
                  onConfirm={() => actions.endTask(selectedRow, nameOf(selectedRow))}
                />
              ) : (
                <HoldConfirmItem
                  item={DropdownMenuItem}
                  icon={XCircleIcon}
                  label={_t("action.stopSession")}
                  status={_t("action.hold")}
                  onConfirm={() => actions.stopSession(selectedRow, nameOf(selectedRow))}
                />
              )
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <CommandButton disabled={!snap}>
              <MemoryStickIcon className="text-muted-foreground" />
              {_t("action.releaseMemory")}
              <ChevronDownIcon className="text-muted-foreground" />
            </CommandButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className={MENU_CONTENT_CLASS}>
            <HoldConfirmItem
              item={DropdownMenuItem}
              icon={MemoryStickIcon}
              label={_t("action.releaseAll")}
              status={_t("action.hold")}
              onConfirm={() => actions.release([])}
            />
            {selectedRow && selectedRow.kind !== "vantaloom" && selectedRow.actions.includes("releaseMemory") ? (
              <HoldConfirmItem
                item={DropdownMenuItem}
                icon={MemoryStickIcon}
                label={nameOf(selectedRow)}
                status={_t("action.hold")}
                onConfirm={() => actions.release([selectedRow.key])}
              />
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        <span className="flex-1" />
        {snap?.problems.length ? (
          <Hint label={snap.problems.map((p) => _t("hint.problem", { text: p })).join("\n")} side="bottom">
            <span role="img" aria-label={snap.problems.join("; ")} className="grid size-7 place-items-center text-warning-ink">
              <AlertTriangleIcon className="size-4" />
            </span>
          </Hint>
        ) : null}
        <SearchField value={query} onChange={setQuery} placeholder={_t("search.placeholder")} className="w-56" />
      </div>

      <div className="flex h-8 shrink-0 items-stretch border-b border-border pr-1.5 pl-1.5 text-label text-muted-foreground">
        <SortHeader label={_t("col.name")} sortKey="name" sort={sort} onSort={setSort} className="min-w-0 flex-1 pl-9" />
        {COLUMN_METRICS.map((m) => (
          <SortHeader
            key={m}
            label={_t(`col.${m}`)}
            sortKey={m}
            sort={sort}
            onSort={setSort}
            defaultDesc
            className="w-24 justify-end"
          />
        ))}
      </div>

      <div ref={listRef} role="treegrid" aria-label={_t("nav.processes")} className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
        {!snap ? (
          poll.error ? <ErrorLine message={poll.error} /> : <LoadingLine />
        ) : display.length === 0 ? (
          <EmptyState compact description={query.trim() ? _t("empty.match") : _t("empty.processes")} className="h-full" />
        ) : (
          display.map((d) => (
            <ProcessRow
              key={d.row.key}
              display={d}
              name={nameOf(d.row)}
              selected={selected === d.row.key}
              totalMemory={total}
              actions={actions}
              onSelect={() => setSelected(d.row.key)}
              onToggle={() => toggle(d.row.key)}
              onGc={onGc}
            />
          ))
        )}
      </div>
    </div>
  )
}

function ProcessRow({
  display,
  name,
  selected,
  totalMemory,
  actions,
  onSelect,
  onToggle,
  onGc,
}: {
  display: DisplayRow
  name: string
  selected: boolean
  totalMemory: number
  actions: TaskActions
  onSelect: () => void
  onToggle: () => void
  onGc: (pluginId: string, name: string) => void
}) {
  const _t = useT(NS)
  const { row, depth, collapsed, childCount } = display
  const header = isHeader(row)
  const Chevron = collapsed ? ChevronRightIcon : ChevronDownIcon
  const line = (
    <div
      role="row"
      aria-selected={selected}
      aria-expanded={header ? !collapsed : undefined}
      data-row-key={row.key}
      onClick={onSelect}
      onDoubleClick={header ? onToggle : undefined}
      className={cn(
        "flex h-8 cursor-default items-stretch rounded-lg text-body select-none",
        selected ? "bg-muted text-foreground" : "hover:bg-muted/50",
        header && "font-medium"
      )}
    >
      <span className={cn("flex min-w-0 flex-1 items-center gap-1.5 pr-3", depth === 0 ? "pl-2" : "pl-9")}>
        {header ? (
          <button
            type="button"
            aria-label={collapsed ? _t("action.expand") : _t("action.collapse")}
            onClick={(event) => {
              event.stopPropagation()
              onToggle()
            }}
            className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:text-foreground"
          >
            <Chevron className="size-3.5" />
          </button>
        ) : null}
        {/* 外层已是 flex-1 min-w-0：名字按内容宽、放不下才截断。别加 contain-inline-size——它把这里的内容宽度当 0，名字整个看不见。 */}
        <span className="min-w-0 truncate text-foreground">{name}</span>
        {header && childCount > 0 ? <span className="shrink-0 text-label text-muted-foreground tabular-nums">({childCount})</span> : null}
        {!header && row.pids.length > 1 ? (
          <span className="shrink-0 text-label text-muted-foreground">{_t("row.processes", { n: row.pids.length })}</span>
        ) : null}
      </span>
      {COLUMN_METRICS.map((m) => (
        <MetricCell key={m} metric={m} reading={row.usage[m]} totalMemory={totalMemory} heat={!header} className="w-24" />
      ))}
    </div>
  )
  if (row.actions.length === 0) return line
  return (
    <ContextMenu onOpenChange={(open) => open && onSelect()}>
      <ContextMenuTrigger asChild>{line}</ContextMenuTrigger>
      <ContextMenuContent menuTarget={{ kind: "task-manager.process", id: row.key, scope: row.pluginId }} className={MENU_CONTENT_CLASS}>
        <RowActionItems kit="context" row={row} name={name} actions={actions} onGc={() => onGc(row.pluginId, name)} />
      </ContextMenuContent>
    </ContextMenu>
  )
}
