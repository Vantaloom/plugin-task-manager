import assert from "node:assert/strict"
import { describe, it, mock } from "node:test"

import type { ConversationUsageView } from "./usage-model.ts"
import { UsageStore } from "./usage-store.ts"
import type { WatchdogClient } from "./watchdog-client.ts"

const view: ConversationUsageView = { running: false, groups: [], sampledAt: 1, problems: [] }

function fakeClient() {
  const calls: Array<{ conversationId: string; machine?: string }> = []
  const client = {
    conversationUsage: async (conversationId: string, machine?: string) => {
      calls.push({ conversationId, machine })
      return view
    },
  } as unknown as WatchdogClient
  return { client, calls }
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

describe("usage-store", () => {
  it("polls only while someone looks, one request at a time", async () => {
    mock.timers.enable({ apis: ["setTimeout"] })
    try {
      const { client, calls } = fakeClient()
      const store = new UsageStore(client)
      let notified = 0
      const off1 = store.subscribe("c1", "node-b", () => notified++)
      const off2 = store.subscribe("c1", "node-b", () => notified++)
      assert.equal(calls.length, 1, "two viewers share one poll")
      assert.deepEqual(calls[0], { conversationId: "c1", machine: "node-b" })
      await flush()
      assert.equal(store.get("c1").status, "ready")
      assert.equal(notified, 2)

      mock.timers.tick(1500)
      await flush()
      assert.equal(calls.length, 2)

      off1()
      mock.timers.tick(1500)
      await flush()
      assert.equal(calls.length, 3, "still one viewer")

      off2()
      mock.timers.tick(10_000)
      await flush()
      assert.equal(calls.length, 3, "nobody looks: no more requests")
      assert.equal(store.get("c1").status, "loading")
    } finally {
      mock.timers.reset()
    }
  })

  it("keeps the error instead of a stale value", async () => {
    const client = { conversationUsage: async () => Promise.reject(new Error("watchdog unavailable")) } as unknown as WatchdogClient
    const store = new UsageStore(client)
    const off = store.subscribe("c1", undefined, () => {})
    await flush()
    const s = store.get("c1")
    assert.equal(s.status, "error")
    assert.equal(s.status === "error" ? s.message : "", "watchdog unavailable")
    off()
  })
})
