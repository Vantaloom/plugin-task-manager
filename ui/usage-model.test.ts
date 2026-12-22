import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  alertLine,
  alertLinesByConversation,
  type AlertView,
  type ConversationUsageView,
  formatBytes,
  formatPercent,
  metricLine,
  parseField,
  peakReadingOf,
  reasonText,
  type UsageView,
} from "./usage-model.ts"

// 词典替身：键 + 参数原样拼出来，断言看得出用了哪条文案、填了什么。
const tr = (key: string, params?: Record<string, string | number>) =>
  params ? `${key}(${Object.entries(params).map(([k, v]) => `${k}=${v}`).join(",")})` : key

const ok = (value: number) => ({ ok: true, value, reason: "" })
const missing = (reason: string) => ({ ok: false, value: 0, reason })
const usage = (cpu: number, memory: number, gpu = 0): UsageView => ({ cpu: ok(cpu), memory: ok(memory), gpu: ok(gpu), processes: 1 })

const alert = (p: Partial<AlertView>): AlertView => ({
  conversationId: "c1",
  groupId: "g",
  kind: "command",
  label: "npm run dev",
  background: true,
  metric: "cpu",
  value: 92,
  threshold: 50,
  since: 0,
  ...p,
})

describe("usage-model", () => {
  it("formats readings like the system monitor", () => {
    assert.equal(formatPercent(0), "0%")
    assert.equal(formatPercent(3.14), "3.1%")
    assert.equal(formatPercent(47.6), "48%")
    assert.equal(formatBytes(812 * 1024 * 1024), "812 MB")
    assert.equal(formatBytes(1.5 * 1024 * 1024 * 1024), "1.5 GB")
    assert.equal(formatBytes(2048), "2 KB")
  })

  it("names who, which metric and how much in an alert", () => {
    assert.equal(alertLine(alert({}), tr), "alert.line(who=who.background(label=npm run dev),metric=metric.cpu,value=92%)")
    assert.equal(
      alertLine(alert({ kind: "agent", metric: "memory", value: 3 * 1024 * 1024 * 1024 }), tr),
      "alert.line(who=who.agent,metric=metric.memory,value=3.0 GB)"
    )
    const long = "x".repeat(60)
    assert.ok(alertLine(alert({ label: long, background: false }), tr).includes(`who.command(label=${"x".repeat(39)}…)`))
  })

  it("groups alert lines per conversation", () => {
    const lines = alertLinesByConversation([alert({}), alert({ metric: "gpu", value: 85 }), alert({ conversationId: "" })], tr)
    assert.deepEqual([...lines.keys()], ["c1"])
    assert.equal(lines.get("c1")?.length, 2)
  })

  it("says why a reading is missing", () => {
    assert.equal(reasonText("gpu-no-per-process-api", tr), "reason.gpu-no-per-process-api")
    assert.equal(
      reasonText("read-failed: smaps_rollup (Linux 4.14+)", tr),
      "reason.withDetail(reason=reason.read-failed,detail=smaps_rollup (Linux 4.14+))"
    )
    assert.equal(reasonText("something-new", tr), "reason.withDetail(reason=reason.unknown,detail=something-new)")
  })

  it("shows 未运行 for a conversation without processes, not 0", () => {
    const view: ConversationUsageView = { running: false, groups: [], sampledAt: 1, problems: [] }
    assert.deepEqual(metricLine(view, "cpu", tr), { text: "value.notRunning", hint: "" })
  })

  it("shows now and peak, the per-group parts in the hint, and a dash with the reason when unreadable", () => {
    const view: ConversationUsageView = {
      running: true,
      total: { cpu: ok(12), memory: ok(900 * 1024 * 1024), gpu: missing("gpu-no-per-process-api"), processes: 3 },
      peak: { cpu: ok(40), memory: ok(900 * 1024 * 1024), gpu: missing("gpu-no-per-process-api"), processes: 3 },
      groups: [
        { id: "a", kind: "agent", label: "claude", background: false, usage: usage(2, 800 * 1024 * 1024), peak: usage(2, 1) },
        { id: "b", kind: "command", label: "npm run dev", background: true, usage: usage(10, 100 * 1024 * 1024), peak: usage(10, 1) },
      ],
      sampledAt: 1,
      problems: ["builtin.terminal-sessions: terminals: unavailable"],
    }
    const cpu = metricLine(view, "cpu", tr)
    assert.equal(cpu.text, "value.withPeak(now=12%,peak=40%)")
    assert.equal(cpu.hint.split("\n")[0], "who.agent 2.0%")
    assert.ok(cpu.hint.includes("who.background(label=npm run dev) 10%"))
    assert.ok(cpu.hint.includes("hint.problem(text=builtin.terminal-sessions: terminals: unavailable)"))
    assert.equal(metricLine(view, "memory", tr).text, "900 MB")
    const gpu = metricLine(view, "gpu", tr)
    assert.equal(gpu.text, "—")
    assert.ok(gpu.hint.startsWith("reason.gpu-no-per-process-api"))
  })

  it("checks thresholds against the same ranges as the backend", () => {
    assert.equal(parseField("cpuPercent", "50", "percent"), 50)
    assert.equal(parseField("cpuPercent", "0", "percent"), 0)
    assert.equal(parseField("cpuPercent", "120", "percent"), null)
    assert.equal(parseField("memoryValue", "4096", "mb"), 4096)
    assert.equal(parseField("memoryValue", "4096", "percent"), null)
    assert.equal(parseField("sampleIntervalSeconds", "1", "percent"), null)
    assert.equal(parseField("sustainSeconds", "12.6", "percent"), 13)
    assert.equal(parseField("clearRatioPercent", "", "percent"), null)
  })

  it("computes peak reading honestly without turning missing samples into 0%", () => {
    const unavailable = missing("system-no-api")
    assert.deepEqual(
      peakReadingOf([{ value: null }, { value: null }], unavailable),
      { ok: false, value: 0, reason: "system-no-api" }
    )
    assert.equal(peakReadingOf([{ value: null }], undefined), undefined)
    assert.deepEqual(
      peakReadingOf([{ value: null }, { value: 0 }, { value: null }], ok(0)),
      { ok: true, value: 0, reason: "" }
    )
    assert.deepEqual(
      peakReadingOf([{ value: 12.4 }, { value: 38.9 }, { value: 20.1 }], ok(20.1)),
      { ok: true, value: 38.9, reason: "" }
    )
  })
})
