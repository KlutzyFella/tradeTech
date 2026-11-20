import { expect } from "@playwright/test"
import { test } from "./fixtures"
import { signInAsHost } from "./host-session"

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3000"

test("the host console survives a reload and never scrolls sideways", async ({ page }) => {
  await signInAsHost(page.context())
  const code = `R${Date.now().toString(36).slice(-5)}${Math.random().toString(36).slice(2, 5)}`.toUpperCase()
  const name = `Reload ${code}`
  const res = await page.request.post(`${BASE}/api/host/rooms`, { data: { name, code, startingCashRupees: 1_000_000 } })
  expect(res.ok()).toBe(true)
  const roomId = (await res.json()).data.id as string

  await page.goto("/")
  // New events are listed under "Setting up"; practice and live ones under "Running".
  await expect(page.getByRole("heading", { name: "Setting up" })).toBeVisible()
  await page.getByRole("button", { name: new RegExp(name) }).click()
  await page.getByRole("button", { name: "Setup", exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`room=${roomId}.*tab=setup`))

  // A refresh mid-event comes back to the same event and tab.
  await page.reload()
  await expect(page.getByRole("heading", { name: "Rules" })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

  // Back returns to the events list.
  await page.goBack()
  await expect(page.getByRole("heading", { name: "Your events" })).toBeVisible()
})
