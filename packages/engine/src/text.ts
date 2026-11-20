/** Number formatting for refusal messages: grouped counts, clean percentages, rupees. Pure and deterministic. */
const counts = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 })
const rupees = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** 1500 → "1,500" (Indian grouping). */
export const count = (n: number): string => counts.format(n)
/** 0.07 → "7%", 0.0005 → "0.05%", never "7.000000000000001%". */
export const pct = (fraction: number): string => `${+(fraction * 100).toFixed(3)}%`
/** 1 → "1×", 1.5 → "1.5×". */
export const times = (x: number): string => `${+x.toFixed(2)}×`
/** 99 → "₹99.00". */
export const inr = (amount: number): string => rupees.format(amount)
