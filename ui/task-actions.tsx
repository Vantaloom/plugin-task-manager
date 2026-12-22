// 任务管理器的动作（L72）与它们的菜单：结束任务、停止会话、释放内存、优先级、插件休眠 / 重启、GC。每个动作都在菜单里按住确认
// （HoldConfirmItem，仓库里改不回来的动作统一这样确认）；做完弹结果（成功写数字，失败写原因）。行的右键菜单与命令条的下拉菜单
// 是同一份条目。

import * as React from "react"
import { CircleXIcon, GaugeIcon, MemoryStickIcon, MoonIcon, RotateCwIcon, SignalLowIcon, XCircleIcon } from "lucide-react"

import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
} from "@vantaloom/ui/components/context-menu"
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
} from "@vantaloom/ui/components/dropdown-menu"
import { toast } from "@vantaloom/ui/components/sonner"
import { useConversations } from "@vantaloom/plugin-sdk/plugins/conversation-data/api"
import { HoldConfirmItem } from "@vantaloom/plugin-sdk/shared/hold-confirm-item"
import { useT } from "@vantaloom/plugin-sdk/shared/i18n"
import { ContextMenuKit, Menu, MENU_CONTENT_CLASS } from "@vantaloom/plugin-sdk/shared/menu"

import { NS } from "./i18n"
import { PRIORITY_CHOICES, type PriorityChoice, type ReleaseResultView, type TaskManagerClient } from "./task-manager-client"
import type { TaskRowView } from "./task-model"
import { formatBytes, type ReadingView, type Translate } from "./usage-model"
import { errorText } from "./table-parts"

function bytes(r: ReadingView): string {
  return r.ok ? formatBytes(r.value) : "—"
}

/** 一次释放的结果一行：释放了多少（前 → 后），没释放到的几项单独说。 */
export function releaseMessage(res: ReleaseResultView, tr: Translate): { text: string; errors: string } {
  const { totalBefore: b, totalAfter: a } = res
  const text =
    b.ok && a.ok && a.value < b.value
      ? tr("toast.released", { freed: formatBytes(b.value - a.value), before: formatBytes(b.value), after: formatBytes(a.value) })
      : tr("toast.releasedNone", { before: bytes(b), after: bytes(a) })
  const failed = res.results.filter((r) => r.error)
  const errors = failed.length ? tr("toast.releaseErrors", { n: failed.length, message: failed.map((r) => `${r.label || r.rowKey}: ${r.error}`).join("; ") }) : ""
  return { text, errors }
}

export interface TaskActions {
  endTask(row: TaskRowView, name: string): void
  stopSession(row: TaskRowView, name: string): void
  release(rowKeys: string[]): void
  setPriority(row: TaskRowView, name: string, priority: PriorityChoice): void
  sleepPlugin(pluginId: string, name: string): void
  restartPlugin(pluginId: string, name: string): void
  sleepIdle(): void
}

/** 动作（machine 那台机器上做）；做完 onDone（让页面马上再拉一次）。 */
export function useTaskActions(client: TaskManagerClient, machine: string, onDone: () => void): TaskActions {
  const _t = useT(NS)
  const conversations = useConversations()
  return React.useMemo<TaskActions>(() => {
    const run = (p: Promise<void>, failKey: string) =>
      void p.catch((err: unknown) => toast.error(_t(failKey, { message: errorText(err) }))).finally(onDone)
    return {
      endTask: (row, name) =>
        run(
          client.endTask(machine, row.key).then(({ memoryBefore }) => {
            toast(memoryBefore.ok ? _t("toast.endedFreed", { name, memory: formatBytes(memoryBefore.value) }) : _t("toast.ended", { name }))
          }),
          "toast.endFailed"
        ),
      stopSession: (row, name) => {
        try {
          conversations.stop(row.conversationId)
          toast(_t("toast.stopped", { name }))
        } catch (err) {
          toast.error(_t("toast.stopFailed", { message: errorText(err) }))
        }
        onDone()
      },
      release: (rowKeys) =>
        run(
          client.releaseMemory(machine, rowKeys).then((res) => {
            const { text, errors } = releaseMessage(res, _t)
            if (errors) toast.warning(text, { description: errors })
            else toast(text)
          }),
          "toast.releaseFailed"
        ),
      setPriority: (row, name, priority) =>
        run(
          client.setPriority(machine, row.key, priority).then((res) => {
            const text = _t("toast.priority", { name, priority: _t(`priority.${res.actual}`), n: res.changed })
            if (res.problems.length) toast.warning(text, { description: _t("toast.priorityPartial", { n: res.problems.length, message: res.problems.join("; ") }) })
            else toast(text)
          }),
          "toast.priorityFailed"
        ),
      sleepPlugin: (pluginId, name) =>
        run(
          client.sleepPlugin(machine, pluginId).then(({ memoryBefore }) => {
            toast(_t("toast.slept", { name, memory: bytes(memoryBefore) }))
          }),
          "toast.sleepFailed"
        ),
      restartPlugin: (pluginId, name) =>
        run(
          client.restartPlugin(machine, pluginId).then(() => {
            toast(_t("toast.restarted", { name }))
          }),
          "toast.restartFailed"
        ),
      sleepIdle: () =>
        run(
          client.sleepIdlePlugins(machine).then(({ pluginIds, memoryBefore }) => {
            if (pluginIds.length === 0) toast(_t("toast.sleptIdleNone"))
            else toast(_t("toast.sleptIdle", { n: pluginIds.length, memory: bytes(memoryBefore) }))
          }),
          "toast.sleepIdleFailed"
        ),
    }
  }, [client, machine, onDone, _t, conversations])
}

