# UI/UX review, November 2026: judged shortlist

Five independent reviewers ran on Opus at high effort, each with one skill:

| Reviewer | Skill |
|---|---|
| A | impeccable |
| B | hallmark |
| C | design-taste-frontend |
| D | web-design-guidelines |
| E | accessibility |

They reviewed 70 screenshots of a running practice event, at phone and 1080p sizes in both themes, plus the live app and the source. They raised 72 findings in total. This is the judge's merge: duplicates combined, the most consequential claims checked against the code, conflicts resolved, and a shortlist of 10 changes.

**Status:** all 10 changes are implemented on the `feat/ui-audit` branch, one commit each, with tests at phone and laptop sizes. Change 4 went further than proposed: at the owner's request, the interface accent is now a deep teal, and red appears only in the EcoTech logo and wordmark in the header.

## Claims checked against the code

- **Cancel on "Re-centre the band before reopening?" still reopens the stock** (`ControlPanel.tsx:271`: the answer of `window.confirm` becomes the re-centre flag). Confirmed by A, C and E.
- **When the live connection drops, the market, portfolio and news stop refreshing.** Only standings and price history poll (`queries.ts:27,36`). D is right. A's "falls back to 10 s polling" misread the price-history poll.
- **Pressing "d" anywhere outside a text field flips the theme** (`theme-provider.tsx:155`). This fails WCAG 2.1.4.
- **The laptop rules sheet stops at 90% height** (`HowItWorks.tsx:59`), cutting off the last section.
- **The host console on phones has no grid column template below 1024 px** (`HostApp.tsx:93`). That matches A's measured sideways scroll.

## Shortlist (10 changes, in priority order)

Each change below is one merge.

### 1. Host: make Reopen and Halt safe (S). From A-2, C-1, E-4 and A-13.

- **Problem:** Cancel on the reopen prompt still reopens a halted stock. All seven Halt buttons have the same accessible name, "Halt". Routine Pause looks as weighty as the irreversible Go live.
- **Change:**
  - A dialog with **Re-centre band and reopen**, **Reopen with band ₹488–₹732**, and **Cancel**. Cancel and Escape do nothing.
  - Buttons named "Halt AIRCO" and "Reopen CHIPS".
  - Pause and Resume use the default variant. Go live gets its own row, with "Wipes practice trades" beside it.

### 2. Order ticket: state first, steady, and the action in reach (M). From A-1, C-4, D-1, D-2, D-7, E-2, A-6, D-10 and E-7.

- **Halt or pause notice:** it moves to the top of the ticket, with a Halted badge by the ticker. Inputs stay live so estimates keep working; you approved that. The halt text stops blaming the host: "CHIPS is halted. Trading resumes when the host reopens it."
- **Steady estimate:** the estimate keeps the previous figure, dimmed and marked "Updating…", with a fixed height. The Buy button no longer jumps, and a figure for the wrong quantity is never shown as current.
- **Phone:** the Buy/Sell button, its notice and a "You pay" line sit in a sticky footer, so they never fall below the fold.
- **Stale errors:** an old "Rejected: …" clears as soon as the ticket changes.
- **Disabled button:** it uses `aria-disabled`, so it stays focusable and its reason is read aloud. Shares gets `aria-invalid` and is linked to the refusal, and one live region announces gate and refusal changes.
- **Order types:** they become a real radio group (arrow keys, one Tab stop). A greyed-out type says why, for example "Short opens once you've sold all 300 OILCO".

### 3. Stale data after a disconnect (S). From D-3, A-9 and E-10.

- **Problem:** prices freeze silently when the connection drops.
- **Change:** while the connection is down, the market, portfolio and news refresh every 5 s. After 2 s offline, a warning badge in the header reads "Reconnecting… prices may be a few seconds old" and is announced once. The pulse respects reduced motion.

### 4. Give red one job, and fix contrast (M). From B-1, A-4, D-6, E-6, E-9 and C-15.

- **Problem:** brand red currently means focus, error, unread, selection, rank 1 and decoration, in an app where red means loss.
- **Change:**
  - A neutral focus ring.
  - Muted step discs and bullets in the rules.
  - Rank 1 on the projector in foreground colour.
  - A non-red attention style for "New" news and selection.
  - New `--destructive-text` and `--warning-text` tokens. Halted, Margin close-out and paused currently measure 3.9–4.4:1 and need 4.5:1.
  - Input borders reaching 3:1.
- **Needs your sign-off:** this changes the EcoTech colour roles in `docs/branding.md`.

### 5. Announce what matters, and stop announcing noise (M). From E-1, E-3, E-5, A-5, C-8 and D-8.

- **Team side:**
  - The news feed stops re-reading relative times and live prices. Each new story is announced once.
  - The round clock becomes a timer that announces pause, resume, end, and the 5- and 1-minute marks.
  - A team's own margin close-out gets a persistent banner, not a 4-second toast.
- **Host side:**
  - An alert strip on every tab: "Short Squeeze is below margin (0.94×). The close-out waits for CHIPS to reopen. View in Monitor."
  - Monitor states describe what is actually happening. "Being liquidated" is wrong while a halt is blocking the close-out.

