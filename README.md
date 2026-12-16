# x3-mcp

A personal, remote [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server that connects your **X3 Force** workout history to AI assistants (Gemini Web/Mobile App, Gemini CLI, Claude, Antigravity, etc.).

Built with **Hono** + **Upstash Redis** to run completely free within **Vercel Hobby** and **Upstash Free** limits—with 40 Hz force-curve physics, cross-band strength scoring, Fitbod-style muscle group roll-ups, OAuth 2.1 authentication, and non-destructive cloud sync.

---

## MCP Tools at a Glance

| Tool | Best For | What It Returns |
|---|---|---|
| `get_overview` | Big-picture summary | Date range, total workouts, weekly frequency, Push/Pull counts, and per-exercise PRs |
| `get_muscle_strength` | Fitbod-style scorecard | **Overall X3 Strength Score**, **Push / Pull / Legs**, **8 muscle groups**, **Split Squat L vs. R symmetry**, and per-lift `bandReadiness` |
| `get_strength_index` | Lift-by-lift deep dive | Chronological set-by-set `effectiveForce`, rolling Strength Handicap, `handicapBreakdown` (`kept` / `droppedHigh` / `droppedLow`), tempo split, curve fullness, and `byBand` breakdown |
| `list_workouts` | Daily coaching & frequency analysis | Workouts filtered by date/type, including per-exercise `effectiveForce`, `effectiveReps`, `fullReps`, `partialReps`, and exercise-level notes |
| `get_workout_details` | Rep-by-rep fatigue inspection | Full rep-by-rep `peakForce`, `meanForce`, `concentricSec`, `eccentricSec`, `forceFullness`, `timeAbove80PctPeakSec`, and `isFullRep` for one workout |
| `get_exercise_trends` | Historical lift trends | PRs, early-vs-recent averages, band breakdown, and full set history for one lift (a name matching several, like `press`, returns the candidates instead of mixing them) |
| `compare_periods` | Month-to-month / block comparisons | Side-by-side frequency, volume, and **median + per-band median** `effectiveForce` deltas across two date ranges |
| `sync_workouts` | Manual refresh | Forces an immediate incremental sync with the X3 Force cloud (normally runs automatically every 2 minutes) |

---

## How the Strength Scoring & Physics Work

Measuring real strength gains on resistance bands is tricky: you switch bands (or stack bands), switch between Original and ParaForce bands, change rep cadence (e.g., 3s/3s vs. 2.5s/2.5s), push into X3 diminishing-range partial reps, and occasionally change exercise mechanics (like adding a squat belt or wrist straps).

Because the **X3 Force bar records actual load-cell force (`lbs`) at ~40 Hz**, `x3-mcp` extracts compact physics metrics from every rep during sync (then discards the giant raw sensor arrays so Redis stays tiny) and builds a transparent, band-continuous strength model.

### 1. 40 Hz Rep-Curve Physics (Extracted per Rep & Set)

For every set, `x3-mcp` computes:

- **`top5AvgPeakForce`**: Average peak force (`lbs`) of your 5 strongest reps in the set. Immune to both a single-rep sensor spike *and* lower-force end-of-set partial reps.
- **Full Reps vs. Diminishing-Range Partials (`fullReps` / `partialReps`)**: Any rep reaching **≥ 85% of `top5AvgPeakForce`** counts as a **full rep** (`isFullRep: true`); lower-force reps at the end of a set are tracked separately as **partial reps**. This prevents grinding out extra X3 failure partials from dragging down your average force.
- **`fullRepAvgMeanForce` (Tempo-Independent Force)**: Average `lbs` held across the entire 40 Hz curve of each full rep (literally *impulse ÷ rep duration*). Unlike `totalForceScore`, changing cadence from 3s/3s to 2.5s/2.5s does not artificially lower `meanForce`.
- **Concentric vs. Eccentric Cadence (`avgConcentricSec`, `avgEccentricSec`)**: Uses the bar's `apexIndex` (the exact sample where peak force occurs) relative to rep length to measure true up-phase vs. down-phase timing.
- **Curve Control (`forceFullness` & `timeAbove80PctPeakSec`)**: `forceFullness = meanForce / peakForce` (0–1) and seconds spent ≥ 80% of peak force distinguish controlled muscular tension from brief ballistic lockout spikes.

---

### 2. Cross-Band Effective Force (`effectiveForce`)

To compare workouts seamlessly across band upgrades and Original → ParaForce transitions without resetting your score to zero every time you change bands:

```text
workingForce   = 0.40 * top5AvgPeakForce + 0.60 * fullRepAvgMeanForce
effectiveReps  = fullReps + 0.35 * min(partialReps, 6)
effectiveForce = workingForce * (effectiveReps ** 0.30)
```

**Why each term is shaped this way:**
- **`40% peak + 60% mean` (`workingForce`)**: Original bands spike sharply at lockout while ParaForce bands hold flatter tension through the rep. Weighting 60% toward whole-rep `meanForce` smooths out Original → ParaForce switches and reduces lockout-height jitter while still rewarding peak force.
- **Capped partial-rep credit (`0.35 * min(partialReps, 6)`)**: Under the X3 protocol, pushing into diminishing-range partials at failure is real work—giving 0.35× credit capped at 6 partials rewards true failure sets (up to ~+4%) without letting sloppy half-rep marathons game the score.
- **Sub-linear rep exponent (`effectiveReps ** 0.30`)**: Standard barbell 1RM formulas (like Epley) are linear and over-reward 35–40 rep sets on light bands, while flat exponents (like `0.12`) make stepping up a band look like an artificial +25–30% strength surge overnight. Empirically, `0.30` hits the sweet spot for X3's 12–40 rep range:
  - Going from **20 → 25 full reps** on the same band is a clean **`+6.9%`** gain.
  - Heavier bands still consistently outscore 35–40 rep light-band sets (zero inversions), without huge artificial jumps when upgrading bands.

---

### 3. Asymmetric Trimmed "Strength Handicap" & Rolling Baseline

Instead of a raw average of your last few workouts (where one tired day drags down your score, or one sensor glitch inflates it), `x3-mcp` uses a **golf-handicap + Olympic-trim** model:

1. **Current Capability (Last 6 Sets):**
   - Sort your last up-to-6 sets of an exercise from highest to lowest `effectiveForce`.
   - **High-side anomaly guard ("prove it twice"):** If `#1` exceeds `#2` by **> 15%**, drop `#1` as an unconfirmed spike (e.g., load-cell glitch, mislogged band, or short band wrap). Once you hit a new level **twice**, it confirms automatically.
   - **Low-side golf trim:** Drop the bottom half (tired days, poor sleep, deloads, minor tweaks) and average the remaining **top 3 sets**.
   - Every response includes `handicapBreakdown` (`kept`, `droppedHigh`, `droppedLow`) so you can see exactly which sets counted.
2. **Symmetric Rolling Baseline (`100` = Your Baseline):**
   - Compares your current handicap against a **rolling lookback window** of **`max(baselineWindowDays, at least 6 prior sets)`** (default `90` days, configurable to e.g. `180` days; capped at `2×` window for backfill across lighter training months or travel).
   - Applies the **exact same best-3-of-6 trimmed handicap** to **every run of 6 consecutive sets** in the baseline window and averages those scores, so steady-state stays centered at **`100.0`** (`> 100` = genuinely stronger than your prior 3-month capability).
   - **Why a sliding average instead of one best-3 over the whole window?** At 2–3 sessions per lift per week, a 90-day window holds ~30 sets. The best 3 of 30 is a much higher bar than the best 3 of your last 6, so the index would read ~97 (or ~95 with noisier sets) even when nothing changed, and a real +10% gain over 3 months would show as ~100. Averaging equal-size 6-set windows makes the baseline the expected value of the current estimator while still using every set in the window.
   - In `get_strength_index` set-by-set output, each set's `rollingStrengthIndex` is the index **as it stood right after that set** (the last point equals the headline value), so you can chart how your index evolved.
   - **`rollingDeltaPct`** sits next to every `rollingStrengthIndex` (and every `get_muscle_strength` score: `overall` and `categories.Push`/`Pull`/`Legs` are `{ score, rollingDeltaPct }` objects, and each muscle, contributor and exercise carries `rollingDeltaPct`): the same number as a signed percent, `rollingStrengthIndex − 100` (`113.2` → `+13.2`, `89.8` → `−10.2`). Quote the percent in text ("+13.2% vs. baseline"); chart the base-100 index or raw `effectiveForce`.
   - **Was today an off day? (`vsTypicalSetPct`):** The trend index deliberately ignores single off days, so each set also gets `vsTypicalSetPct` = (`effectiveForce` ÷ `typicalEffectiveForce` − 1) × 100, a signed percent where `typicalEffectiveForce` is the **median** `effectiveForce` of the sets *before* it over the same lookback as the baseline. `0` = a normal day, `−5` = 5% below usual, `+3` = a strong day. The set never counts toward its own reference, the median keeps one glitch or sick day from shifting "normal", and both fields are `null` until there are at least 3 prior sets. The same per-set values appear on every exercise in `list_workouts` and `get_workout_details`, alongside **`workoutVsTypicalPct`**: the median `vsTypicalSetPct` across that workout's lifts (`null` with fewer than 2). Use it to judge the day: sleep, recovery or illness move every lift together, while one lift on its own swings a few percent from noise alone. In simulation with ±6% day-to-day noise and no real change, a single lift tops +5% about 9% of the time and at least one of four lifts does on about a third of workouts, but the four-lift median exceeds +5% only 0.6% of the time. These are signed deltas for text recaps ("+17.5% vs. typical"); for progress charts use `rollingStrengthIndex` or `effectiveForce`.
   - **Why rolling instead of Day 1?** If you change how you perform a lift (e.g., switching from hand-held calf raises to a squat belt, changing tricep press grip/angle, or adding deadlift straps), older mechanics naturally age out instead of distorting your score forever.
3. **Exercise Notes vs. Workout Notes:**
   - Because the trimmed handicap already filters out off-days automatically, `excludeNotedSets` defaults to **`false`**.
   - Even when set to `true`, only sets with an **exercise-specific note** (`exerciseNote`) are excluded—never an entire workout—so a note about one injured lift never discards unrelated healthy lifts from the same session. Both `exerciseNote` and `workoutNote` are surfaced for context.

---

### 4. Fitbod-Style Muscle Groups & Overall Strength Score (`get_muscle_strength`)

Each active lift's rolling Strength Index rolls up into 8 muscle groups → **Push / Pull / Legs** → one **Overall X3 Strength Score** (automatically renormalizing weights if an exercise has no logged sets):

| Category | Muscle Group | Contributing Lifts & Weights |
|---|---|---|
| **Push** | **Chest** | Chest Press (100%) |
| **Push** | **Triceps** | Tricep Press (70%), Chest Press (20%), Overhead Press (10%) |
| **Push** | **Shoulders** | Overhead Press (75%), Chest Press (25%) |
| **Pull** | **Back** | Bentover Row (65%), Deadlift (35%) |
| **Pull** | **Biceps** | Bicep Curl (75%), Bentover Row (25%) |
| **Legs** | **Quads** | Split Squat (L) (50%), Split Squat (R) (50%) *(Front Squat excluded by default)* |
| **Legs** | **Posterior Chain** | Deadlift (70%), Split Squat (L) (15%), Split Squat (R) (15%) |
| **Legs** | **Calves** | Calf Raise (100%) |

- **Category Scores (`categories.Push` / `Pull` / `Legs`):** Average of the active muscle groups in each category, as `{ score, rollingDeltaPct }` (`score` is `null` if no lift in the category has data).
- **Overall X3 Strength Score (`overall`):** Average of Push, Pull, and Legs, as `{ score, rollingDeltaPct }` (`score` `100` = rolling baseline; `rollingDeltaPct` is the same as a signed percent).
- **Split Squat Symmetry:** Compares current `effectiveForce` of `Split Squat (L)` vs. `Split Squat (R)` (`leftVsRightDiffPct` and `strongerSide`).

*(Want to include Front Squat or customize weights? Edit `X3_MUSCLE_MAP` in `src/analytics.ts`.)* The map matches lifts by name, so if X3 renames a lift it would silently drop out of every score; instead, `get_muscle_strength` lists it in `unmappedExercises` (and the pattern that no longer matches in `unmatchedPatterns`) with a `mappingWarning`.

---

### 5. Band Progression Readiness (`bandReadiness`)

Computed per exercise from your latest up-to-3 sets on the current band:

| Status | Rule | Meaning |
|---|---|---|
| `ready_to_step_up` | ≥ 2 of last 3 same-band sets hit **≥ 28 full reps** | Confirmed capacity—ready to move up or stack a band |
| `in_range` | Recent same-band average is **15–27 full reps** (or only 1 set ≥ 28 so far) | Productive hypertrophy/strength zone |
| `heavy_build` | Recent same-band average is **< 15 full reps** | Building capacity on a heavier band |

---

### 6. Period Comparisons & Local Timezone Dates

- **`compare_periods` Medians:** Alongside averages, `compare_periods` computes **`medianEffectiveForce`** overall and **per exact band (`byBand`)**, so small-sample monthly comparisons (3–8 sets/month) aren't skewed by a single bad day or mid-month band upgrade.
- **Local Timezone (`USER_TIMEZONE`):** Workout and exercise `date` values (`YYYY-MM-DD`) are formatted in `USER_TIMEZONE` (defaults to `America/Los_Angeles`, automatically handling DST). This ensures afternoon/evening workouts stay on the correct calendar day instead of rolling over to tomorrow in UTC—especially helpful if you cross-reference X3 sessions with WHOOP, Oura, or Apple Health.

---

## Security, Respectful API Usage & Non-Destructive Sync

- **Respectful, Minimal-Load X3 API Usage:**
  - **Strictly read-only & single-user:** Uses your own authenticated session to read only your own workout history (`/get-hashes-v2` and `/get-changes`)—it never writes, mutates, or deletes anything on X3's servers, and is designed as a personal instance (not a multi-user scraper or shared service).
  - **Hash-first caching with cooldown:** Checks a tiny (~400-byte) `/get-hashes-v2` fingerprint at most once every **2 minutes** (`AUTO_CHECK_COOLDOWN_MS`), and **only on-demand** when you ask a question—no background polling loops. If hashes haven't changed, **zero** workout data is fetched and all queries run directly against your Upstash Redis cache. A tool call waits up to **2.5 s** for that check. If it shows new data (e.g. yesterday's workout on the first call of the morning), the call waits for the sync to bring it in, so the answer includes it; if X3 is too slow to even answer the check, the call answers from the cache (`syncStatus.refreshingInBackground: true`) while the sync finishes after the response. For jobs where complete data matters more than speed (e.g. a scheduled morning briefing), call **`sync_workouts`** first: it waits for the full sync (including one already running in the background) and returns `upToDate: true` only when everything is in. Only a first-ever sync with an empty cache makes a call wait. The sync's time budget is a hard wall-clock limit: each X3 request's timeout is capped to the budget left, and a page cut off by it is simply retried next time.
  - **Incremental cursor sync, strictly sequential:** After a one-time initial backfill (~10–15 sequential pages), syncing a newly completed workout only pulls the 1–2 delta records since your saved cursor—essentially the same minimal footprint as opening the X3 Force app on your phone. Requests are strictly sequential (never parallel fan-out): a Redis lock ensures only one sync runs at a time even when an assistant fires several tool calls in parallel, and another lock serializes Auth0 token refreshes so a rotating refresh token is never exchanged twice.
