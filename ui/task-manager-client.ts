// 任务管理器后端（builtin.task-manager 的 TaskManagerService 与 ResourceWatchdogService）的读写：proto → task-model 的视图。
// 多机：machine 不是本机（"local"）时带 X-Vantaloom-Node-Id，内核把请求转给那台机器上的任务管理器（采集与动作都在那台做）。

import { create } from "@bufbuild/protobuf"
import {
  CommandMetaSchema,
  EndTaskRequestSchema,
  type GcSettings,
  GcSettingsSchema,
  type GcTuning,
  GcTuningSchema,
  GetInsightRequestSchema,
  GetSystemPerformanceRequestSchema,
  GetTaskSnapshotRequestSchema,
  GetWatchdogAlertsRequestSchema,
  type GoRuntimeStats,
  ListTaskPluginsRequestSchema,
  PluginRuntimeState,
  ProcessPriority,
  QosTier,
  type Reading,
  ReleaseMemoryRequestSchema,
  ResourceMetric,
  ResourceWatchdogService,
  RestartPluginRequestSchema,
  SetTaskPriorityRequestSchema,
  SleepIdlePluginsRequestSchema,
  SleepPluginRequestSchema,
  TaskAction,
  TaskManagerService,
  type TaskRow,
  TaskRowKind,
  type ResourceUsage,
  UpdateGcSettingsRequestSchema,
  type GcView,
} from "@vantaloom/contracts"

import type { Context } from "@vantaloom/workbench-kernel"

import type {
  ActionKey,
  PluginStateView,
  PriorityView,
  ProcessView,
  RowKind,
  TaskRowView,
  TaskUsageView,
} from "./task-model"
import type { AlertView, MetricKey, ReadingView } from "./usage-model"
import { alertsFromMessage } from "./watchdog-client"

import type { GcTuningView } from "./gc-model"
import { nodeHeaders } from "./node-headers"

function reading(r: Reading | undefined): ReadingView {
  if (!r) return { ok: false, value: 0, reason: "read-failed" }
  return r.available ? { ok: true, value: r.value, reason: "" } : { ok: false, value: 0, reason: r.reason }
}

function usageView(u: ResourceUsage | undefined): TaskUsageView {
  return {
    cpu: reading(u?.cpuPercent),
    memory: reading(u?.memoryBytes),
    gpu: reading(u?.gpuPercent),
    disk: reading(u?.diskBytesPerSecond),
    network: reading(u?.networkBytesPerSecond),
    processes: u?.processCount ?? 0,
  }
}

const KIND: Record<number, RowKind> = {
  [TaskRowKind.CONVERSATION]: "conversation",
  [TaskRowKind.AGENT]: "agent",
  [TaskRowKind.COMMAND]: "command",
  [TaskRowKind.TERMINAL]: "terminal",
  [TaskRowKind.USER_TERMINALS]: "userTerminals",
  [TaskRowKind.VANTALOOM]: "vantaloom",
  [TaskRowKind.KERNEL]: "kernel",
  [TaskRowKind.PLUGIN]: "plugin",
  [TaskRowKind.SERVICE]: "service",
  [TaskRowKind.BROWSER]: "browser",
  [TaskRowKind.MCP_SERVER]: "mcp",
}

const ACTION: Record<number, ActionKey> = {
  [TaskAction.END_TASK]: "endTask",
  [TaskAction.STOP_SESSION]: "stopSession",
  [TaskAction.RELEASE_MEMORY]: "releaseMemory",
  [TaskAction.SET_PRIORITY]: "setPriority",
  [TaskAction.SLEEP_PLUGIN]: "sleepPlugin",
  [TaskAction.RESTART_PLUGIN]: "restartPlugin",
  [TaskAction.TUNE_GC]: "tuneGc",
}

const PLUGIN_STATE: Record<number, PluginStateView> = {
  [PluginRuntimeState.DISABLED]: "disabled",
  [PluginRuntimeState.SLEEPING]: "sleeping",
  [PluginRuntimeState.STARTING]: "starting",
  [PluginRuntimeState.ACTIVE]: "active",
  [PluginRuntimeState.SUPERSEDED]: "superseded",
  [PluginRuntimeState.CIRCUIT_OPEN]: "circuitOpen",
}

const PRIORITY: Record<number, PriorityView> = {
  [ProcessPriority.NORMAL]: "normal",
  [ProcessPriority.BELOW_NORMAL]: "belowNormal",
  [ProcessPriority.IDLE]: "idle",
  [ProcessPriority.ABOVE_NORMAL]: "aboveNormal",
  [ProcessPriority.HIGH]: "high",
  [ProcessPriority.REALTIME]: "realtime",
}

