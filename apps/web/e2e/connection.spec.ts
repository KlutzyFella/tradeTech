import { expect, request, type APIRequestContext } from "@playwright/test"
import { test } from "./fixtures"
import { HOST_STATE_PATH } from "./host-session"

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3000"

async function call(ctx: APIRequestContext, path: string, data?: unknown) {
  const res = await ctx.post(`${BASE}/api${path}`, { data: data ?? {} })
  if (!res.ok()) throw new Error(`${path}: ${res.status()} ${await res.text()}`)
  return (await res.json()).data
}

test("when live updates drop, the team is told prices may be stale and the market keeps refreshing", async ({ page }) => {
  const host = await request.newContext({ storageState: HOST_STATE_PATH })
  const code = `W${Date.now().toString(36).slice(-5)}${Math.random().toString(36).slice(2, 5)}`.toUpperCase()
  const room = await call(host, "/host/rooms", { name: `Wifi ${code}`, code, startingCashRupees: 1_000_000, rules: { minOrderIntervalMs: 0 } })
  const base = `/host/rooms/${room.id}`
  const stock = await call(host, `${base}/stocks`, { ticker: "OILCO", name: "Meridian Oil", sector: "Energy", openingPrice: 100, depth: 200_000, borrowPool: 1000 })
  await call(host, `${base}/teams`, {
    teams: [
      { name: "Offline", loginName: "offline", password: "offline-pass" },
      { name: "Mover", loginName: "mover", password: "mover-pass1" },
    ],
  })
  await call(host, `${base}/status`, { status: "practice" })
  await call(host, `${base}/rounds`, { durationMinutes: 30 })
  await call(host, `${base}/rounds/current/start`)

  // Venue Wi-Fi drops the socket: block Socket.IO entirely, leave the HTTP API working.
  await page.route("**/socket.io/**", (route) => route.abort())
  await call(page.request, "/auth/team/login", { roomCode: code, loginName: "offline", password: "offline-pass" })
  await page.goto("/")
  const warning = page.getByText("Reconnecting… prices may be a few seconds old.")
  await expect(warning).toBeVisible()

  // Another team moves the price; the offline screen still catches up by polling.
  const mover = await request.newContext()
  await call(mover, "/auth/team/login", { roomCode: code, loginName: "mover", password: "mover-pass1" })
  const row = page.getByRole("button", { name: /^OILCO/ }).first()
  await expect(row).toContainText("₹100.00")
  await call(mover, "/orders", { requestId: crypto.randomUUID(), stockId: stock.id, intent: "buy", quantity: 2000 })
  // The buy lifts the price about 1% (it then decays slowly, so check the move, not an exact figure).
  await expect(row).toContainText(/₹10[01]\.\d\d.*▲\s*\+[01]\.\d\d%/, { timeout: 12_000 })
  await expect(row).not.toContainText("₹100.00")

  // The connection comes back: the warning goes.
  await page.unroute("**/socket.io/**")
  await expect(warning).toBeHidden({ timeout: 20_000 })
  await mover.dispose()
  await host.dispose()
})
