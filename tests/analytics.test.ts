import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildExerciseTrends,
  buildMuscleStrength,
  buildOverview,
  buildStrengthIndex,
  comparePeriods,
  computeEffectiveForce,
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

describe('Continuous Cross-Band Strength Index & Muscle Strength Rollup', () => {
  it('stays continuous across band upgrades via effectiveForce and detects tempo shifts', () => {
    // Heavier working force at solid reps should beat lighter band marathon sets
    const lightSet = computeEffectiveForce({
      top5AvgPeakForce: 120,
      peakForce: 120,
      fullRepAvgMeanForce: 80,
      fullRepCount: 30,
      repCount: 30,
    });
    const heavySolid = computeEffectiveForce({
      top5AvgPeakForce: 140,
      peakForce: 140,
      fullRepAvgMeanForce: 90,
      fullRepCount: 18,
      repCount: 18,
    });
    assert.ok(heavySolid.effectiveForce > lightSet.effectiveForce);

    const sets = [
      makeExercise({
        id: 'a1',
        workoutId: 'w1',
        date: '2026-09-01',
        bandLabel: 'ParaForce: white',
        top5AvgPeakForce: 100,
        fullRepAvgMeanForce: 60,
        fullRepCount: 24,
        avgRepDurationSec: 6.0,
      }),
      makeExercise({
        id: 'a2',
        workoutId: 'w2',
        date: '2026-09-15',
        bandLabel: 'ParaForce: white',
        top5AvgPeakForce: 105,
        fullRepAvgMeanForce: 65,
        fullRepCount: 25,
        avgRepDurationSec: 6.0,
      }),
      // Upgraded to heavier band: stays continuous (index > 100 instead of resetting to 100!)
      makeExercise({
        id: 'b1',
        workoutId: 'w3',
        date: '2026-10-01',
        bandLabel: 'ParaForce: light gray',
        top5AvgPeakForce: 150,
        fullRepAvgMeanForce: 90,
        fullRepCount: 18,
        avgRepDurationSec: 5.0,
      }),
      makeExercise({
        id: 'b2',
        workoutId: 'w4',
        date: '2026-10-15',
        bandLabel: 'ParaForce: light gray',
        top5AvgPeakForce: 155,
        fullRepAvgMeanForce: 93,
        fullRepCount: 19,
        avgRepDurationSec: 5.0,
      }),
      makeExercise({
        id: 'b3',
        workoutId: 'w5',
        date: '2026-10-25',
        bandLabel: 'ParaForce: light gray',
        top5AvgPeakForce: 160,
        fullRepAvgMeanForce: 96,
        fullRepCount: 20,
        avgRepDurationSec: 5.0,
      }),
    ];

    const res = buildStrengthIndex(makeDataset(sets), { exercise: 'Chest Press', baselineWindowDays: 90 });
    assert.ok('exercises' in res && res.exercises);
    const cp = res.exercises[0];
    assert.equal(cp.byBand.length, 2);
    assert.ok(cp.continuous.rollingStrengthIndex > 130, 'Upgrading to heavier band should raise continuous index');
    assert.equal(cp.continuous.tempoShiftDetected, true);
    assert.equal(cp.continuous.tempoDeltaSec, -1);
  });

  it('ages out old technique eras from the rolling 90-day baseline (e.g. hand-held vs belt calves)', () => {
    const sets = [
      // Old hand-held Calf Raise 6+ months ago (half the force)
      makeExercise({
        id: 'old1',
        workoutId: 'w0',
        date: '2026-01-10',
        exerciseName: 'Calf Raise',
        top5AvgPeakForce: 80,
        fullRepAvgMeanForce: 50,
        fullRepCount: 25,
      }),
      // Recent 90-day window on squat belt (steady ~180 lbs)
      makeExercise({
        id: 'belt1',
        workoutId: 'w1',
        date: '2026-10-01',
        exerciseName: 'Calf Raise',
        top5AvgPeakForce: 180,
        fullRepAvgMeanForce: 120,
        fullRepCount: 25,
      }),
      makeExercise({
        id: 'belt2',
        workoutId: 'w2',
        date: '2026-10-20',
        exerciseName: 'Calf Raise',
        top5AvgPeakForce: 180,
        fullRepAvgMeanForce: 120,
        fullRepCount: 25,
      }),
      makeExercise({
        id: 'belt3',
        workoutId: 'w3',
        date: '2026-11-10',
        exerciseName: 'Calf Raise',
        top5AvgPeakForce: 180,
        fullRepAvgMeanForce: 120,
        fullRepCount: 25,
      }),
      makeExercise({
        id: 'belt4',
        workoutId: 'w4',
        date: '2026-12-01',
        exerciseName: 'Calf Raise',
        top5AvgPeakForce: 180,
        fullRepAvgMeanForce: 120,
        fullRepCount: 25,
      }),
    ];

    const res = buildStrengthIndex(makeDataset(sets), { exercise: 'Calf Raise', baselineWindowDays: 90 });
    assert.ok('exercises' in res && res.exercises);
    const calf = res.exercises[0].continuous;
    // Because the Jan hand-held set aged out of the 90-day window, steady belt sets score exactly 100
    assert.equal(calf.rollingStrengthIndex, 100);
  });

  it('excludes both exercise-noted and workout-noted injury sets when excludeNotedSets=true', () => {
    const sets = [
      makeExercise({ id: 's1', workoutId: 'w1', date: '2026-10-01', top5AvgPeakForce: 150, fullRepAvgMeanForce: 90, fullRepCount: 16 }),
      makeExercise({ id: 's2', workoutId: 'w2', date: '2026-10-10', top5AvgPeakForce: 150, fullRepAvgMeanForce: 90, fullRepCount: 16 }),
      makeExercise({ id: 's3', workoutId: 'w3', date: '2026-10-20', top5AvgPeakForce: 155, fullRepAvgMeanForce: 94, fullRepCount: 17 }),
      makeExercise({ id: 's4', workoutId: 'w4', date: '2026-10-30', top5AvgPeakForce: 160, fullRepAvgMeanForce: 96, fullRepCount: 18 }),
      makeExercise({ id: 's5', workoutId: 'w5', date: '2026-11-05', top5AvgPeakForce: 80, fullRepAvgMeanForce: 45, fullRepCount: 5 }),
    ];

    const dataset = makeDataset(sets, { w5: 'Stopped early due to wrist pain' });
    const included = buildStrengthIndex(dataset, { exercise: 'Chest Press', excludeNotedSets: false });
    const excluded = buildStrengthIndex(dataset, { exercise: 'Chest Press', excludeNotedSets: true });

    assert.ok('exercises' in included && included.exercises);
    assert.ok('exercises' in excluded && excluded.exercises);

    assert.ok(
      excluded.exercises[0].continuous.rollingStrengthIndex >
        included.exercises[0].continuous.rollingStrengthIndex
    );
    assert.equal(excluded.exercises[0].sets![4].note, 'Stopped early due to wrist pain');
  });

  it('rolls up Muscle Strength, Push/Pull/Legs, Overall Score, and L/R symmetry while excluding Front Squat', () => {
    const makePair = (name: string, earlyPeak: number, recentPeak: number, extra: Partial<HydratedExercise> = {}) => [
      makeExercise({ id: `${name}-1`, workoutId: `${name}-w1`, date: '2026-10-01', exerciseName: name, top5AvgPeakForce: earlyPeak, peakForce: earlyPeak, fullRepAvgMeanForce: earlyPeak * 0.6, fullRepCount: 18, ...extra }),
      makeExercise({ id: `${name}-2`, workoutId: `${name}-w2`, date: '2026-10-15', exerciseName: name, top5AvgPeakForce: earlyPeak, peakForce: earlyPeak, fullRepAvgMeanForce: earlyPeak * 0.6, fullRepCount: 18, ...extra }),
      makeExercise({ id: `${name}-3`, workoutId: `${name}-w3`, date: '2026-11-01', exerciseName: name, top5AvgPeakForce: recentPeak, peakForce: recentPeak, fullRepAvgMeanForce: recentPeak * 0.6, fullRepCount: 18, ...extra }),
      makeExercise({ id: `${name}-4`, workoutId: `${name}-w4`, date: '2026-11-15', exerciseName: name, top5AvgPeakForce: recentPeak, peakForce: recentPeak, fullRepAvgMeanForce: recentPeak * 0.6, fullRepCount: 18, ...extra }),
    ];

    const sets = [
      ...makePair('Chest Press', 100, 110),
      ...makePair('Tricep Press', 100, 110),
      ...makePair('Overhead Press', 50, 55),
      ...makePair('Bentover Row', 100, 110),
      ...makePair('Deadlift', 200, 220),
      ...makePair('Bicep Curl', 80, 88),
      ...makePair('Split Squat (L)', 150, 165),
      ...makePair('Split Squat (R)', 150, 150),
      ...makePair('Calf Raise', 150, 165),
      // Front Squat must be completely ignored!
      ...makePair('Front Squat', 200, 50),
    ];

    const ms = buildMuscleStrength(makeDataset(sets), { baselineWindowDays: 90 });
    assert.deepEqual(ms.excludedExercises, ['Front Squat']);
    assert.equal(ms.exercises.some((e) => e.exerciseName === 'Front Squat'), false);
    assert.equal(ms.muscles.length, 8);
    assert.ok((ms.categories.Push ?? 0) > 105);
    assert.ok((ms.categories.Pull ?? 0) > 105);
    assert.ok((ms.categories.Legs ?? 0) > 103);
    assert.ok((ms.overallStrengthScore ?? 0) > 105);
    assert.ok(ms.symmetry);
    assert.equal(ms.symmetry.strongerSide, 'Left');
    assert.ok(ms.symmetry.leftVsRightDiffPct > 0);
  });

  it('supports exercise="all", fuzzy matching, comparePeriods, overview, and trends', () => {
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
    assert.equal(allIdx.exercises[0].sets, undefined);

    const cmp = comparePeriods(
      ds,
      { startDate: '2026-01-01', endDate: '2026-01-31', label: 'Jan' },
      { startDate: '2026-02-01', endDate: '2026-02-28', label: 'Feb' }
    );
    assert.equal(cmp.exerciseDeltasBvsA[0].avgPeakForceDelta, 20);
    assert.ok(cmp.periodB.byExercise['Chest Press'].avgEffectiveForce > 0);
    assert.equal(typeof cmp.exerciseDeltasBvsA[0].avgEffectiveForceDelta, 'number');

    const ov = buildOverview(ds, '2026-02-12T20:00:00.000Z');
    assert.equal(ov.totalWorkouts, 3);

    const tr = buildExerciseTrends(ds, { exercise: 'Chest Press' });
    assert.ok('history' in tr && tr.history);
    assert.equal(tr.history[0].fullReps, 16);
  });
});
