import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import app from '../server.js';
import { getStore, LocalFileStore, setStoreForTesting } from '../src/store.js';
import { syncWithX3, type SyncResult } from '../src/x3-sync.js';
import { AUTH0_URL, buildX3History, fakeX3, X3_URL, type FakeX3 } from './helpers/fake-x3.js';
import { redisSkipReason, startTestRedis, type TestRedis } from './helpers/upstash-redis.js';

/**
 * The production path end to end: a first sync pulls a history from (fake) X3 into the store,
 * then every MCP tool answers from it. It runs on LocalFileStore and on UpstashStore with a
 * real Redis, and both must give the same answers.
 */

const API_KEY = 'test-api-key-0123456789abcdef0123456789abcdef';
const ENV_KEYS = ['MCP_API_KEY', 'MCP_PASSPHRASE', 'MCP_ALLOW_UNAUTHENTICATED', 'USER_TIMEZONE', 'X3_ACCESS_TOKEN', 'X3_REFRESH_TOKEN'];

/** Every tool the server registers, with arguments that exercise it. */
const TOOL_CALLS: Array<[tool: string, args: Record<string, unknown>]> = [
  ['get_overview', {}],
  ['list_workouts', { limit: 5 }],
  ['list_workouts', { workoutType: 'push', order: 'asc', limit: 3 }],
  ['get_workout_details', { workoutId: 'wo-15' }],
  ['get_exercise_trends', { exercise: 'Chest Press' }],
  ['get_strength_index', { exercise: 'all' }],
  ['get_muscle_strength', {}],
  [
    'compare_periods',
    { periodAStart: '2026-09-01', periodAEnd: '2026-09-20', periodBStart: '2026-09-21', periodBEnd: '2026-10-15' },
  ],
  ['sync_workouts', {}],
  ['list_blocked_deletes', {}],
  ['resolve_blocked_deletes', { action: 'keep' }],
];

async function mcp(method: string, params: Record<string, unknown>) {
  const res = await app.request('https://x3-mcp.example.test/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as { result: Record<string, unknown>; error?: unknown };
}

async function callTool(name: string, args: Record<string, unknown>) {
  const { result, error } = await mcp('tools/call', { name, arguments: args });
  assert.equal(error, undefined);
  const content = result.content as Array<{ text: string }>;
  assert.ok(!result.isError, `${name}: ${content[0]?.text}`);
  return JSON.parse(content[0].text);
}

/** Drops values that legitimately differ between two runs (timings, timestamps, backend name). */
function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k]) => !/^(syncStatus|durationMs|storageBackend|lastSyncedAt|lastCheckedAt|dataAsOf)$/.test(k))
        .map(([k, v]) => [k, scrub(v)])
    );
  }
  return value;
}

const redisSkip = redisSkipReason();
let redis: TestRedis | undefined;
before(async () => {
  if (!redisSkip) redis = await startTestRedis();
});
after(async () => {
  await redis?.stop();
});

const answers: Record<string, unknown[]> = {};

for (const backend of ['LocalFileStore', 'UpstashStore on Redis']) {
  const skip = backend === 'LocalFileStore' ? undefined : (redisSkip ?? undefined);
  describe(`First sync, then every tool: ${backend}`, { skip }, () => {
    let tmpDir: string;
    let x3: FakeX3;
    let firstSync: SyncResult;
    const savedEnv: Record<string, string | undefined> = {};
    let innerFetch: typeof fetch;

    before(async () => {
      for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
      for (const k of ENV_KEYS) delete process.env[k];
      process.env.MCP_API_KEY = API_KEY;
      process.env.USER_TIMEZONE = 'UTC';
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-e2e-'));
      if (backend === 'LocalFileStore') setStoreForTesting(new LocalFileStore(path.join(tmpDir, 'store.json')));
      else await redis!.useAsStore();

      // Tools call X3 through the global fetch, so route X3 and Auth0 to the fake.
      x3 = fakeX3(buildX3History());
      innerFetch = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        return url.startsWith(X3_URL) || url === AUTH0_URL ? x3.fetchImpl(url, init) : innerFetch(input, init);
      }) as typeof fetch;

      // The stored X3 token has expired, as after a few quiet days.
      await getStore().setAuthTokens({
        accessToken: 'expired',
        refreshToken: 'rt-0',
        expiresAt: 1,
        updatedAt: new Date().toISOString(),
      });
      firstSync = await syncWithX3({ pageLimit: 10, timeBudgetMs: 60_000 });
    });

    after(async () => {
      globalThis.fetch = innerFetch;
      redis?.restore();
      setStoreForTesting(null);
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it('pulls the whole history in pages, refreshing the expired X3 token once', async () => {
      assert.equal(firstSync.complete, true);
      assert.deepEqual(firstSync.upserted, { exerciseConfig: 3, workoutConfig: 1, workout: 16, exercise: 48 });
      assert.equal(x3.calls.filter((c) => c === 'auth0').length, 1);
      assert.equal(x3.calls.filter((c) => c === '/get-changes exercise').length, 5, '48 exercises in pages of 10');
      assert.equal(Object.keys(await getStore().getWorkouts()).length, 16);
    });

    it('lists exactly the tools this suite calls', async () => {
      const { result } = await mcp('tools/list', {});
      const listed = (result.tools as Array<{ name: string }>).map((t) => t.name).sort();
      assert.deepEqual(listed, [...new Set(TOOL_CALLS.map(([t]) => t))].sort());
    });

    it('answers every tool from the synced data', async () => {
      const out: unknown[] = [];
      for (const [tool, args] of TOOL_CALLS) out.push(await callTool(tool, args));
      answers[backend] = out;

      const [overview, latest, pushAsc, details, trends, strength, muscle, compare, sync, blocked] = out as Array<
        Record<string, any>
      >;
      assert.equal(JSON.stringify(overview).includes('"totalWorkouts":16'), true, JSON.stringify(overview).slice(0, 300));
      assert.equal(latest.workouts.length, 5);
      assert.equal(latest.workouts[0].workoutId ?? latest.workouts[0].id, 'wo-15');
      assert.equal(pushAsc.workouts[0].workoutId ?? pushAsc.workouts[0].id, 'wo-0');
      // Rep data comes from a separate hash, read back per workout.
      assert.equal(details.exercises.length, 3);
      for (const ex of details.exercises) assert.equal(ex.reps.length, 8, JSON.stringify(ex).slice(0, 200));
      assert.ok(details.exercises.some((e: { exerciseName: string }) => e.exerciseName === 'Chest Press'));
      assert.ok(JSON.stringify(trends).includes('Chest Press'));
      assert.equal(strength.exercises.length, 3);
      assert.equal(typeof muscle.overall.score, 'number');
      assert.ok(compare.periodA && compare.periodB, Object.keys(compare).join());
      assert.equal(sync.upToDate, true);
      assert.equal(blocked.count, 0);
    });
  });
}

describe('Both stores', { skip: redisSkip ?? undefined }, () => {
  it('give the same answer to every tool', () => {
    const local = answers.LocalFileStore;
    const upstash = answers['UpstashStore on Redis'];
    assert.ok(local && upstash, 'both backends ran');
    TOOL_CALLS.forEach(([tool], i) => assert.deepEqual(scrub(upstash[i]), scrub(local[i]), tool));
  });
});
