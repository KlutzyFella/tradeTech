import type { OrderIntent, OrderPreview, StockView } from "@tradetech/contracts"
import { useMemo, useRef, type KeyboardEvent } from "react"
import { PriceChart } from "@/components/charts/PriceChart"
import { Button } from "@/components/ui/button"
import { useNewsContext } from "@/features/news/news-context"
import { formatPaise, formatPrice, formatShares } from "@/lib/format"
import { useStockHistory } from "@/lib/queries"
import { cn } from "@/lib/utils"
import type { TradingGate } from "./trading-gate"

export const INTENTS: readonly { intent: OrderIntent; label: string; past: string; side: "gain" | "loss" }[] = [
  { intent: "buy", label: "Buy", past: "Bought", side: "gain" },
  { intent: "sell", label: "Sell", past: "Sold", side: "loss" },
  { intent: "short", label: "Short", past: "Shorted", side: "loss" },
  { intent: "cover", label: "Cover", past: "Covered", side: "gain" },
]

export function allowedIntents(held: number, shortable: boolean): Set<OrderIntent> {
  if (held > 0) return new Set(["buy", "sell"])
  if (held < 0) return new Set(["short", "cover"])
  return new Set(shortable ? ["buy", "short"] : ["buy"])
}

/** Why some order types are unavailable, in one line; null when nothing is blocked worth explaining. */
export function intentHint(held: number, shortable: boolean, ticker: string): string {
  if (held > 0) return `Short opens once you've sold all ${formatShares(held)} ${ticker}.`
  if (held < 0) return `Buy opens once you've covered all ${formatShares(-held)} ${ticker}.`
  return shortable ? "Sell and Cover need a position in this stock first." : `${ticker} can't be shorted. Sell needs shares you own.`
}

/** This round's price line, with news markers (accent when the story names this stock). */
export function StockChart({ stock, height }: { stock: StockView; height: number }) {
  const history = useStockHistory(stock.id)
  const { items, mentionsOf } = useNewsContext()
  const markers = useMemo(
    () => items.map((n) => ({ t: n.publishedAt, label: n.headline, emphasis: mentionsOf(n).some((s) => s.id === stock.id) })),
    [items, mentionsOf, stock.id]
  )
  // The live quote may be newer than the last sample: end the line at the price shown above it.
  const points = useMemo(() => {
    const base = history.data?.points ?? []
    if (base.length === 0) return base
    const last = base.at(-1)!
    return last.mid === stock.mid ? base : [...base, { t: new Date().toISOString(), mid: stock.mid }]
  }, [history.data, stock.mid])
  return <PriceChart points={points} markers={markers} title={`${stock.ticker} price this round`} height={height} />
}

/** Why trading is shut, shown first in the ticket. Announced through the slip's live region, not here. */
export function GateNotice({ gate }: { gate: Extract<TradingGate, { open: false }> }) {
  return (
    <p
      id="trading-gate"
      className={cn(
        "rounded-md px-3 py-2 text-sm font-medium",
        gate.tone === "loss" && "bg-loss-tint text-destructive-text",
        gate.tone === "warning" && "bg-warning/15 text-warning-text",
        gate.tone === "info" && "bg-muted text-foreground"
      )}
    >
      {gate.message}
    </p>
  )
}

interface IntentPickerProps {
  intent: OrderIntent
  allowed: ReadonlySet<OrderIntent>
  hint: string
  onChange: (intent: OrderIntent) => void
}

