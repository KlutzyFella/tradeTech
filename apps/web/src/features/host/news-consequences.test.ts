import { describe, expect, it } from "vitest"
import { describeMoves, newsConsequences } from "./news-consequences"

const stock = (id: string, ticker: string, name: string, mid: number) => ({ id, ticker, name, mid, bandLow: mid * 0.8, bandHigh: mid * 1.2 })
const STOCKS = [stock("1", "OILCO", "Meridian Oil", 420), stock("2", "AIRCO", "Skyline Airways", 160), stock("3", "CHIPS", "Silica Semiconductors", 610)]

describe("news consequences preview (host only)", () => {
  it("lists the chips teams will get from the public text", () => {
    const c = newsConsequences(STOCKS, "Meridian Oil expands refinery", "Skyline Airways may benefit.", {})
    expect(c.chips).toEqual(["OILCO", "AIRCO"])
    expect(c.unnamedMoves).toEqual([])
  })

  it("warns about moved stocks the story never names (teams get no chip for them)", () => {
    const c = newsConsequences(STOCKS, "Confirmed: producers cut output, crude jumps", "", { "1": 0.06, "2": -0.05 })
    expect(c.chips).toEqual([])
    expect(c.unnamedMoves).toEqual(["OILCO", "AIRCO"])
  })

  it("warns which moves cross a band and will halt the stock", () => {
    const c = newsConsequences(STOCKS, "Silica wins contract", "", { "3": 2, "1": 0.1 })
    expect(c.halts).toEqual([{ ticker: "CHIPS", price: 1830, low: 488, high: 732 }])
  })

  it("summarises the moves for the publish confirmation", () => {
    expect(describeMoves(STOCKS, { "1": 0.06, "2": -0.05 })).toBe("OILCO +6%, AIRCO −5%")
    expect(describeMoves(STOCKS, {})).toBe("")
  })
})
