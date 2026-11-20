import { describe, expect, it } from "vitest"
import { minuteMark, roundAnnouncement } from "./round-announcements"

describe("round announcements for screen readers", () => {
  it("announces state changes, not ticks", () => {
    expect(roundAnnouncement({ status: "pending", mark: null }, { status: "running", mark: null })).toBe("The round has started. Trading is open.")
    expect(roundAnnouncement({ status: "running", mark: null }, { status: "paused", mark: null })).toBe("Trading is paused by the host.")
    expect(roundAnnouncement({ status: "paused", mark: null }, { status: "running", mark: null })).toBe("Trading has resumed.")
    expect(roundAnnouncement({ status: "running", mark: 1 }, { status: "ended", mark: null })).toBe("The round is over.")
    expect(roundAnnouncement({ status: "running", mark: null }, { status: "running", mark: null })).toBeNull()
  })

  it("announces the 5- and 1-minute marks once each", () => {
    expect(roundAnnouncement({ status: "running", mark: null }, { status: "running", mark: 5 })).toBe("5 minutes left in the round.")
    expect(roundAnnouncement({ status: "running", mark: 5 }, { status: "running", mark: 1 })).toBe("1 minute left in the round.")
    expect(roundAnnouncement({ status: "running", mark: 1 }, { status: "running", mark: 1 })).toBeNull()
  })

  it("maps time left to a mark only while running", () => {
    expect(minuteMark("running", 400_000)).toBeNull()
    expect(minuteMark("running", 300_000)).toBe(5)
    expect(minuteMark("running", 59_000)).toBe(1)
    expect(minuteMark("paused", 59_000)).toBeNull()
  })
})
