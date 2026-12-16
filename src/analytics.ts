import { getStore } from './store.js';
import type {
  CompactExercise,
  CompactWorkout,
  ExerciseConfig,
  WorkoutConfig,
} from './types.js';

export interface HydratedWorkout extends CompactWorkout {
  workoutName: string;
  exercises: HydratedExercise[];
  completedExerciseCount: number;
  workoutTotalForceScore: number;
  workoutMaxPeakForce: number;
}

export interface HydratedExercise extends CompactExercise {
  exerciseName: string;
  workoutName?: string;
}

export interface Dataset {
  exerciseConfigs: Record<string, ExerciseConfig>;
  workoutConfigs: Record<string, WorkoutConfig>;
  workouts: HydratedWorkout[]; // sorted newest-first
  exercises: HydratedExercise[]; // sorted newest-first
  workoutsById: Record<string, HydratedWorkout>;
}

const DEFAULT_TIMEZONE = 'America/Los_Angeles';
const dateFormatters = new Map<string, Intl.DateTimeFormat>();

function getDateFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = dateFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dateFormatters.set(timeZone, fmt);
  }
  return fmt;
}

export function getUserTimeZone(): string {
  return process.env.USER_TIMEZONE?.trim() || DEFAULT_TIMEZONE;
}

/**
 * Formats an ISO timestamp into YYYY-MM-DD in the user's local IANA timezone
 * (defaults to America/Los_Angeles) so afternoon/evening workouts don't roll
 * over to the next UTC day when cross-referencing with WHOOP or calendar dates.
 */
export function toLocalDateString(isoTimestamp: string, timeZone = getUserTimeZone()): string {
  if (!isoTimestamp) return '';
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) return isoTimestamp.slice(0, 10);
  try {
    return getDateFormatter(timeZone).format(new Date(ms));
  } catch {
    return isoTimestamp.slice(0, 10);
  }
}

function round(n: number, decimals = 1): number {
  const factor = 10 ** decimals;
  return Math.round(n * factor) / factor;
}

function fallbackNameFromId(id: string): string {
  // e.g. "auth0|exampleuserid-chest_press" -> "Chest Press"
  const suffix = id.includes('-') ? id.slice(id.lastIndexOf('-') + 1) : id;
  return suffix
    .split('_')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/**
 * Manual data-correction pairs for workouts where two sets were recorded under
 * swapped exercise slots in the X3 app (e.g. Split Squat L and R). Applied at
 * dataset hydration time so corrections survive future incremental or full resyncs.
 */
export const SWAPPED_EXERCISE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  // 2026-12-02 Push Day: Split Squat (L) and Split Squat (R) were swapped
  ['f7fe43aa-61c0-44da-8a29-c3073b7c20de', '20c8e2d4-b383-4e4b-9c15-fe4ad3c246f2'],
];

function buildSwappedConfigIdMap(
  rawExercises: Record<string, CompactExercise>,
  pairs: ReadonlyArray<readonly [string, string]>
): Record<string, string> {
  const overrides: Record<string, string> = {};
  for (const [idA, idB] of pairs) {
    const exA = rawExercises[idA];
    const exB = rawExercises[idB];
    if (exA && exB) {
      overrides[idA] = exB.exerciseConfigId;
      overrides[idB] = exA.exerciseConfigId;
    }
  }
  return overrides;
}

