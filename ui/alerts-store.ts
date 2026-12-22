// 本机与所有在线远端机器看门狗的告警（内核主题 task-manager.watchdog-alerts，载荷是 WatchdogAlerts 的 protojson）：
// 跨 `"local"` 与所有在线的其他机器订阅主题并合并，也是「…」红点的提醒来源（CONVERSATION_LISTS.sessionMenuBadges）。

import { toast } from "@vantaloom/ui/components/sonner"
import type { Context } from "@vantaloom/workbench-kernel"

import type { SessionMenuBadgeEntry } from "@vantaloom/plugin-sdk/plugins/conversation/extension-points"
import { getLocale, t } from "@vantaloom/plugin-sdk/shared/i18n"

import { NS } from "./i18n"
import { type AlertView, alertLinesByConversation } from "./usage-model"
import { ALERTS_TOPIC, alertsFromTopic } from "./watchdog-client"

const tr = (key: string, params?: Record<string, string | number>) => t(NS, key, params)

export class AlertsStore implements SessionMenuBadgeEntry {
  readonly id = "task-manager"
  readonly order = 10
  private readonly byNode = new Map<string, AlertView[]>()
  private readonly topicUnsubs = new Map<string, () => void>()
  private alerts: AlertView[] = []
  private lines = new Map<string, string[]>()
  private linesLocale = ""
  private readonly listeners = new Set<() => void>()

  constructor(ctx: Context) {
    const syncNodes = () => {
      const desired = new Set(["local", ...ctx.machines.onlineRemoteNodeIds()])
      let removedAny = false
      for (const [nodeId, unsub] of this.topicUnsubs) {
        if (!desired.has(nodeId)) {
          unsub()
          this.topicUnsubs.delete(nodeId)
          if (this.byNode.delete(nodeId)) removedAny = true
        }
      }
      if (removedAny) this.rebuildAlerts()

      for (const nodeId of desired) {
        if (this.topicUnsubs.has(nodeId)) continue
        const scopedBackend = ctx.backend.forNode(nodeId)
        const initial = scopedBackend.getTopic<unknown>(ALERTS_TOPIC, undefined)
        if (initial !== undefined) this.applyNode(nodeId, initial)
        const unsub = scopedBackend.subscribeTopic<unknown>(ALERTS_TOPIC, (ev) => {
          if (ev.kind === "delta") return
          this.applyNode(nodeId, ev.data)
        })
        this.topicUnsubs.set(nodeId, unsub)
      }
    }

    ctx.effect(() => {
      syncNodes()
      const unsubMachines = ctx.machines.subscribe(syncNodes)
      return () => {
        unsubMachines()
        for (const unsub of this.topicUnsubs.values()) unsub()
        this.topicUnsubs.clear()
      }
    }, "task-manager.watchdog-alerts")
  }

  private applyNode(nodeId: string, data: unknown): void {
    try {
      this.byNode.set(nodeId, alertsFromTopic(data))
    } catch (err) {
      toast.error(String(err instanceof Error ? err.message : err))
      return
    }
    this.rebuildAlerts()
  }

  private rebuildAlerts(): void {
    const merged: AlertView[] = []
    for (const list of this.byNode.values()) {
      merged.push(...list)
    }
    this.alerts = merged
    this.linesLocale = ""
    for (const fn of [...this.listeners]) fn()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 这个会话的告警行（谁 · 哪项 多少）；没有告警为 null。语言变了按新语言重拼。 */
  badgeFor = (conversationId: string): readonly string[] | null => {
    const locale = getLocale()
    if (this.linesLocale !== locale) {
      this.lines = alertLinesByConversation(this.alerts, tr)
      this.linesLocale = locale
    }
    return this.lines.get(conversationId) ?? null
  }
}
