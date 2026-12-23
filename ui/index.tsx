// 任务管理器（builtin.task-manager，与同名后端插件一对；L72 由资源看门狗升级而来，看门狗是它的子功能）：
//   · 「设置 → 任务管理器」（资源看门狗原来那一格）：占满内容区的整页——进程、性能、插件、详细信息，最下面是看门狗；
//     多机：顶上切机器，采集与动作在那台机器上做；
//   · 会话详情（「…」菜单底部统计）：这个会话实际跑着的进程——智能体、它的命令、它的终端——的 CPU / 内存 / GPU（当前 · 峰值）；
//     Vantaloom 自身不在这里（在任务管理器里）；菜单开着才拉，关了就停（usage-store.ts）；
//   · 占用很高：「…」右上角红点（CONVERSATION_LISTS.sessionMenuBadges）、会话名后面与字同高的图标（顶栏插槽 headerBadges、
//     侧栏插槽 conversationTitleAfter），悬停写谁 · 哪项 · 多少，点了打开任务管理器、选中这个会话；状态来自后端推的主题。

import { GaugeIcon } from "lucide-react"
import type { Context } from "@vantaloom/workbench-kernel"

import {
  CONVERSATION_LISTS,
  CONVERSATION_SLOTS,
  type ConversationHeaderContext,
  type SessionMenuBadgeEntry,
  type SessionStatEntry,
} from "@vantaloom/plugin-sdk/plugins/conversation/extension-points"
import {
  SETTINGS_DIALOG_IDS,
  SETTINGS_EVENTS,
  SETTINGS_PAGE_GROUPS,
  settingsPagesList,
  type SettingsPageEntry,
} from "@vantaloom/plugin-sdk/plugins/settings/extension-points"
import {
  CONVERSATION_LIST_SLOTS,
  type ConversationTitleAfterContext,
} from "@vantaloom/plugin-sdk/plugins/conversation-list/extension-points"
import { registerMessages, t } from "@vantaloom/plugin-sdk/shared/i18n"

import { AlertsStore } from "./alerts-store"
import { requestFocus } from "./focus"
import { MESSAGES, NS } from "./i18n"
import { UsageAlertIcon, UsageMetricValue } from "./resource-views"
import { TaskManagerClient } from "./task-manager-client"
import { TaskManagerPage } from "./task-manager-page"
import type { MetricKey } from "./usage-model"
import { UsageStore } from "./usage-store"
import { WatchdogClient } from "./watchdog-client"

const PLUGIN_ID = "builtin.task-manager"
export const TASK_MANAGER_PAGE = "task-manager"

export const inject = ["ui", "backend", "conversations", "machines"]

export function apply(ctx: Context): void {
  ctx.effect(() => registerMessages(NS, MESSAGES, PLUGIN_ID))
  const watchdog = new WatchdogClient(ctx)
  const client = new TaskManagerClient((service) => ctx.backend.transport.client(service))
  const usage = new UsageStore(watchdog)
  const alerts = new AlertsStore(ctx)

  /** 打开任务管理器，选中这个会话那一组（会话在哪台机器就看哪台）。 */
  const openFor = (conversationId: string, machine?: string) => {
    const targetNode = machine || "local"
    requestFocus({ machine: targetNode, page: "processes", rowKey: `conversation:${conversationId}` })
    ctx.emit(SETTINGS_EVENTS.open, SETTINGS_DIALOG_IDS.settings, TASK_MANAGER_PAGE, targetNode)
  }

  const stats: Array<{ id: string; order: number; label: string; metric: MetricKey }> = [
    { id: "resource-cpu", order: 20, label: MESSAGES.zh["stat.cpu"], metric: "cpu" },
    { id: "resource-memory", order: 21, label: MESSAGES.zh["stat.memory"], metric: "memory" },
    { id: "resource-gpu", order: 22, label: MESSAGES.zh["stat.gpu"], metric: "gpu" },
  ]
  for (const stat of stats) {
    ctx.ui.contribute<SessionStatEntry>(CONVERSATION_LISTS.sessionStats, {
      id: stat.id,
      order: stat.order,
      label: stat.label,
      value: (snapshot) => (
        <UsageMetricValue store={usage} conversationId={snapshot.record.id} machine={snapshot.record.machine} metric={stat.metric} />
      ),
    })
  }

  ctx.ui.contribute<SessionMenuBadgeEntry>(CONVERSATION_LISTS.sessionMenuBadges, alerts)
  ctx.ui.contributeSlot<ConversationHeaderContext>(CONVERSATION_SLOTS.headerBadges, {
    id: "resource-alert",
    order: 5,
    render: ({ snapshot }) => (
      <UsageAlertIcon
        alerts={alerts}
        conversationId={snapshot.record.id}
        onOpen={() => openFor(snapshot.record.id, snapshot.record.machine)}
        className="text-reading"
      />
    ),
  })
  ctx.ui.contributeSlot<ConversationTitleAfterContext>(CONVERSATION_LIST_SLOTS.conversationTitleAfter, {
    id: "resource-alert",
    order: 10,
    render: ({ conversation }) => (
      <UsageAlertIcon alerts={alerts} conversationId={conversation.id} onOpen={() => openFor(conversation.id, conversation.machine)} />
    ),
  })

  ctx.ui.contribute<SettingsPageEntry>(settingsPagesList(SETTINGS_DIALOG_IDS.settings), {
    id: TASK_MANAGER_PAGE,
    group: SETTINGS_PAGE_GROUPS.resources,
    order: 85,
    label: () => t(NS, "page.title"),
    icon: GaugeIcon,
    description: () => t(NS, "page.description"),
    mode: "fill",
    hidePageHeader: true,
    render: () => <TaskManagerPage client={client} watchdog={watchdog} />,
  })
}
