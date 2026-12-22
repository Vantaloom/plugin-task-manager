import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { create } from "@bufbuild/protobuf"
import {
  GetTaskSnapshotResponseSchema,
  ReadingSchema,
  ResourceUsageSchema,
  TaskAction,
  TaskRowKind,
  TaskRowSchema,
} from "@vantaloom/contracts"

import { nodeHeaders } from "./node-headers.ts"
import { type ClientOf, TaskManagerClient } from "./task-manager-client.ts"

// A transport that answers every call with an empty snapshot and records the request options (the node header).
function recordingClient() {
  const calls: Array<{ method: string; headers?: Record<string, string> }> = []
  const clientOf = (() =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => async (_req: unknown, opts?: { headers?: Record<string, string> }) => {
          calls.push({ method, headers: opts?.headers })
          if (method !== "getTaskSnapshot") return { results: [], problems: [], pluginIds: [], changed: 1, actual: 0 }
          return create(GetTaskSnapshotResponseSchema, {
            rows: [
              create(TaskRowSchema, {
                key: "builtin.acp-host/agent:a",
                kind: TaskRowKind.AGENT,
                conversationId: "a",
                pids: [10, 11],
                actions: [TaskAction.STOP_SESSION, TaskAction.SET_PRIORITY],
                usage: create(ResourceUsageSchema, {
                  cpuPercent: create(ReadingSchema, { available: true, value: 12 }),
                  diskBytesPerSecond: create(ReadingSchema, { reason: "disk-needs-etw" }),
                }),
              }),
            ],
            totalMemoryBytes: 8n,
          })
        },
      }
    )) as unknown as ClientOf
  return { client: new TaskManagerClient(clientOf), calls }
}

describe("multi-machine routing (L72)", () => {
  it("sends nothing for this machine and the node id for another", () => {
    assert.equal(nodeHeaders("local"), undefined)
    assert.equal(nodeHeaders(""), undefined)
    assert.deepEqual(nodeHeaders("node-b"), { "X-Vantaloom-Node-Id": "node-b" })
  })

  it("every task manager call carries the machine it is for", async () => {
    const { client, calls } = recordingClient()
    await client.snapshot("local")
    await client.snapshot("node-b", { withProcesses: true })
    await client.endTask("node-b", "builtin.terminal-sessions/command:s1")
    await client.releaseMemory("node-b", [])
    await client.setPriority("node-b", "k", "belowNormal")
    await client.sleepIdlePlugins("node-b")
    assert.deepEqual(
      calls.map((c) => [c.method, c.headers?.["X-Vantaloom-Node-Id"] ?? "local"]),
      [
        ["getTaskSnapshot", "local"],
        ["getTaskSnapshot", "node-b"],
        ["endTask", "node-b"],
        ["releaseMemory", "node-b"],
        ["setTaskPriority", "node-b"],
        ["sleepIdlePlugins", "node-b"],
      ]
    )
  })

  it("turns rows into views: kind, actions, readings with their reasons", async () => {
    const { client } = recordingClient()
    const snap = await client.snapshot("local")
    const r = snap.rows[0]!
    assert.equal(r.kind, "agent")
    assert.deepEqual(r.actions, ["stopSession", "setPriority"])
    assert.deepEqual(r.pids, [10, 11])
    assert.deepEqual(r.usage.cpu, { ok: true, value: 12, reason: "" })
    assert.deepEqual(r.usage.disk, { ok: false, value: 0, reason: "disk-needs-etw" })
    assert.equal(snap.totalMemory, 8)
  })
})
