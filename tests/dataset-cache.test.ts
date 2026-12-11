import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import app from '../server.js';
import { loadDataset } from '../src/analytics.js';
import { LocalFileStore, setStoreForTesting } from '../src/store.js';
import type { CompactExercise, CompactWorkout } from '../src/types.js';

const API_KEY = 'test-api-key-0123456789abcdef0123456789abcdef';
const LIFTS = ['Chest Press', 'Overhead Press', 'Tricep Press', 'Deadlift', 'Split Squat (L)', 'Split Squat (R)'];
const START = Date.parse('2026-06-01T17:00:00Z');

function history(count: number, from = 0) {
  const workouts: CompactWorkout[] = [];
  const exercises: CompactExercise[] = [];
  for (let i = from; i < from + count; i++) {
    const createdAt = new Date(START + i * 2.3 * 86_400_000).toISOString();
    const ids: string[] = [];
    LIFTS.forEach((name, k) => {
      const pk = 150 + k * 25 + ((i * 7 + k * 3) % 5) * 4;
      const id = `w${i}-e${k}`;
      ids.push(id);
      exercises.push({
        id,
        workoutId: `w${i}`,
        exerciseConfigId: `cfg-${k}`,
        createdAt: new Date(Date.parse(createdAt) + k * 120_000).toISOString(),
        updatedAt: createdAt,
        date: createdAt.slice(0, 10),
        bandType: 'paraforce',
        bands: [],
        bandLabel: i < 10 ? 'ParaForce: gray' : 'ParaForce: black',
        durationSec: 60,
        repCount: 20,
        recordedRepCount: 20,
        repCountOverride: null,
        totalForceScore: pk * 30,
        peakForce: pk,
        avgPeakForce: pk,
        avgRepDurationSec: 2,
        top5AvgPeakForce: pk,
        fullRepCount: 18,
        partialRepCount: 2,
        fullRepAvgMeanForce: pk * 0.6,
        isInaccurate: false,
        note: i === 7 && k === 0 ? 'wrist twinge' : '',
      });
    });
    workouts.push({
      id: `w${i}`,
      createdAt,
      updatedAt: createdAt,
      date: createdAt.slice(0, 10),
      workoutConfigId: 'cfg-full',
      activeDurationSec: 600,
      totalDurationSec: 700,
      note: i === 12 ? 'tired' : '',
      exerciseIds: ids,
    });
  }
  return { workouts, exercises };
}

