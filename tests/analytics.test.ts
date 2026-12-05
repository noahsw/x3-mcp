import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildExerciseTrends,
  buildOverview,
  buildStrengthIndex,
  comparePeriods,
  matchExerciseName,
  type Dataset,
  type HydratedExercise,
  type HydratedWorkout,
} from '../src/analytics.js';

function makeExercise(overrides: Partial<HydratedExercise>): HydratedExercise {
  const date = overrides.date ?? '2026-01-01';
  return {
    id: overrides.id ?? `ex-${Math.random()}`,
    workoutId: overrides.workoutId ?? 'w-1',
    exerciseConfigId: 'c-chest',
    exerciseName: 'Chest Press',
    workoutName: 'Push Day',
    createdAt: `${date}T18:00:00.000Z`,
    updatedAt: `${date}T18:05:00.000Z`,
    date,
    bandType: 'paraforce',
    bands: [{ band: 'light_gray', count: 1 }],
    bandLabel: 'ParaForce: light gray',
    durationSec: 120,
    repCount: 20,
    recordedRepCount: 20,
    repCountOverride: null,
    totalForceScore: 8000,
    peakForce: 150,
    avgPeakForce: 140,
    avgRepDurationSec: 6.0,
    top5AvgPeakForce: 150,
    fullRepCount: 16,
    partialRepCount: 4,
    fullRepAvgPeakForce: 145,
    fullRepAvgMeanForce: 90,
    fullRepAvgForceFullness: 0.62,
    avgConcentricSec: 3.0,
    avgEccentricSec: 3.0,
    avgTimeAbove80PctPeakSec: 2.1,
    isInaccurate: false,
    note: '',
    ...overrides,
  };
}

function makeDataset(exercises: HydratedExercise[], workoutNotes: Record<string, string> = {}): Dataset {
  const workoutsById: Record<string, HydratedWorkout> = {};
  for (const ex of exercises) {
    if (!workoutsById[ex.workoutId]) {
      workoutsById[ex.workoutId] = {
        id: ex.workoutId,
        createdAt: ex.createdAt,
        updatedAt: ex.updatedAt,
        date: ex.date,
        workoutConfigId: 'wc-push',
        workoutName: ex.workoutName ?? 'Push Day',
        activeDurationSec: 600,
        totalDurationSec: 900,
        note: workoutNotes[ex.workoutId] ?? '',
        exerciseIds: [],
        exercises: [],
        completedExerciseCount: 0,
        workoutTotalForceScore: 0,
        workoutMaxPeakForce: 0,
      };
    }
    const w = workoutsById[ex.workoutId];
    w.exercises.push(ex);
    w.exerciseIds.push(ex.id);
    if (ex.repCount > 0 && !ex.isInaccurate) {
      w.completedExerciseCount += 1;
      w.workoutTotalForceScore += ex.totalForceScore;
      w.workoutMaxPeakForce = Math.max(w.workoutMaxPeakForce, ex.peakForce);
    }
  }

  return {
    exerciseConfigs: {},
    workoutConfigs: {},
    workouts: Object.values(workoutsById).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    exercises: exercises.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    workoutsById,
  };
}

