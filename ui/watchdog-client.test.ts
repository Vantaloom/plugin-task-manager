import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { alertsFromTopic } from "./watchdog-client.ts"

describe("watchdog-client", () => {
  it("decodes the alerts topic (protojson of WatchdogAlerts, as the Go plugin publishes it)", () => {
    const payload = {
      nodeId: "local",
      alerts: [
        {
          conversationId: "conv-a",
          nodeId: "local",
          groupId: "builtin.terminal-sessions/command:sh-3",
          kind: "PROCESS_GROUP_KIND_COMMAND",
          label: "npm run dev",
          background: true,
          metric: "RESOURCE_METRIC_MEMORY",
          value: 3221225472,
          threshold: 2147483648,
          sinceUnixMs: "1765872000000",
        },
      ],
      updatedAtUnixMs: "1765872030000",
    }
    assert.deepEqual(alertsFromTopic(payload), [
      {
        conversationId: "conv-a",
        groupId: "builtin.terminal-sessions/command:sh-3",
        kind: "command",
        label: "npm run dev",
        background: true,
        metric: "memory",
        value: 3221225472,
        threshold: 2147483648,
        since: 1765872000000,
      },
    ])
  })

  it("reads a retracted topic (the plugin stopped) and an empty list as no alerts", () => {
    assert.deepEqual(alertsFromTopic(undefined), [])
    assert.deepEqual(alertsFromTopic(null), [])
    assert.deepEqual(alertsFromTopic({ nodeId: "local" }), [])
  })
})
