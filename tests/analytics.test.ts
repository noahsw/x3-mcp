import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildExerciseTrends,
  buildMuscleStrength,
  buildOverview,
  buildStrengthIndex,
  comparePeriods,
  computeEffectiveForce,
  computeTrimmedHandicap,
  loadDataset,
  matchExerciseName,
  SWAPPED_EXERCISE_PAIRS,
  toLocalDateString,
  type Dataset,
  type HydratedExercise,
  type HydratedWorkout,
} from '../src/analytics.js';
import { LocalFileStore, setStoreForTesting } from '../src/store.js';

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
  it('stays continuous across band upgrades via 40/60 + r^0.30 effectiveForce and detects tempo shifts', () => {
    // Verify exact 40/60 + r^0.30 math and ~+6.9% reward for 20 -> 25 reps at equal force
    const reps20 = computeEffectiveForce({
      top5AvgPeakForce: 150,
      peakForce: 150,
      fullRepAvgMeanForce: 100,
      fullRepCount: 20,
      partialRepCount: 0,
      repCount: 20,
    });
    const reps25 = computeEffectiveForce({
      top5AvgPeakForce: 150,
      peakForce: 150,
      fullRepAvgMeanForce: 100,
      fullRepCount: 25,
      partialRepCount: 0,
      repCount: 25,
    });
    assert.equal(reps20.workingForce, 120); // 0.4*150 + 0.6*100 = 120
    assert.equal(reps20.effectiveReps, 20);
    const repGainPct = ((reps25.effectiveForce - reps20.effectiveForce) / reps20.effectiveForce) * 100;
    assert.ok(repGainPct > 6.5 && repGainPct < 7.3, `Expected ~6.9% rep gain, got ${repGainPct}`);

    // Partial-rep capped credit: 15 + 6 partials gets +0.35*6 = 17.1 effectiveReps, capped at 6 partials
    const p0 = computeEffectiveForce({ top5AvgPeakForce: 150, peakForce: 150, fullRepAvgMeanForce: 100, fullRepCount: 15, partialRepCount: 0, repCount: 15 });
    const p6 = computeEffectiveForce({ top5AvgPeakForce: 150, peakForce: 150, fullRepAvgMeanForce: 100, fullRepCount: 15, partialRepCount: 6, repCount: 21 });
    const p20 = computeEffectiveForce({ top5AvgPeakForce: 150, peakForce: 150, fullRepAvgMeanForce: 100, fullRepCount: 15, partialRepCount: 20, repCount: 35 });
    assert.equal(p6.effectiveReps, 17.1);
    assert.equal(p20.effectiveReps, 17.1);
    assert.ok(p6.effectiveForce > p0.effectiveForce);
    assert.equal(p20.effectiveForce, p6.effectiveForce);

    // Heavier working force at solid reps still beats lighter band marathon sets (no inversion)
    const lightSet = computeEffectiveForce({
      top5AvgPeakForce: 120,
      peakForce: 120,
      fullRepAvgMeanForce: 80,
      fullRepCount: 30,
      repCount: 30,
    });
    const heavySolid = computeEffectiveForce({
      top5AvgPeakForce: 145,
      peakForce: 145,
      fullRepAvgMeanForce: 100,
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
    // Because the Jan hand-held set (>180d old) aged out, steady belt sets score exactly 100
    assert.equal(calf.rollingStrengthIndex, 100);
  });

  it('enforces a 6-set minimum baseline across lighter months and computes bandReadiness accurately', () => {
    // 6 prior sets spanning Aug-Oct (some >90d before Dec 1, within 180d backfill cap) + 6 recent sets
    const priorDates = ['2026-08-05', '2026-08-18', '2026-09-01', '2026-09-15', '2026-10-01', '2026-10-12'];
    const recentDates = ['2026-10-25', '2026-11-02', '2026-11-10', '2026-11-18', '2026-11-26', '2026-12-02'];
    const sets = [
      ...priorDates.map((d, i) =>
        makeExercise({ id: `pr-${i}`, workoutId: `wp-${i}`, date: d, exerciseName: 'Deadlift', fullRepCount: 22, partialRepCount: 0, repCount: 22 })
      ),
      ...recentDates.map((d, i) =>
        makeExercise({
          id: `rc-${i}`,
          workoutId: `wr-${i}`,
          date: d,
          exerciseName: 'Deadlift',
          // Last 3 sets: 30, 32, 29 full reps -> ready_to_step_up!
          fullRepCount: i >= 3 ? 30 + (i - 3) : 24,
          partialRepCount: 0,
          repCount: i >= 3 ? 30 + (i - 3) : 24,
          note: i === 5 ? 'Slight back tightness' : '',
        })
      ),
    ];

    const res = buildStrengthIndex(makeDataset(sets), { exercise: 'Deadlift', baselineWindowDays: 90 });
    assert.ok('exercises' in res && res.exercises);
    const dl = res.exercises[0].continuous;
    assert.equal(dl.baselineWindowSets, 6);
    assert.equal(dl.baselineSetsKept, 3);
    assert.equal(dl.bandReadiness.status, 'ready_to_step_up');
    assert.equal(dl.bandReadiness.setsAtOrAbove28FullReps, 3);
    // Exercise note surfaced inside handicapBreakdown
    const allRefs = [...dl.handicapBreakdown.kept, ...dl.handicapBreakdown.droppedHigh, ...dl.handicapBreakdown.droppedLow];
    assert.ok(allRefs.some((r) => r.exerciseNote === 'Slight back tightness'));

    // Verify heavy_build (<15 full reps) and in_range (15-27 full reps)
    const heavySets = [
      makeExercise({ id: 'h1', workoutId: 'wh1', date: '2026-11-28', exerciseName: 'Chest Press', fullRepCount: 12, repCount: 12 }),
      makeExercise({ id: 'h2', workoutId: 'wh2', date: '2026-12-02', exerciseName: 'Chest Press', fullRepCount: 14, repCount: 14 }),
    ];
    const heavyRes = buildStrengthIndex(makeDataset(heavySets), { exercise: 'Chest Press' });
    assert.ok('exercises' in heavyRes && heavyRes.exercises);
    assert.equal(heavyRes.exercises[0].continuous.bandReadiness.status, 'heavy_build');
  });

  it('trims unconfirmed >15% high spikes and low off-days, and confirms a new level once hit twice', () => {
    // 1 unconfirmed spike (140 vs #2=105 -> +33% > 15%) + 2 low off-days (75, 68)
    const spiked = computeTrimmedHandicap(
      [
        { effectiveForce: 140, date: '2026-11-17' },
        { effectiveForce: 105, date: '2026-11-30' },
        { effectiveForce: 100, date: '2026-11-25' },
        { effectiveForce: 95, date: '2026-11-19' },
        { effectiveForce: 75, date: '2026-12-04' },
        { effectiveForce: 68, date: '2026-11-09' },
      ],
      { maxKeep: 3 }
    );
    assert.equal(spiked.droppedHigh.length, 1);
    assert.equal(spiked.droppedHigh[0].effectiveForce, 140);
    assert.deepEqual(
      spiked.kept.map((s) => s.effectiveForce),
      [105, 100, 95]
    );
    assert.equal(spiked.score, 100);
    assert.deepEqual(
      spiked.droppedLow.map((s) => s.effectiveForce),
      [75, 68]
    );

    // Once hit twice (173 & 167 -> only +3.6% apart), high-side trim confirms the new level!
    const confirmed = computeTrimmedHandicap(
      [
        { effectiveForce: 173, date: '2026-12-02' },
        { effectiveForce: 167, date: '2026-11-28' },
        { effectiveForce: 148, date: '2026-11-06' },
        { effectiveForce: 135, date: '2026-11-18' },
        { effectiveForce: 131, date: '2026-11-23' },
        { effectiveForce: 127, date: '2026-11-13' },
      ],
      { maxKeep: 3 }
    );
    assert.equal(confirmed.droppedHigh.length, 0);
    assert.deepEqual(
      confirmed.kept.map((s) => s.effectiveForce),
      [173, 167, 148]
    );
  });

  it('excludes only exercise-specific notes when excludeNotedSets=true, preserving unrelated lifts from workouts with a workoutNote', () => {
    const sets = [
      makeExercise({ id: 's1', workoutId: 'w1', date: '2026-10-01', top5AvgPeakForce: 140, fullRepAvgMeanForce: 84, fullRepCount: 16 }),
      makeExercise({ id: 's2', workoutId: 'w2', date: '2026-10-10', top5AvgPeakForce: 140, fullRepAvgMeanForce: 84, fullRepCount: 16 }),
      makeExercise({ id: 's3', workoutId: 'w3', date: '2026-10-20', top5AvgPeakForce: 145, fullRepAvgMeanForce: 87, fullRepCount: 17 }),
      // Healthy Chest Press from a workout where a toe tweak was noted at workout level -> must NOT be dropped!
      makeExercise({ id: 's4', workoutId: 'w4', date: '2026-11-28', top5AvgPeakForce: 165, fullRepAvgMeanForce: 100, fullRepCount: 15 }),
      makeExercise({ id: 's5', workoutId: 'w5', date: '2026-12-02', top5AvgPeakForce: 170, fullRepAvgMeanForce: 102, fullRepCount: 16 }),
      // Exercise-specific injury note -> excluded when excludeNotedSets=true
      makeExercise({ id: 's6', workoutId: 'w6', date: '2026-12-04', top5AvgPeakForce: 80, fullRepAvgMeanForce: 45, fullRepCount: 5, note: 'Wrist pain during chest press' }),
    ];

    const dataset = makeDataset(sets, { w4: 'Had to protect my right toe on L split squats' });
    const excluded = buildStrengthIndex(dataset, { exercise: 'Chest Press', excludeNotedSets: true });
    assert.ok('exercises' in excluded && excluded.exercises);
    const cp = excluded.exercises[0];
    // Nov 28 (s4) was preserved so it confirms Dec 2 (s5) — no false high-drop!
    assert.equal(cp.continuous.handicapBreakdown.droppedHigh.length, 0);
    assert.ok(cp.continuous.handicapBreakdown.kept.some((s) => s.date === '2026-11-28'));
    assert.equal(cp.sets![3].workoutNote, 'Had to protect my right toe on L split squats');
    assert.equal(cp.sets![5].exerciseNote, 'Wrist pain during chest press');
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
    assert.ok((ms.categories.Push.score ?? 0) > 105);
    assert.ok((ms.categories.Pull.score ?? 0) > 105);
    assert.ok((ms.categories.Legs.score ?? 0) > 103);
    assert.ok((ms.overall.score ?? 0) > 105);
    assert.ok((ms.overall.rollingDeltaPct ?? 0) > 5);
    assert.ok(ms.symmetry);
    assert.equal(ms.symmetry.strongerSide, 'Left');
    assert.ok(ms.symmetry.leftVsRightDiffPct > 0);
    assert.deepEqual(ms.unmappedExercises, []);
    assert.deepEqual(ms.unmatchedPatterns, []);
    assert.equal('mappingWarning' in ms, false);

    // X3 renames a lift: it no longer feeds Back/Biceps, and the output says so
    const renamed = sets.map((e) => (e.exerciseName === 'Bentover Row' ? { ...e, exerciseName: 'Bent-Over Row' } : e));
    const ms2 = buildMuscleStrength(makeDataset(renamed), { baselineWindowDays: 90 });
    assert.deepEqual(ms2.unmappedExercises, ['Bent-Over Row']);
    assert.deepEqual(ms2.unmatchedPatterns, ['bentover row']);
    assert.ok('mappingWarning' in ms2 && ms2.mappingWarning);
  });

  it('get_exercise_trends never mixes different exercises', () => {
    const lift = (id: string, exerciseName: string, peakForce: number) =>
      makeExercise({ id, workoutId: `w-${id}`, date: '2026-02-01', exerciseName, peakForce });
    const ds = makeDataset([
      lift('c', 'Chest Press', 300),
      lift('o', 'Overhead Press', 180),
      lift('k', 'Overhead Press (Kneeling)', 170),
      lift('t', 'Tricep Press', 120),
      lift('bd', 'Banded Deadlift', 250),
      lift('d', 'Deadlift', 400),
    ]);

    const press = buildExerciseTrends(ds, { exercise: 'press' });
    assert.ok('ambiguous' in press && press.ambiguous);
    assert.deepEqual(press.matchingExercises, ['Chest Press', 'Overhead Press', 'Overhead Press (Kneeling)', 'Tricep Press']);

    // An exact name wins over its variants
    const ohp = buildExerciseTrends(ds, { exercise: 'overhead press' });
    assert.ok('matchedExercises' in ohp);
    assert.deepEqual(ohp.matchedExercises, ['Overhead Press']);
    assert.equal(ohp.personalRecords.peakForce.value, 180);
    const dl = buildExerciseTrends(ds, { exercise: 'Deadlift' }); // sorts after "Banded Deadlift"
    assert.ok('matchedExercises' in dl);
    assert.deepEqual(dl.matchedExercises, ['Deadlift']);

    // A partial name that matches one exercise still works
    const chest = buildExerciseTrends(ds, { exercise: 'chest' });
    assert.ok('matchedExercises' in chest);
    assert.deepEqual(chest.matchedExercises, ['Chest Press']);
  });

  it('formats workout dates in America/Los_Angeles (avoiding late-afternoon UTC rollover)', () => {
    // 6:30 PM PST on Dec 4 = 02:30 UTC on Dec 5 -> must remain 2026-12-04 in Pacific time
    assert.equal(toLocalDateString('2026-12-05T02:30:00.000Z', 'America/Los_Angeles'), '2026-12-04');
    // 6:30 PM PDT on Jul 4 = 01:30 UTC on Jul 5 -> must remain 2026-07-04 in Pacific time
    assert.equal(toLocalDateString('2026-07-05T01:30:00.000Z', 'America/Los_Angeles'), '2026-07-04');
    // Explicit UTC stays on UTC day
    assert.equal(toLocalDateString('2026-12-05T02:30:00.000Z', 'UTC'), '2026-12-05');
  });

  it('supports exercise="all", fuzzy matching, comparePeriods, overview, and trends', () => {
    assert.equal(matchExerciseName('Split Squat (L)', 'split squat l'), true);
    assert.equal(matchExerciseName('Split Squat (R)', 'split squat l'), false);
    assert.equal(matchExerciseName('Split Squat (L)', 'split squat r'), false);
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
    assert.ok(cmp.periodB.byExercise['Chest Press'].medianEffectiveForce > 0);
    assert.ok(cmp.periodB.byExercise['Chest Press'].byBand.length === 1);
    assert.equal(typeof cmp.exerciseDeltasBvsA[0].medianEffectiveForceDelta, 'number');

    const ov = buildOverview(ds, '2026-02-12T20:00:00.000Z');
    assert.equal(ov.totalWorkouts, 3);

    const tr = buildExerciseTrends(ds, { exercise: 'Chest Press' });
    assert.ok('history' in tr && tr.history);
    assert.equal(tr.history[0].fullReps, 16);
  });

  it('swaps exerciseConfigId and exerciseName for configured SWAPPED_EXERCISE_PAIRS during loadDataset', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-swap-test-'));
    const storeFile = path.join(tmpDir, 'store.json');
    const store = new LocalFileStore(storeFile);
    setStoreForTesting(store);

    try {
      const [idL, idR] = SWAPPED_EXERCISE_PAIRS[0];
      await store.upsertExerciseConfigs(
        [
          { id: 'cfg-split-l', name: 'Split Squat (L)', isDefault: false },
          { id: 'cfg-split-r', name: 'Split Squat (R)', isDefault: false },
          { id: 'cfg-chest', name: 'Chest Press', isDefault: true },
        ],
        []
      );
      await store.upsertWorkoutConfigs(
        [{ id: 'wc-push', name: 'Push Day', isDefault: true, exerciseConfigIds: [] }],
        []
      );
      await store.upsertWorkouts(
        [
          {
            id: 'w-swap',
            createdAt: '2026-12-02T18:45:56.858Z',
            updatedAt: '2026-12-02T19:10:00.000Z',
            date: '2026-12-02',
            workoutConfigId: 'wc-push',
            activeDurationSec: 600,
            totalDurationSec: 900,
            note: '',
            exerciseIds: ['ex-chest', idL, idR],
          },
        ],
        []
      );
      await store.upsertExercises(
        [
          makeExercise({
            id: 'ex-chest',
            workoutId: 'w-swap',
            date: '2026-12-02',
            exerciseConfigId: 'cfg-chest',
            peakForce: 157,
          }),
          makeExercise({
            id: idL,
            workoutId: 'w-swap',
            date: '2026-12-02',
            exerciseConfigId: 'cfg-split-l',
            repCount: 20,
            peakForce: 171,
          }),
          makeExercise({
            id: idR,
            workoutId: 'w-swap',
            date: '2026-12-02',
            exerciseConfigId: 'cfg-split-r',
            repCount: 21,
            peakForce: 181,
          }),
        ],
        []
      );

      const ds = await loadDataset();
      const workout = ds.workoutsById['w-swap'];
      assert.ok(workout);

      const exFirst = workout.exercises.find((e) => e.id === idL)!;
      const exSecond = workout.exercises.find((e) => e.id === idR)!;
      const exChest = workout.exercises.find((e) => e.id === 'ex-chest')!;

      assert.equal(exFirst.exerciseConfigId, 'cfg-split-r');
      assert.equal(exFirst.exerciseName, 'Split Squat (R)');
      assert.equal(exFirst.repCount, 20);
      assert.equal(exFirst.peakForce, 171);

      assert.equal(exSecond.exerciseConfigId, 'cfg-split-l');
      assert.equal(exSecond.exerciseName, 'Split Squat (L)');
      assert.equal(exSecond.repCount, 21);
      assert.equal(exSecond.peakForce, 181);

      assert.equal(exChest.exerciseConfigId, 'cfg-chest');
      assert.equal(exChest.exerciseName, 'Chest Press');
    } finally {
      setStoreForTesting(null);
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
