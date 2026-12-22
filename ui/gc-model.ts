// GC 弹窗的纯规则（L72）：值怎么写、输入框里的字是什么意思、范围（与后端 sdk/go/runtimectl.Validate 同一套）。有单测。

import type { Translate } from "./usage-model"

export const MB = 1024 * 1024

/** GC 设定（内核存的一级）：undefined = 沿用上一级（插件 → 全部插件 → 默认）。 */
export interface GcTuningView {
  gcPercent?: number
  memoryLimit?: number
}

/** GC 弹窗的对象：插件 id、"kernel" 或全部插件（null）。 */
export interface GcTarget {
  id: string | null
  name: string
}

export function formatGogc(v: number, tr: Translate): string {
  return v < 0 ? tr("gc.off") : String(v)
}

export function formatLimit(bytes: number, tr: Translate): string {
  return bytes > 0 ? `${Math.round(bytes / MB)} ${tr("unit.mb")}` : tr("gc.noLimit")
}

/** 输入框 → 设定：空 = 沿用；GOGC 写 off / 关闭 = 关闭；范围不对给错误键。 */
export function parseTuning(gogc: string, limitMb: string): { tuning: GcTuningView } | { error: string } {
  const out: GcTuningView = {}
  const g = gogc.trim().toLowerCase()
  if (g) {
    if (g === "off" || g === "关闭") out.gcPercent = -1
    else {
      const n = Number(g)
      if (!Number.isInteger(n) || n < 10 || n > 2000) return { error: "gc.errorGogc" }
      out.gcPercent = n
    }
  }
  const l = limitMb.trim()
  if (l) {
    const n = Number(l)
    if (!Number.isFinite(n) || (n !== 0 && n < 64)) return { error: "gc.errorLimit" }
    out.memoryLimit = Math.round(n * MB)
  }
  return { tuning: out }
}

