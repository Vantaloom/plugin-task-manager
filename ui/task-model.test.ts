import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { parseTuning } from "./gc-model.ts"
import {
  arrangeRows,
  DEFAULT_SORT,
  filterRows,
  formatColumn,
  formatSeconds,
  heatLevel,
  type ProcessView,
  rowName,
  sortProcesses,
  type TaskRowView,
  type TaskUsageView,
} from "./task-model.ts"
import type { ReadingView, Translate } from "./usage-model.ts"

const tr: Translate = (key, params) => (params ? `${key}(${Object.entries(params).map(([k, v]) => `${k}=${v}`).join(",")})` : key)
const ok = (value: number): ReadingView => ({ ok: true, value, reason: "" })
const missing = (reason: string): ReadingView => ({ ok: false, value: 0, reason })
const MB = 1024 * 1024

function usage(cpu: number, mem: number): TaskUsageView {
  return { cpu: ok(cpu), memory: ok(mem), gpu: ok(0), disk: missing("disk-needs-etw"), network: missing("net-no-per-process-api"), processes: 1 }
}

function row(key: string, kind: TaskRowView["kind"], groupKey: string, cpu: number, mem = 10 * MB, extra: Partial<TaskRowView> = {}): TaskRowView {
  return {
    key,
    kind,
    label: key,
    groupKey,
    conversationId: "",
    pluginId: "",
    background: false,
    rootPid: 1,
    pids: [1],
    usage: usage(cpu, mem),
    actions: [],
    pluginState: "unknown",
    ...extra,
  }
}

// conv-a (agent 30 %, command 5 %), conv-b (terminal 1 %), user terminals, Vantaloom itself (kernel 2 %, plugin 8 %).
const rows: TaskRowView[] = [
  row("vantaloom", "vantaloom", "", 10),
  row("kernel", "kernel", "vantaloom", 2),
  row("plugin:a", "plugin", "vantaloom", 8, 300 * MB, { label: "插件 A" }),
  row("conversation:b", "conversation", "", 1, 10 * MB, { conversationId: "b" }),
  row("t:b", "terminal", "conversation:b", 1, 10 * MB, { label: "dev" }),
  row("conversation:a", "conversation", "", 35, 10 * MB, { conversationId: "a" }),
  row("agent:a", "agent", "conversation:a", 30, 2048 * MB, { label: "claude", pids: [10, 11] }),
  row("cmd:a", "command", "conversation:a", 5, 10 * MB, { label: "npm run dev", background: true }),
  row("terminals", "userTerminals", "", 0),
  row("t:u", "terminal", "terminals", 0, 10 * MB, { label: "pwsh" }),
]
const names = (r: TaskRowView) => rowName(r, tr, (id) => ({ a: "会话 A", b: "会话 B" })[id])

describe("task-model: grouping and sorting", () => {
  it("keeps the sections in order and sorts within them, CPU first by default", () => {
    const out = arrangeRows(rows, DEFAULT_SORT, names, new Set())
    assert.deepEqual(
      out.map((d) => `${d.depth}:${d.row.key}`),
      ["0:conversation:a", "1:agent:a", "1:cmd:a", "0:conversation:b", "1:t:b", "0:terminals", "1:t:u", "0:vantaloom", "1:plugin:a", "1:kernel"]
    )
    assert.equal(out[0]!.childCount, 2)
  })

  it("sorts by name ascending and by memory, missing readings last either way", () => {
    const byName = arrangeRows(rows, { key: "name", desc: false }, names, new Set())
    assert.deepEqual(
      byName.filter((d) => d.depth === 0).map((d) => d.row.key),
      ["conversation:a", "conversation:b", "terminals", "vantaloom"]
    )
    const byDisk = arrangeRows(rows, { key: "disk", desc: true }, names, new Set())
    assert.equal(byDisk.length, rows.length, "unreadable columns still list every row")
    const byMem = arrangeRows(rows, { key: "memory", desc: true }, names, new Set())
    assert.deepEqual(
      byMem.filter((d) => d.row.groupKey === "vantaloom").map((d) => d.row.key),
      ["plugin:a", "kernel"]
    )
  })

  it("collapses a group to its header row", () => {
    const out = arrangeRows(rows, DEFAULT_SORT, names, new Set(["conversation:a"]))
    assert.deepEqual(out.slice(0, 2).map((d) => d.row.key), ["conversation:a", "conversation:b"])
    assert.equal(out[0]!.collapsed, true)
  })

  it("search keeps a hit with its group header, a header hit keeps its group, and finds by pid", () => {
    assert.deepEqual(filterRows(rows, "npm", names).map((r) => r.key), ["conversation:a", "cmd:a"])
    assert.deepEqual(filterRows(rows, "会话 B", names).map((r) => r.key), ["conversation:b", "t:b"])
    assert.deepEqual(filterRows(rows, "11", names).map((r) => r.key), ["conversation:a", "agent:a"])
  })
})

