import { buildMentionIndex, findMentions } from "@/lib/mentions"

interface PreviewStock {
  readonly id: string
  readonly ticker: string
  readonly name: string
  readonly mid: number
  readonly bandLow: number
  readonly bandHigh: number
}

export interface NewsConsequences {
  /** Tickers teams will get a tappable chip for (found in the public headline and body only). */
  readonly chips: readonly string[]
  /** Stocks this story moves that its text never names: teams get no chip to act on. */
  readonly unnamedMoves: readonly string[]
  /** Moves that take the price outside the band, which halts the stock (approximate: price × (1 + move)). */
  readonly halts: readonly { ticker: string; price: number; low: number; high: number }[]
}

/**
 * What a story will do before the host publishes it. Host-only: impacts never
 * leave the news desk.
 */
export function newsConsequences(stocks: readonly PreviewStock[], headline: string, body: string, impacts: Readonly<Record<string, number>>): NewsConsequences {
  const byId = new Map(stocks.map((s) => [s.id, s]))
  const named = new Set(findMentions(`${headline}\n${body}`, buildMentionIndex(stocks)))
  const moved = Object.keys(impacts).filter((id) => byId.has(id))
  return {
    chips: stocks.filter((s) => named.has(s.id)).map((s) => s.ticker),
    unnamedMoves: moved.filter((id) => !named.has(id)).map((id) => byId.get(id)!.ticker),
    halts: moved.flatMap((id) => {
      const s = byId.get(id)!
      const price = Math.round(s.mid * (1 + impacts[id]!) * 100) / 100
      return price > s.bandHigh || price < s.bandLow ? [{ ticker: s.ticker, price, low: s.bandLow, high: s.bandHigh }] : []
    }),
  }
}

/** "OILCO +6%, AIRCO −5%" for confirmations. */
export function describeMoves(stocks: readonly PreviewStock[], impacts: Readonly<Record<string, number>>): string {
  const byId = new Map(stocks.map((s) => [s.id, s]))
  return Object.entries(impacts)
    .filter(([id]) => byId.has(id))
    .map(([id, shock]) => `${byId.get(id)!.ticker} ${shock > 0 ? "+" : "−"}${+(Math.abs(shock) * 100).toFixed(2)}%`)
    .join(", ")
}
