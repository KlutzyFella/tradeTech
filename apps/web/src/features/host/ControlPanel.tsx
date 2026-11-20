import type { HostRoomView, RoomStatus } from "@tradetech/contracts"
import { useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { formatClock, useCountdown } from "@/lib/countdown"
import { PriceChange } from "@/components/price-change"
import { formatPrice } from "@/lib/format"
import { useHostAction } from "@/lib/host-queries"
import { cn } from "@/lib/utils"
import { HaltControl } from "./HaltControl"

const PHASE_ACTIONS: Record<
  RoomStatus,
  readonly {
    to: RoomStatus
    label: string
    confirm?: string
    /** Shown beside irreversible transitions so their weight is visible before the click. */
    consequence?: string
  }[]
> = {
  draft: [{ to: "practice", label: "Open practice" }],
  practice: [
    {
      to: "live",
      label: "Go live",
      confirm:
        "Going live wipes all practice trading and starts scoring. Continue?",
      consequence: "Wipes practice trades and starts scoring.",
    },
  ],
  live: [
    {
      to: "closed",
      label: "Close the event",
      confirm: "Closing ends trading for good. Continue?",
      consequence: "Ends trading for good and freezes results.",
    },
  ],
  paused: [{ to: "live", label: "Resume event" }],
  closed: [],
}
const PHASE_COPY: Record<RoomStatus, string> = {
  draft: "Setting up — teams can sign in but not trade.",
  practice: "Practice — results don’t count and can be reset.",
  live: "Live — trades count towards the final score.",
  paused: "Paused.",
  closed: "Closed — trading has ended.",
}

export function ControlPanel({
  room,
  fetchedAt,
}: {
  room: HostRoomView
  fetchedAt: number
}) {
  const setStatus = useHostAction<{ status: RoomStatus }>(
    room.id,
    () => "/status"
  )
  const reset = useHostAction(room.id, () => "/reset-practice", {
    success: "Practice reset",
  })
  return (
    <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
      <div className="flex flex-col gap-6">
        <section className="flex flex-col gap-4 rounded-lg border border-border bg-surface p-5">
          <h2 className="text-lg font-semibold">Event</h2>
          <p className="text-sm text-muted-foreground">
            {PHASE_COPY[room.status]}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {PHASE_ACTIONS[room.status].map((action) => (
              <span key={action.to} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <Button
                  variant={
                    action.to === "closed"
                      ? "destructive"
                      : action.consequence
                        ? "outline"
                        : "default"
                  }
                  disabled={setStatus.isPending}
                  onClick={() =>
                    (!action.confirm || window.confirm(action.confirm)) &&
                    setStatus.mutate({ status: action.to })
                  }
                >
                  {action.label}
                </Button>
                {action.consequence && (
                  <span className="text-xs text-muted-foreground">
                    {action.consequence}
                  </span>
                )}
              </span>
            ))}
            {(room.status === "practice" || room.status === "draft") && (
              <Button
                variant="outline"
                disabled={reset.isPending}
                onClick={() =>
                  window.confirm("Reset every team’s practice trading?") &&
                  reset.mutate(undefined)
                }
              >
                Reset practice
              </Button>
            )}
          </div>
        </section>
        <RoundControls room={room} fetchedAt={fetchedAt} />
      </div>
      <StockMonitor room={room} />
    </div>
  )
}

function RoundControls({
  room,
  fetchedAt,
}: {
  room: HostRoomView
  fetchedAt: number
}) {
  const [minutes, setMinutes] = useState("20")
  const create = useHostAction<{ durationMinutes: number }>(
    room.id,
    () => "/rounds"
  )
  const act = useHostAction<{ action: "start" | "pause" | "resume" | "end" }>(
    room.id,
    (v) => `/rounds/current/${v.action}`,
    { body: () => ({}) }
  )
  const round = room.round
  const remaining = useCountdown(round, fetchedAt)
  const canCreate =
    (room.status === "practice" || room.status === "live") &&
    (!round || round.status === "ended")

  return (
    <section className="flex flex-col gap-4 rounded-lg border border-border bg-surface p-5">
      <h2 className="text-lg font-semibold">Round</h2>
      {round ? (
        <div className="flex flex-col gap-1">
          <p
            className={cn(
              "figures font-heading text-6xl font-semibold tracking-tight",
              round.status === "running" &&
                (remaining ?? 0) < 60_000 &&
                "text-brand-text"
            )}
          >
            {formatClock(remaining ?? 0)}
          </p>
          <p className="text-sm text-muted-foreground">
            {round.kind === "practice" ? "Practice" : "Scored"} round{" "}
            {round.sequence} — {round.status}
          </p>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">No rounds yet.</p>
      )}
      <div className="flex flex-wrap gap-2">
        {round?.status === "pending" && (
          <Button onClick={() => act.mutate({ action: "start" })}>
            Start round
          </Button>
        )}
        {round?.status === "running" && (
          <Button onClick={() => act.mutate({ action: "pause" })}>Pause</Button>
        )}
        {round?.status === "paused" && (
          <Button onClick={() => act.mutate({ action: "resume" })}>
            Resume
          </Button>
        )}
        {round && round.status !== "ended" && (
          <Button
            variant="outline"
            onClick={() =>
              window.confirm(
                "End this round now? Trading stops immediately."
              ) && act.mutate({ action: "end" })
            }
          >
            End round
          </Button>
        )}
      </div>
      {canCreate && (
        <div className="flex items-end gap-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="round-minutes">Length (minutes)</Label>
            <Input
              id="round-minutes"
              inputMode="decimal"
              value={minutes}
              onChange={(e) =>
                setMinutes(e.target.value.replace(/[^\d.]/g, ""))
              }
              className="figures w-28"
            />
          </div>
          <Button
            variant="outline"
            disabled={!Number(minutes)}
            onClick={() => create.mutate({ durationMinutes: Number(minutes) })}
          >
            New {room.status === "live" ? "scored" : "practice"} round
          </Button>
        </div>
      )}
    </section>
  )
}

function StockMonitor({ room }: { room: HostRoomView }) {
  const halt = useHostAction<{
    stockId: string
    halted: boolean
    rebaseBand: boolean
  }>(room.id, (v) => `/stocks/${v.stockId}/halt`, {
    body: ({ halted, rebaseBand }) => ({ halted, rebaseBand }),
  })
  return (
    <section className="flex flex-col gap-4 rounded-lg border border-border bg-surface p-5">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-lg font-semibold">Market</h2>
        <p className="text-xs text-muted-foreground">
          Halt a stock to stop its trading; reopen to resume.
        </p>
      </div>
      <ul className="divide-y divide-border border-y border-border">
        {room.stocks.map((stock) => (
          <li key={stock.id} className="flex items-center gap-3 py-2.5">
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="flex items-center gap-2 font-heading font-semibold tracking-wide">
                {stock.ticker}
                {stock.halted && (
                  <Badge variant="destructive">
                    {stock.haltReason === "band" ? "Halted: band" : "Halted"}
                  </Badge>
                )}
              </span>
              <span className="figures text-sm text-muted-foreground">
                Band {formatPrice(stock.bandLow)} to{" "}
                {formatPrice(stock.bandHigh)}, {stock.borrowUsed} of{" "}
                {stock.borrowPool} lent
              </span>
            </span>
            <span className="figures flex flex-col items-end">
              <span className="font-semibold">{formatPrice(stock.mid)}</span>
              <PriceChange value={stock.change} className="text-sm" />
            </span>
            <HaltControl
              stock={stock}
              pending={halt.isPending}
              onToggle={(halted, rebaseBand) =>
                halt.mutate({ stockId: stock.id, halted, rebaseBand })
              }
            />
          </li>
        ))}
      </ul>
    </section>
  )
}