describe("task-model: highlighting and formatting", () => {
  it("heats CPU, memory (share of the machine, or absolute when the total is unknown) and GPU in three steps", () => {
    assert.equal(heatLevel("cpu", ok(5), 0), 0)
    assert.equal(heatLevel("cpu", ok(12), 0), 1)
    assert.equal(heatLevel("cpu", ok(30), 0), 2)
    assert.equal(heatLevel("cpu", ok(60), 0), 3)
    assert.equal(heatLevel("memory", ok(2048 * MB), 8192 * MB), 3)
    assert.equal(heatLevel("memory", ok(100 * MB), 8192 * MB), 0)
    assert.equal(heatLevel("memory", ok(1500 * MB), 0), 2)
    assert.equal(heatLevel("gpu", ok(90), 0), 3)
    assert.equal(heatLevel("cpu", missing("warming-up"), 0), 0, "nothing read, nothing highlighted")
  })

  it("writes readings per column and a dash for what cannot be read", () => {
    assert.equal(formatColumn("cpu", ok(3.25)), "3.3%")
    assert.equal(formatColumn("memory", ok(300 * MB)), "300 MB")
    assert.equal(formatColumn("disk", ok(2 * MB)), "2 MB/s")
    assert.equal(formatColumn("network", missing("net-no-per-process-api")), "—")
    assert.equal(formatSeconds(42, tr), "duration.seconds(n=42)")
    assert.equal(formatSeconds(600, tr), "duration.minutes(n=10)")
    assert.equal(formatSeconds(3900, tr), "duration.hours(h=1,m=5)")
  })

  it("names rows by kind (conversation titles, the kernel, a background command)", () => {
    assert.equal(names(rows[5]!), "会话 A")
    assert.equal(names(rows[1]!), "row.kernel")
    assert.equal(names(rows[7]!), "row.background(label=npm run dev)")
    assert.equal(names(row("conversation:z", "conversation", "", 0, 0, { conversationId: "z" })), "z")
  })
})

describe("task-model: details", () => {
  it("sorts processes by a column, pid breaking ties", () => {
    const p = (pid: number, name: string, cpu: number): ProcessView => ({
      pid,
      parentPid: 1,
      name,
      commandLine: "",
      commandLineProblem: "",
      startedAt: pid,
      rowKey: "",
      usage: usage(cpu, 1),
      priority: "normal",
    })
    const list = [p(3, "b", 5), p(1, "a", 5), p(2, "c", 50)]
    assert.deepEqual(sortProcesses(list, { key: "cpu", desc: true }, () => "").map((x) => x.pid), [2, 1, 3])
    assert.deepEqual(sortProcesses(list, { key: "name", desc: false }, () => "").map((x) => x.pid), [1, 3, 2])
  })
})

describe("gc-dialog: what the inputs mean", () => {
  it("empty fields inherit, off turns GOGC off, ranges match the backend", () => {
    assert.deepEqual(parseTuning("", ""), { tuning: {} })
    assert.deepEqual(parseTuning("50", "512"), { tuning: { gcPercent: 50, memoryLimit: 512 * MB } })
    assert.deepEqual(parseTuning("off", "256"), { tuning: { gcPercent: -1, memoryLimit: 256 * MB } })
    assert.deepEqual(parseTuning("", "0"), { tuning: { memoryLimit: 0 } })
    assert.deepEqual(parseTuning("5", ""), { error: "gc.errorGogc" })
    assert.deepEqual(parseTuning("", "32"), { error: "gc.errorLimit" })
  })
})
