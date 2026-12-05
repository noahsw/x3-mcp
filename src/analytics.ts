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

export function buildStrengthIndex(
  dataset: Dataset,
  params: {
    exercise: string;
    startDate?: string;
    endDate?: string;
    bandFilter?: string;
    excludeNotedSets?: boolean;
    includeInaccurate?: boolean;
  }
) {
  const isAll = normalizeQuery(params.exercise) === 'all';
  const filtered = filterByDateRange(
    dataset.exercises.filter((ex) => {
      if (!isAll && !matchExerciseName(ex.exerciseName, params.exercise)) return false;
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

  const avgNum = (nums: Array<number | undefined>, decimals = 2): number | null => {
    const valid = nums.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    if (valid.length === 0) return null;
    return round(valid.reduce((a, b) => a + b, 0) / valid.length, decimals);
  };

  const scoreBandGroup = (sets: HydratedExercise[]) => {
    const annotated = sets.map((ex) => {
      const workoutNote = dataset.workoutsById[ex.workoutId]?.note?.trim() || '';
      const exNote = ex.note?.trim() || '';
      const combinedNote = [exNote, workoutNote].filter(Boolean).join(' | ');
      return { ex, note: combinedNote };
    });

    const cleanPool = params.excludeNotedSets
      ? annotated.filter((s) => !s.note)
      : annotated;
    const baselineSlice = (cleanPool.length > 0 ? cleanPool : annotated).slice(
      0,
      Math.min(3, (cleanPool.length > 0 ? cleanPool : annotated).length)
    );

    const baselineTop5Peak =
      avgNum(baselineSlice.map((s) => s.ex.top5AvgPeakForce ?? s.ex.peakForce), 1) ?? 1;
    const baselineMeanForce = avgNum(
      baselineSlice.map((s) => s.ex.fullRepAvgMeanForce),
      1
    );
    const baselineFullReps = Math.max(
      1,
      avgNum(baselineSlice.map((s) => s.ex.fullRepCount ?? s.ex.repCount), 1) ?? 1
    );

    const scoredSets = annotated.map(({ ex, note }) => {
      const top5 = ex.top5AvgPeakForce ?? ex.peakForce;
      const fullReps = ex.fullRepCount ?? ex.repCount;
      const peakRatio = baselineTop5Peak > 0 ? top5 / baselineTop5Peak : 1;
      const meanRatio =
        baselineMeanForce && ex.fullRepAvgMeanForce
          ? ex.fullRepAvgMeanForce / baselineMeanForce
          : peakRatio;
      const forceRatio = 0.5 * peakRatio + 0.5 * meanRatio;
      const capacityFactor = 1 + 0.25 * Math.log2(Math.max(1, fullReps) / baselineFullReps);
      const bandStrengthIndex = round(100 * forceRatio * capacityFactor, 1);

      return {
        date: ex.date,
        workoutId: ex.workoutId,
        bandStrengthIndex,
        top5AvgPeakForce: top5,
        peakForce: ex.peakForce,
        fullRepAvgMeanForce: ex.fullRepAvgMeanForce ?? null,
        fullReps,
        partialReps: ex.partialRepCount ?? 0,
        totalReps: ex.repCount,
        totalForceScore: ex.totalForceScore,
        avgRepDurationSec: ex.avgRepDurationSec,
        avgConcentricSec: ex.avgConcentricSec ?? null,
        avgEccentricSec: ex.avgEccentricSec ?? null,
        forceFullness: ex.fullRepAvgForceFullness ?? null,
        timeAbove80PctPeakSec: ex.avgTimeAbove80PctPeakSec ?? null,
        note: note || undefined,
      };
    });

    const usable = params.excludeNotedSets ? scoredSets.filter((s) => !s.note) : scoredSets;
    const trendSource = usable.length > 0 ? usable : scoredSets;
    const windowSize = Math.min(3, Math.max(1, Math.floor(trendSource.length / 2)));
    const early = trendSource.slice(0, windowSize);
    const recent = trendSource.slice(-windowSize);

    const earlyTempo = avgNum(early.map((s) => s.avgRepDurationSec), 2);
    const recentTempo = avgNum(recent.map((s) => s.avgRepDurationSec), 2);
    const tempoDeltaSec =
      earlyTempo !== null && recentTempo !== null ? round(recentTempo - earlyTempo, 2) : null;

    const recentIndex = avgNum(recent.map((s) => s.bandStrengthIndex), 1);
    const earlyIndex = avgNum(early.map((s) => s.bandStrengthIndex), 1);
    const peakIndex = Math.max(...trendSource.map((s) => s.bandStrengthIndex));
    const peakSet = trendSource.find((s) => s.bandStrengthIndex === peakIndex);

    return {
      setCount: scoredSets.length,
      notedSetCount: scoredSets.filter((s) => Boolean(s.note)).length,
      dateRange: {
        firstDate: scoredSets[0].date,
        latestDate: scoredSets[scoredSets.length - 1].date,
      },
      baseline: {
        setsUsed: baselineSlice.length,
        top5AvgPeakForce: baselineTop5Peak,
        fullRepAvgMeanForce: baselineMeanForce,
        fullReps: baselineFullReps,
      },
      summary: {
        latestBandStrengthIndex: trendSource[trendSource.length - 1].bandStrengthIndex,
        recentAvgIndex: recentIndex,
        earlyAvgIndex: earlyIndex,
        indexDeltaRecentVsEarly:
          recentIndex !== null && earlyIndex !== null ? round(recentIndex - earlyIndex, 1) : null,
        peakBandStrengthIndex: peakIndex,
        peakDate: peakSet?.date ?? null,
        recentAvgTop5PeakForce: avgNum(recent.map((s) => s.top5AvgPeakForce), 1),
        recentAvgMeanForce: avgNum(recent.map((s) => s.fullRepAvgMeanForce ?? undefined), 1),
        recentAvgFullReps: avgNum(recent.map((s) => s.fullReps), 1),
        recentAvgPartialReps: avgNum(recent.map((s) => s.partialReps), 1),
        recentAvgForceFullness: avgNum(recent.map((s) => s.forceFullness ?? undefined), 3),
        recentAvgConcentricSec: avgNum(recent.map((s) => s.avgConcentricSec ?? undefined), 2),
        recentAvgEccentricSec: avgNum(recent.map((s) => s.avgEccentricSec ?? undefined), 2),
        tempoDeltaSec,
        tempoShiftDetected: tempoDeltaSec !== null && Math.abs(tempoDeltaSec) >= 0.5,
      },
      sets: isAll ? undefined : scoredSets,
    };
  };

  // Group by exerciseName -> bandLabel
  const byExercise = new Map<string, HydratedExercise[]>();
  for (const ex of filtered) {
    const arr = byExercise.get(ex.exerciseName) ?? [];
    arr.push(ex);
    byExercise.set(ex.exerciseName, arr);
  }

  const exercises = Array.from(byExercise.entries())
    .sort((a, b) => b[1].length - a[1].length)
    .map(([exerciseName, list]) => {
      const byBand = new Map<string, HydratedExercise[]>();
      for (const ex of list) {
        const b = byBand.get(ex.bandLabel) ?? [];
        b.push(ex);
        byBand.set(ex.bandLabel, b);
      }

      const bands = Array.from(byBand.entries())
        .map(([band, bandSets]) => ({
          band,
          ...scoreBandGroup(bandSets),
        }))
        .sort((a, b) => b.dateRange.latestDate.localeCompare(a.dateRange.latestDate));

      return {
        exerciseName,
        totalSets: list.length,
        latestBand: bands[0]?.band ?? null,
        bands,
      };
    });

  return {
    query: params.exercise,
    excludeNotedSets: Boolean(params.excludeNotedSets),
    methodology: {
      bandStrengthIndex:
        '100 = baseline of first up to 3 clean sets on the same exact band. Combines tempo-independent force (50% top5AvgPeakForce + 50% fullRepAvgMeanForce from the 40Hz rep curve) with a diminishing-returns full-rep capacity factor (1 + 0.25 * log2(fullReps / baselineFullReps)).',
      fullVsPartialReps:
        'Full reps are reps reaching >= 85% of the set top5AvgPeakForce; lower-force end-of-set reps are tracked separately as partialReps so X3 diminishing-range partials never drag down strength averages.',
      tempoAndControl:
        'avgConcentricSec / avgEccentricSec split each rep at apexIndex; forceFullness (meanForce / peakForce) detects controlled tension vs. brief lockout spikes; tempoShiftDetected flags >= 0.5s average rep duration changes.',
    },
    exercises,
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
      { sets: number; avgPeakForce: number; maxPeakForce: number; avgTotalForceScore: number; avgReps: number }
    > = {};

    const grouped = new Map<string, HydratedExercise[]>();
    for (const s of sets) {
      const arr = grouped.get(s.exerciseName) ?? [];
      arr.push(s);
      grouped.set(s.exerciseName, arr);
    }

    for (const [name, list] of grouped.entries()) {
      byExercise[name] = {
        sets: list.length,
        avgPeakForce: round(list.reduce((a, b) => a + b.peakForce, 0) / list.length, 1),
        maxPeakForce: Math.max(...list.map((b) => b.peakForce)),
        avgTotalForceScore: round(
          list.reduce((a, b) => a + b.totalForceScore, 0) / list.length,
          2
        ),
        avgReps: round(list.reduce((a, b) => a + b.repCount, 0) / list.length, 1),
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
        avgPeakForceDelta: round(eb.avgPeakForce - ea.avgPeakForce, 1),
        avgPeakForcePct: pct(ea.avgPeakForce, eb.avgPeakForce),
        avgTotalForceScoreDelta: round(eb.avgTotalForceScore - ea.avgTotalForceScore, 2),
        avgTotalForceScorePct: pct(ea.avgTotalForceScore, eb.avgTotalForceScore),
        avgRepsDelta: round(eb.avgReps - ea.avgReps, 1),
      };
    });

  return { periodA: a, periodB: b, exerciseDeltasBvsA: deltas };
}
