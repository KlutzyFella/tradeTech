import type { RoundView } from "@tradetech/contracts"

type Status = RoundView["status"] | null
export type Mark = 5 | 1 | null
export interface RoundMoment {
  readonly status: Status
  readonly mark: Mark
}

/** The countdown milestone a running round is in: 5 minutes, 1 minute, or neither. */
export function minuteMark(status: Status, remainingMs: number | null): Mark {
  if (status !== "running" || remainingMs === null) return null
  if (remainingMs <= 60_000) return 1
  if (remainingMs <= 300_000) return 5
  return null
}

/** What a screen reader should hear when the round moves from one moment to the next, or null for nothing. */
export function roundAnnouncement(prev: RoundMoment, next: RoundMoment): string | null {
  if (prev.status !== next.status) {
    if (next.status === "running") return prev.status === "paused" ? "Trading has resumed." : "The round has started. Trading is open."
    if (next.status === "paused") return "Trading is paused by the host."
    if (next.status === "ended") return "The round is over."
    return null
  }
  if (prev.mark !== next.mark && next.mark !== null) return next.mark === 1 ? "1 minute left in the round." : "5 minutes left in the round."
  return null
}