/** A real radio group: one Tab stop, arrow keys move and select, unavailable types stay focusable and say why. */
export function IntentPicker({ intent, allowed, hint, onChange }: IntentPickerProps) {
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const move = (event: KeyboardEvent, from: number) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0
    if (step === 0) return
    event.preventDefault()
    for (let i = 1; i <= INTENTS.length; i++) {
      const next = (from + step * i + INTENTS.length) % INTENTS.length
      if (allowed.has(INTENTS[next]!.intent)) {
        onChange(INTENTS[next]!.intent)
        refs.current[next]?.focus()
        return
      }
    }
  }
  const blockedSome = INTENTS.some((o) => !allowed.has(o.intent))
  return (
    <div className="flex flex-col gap-1.5">
      <div
        role="radiogroup"
        aria-label="Order type"
        aria-describedby={blockedSome ? "intent-hint" : undefined}
        className="grid grid-cols-4 gap-1.5 rounded-lg bg-muted p-1"
      >
        {INTENTS.map((option, i) => {
          const active = option.intent === intent
          const unavailable = !allowed.has(option.intent)
          return (
            <button
              key={option.intent}
              ref={(el) => {
                refs.current[i] = el
              }}
              type="button"
              role="radio"
              aria-checked={active}
              aria-disabled={unavailable || undefined}
              tabIndex={active ? 0 : -1}
              onKeyDown={(e) => move(e, i)}
              onClick={() => !unavailable && onChange(option.intent)}
              className={cn(
                "h-11 rounded-md font-heading text-sm font-semibold transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring lg:h-10",
                unavailable && "cursor-not-allowed opacity-40",
                !active && !unavailable && "text-muted-foreground hover:text-foreground",
                !active && unavailable && "text-muted-foreground",
                active && option.side === "gain" && "bg-gain text-background",
                active && option.side === "loss" && "bg-loss text-background"
              )}
            >
              {option.label}
            </button>
          )
        })}
      </div>
      {blockedSome && (
        <p id="intent-hint" className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
    </div>
  )
}

interface EstimateProps {
  /** The latest estimate, possibly for an earlier quantity while a new one loads. */
  preview: OrderPreview | undefined
  /** The estimate is for an earlier ticket; a new one is on its way. */
  updating: boolean
  /** The server's reason no estimate is possible (for example, before the event opens). */
  error: string | null
  hasQuantity: boolean
  marketOpen: boolean
  onUseMax: (n: number) => void
}

/**
 * The cost before trading. Keeps a steady size and shows the previous figure
 * dimmed while recalculating, so the button below never jumps and an old
 * figure is never presented as current.
 */
export function Estimate({ preview, updating, error, hasQuantity, marketOpen, onUseMax }: EstimateProps) {
  const shell = (body: React.ReactNode, className?: string) => (
    <div id="order-estimate" className={cn("flex min-h-44 flex-col justify-center rounded-md px-3 py-3 text-sm", className)}>
      {body}
    </div>
  )
  if (!hasQuantity)
    return shell("Enter a number of shares to see the estimated cost before you trade.", "border border-dashed border-border text-muted-foreground")
  if (!preview) return shell(error ?? "Estimating…", "border border-dashed border-border text-muted-foreground")
  if (!preview.ok) {
    return shell(
      <div className={cn("flex flex-col items-start gap-2 transition-opacity", updating && "opacity-50")}>
        <span>{preview.message}</span>
        {preview.maxQuantity !== undefined && preview.maxQuantity > 0 && !updating && (
          <Button variant="outline" size="sm" onClick={() => onUseMax(preview.maxQuantity!)}>
            Use {formatShares(preview.maxQuantity)}
          </Button>
        )}
      </div>,
      "bg-loss-tint text-destructive-text"
    )
  }
  const paying = (preview.cashDeltaPaise ?? 0) < 0
  const costsPaise = (preview.spreadCostPaise ?? 0) + (preview.feeCostPaise ?? 0)
  return shell(
    <>
      <dl className={cn("figures grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5 transition-opacity", updating && "opacity-50")}>
        <dt className="text-muted-foreground">Fill price</dt>
        <dd className="text-right font-medium">
          {formatPrice(preview.fillPrice ?? preview.averagePrice ?? 0)}
          {preview.marketPrice !== undefined && (
            <span className="block text-xs font-normal text-muted-foreground">market {formatPrice(preview.marketPrice)}</span>
          )}
        </dd>
        <dt className="text-muted-foreground">Spread and fee</dt>
        <dd className="text-right">
          {formatPaise(costsPaise)}
          <span className="block text-xs text-muted-foreground">
            {formatPaise(preview.spreadCostPaise ?? 0)} spread + {formatPaise(preview.feeCostPaise ?? 0)} fee
          </span>
        </dd>
        <dt className="font-medium">{paying ? "You pay" : "You receive"}</dt>
        <dd className="text-right font-heading text-base font-semibold">
          {formatPaise(Math.abs(preview.cashDeltaPaise ?? 0))}
          <span className="block font-sans text-xs font-normal text-muted-foreground">{formatPrice(preview.averagePrice ?? 0)} a share, all in</span>
        </dd>
        <dt className="text-muted-foreground">Price after</dt>
        <dd className="text-right">{formatPrice(preview.midAfter ?? 0)}</dd>
      </dl>
      <p className="mt-2 text-xs text-muted-foreground">
        {updating
          ? "Updating…"
          : marketOpen
            ? "Estimate. The final price is set when your order fills."
            : "Estimated at current prices. It may change by the time trading opens."}
      </p>
    </>,
    "border border-border"
  )
}