describe('Strength Index & Workout Analytics', () => {
  it('isolates bands cleanly so band switches start a fresh 100 baseline and detects tempo shifts', () => {
    const sets = [
      // Band A: clear strength progression at 6.0s -> 5.0s tempo shift
      makeExercise({
        id: 'a1',
        workoutId: 'w1',
        date: '2026-01-01',
        bandLabel: 'ParaForce: white',
        top5AvgPeakForce: 100,
        fullRepAvgMeanForce: 60,
        fullRepCount: 15,
        avgRepDurationSec: 6.0,
      }),
      makeExercise({
        id: 'a2',
        workoutId: 'w2',
        date: '2026-01-10',
        bandLabel: 'ParaForce: white',
        top5AvgPeakForce: 110,
        fullRepAvgMeanForce: 66,
        fullRepCount: 18,
        avgRepDurationSec: 5.0, // -1.0s shift -> should flag tempoShiftDetected
      }),
      // Band B: switched to heavier band -> gets its own clean 100 baseline
      makeExercise({
        id: 'b1',
        workoutId: 'w3',
        date: '2026-01-20',
        bandLabel: 'ParaForce: light gray',
        top5AvgPeakForce: 160,
        fullRepAvgMeanForce: 95,
        fullRepCount: 14,
        avgRepDurationSec: 5.0,
      }),
    ];

    const res = buildStrengthIndex(makeDataset(sets), { exercise: 'Chest Press' });
    assert.ok('exercises' in res && res.exercises);
    assert.equal(res.exercises.length, 1);
    const bands = res.exercises[0].bands;
    assert.equal(bands.length, 2);

    const lightGray = bands.find((b) => b.band === 'ParaForce: light gray')!;
    assert.equal(lightGray.summary.latestBandStrengthIndex, 100);

    const white = bands.find((b) => b.band === 'ParaForce: white')!;
    assert.equal(white.summary.tempoShiftDetected, true);
    assert.equal(white.summary.tempoDeltaSec, -1);
    assert.ok(
      white.summary.latestBandStrengthIndex > white.sets![0].bandStrengthIndex,
      'Progressing force + full reps must raise bandStrengthIndex'
    );
  });

  it('excludes both exercise-noted and workout-noted injury sets from baselines/trends when excludeNotedSets=true', () => {
    const sets = [
      makeExercise({
        id: 's1',
        workoutId: 'w1',
        date: '2026-02-01',
        top5AvgPeakForce: 150,
        fullRepAvgMeanForce: 90,
        fullRepCount: 16,
      }),
      makeExercise({
        id: 's2',
        workoutId: 'w2',
        date: '2026-02-05',
        top5AvgPeakForce: 156,
        fullRepAvgMeanForce: 94,
        fullRepCount: 17,
      }),
      // Cut-short injury set with workout-level note
      makeExercise({
        id: 's3',
        workoutId: 'w3',
        date: '2026-02-10',
        top5AvgPeakForce: 80,
        fullRepAvgMeanForce: 45,
        fullRepCount: 5,
      }),
    ];

    const dataset = makeDataset(sets, { w3: 'Stopped early due to wrist pain' });

    const included = buildStrengthIndex(dataset, { exercise: 'Chest Press', excludeNotedSets: false });
    const excluded = buildStrengthIndex(dataset, { exercise: 'Chest Press', excludeNotedSets: true });

    assert.ok('exercises' in included && included.exercises);
    assert.ok('exercises' in excluded && excluded.exercises);

    const incBand = included.exercises[0].bands[0];
    const excBand = excluded.exercises[0].bands[0];

    assert.equal(excBand.notedSetCount, 1);
    assert.ok(
      excBand.summary.latestBandStrengthIndex > incBand.summary.latestBandStrengthIndex,
      'Excluding the wrist-pain set should keep latest clean strength index high'
    );
    // The flagged note is still surfaced in the sets list for visibility
    assert.equal(excBand.sets![2].note, 'Stopped early due to wrist pain');
  });

  it('supports exercise="all", fuzzy exercise matching, comparePeriods, and overview stats', () => {
    assert.equal(matchExerciseName('Split Squat (L)', 'split squat l'), true);
    assert.equal(matchExerciseName('Overhead Press (Kneeling)', 'kneeling overhead'), true);
    assert.equal(matchExerciseName('Chest Press', 'deadlift'), false);

    const sets = [
      makeExercise({ id: 'p1', workoutId: 'w1', date: '2026-01-10', exerciseName: 'Chest Press', peakForce: 140, totalForceScore: 7000 }),
      makeExercise({ id: 'p2', workoutId: 'w2', date: '2026-02-10', exerciseName: 'Chest Press', peakForce: 160, totalForceScore: 9000 }),
      makeExercise({ id: 'd1', workoutId: 'w3', date: '2026-02-12', exerciseName: 'Deadlift', workoutName: 'Pull Day', peakForce: 220, totalForceScore: 15000 }),
    ];
    const ds = makeDataset(sets);

    const allIdx = buildStrengthIndex(ds, { exercise: 'all' });
    assert.ok('exercises' in allIdx && allIdx.exercises);
    assert.equal(allIdx.exercises.length, 2);
    // In "all" mode, per-set arrays are omitted for compactness
    assert.equal(allIdx.exercises[0].bands[0].sets, undefined);

    const cmp = comparePeriods(
      ds,
      { startDate: '2026-01-01', endDate: '2026-01-31', label: 'Jan' },
      { startDate: '2026-02-01', endDate: '2026-02-28', label: 'Feb' }
    );
    assert.equal(cmp.exerciseDeltasBvsA.length, 1);
    assert.equal(cmp.exerciseDeltasBvsA[0].exercise, 'Chest Press');
    assert.equal(cmp.exerciseDeltasBvsA[0].avgPeakForceDelta, 20);

    const ov = buildOverview(ds, '2026-02-12T20:00:00.000Z');
    assert.equal(ov.totalWorkouts, 3);
    assert.equal(ov.totalCompletedSets, 3);

    const tr = buildExerciseTrends(ds, { exercise: 'Chest Press' });
    assert.ok('history' in tr && tr.history);
    assert.equal(tr.history[0].fullReps, 16);
    assert.equal(tr.history[0].avgConcentricSec, 3);
  });
});
