import type { OrderPreview, PlaceOrderResult, StockView } from "@tradetech/contracts"
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import { PriceChange } from "@/components/price-change"
import { StockStateBadge } from "@/components/stock-state-badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { api, ApiError, NetworkError } from "@/lib/api"
import { formatPaise, formatPrice, formatShares } from "@/lib/format"
import { queryKeys } from "@/lib/live"
import { useMarket, usePortfolio } from "@/lib/queries"
import { DESKTOP_QUERY, useMediaQuery } from "@/lib/use-media-query"
import { cn } from "@/lib/utils"
import { allowedIntents, Estimate, GateNotice, IntentPicker, intentHint, INTENTS, StockChart } from "./order-parts"
import { tradingGate } from "./trading-gate"

const PREVIEW_DEBOUNCE_MS = 250
/** Quick sizes for thumbs: tap to fill the quantity. */
const QUICK_SIZES = [100, 500, 1000, 5000] as const

type Ticket = { stockId: string; intent: (typeof INTENTS)[number]["intent"]; quantity: number; limitPrice?: number }

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), ms)
    return () => clearTimeout(id)
  }, [value, ms])
  return debounced
}

/** Whether the news pause on this stock is still in force; flips off locally when it expires. */
function useNewsPaused(pausedUntil: string | null): boolean {
  const [expired, setExpired] = useState<string | null>(null)
  useEffect(() => {
    if (!pausedUntil) return
    const id = setTimeout(() => setExpired(pausedUntil), Math.max(0, new Date(pausedUntil).getTime() - Date.now()))
    return () => clearTimeout(id)
  }, [pausedUntil])
  return pausedUntil !== null && expired !== pausedUntil
}

interface OrderSlipProps {
  stock: StockView
  onDone: () => void
}