describe('Dataset cache', () => {
  let tmpDir: string;
  let store: LocalFileStore;
  const saved: Record<string, string | undefined> = {};
  let reads = 0;

  async function seed(s: LocalFileStore, count = 24) {
    await s.upsertExerciseConfigs(LIFTS.map((name, k) => ({ id: `cfg-${k}`, name, isDefault: false })), []);
    await s.upsertWorkoutConfigs([{ id: 'cfg-full', name: 'Full Body', isDefault: false, exerciseConfigIds: [] }], []);
    const { workouts, exercises } = history(count);
    await s.upsertWorkouts(workouts, []);
    await s.upsertExercises(exercises, []);
    // Fresh cache: tools don't try to sync with X3
    await s.setSyncMeta({ hashes: { workout: 'h' }, cursors: {}, lastCheckedAt: new Date(Date.now() + 3_600_000).toISOString() });
  }

  /** Counts full-table reads: what the cache exists to avoid. */
  function countReads(s: LocalFileStore) {
    const real = s.getExercises.bind(s);
    s.getExercises = () => {
      reads += 1;
      return real();
    };
  }

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-dataset-cache-'));
    store = new LocalFileStore(path.join(tmpDir, 'store.json'));
    setStoreForTesting(store);
    for (const k of ['MCP_API_KEY', 'MCP_ALLOW_UNAUTHENTICATED', 'USER_TIMEZONE']) saved[k] = process.env[k];
    process.env.MCP_API_KEY = API_KEY;
    process.env.USER_TIMEZONE = 'UTC';
    delete process.env.MCP_ALLOW_UNAUTHENTICATED;
    await seed(store);
    reads = 0;
    countReads(store);
  });

  afterEach(async () => {
    setStoreForTesting(null);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('reads the tables once, then reuses them until the data changes', async () => {
    const first = await loadDataset();
    const second = await loadDataset();
    assert.equal(reads, 1);
    assert.equal(second, first);

    const extra = history(1, 24);
    await store.upsertWorkouts(extra.workouts, []);
    await store.upsertExercises(extra.exercises, []);
    const third = await loadDataset();
    assert.equal(reads, 2, 'a sync invalidates the cache');
    assert.equal(third.workouts.length, 25);
    assert.equal(third.workouts[0].id, 'w24');

    await store.upsertWorkouts([], ['w24']);
    assert.equal((await loadDataset()).workouts.length, 24, 'a delete invalidates it too');
    await store.upsertExerciseConfigs([{ id: 'cfg-0', name: 'Chest Press (Renamed)', isDefault: false }], []);
    assert.ok((await loadDataset()).exercises.some((e) => e.exerciseName === 'Chest Press (Renamed)'), 'and a config change');
    assert.equal(reads, 4);
  });

  it('writes that change nothing, and rep writes, keep the cache', async () => {
    await loadDataset();
    await store.upsertWorkouts([], []);
    await store.upsertExerciseReps([{ id: 'w0-e0', reps: [] }], []);
    await loadDataset();
    assert.equal(reads, 1);
  });

  it('parallel calls share one load', async () => {
    const all = await Promise.all([loadDataset(), loadDataset(), loadDataset(), loadDataset()]);
    assert.equal(reads, 1);
    assert.ok(all.every((d) => d === all[0]));
  });

  it('keys the cache by store, timezone and corrections', async () => {
    await loadDataset();
    process.env.USER_TIMEZONE = 'Pacific/Kiritimati'; // UTC+14: every date moves a day
    const shifted = await loadDataset();
    assert.equal(reads, 2);
    assert.notEqual(shifted.workouts[0].date, history(24).workouts[23].date);

    await loadDataset([['w0-e0', 'w0-e1']]);
    assert.equal(reads, 3, 'different swapped pairs');

    // Another store (another test, or a different deployment's data) never sees this one's dataset
    const other = new LocalFileStore(path.join(tmpDir, 'other.json'));
    setStoreForTesting(other);
    assert.equal((await loadDataset()).workouts.length, 0);
  });

  it('reloads after 10 minutes even if no version change was seen', async () => {
    await loadDataset();
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 10 * 60 * 1000 + 1;
      await loadDataset();
    } finally {
      Date.now = realNow;
    }
    assert.equal(reads, 2);
  });

  it('a failed load is not cached', async () => {
    const real = store.getWorkouts.bind(store);
    let fail = true;
    store.getWorkouts = () => (fail ? Promise.reject(new Error('redis down')) : real());
    await assert.rejects(loadDataset(), /redis down/);
    fail = false;
    assert.equal((await loadDataset()).workouts.length, 24);
  });

  it('the cached dataset is frozen, so a tool cannot corrupt it for later calls', async () => {
    const ds = await loadDataset();
    assert.throws(() => {
      (ds.workouts as unknown as unknown[]).reverse();
    }, TypeError);
    assert.throws(() => {
      (ds.exercises[0] as { peakForce: number }).peakForce = 0;
    }, TypeError);
  });

  it('every tool answers the same from the cache as from a fresh load', async () => {
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await app.request('https://x3-mcp.example.test/mcp', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      const body = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      assert.ok(!body.result.isError, `${name}: ${body.result.content[0].text}`);
      const text = body.result.content[0].text;
      assert.ok(!text.includes('\n'), `${name}: compact JSON, no indentation`);
      return text;
    };
    const calls: Array<[string, Record<string, unknown>]> = [
      ['get_overview', {}],
      ['list_workouts', { limit: 5 }],
      ['list_workouts', { order: 'asc', startDate: '2026-06-05', endDate: '2026-07-20' }],
      ['get_workout_details', { workoutId: 'w23' }],
      ['get_exercise_trends', { exercise: 'Chest Press' }],
      ['get_exercise_trends', { exercise: 'press' }],
      ['get_exercise_trends', { exercise: 'Deadlift', bandFilter: 'black' }],
      ['get_strength_index', { exercise: 'Chest Press', excludeNotedSets: true }],
      ['get_strength_index', { exercise: 'all' }],
      ['get_strength_index', { exercise: 'Split Squat (L)', baselineWindowDays: 30, bandFilter: 'gray' }],
      ['get_muscle_strength', {}],
      ['compare_periods', { periodAStart: '2026-06-01', periodAEnd: '2026-06-30', periodBStart: '2026-07-01', periodBEnd: '2026-08-15' }],
    ];

    const fresh: string[] = [];
    for (const [name, args] of calls) fresh.push(await call(name, args));
    assert.equal(reads, 1, 'every call after the first used the cache');
    // Second pass over the (frozen, shared) cache: same answers, nothing mutated it
    for (const [i, [name, args]] of calls.entries()) {
      assert.equal(await call(name, args), fresh[i], name);
    }
    // And a cold load gives the same answers as the cached one
    setStoreForTesting(new LocalFileStore(path.join(tmpDir, 'store.json')));
    for (const [i, [name, args]] of calls.entries()) {
      assert.equal(await call(name, args), fresh[i], `${name} (cold)`);
    }
  });
});