- **Non-Destructive Cloud Sync (`src/x3-sync.ts`):**
  - Strictly **merge-only** (`HSET` per record ID; never wipes Redis hashes). Each sync page is written in one pipelined Upstash request (split only past ~512 KB).
  - **Compact responses:** tool results are unindented JSON, 25–40% fewer tokens than indented.
  - **10s HTTP timeout + graceful fallback:** If `sync.jbcapp.com` is down or hangs, queries immediately serve your cached Upstash Redis history.
  - **Strict response validation:** Rejects `5xx`, empty `{}`, or malformed upstream payloads before touching Redis or sync cursors.
  - **Mass-delete circuit breaker:** Automatically blocks delete tombstones if an upstream glitch attempts to delete **> 3 existing cached workouts** or **> 15 existing exercises** in one sync. Blocked deletes aren't dropped: they're saved as *pending deletes* (the records stay cached), every tool response reports them under `syncStatus.pendingDeletes`, and you decide with `list_blocked_deletes` and `resolve_blocked_deletes` (`apply` if you really deleted those workouts in the X3 app, `keep` if it was a glitch). A pending delete clears itself if X3 later sends the record again or deletes it within the limit.
  - **No-downgrade guard:** Prevents a corrupt `0`-rep cloud payload from overwriting an existing cached exercise with recorded reps.
