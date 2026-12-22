// 会话详情里的资源占用：有人在看（「…」菜单开着）才拉，约 1.5 秒一次，上一次回来了才发下一次；最后一个人不看了就停。

import * as React from "react"

import type { ConversationUsageView } from "./usage-model"
import type { WatchdogClient } from "./watchdog-client"

export type UsageState =
  | { status: "loading" }
  | { status: "ready"; view: ConversationUsageView }
  | { status: "error"; message: string }

const POLL_MS = 1500
const LOADING: UsageState = { status: "loading" }

interface Watch {
  machine?: string
  listeners: Set<() => void>
  state: UsageState
  timer?: ReturnType<typeof setTimeout>
  stopped: boolean
}

export class UsageStore {
  private readonly watches = new Map<string, Watch>()
  private readonly client: WatchdogClient

  constructor(client: WatchdogClient) {
    this.client = client
  }

  subscribe(conversationId: string, machine: string | undefined, listener: () => void): () => void {
    let w = this.watches.get(conversationId)
    if (!w) {
      w = { machine, listeners: new Set(), state: LOADING, stopped: false }
      this.watches.set(conversationId, w)
      void this.poll(conversationId, w)
    }
    w.listeners.add(listener)
    const watch = w
    return () => {
      watch.listeners.delete(listener)
      if (watch.listeners.size > 0) return
      watch.stopped = true
      if (watch.timer) clearTimeout(watch.timer)
      if (this.watches.get(conversationId) === watch) this.watches.delete(conversationId)
    }
  }

  get(conversationId: string): UsageState {
    return this.watches.get(conversationId)?.state ?? LOADING
  }

  private async poll(conversationId: string, w: Watch): Promise<void> {
    let next: UsageState
    try {
      next = { status: "ready", view: await this.client.conversationUsage(conversationId, w.machine) }
    } catch (err) {
      next = { status: "error", message: err instanceof Error ? err.message : String(err) }
    }
    if (w.stopped) return
    w.state = next
    for (const fn of [...w.listeners]) fn()
    w.timer = setTimeout(() => void this.poll(conversationId, w), POLL_MS)
  }
}

export function useConversationUsage(store: UsageStore, conversationId: string, machine?: string): UsageState {
  const subscribe = React.useCallback(
    (listener: () => void) => store.subscribe(conversationId, machine, listener),
    [store, conversationId, machine]
  )
  return React.useSyncExternalStore(
    subscribe,
    () => store.get(conversationId),
    () => LOADING
  )
}
