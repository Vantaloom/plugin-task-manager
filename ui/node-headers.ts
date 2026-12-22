// 多机（L72）：发给哪台机器。本机（"local"）不带头；别的机器带 X-Vantaloom-Node-Id，内核把请求转给那台机器上的任务管理器，
// 采集与动作都在那台机器上做。

export const LOCAL = "local"

export function nodeHeaders(machine: string): Record<string, string> | undefined {
  return machine && machine !== LOCAL ? { "X-Vantaloom-Node-Id": machine } : undefined
}
