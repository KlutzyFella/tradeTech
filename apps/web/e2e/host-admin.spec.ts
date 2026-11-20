import AxeBuilder from "@axe-core/playwright"
import { expect, request, type APIRequestContext } from "@playwright/test"
import { test } from "./fixtures"
import { signInAsHost } from "./host-session"

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3000"

/**
 * Builds a practice event with one stock and one team, through an API context
 * that already carries the host session.
 */
async function practiceEvent(ctx: APIRequestContext) {
  const call = async (path: string, data: unknown = {}) => {
    const res = await ctx.post(`${BASE}/api${path}`, { data })
    if (!res.ok()) throw new Error(`${path}: ${res.status()} ${await res.text()}`)
    return (await res.json()).data
  }
  const code = `A${Date.now().toString(36).slice(-7).toUpperCase()}`
  const room = await call("/host/rooms", { name: `Admin ${code}`, code, startingCashRupees: 1_000_000 })
  await call(`/host/rooms/${room.id}/stocks`, { ticker: "OILCO", name: "Meridian Oil", sector: "Energy", openingPrice: 100, depth: 524_603, borrowPool: 1000 })
  await call(`/host/rooms/${room.id}/teams`, { teams: [{ name: "Bulls", loginName: "bulls", password: "original-pass" }] })
  await call(`/host/rooms/${room.id}/status`, { status: "practice" })
  return { code, name: `Admin ${code}` }
}

test("the host resets a password, disqualifies and reinstates a team, and halts a stock from the console", async ({ page }) => {
  await signInAsHost(page.context())
  const event = await practiceEvent(page.request)
  const prompts: string[] = []
  page.on("dialog", (dialog) => {
    // Answer prompts in order; plain confirms are accepted.
    void (dialog.type() === "prompt" ? dialog.accept(prompts.shift() ?? "") : dialog.accept())
  })

  await page.goto("/")
  await page.getByRole("button", { name: new RegExp(event.name) }).click()

  await page.getByRole("button", { name: "Setup" }).click()
  prompts.push("my-own-password")
  await page.getByRole("button", { name: "Reset password" }).click()
  await expect(page.getByText(/Password reset/)).toBeVisible()

  const api = await request.newContext()
  const login = (password: string) => api.post(`${BASE}/api/auth/team/login`, { data: { roomCode: event.code, loginName: "bulls", password } })
  expect((await login("original-pass")).status()).toBe(401)
  expect((await login("my-own-password")).status()).toBe(200)

  prompts.push("Testing disqualification")
  await page.getByRole("button", { name: "Disqualify" }).click()
  await expect(page.getByText("(disqualified)")).toBeVisible()
  await page.getByRole("button", { name: "Reinstate" }).click()
  await expect(page.getByText("(disqualified)")).toHaveCount(0)

  await page.getByRole("button", { name: "Control" }).click()
  await page.getByRole("button", { name: "Halt OILCO" }).click()
  await expect(page.getByText("Halted", { exact: true })).toBeVisible()
  // Reopening asks how. Cancel and Escape really cancel (a native confirm used to reopen anyway).
  await page.getByRole("button", { name: "Reopen OILCO" }).click()
  const dialog = page.getByRole("alertdialog", { name: "Reopen OILCO?" })
  await expect(dialog).toContainText("Its band is ₹80.00 to ₹120.00.")
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"))
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()
  expect(
    audit.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => `${v.id}: ${v.nodes.map((n) => `${n.target.join(" ")} ${n.any.map((a) => a.message).join(";")}`).join(" | ")}`)
  ).toEqual([])
  await dialog.getByRole("button", { name: "Cancel" }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByText("Halted", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Reopen OILCO" }).click()
  await page.keyboard.press("Escape")
  await expect(page.getByText("Halted", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Reopen OILCO" }).click()
  await dialog.getByRole("button", { name: "Re-centre band and reopen" }).click()
  await expect(page.getByText("Halted", { exact: true })).toHaveCount(0)
  await api.dispose()
})

test("a too-short password is explained, not reported as a generic error", async ({ page }) => {
  await signInAsHost(page.context())
  const event = await practiceEvent(page.request)
  page.on("dialog", (dialog) => void (dialog.type() === "prompt" ? dialog.accept("short") : dialog.accept()))
  await page.goto("/")
  await page.getByRole("button", { name: new RegExp(event.name) }).click()
  await page.getByRole("button", { name: "Setup" }).click()
  await page.getByRole("button", { name: "Reset password" }).click()
  await expect(page.getByText(/at least 8 characters/)).toBeVisible()
})
