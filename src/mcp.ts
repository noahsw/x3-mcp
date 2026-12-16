import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { metric } from '@vercel/functions';
import { z } from 'zod';
import {
  buildExerciseTrends,
  buildMuscleStrength,
  buildOverview,
  buildStrengthIndex,
  comparePeriods,
  computeEffectiveForce,
  computeTypicalSetComparisons,
  workoutVsTypicalPct,
  filterByDateRange,
  loadDataset,
  normalizeQuery,
} from './analytics.js';
import { getStore } from './store.js';
import { ensureFreshData, listPendingDeletes, resolvePendingDeletes, syncWithX3 } from './x3-sync.js';

/**
 * A real calendar date in YYYY-MM-DD form: rejects 2026-02-31, unlike the regex alone. The
 * calendar check is a refine so the advertised JSON schema stays a plain string pattern
 * (no `format: date`, which some clients' function-calling schemas don't accept).
 */
const isoDate = () =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((d) => z.iso.date().safeParse(d).success, { message: 'Not a real calendar date (YYYY-MM-DD)' });

/** A reversed range would otherwise silently return nothing or skew per-week rates. */
function assertDateRange(startDate: string | undefined, endDate: string | undefined, what = 'startDate') {
  if (startDate && endDate && startDate > endDate) {
    throw new Error(`${what} ${startDate} is after its end date ${endDate}.`);
  }
}

function jsonResult(data: unknown) {
  return {
    // Compact: indentation is 25-40% of a response's size and costs tokens without helping the model.
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  };
}

async function runTool<T>(toolName: string, fn: () => Promise<T>) {
  const startedAt = performance.now();
  try {
    const data = await fn();
    metric('x3.mcp.tool_called', 1, { tool: toolName, outcome: 'success' });
    return jsonResult(data);
  } catch (err) {
    metric('x3.mcp.tool_called', 1, { tool: toolName, outcome: 'error' });
    const message = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: 'text' as const, text: `Error in ${toolName}: ${message}` }],
    };
  } finally {
    metric('x3.mcp.tool_duration_ms', performance.now() - startedAt, { tool: toolName });
  }
}

