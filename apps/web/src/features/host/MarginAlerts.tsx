import type { HostMonitorView, MarginLevel, MonitorTeam } from "@tradetech/contracts"
import { useEffect, useRef } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"

const SEVERITY: Record<MarginLevel, number> = { none: 0, ok: 0, watch: 1, breach: 2 }
const ratio = (t: MonitorTeam) => (t.marginHeadroom === null ? "" : ` (${t.marginHeadroom.toFixed(2)}×)`)

/** What a host needs to know about a team below margin, including why its close-out hasn't happened yet. */
export function breachSentence(t: MonitorTeam): string {
  const waits = t.haltedHoldings.length > 0 ? ` The close-out waits for ${t.haltedHoldings.join(", ")} to reopen.` : " It is being closed out."
  return `${t.name} is below margin${ratio(t)}.${waits}`
}

/**
 * Toasts when a team's margin gets worse (into "near" or "below"), on any tab.
 * Never on the first load, and never for teams recovering. The toast area is a
 * polite live region, so screen-reader hosts hear it too.
 */
export function useMarginToasts(view: HostMonitorView | undefined): void {
  const seen = useRef<Map<string, MarginLevel> | null>(null)
  useEffect(() => {
    if (!view) return
    const previous = seen.current
    seen.current = new Map(view.teams.map((t) => [t.teamId, t.marginLevel]))
    if (previous === null) return
    for (const t of view.teams) {
      const before = previous.get(t.teamId) ?? "none"
      if (SEVERITY[t.marginLevel] <= SEVERITY[before]) continue
      if (t.marginLevel === "breach") toast.error(breachSentence(t), { id: `margin-${t.teamId}` })
      else toast.warning(`${t.name} is near margin${ratio(t)}.`, { id: `margin-${t.teamId}` })
    }
  }, [view])
}

/** A strip on every console tab while any team is below margin, so it isn't missed from Control or News. */
export function MarginAlertStrip({ view, onOpenMonitor }: { view: HostMonitorView | undefined; onOpenMonitor: () => void }) {
  const breaches = view?.teams.filter((t) => t.marginLevel === "breach") ?? []
  if (breaches.length === 0) return null
  return (
    <div className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-destructive/40 bg-loss-tint px-4 py-3 text-sm text-destructive-text">
      <ul className="flex min-w-0 flex-1 flex-col gap-1 font-medium">
        {breaches.slice(0, 3).map((t) => (
          <li key={t.teamId} className="figures">
            {breachSentence(t)}
          </li>
        ))}
        {breaches.length > 3 && <li>And {breaches.length - 3} more.</li>}
      </ul>
      <Button size="sm" variant="outline" onClick={onOpenMonitor}>
        View in Monitor
      </Button>
    </div>
  )
}
