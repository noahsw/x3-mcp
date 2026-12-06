# x3-mcp

A personal, remote [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server for querying and analyzing your **X3 Force** workout history from Gemini (Web/Mobile App, CLI, or Antigravity), designed to stay comfortably within **Vercel Hobby** + **Upstash Redis Free** limits.

## Features

- **Incremental X3 Force Cloud Sync (`sync.jbcapp.com`):** Checks table hashes via `/get-hashes-v2` (~100ms) and cursor-paginates only new changes via `/get-changes`, stripping raw sensor streams while preserving rep-by-rep peak force, force scores, band stacks, TUT, notes, and heart-rate summaries.
- **Automatic Auth0 Token Refresh:** Persists refreshed `access_token` and rotated `refresh_token` values in Upstash Redis.
- **Built-in Single-User OAuth 2.1 + PKCE + Dynamic Client Registration:** Works out-of-the-box with Gemini Web App Connected Services (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/oauth/register`, `/oauth/authorize`, `/oauth/token`), plus direct `Authorization: Bearer <MCP_API_KEY>` support for CLI/curl.
- **8 Analytics Tools:**
  - `get_overview` — date range, frequency, Push/Pull counts, and per-exercise PRs
  - `list_workouts` — filter by date range and workout type (includes per-exercise `effectiveForce`, `effectiveReps`, and exercise-level notes)
  - `get_workout_details` — full rep-by-rep peak force, mean force, concentric/eccentric split, fullness, and duration breakdown
  - `get_exercise_trends` — progression, early-vs-recent comparison, band breakdown, and PRs
  - `get_strength_index` — continuous cross-band Asymmetric Trimmed Strength Handicap (best 3 of last 6 sets vs. max(90d, 6 prior sets) baseline) with capped partial-rep credit (`effectiveReps`), `bandReadiness` step-up status, 40Hz rep-curve physics, and notes in `handicapBreakdown`
  - `get_muscle_strength` — Fitbod-style roll-up of trimmed handicap scores into 8 muscle groups (excluding Front Squat), Push / Pull / Legs category scores, Overall X3 Strength Score, and Split Squat L/R symmetry
  - `compare_periods` — side-by-side comparison of two date ranges with median & per-band median `effectiveForce`
  - `sync_workouts` — manual immediate sync

## Local Testing

```bash
npm install
npm run extract-tokens   # reads captures/*.har -> .env.local (gitignored)
npm run test:sync        # syncs full workout history into local cache (or Upstash if configured)
npm run test:mcp         # tests OAuth 2.1 + PKCE + all MCP tools
npm run dev              # runs locally on http://localhost:3456
```

## Deploying to Vercel (Hobby Free Tier)

1. **Link & create the Vercel project:**
   ```bash
   npx vercel login
   npx vercel link
   ```

2. **Add Upstash Redis (Free tier via Vercel Marketplace):**
   ```bash
   npx vercel install upstash
   ```
   Choose the free plan and link it to this project. This automatically injects `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.

3. **Set your environment variables on Vercel (Production):**
   Copy the values from your local `.env.local` (or choose your own memorable `MCP_PASSPHRASE`):
   ```bash
   npx vercel env add X3_ACCESS_TOKEN production
   npx vercel env add X3_REFRESH_TOKEN production
   npx vercel env add MCP_API_KEY production
   npx vercel env add MCP_PASSPHRASE production
   ```

4. **Pre-seed Upstash Redis from your Mac (10-second initial backfill):**
   ```bash
   npx vercel env pull .env.local --yes
   npm run test:sync
   ```
   *(After the initial backfill, every future workout syncs incrementally in <500ms directly on Vercel.)*

5. **Deploy to production:**
   ```bash
   npx vercel --prod
   ```

6. **Connect in Gemini Web App:**
   - Open Gemini in your browser → **Settings / Customization → Connected Services → + Custom**.
   - Enter your MCP URL: `https://<your-project>.vercel.app/mcp`
   - When redirected to the **Connect X3 Force MCP** screen, enter your `MCP_PASSPHRASE` and click **Approve & Connect**.

7. **Clean up sensitive captures:**
   Once deployed and verified, delete `captures/` so your Proxyman HAR files (which contain your login credentials) don't stay on disk.