type Kit = "dropdown" | "context"

const PRIMS = {
  dropdown: { Item: DropdownMenuItem, Separator: DropdownMenuSeparator, Sub: DropdownMenuSub, SubContent: DropdownMenuSubContent, kit: Menu },
  context: {
    Item: ContextMenuItem as unknown as typeof DropdownMenuItem,
    Separator: ContextMenuSeparator as unknown as typeof DropdownMenuSeparator,
    Sub: ContextMenuSub as unknown as typeof DropdownMenuSub,
    SubContent: ContextMenuSubContent as unknown as typeof DropdownMenuSubContent,
    kit: ContextMenuKit,
  },
} as const

/** 一行能做的动作，按住确认。onGc：插件行打开 GC 弹窗。 */
export function RowActionItems({
  kit,
  row,
  name,
  actions,
  onGc,
}: {
  kit: Kit
  row: TaskRowView
  name: string
  actions: TaskActions
  onGc?: () => void
}) {
  const _t = useT(NS)
  const P = PRIMS[kit]
  const has = (a: TaskRowView["actions"][number]) => row.actions.includes(a)
  const hold = _t("action.hold")
  const items: React.ReactNode[] = []
  if (has("releaseMemory")) {
    items.push(
      <HoldConfirmItem
        key="release"
        item={P.Item}
        icon={MemoryStickIcon}
        label={_t("action.releaseMemory")}
        status={hold}
        onConfirm={() => actions.release(row.kind === "vantaloom" ? [] : [row.key])}
      />
    )
  }
  if (has("setPriority")) {
    items.push(
      <P.Sub key="priority">
        <P.kit.SubTrigger icon={SignalLowIcon} label={_t("action.priority")} />
        <P.SubContent className={MENU_CONTENT_CLASS}>
          {PRIORITY_CHOICES.map((p) => (
            <HoldConfirmItem
              key={p}
              item={P.Item}
              icon={SignalLowIcon}
              label={_t(`priority.${p}`)}
              status={hold}
              onConfirm={() => actions.setPriority(row, name, p)}
            />
          ))}
        </P.SubContent>
      </P.Sub>
    )
  }
  if (has("tuneGc") && onGc) {
    items.push(
      <P.Item key="gc" onSelect={onGc}>
        <GaugeIcon />
        {_t("action.gc")}
      </P.Item>
    )
  }
  if (has("sleepPlugin") && row.pluginId) {
    items.push(
      <HoldConfirmItem key="sleep" item={P.Item} icon={MoonIcon} label={_t("action.sleep")} status={hold} onConfirm={() => actions.sleepPlugin(row.pluginId, name)} />
    )
  }
  if (has("restartPlugin") && row.pluginId) {
    items.push(
      <HoldConfirmItem
        key="restart"
        item={P.Item}
        icon={RotateCwIcon}
        label={_t("action.restart")}
        status={hold}
        onConfirm={() => actions.restartPlugin(row.pluginId, name)}
      />
    )
  }
  const danger: React.ReactNode[] = []
  if (has("stopSession") && row.conversationId) {
    danger.push(
      <HoldConfirmItem key="stop" item={P.Item} icon={CircleXIcon} label={_t("action.stopSession")} status={hold} onConfirm={() => actions.stopSession(row, name)} />
    )
  }
  if (has("endTask")) {
    danger.push(
      <HoldConfirmItem key="end" item={P.Item} icon={XCircleIcon} label={_t("action.endTask")} status={hold} onConfirm={() => actions.endTask(row, name)} />
    )
  }
  if (items.length && danger.length) items.push(<P.Separator key="sep" />)
  return <>{[...items, ...danger]}</>
}

export function hasMenu(row: TaskRowView): boolean {
  return row.actions.length > 0
}
