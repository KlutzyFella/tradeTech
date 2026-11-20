import { expect, request, type APIRequestContext } from "@playwright/test"
import { test } from "./fixtures"
import { HOST_STATE_PATH } from "./host-session"

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3000"

async function call(ctx: APIRequestContext, path: string, data: unknown = {}) {
  const res = await ctx.post(`${BASE}/api${path}`, { data })
  if (!res.ok()) throw new Error(`${path}: ${res.status()} ${await res.text()}`)
  return (await res.json()).data
}

test("a team sees its holding on the market row and its average cost, and can't sign out by accident mid-round", async ({ page }, testInfo) => {
  const host = await request.newContext({ storageState: HOST_STATE_PATH })
  const code = `L${Date.now().toString(36).slice(-5)}${Math.random().toString(36).slice(2, 5)}`.toUpperCase()
  const room = await call(host, "/host/rooms", { name: `Legible ${code}`, code, startingCashRupees: 1_000_000, rules: { minOrderIntervalMs: 0 } })
  const base = `/host/rooms/${room.id}`
  const stock = await call(host, `${base}/stocks`, { ticker: "OILCO", name: "Meridian Oil", sector: "Energy", openingPrice: 100, depth: 5_000_000, borrowPool: 1000 })
  await call(host, `${base}/teams`, { teams: [{ name: "Readers", loginName: "readers", password: "readers-pass" }] })
  await call(host, `${base}/status`, { status: "practice" })
  await call(host, `${base}/rounds`, { durationMinutes: 30 })
  await call(host, `${base}/rounds/current/start`)
  await call(page.request, "/auth/team/login", { roomCode: code, loginName: "readers", password: "readers-pass" })
  await call(page.request, "/orders", { requestId: crypto.randomUUID(), stockId: stock.id, intent: "buy", quantity: 100 })

  await page.goto("/")
  await expect(page.getByRole("button", { name: /^OILCO/ }).getByText("Long 100").filter({ visible: true })).toBeVisible()

  await page.getByRole("button", { name: /^Portfolio/ }).click()
  // Bought at ₹100 plus 0.15% costs: ₹100.15 a share paid.
  await expect(page.getByText(testInfo.project.name === "phone" ? /avg ₹100\.15 · now ₹100\.\d\d/ : "₹100.15").first()).toBeVisible()

  const signOut = page.getByRole("button", { name: "Sign out" })
  if (testInfo.project.name === "phone") {
    const box = (await signOut.boundingBox())!
    expect(box.height).toBeGreaterThanOrEqual(44)
  }
  // Mid-round, signing out asks first; cancelling keeps the team signed in.
  page.once("dialog", (dialog) => void dialog.dismiss())
  await signOut.click()
  await expect(page.getByRole("heading", { name: "Readers" })).toBeVisible()
  await host.dispose()
})
