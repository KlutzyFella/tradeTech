const rupees = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 })
const wholeRupees = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 })
const shares = new Intl.NumberFormat("en-IN")
const percent = new Intl.NumberFormat("en-IN", { style: "percent", minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: "exceptZero" })
/** A true minus sign (−), the same width as + in tabular figures; Intl gives a hyphen. */
const minus = (text: string): string => text.replace(/^-/, "−")

/** Integer paise → "₹1,00,652.43". */
export const formatPaise = (paise: number): string => rupees.format(paise / 100)
export const formatPaiseWhole = (paise: number): string => wholeRupees.format(Math.round(paise / 100))
export const formatPrice = (price: number): string => rupees.format(price)
export const formatShares = (n: number): string => shares.format(n)
export const formatChange = (fraction: number): string => minus(percent.format(fraction))

/** Signed paise with an explicit + for gains and a true minus for losses. For fills and activity rows. */
export const formatSignedPaise = (paise: number): string => (paise > 0 ? "+" : "") + minus(formatPaise(paise))
/** Signed whole rupees, for summaries (score change, standings) beside whole-rupee totals. */
export const formatSignedPaiseWhole = (paise: number): string => (paise > 0 ? "+" : "") + minus(formatPaiseWhole(paise))

export const trend = (value: number): "gain" | "loss" | "flat" => (value > 0 ? "gain" : value < 0 ? "loss" : "flat")