- **Security Hardening (`src/oauth.ts`, `src/store.ts`, `server.ts`):**
  - Built-in single-user **OAuth 2.1 + PKCE S256 + Dynamic Client Registration** (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/oauth/register`, `/oauth/authorize`, `/oauth/token`), plus direct `Authorization: Bearer <MCP_API_KEY>` support.
  - Timing-safe secret checks, CSRF cookie + `Origin` checks, strict `client_id` and redirect URI validation (`https://`, or `http://` on `127.0.0.1`, `[::1]` or `localhost` on any port for native and CLI clients), a single fixed `workouts:read` scope (a requested scope is never echoed into tokens), refresh tokens bound to the client they were issued to (a registration lives as long as its newest refresh token, so a connected client never expires out from under you, even with `MCP_DISABLE_DCR`), secret comparisons that don't leak the passphrase's length, atomic single-use auth codes & refresh token rotation (a replayed refresh token is rejected without revoking the rest of the session), Redis rate limiting per client IP (taken from forwarding headers only when a trusted proxy sets them: Vercel's edge, or your own proxy with `MCP_TRUST_PROXY=true`) plus global caps: after 20 wrong passphrases in an hour from any mix of IPs, `/oauth/authorize` locks for the rest of that hour (even the right passphrase is refused, so the lock can't be used to confirm a guess; already-connected clients and `MCP_API_KEY` keep working). OAuth tokens are signed with `MCP_API_KEY` only, never the passphrase, so a token can't be used to guess a short passphrase offline (a deployment with only `MCP_PASSPHRASE` set refuses OAuth until `MCP_API_KEY` is added). Authentication fails closed: a deployment missing its secrets rejects every request rather than serving data, and the only way to run without auth is setting `MCP_ALLOW_UNAUTHENTICATED=true` explicitly. Optional `MCP_DISABLE_DCR=true` to freeze client registration once connected, and `npm run revoke-tokens` to revoke every issued OAuth token at once (see [Revoking Access & Rotating Keys](#revoking-access--rotating-keys)).
  - Upstream X3 Auth0 tokens (`x3:auth`) are encrypted at rest in Redis with **AES-256-GCM** (HKDF key derived from a dedicated `X3_TOKEN_ENCRYPTION_KEY`, independent of `MCP_API_KEY`) and auto-refresh on demand whenever the 30-day access token nears expiry.
  - All Redis keys are namespaced under `x3:*`, so this server can safely share a free Upstash Redis database alongside other personal MCP servers.

---

## Getting Started (For Any X3 Force User)

### 1. Capture Your Initial X3 Force Auth0 Tokens

X3 Force does not publish a public developer API, so you pull your initial Auth0 `access_token` and `refresh_token` once from your own login session:

1. Install [Proxyman](https://proxyman.io) on macOS and enable SSL Proxying for your iPhone/Android device.
2. Enable SSL Proxying on `auth.jaquishbiomedical.com`, then log out and back into the **X3 Force** app.
3. Export the `auth.jaquishbiomedical.com` requests as a HAR file into `captures/` (gitignored).
4. Extract tokens and generate local MCP secrets:
   ```bash
   npm install
   npm run extract-tokens   # writes gitignored .env.local (mode 600)
   ```
5. Delete `captures/` as soon as you're done (the HAR contains your login password).

### 2. Run Locally & Verify Tests

```bash
npm run typecheck        # TypeScript strict check
npm test                 # 89 unit tests (physics, analytics, baseline centering, workout vs. typical, security, auth hardening, OAuth details, tool inputs, Upstash writes, sync safety, sync latency, concurrency, key rotation)
npm run test:sync        # syncs full workout history into .local-cache (or Upstash if configured)
npm run test:mcp         # end-to-end OAuth 2.1 + PKCE + MCP smoke test
npm run dev              # runs local server on http://localhost:3456
```

### 3. Deploy to Vercel (Hobby Free Tier)

1. **Link a Vercel project:**
   ```bash
   npx vercel login
   npx vercel link
   ```

2. **Attach Upstash Redis (Free tier):**
   - New store: `npx vercel install upstash`
   - Or reuse an existing Upstash store (all keys are safely prefixed with `x3:`):
     ```bash
     npx vercel storage list
     npx vercel storage connect <store-name> -e production --yes
     ```

3. **Set environment variables on Vercel Production** (values generated in `.env.local`; set your own `USER_TIMEZONE` if not in Pacific time):
   ```bash
   npx vercel env add X3_ACCESS_TOKEN production --sensitive
   npx vercel env add X3_REFRESH_TOKEN production --sensitive
   npx vercel env add MCP_API_KEY production --sensitive              # required: random, e.g. openssl rand -hex 32
   npx vercel env add X3_TOKEN_ENCRYPTION_KEY production --sensitive
   npx vercel env add MCP_PASSPHRASE production --sensitive
   npx vercel env add USER_TIMEZONE production   # e.g. America/New_York (default: America/Los_Angeles)
   ```

4. **Deploy to production:**
   ```bash
   npx vercel --prod
   ```
   On the first query (or by calling `sync_workouts`), your full X3 Force workout history backfills into Upstash Redis in ~6–8 seconds. Every subsequent workout syncs incrementally in ~300–500ms.

5. **Connect in Gemini Web App (or any Streamable HTTP MCP client):**
   - In Gemini Web App: **Settings / Customization → Connected Services → + Custom**.
   - Enter `https://<your-project>.vercel.app/mcp`.
   - When the **Connect X3 Force MCP** approval page opens, enter your `MCP_PASSPHRASE` and click **Approve & Connect**.
   - *(Optional)* Once connected, set `MCP_DISABLE_DCR=true` in Vercel Production env vars to lock down `/oauth/register`.
   - *(Optional)* Connect GitHub auto-deploys with `npx vercel git connect`.

### 4. Revoking Access & Rotating Keys

Three secrets, each with one job, so you can revoke one without breaking the others:

| Secret | Protects | To revoke / rotate |
|---|---|---|
| OAuth tokens (Gemini etc.) | MCP access via the passphrase flow | `npm run revoke-tokens` (no redeploy) |
| `MCP_API_KEY` | Static `Bearer` access + OAuth token signing | Set a new value and redeploy (also revokes all OAuth tokens) |
| `X3_TOKEN_ENCRYPTION_KEY` | X3 Auth0 tokens stored in Redis | **Don't rotate it.** If it changes, the stored X3 tokens can't be read and you must re-capture them |

- **Revoke every connected client** (lost device, leaked token, suspicious activity):
  ```bash
  npx vercel env pull .env.local --yes
  npm run revoke-tokens
  ```
  Every issued OAuth access and refresh token stops working immediately; reconnect in Gemini with your `MCP_PASSPHRASE`. Changing `MCP_PASSPHRASE` alone does **not** revoke existing tokens, so run this too if the passphrase leaked.
- **Rotate `MCP_API_KEY`** if the API key itself leaked. This is safe because the X3 tokens no longer depend on it.
- **Upgrading an existing deployment:** add `X3_TOKEN_ENCRYPTION_KEY` (any random 32-byte hex, e.g. `openssl rand -hex 32`) and redeploy **before** rotating `MCP_API_KEY`. The first tool call after the redeploy re-encrypts the stored X3 tokens under the new key, and only after that is rotating `MCP_API_KEY` safe. If the stored tokens ever can't be decrypted, the server stops with an explicit error rather than silently falling back to the (likely stale) `X3_REFRESH_TOKEN` env var.

### 5. Optional Customizations

- **Timezone:** Set `USER_TIMEZONE` (any IANA zone like `America/Chicago`, `Europe/London`).
- **Muscle Mapping:** Edit `X3_MUSCLE_MAP` in `src/analytics.ts` to adjust muscle weights or include Front Squat.
- **Swapped-Slot Data Fixes:** If you ever accidentally log two lifts under swapped exercise slots in the X3 app (e.g., Split Squat L and R), add the exercise ID pair to `SWAPPED_EXERCISE_PAIRS` in `src/analytics.ts`—corrections are applied at read time so they survive future resyncs.

### 6. X3 API Changes

X3 has no public API. This server reads your data through the same private backend the iOS app uses (`sync.jbcapp.com`, Auth0 at `auth.jaquishbiomedical.com`) and identifies itself as the app. Jaquish Biomedical doesn't document or support that use; check their terms before relying on it.

An app update can change what the backend accepts. When that happens, sync errors end with *"The private X3 API may have changed after an app update"* and tools keep answering from the cache. To fix it without a code change, capture a fresh HAR from the current app (see step 1) and set:

- `X3_USER_AGENT`: the app's `User-Agent` header (default `X3F/252 CFNetwork/3896.200.61 Darwin/27.2.0`).
- `X3_AUTH0_CLIENT_ID`: the `client_id` in the app's Auth0 token request.

If the request or response format itself changed, the parsing in `src/x3-sync.ts` needs updating.