export const PRIORITY_CHOICES = ["normal", "belowNormal", "idle"] as const
export type PriorityChoice = (typeof PRIORITY_CHOICES)[number]
const PRIORITY_PROTO: Record<PriorityChoice, ProcessPriority> = {
  normal: ProcessPriority.NORMAL,
  belowNormal: ProcessPriority.BELOW_NORMAL,
  idle: ProcessPriority.IDLE,
}

export function rowView(r: TaskRow): TaskRowView {
  return {
    key: r.key,
    kind: KIND[r.kind] ?? "unknown",
    label: r.label,
    groupKey: r.groupKey,
    conversationId: r.conversationId,
    pluginId: r.pluginId,
    background: r.background,
    rootPid: r.rootPid,
    pids: [...r.pids],
    usage: usageView(r.usage),
    actions: r.actions.map((a) => ACTION[a]).filter((a): a is ActionKey => Boolean(a)),
    pluginState: PLUGIN_STATE[r.pluginState] ?? "unknown",
  }
}

export interface TaskSnapshotView {
  sampledAt: number
  rows: TaskRowView[]
  processes: ProcessView[]
  problems: string[]
  totalMemory: number
}

export interface SystemSampleView {
  at: number
  cpu: ReadingView
  memoryUsed: ReadingView
  gpu: ReadingView
  diskRead: ReadingView
  diskWrite: ReadingView
  netReceive: ReadingView
  netSend: ReadingView
}

export interface PerformanceView {
  samples: SystemSampleView[]
  totalMemory: number
}

export interface GoRuntimeView {
  heapAlloc: number
  heapHeld: number
  sys: number
  numGc: number
  gcPercent: number
  memoryLimit: number
  goroutines: number
}

export interface GcViewModel {
  gcPercent: number
  memoryLimit: number
  gcPercentOverridden: boolean
  memoryLimitOverridden: boolean
}

export interface TaskPluginView {
  id: string
  name: string
  state: PluginStateView
  pid: number
  wokeAt: number
  lastUsedAt: number
  inFlight: number
  leaseReasons: string[]
  recentCrashes: number
  usage?: TaskUsageView
  runtime?: GoRuntimeView
  runtimeError: string
  gc: GcViewModel
  rowKey: string
}

export type { GcTuningView }

export interface GcSettingsView {
  global: GcTuningView
  overrides: Record<string, GcTuningView>
}

export interface TaskPluginsView {
  plugins: TaskPluginView[]
  kernelGc: GcViewModel
  kernelRuntime?: GoRuntimeView
  settings: GcSettingsView
  defaults: { gcPercent: number; memoryLimit: number }
}

function goRuntime(s: GoRuntimeStats | undefined): GoRuntimeView | undefined {
  if (!s) return undefined
  return {
    heapAlloc: Number(s.heapAllocBytes),
    heapHeld: Number(s.heapInuseBytes + s.heapIdleBytes - s.heapReleasedBytes),
    sys: Number(s.sysBytes),
    numGc: s.numGc,
    gcPercent: s.gcPercent,
    memoryLimit: Number(s.memoryLimitBytes),
    goroutines: s.goroutines,
  }
}

function gcModel(v: GcView | undefined): GcViewModel {
  return {
    gcPercent: v?.gcPercent ?? 100,
    memoryLimit: Number(v?.memoryLimitBytes ?? 0n),
    gcPercentOverridden: v?.gcPercentOverridden ?? false,
    memoryLimitOverridden: v?.memoryLimitOverridden ?? false,
  }
}

function tuningView(t: GcTuning | undefined): GcTuningView {
  const out: GcTuningView = {}
  if (t?.gcPercent !== undefined) out.gcPercent = t.gcPercent
  if (t?.memoryLimitBytes !== undefined) out.memoryLimit = Number(t.memoryLimitBytes)
  return out
}

function tuningProto(t: GcTuningView | undefined): GcTuning {
  return create(GcTuningSchema, {
    gcPercent: t?.gcPercent,
    memoryLimitBytes: t?.memoryLimit === undefined ? undefined : BigInt(Math.round(t.memoryLimit)),
  })
}

export function gcSettingsProto(s: GcSettingsView): GcSettings {
  const overrides: Record<string, GcTuning> = {}
  for (const [id, t] of Object.entries(s.overrides)) {
    if (t.gcPercent !== undefined || t.memoryLimit !== undefined) overrides[id] = tuningProto(t)
  }
  return create(GcSettingsSchema, { global: tuningProto(s.global), overrides })
}

