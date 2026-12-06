import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import app from '../server.js';
import {
  buildStrengthIndex,
  computeTypicalSetComparisons,
  workoutVsTypical,
  type Dataset,
} from '../src/analytics.js';
import { LocalFileStore, setStoreForTesting } from '../src/store.js';
import type { CompactExercise, CompactWorkout } from '../src/types.js';

const LIFTS = [
  { configId: 'cfg-chest', name: 'Chest Press', base: 300 },
  { configId: 'cfg-ohp', name: 'Overhead Press', base: 180 },
  { configId: 'cfg-tri', name: 'Tricep Press', base: 120 },
];
const START = Date.parse('2026-06-01T17:00:00Z');

/**
 * 30 Push workouts, ~2.3 days apart, three lifts each, small deterministic wobble.
 * `dayFactor[i]` scales every lift in workout i (a whole good/bad day); `liftFactor`
 * scales one lift in one workout. Workout 20's tricep set is flagged inaccurate.
 */
function buildHistory(dayFactor: Record<number, number> = {}, liftFactor: Record<string, number> = {}) {
  const workouts: CompactWorkout[] = [];
  const exercises: CompactExercise[] = [];
  for (let i = 0; i < 30; i++) {
    const createdAt = new Date(START + i * 2.3 * 86_400_000).toISOString();
    const ids: string[] = [];
    LIFTS.forEach((lift, k) => {
      const wobble = 1 + (((i * 7 + k * 3) % 5) - 2) * 0.01; // -2%..+2%
      const pk = lift.base * wobble * (dayFactor[i] ?? 1) * (liftFactor[`${i}:${k}`] ?? 1);
      const id = `w${i}-e${k}`;
      ids.push(id);
      exercises.push({
        id,
        workoutId: `w${i}`,
        exerciseConfigId: lift.configId,
        createdAt: new Date(Date.parse(createdAt) + k * 120_000).toISOString(),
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
        isInaccurate: i === 20 && k === 2,
        note: '',
      });
    });
    workouts.push({
      id: `w${i}`,
      createdAt,
      updatedAt: createdAt,
      date: createdAt.slice(0, 10),
      workoutConfigId: 'cfg-push',
      activeDurationSec: 600,
      totalDurationSec: 700,
      note: '',
      exerciseIds: ids,
    });
  }
  return { workouts, exercises };
}

