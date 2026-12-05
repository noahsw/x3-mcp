import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatBandLabel,
  parseHeartRate,
  toCompactExerciseWithReps,
  toCompactWorkout,
} from '../src/x3-sync.js';

function makeRep(opts: {
  peakForce: number;
  score: number;
  durationMs: number;
  samples: number[];
  apexIndex: number;
  asString?: boolean;
}) {
  return {
    peakForce: opts.peakForce,
    score: opts.score,
    duration: opts.durationMs,
    apexIndex: opts.apexIndex,
    values: opts.asString === false ? opts.samples : JSON.stringify(opts.samples),
  };
}

describe('40Hz rep-curve physics & sync compaction', () => {
  it('computes meanForce, concentric/eccentric split, fullness, and timeAbove80PctPeakSec', () => {
    // 11 samples over 5.0s; apexIndex = 5 -> exact 2.5s concentric / 2.5s eccentric
    // Samples: [20, 40, 60, 80, 90, 100, 90, 80, 60, 40, 20]
    // Sum = 680, mean = 680 / 11 = 61.818... -> 61.8
    // >= 80 (80% of peak 100): 5 samples -> (5 / 11) * 5.0 = 2.27s
    const samples = [20, 40, 60, 80, 90, 100, 90, 80, 60, 40, 20];
    const { exercise, repsRecord } = toCompactExerciseWithReps({
      id: 'ex-1',
      workoutId: 'w-1',
      exerciseConfigId: 'auth0|test-chest_press',
      created_at: '2026-12-01T18:00:00.000Z',
      updated_at: '2026-12-01T18:05:00.000Z',
      band: { type: 'paraforce', bands: [{ band: 'ultra_light', count: 1 }, { band: 'light_gray', count: 1 }] },
      duration: 5000,
      isInaccurate: false,
      note: '',
      repCountOverride: null,
      repetitions: [makeRep({ peakForce: 100, score: 300, durationMs: 5000, samples, apexIndex: 5 })],
    });

    assert.equal(exercise.bandLabel, 'ParaForce: ultra light + light gray');
    assert.equal(repsRecord.reps.length, 1);
    const rep = repsRecord.reps[0];
    assert.equal(rep.meanForce, 61.8);
    assert.equal(rep.concentricSec, 2.5);
    assert.equal(rep.eccentricSec, 2.5);
    assert.equal(rep.forceFullness, 0.618);
    assert.equal(rep.timeAbove80PctPeakSec, 2.27);
    assert.equal(rep.isFullRep, true);

    assert.equal(exercise.top5AvgPeakForce, 100);
    assert.equal(exercise.fullRepCount, 1);
    assert.equal(exercise.partialRepCount, 0);
    assert.equal(exercise.fullRepAvgMeanForce, 61.8);
    assert.equal(exercise.avgConcentricSec, 2.5);
    assert.equal(exercise.avgEccentricSec, 2.5);
  });

  it('separates full reps from X3 diminishing-range partials so partials do not drag down fullRep metrics', () => {
    // 5 strong full reps at peak 160 (mean 100), 1 full rep at 140 (87.5% >= 85%), and 3 diminishing partials at 100, 80, 60
    const fullSamples = [60, 80, 100, 120, 160, 120, 100, 80, 80]; // mean = 100
    const partialSamples = [20, 40, 60, 80, 100, 80, 60, 40, 20]; // mean = 55.6
    const reps = [
      ...Array.from({ length: 5 }, () =>
        makeRep({ peakForce: 160, score: 400, durationMs: 6000, samples: fullSamples, apexIndex: 4 })
      ),
      makeRep({ peakForce: 140, score: 350, durationMs: 6000, samples: fullSamples, apexIndex: 4 }),
      makeRep({ peakForce: 100, score: 200, durationMs: 4000, samples: partialSamples, apexIndex: 4 }),
      makeRep({ peakForce: 80, score: 150, durationMs: 3500, samples: partialSamples, apexIndex: 4 }),
      makeRep({ peakForce: 60, score: 100, durationMs: 3000, samples: partialSamples, apexIndex: 4 }),
    ];

    const { exercise, repsRecord } = toCompactExerciseWithReps({
      id: 'ex-2',
      workoutId: 'w-1',
      exerciseConfigId: 'auth0|test-chest_press',
      created_at: '2026-12-02T18:00:00.000Z',
      band: { type: 'original', bands: [{ band: 'white', count: 2 }] },
      duration: 46500,
      repetitions: reps,
    });

    assert.equal(exercise.bandLabel, 'Original: 2x white');
    assert.equal(exercise.top5AvgPeakForce, 160);
    assert.equal(exercise.fullRepCount, 6);
    assert.equal(exercise.partialRepCount, 3);
    // Naive avgPeakForce is dragged down to ~131.1 by partials, while fullRepAvgPeakForce stays ~156.7
    assert.ok(exercise.avgPeakForce < 135);
    assert.ok((exercise.fullRepAvgPeakForce ?? 0) > 155);
    // Full-rep meanForce is completely unaffected by the 3 lower-force partial reps
    assert.equal(exercise.fullRepAvgMeanForce, 100);
    assert.equal(repsRecord.reps.filter((r) => r.isFullRep).length, 6);
    assert.equal(repsRecord.reps.filter((r) => !r.isFullRep).length, 3);
  });

  it('handles array-typed rep.values, repCountOverride, 0-rep skipped sets, and malformed values gracefully', () => {
    const skipped = toCompactExerciseWithReps({
      id: 'ex-skip',
      workoutId: 'w-1',
      exerciseConfigId: 'c-1',
      created_at: '2026-12-03T18:00:00.000Z',
      band: { type: 'paraforce', bands: [{ band: 'light_gray', count: 1 }] },
      duration: 0,
      repetitions: [],
    });
    assert.equal(skipped.exercise.repCount, 0);
    assert.equal(skipped.exercise.top5AvgPeakForce, undefined);
    assert.equal(skipped.exercise.fullRepCount, undefined);

    const overridden = toCompactExerciseWithReps({
      id: 'ex-ovr',
      workoutId: 'w-1',
      exerciseConfigId: 'c-1',
      created_at: '2026-12-03T18:00:00.000Z',
      band: { type: 'original', bands: [] },
      duration: 12000,
      repCountOverride: 15,
      repetitions: [
        makeRep({ peakForce: 120, score: 250, durationMs: 5000, samples: [60, 120, 60], apexIndex: 1, asString: false }),
        { peakForce: 110, score: 220, duration: 5000, apexIndex: 999, values: 'not-valid-json' },
      ],
    });
    assert.equal(overridden.exercise.repCount, 15);
    assert.equal(overridden.exercise.recordedRepCount, 2);
    assert.equal(overridden.exercise.top5AvgPeakForce, 115);
    assert.equal(overridden.repsRecord.reps[0].meanForce, 80);
    assert.equal(overridden.repsRecord.reps[1].meanForce, undefined);
    assert.equal(overridden.repsRecord.reps[1].concentricSec, undefined);
  });

  it('formats bands and parses heart-rate summaries while filtering zeroes', () => {
    assert.equal(formatBandLabel('paraforce', [{ band: 'dark_gray', count: 1 }]), 'ParaForce: dark gray');
    assert.equal(formatBandLabel('original', [{ band: 'black', count: 2 }]), 'Original: 2x black');

    const hr = parseHeartRate(JSON.stringify({ timedData: [0, 80, 100, 120, 0] }));
    assert.deepEqual(hr, { avg: 100, min: 80, max: 120, samples: 3 });
    assert.equal(parseHeartRate('{"timedData":[0,0]}'), undefined);
    assert.equal(parseHeartRate('corrupt-json'), undefined);

    const workout = toCompactWorkout({
      id: 'w-1',
      created_at: '2026-12-04T19:00:00.000Z',
      duration: 600_000,
      totalDuration: 900_000,
      heartRateData: JSON.stringify({ timedData: [90, 110] }),
      workoutConfigId: 'auth0|u-push_day',
      exerciseIds: ['ex-1'],
      note: 'Felt strong',
    });
    assert.equal(workout.date, '2026-12-04');
    assert.equal(workout.activeDurationSec, 600);
    assert.equal(workout.totalDurationSec, 900);
    assert.deepEqual(workout.heartRate, { avg: 100, min: 90, max: 110, samples: 2 });
  });
});