export function OrderSlip({ stock, onDone }: OrderSlipProps) {
  const queryClient = useQueryClient()
  const portfolio = usePortfolio()
  const market = useMarket()
  const desktop = useMediaQuery(DESKTOP_QUERY)
  const held = portfolio.data?.positions.find((p) => p.stockId === stock.id)?.quantity ?? 0
  const allowed = allowedIntents(held, stock.shortable)

  const [intent, setIntent] = useState<Ticket["intent"]>(held < 0 ? "cover" : "buy")
  const [quantityText, setQuantityText] = useState("")
  const [limitText, setLimitText] = useState("")
  const quantity = Number.parseInt(quantityText, 10)
  const limitPrice = limitText ? Number.parseFloat(limitText) : undefined
  const ticket = useMemo<Ticket>(
    () => ({ stockId: stock.id, intent, quantity, ...(limitPrice && limitPrice > 0 ? { limitPrice } : {}) }),
    [stock.id, intent, quantity, limitPrice]
  )
  const validQuantity = Number.isSafeInteger(quantity) && quantity > 0

  // The requestId survives only while an order's outcome is unknown (network
  // failure), so tapping again is a safe retry the server executes at most
  // once. Any change to the ticket, or any definitive answer, starts a new one.
  const [requestId, setRequestId] = useState(() => crypto.randomUUID())
  const [ticketForId, setTicketForId] = useState(ticket)
  if (ticketForId !== ticket) {
    setTicketForId(ticket)
    setRequestId(crypto.randomUUID())
  }

  const debouncedTicket = useDebounced(ticket, PREVIEW_DEBOUNCE_MS)
  const preview = useQuery({
    queryKey: ["preview", debouncedTicket],
    queryFn: () => api.post<OrderPreview>("/orders/preview", debouncedTicket),
    enabled: validQuantity && allowed.has(intent),
    placeholderData: keepPreviousData,
    staleTime: 0,
    retry: false,
  })
  // An estimate for exactly this ticket (not a placeholder from the previous quantity).
  const current = !preview.isPlaceholderData && debouncedTicket === ticket ? preview.data : undefined
  const updating = validQuantity && (debouncedTicket !== ticket || preview.isFetching)
  const refused = current?.ok === false ? current : undefined

  const place = useMutation({
    mutationFn: (vars: { ticket: Ticket; requestId: string }) => api.post<PlaceOrderResult>("/orders", { ...vars.ticket, requestId: vars.requestId }),
    onSettled: (_data, error) => {
      if (!(error instanceof NetworkError)) setRequestId(crypto.randomUUID())
    },
    onSuccess: ({ order }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.portfolio })
      void queryClient.invalidateQueries({ queryKey: queryKeys.orders })
      void queryClient.invalidateQueries({ queryKey: queryKeys.market })
      if (order.status === "filled") {
        const verb = INTENTS.find((i) => i.intent === order.intent)?.past ?? "Filled"
        toast.success(`${verb} ${formatShares(order.quantity)} ${order.ticker} at ${formatPrice(order.averagePrice ?? 0)} average`)
        onDone()
      }
    },
  })
  // Outcomes belong to the ticket they were placed with: change the ticket and old errors go.
  const forThisTicket = place.variables?.ticket === ticket
  const rejected = forThisTicket && place.data?.order.status === "rejected" ? place.data.order : null
  const outcomeUnknown = forThisTicket && place.error instanceof NetworkError
  const placeError = forThisTicket && place.error && !outcomeUnknown ? place.error : null

  const newsPaused = useNewsPaused(stock.pausedUntil)
  const gate = tradingGate({
    roomStatus: market.data?.roomStatus,
    round: market.data ? market.data.round : undefined,
    halted: stock.halted,
    newsPaused,
    ticker: stock.ticker,
  })
  const chosen = INTENTS.find((i) => i.intent === intent)!
  // Selling or covering everything: the one size a team often wants and can't guess.
  const closeAll = (intent === "sell" && held > 0) || (intent === "cover" && held < 0) ? Math.abs(held) : null
  const blocked = !gate.open || !validQuantity || !allowed.has(intent) || place.isPending || refused !== undefined
  // One calm announcement of why the order can't go: the trading state first, then a refusal.
  const announcement = !gate.open ? gate.message : refused ? refused.message : ""

  // On the laptop desk, choosing a stock goes straight to Shares: pick, type, Enter. Never on phones (it would pop the keyboard).
  useEffect(() => {
    if (desktop) document.getElementById("quantity")?.focus({ preventScroll: true })
  }, [desktop])

  const submit = () => {
    if (!blocked) place.mutate({ ticket, requestId })
  }

  const footer = (
    <div
      className={cn(
        "flex flex-col gap-2",
        !desktop && "sticky bottom-0 -mx-5 border-t border-border bg-surface px-5 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]"
      )}
    >
      <div aria-live="polite" className="contents">
        {rejected && (
          <p role="alert" className="text-sm text-destructive-text">
            Rejected: {rejected.rejectMessage}
          </p>
        )}
        {placeError && (
          <p role="alert" className="text-sm text-destructive-text">
            {placeError.message}
          </p>
        )}
        {outcomeUnknown && (
          <p role="alert" className="text-sm text-destructive-text">
            We couldn't confirm this order. Tap {chosen.label} again. It won't be placed twice.
          </p>
        )}
      </div>
      {!desktop && current?.ok && (
        <p className="figures flex justify-between text-sm">
          <span className="text-muted-foreground">{(current.cashDeltaPaise ?? 0) < 0 ? "You pay" : "You receive"}</span>
          <span className="font-semibold">{formatPaise(Math.abs(current.cashDeltaPaise ?? 0))}</span>
        </p>
      )}
      <Button
        type="submit"
        size="lg"
        variant={chosen.side === "gain" ? "buy" : "sell"}
        className="h-12 font-heading text-base aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        aria-disabled={blocked || undefined}
        aria-describedby={gate.open ? undefined : "trading-gate"}
      >
        {place.isPending ? "Sending order…" : `${chosen.label} ${validQuantity ? formatShares(quantity) : ""} ${stock.ticker}`}
      </Button>
    </div>
  )

  return (
    <form
      className="flex flex-col"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <div aria-hidden className={cn("h-1 rounded-t-lg", chosen.side === "gain" ? "bg-gain" : "bg-loss")} />
      <div className={cn("flex flex-col gap-5 px-5 pt-4", desktop ? "pb-6" : "pb-0")}>
        <header className="flex flex-wrap items-start justify-between gap-3 pr-8 lg:pr-0">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-2xl font-semibold tracking-wide">{stock.ticker}</h2>
              <StockStateBadge stock={stock} />
            </div>
            <p className="truncate text-sm text-muted-foreground">
              {stock.name}, {stock.sector}
            </p>
          </div>
          <div className="flex flex-col items-end">
            <p className="figures font-heading text-2xl font-semibold">{formatPrice(stock.mid)}</p>
            <PriceChange value={stock.change} className="text-sm" />
          </div>
        </header>

        {!gate.open && <GateNotice gate={gate} />}
        <p aria-live="polite" className="sr-only">
          {announcement}
        </p>

        <StockChart stock={stock} height={desktop ? 150 : 110} />

        {stock.profile &&
          (desktop ? (
            <p className="text-sm leading-relaxed text-muted-foreground">{stock.profile}</p>
          ) : (
            <details className="text-sm text-muted-foreground">
              <summary className="cursor-pointer py-1 font-medium text-foreground">About {stock.name}</summary>
              <p className="pt-1 leading-relaxed">{stock.profile}</p>
            </details>
          ))}

        <dl className="figures grid grid-cols-2 gap-3 text-sm">
          <div className="rounded-md bg-muted px-3 py-2">
            <dt className="text-xs text-muted-foreground">Your position</dt>
            <dd className={cn("font-medium", held > 0 && "text-gain", held < 0 && "text-loss")}>
              {held > 0 ? `Long ${formatShares(held)}` : held < 0 ? `Short ${formatShares(-held)}` : "None"}
            </dd>
          </div>
          <div className="rounded-md bg-muted px-3 py-2">
            <dt className="text-xs text-muted-foreground">Available cash</dt>
            <dd className="font-medium">{portfolio.data ? formatPaise(portfolio.data.availableCashPaise) : "…"}</dd>
          </div>
        </dl>

        <IntentPicker intent={intent} allowed={allowed} hint={intentHint(held, stock.shortable, stock.ticker)} onChange={setIntent} />

        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="quantity">Shares</Label>
              <Input
                id="quantity"
                inputMode="numeric"
                enterKeyHint="go"
                autoComplete="off"
                value={quantityText}
                aria-invalid={refused !== undefined || undefined}
                aria-describedby={gate.open ? "order-estimate" : "trading-gate order-estimate"}
                onChange={(e) => setQuantityText(e.target.value.replace(/\D/g, ""))}
                className="figures h-11 text-lg"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="limit">{intent === "buy" || intent === "cover" ? "Max avg price (₹)" : "Min avg price (₹)"}</Label>
              <Input
                id="limit"
                inputMode="decimal"
                enterKeyHint="go"
                autoComplete="off"
                placeholder="Optional"
                value={limitText}
                onChange={(e) => setLimitText(e.target.value.replace(/[^\d.]/g, ""))}
                className="figures h-11 text-lg"
              />
            </div>
          </div>
          <div role="group" aria-label="Quick sizes" className="flex flex-wrap gap-1.5">
            {closeAll !== null && (
              <QuickSize active={quantity === closeAll} onClick={() => setQuantityText(String(closeAll))} strong>
                {intent === "sell" ? "Sell" : "Cover"} all {formatShares(closeAll)}
              </QuickSize>
            )}
            {QUICK_SIZES.map((n) => (
              <QuickSize key={n} active={quantity === n} onClick={() => setQuantityText(String(n))}>
                {formatShares(n)}
              </QuickSize>
            ))}
          </div>
        </div>

        <Estimate
          preview={validQuantity ? preview.data : undefined}
          updating={updating}
          error={validQuantity && preview.error instanceof ApiError ? preview.error.message : null}
          hasQuantity={validQuantity}
          marketOpen={gate.open}
          onUseMax={(n) => setQuantityText(String(n))}
        />

        {footer}
      </div>
    </form>
  )
}

function QuickSize({ active, strong, onClick, children }: { active: boolean; strong?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "figures h-11 min-w-14 rounded-md border border-border px-3 text-sm transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring lg:h-8 lg:text-xs",
        strong ? "font-semibold" : "font-medium",
        active && "border-foreground bg-muted"
      )}
    >
      {children}
    </button>
  )
}
