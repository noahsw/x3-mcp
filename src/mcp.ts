import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { metric } from '@vercel/functions';
import { z } from 'zod';
import {
  buildExerciseTrends,
  buildOverview,
  buildStrengthIndex,
  comparePeriods,
  filterByDateRange,
  loadDataset,
  normalizeQuery,
} from './analytics.js';
import { getStore } from './store.js';
import { ensureFreshData, syncWithX3 } from './x3-sync.js';

function jsonResult(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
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
        'Lists X3 Force workouts with optional date range and workout type filters (e.g. "Push Day", "Pull Day"). Each workout includes duration, heart-rate summary, total force score, and a compact list of exercises performed with bands, reps, peak force, and total force score.',
      inputSchema: {
        startDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('Inclusive start date in YYYY-MM-DD format'),
        endDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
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
        const sliced = list.slice(0, limit).map((w) => ({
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
          exercises: w.exercises
            .filter((e) => e.repCount > 0)
            .map((e) => ({
              id: e.id,
              name: e.exerciseName,
              band: e.bandLabel,
              reps: e.repCount,
              peakForce: e.peakForce,
              totalForceScore: e.totalForceScore,
              durationSec: e.durationSec,
              isInaccurate: e.isInaccurate || undefined,
            })),
        }));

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
        'Returns full details for a single X3 Force workout by workoutId, including rep-by-rep peak force, force score, and rep duration for every exercise set so you can analyze fatigue drop-off and pacing.',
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
          return { error: `Workout not found: ${workoutId}` };
        }
        const repsById = await getStore().getExerciseRepsByIds(workout.exercises.map((e) => e.id));
        return {
          ...workout,
          exercises: workout.exercises.map((e) => ({
            ...e,
            reps: repsById[e.id] ?? [],
          })),
        };
      })
  );

  server.registerTool(
    'get_exercise_trends',
    {
      title: 'Get Exercise Trends & Progression',
      description:
        'Analyzes longitudinal trends, personal records, early-vs-recent progression, band breakdown, and full set-by-set history for a specific X3 exercise (e.g. "Chest Press", "Deadlift", "Front Squat", "Bicep Curl", "Split Squat").',
      inputSchema: {
        exercise: z
          .string()
          .min(1)
          .describe('Exercise name or partial match (e.g. "chest press", "deadlift", "overhead press")'),
        startDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('Optional inclusive start date (YYYY-MM-DD)'),
        endDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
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
      title: 'Get Band-Normalized Strength Index',
      description:
        'Computes a band-normalized, tempo-aware X3 Strength Index using 40Hz per-rep force-curve physics (top5AvgPeakForce, full-rep meanForce, full vs. diminishing-range partial reps, concentric/eccentric tempo split, forceFullness control ratio, and tempo-shift detection). Pass a specific exercise (e.g. "Chest Press", "Deadlift") for full set-by-set scoring, or "all" for a compact summary across every lift.',
      inputSchema: {
        exercise: z
          .string()
          .min(1)
          .describe('Exercise name (e.g. "Chest Press", "Deadlift") or "all" for every exercise'),
        bandFilter: z
          .string()
          .optional()
          .describe('Optional band filter (e.g. "light gray", "paraforce", "white")'),
        startDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('Optional inclusive start date (YYYY-MM-DD)'),
        endDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('Optional inclusive end date (YYYY-MM-DD)'),
        excludeNotedSets: z
          .boolean()
          .default(false)
          .describe('Set true to exclude sets with exercise/workout notes (e.g. pain/injury tweaks) from baseline and trend averages'),
        includeInaccurate: z
          .boolean()
          .default(false)
          .describe('Include sets flagged inaccurate by the X3 Force bar'),
      },
    },
    async ({ exercise, bandFilter, startDate, endDate, excludeNotedSets, includeInaccurate }) =>
      runTool('get_strength_index', async () => {
        const freshness = await ensureFreshData();
        const dataset = await loadDataset();
        return {
          ...buildStrengthIndex(dataset, {
            exercise,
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
    'compare_periods',
    {
      title: 'Compare Two Training Periods',
      description:
        'Compares workout frequency, total force volume, and per-exercise peak force & total force score across two date ranges (e.g. this month vs. last month, or Q1 vs. Q2).',
      inputSchema: {
        periodAStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Baseline period start (YYYY-MM-DD)'),
        periodAEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Baseline period end (YYYY-MM-DD)'),
        periodBStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Comparison period start (YYYY-MM-DD)'),
        periodBEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Comparison period end (YYYY-MM-DD)'),
        periodALabel: z.string().optional().describe('Optional label for Period A'),
        periodBLabel: z.string().optional().describe('Optional label for Period B'),
      },
    },
    async ({ periodAStart, periodAEnd, periodBStart, periodBEnd, periodALabel, periodBLabel }) =>
      runTool('compare_periods', async () => {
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
        'Forces an immediate incremental sync with the X3 Force cloud backend (sync.jbcapp.com). Normally runs automatically every 2 minutes, but useful right after finishing a workout.',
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
        });
        return {
          ...result,
          storageBackend: getStore().backend,
        };
      })
  );

  return server;
}
