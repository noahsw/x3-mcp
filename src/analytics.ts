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

export async function loadDataset(): Promise<Dataset> {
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

  const exercisesByWorkout: Record<string, HydratedExercise[]> = {};
  const exercises: HydratedExercise[] = Object.values(rawExercises)
    .map((ex) => {
      const cfg = exerciseConfigs[ex.exerciseConfigId];
      const hydrated: HydratedExercise = {
        ...ex,
        exerciseName: cfg?.name ?? fallbackNameFromId(ex.exerciseConfigId),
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
  if (normName === normQuery || normName.includes(normQuery)) return true;
  const queryWords = normQuery.split(' ').filter(Boolean);
  return queryWords.every((w) => normName.includes(w));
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
  const matched = filterByDateRange(
    dataset.exercises.filter((ex) => {
      if (!matchExerciseName(ex.exerciseName, params.exercise)) return false;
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
  repCount: number;
}): { workingForce: number; effectiveForce: number } {
  const top5 = ex.top5AvgPeakForce ?? ex.peakForce;
  const meanForce = ex.fullRepAvgMeanForce ?? top5;
  const workingForce = round(0.5 * top5 + 0.5 * meanForce, 1);
  const fullReps = Math.max(1, ex.fullRepCount ?? ex.repCount);
  const effectiveForce = round(workingForce * Math.pow(fullReps, 0.12), 1);
  return { workingForce, effectiveForce };
}

function avgNums(nums: Array<number | undefined | null>, decimals = 2): number | null {
  const valid = nums.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (valid.length === 0) return null;
  return round(valid.reduce((a, b) => a + b, 0) / valid.length, decimals);
}

interface ExerciseContinuousSummary {
  exerciseName: string;
  totalSets: number;
  notedSetCount: number;
  latestDate: string;
  latestBand: string;
  baselineWindowDays: number;
  currentSetsUsed: number;
  baselineSetsUsed: number;
  currentEffectiveForce: number;
  baselineEffectiveForce: number;
  bestEffectiveForce: number;
  bestEffectiveForceDate: string;
  rollingStrengthIndex: number; // 100 = rolling baseline window
  currentWorkingForce: number;
  currentTop5PeakForce: number;
  currentMeanForce: number | null;
  currentFullReps: number;
  currentPartialReps: number;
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
  const windowMs = options.baselineWindowDays * 24 * 60 * 60 * 1000;

  const annotated = setsChronological.map((ex) => {
    const workoutNote = dataset.workoutsById[ex.workoutId]?.note?.trim() || '';
    const exNote = ex.note?.trim() || '';
    const combinedNote = [exNote, workoutNote].filter(Boolean).join(' | ');
    const { workingForce, effectiveForce } = computeEffectiveForce(ex);
    return {
      ex,
      ts: Date.parse(ex.createdAt),
      note: combinedNote,
      workingForce,
      effectiveForce,
    };
  });

  const cleanAll = options.excludeNotedSets ? annotated.filter((s) => !s.note) : annotated;
  const usable = cleanAll.length > 0 ? cleanAll : annotated;

  // Score each set against its preceding rolling baseline window (continuous across band switches!)
  const scoredTimeline = annotated.map((item) => {
    const priorInWindow = usable.filter(
      (p) => p.ts < item.ts && item.ts - p.ts <= windowMs
    );
    const baselineEf =
      avgNums(priorInWindow.map((p) => p.effectiveForce), 1) ?? item.effectiveForce;
    const rollingStrengthIndex =
      baselineEf > 0 ? round((item.effectiveForce / baselineEf) * 100, 1) : 100;

    return {
      date: item.ex.date,
      workoutId: item.ex.workoutId,
      band: item.ex.bandLabel,
      rollingStrengthIndex,
      effectiveForce: item.effectiveForce,
      workingForce: item.workingForce,
      top5AvgPeakForce: item.ex.top5AvgPeakForce ?? item.ex.peakForce,
      peakForce: item.ex.peakForce,
      fullRepAvgMeanForce: item.ex.fullRepAvgMeanForce ?? null,
      fullReps: item.ex.fullRepCount ?? item.ex.repCount,
      partialReps: item.ex.partialRepCount ?? 0,
      totalReps: item.ex.repCount,
      totalForceScore: item.ex.totalForceScore,
      avgRepDurationSec: item.ex.avgRepDurationSec,
      avgConcentricSec: item.ex.avgConcentricSec ?? null,
      avgEccentricSec: item.ex.avgEccentricSec ?? null,
      forceFullness: item.ex.fullRepAvgForceFullness ?? null,
      timeAbove80PctPeakSec: item.ex.avgTimeAbove80PctPeakSec ?? null,
      note: item.note || undefined,
    };
  });

  // Current strength = latest up to 3 clean sets; Rolling baseline = prior clean sets within baselineWindowDays
  const latestItem = usable[usable.length - 1];
  const recentCount = Math.min(3, usable.length);
  const recentSlice = usable.slice(-recentCount);
  const recentStartTs = recentSlice[0].ts;

  const priorWindowSlice = usable.filter(
    (s) => s.ts < recentStartTs && latestItem.ts - s.ts <= windowMs
  );
  // If all recent sets are the only sets inside the window (e.g. <4 sets total), fall back to earliest set(s) in window
  const fallbackWindowSlice = usable.filter((s) => latestItem.ts - s.ts <= windowMs);
  const baselineSlice =
    priorWindowSlice.length > 0
      ? priorWindowSlice
      : fallbackWindowSlice.slice(0, Math.max(1, fallbackWindowSlice.length - 1));

  const currentEffectiveForce = avgNums(recentSlice.map((s) => s.effectiveForce), 1) ?? latestItem.effectiveForce;
  const baselineEffectiveForce = avgNums(baselineSlice.map((s) => s.effectiveForce), 1) ?? currentEffectiveForce;
  const rollingStrengthIndex =
    baselineEffectiveForce > 0
      ? round((currentEffectiveForce / baselineEffectiveForce) * 100, 1)
      : 100;

  const bestItem = usable.reduce(
    (best, cur) => (cur.effectiveForce > best.effectiveForce ? cur : best),
    usable[0]
  );

  const baselineTempo = avgNums(baselineSlice.map((s) => s.ex.avgRepDurationSec), 2);
  const recentTempo = avgNums(recentSlice.map((s) => s.ex.avgRepDurationSec), 2);
  const tempoDeltaSec =
    baselineTempo !== null && recentTempo !== null ? round(recentTempo - baselineTempo, 2) : null;

  const summary: ExerciseContinuousSummary = {
    exerciseName: latestItem.ex.exerciseName,
    totalSets: annotated.length,
    notedSetCount: annotated.filter((s) => Boolean(s.note)).length,
    latestDate: latestItem.ex.date,
    latestBand: latestItem.ex.bandLabel,
    baselineWindowDays: options.baselineWindowDays,
    currentSetsUsed: recentSlice.length,
    baselineSetsUsed: baselineSlice.length,
    currentEffectiveForce,
    baselineEffectiveForce,
    bestEffectiveForce: bestItem.effectiveForce,
    bestEffectiveForceDate: bestItem.ex.date,
    rollingStrengthIndex,
    currentWorkingForce: avgNums(recentSlice.map((s) => s.workingForce), 1) ?? latestItem.workingForce,
    currentTop5PeakForce:
      avgNums(recentSlice.map((s) => s.ex.top5AvgPeakForce ?? s.ex.peakForce), 1) ??
      (latestItem.ex.top5AvgPeakForce ?? latestItem.ex.peakForce),
    currentMeanForce: avgNums(recentSlice.map((s) => s.ex.fullRepAvgMeanForce), 1),
    currentFullReps: avgNums(recentSlice.map((s) => s.ex.fullRepCount ?? s.ex.repCount), 1) ?? latestItem.ex.repCount,
    currentPartialReps: avgNums(recentSlice.map((s) => s.ex.partialRepCount ?? 0), 1) ?? 0,
    currentConcentricSec: avgNums(recentSlice.map((s) => s.ex.avgConcentricSec), 2),
    currentEccentricSec: avgNums(recentSlice.map((s) => s.ex.avgEccentricSec), 2),
    currentForceFullness: avgNums(recentSlice.map((s) => s.ex.fullRepAvgForceFullness), 3),
    tempoDeltaSec,
    tempoShiftDetected: tempoDeltaSec !== null && Math.abs(tempoDeltaSec) >= 0.5,
  };

  return {
    summary,
    timeline: options.includeSets ? scoredTimeline : undefined,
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
        'Cross-band force-capacity score in lbs-equivalent: workingForce * (fullReps ^ 0.12), where workingForce = 0.5 * top5AvgPeakForce + 0.5 * fullRepAvgMeanForce. Stays continuous across band upgrades and Original -> ParaForce switches.',
      rollingStrengthIndex: `100 = rolling baseline mean effectiveForce of clean sets in the prior ${baselineWindowDays} days (so technique/equipment changes like belt calves, tricep pushdowns, or wrist straps naturally recalibrate instead of locking to Day 1 forever).`,
      fullVsPartialReps:
        'Full reps reach >= 85% of top5AvgPeakForce; diminishing-range partials are tracked separately so extra partials never drag down strength.',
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
  const excludeNotedSets = params.excludeNotedSets ?? true;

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
      contributors: active.map((a) => ({
        exercise: a.exercise.exerciseName,
        weight: round(a.weight / totalWeight, 2),
        rollingStrengthIndex: a.exercise.rollingStrengthIndex,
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

  const overallStrengthScore = avgNums(
    [categoryScores.Push, categoryScores.Pull, categoryScores.Legs],
    1
  );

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
    overallStrengthScore,
    categories: categoryScores,
    baselineWindowDays,
    excludeNotedSets,
    excludedExercises: ['Front Squat'],
    muscles,
    symmetry,
    exercises: exerciseSummaries.sort((a, b) => b.rollingStrengthIndex - a.rollingStrengthIndex),
    methodology: {
      scale: `100 = your rolling ${baselineWindowDays}-day baseline across each lift (uncapped upward; >100 = stronger than your prior ${baselineWindowDays}-day average, <100 = dip/fatigue).`,
      effectiveForce:
        'Continuous cross-band workingForce * (fullReps ^ 0.12), where workingForce = 0.5 * top5AvgPeakForce + 0.5 * fullRepAvgMeanForce.',
      rollup:
        'Exercise scores map into 8 muscle groups (Front Squat excluded) -> averaged into Push, Pull, and Legs -> averaged into Overall X3 Strength Score.',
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
        avgPeakForce: number;
        maxPeakForce: number;
        avgEffectiveForce: number;
        avgTotalForceScore: number;
        avgReps: number;
        avgFullReps: number;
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
      byExercise[name] = {
        sets: list.length,
        avgPeakForce: round(list.reduce((a, b) => a + b.peakForce, 0) / list.length, 1),
        maxPeakForce: Math.max(...list.map((b) => b.peakForce)),
        avgEffectiveForce: round(efs.reduce((a, b) => a + b, 0) / efs.length, 1),
        avgTotalForceScore: round(
          list.reduce((a, b) => a + b.totalForceScore, 0) / list.length,
          2
        ),
        avgReps: round(list.reduce((a, b) => a + b.repCount, 0) / list.length, 1),
        avgFullReps: round(
          list.reduce((a, b) => a + (b.fullRepCount ?? b.repCount), 0) / list.length,
          1
        ),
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
        avgEffectiveForceDelta: round(eb.avgEffectiveForce - ea.avgEffectiveForce, 1),
        avgEffectiveForcePct: pct(ea.avgEffectiveForce, eb.avgEffectiveForce),
        avgPeakForceDelta: round(eb.avgPeakForce - ea.avgPeakForce, 1),
        avgPeakForcePct: pct(ea.avgPeakForce, eb.avgPeakForce),
        avgTotalForceScoreDelta: round(eb.avgTotalForceScore - ea.avgTotalForceScore, 2),
        avgTotalForceScorePct: pct(ea.avgTotalForceScore, eb.avgTotalForceScore),
        avgRepsDelta: round(eb.avgReps - ea.avgReps, 1),
      };
    });

  return { periodA: a, periodB: b, exerciseDeltasBvsA: deltas };
}