export interface MemoryReleaseView {
  rowKey: string
  label: string
  kind: RowKind
  before: ReadingView
  after: ReadingView
  error: string
}

export interface ReleaseResultView {
  results: MemoryReleaseView[]
  totalBefore: ReadingView
  totalAfter: ReadingView
}

export interface InsightEntryView {
  rowKey: string
  kind: RowKind
  label: string
  conversationId: string
  pluginId: string
  background: boolean
  average: number
  peak: number
  highSeconds: number
  observedSeconds: number
}

export interface InsightView {
  entries: InsightEntryView[]
  threshold: number
}

const METRIC_PROTO: Record<MetricKey, ResourceMetric> = {
  cpu: ResourceMetric.CPU,
  memory: ResourceMetric.MEMORY,
  gpu: ResourceMetric.GPU,
}

/** 拿一个服务的客户端（index 传 ctx.backend.transport.client；单测传假的）。 */
export type ClientOf = Context["backend"]["transport"]["client"]

function meta() {
  return create(CommandMetaSchema, {
    commandId: crypto.randomUUID(),
    qos: QosTier.P1_CONTROL,
    clientSentAtUnixMs: BigInt(Date.now()),
  })
}

export class TaskManagerClient {
  private readonly clientOf: ClientOf

  constructor(clientOf: ClientOf) {
    this.clientOf = clientOf
  }

  private tm() {
    return this.clientOf(TaskManagerService)
  }

  async snapshot(machine: string, opts: { withProcesses?: boolean; withCommandLines?: boolean } = {}): Promise<TaskSnapshotView> {
    const res = await this.tm().getTaskSnapshot(
      create(GetTaskSnapshotRequestSchema, { withProcesses: opts.withProcesses, withCommandLines: opts.withCommandLines }),
      { headers: nodeHeaders(machine) }
    )
    return {
      sampledAt: Number(res.sampledAtUnixMs),
      rows: res.rows.map(rowView),
      problems: [...res.problems],
      totalMemory: Number(res.totalMemoryBytes),
      processes: res.processes.map(
        (p): ProcessView => ({
          pid: p.pid,
          parentPid: p.parentPid,
          name: p.name,
          commandLine: p.commandLine,
          commandLineProblem: p.commandLineProblem,
          startedAt: Number(p.startedAtUnixMs),
          rowKey: p.rowKey,
          usage: usageView(p.usage),
          priority: PRIORITY[p.priority] ?? "unknown",
        })
      ),
    }
  }

  async performance(machine: string): Promise<PerformanceView> {
    const res = await this.tm().getSystemPerformance(create(GetSystemPerformanceRequestSchema, {}), { headers: nodeHeaders(machine) })
    return {
      totalMemory: Number(res.totalMemoryBytes),
      samples: res.samples.map(
        (s): SystemSampleView => ({
          at: Number(s.atUnixMs),
          cpu: reading(s.cpuPercent),
          memoryUsed: reading(s.memoryUsedBytes),
          gpu: reading(s.gpuPercent),
          diskRead: reading(s.diskReadBytesPerSecond),
          diskWrite: reading(s.diskWriteBytesPerSecond),
          netReceive: reading(s.networkReceiveBytesPerSecond),
          netSend: reading(s.networkSendBytesPerSecond),
        })
      ),
    }
  }

  async plugins(machine: string): Promise<TaskPluginsView> {
    const res = await this.tm().listTaskPlugins(create(ListTaskPluginsRequestSchema, {}), { headers: nodeHeaders(machine) })
    const overrides: Record<string, GcTuningView> = {}
    for (const [id, t] of Object.entries(res.gcSettings?.overrides ?? {})) overrides[id] = tuningView(t)
    return {
      kernelGc: gcModel(res.kernelGc),
      kernelRuntime: goRuntime(res.kernelRuntime),
      settings: { global: tuningView(res.gcSettings?.global), overrides },
      defaults: { gcPercent: res.gcDefaults?.gcPercent ?? 100, memoryLimit: Number(res.gcDefaults?.memoryLimitBytes ?? 0n) },
      plugins: res.plugins.map(
        (p): TaskPluginView => ({
          id: p.process?.pluginId ?? "",
          name: p.process?.name ?? "",
          state: PLUGIN_STATE[p.process?.runtimeState ?? 0] ?? "unknown",
          pid: p.process?.pid ?? 0,
          wokeAt: Number(p.process?.wokeAtUnixMs ?? 0n),
          lastUsedAt: Number(p.process?.lastUsedAtUnixMs ?? 0n),
          inFlight: Number(p.process?.inFlight ?? 0n),
          leaseReasons: [...(p.process?.leaseReasons ?? [])],
          recentCrashes: p.process?.recentCrashes ?? 0,
          usage: p.usage ? usageView(p.usage) : undefined,
          runtime: goRuntime(p.runtime),
          runtimeError: p.runtimeError,
          gc: gcModel(p.gc),
          rowKey: p.rowKey,
        })
      ),
    }
  }

