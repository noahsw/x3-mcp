import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildStrengthIndex, computeSlidingHandicap, type Dataset } from '../src/analytics.js';

/** Deterministic LCG so the test is reproducible. */
function rng(seed: number) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
}

/**
 * ~3 sets/week of one lift for ~20 weeks. True strength grows by `growthPerSet`
 * per set; each set's force has +/- noise/2 uniform day-to-day variation.
 */
function simulate(
  seed: number,
  noise: number,
  growthPerSet = 0,
  forceMultiplier: Record<number, number> = {}
): Dataset {
  const rnd = rng(seed);
  const start = Date.parse('2026-06-01T17:00:00Z');
  const exercises = Array.from({ length: 60 }, (_, i) => {
    const pk = 300 * (1 + growthPerSet * i) * (1 + (rnd() - 0.5) * noise) * (forceMultiplier[i] ?? 1);
    const createdAt = new Date(start + i * 2.33 * 86_400_000).toISOString();
    return {
      id: `e${i}`,
      workoutId: `w${i}`,
      exerciseConfigId: 'c',
      exerciseName: 'Chest Press',
      createdAt,
      updatedAt: createdAt,
      date: createdAt.slice(0, 10),
      bandType: 'paraforce',
      bands: [],
      bandLabel: 'ParaForce: gray',
      durationSec: 60,
      repCount: 20,
      recordedRepCount: 20,
      repCountOverride: null,
      totalForceScore: 1,
      peakForce: pk,
      avgPeakForce: pk,
      avgRepDurationSec: 2,
      top5AvgPeakForce: pk,
      fullRepCount: 20,
      partialRepCount: 0,
      fullRepAvgMeanForce: pk * 0.7,
      isInaccurate: false,
      note: '',
    };
  }).reverse();
  return { exercises, workouts: [], workoutsById: {}, exerciseConfigs: {}, workoutConfigs: {} } as Dataset;
}

function indexFor(ds: Dataset) {
  const res = buildStrengthIndex(ds, { exercise: 'chest press' });
  assert.ok(res.exercises, 'expected a match');
  return res.exercises[0];
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

describe('Rolling baseline centering (symmetric best-3-of-6)', () => {
  for (const noise of [0.12, 0.25]) {
    it(`centers unchanged strength on 100 with ±${noise * 50}% day-to-day noise`, () => {
      const idx = Array.from({ length: 200 }, (_, i) =>
        indexFor(simulate(i * 7919 + 1, noise)).continuous.rollingStrengthIndex
      );
      const m = mean(idx);
      // The old single best-3-of-all-sets baseline averaged ~97.4 (±6%) and ~94.8 (±12.5%).
      assert.ok(Math.abs(m - 100) < 0.6, `mean index ${m.toFixed(2)} should be ~100`);
    });
  }

  it('shows a real gain instead of hiding it', () => {
    // +10% true strength over ~90 days
    const idx = Array.from({ length: 200 }, (_, i) =>
      indexFor(simulate(i * 7919 + 1, 0.12, 0.1 / 39)).continuous.rollingStrengthIndex
    );
    assert.ok(mean(idx) > 103, `mean index ${mean(idx).toFixed(2)} should clearly exceed 100`);
  });

  it("timeline's last per-set index equals the headline index, and steady-state timeline centers on 100", () => {
    const ex = indexFor(simulate(42, 0.12));
    const sets = ex.sets!;
    assert.equal(sets[sets.length - 1].rollingStrengthIndex, ex.continuous.rollingStrengthIndex);
    const tail = sets.slice(-30).map((s) => s.rollingStrengthIndex as number);
    assert.ok(Math.abs(mean(tail) - 100) < 2.5, `timeline mean ${mean(tail).toFixed(2)} should be ~100`);
  });

  it('computeSlidingHandicap averages best-3-of-6 over every 6-set window', () => {
    const sets = [100, 101, 102, 103, 104, 105, 106].map((effectiveForce) => ({ effectiveForce }));
    const r = computeSlidingHandicap(sets);
    // windows: [100..105] -> top3 105,104,103 = 104 ; [101..106] -> 106,105,104 = 105
    assert.equal(r.windows, 2);
    assert.equal(r.score, 104.5);
    assert.deepEqual(
      r.kept.map((s) => s.effectiveForce),
      [103, 104, 105, 106]
    );
  });
});

describe('Per-set vsTypicalSet (this set vs. the median of prior sets)', () => {
  it('centers on 100 for unchanged strength', () => {
    const vals = Array.from({ length: 100 }, (_, i) => indexFor(simulate(i * 7919 + 1, 0.12)).sets!)
      .flat()
      .map((s) => s.vsTypicalSet)
      .filter((v): v is number => v !== null);
    assert.ok(Math.abs(mean(vals) - 100) < 0.5, `mean vsTypicalSet ${mean(vals).toFixed(2)} should be ~100`);
  });

  it('reads an off day accurately without dragging down the next set\'s reference', () => {
    // No noise, so every normal set has the same effectiveForce; set #40 is a 10%-down day.
    const sets = indexFor(simulate(1, 0, 0, { 40: 0.9 })).sets!;
    const normal = sets[39];
    const offDay = sets[40];
    const next = sets[41];
    assert.equal(normal.vsTypicalSet, 100);
    assert.equal(offDay.vsTypicalSet, 90);
    assert.equal(offDay.typicalEffectiveForce, normal.effectiveForce);
    assert.equal(next.typicalEffectiveForce, normal.effectiveForce, 'median ignores the single off day');
    assert.equal(next.vsTypicalSet, 100);
    // The trend index ignores the off day by design (it is trimmed from best 3 of 6).
    assert.equal(offDay.rollingStrengthIndex, 100);
  });

  it('excludes the set itself from its own reference', () => {
    // Sets #2 and #3 are both 30%-down days. For #3 the prior sets are [n, n, 0.7n] -> median n,
    // so it reads 70. If #3 counted toward its own reference the median would be 0.85n (~82).
    const sets = indexFor(simulate(1, 0, 0, { 2: 0.7, 3: 0.7 })).sets!;
    assert.equal(sets[3].typicalEffectiveForce, sets[0].effectiveForce);
    assert.equal(sets[3].vsTypicalSet, 70);
  });

  it('is null until there are at least 3 prior sets', () => {
    const sets = indexFor(simulate(1, 0.12)).sets!;
    assert.deepEqual(
      sets.slice(0, 4).map((s) => s.vsTypicalSet === null),
      [true, true, true, false]
    );
    assert.equal(sets[0].typicalEffectiveForce, null);
  });
});
