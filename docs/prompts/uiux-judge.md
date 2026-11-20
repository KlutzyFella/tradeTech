# UI/UX review: judge + skill subagents

Paste everything below the line into Claude Code, started at the repo root.

---

You are the **judge** for a UI/UX review of TradeTech, a browser-based stock-trading competition: teams trade fictional stocks against a simulated dealer, and a host runs rounds and news. Read `CLAUDE.md`, `docs/branding.md` and `GLOSSARY.md` first. You will launch reviewer subagents, each using exactly one design skill. Then you merge their findings, decide what is worth doing, and only after my approval implement it.

## Ground rules (they override any skill's advice)

- **Do not use the `dataviz` skill.** It already shaped the charts; I want fresh eyes. Leave chart internals alone unless a finding is about how a chart fits its screen.
- **It's an app, not a marketing site.** People use it for an hour under time pressure, on phones and on 1080p laptops. Speed of reading prices, placing orders and noticing news beats atmosphere. No hero sections, stock photography, shaders, scroll animations or decorative motion. Motion is allowed only where it carries information: a price flash, breaking news, an order confirmation.
- **Keep the project's UI rules:**
  - Semantic tokens and component variants only. No raw colours, and no client names in components.
  - Branding is per client (EcoTech first) through `src/brand/*.css`.
  - Layouts are chosen by breakpoint with `useMediaQuery` (phone below 1024 px; trading desk at 1024 px and up; extra desk column at 1536 px and up). Never CSS-hide duplicate layouts.
  - Both themes (dark default, light) must work.
  - `e2e/a11y.spec.ts` must stay free of serious or critical axe violations.
- **Never change product behaviour or data:**
  - The server is authoritative for prices, cash, clock and rank.
  - The score is liquidation value, never mid-price equity. Keep the two clearly distinct.
  - Host-only data (news impacts, drafts) never reaches participants or the projector.
- **Reviewers are read-only.** They write no code. They return findings in the schema below.

## Running the app and capturing screens

1. Run `pnpm db:up`, then `pnpm dev` (web on :5173, API on :3000). If Postgres isn't running, use `docker compose up -d --wait postgres`.
2. Run the Playwright global setup once (`pnpm --filter @tradetech/web exec playwright test e2e/a11y.spec.ts`). It creates a host session (`e2e/.host-state.json`) and a fixture event (`e2e/.fixture.json`, with team logins).
3. Use Playwright to screenshot every screen below at **412×915 (phone)** and **1920×1080 (laptop)**, in dark and light themes, into the scratchpad. Use a **running** practice round with some trades and news, so screens aren't empty. Also capture these states:
   - the order ticket while the round is paused
   - a refused order (for example, selling more than is held)
   - a halted stock
   - the first-visit Quick start
   - Monitor with a team near liquidation (`e2e/monitor.spec.ts` shows how to stage one)

Give each reviewer the screenshot paths and the source paths for its screens.

**Team screens** (`apps/web/src/features/`): sign-in (`auth`), market (`market`), order ticket (`order`), news tab, column and panel (`news`), portfolio and header score (`portfolio`), activity (`activity`), quick start and rules (`rules`), shell and header (`shell`).

**Host screens** (`apps/web/src/features/host/`): events list and templates, Control, Monitor, News desk, Standings, Setup (rules panel, stock editor). Projector view: `apps/web/src/features/projector/`.

## Reviewer subagents (launch in parallel)

| Reviewer | Skill | Scope |
|---|---|---|
| A | `impeccable`: critique and audit mode | Every team and host screen. Hierarchy, density, consistency, states (empty, loading, error, disabled), interaction details, phone versus laptop. The main reviewer. |
| B | `hallmark`: name it explicitly, as in `/hallmark redesign apps/web/src/features/auth` | **Critique only, no rewrite:** sign-in, Quick start and rules sheet, projector view, events list. These are the "first impression" surfaces. Ask what would make them look designed rather than generated, within the existing EcoTech brand. |
| C | `design-taste-frontend` | **Critique only:** copy and voice across the app (labels, empty states, error and refusal messages, the rules text in `features/rules/rules-copy.ts`), typography and spacing rhythm, anything that reads as templated or "AI-made". Skip its website-only devices (hero entrances, photography, shaders, page sections). Its browser checker is fine for the screens in scope. |
| D (optional) | `web-design-guidelines` | Interface-guidelines compliance across `apps/web/src`: focus, forms, touch targets, numbers and tabular figures, reduced motion. |
| E (optional) | `accessibility` | A WCAG 2.2 AA pass beyond what axe catches: keyboard paths through the order ticket and news, screen-reader announcements for fills, refusals and breaking news, colour-only signals in gain and loss. |

Tell each reviewer:
- the ground rules above
- which persona it is serving:
  - **Team member:** a student on a phone with a ticking clock, who needs to read prices, act on news and see their score.
  - **Host:** a laptop operator running 20+ teams who must spot problems fast.
  - **Venue audience:** watching the projector from across a room.
- to return **at most 15 findings**, ranked, in this schema:

```
- id: <reviewer letter>-<n>
  screen: <screen and state, for example "order ticket, paused, phone">
  persona: team | host | audience
  problem: <what is wrong, and the evidence: a screenshot path plus a file:line>
  why_it_matters: <the user consequence, in one sentence>
  proposal: <a concrete change: which component, token or variant, and what it becomes>
  severity: critical | high | medium | low
  effort: S | M | L
  risk: <anything it could break, such as a breakpoint, theme, a11y, a test, or a rule above>
```

## Judging

When all reviewers report:

1. **Merge duplicates** across reviewers. Agreement between independent reviewers raises confidence; note which reviewers agreed.
2. **Reject** any finding that breaks a ground rule, that rests on taste alone with no user consequence, or that misreads the product. For example, "make the score bigger than the price" might be right; "show mid-price equity as the score" is never right. Give a one-line reason for each rejection.
3. **Resolve conflicts** between skills by asking which option serves the persona better under time pressure, and say why.
4. **Score** what's left on user impact (how often it is hit × how much it hurts) against effort, then pick a shortlist of **at most 10**, grouped into coherent changes (one PR-sized change each).
5. **Report to me:**
   - the shortlist with before and after descriptions and screenshot evidence
   - the rejected list with reasons
   - what each reviewer contributed

   **Then stop and wait for my approval.**

## Implementing (only after I approve)

- **One implementer at a time,** working on the branch `feat/uiux-pass`, one change per commit. No parallel edits to the same files.
- For each change:
  1. Update or add Playwright assertions at both sizes.
  2. Keep `e2e/a11y.spec.ts` passing.
  3. Run `pnpm typecheck`, `pnpm test`, ESLint, and the full Playwright suite (`--workers=2`).
- Re-screenshot the changed screens. Ask the reviewer that raised each finding to confirm it's fixed, or say what is still off.
- Finish with a before/after summary per change and the test results. Don't merge or deploy without asking.