function asDataset(exercises: CompactExercise[]): Dataset {
  const names: Record<string, string> = Object.fromEntries(LIFTS.map((l) => [l.configId, l.name]));
  const hydrated = exercises
    .map((e) => ({ ...e, exerciseName: names[e.exerciseConfigId] }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { exercises: hydrated, workouts: [], workoutsById: {}, exerciseConfigs: {}, workoutConfigs: {} } as unknown as Dataset;
}

describe('vsTypicalSet outside get_strength_index', () => {
  it('matches get_strength_index set for set, and skips inaccurate sets', () => {
    const { exercises } = buildHistory({ 12: 0.9 }, { '25:0': 1.08 });
    const ds = asDataset(exercises);
    const lookup = computeTypicalSetComparisons(ds, exercises.map((e) => e.id));

    let compared = 0;
    for (const lift of LIFTS) {
      const res = buildStrengthIndex(ds, { exercise: lift.name });
      for (const set of res.exercises![0].sets!) {
        const id = exercises.find((e) => e.workoutId === set.workoutId && e.exerciseConfigId === lift.configId)!.id;
        assert.equal(lookup.get(id)?.vsTypicalSet, set.vsTypicalSet, `${lift.name} ${set.date}`);
        assert.equal(lookup.get(id)?.typicalEffectiveForce, set.typicalEffectiveForce);
        compared += 1;
      }
    }
    assert.equal(compared, 89, '90 sets minus the inaccurate one');
    assert.equal(lookup.has('w20-e2'), false);
  });

  it('workoutVsTypical is the median across lifts and needs at least 2 of them', () => {
    assert.equal(workoutVsTypical([98, 104, 101]), 101);
    assert.equal(workoutVsTypical([108, 99, null, 100, 97]), 99.5);
    assert.equal(workoutVsTypical([103, null]), null);
    assert.equal(workoutVsTypical([]), null);
  });
});

describe('list_workouts / get_workout_details over MCP', () => {
  let tmpDir: string;
  const saved: Record<string, string | undefined> = {};
  const API_KEY = 'test-api-key-0123456789abcdef0123456789abcdef';

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-vs-typical-'));
    const store = new LocalFileStore(path.join(tmpDir, 'store.json'));
    setStoreForTesting(store);
    for (const k of ['MCP_API_KEY', 'MCP_ALLOW_UNAUTHENTICATED', 'USER_TIMEZONE']) saved[k] = process.env[k];
    process.env.MCP_API_KEY = API_KEY;
    process.env.USER_TIMEZONE = 'UTC';
    delete process.env.MCP_ALLOW_UNAUTHENTICATED;

    // Workout 28 is a bad day across the board; workout 29 is normal except one great lift.
    const { workouts, exercises } = buildHistory({ 28: 0.85 }, { '29:0': 1.1 });
    await store.upsertExerciseConfigs(
      LIFTS.map((l) => ({ id: l.configId, name: l.name, isDefault: false })),
      []
    );
    await store.upsertWorkoutConfigs([{ id: 'cfg-push', name: 'Push Day', isDefault: false, exerciseConfigIds: [] }], []);
    await store.upsertWorkouts(workouts, []);
    await store.upsertExercises(exercises, []);
    // Fresh cache: no X3 sync is attempted
    await store.setSyncMeta({ hashes: { workout: 'h' }, cursors: {}, lastCheckedAt: new Date().toISOString() });
  });

  afterEach(async () => {
    setStoreForTesting(null);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function callTool(name: string, args: Record<string, unknown>) {
    const res = await app.request('https://x3-mcp.example.test/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    assert.ok(!body.result.isError, body.result.content[0]?.text);
    return JSON.parse(body.result.content[0].text);
  }

  type Listed = {
    id: string;
    workoutVsTypical: number | null;
    exercises: Array<{ name: string; vsTypicalSet: number | null; typicalEffectiveForce: number | null }>;
  };

  it('answers "how was my last workout?" in one list_workouts call', async () => {
    const { workouts } = (await callTool('list_workouts', { limit: 3 })) as { workouts: Listed[] };
    const [latest, badDay, normal] = workouts;
    assert.deepEqual(
      workouts.map((w) => w.id),
      ['w29', 'w28', 'w27']
    );

    // One standout lift doesn't make it a standout day
    assert.ok(latest.exercises[0].vsTypicalSet! > 107, `chest ${latest.exercises[0].vsTypicalSet}`);
    assert.ok(Math.abs(latest.workoutVsTypical! - 100) < 3, `day ${latest.workoutVsTypical}`);

    // A whole bad day shows up at the workout level
    assert.ok(badDay.workoutVsTypical! < 88, `day ${badDay.workoutVsTypical}`);
    assert.ok(badDay.exercises.every((e) => e.vsTypicalSet! < 90));

    assert.ok(Math.abs(normal.workoutVsTypical! - 100) < 3);
    assert.ok(latest.exercises.every((e) => typeof e.typicalEffectiveForce === 'number'));
  });

  it('get_workout_details carries the same numbers', async () => {
    const { workouts } = (await callTool('list_workouts', { limit: 1 })) as { workouts: Listed[] };
    const details = (await callTool('get_workout_details', { workoutId: 'w29' })) as Listed;
    assert.equal(details.workoutVsTypical, workouts[0].workoutVsTypical);
    assert.deepEqual(
      details.exercises.map((e) => e.vsTypicalSet),
      workouts[0].exercises.map((e) => e.vsTypicalSet)
    );
  });

  it('is null for the first workouts, before there is a typical set to compare with', async () => {
    const { workouts } = (await callTool('list_workouts', { limit: 4, order: 'asc' })) as { workouts: Listed[] };
    assert.deepEqual(
      workouts.map((w) => w.workoutVsTypical === null),
      [true, true, true, false]
    );
  });
});
