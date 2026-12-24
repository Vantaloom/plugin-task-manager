import * as React from "react"
import { useWorkbench } from "@vantaloom/workbench-kernel"
import { useUiState, decodeStringList } from "@vantaloom/plugin-sdk/plugins/settings/api"

const state = { namespace: "builtin.task-manager.views", backendOnly: true }

export function useViewState<T>(key: string, decode: (raw: unknown) => T) {
  const node = useWorkbench().backend?.nodeId || "local"
  const [value, update] = useUiState(state, key + "." + node, decode)
  const set = React.useCallback<React.Dispatch<React.SetStateAction<T>>>(next => {
    update(prev => typeof next === "function" ? (next as (old: T) => T)(prev) : next)
  }, [update])
  return [value, set] as const
}

export function useCollapsed() {
  const [ids, change] = useViewState("collapsed", decodeStringList)
  const set = React.useCallback((next: (old: ReadonlySet<string>) => ReadonlySet<string>) =>
    change(old => [...next(new Set(old))]), [change])
  return [React.useMemo(() => new Set(ids), [ids]), set] as const
}

export function sortDecoder<T extends string>(keys: T[], fallback: { key: T; desc: boolean }) {
  return (raw: unknown) => {
    const value = raw as typeof fallback
    return keys.includes(value?.key) && typeof value.desc === "boolean" ? value : fallback
  }
}
