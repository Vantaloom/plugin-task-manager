// 看门狗后端（任务管理器 builtin.task-manager 的 ResourceWatchdogService）的读写，以及告警主题载荷的解码：proto → usage-model 的视图。

import { create, fromJson, type JsonValue } from "@bufbuild/protobuf"
import {
  CommandMetaSchema,
  type GetConversationUsageResponse,
  GetConversationUsageRequestSchema,
  GetWatchdogSettingsRequestSchema,
  MemoryThresholdUnit,
  ProcessGroupKind,
  QosTier,
  type Reading,
  ResourceMetric,
  type ResourceUsage,
  ResourceWatchdogService,
  UpdateWatchdogSettingsRequestSchema,
  type WatchdogAlerts,
  WatchdogAlertsSchema,
  type WatchdogSettings,
  WatchdogSettingsSchema,
} from "@vantaloom/contracts"
import type { Context } from "@vantaloom/workbench-kernel"

import { nodeHeaders } from "./node-headers"
import type { AlertView, ConversationUsageView, GroupKindView, MetricKey, ReadingView, SettingsView, UsageView } from "./usage-model"

export const ALERTS_TOPIC = "task-manager.watchdog-alerts"

function reading(r: Reading | undefined): ReadingView {
  if (!r) return { ok: false, value: 0, reason: "read-failed" }
  return r.available ? { ok: true, value: r.value, reason: "" } : { ok: false, value: 0, reason: r.reason }
}

function usage(u: ResourceUsage | undefined): UsageView | undefined {
  if (!u) return undefined
  return { cpu: reading(u.cpuPercent), memory: reading(u.memoryBytes), gpu: reading(u.gpuPercent), processes: u.processCount }
}

function kindOf(k: ProcessGroupKind): GroupKindView {
  switch (k) {
    case ProcessGroupKind.AGENT:
      return "agent"
    case ProcessGroupKind.COMMAND:
      return "command"
    case ProcessGroupKind.TERMINAL:
      return "terminal"
    case ProcessGroupKind.SERVICE:
      return "service"
    default:
      return "unknown"
  }
}

function metricOf(m: ResourceMetric): MetricKey {
  return m === ResourceMetric.MEMORY ? "memory" : m === ResourceMetric.GPU ? "gpu" : "cpu"
}

const EMPTY: UsageView = {
  cpu: { ok: false, value: 0, reason: "read-failed" },
  memory: { ok: false, value: 0, reason: "read-failed" },
  gpu: { ok: false, value: 0, reason: "read-failed" },
  processes: 0,
}

export function usageView(res: GetConversationUsageResponse): ConversationUsageView {
  return {
    running: res.running,
    total: usage(res.total),
    peak: usage(res.peak),
    groups: res.groups.map((g) => ({
      id: g.group?.id ?? "",
      kind: kindOf(g.group?.kind ?? ProcessGroupKind.UNSPECIFIED),
      label: g.group?.label ?? "",
      background: g.group?.background ?? false,
      usage: usage(g.usage) ?? EMPTY,
      peak: usage(g.peak) ?? EMPTY,
    })),
    vantaloom: usage(res.vantaloom),
    sampledAt: Number(res.sampledAtUnixMs),
    problems: res.problems,
  }
}

/** 主题载荷（WatchdogAlerts 的 protojson）→ 告警；主题被撤（插件停了）= 没有告警。 */
export function alertsFromTopic(data: unknown): AlertView[] {
  if (data === null || data === undefined) return []
  return alertsFromMessage(fromJson(WatchdogAlertsSchema, data as JsonValue))
}

/** WatchdogAlerts（GetWatchdogAlerts 的结果或解好的主题）→ 告警。 */
export function alertsFromMessage(msg: WatchdogAlerts): AlertView[] {
  return msg.alerts.map((a) => ({
    conversationId: a.conversationId,
    groupId: a.groupId,
    kind: kindOf(a.kind),
    label: a.label,
    background: a.background,
    metric: metricOf(a.metric),
    value: a.value,
    threshold: a.threshold,
    since: Number(a.sinceUnixMs),
  }))
}

function settingsView(s: WatchdogSettings | undefined): SettingsView {
  const v = s ?? create(WatchdogSettingsSchema, {})
  return {
    cpuPercent: v.cpuPercent,
    memoryValue: v.memoryValue,
    memoryUnit: v.memoryUnit === MemoryThresholdUnit.MEGABYTES ? "mb" : "percent",
    gpuPercent: v.gpuPercent,
    sustainSeconds: v.sustainSeconds,
    clearRatioPercent: v.clearRatioPercent,
    clearSeconds: v.clearSeconds,
    sampleIntervalSeconds: v.sampleIntervalSeconds,
  }
}

export interface WatchdogSettingsState {
  settings: SettingsView
  defaults: SettingsView
  totalMemory: number
  schedulingPriority: string
  schedulingPriorityNote: string
}

export class WatchdogClient {
  private readonly ctx: Context

  constructor(ctx: Context) {
    this.ctx = ctx
  }

  private rpc() {
    return this.ctx.backend.transport.client(ResourceWatchdogService)
  }

  /** machine：会话在哪台机器（本机不给）；问那台机器的看门狗。 */
  async conversationUsage(conversationId: string, machine?: string): Promise<ConversationUsageView> {
    const res = await this.rpc().getConversationUsage(create(GetConversationUsageRequestSchema, { conversationId }), {
      headers: nodeHeaders(machine ?? "local"),
    })
    return usageView(res)
  }

  /** machine：哪台机器的看门狗（本机 "local"）。 */
  async settings(machine = "local"): Promise<WatchdogSettingsState> {
    const res = await this.rpc().getWatchdogSettings(create(GetWatchdogSettingsRequestSchema, {}), { headers: nodeHeaders(machine) })
    return {
      settings: settingsView(res.settings),
      defaults: settingsView(res.defaults),
      totalMemory: Number(res.totalMemoryBytes),
      schedulingPriority: res.schedulingPriority,
      schedulingPriorityNote: res.schedulingPriorityNote,
    }
  }

  async saveSettings(s: SettingsView, machine = "local"): Promise<SettingsView> {
    const res = await this.rpc().updateWatchdogSettings(
      create(UpdateWatchdogSettingsRequestSchema, {
        meta: create(CommandMetaSchema, {
          commandId: crypto.randomUUID(),
          qos: QosTier.P1_CONTROL,
          clientSentAtUnixMs: BigInt(Date.now()),
        }),
        settings: create(WatchdogSettingsSchema, {
          cpuPercent: s.cpuPercent,
          memoryValue: s.memoryValue,
          memoryUnit: s.memoryUnit === "mb" ? MemoryThresholdUnit.MEGABYTES : MemoryThresholdUnit.PERCENT_OF_TOTAL,
          gpuPercent: s.gpuPercent,
          sustainSeconds: s.sustainSeconds,
          clearRatioPercent: s.clearRatioPercent,
          clearSeconds: s.clearSeconds,
          sampleIntervalSeconds: s.sampleIntervalSeconds,
        }),
      }),
      { headers: nodeHeaders(machine) }
    )
    return settingsView(res.settings)
  }
}
