import { useSyncExternalStore } from "react"

const URL_CHANGE = "tradetech:url"

function subscribe(onChange: () => void): () => void {
  window.addEventListener("popstate", onChange)
  window.addEventListener(URL_CHANGE, onChange)
  return () => {
    window.removeEventListener("popstate", onChange)
    window.removeEventListener(URL_CHANGE, onChange)
  }
}

/** One query-string parameter as state, so a reload (or a shared link) comes back to the same place. */
export function useSearchParam(key: string): string | null {
  return useSyncExternalStore(
    subscribe,
    () => new URLSearchParams(window.location.search).get(key),
    () => null
  )
}

/**
 * Updates several parameters at once (null removes one). "push" adds a history
 * entry, so Back undoes it; "replace" doesn't.
 */
export function setSearchParams(changes: Readonly<Record<string, string | null>>, mode: "push" | "replace" = "replace"): void {
  const url = new URL(window.location.href)
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) url.searchParams.delete(key)
    else url.searchParams.set(key, value)
  }
  if (url.href === window.location.href) return
  window.history[mode === "push" ? "pushState" : "replaceState"](null, "", url)
  window.dispatchEvent(new Event(URL_CHANGE))
}
