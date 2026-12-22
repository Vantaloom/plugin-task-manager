// 从别处点进任务管理器时要定位到哪（L72）：会话名后面的「占用很高」图标 → 这个会话那一组；看门狗里的告警 / 排行 → 那一行。
// 先记下请求再打开设置弹窗，任务管理器页挂上后取走。

export type PageKey = "processes" | "performance" | "plugins" | "details" | "watchdog"

export interface FocusRequest {
  /** 哪台机器（本机 "local"）。 */
  machine: string
  page: PageKey
  /** 进程页要选中的行（会话分组是 conversation:<会话>）。 */
  rowKey?: string
}

let pending: FocusRequest | null = null
const listeners = new Set<() => void>()

export function requestFocus(request: FocusRequest): void {
  pending = request
  for (const fn of [...listeners]) fn()
}

/** 看一眼待定位的请求（不取走：渲染里可以调，开发模式下渲染会跑两遍）。 */
export function peekFocus(): FocusRequest | null {
  return pending
}

/** 取走待定位的请求（只给一次；在 effect / 订阅回调里调）。 */
export function takeFocus(): FocusRequest | null {
  const out = pending
  pending = null
  return out
}

export function subscribeFocus(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
