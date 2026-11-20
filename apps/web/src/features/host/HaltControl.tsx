import type { HostStockView } from "@tradetech/contracts"
import { useState } from "react"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { formatPrice } from "@/lib/format"

interface HaltControlProps {
  stock: HostStockView
  pending: boolean
  onToggle: (halted: boolean, rebaseBand: boolean) => void
}

/**
 * Halt is one click; reopening asks how, with a real Cancel. (A native
 * confirm turned "Cancel" into "reopen without re-centring".)
 */
export function HaltControl({ stock, pending, onToggle }: HaltControlProps) {
  const [open, setOpen] = useState(false)
  if (!stock.halted) {
    return (
      <Button size="sm" variant="outline" disabled={pending} aria-label={`Halt ${stock.ticker}`} onClick={() => onToggle(true, false)}>
        Halt
      </Button>
    )
  }
  const outside = stock.mid < stock.bandLow || stock.mid > stock.bandHigh
  const reopen = (rebaseBand: boolean) => {
    setOpen(false)
    onToggle(false, rebaseBand)
  }
  return (
    <>
      <Button size="sm" variant="outline" disabled={pending} aria-label={`Reopen ${stock.ticker}`} onClick={() => setOpen(true)}>
        Reopen
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent className="sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>Reopen {stock.ticker}?</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="figures">
                {stock.ticker} is at {formatPrice(stock.mid)}. Its band is {formatPrice(stock.bandLow)} to {formatPrice(stock.bandHigh)}.
              </span>{" "}
              {outside
                ? "The price is outside the band, so without re-centring most orders will be rejected."
                : "Re-centring moves the band so the current price is in the middle."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button variant="outline" onClick={() => reopen(false)}>
              Reopen with current band
            </Button>
            <Button autoFocus onClick={() => reopen(true)}>
              Re-centre band and reopen
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