export function createX3McpServer(): McpServer {
  const server = new McpServer({
    name: 'x3-force-workouts',
    version: '1.0.0',
  });

  server.registerTool(
    'get_overview',
    {
      title: 'Get X3 Workout Overview',
      description:
        'Returns high-level summary statistics across all X3 Force workouts: date range, total workouts, workouts/week, Push vs. Pull counts, and per-exercise personal records (peak force, total force score) and latest performance.',
      inputSchema: {},
    },
    async () =>
      runTool('get_overview', async () => {
        const freshness = await ensureFreshData();
        const [dataset, meta] = await Promise.all([loadDataset(), getStore().getSyncMeta()]);
        return {
          ...buildOverview(dataset, meta.lastSyncedAt),
          syncStatus: freshness,
        };
      })
  );

  server.registerTool(
    'list_workouts',
    {
      title: 'List X3 Workouts',
      description:
        'Lists X3 Force workouts with optional date range and workout type filters (e.g. "Push Day", "Pull Day"). Each workout includes duration, heart-rate summary, workout note, total force score, and every exercise performed with band, reps, fullReps, partialReps, effectiveReps, peakForce, cross-band effectiveForce, totalForceScore, and exercise-level note (for catching pain/tweak flags in one call). Each exercise also has vsTypicalSetPct: the set\'s signed percent delta vs. the median of your prior sets of the lift (0 = a normal day, +17.5 = 17.5% above typical, -20.0 = 20% below; identical to get_strength_index). Each workout has workoutVsTypicalPct: the median vsTypicalSetPct across its lifts, the steadiest one-number answer to "was this a good or bad day?". A single lift swings a few percent from noise alone, so judge the day by workoutVsTypicalPct rather than by any one lift. In text, show these as signed percentages (e.g. "+17.5% vs. typical"); to chart progress over time use get_strength_index\'s base-100 rollingStrengthIndex or effectiveForce.',
      inputSchema: {
        startDate: isoDate()
          .optional()
          .describe('Inclusive start date in YYYY-MM-DD format'),
        endDate: isoDate()
          .optional()
          .describe('Inclusive end date in YYYY-MM-DD format'),
        workoutType: z
          .string()
          .optional()
          .describe('Optional filter by workout name (e.g., "Push Day", "Pull Day")'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe('Maximum number of workouts to return (default 20)'),
        order: z
          .enum(['desc', 'asc'])
          .default('desc')
          .describe('Sort order by date: "desc" (newest first) or "asc" (oldest first)'),
      },
    },
    async ({ startDate, endDate, workoutType, limit, order }) =>
      runTool('list_workouts', async () => {
        assertDateRange(startDate, endDate);
        const freshness = await ensureFreshData();
        const dataset = await loadDataset();
        let list = filterByDateRange(dataset.workouts, startDate, endDate);
        if (workoutType) {
          const q = normalizeQuery(workoutType);
          list = list.filter((w) => normalizeQuery(w.workoutName).includes(q));
        }
        if (order === 'asc') {
          list = list.slice().reverse();
        }
        const totalMatching = list.length;
        const page = list.slice(0, limit);
        const typical = computeTypicalSetComparisons(
          dataset,
          page.flatMap((w) => w.exercises.map((e) => e.id))
        );
        const sliced = page.map((w) => {
          const exercises = w.exercises
            .filter((e) => e.repCount > 0)
            .map((e) => {
              const ef = computeEffectiveForce(e);
              const t = typical.get(e.id);
              return {
                id: e.id,
                name: e.exerciseName,
                band: e.bandLabel,
                reps: e.repCount,
                fullReps: e.fullRepCount ?? e.repCount,
                partialReps: e.partialRepCount ?? 0,
                effectiveReps: ef.effectiveReps,
                peakForce: e.peakForce,
                effectiveForce: ef.effectiveForce,
                vsTypicalSetPct: t?.vsTypicalSetPct ?? null,
                typicalEffectiveForce: t?.typicalEffectiveForce ?? null,
                totalForceScore: e.totalForceScore,
                durationSec: e.durationSec,
                note: e.note || undefined,
                isInaccurate: e.isInaccurate || undefined,
              };
            });
          return {
            id: w.id,
            date: w.date,
            createdAt: w.createdAt,
            workoutName: w.workoutName,
            activeDurationSec: w.activeDurationSec,
            totalDurationSec: w.totalDurationSec,
            workoutTotalForceScore: w.workoutTotalForceScore,
            workoutMaxPeakForce: w.workoutMaxPeakForce,
            heartRate: w.heartRate,
            note: w.note || undefined,
            workoutVsTypicalPct: workoutVsTypicalPct(exercises.map((e) => e.vsTypicalSetPct)),
            exercises,
          };
        });

        return {
          totalMatching,
          returned: sliced.length,
          syncStatus: freshness,
          workouts: sliced,
        };
      })
  );

  server.registerTool(
    'get_workout_details',
    {
      title: 'Get Workout Details',
      description:
        'Returns full details for a single X3 Force workout by workoutId, including rep-by-rep peak force, force score, and rep duration for every exercise set so you can analyze fatigue drop-off and pacing. Also includes per-exercise vsTypicalSetPct and the workout-level workoutVsTypicalPct, signed percent deltas vs. typical where 0 = a normal day (see list_workouts).',
      inputSchema: {
        workoutId: z.string().min(1).describe('Workout UUID returned by list_workouts'),
      },
    },
    async ({ workoutId }) =>
      runTool('get_workout_details', async () => {
        await ensureFreshData();
        const dataset = await loadDataset();
        const workout = dataset.workoutsById[workoutId];
        if (!workout) {
          throw new Error(`Workout not found: ${workoutId}. Use an id from list_workouts.`);
        }
        const repsById = await getStore().getExerciseRepsByIds(workout.exercises.map((e) => e.id));
        const typical = computeTypicalSetComparisons(dataset, workout.exercises.map((e) => e.id));
        const exercises = workout.exercises.map((e) => ({
          ...e,
          vsTypicalSetPct: typical.get(e.id)?.vsTypicalSetPct ?? null,
          typicalEffectiveForce: typical.get(e.id)?.typicalEffectiveForce ?? null,
          reps: repsById[e.id] ?? [],
        }));
        return {
          ...workout,
          workoutVsTypicalPct: workoutVsTypicalPct(exercises.map((e) => e.vsTypicalSetPct)),
          exercises,
        };
      })
  );

  server.registerTool(
    'get_exercise_trends',
    {
      title: 'Get Exercise Trends & Progression',
      description:
        'Analyzes longitudinal trends, personal records, early-vs-recent progression, band breakdown, and full set-by-set history for one X3 exercise (e.g. "Chest Press", "Deadlift", "Front Squat", "Bicep Curl", "Split Squat (L)"). If the name matches several exercises (e.g. "press"), returns ambiguous: true and matchingExercises instead of mixing them; call again with one of those names.',
      inputSchema: {
        exercise: z
          .string()
          .min(1)
          .describe('Exercise name or partial match (e.g. "chest press", "deadlift", "overhead press")'),
        startDate: isoDate()
          .optional()
          .describe('Optional inclusive start date (YYYY-MM-DD)'),
        endDate: isoDate()
          .optional()
          .describe('Optional inclusive end date (YYYY-MM-DD)'),
        bandFilter: z
          .string()
          .optional()
          .describe('Optional band filter (e.g. "white", "light gray", "paraforce", "elite")'),
        includeInaccurate: z
          .boolean()
          .default(false)
          .describe('Include sets flagged as inaccurate by the X3 Force bar'),
      },
    },
    async ({ exercise, startDate, endDate, bandFilter, includeInaccurate }) =>
      runTool('get_exercise_trends', async () => {
        assertDateRange(startDate, endDate);
        const freshness = await ensureFreshData();
        const dataset = await loadDataset();
        return {
          ...buildExerciseTrends(dataset, {
            exercise,
            startDate,
            endDate,
            bandFilter,
            includeInaccurate,
          }),
          syncStatus: freshness,
        };
      })
  );

  server.registerTool(
    'get_strength_index',
    {
      title: 'Get Asymmetric Trimmed Strength Handicap',
      description:
        'Computes a continuous, cross-band X3 Strength Handicap (effectiveForce in lbs-equivalent + rolling baseline index) using an Asymmetric Trimmed Handicap over the last 6 sets (drops #1 if >15% above #2 as an unconfirmed spike/glitch, drops the bottom half of off-days, averages the top 3; the baseline averages that same best-3-of-6 over every 6-set run in the rolling window, so unchanged strength = 100). Stays continuous across band upgrades and Original -> ParaForce switches, and returns handicapBreakdown (kept, droppedHigh, droppedLow). rollingDeltaPct (on continuous and on each set) is rollingStrengthIndex - 100 as a signed percent (113.2 -> +13.2). For a single exercise, each set in sets[] also has vsTypicalSetPct (the set\'s signed percent delta vs. the median of prior sets; 0 = a normal day, -20.0 = 20% below typical) to judge whether one workout was an off day, separately from the rollingStrengthIndex trend. In text recaps show signed percentages (e.g. "+17.5% vs. typical", "+13.2% vs. baseline"); when charting progress over time plot the base-100 rollingStrengthIndex or effectiveForce. Leave excludeNotedSets=false (default) so workout-level notes about one lift never discard healthy lifts from the same session.',
      inputSchema: {
        exercise: z
          .string()
          .min(1)
          .describe('Exercise name (e.g. "Chest Press", "Deadlift") or "all" for every exercise'),
        baselineWindowDays: z
          .number()
          .int()
          .min(14)
          .max(365)
          .default(90)
          .describe('Rolling baseline lookback window in days (default 90 = 3 months; e.g. 180 = 6 months)'),
        bandFilter: z
          .string()
          .optional()
          .describe('Optional band filter (e.g. "light gray", "paraforce", "white")'),
        startDate: isoDate()
          .optional()
          .describe('Optional inclusive start date (YYYY-MM-DD)'),
        endDate: isoDate()
          .optional()
          .describe('Optional inclusive end date (YYYY-MM-DD)'),
        excludeNotedSets: z
          .boolean()
          .default(false)
          .describe(
            'Defaults to false (recommended: the trimmed handicap already drops off-days automatically). When true, excludes ONLY sets with an exercise-specific note—never whole-workout notes—so an injury note on one lift never discards unrelated healthy lifts from the same workout. Workout notes remain visible in workoutNote for context.'
          ),
        includeInaccurate: z
          .boolean()
          .default(false)
          .describe('Include sets flagged inaccurate by the X3 Force bar'),
      },
    },
    async ({
      exercise,
      baselineWindowDays,
      bandFilter,
      startDate,
      endDate,
      excludeNotedSets,
      includeInaccurate,
    }) =>
      runTool('get_strength_index', async () => {
        assertDateRange(startDate, endDate);
        const freshness = await ensureFreshData();
        const dataset = await loadDataset();
        return {
          ...buildStrengthIndex(dataset, {
            exercise,
            baselineWindowDays,
            bandFilter,
            startDate,
            endDate,
            excludeNotedSets,
            includeInaccurate,
          }),
          syncStatus: freshness,
        };
      })
  );

  server.registerTool(
    'get_muscle_strength',
    {
      title: 'Get Fitbod-Style Muscle & Overall Strength Handicap',
      description:
        'Rolls continuous Asymmetric Trimmed Strength Handicap scores (best 3 of last 6 sets after dropping unconfirmed >15% high spikes, vs. symmetric rolling 90d/180d baseline) into 8 muscle groups (Chest, Triceps, Shoulders, Back, Biceps, Quads, Posterior Chain, Calves — excluding Front Squat), Push / Pull / Legs category scores, an Overall X3 Strength Score, and Split Squat L vs. R symmetry. Scores are base-100 (100 = baseline; chart these); each also has a signed percent companion (rollingDeltaPct, beside every score: overall and categories.Push/Pull/Legs are { score, rollingDeltaPct }, and each muscle, contributor and exercise has rollingDeltaPct; 113.2 -> +13.2) to quote in text recaps as e.g. "+13.2% vs. baseline". Defaults to excludeNotedSets=false so the trimmed handicap handles off-days automatically without discarding healthy lifts from workouts that have a single-lift injury note.',
      inputSchema: {
        baselineWindowDays: z
          .number()
          .int()
          .min(14)
          .max(365)
          .default(90)
          .describe('Rolling baseline window in days (default 90 = 3 months; e.g. 180 = 6 months)'),
        excludeNotedSets: z
          .boolean()
          .default(false)
          .describe(
            'Defaults to false (recommended: trimmed handicap drops off-days automatically). When true, excludes only sets with exercise-specific notes—never whole-workout notes—so one injured lift never drops healthy lifts from the same workout.'
          ),
        includeInaccurate: z
          .boolean()
          .default(false)
          .describe('Include sets flagged inaccurate by the X3 Force bar'),
      },
    },
    async ({ baselineWindowDays, excludeNotedSets, includeInaccurate }) =>
      runTool('get_muscle_strength', async () => {
        const freshness = await ensureFreshData();
        const dataset = await loadDataset();
        return {
          ...buildMuscleStrength(dataset, {
            baselineWindowDays,
            excludeNotedSets,
            includeInaccurate,
          }),
          syncStatus: freshness,
        };
      })
  );

  server.registerTool(
    'compare_periods',
    {
      title: 'Compare Two Training Periods',
      description:
        'Compares workout frequency, total force volume, and per-exercise median & mean effectiveForce (overall and broken down by exact band in byBand) across two date ranges (e.g. Oct vs. Nov-Dec). Prefer medianEffectiveForce and per-band medians for small-sample monthly comparisons (3-8 sets/month).',
      inputSchema: {
        periodAStart: isoDate().describe('Baseline period start (YYYY-MM-DD)'),
        periodAEnd: isoDate().describe('Baseline period end (YYYY-MM-DD)'),
        periodBStart: isoDate().describe('Comparison period start (YYYY-MM-DD)'),
        periodBEnd: isoDate().describe('Comparison period end (YYYY-MM-DD)'),
        periodALabel: z.string().optional().describe('Optional label for Period A'),
        periodBLabel: z.string().optional().describe('Optional label for Period B'),
      },
    },
    async ({ periodAStart, periodAEnd, periodBStart, periodBEnd, periodALabel, periodBLabel }) =>
      runTool('compare_periods', async () => {
        assertDateRange(periodAStart, periodAEnd, 'periodAStart');
        assertDateRange(periodBStart, periodBEnd, 'periodBStart');
        const freshness = await ensureFreshData();
        const dataset = await loadDataset();
        return {
          ...comparePeriods(
            dataset,
            { startDate: periodAStart, endDate: periodAEnd, label: periodALabel },
            { startDate: periodBStart, endDate: periodBEnd, label: periodBLabel }
          ),
          syncStatus: freshness,
        };
      })
  );

  server.registerTool(
    'sync_workouts',
    {
      title: 'Sync X3 Force Workouts Now',
      description:
        'Forces an immediate incremental sync with the X3 Force cloud backend (sync.jbcapp.com) and waits for it, including for a sync already running in the background. Other tools check for new data automatically but may answer from the cache when X3 is slow; for a scheduled or async job that needs complete data (e.g. a morning briefing), call this first and continue only if upToDate is true. If upToDate is false, call it again (it resumes where it stopped) or say the workout data may be incomplete.',
      inputSchema: {
        forceFullResync: z
          .boolean()
          .default(false)
          .describe('Set true to reset sync cursors and re-pull all history from scratch'),
      },
    },
    async ({ forceFullResync }) =>
      runTool('sync_workouts', async () => {
        const result = await syncWithX3({
          forceFullResync,
          timeBudgetMs: 20_000,
          // A background sync started by another tool call holds the lock for at most its
          // 12s budget; wait it out and then check again, rather than reporting "nothing
          // synced" to a caller that asked for fresh data.
          lockWaitMs: 15_000,
        });
        const upToDate = result.complete && !result.alreadyRunning;
        return {
          upToDate,
          note: upToDate
            ? undefined
            : result.alreadyRunning
              ? 'Another sync is still running. Call sync_workouts again shortly.'
              : 'X3 has more changes than fit in one call. Call sync_workouts again to continue.',
          ...result,
          storageBackend: getStore().backend,
        };
      })
  );

  server.registerTool(
    'list_blocked_deletes',
    {
      title: 'List Deletes Held Back by the Sync Safety Guard',
      description:
        'Lists records that X3 asked to delete but the sync held back because too many arrived at once (a mass-delete safety limit that protects the cache from an upstream glitch). The records are still in the cache. Each entry shows the table, id, when it was blocked and a summary (date, workout or exercise name, reps) so the user can decide. Tool responses show syncStatus.pendingDeletes when any exist.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () =>
      runTool('list_blocked_deletes', async () => {
        const entries = await listPendingDeletes();
        return { count: entries.length, entries };
      })
  );

  server.registerTool(
    'resolve_blocked_deletes',
    {
      title: 'Resolve Deletes Held Back by the Sync Safety Guard',
      description:
        'Settles deletes listed by list_blocked_deletes. action "apply" deletes the records from the cache (use when the user really deleted those workouts in the X3 app); action "keep" keeps them and forgets the delete (use when the deletes were a glitch). Only call this after the user has seen the list and confirmed which action they want. Applies to every pending delete unless ids or table narrow it.',
      inputSchema: {
        action: z.enum(['apply', 'keep']).describe('"apply" = delete the records; "keep" = keep them'),
        ids: z
          .array(z.string().min(1))
          .max(5000)
          .optional()
          .describe('Only these record ids (from list_blocked_deletes); default all'),
        table: z
          .enum(['exerciseConfig', 'workoutConfig', 'workout', 'exercise'])
          .optional()
          .describe('Only this table; default all'),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ action, ids, table }) =>
      runTool('resolve_blocked_deletes', async () => resolvePendingDeletes({ action, ids, table }))
  );

  return server;
}
