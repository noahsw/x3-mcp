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

describe('Per-set vsTypicalSetPct (this set vs. the median of prior sets, signed percent)', () => {
  it('centers on 0 for unchanged strength', () => {
    const vals = Array.from({ length: 100 }, (_, i) => indexFor(simulate(i * 7919 + 1, 0.12)).sets!)
      .flat()
      .map((s) => s.vsTypicalSetPct)
      .filter((v): v is number => v !== null);
    assert.ok(Math.abs(mean(vals)) < 0.5, `mean vsTypicalSetPct ${mean(vals).toFixed(2)} should be ~0`);
  });

  it('reads an off day accurately without dragging down the next set\'s reference', () => {
    // No noise, so every normal set has the same effectiveForce; set #40 is a 10%-down day.
    const sets = indexFor(simulate(1, 0, 0, { 40: 0.9 })).sets!;
    const normal = sets[39];
    const offDay = sets[40];
    const next = sets[41];
    assert.strictEqual(normal.vsTypicalSetPct, 0, 'a normal day is exactly 0, never -0');
    assert.strictEqual(offDay.vsTypicalSetPct, -10);
    assert.equal(offDay.typicalEffectiveForce, normal.effectiveForce);
    assert.equal(next.typicalEffectiveForce, normal.effectiveForce, 'median ignores the single off day');
    assert.strictEqual(next.vsTypicalSetPct, 0);
    // The trend index ignores the off day by design (it is trimmed from best 3 of 6).
    assert.equal(offDay.rollingStrengthIndex, 100);
    assert.strictEqual(offDay.rollingDeltaPct, 0);
  });

  it('excludes the set itself from its own reference', () => {
    // Sets #2 and #3 are both 30%-down days. For #3 the prior sets are [n, n, 0.7n] -> median n,
    // so it reads -30%. If #3 counted toward its own reference the median would be 0.85n (~-18%).
    const sets = indexFor(simulate(1, 0, 0, { 2: 0.7, 3: 0.7 })).sets!;
    assert.equal(sets[3].typicalEffectiveForce, sets[0].effectiveForce);
    assert.strictEqual(sets[3].vsTypicalSetPct, -30);
  });

  it('is null until there are at least 3 prior sets', () => {
    const sets = indexFor(simulate(1, 0.12)).sets!;
    assert.deepEqual(
      sets.slice(0, 4).map((s) => s.vsTypicalSetPct === null),
      [true, true, true, false]
    );
    assert.equal(sets[0].typicalEffectiveForce, null);
  });

  it('reads a strong day as a positive percent', () => {
    const sets = indexFor(simulate(1, 0, 0, { 40: 1.175 })).sets!;
    assert.strictEqual(sets[40].vsTypicalSetPct, 17.5);
    assert.ok(!('vsTypicalSet' in sets[40]), 'old base-100 key is gone');
  });

  it('is the signed form of effectiveForce / typicalEffectiveForce for every set', () => {
    const sets = indexFor(simulate(7, 0.12)).sets!;
    for (const s of sets) {
      if (s.typicalEffectiveForce === null) continue;
      const expected = Math.round((s.effectiveForce / s.typicalEffectiveForce - 1) * 1000) / 10;
      assert.ok(Math.abs(s.vsTypicalSetPct! - expected) < 1e-9, `${s.date}: ${s.vsTypicalSetPct} vs ${expected}`);
    }
  });
});

describe('rollingDeltaPct alongside base-100 rollingStrengthIndex', () => {
  it('is rollingStrengthIndex - 100 on every set and on the summary, which stays base-100', () => {
    const ex = indexFor(simulate(3, 0.12, 0.1 / 39));
    const round1 = (n: number) => Math.round(n * 10) / 10 || 0;
    assert.ok(ex.continuous.rollingStrengthIndex > 50, 'summary index is base-100, not a delta');
    assert.strictEqual(ex.continuous.rollingDeltaPct, round1(ex.continuous.rollingStrengthIndex - 100));
    let checked = 0;
    for (const s of ex.sets!) {
      if (s.rollingStrengthIndex === null) {
        assert.equal(s.rollingDeltaPct, null);
        continue;
      }
      assert.ok(s.rollingStrengthIndex > 50, `set index ${s.rollingStrengthIndex} is base-100`);
      assert.strictEqual(s.rollingDeltaPct, round1(s.rollingStrengthIndex - 100));
      checked += 1;
    }
    assert.ok(checked > 30);
  });
});