export async function loadDataset(
  swappedPairs: ReadonlyArray<readonly [string, string]> = SWAPPED_EXERCISE_PAIRS
): Promise<Dataset> {
  const store = getStore();
  const [exerciseConfigs, workoutConfigs, rawWorkouts, rawExercises] = await Promise.all([
    store.getExerciseConfigs(),
    store.getWorkoutConfigs(),
    store.getWorkouts(),
    store.getExercises(),
  ]);

  const workoutNameMap: Record<string, string> = {};
  for (const w of Object.values(rawWorkouts)) {
    const cfg = workoutConfigs[w.workoutConfigId];
    workoutNameMap[w.id] = cfg?.name ?? fallbackNameFromId(w.workoutConfigId);
  }

  const timeZone = getUserTimeZone();
  const configIdOverrides = buildSwappedConfigIdMap(rawExercises, swappedPairs);
  const exercisesByWorkout: Record<string, HydratedExercise[]> = {};
  const exercises: HydratedExercise[] = Object.values(rawExercises)
    .map((ex) => {
      const exerciseConfigId = configIdOverrides[ex.id] ?? ex.exerciseConfigId;
      const cfg = exerciseConfigs[exerciseConfigId];
      const hydrated: HydratedExercise = {
        ...ex,
        date: toLocalDateString(ex.createdAt, timeZone),
        exerciseConfigId,
        exerciseName: cfg?.name ?? fallbackNameFromId(exerciseConfigId),
        workoutName: workoutNameMap[ex.workoutId],
      };
      if (!exercisesByWorkout[ex.workoutId]) {
        exercisesByWorkout[ex.workoutId] = [];
      }
      exercisesByWorkout[ex.workoutId].push(hydrated);
      return hydrated;
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const workoutsById: Record<string, HydratedWorkout> = {};
  const workouts: HydratedWorkout[] = Object.values(rawWorkouts)
    .map((w) => {
      const wExercises = (exercisesByWorkout[w.id] ?? []).slice();
      // Preserve workout.exerciseIds order when available
      if (w.exerciseIds.length > 0) {
        const orderIndex = new Map(w.exerciseIds.map((id, i) => [id, i]));
        wExercises.sort(
          (a, b) =>
            (orderIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
            (orderIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER)
        );
      } else {
        wExercises.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      }

      const completed = wExercises.filter((e) => e.repCount > 0 && !e.isInaccurate);
      const hydrated: HydratedWorkout = {
        ...w,
        date: toLocalDateString(w.createdAt, timeZone),
        workoutName: workoutNameMap[w.id] ?? 'Workout',
        exercises: wExercises,
        completedExerciseCount: completed.length,
        workoutTotalForceScore: round(
          completed.reduce((sum, e) => sum + e.totalForceScore, 0),
          2
        ),
        workoutMaxPeakForce:
          completed.length > 0 ? Math.max(...completed.map((e) => e.peakForce)) : 0,
      };
      workoutsById[w.id] = hydrated;
      return hydrated;
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return {
    exerciseConfigs,
    workoutConfigs,
    workouts,
    exercises,
    workoutsById,
  };
}

export function normalizeQuery(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function matchExerciseName(exerciseName: string, query: string): boolean {
  const normName = normalizeQuery(exerciseName);
  const normQuery = normalizeQuery(query);
  if (!normQuery) return true;
  if (normName === normQuery) return true;
  const nameWords = normName.split(' ').filter(Boolean);
  const queryWords = normQuery.split(' ').filter(Boolean);
  return queryWords.every((w) => (w.length === 1 ? nameWords.includes(w) : normName.includes(w)));
}

export function filterByDateRange<T extends { date: string }>(
  items: T[],
  startDate?: string,
  endDate?: string
): T[] {
  return items.filter((item) => {
    if (startDate && item.date < startDate) return false;
    if (endDate && item.date > endDate) return false;
    return true;
  });
}

export function buildOverview(dataset: Dataset, lastSyncedAt?: string) {
  const { workouts, exercises } = dataset;
  const completedSets = exercises.filter((e) => e.repCount > 0 && !e.isInaccurate);

  const dates = workouts.map((w) => w.date).filter(Boolean).sort();
  const firstDate = dates[0] ?? null;
  const latestDate = dates[dates.length - 1] ?? null;

  let avgWorkoutsPerWeek = 0;
  if (firstDate && latestDate && workouts.length > 0) {
    const spanDays = Math.max(
      1,
      (Date.parse(latestDate) - Date.parse(firstDate)) / (1000 * 60 * 60 * 24) + 1
    );
    avgWorkoutsPerWeek = round((workouts.length / spanDays) * 7, 2);
  }

  // Last 30 days consistency
  const nowMs = Date.now();
  const last30dWorkouts = workouts.filter(
    (w) => nowMs - Date.parse(w.createdAt) <= 30 * 24 * 60 * 60 * 1000
  ).length;

  const byWorkoutType: Record<string, number> = {};
  for (const w of workouts) {
    byWorkoutType[w.workoutName] = (byWorkoutType[w.workoutName] ?? 0) + 1;
  }

  // Per-exercise summary with PRs
  const exMap = new Map<
    string,
    {
      name: string;
      sets: number;
      maxPeakForce: number;
      maxPeakForceDate: string;
      maxTotalForceScore: number;
      maxTotalForceScoreDate: string;
      latestDate: string;
      latestBand: string;
      latestPeakForce: number;
      latestTotalForceScore: number;
      latestReps: number;
    }
  >();

  for (const ex of completedSets) {
    const cur = exMap.get(ex.exerciseName);
    if (!cur) {
      exMap.set(ex.exerciseName, {
        name: ex.exerciseName,
        sets: 1,
        maxPeakForce: ex.peakForce,
        maxPeakForceDate: ex.date,
        maxTotalForceScore: ex.totalForceScore,
        maxTotalForceScoreDate: ex.date,
        latestDate: ex.date,
        latestBand: ex.bandLabel,
        latestPeakForce: ex.peakForce,
        latestTotalForceScore: ex.totalForceScore,
        latestReps: ex.repCount,
      });
    } else {
      cur.sets += 1;
      if (ex.peakForce > cur.maxPeakForce) {
        cur.maxPeakForce = ex.peakForce;
        cur.maxPeakForceDate = ex.date;
      }
      if (ex.totalForceScore > cur.maxTotalForceScore) {
        cur.maxTotalForceScore = ex.totalForceScore;
        cur.maxTotalForceScoreDate = ex.date;
      }
      // exercises are sorted newest-first, so first seen is latest; still guard
      if (ex.date > cur.latestDate) {
        cur.latestDate = ex.date;
        cur.latestBand = ex.bandLabel;
        cur.latestPeakForce = ex.peakForce;
        cur.latestTotalForceScore = ex.totalForceScore;
        cur.latestReps = ex.repCount;
      }
    }
  }

  return {
    totalWorkouts: workouts.length,
    totalCompletedSets: completedSets.length,
    dateRange: { firstDate, latestDate },
    avgWorkoutsPerWeek,
    workoutsLast30Days: last30dWorkouts,
    byWorkoutType,
    exercises: Array.from(exMap.values()).sort((a, b) => b.sets - a.sets),
    lastSyncedAt: lastSyncedAt ?? null,
  };
}

export function buildExerciseTrends(
  dataset: Dataset,
  params: {
    exercise: string;
    startDate?: string;
    endDate?: string;
    bandFilter?: string;
    includeInaccurate?: boolean;
  }
) {
  // Records and trends only make sense for one exercise. A partial query like "press" can
  // match several (Chest, Overhead, Tricep Press); an exact name wins, otherwise ask.
  const candidates = Array.from(
    new Set(
      dataset.exercises
        .filter((ex) => ex.repCount > 0 && matchExerciseName(ex.exerciseName, params.exercise))
        .map((ex) => ex.exerciseName)
    )
  ).sort();
  const exact = candidates.find((name) => normalizeQuery(name) === normalizeQuery(params.exercise));
  if (candidates.length > 1 && !exact) {
    return {
      query: params.exercise,
      matchedCount: 0,
      ambiguous: true,
      matchingExercises: candidates,
      message: `"${params.exercise}" matches ${candidates.length} exercises. Call again with one exact name from matchingExercises.`,
    };
  }
  const target = exact ?? candidates[0];

  const matched = filterByDateRange(
    dataset.exercises.filter((ex) => {
      if (ex.exerciseName !== target) return false;
      if (ex.repCount <= 0) return false;
      if (!params.includeInaccurate && ex.isInaccurate) return false;
      if (
        params.bandFilter &&
        !normalizeQuery(ex.bandLabel).includes(normalizeQuery(params.bandFilter))
      ) {
        return false;
      }
      return true;
    }),
    params.startDate,
    params.endDate
  ).sort((a, b) => a.createdAt.localeCompare(b.createdAt)); // oldest -> newest for progression

  if (matched.length === 0) {
    const available = Array.from(
      new Set(dataset.exercises.filter((e) => e.repCount > 0).map((e) => e.exerciseName))
    ).sort();
    return {
      query: params.exercise,
      matchedCount: 0,
      availableExercises: available,
      message: `No completed sets found matching "${params.exercise}".`,
    };
  }

  const maxPeak = matched.reduce((best, x) => (x.peakForce > best.peakForce ? x : best), matched[0]);
  const maxScore = matched.reduce(
    (best, x) => (x.totalForceScore > best.totalForceScore ? x : best),
    matched[0]
  );
  const maxReps = matched.reduce((best, x) => (x.repCount > best.repCount ? x : best), matched[0]);

  const first = matched[0];
  const latest = matched[matched.length - 1];

  // Compare recent third vs initial third (or last 5 vs first 5) for trend direction
  const windowSize = Math.min(5, Math.max(1, Math.floor(matched.length / 2)));
  const earlySlice = matched.slice(0, windowSize);
  const recentSlice = matched.slice(-windowSize);
  const avg = (arr: HydratedExercise[], fn: (x: HydratedExercise) => number) =>
    round(arr.reduce((s, x) => s + fn(x), 0) / arr.length, 2);

  // Breakdown by band
  const bandMap = new Map<string, HydratedExercise[]>();
  for (const ex of matched) {
    const list = bandMap.get(ex.bandLabel) ?? [];
    list.push(ex);
    bandMap.set(ex.bandLabel, list);
  }
  const byBand = Array.from(bandMap.entries()).map(([band, list]) => ({
    band,
    sets: list.length,
    firstDate: list[0].date,
    latestDate: list[list.length - 1].date,
    avgReps: avg(list, (x) => x.repCount),
    avgPeakForce: avg(list, (x) => x.peakForce),
    maxPeakForce: Math.max(...list.map((x) => x.peakForce)),
    avgTotalForceScore: avg(list, (x) => x.totalForceScore),
    maxTotalForceScore: Math.max(...list.map((x) => x.totalForceScore)),
  }));

  return {
    query: params.exercise,
    matchedExercises: Array.from(new Set(matched.map((m) => m.exerciseName))),
    setCount: matched.length,
    dateRange: { firstDate: first.date, latestDate: latest.date },
    personalRecords: {
      peakForce: {
        value: maxPeak.peakForce,
        date: maxPeak.date,
        band: maxPeak.bandLabel,
        reps: maxPeak.repCount,
      },
      totalForceScore: {
        value: maxScore.totalForceScore,
        date: maxScore.date,
        band: maxScore.bandLabel,
        reps: maxScore.repCount,
      },
      repCount: {
        value: maxReps.repCount,
        date: maxReps.date,
        band: maxReps.bandLabel,
        peakForce: maxReps.peakForce,
      },
    },
    trendComparison: {
      windowSets: windowSize,
      earlyPeriod: {
        dateRange: `${earlySlice[0].date} to ${earlySlice[earlySlice.length - 1].date}`,
        avgPeakForce: avg(earlySlice, (x) => x.peakForce),
        avgTotalForceScore: avg(earlySlice, (x) => x.totalForceScore),
        avgReps: avg(earlySlice, (x) => x.repCount),
        avgDurationSec: avg(earlySlice, (x) => x.durationSec),
      },
      recentPeriod: {
        dateRange: `${recentSlice[0].date} to ${recentSlice[recentSlice.length - 1].date}`,
        avgPeakForce: avg(recentSlice, (x) => x.peakForce),
        avgTotalForceScore: avg(recentSlice, (x) => x.totalForceScore),
        avgReps: avg(recentSlice, (x) => x.repCount),
        avgDurationSec: avg(recentSlice, (x) => x.durationSec),
      },
    },
    byBand,
    history: matched.map((ex) => ({
      date: ex.date,
      workoutId: ex.workoutId,
      exerciseName: ex.exerciseName,
      band: ex.bandLabel,
      reps: ex.repCount,
      fullReps: ex.fullRepCount,
      partialReps: ex.partialRepCount,
      peakForce: ex.peakForce,
      top5AvgPeakForce: ex.top5AvgPeakForce,
      avgPeakForce: ex.avgPeakForce,
      fullRepAvgMeanForce: ex.fullRepAvgMeanForce,
      fullRepAvgForceFullness: ex.fullRepAvgForceFullness,
      totalForceScore: ex.totalForceScore,
      durationSec: ex.durationSec,
      avgRepDurationSec: ex.avgRepDurationSec,
      avgConcentricSec: ex.avgConcentricSec,
      avgEccentricSec: ex.avgEccentricSec,
      note: ex.note || undefined,
    })),
  };
}

export function computeEffectiveForce(ex: {
  top5AvgPeakForce?: number;
  peakForce: number;
  fullRepAvgMeanForce?: number;
  fullRepCount?: number;
  partialRepCount?: number;
  repCount: number;
}): { workingForce: number; effectiveReps: number; effectiveForce: number } {
  const top5 = ex.top5AvgPeakForce ?? ex.peakForce;
  const meanForce = ex.fullRepAvgMeanForce ?? top5;
  const workingForce = round(0.4 * top5 + 0.6 * meanForce, 1);
  const fullReps = Math.max(1, ex.fullRepCount ?? ex.repCount);
  const partialReps = Math.max(0, ex.partialRepCount ?? 0);
  const effectiveReps = round(fullReps + 0.35 * Math.min(partialReps, 6), 2);
  const effectiveForce = round(workingForce * Math.pow(effectiveReps, 0.3), 1);
  return { workingForce, effectiveReps, effectiveForce };
}

function avgNums(nums: Array<number | undefined | null>, decimals = 2): number | null {
  const valid = nums.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (valid.length === 0) return null;
  return round(valid.reduce((a, b) => a + b, 0) / valid.length, decimals);
}

function median(nums: number[], decimals = 1): number {
  if (nums.length === 0) return 0;
  const sorted = nums.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return round(val, decimals);
}

export interface TrimmedHandicapResult<T extends { effectiveForce: number }> {
  score: number;
  kept: T[];
  droppedHigh: T[];
  droppedLow: T[];
}

/**
 * Asymmetric Trimmed "Strength Handicap" estimator:
 * 1. Sorts sets descending by effectiveForce.
 * 2. High-side guard: if >= 3 sets and #1 exceeds #2 by >15% (unconfirmed spike/glitch),
 *    drops #1 into droppedHigh. Once you hit a new level twice, it confirms automatically.
 * 3. Low-side golf trim: keeps top half (capped at maxKeep, e.g. best 3 of last 6),
 *    automatically dropping fatigued/off-day sets into droppedLow.
 */
export function computeTrimmedHandicap<T extends { effectiveForce: number }>(
  sets: T[],
  options: { maxKeep?: number; spikeThreshold?: number } = {}
): TrimmedHandicapResult<T> {
  const spikeThreshold = options.spikeThreshold ?? 1.15;
  if (sets.length === 0) {
    return { score: 0, kept: [], droppedHigh: [], droppedLow: [] };
  }
  const sorted = sets.slice().sort((a, b) => b.effectiveForce - a.effectiveForce);
  const droppedHigh: T[] = [];
  let pool = sorted;
  if (pool.length >= 3 && pool[0].effectiveForce > pool[1].effectiveForce * spikeThreshold) {
    droppedHigh.push(pool[0]);
    pool = pool.slice(1);
  }
  const half = Math.max(1, Math.ceil(pool.length / 2));
  const keepCount = options.maxKeep ? Math.min(options.maxKeep, half) : half;
  const kept = pool.slice(0, keepCount);
  const droppedLow = pool.slice(keepCount);
  const score = round(
    kept.reduce((sum, s) => sum + s.effectiveForce, 0) / kept.length,
    1
  );
  return { score, kept, droppedHigh, droppedLow };
}

export const HANDICAP_WINDOW_SETS = 6;
export const HANDICAP_KEEP_SETS = 3;
export const HANDICAP_SPIKE_THRESHOLD = 1.15;
/** Minimum prior sets before a per-set vsTypicalSetPct comparison is reported. */
export const MIN_TYPICAL_SET_BASIS = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Lookback for baselines and the typical-set reference: baselineWindowDays, backfilled up to 2x (min 180 days). */
function lookbackMs(baselineWindowDays: number) {
  return {
    windowMs: baselineWindowDays * DAY_MS,
    maxBackfillMs: Math.max(180, baselineWindowDays * 2) * DAY_MS,
  };
}

/**
 * "Typical set" reference for a set at `ts`: median effectiveForce of the sets in `history`
 * strictly before it, over the baseline lookback (baselineWindowDays, backfilled to at least 6
 * prior sets within the max backfill). Excluding the set itself means an off day can't drag
 * down its own reference; the median keeps one glitch or sick day from moving "normal".
 * Null with fewer than 3 prior sets, where a median is too noisy to mean anything.
 */
function typicalEffectiveForceBefore(
  history: Array<{ ts: number; effectiveForce: number }>,
  ts: number,
  baselineWindowDays: number
): number | null {
  const { windowMs, maxBackfillMs } = lookbackMs(baselineWindowDays);
  const prior = history.filter((p) => p.ts < ts && ts - p.ts <= maxBackfillMs);
  const inWindow = prior.filter((p) => ts - p.ts <= windowMs);
  const pool = inWindow.length >= HANDICAP_WINDOW_SETS ? inWindow : prior.slice(-HANDICAP_WINDOW_SETS);
  if (pool.length < MIN_TYPICAL_SET_BASIS) return null;
  return median(pool.map((p) => p.effectiveForce), 1);
}

/** Rounds to 1 decimal and turns -0 into 0, so a dead-even day never prints as "-0%". */
function signedPct(n: number): number {
  return round(n, 1) || 0;
}

/**
 * Signed percent delta of one set vs. its typical set: +17.5 = 17.5% above typical,
 * -20 = 20% below, 0 = a normal day. Null without a typical set to compare with.
 */
function vsTypicalPct(effectiveForce: number, typicalEffectiveForce: number | null): number | null {
  return typicalEffectiveForce !== null && typicalEffectiveForce > 0
    ? signedPct((effectiveForce / typicalEffectiveForce - 1) * 100)
    : null;
}

/**
 * Signed percent companion to a base-100 index (113.2 -> 13.2, 89.8 -> -10.2) for text
 * summaries. The base-100 index itself stays the value to chart.
 */
export function rollingDeltaPct(index: number): number;
export function rollingDeltaPct(index: number | null): number | null;
export function rollingDeltaPct(index: number | null): number | null {
  return index === null ? null : signedPct(index - 100);
}

export interface TypicalSetComparison {
  vsTypicalSetPct: number | null;
  typicalEffectiveForce: number | null;
}

/**
 * vsTypicalSetPct for specific sets (by exercise id), computed exactly as get_strength_index does
 * with its defaults: each lift's full history, inaccurate and 0-rep sets excluded, no band
 * filter, 90-day lookback. Only the requested sets are scored, so this stays cheap enough to
 * attach to every set in list_workouts. Ids that aren't scorable (inaccurate, 0 reps) are absent.
 */
export function computeTypicalSetComparisons(
  dataset: Dataset,
  exerciseIds: Iterable<string>,
  baselineWindowDays = 90
): Map<string, TypicalSetComparison> {
  const wanted = new Set(exerciseIds);
  const byName = new Map<string, Array<{ id: string; ts: number; effectiveForce: number }>>();
  const namesNeeded = new Set<string>();
  for (const ex of dataset.exercises) {
    if (ex.repCount <= 0 || ex.peakForce <= 0 || ex.isInaccurate) continue;
    const arr = byName.get(ex.exerciseName) ?? [];
    arr.push({ id: ex.id, ts: Date.parse(ex.createdAt), effectiveForce: computeEffectiveForce(ex).effectiveForce });
    byName.set(ex.exerciseName, arr);
    if (wanted.has(ex.id)) namesNeeded.add(ex.exerciseName);
  }

  const out = new Map<string, TypicalSetComparison>();
  for (const name of namesNeeded) {
    const history = byName.get(name)!;
    for (const set of history) {
      if (!wanted.has(set.id)) continue;
      const typicalEffectiveForce = typicalEffectiveForceBefore(history, set.ts, baselineWindowDays);
      out.set(set.id, { vsTypicalSetPct: vsTypicalPct(set.effectiveForce, typicalEffectiveForce), typicalEffectiveForce });
    }
  }
  return out;
}

/**
 * One number for a whole workout: the median vsTypicalSetPct across its scored lifts (signed
 * percent, 0 = a normal day). Day-level factors (sleep, recovery, illness) move every lift
 * together, while one lift's reading is mostly its own day-to-day noise, so the median is a far
 * steadier "was this a good day?" signal than any single lift. Null when fewer than 2 lifts
 * have a comparison.
 */
export function workoutVsTypicalPct(values: Array<number | null | undefined>): number | null {
  const scored = values.filter((v): v is number => typeof v === 'number');
  return scored.length >= 2 ? median(scored, 1) || 0 : null;
}

export interface SlidingHandicapResult<T extends { effectiveForce: number }> {
  score: number;
  windows: number;
  /** Sets kept by at least one window, in input order. */
  kept: T[];
}

/**
 * Baseline estimator that applies the exact same best-3-of-6 trimmed handicap used for
 * current capability to every run of 6 consecutive sets in the baseline pool, then
 * averages the window scores.
 *
 * Why not one handicap over the whole pool: the top 3 of ~30 sets is a far higher order
 * statistic than the top 3 of 6, so with unchanged strength the index would sit ~3-5%
 * below 100 (worse with noisier sets) and real gains would be hidden. Averaging equal-size
 * windows makes the baseline the expected value of the current estimator, so steady state
 * centers on 100 while still using every set in the 90-day window.
 */
export function computeSlidingHandicap<T extends { effectiveForce: number }>(
  setsChronological: T[],
  windowSize = HANDICAP_WINDOW_SETS
): SlidingHandicapResult<T> {
  const opts = { maxKeep: HANDICAP_KEEP_SETS, spikeThreshold: HANDICAP_SPIKE_THRESHOLD };
  if (setsChronological.length <= windowSize) {
    const single = computeTrimmedHandicap(setsChronological, opts);
    return { score: single.score, windows: single.kept.length > 0 ? 1 : 0, kept: single.kept };
  }
  const keptRefs = new Set<T>();
  let total = 0;
  const windows = setsChronological.length - windowSize + 1;
  for (let i = 0; i < windows; i++) {
    const w = computeTrimmedHandicap(setsChronological.slice(i, i + windowSize), opts);
    total += w.score;
    for (const k of w.kept) keptRefs.add(k);
  }
  return {
    score: round(total / windows, 1),
    windows,
    kept: setsChronological.filter((x) => keptRefs.has(x)),
  };
}

interface HandicapSetRef {
  date: string;
  band: string;
  effectiveForce: number;
  exerciseNote?: string;
  workoutNote?: string;
}

export interface BandReadiness {
  status: 'ready_to_step_up' | 'in_range' | 'heavy_build';
  band: string;
  recentSameBandSets: number;
  recentSameBandAvgFullReps: number;
  setsAtOrAbove28FullReps: number;
}

interface ExerciseContinuousSummary {
  exerciseName: string;
  totalSets: number;
  notedSetCount: number;
  latestDate: string;
  latestBand: string;
  bandReadiness: BandReadiness;
  baselineWindowDays: number;
  currentWindowSets: number;
  currentSetsKept: number;
  baselineWindowSets: number;
  baselineSetsKept: number;
  currentEffectiveForce: number;
  baselineEffectiveForce: number;
  bestEffectiveForce: number;
  bestEffectiveForceDate: string;
  rollingStrengthIndex: number; // 100 = current best-3-of-6 equals the sliding best-3-of-6 baseline average
  rollingDeltaPct: number; // rollingStrengthIndex - 100, as a signed percent for text summaries
  handicapBreakdown: {
    kept: HandicapSetRef[];
    droppedHigh: HandicapSetRef[];
    droppedLow: HandicapSetRef[];
  };
  currentWorkingForce: number;
  currentTop5PeakForce: number;
  currentMeanForce: number | null;
  currentFullReps: number;
  currentPartialReps: number;
  currentEffectiveReps: number;
  currentConcentricSec: number | null;
  currentEccentricSec: number | null;
  currentForceFullness: number | null;
  tempoDeltaSec: number | null;
  tempoShiftDetected: boolean;
}

function evaluateContinuousExercise(
  dataset: Dataset,
  setsChronological: HydratedExercise[],
  options: { baselineWindowDays: number; excludeNotedSets: boolean; includeSets: boolean }
) {
  const { windowMs, maxBackfillMs } = lookbackMs(options.baselineWindowDays);

  const annotated = setsChronological.map((ex) => {
    const workoutNote = dataset.workoutsById[ex.workoutId]?.note?.trim() || '';
    const exerciseNote = ex.note?.trim() || '';
    const { workingForce, effectiveReps, effectiveForce } = computeEffectiveForce(ex);
    return {
      ex,
      ts: Date.parse(ex.createdAt),
      exerciseNote,
      workoutNote,
      workingForce,
      effectiveReps,
      effectiveForce,
    };
  });

  // Only exclude exercise-specific notes when excludeNotedSets=true so a workout-level note
  // (e.g. a toe tweak on Split Squats) never discards unrelated healthy lifts from the same session.
  const cleanAll = options.excludeNotedSets
    ? annotated.filter((s) => !s.exerciseNote)
    : annotated;
  const usable = cleanAll.length > 0 ? cleanAll : annotated;

  type Annotated = (typeof annotated)[number];

  // Current capability vs. rolling baseline, as it stands right after the last set in `pool`.
  const computeIndexAsOf = (pool: Annotated[]) => {
    const latest = pool[pool.length - 1];
    // Current capability: best 3 of the last up-to-6 usable sets (dropping an unconfirmed #1 spike)
    const recentWindow = pool.slice(-Math.min(HANDICAP_WINDOW_SETS, pool.length));
    const currentHandicap = computeTrimmedHandicap(recentWindow, {
      maxKeep: HANDICAP_KEEP_SETS,
      spikeThreshold: HANDICAP_SPIKE_THRESHOLD,
    });

    // Rolling baseline: max(baselineWindowDays, at least 6 prior sets within maxBackfillMs)
    // so baseline stays an apples-to-apples best-3-of-6 even across lighter months / travel breaks.
    const recentStartTs = recentWindow[0].ts;
    const allPriorWithinMax = pool.filter(
      (s) => s.ts < recentStartTs && latest.ts - s.ts <= maxBackfillMs
    );
    const priorInWindow = allPriorWithinMax.filter((s) => latest.ts - s.ts <= windowMs);

    let baselinePool: Annotated[];
    if (priorInWindow.length >= HANDICAP_WINDOW_SETS) {
      baselinePool = priorInWindow;
    } else if (allPriorWithinMax.length > 0) {
      baselinePool = allPriorWithinMax.slice(-Math.min(HANDICAP_WINDOW_SETS, allPriorWithinMax.length));
    } else {
      // Very new lift (<7 total sets): compare against sets before latest 3 if available
      const recent3StartTs = pool[Math.max(0, pool.length - 3)].ts;
      const priorTo3 = pool.filter(
        (s) => s.ts < recent3StartTs && latest.ts - s.ts <= maxBackfillMs
      );
      baselinePool = priorTo3.length > 0 ? priorTo3 : recentWindow;
    }

    // Same best-3-of-6 estimator, averaged over every 6-set run in the baseline window.
    const baselineHandicap = computeSlidingHandicap(baselinePool);

    const currentEffectiveForce = currentHandicap.score || latest.effectiveForce;
    const baselineEffectiveForce = baselineHandicap.score || currentEffectiveForce;
    const rollingStrengthIndex =
      baselineEffectiveForce > 0
        ? round((currentEffectiveForce / baselineEffectiveForce) * 100, 1)
        : 100;
    return {
      latest,
      recentWindow,
      currentHandicap,
      baselinePool,
      baselineHandicap,
      currentEffectiveForce,
      baselineEffectiveForce,
      rollingStrengthIndex,
    };
  };


  // Per-set timeline: rollingStrengthIndex is the index as it stood right after each set,
  // computed exactly like the summary (so the final point equals the summary value).
  // Only built when requested; it is O(n^2) and discarded for "all"/muscle roll-ups.
  const scoredTimeline = options.includeSets
    ? annotated.map((item) => {
        const pool = usable.filter((p) => p.ts <= item.ts);
        const rollingStrengthIndex = pool.length > 0 ? computeIndexAsOf(pool).rollingStrengthIndex : null;
        const typicalEffectiveForce = typicalEffectiveForceBefore(usable, item.ts, options.baselineWindowDays);
        const vsTypicalSetPct = vsTypicalPct(item.effectiveForce, typicalEffectiveForce);
        return {
          date: item.ex.date,
          workoutId: item.ex.workoutId,
          band: item.ex.bandLabel,
          vsTypicalSetPct,
          typicalEffectiveForce,
          rollingStrengthIndex,
          rollingDeltaPct: rollingDeltaPct(rollingStrengthIndex),
          effectiveForce: item.effectiveForce,
          workingForce: item.workingForce,
          top5AvgPeakForce: item.ex.top5AvgPeakForce ?? item.ex.peakForce,
          peakForce: item.ex.peakForce,
          fullRepAvgMeanForce: item.ex.fullRepAvgMeanForce ?? null,
          fullReps: item.ex.fullRepCount ?? item.ex.repCount,
          partialReps: item.ex.partialRepCount ?? 0,
          effectiveReps: item.effectiveReps,
          totalReps: item.ex.repCount,
          totalForceScore: item.ex.totalForceScore,
          avgRepDurationSec: item.ex.avgRepDurationSec,
          avgConcentricSec: item.ex.avgConcentricSec ?? null,
          avgEccentricSec: item.ex.avgEccentricSec ?? null,
          forceFullness: item.ex.fullRepAvgForceFullness ?? null,
          timeAbove80PctPeakSec: item.ex.avgTimeAbove80PctPeakSec ?? null,
          exerciseNote: item.exerciseNote || undefined,
          workoutNote: item.workoutNote || undefined,
        };
      })
    : undefined;

  const {
    latest: latestItem,
    recentWindow,
    currentHandicap,
    baselinePool,
    baselineHandicap,
    currentEffectiveForce,
    baselineEffectiveForce,
    rollingStrengthIndex,
  } = computeIndexAsOf(usable);

  const bestItem = usable.reduce(
    (best, cur) => (cur.effectiveForce > best.effectiveForce ? cur : best),
    usable[0]
  );

  // Band readiness based on the latest up-to-3 usable sets on the current band
  const latestBand = latestItem.ex.bandLabel;
  const recent3 = usable.slice(-Math.min(3, usable.length));
  const sameBandRecent = recent3.filter((s) => s.ex.bandLabel === latestBand);
  const sameBandFullReps = sameBandRecent.map((s) => s.ex.fullRepCount ?? s.ex.repCount);
  const recentSameBandAvgFullReps = avgNums(sameBandFullReps, 1) ?? 0;
  const setsAtOrAbove28FullReps = sameBandFullReps.filter((r) => r >= 28).length;
  const readinessStatus: BandReadiness['status'] =
    setsAtOrAbove28FullReps >= 2
      ? 'ready_to_step_up'
      : recentSameBandAvgFullReps < 15
        ? 'heavy_build'
        : 'in_range';

  const bandReadiness: BandReadiness = {
    status: readinessStatus,
    band: latestBand,
    recentSameBandSets: sameBandRecent.length,
    recentSameBandAvgFullReps,
    setsAtOrAbove28FullReps,
  };

  const keptSets = currentHandicap.kept;
  const baselineTempo = avgNums(baselineHandicap.kept.map((s) => s.ex.avgRepDurationSec), 2);
  const recentTempo = avgNums(keptSets.map((s) => s.ex.avgRepDurationSec), 2);
  const tempoDeltaSec =
    baselineTempo !== null && recentTempo !== null ? round(recentTempo - baselineTempo, 2) : null;

  const toRef = (s: (typeof annotated)[number]): HandicapSetRef => ({
    date: s.ex.date,
    band: s.ex.bandLabel,
    effectiveForce: s.effectiveForce,
    exerciseNote: s.exerciseNote || undefined,
    workoutNote: s.workoutNote || undefined,
  });

  const summary: ExerciseContinuousSummary = {
    exerciseName: latestItem.ex.exerciseName,
    totalSets: annotated.length,
    notedSetCount: annotated.filter((s) => Boolean(s.exerciseNote || s.workoutNote)).length,
    latestDate: latestItem.ex.date,
    latestBand,
    bandReadiness,
    baselineWindowDays: options.baselineWindowDays,
    currentWindowSets: recentWindow.length,
    currentSetsKept: keptSets.length,
    baselineWindowSets: baselinePool.length,
    baselineSetsKept: baselineHandicap.kept.length,
    currentEffectiveForce,
    baselineEffectiveForce,
    bestEffectiveForce: bestItem.effectiveForce,
    bestEffectiveForceDate: bestItem.ex.date,
    rollingStrengthIndex,
    rollingDeltaPct: rollingDeltaPct(rollingStrengthIndex),
    handicapBreakdown: {
      kept: keptSets.map(toRef),
      droppedHigh: currentHandicap.droppedHigh.map(toRef),
      droppedLow: currentHandicap.droppedLow.map(toRef),
    },
    currentWorkingForce: avgNums(keptSets.map((s) => s.workingForce), 1) ?? latestItem.workingForce,
    currentTop5PeakForce:
      avgNums(keptSets.map((s) => s.ex.top5AvgPeakForce ?? s.ex.peakForce), 1) ??
      (latestItem.ex.top5AvgPeakForce ?? latestItem.ex.peakForce),
    currentMeanForce: avgNums(keptSets.map((s) => s.ex.fullRepAvgMeanForce), 1),
    currentFullReps:
      avgNums(keptSets.map((s) => s.ex.fullRepCount ?? s.ex.repCount), 1) ?? latestItem.ex.repCount,
    currentPartialReps: avgNums(keptSets.map((s) => s.ex.partialRepCount ?? 0), 1) ?? 0,
    currentEffectiveReps: avgNums(keptSets.map((s) => s.effectiveReps), 1) ?? latestItem.effectiveReps,
    currentConcentricSec: avgNums(keptSets.map((s) => s.ex.avgConcentricSec), 2),
    currentEccentricSec: avgNums(keptSets.map((s) => s.ex.avgEccentricSec), 2),
    currentForceFullness: avgNums(keptSets.map((s) => s.ex.fullRepAvgForceFullness), 3),
    tempoDeltaSec,
    tempoShiftDetected: tempoDeltaSec !== null && Math.abs(tempoDeltaSec) >= 0.5,
  };

  return {
    summary,
    timeline: scoredTimeline,
  };
}

export function buildStrengthIndex(
  dataset: Dataset,
  params: {
    exercise: string;
    startDate?: string;
    endDate?: string;
    bandFilter?: string;
    baselineWindowDays?: number;
    excludeNotedSets?: boolean;
    includeInaccurate?: boolean;
  }
) {
  const baselineWindowDays = params.baselineWindowDays ?? 90;
  const isAll = normalizeQuery(params.exercise) === 'all';
  const filtered = filterByDateRange(
    dataset.exercises.filter((ex) => {
      if (!isAll && !matchExerciseName(ex.exerciseName, params.exercise)) return false;
      if (ex.repCount <= 0 || ex.peakForce <= 0) return false;
      if (!params.includeInaccurate && ex.isInaccurate) return false;
      if (
        params.bandFilter &&
        !normalizeQuery(ex.bandLabel).includes(normalizeQuery(params.bandFilter))
      ) {
        return false;
      }
      return true;
    }),
    params.startDate,
    params.endDate
  ).sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  if (filtered.length === 0) {
    const available = Array.from(
      new Set(dataset.exercises.filter((e) => e.repCount > 0).map((e) => e.exerciseName))
    ).sort();
    return {
      query: params.exercise,
      matchedCount: 0,
      availableExercises: available,
      message: `No completed sets found matching "${params.exercise}".`,
    };
  }

  const byExercise = new Map<string, HydratedExercise[]>();
  for (const ex of filtered) {
    const arr = byExercise.get(ex.exerciseName) ?? [];
    arr.push(ex);
    byExercise.set(ex.exerciseName, arr);
  }

  const exercises = Array.from(byExercise.entries())
    .sort((a, b) => b[1].length - a[1].length)
    .map(([exerciseName, list]) => {
      const continuous = evaluateContinuousExercise(dataset, list, {
        baselineWindowDays,
        excludeNotedSets: Boolean(params.excludeNotedSets),
        includeSets: !isAll,
      });

      // Keep compact per-band diagnostics so user/Gemini can also see performance by band
      const byBand = new Map<string, HydratedExercise[]>();
      for (const ex of list) {
        const b = byBand.get(ex.bandLabel) ?? [];
        b.push(ex);
        byBand.set(ex.bandLabel, b);
      }

      const byBandSummary = Array.from(byBand.entries())
        .map(([band, bandSets]) => {
          const efs = bandSets.map((s) => computeEffectiveForce(s).effectiveForce);
          return {
            band,
            setCount: bandSets.length,
            firstDate: bandSets[0].date,
            latestDate: bandSets[bandSets.length - 1].date,
            avgEffectiveForce: avgNums(efs, 1),
            bestEffectiveForce: Math.max(...efs),
            avgTop5PeakForce: avgNums(bandSets.map((s) => s.top5AvgPeakForce ?? s.peakForce), 1),
            avgMeanForce: avgNums(bandSets.map((s) => s.fullRepAvgMeanForce), 1),
            avgFullReps: avgNums(bandSets.map((s) => s.fullRepCount ?? s.repCount), 1),
          };
        })
        .sort((a, b) => b.latestDate.localeCompare(a.latestDate));

      return {
        exerciseName,
        continuous: continuous.summary,
        byBand: byBandSummary,
        sets: continuous.timeline,
      };
    });

  return {
    query: params.exercise,
    baselineWindowDays,
    excludeNotedSets: Boolean(params.excludeNotedSets),
    methodology: {
      effectiveForce:
        'Cross-band force-capacity score: workingForce * (effectiveReps ^ 0.30), where workingForce = 0.40 * top5AvgPeakForce + 0.60 * fullRepAvgMeanForce and effectiveReps = fullReps + 0.35 * min(partialReps, 6). Smooth across band upgrades while giving capped credit for true X3 failure partials.',
      asymmetricTrimmedHandicap:
        'Golf-handicap + Olympic-trim estimator over the last 6 sets: drops #1 if >15% above #2 (unconfirmed spike), drops the bottom half (off-days), and averages the top 3. Baseline uses max(baselineWindowDays, at least 6 prior sets up to 2x window) and averages the same best-3-of-6 trimmed handicap over every run of 6 consecutive baseline sets, so unchanged strength centers on 100. Per-set rollingStrengthIndex in sets[] is the index as it stood right after that set.',
      vsTypicalSetPct:
        'Per set in sets[]: signed percent delta of this set vs. its typical set, (effectiveForce / typicalEffectiveForce - 1) * 100, where typicalEffectiveForce is the median effectiveForce of the sets before it in the same baseline lookback. 0 = a normal day, +17.5 = 17.5% above typical, -20.0 = 20% below typical. Unlike rollingStrengthIndex (a trend that ignores single off days by design), this judges one workout. Null with fewer than 3 prior sets. list_workouts and get_workout_details report the same per-set value plus workoutVsTypicalPct (the median across a workout\'s lifts).',
      rollingDeltaPct:
        'rollingStrengthIndex - 100 as a signed percent (113.2 -> +13.2, 89.8 -> -10.2), on continuous and on each set in sets[].',
      display:
        'In text recaps, show signed percentages: "+17.5% vs. typical" from vsTypicalSetPct / workoutVsTypicalPct, "+13.2% vs. baseline" from rollingDeltaPct. When charting progress over time, plot the base-100 rollingStrengthIndex (or raw effectiveForce), not the percent deltas.',
      bandReadiness:
        'ready_to_step_up when >=2 of last 3 sets on the current band hit >=28 full reps; heavy_build when recent same-band avg fullReps <15; in_range otherwise.',
      noteHandling:
        'Because the trimmed handicap already drops off-days automatically, excludeNotedSets defaults to false. When true, only exercise-specific notes are excluded (never whole-workout notes). Both exerciseNote and workoutNote are surfaced for context.',
    },
    exercises,
  };
}

interface MuscleWeight {
  exercisePattern: string;
  weight: number;
}

interface MuscleGroupDef {
  muscle: string;
  category: 'Push' | 'Pull' | 'Legs';
  contributors: MuscleWeight[];
}

// Excludes Front Squat; tailored to active X3 Force lifts
const X3_MUSCLE_MAP: MuscleGroupDef[] = [
  {
    muscle: 'Chest',
    category: 'Push',
    contributors: [{ exercisePattern: 'chest press', weight: 1.0 }],
  },
  {
    muscle: 'Triceps',
    category: 'Push',
    contributors: [
      { exercisePattern: 'tricep press', weight: 0.7 },
      { exercisePattern: 'chest press', weight: 0.2 },
      { exercisePattern: 'overhead press', weight: 0.1 },
    ],
  },
  {
    muscle: 'Shoulders',
    category: 'Push',
    contributors: [
      { exercisePattern: 'overhead press', weight: 0.75 },
      { exercisePattern: 'chest press', weight: 0.25 },
    ],
  },
  {
    muscle: 'Back',
    category: 'Pull',
    contributors: [
      { exercisePattern: 'bentover row', weight: 0.65 },
      { exercisePattern: 'deadlift', weight: 0.35 },
    ],
  },
  {
    muscle: 'Biceps',
    category: 'Pull',
    contributors: [
      { exercisePattern: 'bicep curl', weight: 0.75 },
      { exercisePattern: 'bentover row', weight: 0.25 },
    ],
  },
  {
    muscle: 'Quads',
    category: 'Legs',
    contributors: [
      { exercisePattern: 'split squat l', weight: 0.5 },
      { exercisePattern: 'split squat r', weight: 0.5 },
    ],
  },
  {
    muscle: 'Posterior Chain',
    category: 'Legs',
    contributors: [
      { exercisePattern: 'deadlift', weight: 0.7 },
      { exercisePattern: 'split squat l', weight: 0.15 },
      { exercisePattern: 'split squat r', weight: 0.15 },
    ],
  },
  {
    muscle: 'Calves',
    category: 'Legs',
    contributors: [{ exercisePattern: 'calf raise', weight: 1.0 }],
  },
];

export function buildMuscleStrength(
  dataset: Dataset,
  params: {
    baselineWindowDays?: number;
    excludeNotedSets?: boolean;
    includeInaccurate?: boolean;
  } = {}
) {
  const baselineWindowDays = params.baselineWindowDays ?? 90;
  const excludeNotedSets = params.excludeNotedSets ?? false;

  // Group completed sets by exerciseName, explicitly excluding Front Squat
  const byExercise = new Map<string, HydratedExercise[]>();
  for (const ex of dataset.exercises) {
    if (ex.repCount <= 0 || ex.peakForce <= 0) continue;
    if (!params.includeInaccurate && ex.isInaccurate) continue;
    if (normalizeQuery(ex.exerciseName).includes('front squat')) continue;
    const arr = byExercise.get(ex.exerciseName) ?? [];
    arr.push(ex);
    byExercise.set(ex.exerciseName, arr);
  }

  const exerciseSummaries: ExerciseContinuousSummary[] = [];
  for (const [, list] of byExercise.entries()) {
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const res = evaluateContinuousExercise(dataset, list, {
      baselineWindowDays,
      excludeNotedSets,
      includeSets: false,
    });
    exerciseSummaries.push(res.summary);
  }

  // Pick the best matching exercise summary for a canonical pattern (preferring most sets if variants exist)
  const findExerciseForPattern = (pattern: string): ExerciseContinuousSummary | undefined => {
    const matches = exerciseSummaries
      .filter((e) => matchExerciseName(e.exerciseName, pattern))
      .sort((a, b) => b.totalSets - a.totalSets);
    return matches[0];
  };

  // The map matches lifts by name, so a renamed or new lift silently drops out of every
  // score. Report both directions so the model (and you) can see when that happens.
  const patterns = Array.from(new Set(X3_MUSCLE_MAP.flatMap((d) => d.contributors.map((c) => c.exercisePattern))));
  const unmappedExercises = exerciseSummaries
    .map((e) => e.exerciseName)
    .filter((name) => !patterns.some((p) => matchExerciseName(name, p)))
    .sort();
  const unmatchedPatterns = patterns.filter((p) => !findExerciseForPattern(p));

  const muscles = X3_MUSCLE_MAP.map((def) => {
    const active = def.contributors
      .map((c) => {
        const found = findExerciseForPattern(c.exercisePattern);
        return found ? { exercise: found, weight: c.weight } : null;
      })
      .filter((x): x is { exercise: ExerciseContinuousSummary; weight: number } => x !== null);

    if (active.length === 0) {
      return {
        muscle: def.muscle,
        category: def.category,
        score: null,
        rollingDeltaPct: null,
        contributors: [],
      };
    }

    const totalWeight = active.reduce((sum, a) => sum + a.weight, 0);
    const weightedScore = round(
      active.reduce((sum, a) => sum + a.exercise.rollingStrengthIndex * (a.weight / totalWeight), 0),
      1
    );

    return {
      muscle: def.muscle,
      category: def.category,
      score: weightedScore,
      rollingDeltaPct: rollingDeltaPct(weightedScore),
      contributors: active.map((a) => ({
        exercise: a.exercise.exerciseName,
        weight: round(a.weight / totalWeight, 2),
        rollingStrengthIndex: a.exercise.rollingStrengthIndex,
        rollingDeltaPct: a.exercise.rollingDeltaPct,
        currentEffectiveForce: a.exercise.currentEffectiveForce,
        baselineEffectiveForce: a.exercise.baselineEffectiveForce,
        latestBand: a.exercise.latestBand,
        latestDate: a.exercise.latestDate,
      })),
    };
  });

  const categoryScores: Record<'Push' | 'Pull' | 'Legs', number | null> = {
    Push: avgNums(muscles.filter((m) => m.category === 'Push').map((m) => m.score), 1),
    Pull: avgNums(muscles.filter((m) => m.category === 'Pull').map((m) => m.score), 1),
    Legs: avgNums(muscles.filter((m) => m.category === 'Legs').map((m) => m.score), 1),
  };

  const overallScore = avgNums(
    [categoryScores.Push, categoryScores.Pull, categoryScores.Legs],
    1
  );

  /** A base-100 rollup score with its signed percent companion, side by side. */
  const scored = (score: number | null) => ({ score, rollingDeltaPct: rollingDeltaPct(score) });

  // Split Squat L vs R symmetry
  const splitL = findExerciseForPattern('split squat l');
  const splitR = findExerciseForPattern('split squat r');
  const symmetry =
    splitL && splitR
      ? {
          splitSquatLeftEffectiveForce: splitL.currentEffectiveForce,
          splitSquatRightEffectiveForce: splitR.currentEffectiveForce,
          leftVsRightDiffPct: round(
            ((splitL.currentEffectiveForce - splitR.currentEffectiveForce) /
              Math.max(1, splitR.currentEffectiveForce)) *
              100,
            1
          ),
          strongerSide:
            Math.abs(splitL.currentEffectiveForce - splitR.currentEffectiveForce) < 1
              ? 'balanced'
              : splitL.currentEffectiveForce > splitR.currentEffectiveForce
                ? 'Left'
                : 'Right',
        }
      : null;

  return {
    overall: scored(overallScore),
    categories: {
      Push: scored(categoryScores.Push),
      Pull: scored(categoryScores.Pull),
      Legs: scored(categoryScores.Legs),
    },
    baselineWindowDays,
    excludeNotedSets,
    excludedExercises: ['Front Squat'],
    unmappedExercises,
    unmatchedPatterns,
    ...(unmappedExercises.length > 0 || unmatchedPatterns.length > 0
      ? {
          mappingWarning:
            'Some lifts are not counted in any muscle score: unmappedExercises have data but match no muscle-map ' +
            'pattern (renamed or new lifts), and unmatchedPatterns match no lift with data. Use get_strength_index for those lifts.',
        }
      : {}),
    muscles,
    symmetry,
    exercises: exerciseSummaries.sort((a, b) => b.rollingStrengthIndex - a.rollingStrengthIndex),
    methodology: {
      scale: `100 = current best-3-of-6 trimmed handicap equals the average best-3-of-6 handicap across every 6-set run in max(${baselineWindowDays}d, at least 6 prior sets) for each lift.`,
      asymmetricTrimmedHandicap:
        'Best 3 of last 6 sets after dropping an unconfirmed #1 high outlier (>15% above #2). Automatically ignores tired/off-days and one-off sensor spikes without discarding healthy lifts from workouts with a single-lift injury note.',
      effectiveForce:
        'Continuous cross-band workingForce * (effectiveReps ^ 0.30), where workingForce = 0.40 * top5AvgPeakForce + 0.60 * fullRepAvgMeanForce and effectiveReps = fullReps + 0.35 * min(partialReps, 6).',
      bandReadiness:
        'Per-exercise step-up status: ready_to_step_up (>=2 of last 3 same-band sets >=28 full reps), in_range (15-27), or heavy_build (<15).',
      rollup:
        'Exercise scores map into 8 muscle groups (Front Squat excluded) -> averaged into Push, Pull, and Legs -> averaged into Overall X3 Strength Score (overall.score).',
      rollingDeltaPct:
        'Signed percent companion to each base-100 score: index - 100 (113.2 -> +13.2, 89.8 -> -10.2). Every rollup carries it next to its base-100 value: overall and each of categories.Push/Pull/Legs are { score, rollingDeltaPct }; each muscle has score + rollingDeltaPct; each contributor and exercise has rollingStrengthIndex + rollingDeltaPct.',
      display:
        'In text recaps, show signed percentages such as "+13.2% vs. baseline" from the rollingDeltaPct fields. When charting progress over time, plot the base-100 scores / rollingStrengthIndex (or effectiveForce from get_strength_index), not the percent deltas.',
    },
  };
}

export function comparePeriods(
  dataset: Dataset,
  periodA: { startDate: string; endDate: string; label?: string },
  periodB: { startDate: string; endDate: string; label?: string }
) {
  const summarizePeriod = (startDate: string, endDate: string, label: string) => {
    const workouts = filterByDateRange(dataset.workouts, startDate, endDate);
    const sets = filterByDateRange(
      dataset.exercises.filter((e) => e.repCount > 0 && !e.isInaccurate),
      startDate,
      endDate
    );
    const spanDays = Math.max(
      1,
      (Date.parse(endDate) - Date.parse(startDate)) / (1000 * 60 * 60 * 24) + 1
    );

    const byExercise: Record<
      string,
      {
        sets: number;
        medianEffectiveForce: number;
        avgEffectiveForce: number;
        medianPeakForce: number;
        avgPeakForce: number;
        maxPeakForce: number;
        avgTotalForceScore: number;
        avgReps: number;
        avgFullReps: number;
        byBand: Array<{
          band: string;
          sets: number;
          medianEffectiveForce: number;
          avgEffectiveForce: number;
          medianPeakForce: number;
          medianFullReps: number;
        }>;
      }
    > = {};

    const grouped = new Map<string, HydratedExercise[]>();
    for (const s of sets) {
      const arr = grouped.get(s.exerciseName) ?? [];
      arr.push(s);
      grouped.set(s.exerciseName, arr);
    }

    for (const [name, list] of grouped.entries()) {
      const efs = list.map((b) => computeEffectiveForce(b).effectiveForce);
      const peaks = list.map((b) => b.peakForce);

      const bandMap = new Map<string, HydratedExercise[]>();
      for (const s of list) {
        const arr = bandMap.get(s.bandLabel) ?? [];
        arr.push(s);
        bandMap.set(s.bandLabel, arr);
      }
      const byBand = Array.from(bandMap.entries())
        .map(([band, bList]) => {
          const bEfs = bList.map((b) => computeEffectiveForce(b).effectiveForce);
          return {
            band,
            sets: bList.length,
            medianEffectiveForce: median(bEfs, 1),
            avgEffectiveForce: round(bEfs.reduce((a, b) => a + b, 0) / bEfs.length, 1),
            medianPeakForce: median(bList.map((b) => b.peakForce), 1),
            medianFullReps: median(bList.map((b) => b.fullRepCount ?? b.repCount), 1),
          };
        })
        .sort((a, b) => b.sets - a.sets);

      byExercise[name] = {
        sets: list.length,
        medianEffectiveForce: median(efs, 1),
        avgEffectiveForce: round(efs.reduce((a, b) => a + b, 0) / efs.length, 1),
        medianPeakForce: median(peaks, 1),
        avgPeakForce: round(peaks.reduce((a, b) => a + b, 0) / peaks.length, 1),
        maxPeakForce: Math.max(...peaks),
        avgTotalForceScore: round(
          list.reduce((a, b) => a + b.totalForceScore, 0) / list.length,
          2
        ),
        avgReps: round(list.reduce((a, b) => a + b.repCount, 0) / list.length, 1),
        avgFullReps: round(
          list.reduce((a, b) => a + (b.fullRepCount ?? b.repCount), 0) / list.length,
          1
        ),
        byBand,
      };
    }

    return {
      label,
      startDate,
      endDate,
      days: Math.round(spanDays),
      workoutCount: workouts.length,
      workoutsPerWeek: round((workouts.length / spanDays) * 7, 2),
      completedSets: sets.length,
      avgWorkoutForceScore:
        workouts.length > 0
          ? round(
              workouts.reduce((s, w) => s + w.workoutTotalForceScore, 0) / workouts.length,
              2
            )
          : 0,
      avgActiveDurationSec:
        workouts.length > 0
          ? round(
              workouts.reduce((s, w) => s + w.activeDurationSec, 0) / workouts.length,
              1
            )
          : 0,
      byExercise,
    };
  };

  const a = summarizePeriod(
    periodA.startDate,
    periodA.endDate,
    periodA.label ?? `${periodA.startDate} to ${periodA.endDate}`
  );
  const b = summarizePeriod(
    periodB.startDate,
    periodB.endDate,
    periodB.label ?? `${periodB.startDate} to ${periodB.endDate}`
  );

  const exerciseNames = Array.from(
    new Set([...Object.keys(a.byExercise), ...Object.keys(b.byExercise)])
  ).sort();

  const deltas = exerciseNames
    .filter((name) => a.byExercise[name] && b.byExercise[name])
    .map((name) => {
      const ea = a.byExercise[name];
      const eb = b.byExercise[name];
      const pct = (oldVal: number, newVal: number) =>
        oldVal > 0 ? round(((newVal - oldVal) / oldVal) * 100, 1) : null;
      return {
        exercise: name,
        medianEffectiveForceDelta: round(eb.medianEffectiveForce - ea.medianEffectiveForce, 1),
        medianEffectiveForcePct: pct(ea.medianEffectiveForce, eb.medianEffectiveForce),
        avgEffectiveForceDelta: round(eb.avgEffectiveForce - ea.avgEffectiveForce, 1),
        avgEffectiveForcePct: pct(ea.avgEffectiveForce, eb.avgEffectiveForce),
        medianPeakForceDelta: round(eb.medianPeakForce - ea.medianPeakForce, 1),
        avgPeakForceDelta: round(eb.avgPeakForce - ea.avgPeakForce, 1),
        avgPeakForcePct: pct(ea.avgPeakForce, eb.avgPeakForce),
        avgTotalForceScoreDelta: round(eb.avgTotalForceScore - ea.avgTotalForceScore, 2),
        avgTotalForceScorePct: pct(ea.avgTotalForceScore, eb.avgTotalForceScore),
        avgRepsDelta: round(eb.avgReps - ea.avgReps, 1),
      };
    });

  return { periodA: a, periodB: b, exerciseDeltasBvsA: deltas };
}