### 6. One vocabulary, one number style (M). From C-2, C-3, C-5, C-6, C-7, C-10, C-13, D-13 and A-14.

- **Score:** "Score" everywhere, with one shared definition. Monitor's "Value" column and the projector's leaderboard follow suit. "Equity at mid-price" becomes "Equity at market price (not your score)".
- **Phone status line:** fits at 412 px ("Practice · not scored"), and the clock gets a "left" label.
- **Cash label:** "Cash" becomes "Available" in the phone strip, so it matches the laptop header.
- **Rejections:** one word, "Rejected", everywhere. The host feed shows short third-person reasons.
- **Refusal messages** are rewritten (engine and server, test-first):
  - grouped numbers
  - the round's real band
  - "×" where the rules say ×
  - no float artefacts such as "7.000000000000001%"
  - the configured order interval
- **Number style:** whole rupees for summaries and paise for fills. A true minus sign (−). Grouped share counts.
- **Separators:** " · " instead of em dashes in metadata.

### 7. Keyboard trading on the laptop (S). From D-4, D-9, E-8, E-11 and A-15.

- Enter in Shares places the order (the existing guards still apply).
- Choosing a stock moves focus to Shares (desktop only).
- After a fill, focus returns to the stock's row.
- The "d" theme shortcut is removed.
- After the quick start closes, focus lands on the page.
- The headers stop CSS-hiding duplicate logos and labels; they pick one per breakpoint instead.

### 8. News desk: show consequences before publishing (M). From A-3 (also on your earlier roadmap).

- "Teams will see chips for: OILCO, AIRCO", plus a warning when a moved stock isn't named in the story.
- "Crosses CHIPS's ±20% band: it will halt".
- The publish confirm lists the price moves.
- All of this is host-only: impacts never reach teams or the projector.

### 9. Host console that survives a reload (M). From A-8, A-10, B-11, B-12, B-13 and B-14.

- The open event and tab live in the URL, so a refresh mid-round returns to the same place.
- The events list is grouped: Running, then Setting up, then Closed (collapsed).
- Practice is neutral and paused is amber; today it's the other way round.
- Rows get a visible focus ring.
- The create form gets a two-column layout.
- No sideways scroll on phones.

### 10. Phone and venue legibility (M). From B-2, D-5, D-11, A-7, C-14, A-11, C-9, B-9, A-12 and B-15.

- **Rules sheet:** full height on laptops (a real bug).
- **Tap targets:** 44 px for header actions, news chips, quick sizes and sheet close. Sign out asks for confirmation during a running round.
- **Market list:** a holding gets its own line in gain or loss colour. Sector bands appear only when a sector has more than one stock.
- **Portfolio:** shows the average price paid next to the current price.
- **Projector:**
  - the room code is large enough to read from the back of the room
  - audience text is at least 2.6vh
  - halts appear as filled badges
  - earlier headlines wrap instead of truncating
  - Full screen is hidden while in full screen

## Deferred (worth doing, not now)

- **Sign-in redesign** (B-3, B-4, B-5, B-6, C-11): bounded two-column layout, no watermark, product name, host sign-in as a link, a shorter tagline. It's polish for a screen seen once per device.
- **Projector market board as a ruled list** (B-10).
- **Quick start with live score and clock figures** (B-7), and a figures column in the rules (B-8).
- **Reduced motion:** a static flash, and calmer sheet and skeleton animation (D-14). **No theme flash on load,** with `theme-color` following the theme (D-15). **Text-spacing reflow at 320 px** (E-12).

## Rejected

- **A-14, part:** "drop the header score on wide desks because the left column repeats it". You asked for the score always in the header, and the left column is the breakdown. The label size and phone truncation parts are kept, in change 6.
- **A-5, part:** the legend "× = collateral cover; liquidation below 1.3×" misreads the metric. Headroom is actual ÷ required, so the threshold is 1.0×. The alert strip is kept, in change 5.
- **D-5, part:** moving Sign out into an overflow menu. A confirmation during a running round plus larger targets fixes the mis-tap with less hidden UI.
- **C-11, part:** hiding the tagline on phones with a CSS breakpoint. That breaks the no-CSS-hidden-duplicates rule; it's deferred with the sign-in redesign anyway.

## What each reviewer contributed

| Reviewer | Contribution |
|---|---|
| A (impeccable) | Broadest coverage: ticket state order, brand-red overload, news desk consequences, host reload, measured phone overflow |
| B (hallmark) | First-impression screens: the red-as-decoration diagnosis, the rules sheet bug, projector legibility, the events list |
| C (design-taste-frontend) | Copy and vocabulary: five names for the score, the engine's refusal register, the phone status truncation. Raised the reopen bug independently. |
| D (web-design-guidelines) | Live-measured interaction problems: estimate jumping, Buy below the fold, silent stale prices, no Enter to submit, the "d" shortcut |
| E (accessibility) | What axe misses: over- and under-announcing, translucent-tint contrast, focus loss after fills. Confirmed the reopen bug. |
