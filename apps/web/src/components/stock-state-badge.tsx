import type { StockView } from "@tradetech/contracts"
import { Badge } from "@/components/ui/badge"

/** A stock's trading state, identical on every screen: Halted, News pause, or nothing. */
export function StockStateBadge({ stock, className }: { stock: Pick<StockView, "halted" | "pausedUntil">; className?: string }) {
  if (stock.halted)
    return (
      <Badge variant="destructive" className={className}>
        Halted
      </Badge>
    )
  if (stock.pausedUntil)
    return (
      <Badge variant="warning" className={className}>
        News pause
      </Badge>
    )
  return null
}