  async endTask(machine: string, rowKey: string): Promise<{ memoryBefore: ReadingView }> {
    const res = await this.tm().endTask(create(EndTaskRequestSchema, { meta: meta(), rowKey }), { headers: nodeHeaders(machine) })
    return { memoryBefore: reading(res.memoryBefore) }
  }

  async releaseMemory(machine: string, rowKeys: string[]): Promise<ReleaseResultView> {
    const res = await this.tm().releaseMemory(create(ReleaseMemoryRequestSchema, { meta: meta(), rowKeys }), {
      headers: nodeHeaders(machine),
    })
    return {
      totalBefore: reading(res.totalBefore),
      totalAfter: reading(res.totalAfter),
      results: res.results.map(
        (r): MemoryReleaseView => ({
          rowKey: r.rowKey,
          label: r.label,
          kind: KIND[r.kind] ?? "unknown",
          before: reading(r.before),
          after: reading(r.after),
          error: r.error,
        })
      ),
    }
  }

  async setPriority(machine: string, rowKey: string, priority: PriorityChoice): Promise<{ changed: number; problems: string[]; actual: PriorityView }> {
    const res = await this.tm().setTaskPriority(
      create(SetTaskPriorityRequestSchema, { meta: meta(), rowKey, priority: PRIORITY_PROTO[priority] }),
      { headers: nodeHeaders(machine) }
    )
    return { changed: res.changed, problems: [...res.problems], actual: PRIORITY[res.actual] ?? "unknown" }
  }

  async sleepPlugin(machine: string, pluginId: string): Promise<{ memoryBefore: ReadingView }> {
    const res = await this.tm().sleepPlugin(create(SleepPluginRequestSchema, { meta: meta(), pluginId }), { headers: nodeHeaders(machine) })
    return { memoryBefore: reading(res.memoryBefore) }
  }

  async restartPlugin(machine: string, pluginId: string): Promise<void> {
    await this.tm().restartPlugin(create(RestartPluginRequestSchema, { meta: meta(), pluginId }), { headers: nodeHeaders(machine) })
  }

  async sleepIdlePlugins(machine: string): Promise<{ pluginIds: string[]; memoryBefore: ReadingView }> {
    const res = await this.tm().sleepIdlePlugins(create(SleepIdlePluginsRequestSchema, { meta: meta() }), { headers: nodeHeaders(machine) })
    return { pluginIds: [...res.pluginIds], memoryBefore: reading(res.memoryBefore) }
  }

  async updateGc(machine: string, settings: GcSettingsView): Promise<{ failed: Array<{ id: string; error: string }> }> {
    const res = await this.tm().updateGcSettings(
      create(UpdateGcSettingsRequestSchema, { meta: meta(), settings: gcSettingsProto(settings) }),
      { headers: nodeHeaders(machine) }
    )
    return {
      failed: res.applied
        .filter((a) => a.error)
        .map((a) => ({ id: a.pluginId, error: a.error })),
    }
  }

  async insight(machine: string, windowMinutes: number, metric: MetricKey): Promise<InsightView> {
    const res = await this.tm().getInsight(
      create(GetInsightRequestSchema, { windowMinutes, metric: METRIC_PROTO[metric], limit: 30 }),
      { headers: nodeHeaders(machine) }
    )
    return {
      threshold: res.threshold,
      entries: res.entries.map(
        (e): InsightEntryView => ({
          rowKey: e.rowKey,
          kind: KIND[e.kind] ?? "unknown",
          label: e.label,
          conversationId: e.conversationId,
          pluginId: e.pluginId,
          background: e.background,
          average: e.average,
          peak: e.peak,
          highSeconds: e.highSeconds,
          observedSeconds: e.observedSeconds,
        })
      ),
    }
  }

  async alerts(machine: string): Promise<AlertView[]> {
    const res = await this.clientOf(ResourceWatchdogService).getWatchdogAlerts(create(GetWatchdogAlertsRequestSchema, {}), {
      headers: nodeHeaders(machine),
    })
    return res.alerts ? alertsFromMessage(res.alerts) : []
  }
}
