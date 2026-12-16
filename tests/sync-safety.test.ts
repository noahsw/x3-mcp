import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { LocalFileStore, setStoreForTesting } from '../src/store.js';
import type { CompactExercise, CompactWorkout } from '../src/types.js';
import app from '../server.js';
import { ensureFreshData, listPendingDeletes, resolvePendingDeletes, syncWithX3 } from '../src/x3-sync.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Non-destructive X3 cloud sync safety guards', () => {
  let tmpDir: string;
  let store: LocalFileStore;
  const savedKey = process.env.MCP_API_KEY;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-sync-safety-'));
    store = new LocalFileStore(path.join(tmpDir, 'store.json'));
    setStoreForTesting(store);
    process.env.MCP_API_KEY = 'test-key-0123456789abcdef0123456789abcdef';

    // Seed valid non-expired token & existing cached workout history
    await store.setAuthTokens({
      accessToken: 'fake-access-token',
      refreshToken: 'fake-refresh-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      updatedAt: new Date().toISOString(),
    });
    await store.setSyncMeta({
      hashes: {
        exerciseConfig: 'hash_ec_11111111',
        workoutConfig: 'hash_wc_11111111',
        workout: 'hash_wo_11111111',
        exercise: 'hash_ex_11111111',
      },
      cursors: {
        workout: { date: '2026-12-01T00:00:00.000Z', id: 'w-5' },
        exercise: { date: '2026-12-01T00:00:00.000Z', id: 'e-1' },
      },
      lastSyncedAt: '2026-12-01T00:00:00.000Z',
    });

    const workouts: CompactWorkout[] = Array.from({ length: 5 }, (_, i) => ({
      id: `w-${i + 1}`,
      createdAt: `2026-11-0${i + 1}T18:00:00.000Z`,
      updatedAt: `2026-11-0${i + 1}T18:30:00.000Z`,
      date: `2026-11-0${i + 1}`,
      workoutConfigId: 'wc-1',
      activeDurationSec: 600,
      totalDurationSec: 900,
      note: '',
      exerciseIds: ['e-1'],
    }));
    await store.upsertWorkouts(workouts, []);

    const ex: CompactExercise = {
      id: 'e-1',
      workoutId: 'w-1',
      exerciseConfigId: 'ec-1',
      createdAt: '2026-11-01T18:00:00.000Z',
      updatedAt: '2026-11-01T18:05:00.000Z',
      date: '2026-11-01',
      bandType: 'paraforce',
      bands: [{ band: 'light_gray', count: 1 }],
      bandLabel: 'ParaForce: light gray',
      durationSec: 120,
      repCount: 20,
      recordedRepCount: 20,
      repCountOverride: null,
      totalForceScore: 9000,
      peakForce: 155,
      avgPeakForce: 145,
      avgRepDurationSec: 5.5,
      isInaccurate: false,
      note: '',
    };
    await store.upsertExercises([ex], []);
  });

  afterEach(async () => {
    setStoreForTesting(null);
    if (savedKey === undefined) delete process.env.MCP_API_KEY;
    else process.env.MCP_API_KEY = savedKey;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('preserves all cached data and sync_meta if /get-hashes-v2 returns 500 or empty {} during an outage', async () => {
    // 503 outage
    await assert.rejects(() =>
      syncWithX3({
        forceFullResync: true,
        fetchImpl: async () => new Response('Service Unavailable', { status: 503 }),
      })
    );
    assert.equal(Object.keys(await store.getWorkouts()).length, 5);
    assert.equal((await store.getSyncMeta()).hashes.workout, 'hash_wo_11111111');

    // Empty 200 OK {} payload
    await assert.rejects(() =>
      syncWithX3({
        fetchImpl: async () => jsonResponse({}),
      })
    );
    assert.equal(Object.keys(await store.getWorkouts()).length, 5);
    assert.equal((await store.getSyncMeta()).hashes.workout, 'hash_wo_11111111');
  });

  it('blocks mass-delete tombstones (>3 existing workouts) while preserving every cached workout', async () => {
    const fetchImpl = async (url: string) => {
      if (url.endsWith('/get-hashes-v2')) {
        return jsonResponse({
          exerciseConfig: 'hash_ec_11111111',
          workoutConfig: 'hash_wc_11111111',
          workout: 'hash_wo_22222222',
          exercise: 'hash_ex_11111111',
        });
      }
      // Malfunctioning upstream sends delete tombstones for all 5 cached workouts!
      return jsonResponse({
        remaining: 0,
        latestDate: '2026-12-06T00:00:00.000Z',
        latestId: 'w-5',
        changes: ['w-1', 'w-2', 'w-3', 'w-4', 'w-5'].map((id) => ({
          id,
          table: 'workout',
          action: 'delete',
          data: '{}',
        })),
      });
    };

    const res = await syncWithX3({ fetchImpl });
    assert.equal(res.deleted.workout, 0);
    assert.equal(res.blockedDeletes.workout, 5);
    assert.equal(Object.keys(await store.getWorkouts()).length, 5);
  });

  /** Upstream that reports a new workout hash and serves `changes` as a single page. */
  function upstream(changes: Array<{ id: string; action: string; data?: string }>, hash = 'hash_wo_22222222') {
    return async (url: string) => {
      if (url.endsWith('/get-hashes-v2')) {
        return jsonResponse({
          exerciseConfig: 'hash_ec_11111111',
          workoutConfig: 'hash_wc_11111111',
          workout: hash,
          exercise: 'hash_ex_11111111',
        });
      }
      return jsonResponse({
        remaining: 0,
        latestDate: '2026-12-06T00:00:00.000Z',
        latestId: changes[changes.length - 1]?.id ?? 'w-5',
        changes: changes.map((c) => ({ table: 'workout', data: '{}', ...c })),
      });
    };
  }
  const wipe = (ids: string[]) => ids.map((id) => ({ id, action: 'delete' }));
  const ALL = ['w-1', 'w-2', 'w-3', 'w-4', 'w-5'];

  it('keeps blocked deletes as pending instead of dropping them when the cursor moves on', async () => {
    const res = await syncWithX3({ fetchImpl: upstream(wipe(ALL)) });
    assert.equal(res.blockedDeletes.workout, 5);
    assert.deepEqual(res.pendingDeletes, { workout: 5 });

    // The sync still moved past the page (holding it would freeze every later change)...
    const meta = await store.getSyncMeta();
    assert.equal(meta.hashes.workout, 'hash_wo_22222222');
    assert.equal(meta.cursors.workout?.date, '2026-12-06T00:00:00.000Z');
    // ...but the deletes are recorded, and every tool call reports them.
    assert.deepEqual(meta.pendingDeleteCounts, { workout: 5 });
    assert.deepEqual(Object.keys((await store.getPendingDeletes()).workout ?? {}).sort(), ALL);
    const status = await ensureFreshData();
    assert.deepEqual(status.pendingDeletes, { workout: 5 });
    assert.match(status.pendingDeletesNote!, /list_blocked_deletes/);

    // A later no-op sync doesn't forget them
    const again = await syncWithX3({ fetchImpl: upstream([]) });
    assert.deepEqual(again.pendingDeletes, { workout: 5 });

    const listed = await listPendingDeletes();
    assert.equal(listed.length, 5);
    assert.deepEqual(listed.find((e) => e.id === 'w-1')?.summary, {
      date: '2026-11-01',
      workoutName: null,
      exerciseCount: 1,
      activeDurationSec: 600,
      note: undefined,
    });
  });

  it('records pending deletes before advancing the cursor, so a crash in between loses nothing', async () => {
    const realSetSyncMeta = store.setSyncMeta.bind(store);
    store.setSyncMeta = async () => {
      throw new Error('simulated crash before the cursor checkpoint');
    };
    await assert.rejects(() => syncWithX3({ fetchImpl: upstream(wipe(ALL)) }), /simulated crash/);
    store.setSyncMeta = realSetSyncMeta;

    assert.equal(Object.keys((await store.getPendingDeletes()).workout ?? {}).length, 5);
    assert.equal((await store.getSyncMeta()).hashes.workout, 'hash_wo_11111111', 'cursor did not move');
  });

  it('drops a pending delete when X3 later sends the record again or the delete goes through', async () => {
    await syncWithX3({ fetchImpl: upstream(wipe(ALL)) });

    const restored = {
      id: 'w-2',
      action: 'update',
      data: JSON.stringify({ id: 'w-2', created_at: '2026-11-02T18:00:00.000Z', updated_at: '2026-12-07T00:00:00.000Z' }),
    };
    // w-2 comes back as an update; w-3 is deleted again, this time within the limit
    const res = await syncWithX3({ fetchImpl: upstream([restored, ...wipe(['w-3'])], 'hash_wo_33333333') });
    assert.equal(res.deleted.workout, 1);
    assert.deepEqual(res.pendingDeletes, { workout: 3 });
    assert.deepEqual(Object.keys((await store.getPendingDeletes()).workout ?? {}).sort(), ['w-1', 'w-4', 'w-5']);
    assert.equal((await store.getWorkouts())['w-3'], undefined);
  });

  it('applies or keeps pending deletes only when resolved', async () => {
    await syncWithX3({ fetchImpl: upstream(wipe(ALL)) });

    const kept = await resolvePendingDeletes({ action: 'keep', ids: ['w-1', 'w-2', 'nope'] });
    assert.deepEqual(kept.resolved, { workout: 2 });
    assert.deepEqual(kept.notPending, ['nope']);
    assert.deepEqual(kept.remaining, { workout: 3 });
    assert.ok((await store.getWorkouts())['w-1'], 'keep leaves the record');

    const applied = await resolvePendingDeletes({ action: 'apply' });
    assert.deepEqual(applied.resolved, { workout: 3 });
    assert.deepEqual(applied.remaining, {});
    assert.deepEqual(Object.keys(await store.getWorkouts()).sort(), ['w-1', 'w-2']);
    assert.deepEqual((await store.getSyncMeta()).pendingDeleteCounts, {});
    assert.equal((await ensureFreshData()).pendingDeletes, undefined);
  });

  it('applies exercise deletes to the rep data too', async () => {
    await store.upsertExerciseReps([{ id: 'e-1', reps: [] }], []);
    await store.setPendingDeletes({ exercise: { 'e-1': '2026-12-06T00:00:00.000Z' } });
    await resolvePendingDeletes({ action: 'apply', table: 'exercise' });
    assert.equal((await store.getExercises())['e-1'], undefined);
    assert.deepEqual(await store.getExerciseRepsByIds(['e-1']), {});
  });

  it('exposes pending deletes over MCP and lets the client resolve them', async () => {
    await syncWithX3({ fetchImpl: upstream(wipe(ALL)) });
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await app.request('https://x3-mcp.example.test/mcp', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.MCP_API_KEY}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      const body = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      assert.ok(!body.result.isError, body.result.content[0].text);
      return JSON.parse(body.result.content[0].text);
    };

    // Ordinary tool calls carry the warning
    assert.deepEqual((await call('list_workouts', { limit: 1 })).syncStatus.pendingDeletes, { workout: 5 });
    assert.equal((await call('list_blocked_deletes')).count, 5);
    assert.deepEqual((await call('resolve_blocked_deletes', { action: 'keep' })).resolved, { workout: 5 });
    assert.equal((await call('list_workouts', { limit: 1 })).syncStatus.pendingDeletes, undefined);
    assert.equal(Object.keys(await store.getWorkouts()).length, 5);
  });

  it('prevents a corrupt 0-rep cloud payload from overwriting a recorded exercise in cache', async () => {
    const fetchImpl = async (url: string) => {
      if (url.endsWith('/get-hashes-v2')) {
        return jsonResponse({
          exerciseConfig: 'hash_ec_11111111',
          workoutConfig: 'hash_wc_11111111',
          workout: 'hash_wo_11111111',
          exercise: 'hash_ex_22222222',
        });
      }
      return jsonResponse({
        remaining: 0,
        latestDate: '2026-12-06T00:00:00.000Z',
        latestId: 'e-1',
        changes: [
          {
            id: 'e-1',
            table: 'exercise',
            action: 'update',
            data: JSON.stringify({
              id: 'e-1',
              workoutId: 'w-1',
              exerciseConfigId: 'ec-1',
              created_at: '2026-11-01T18:00:00.000Z',
              updated_at: '2026-12-06T00:00:00.000Z',
              band: { type: 'paraforce', bands: [{ band: 'light_gray', count: 1 }] },
              duration: 0,
              repetitions: [],
            }),
          },
        ],
      });
    };

    const res = await syncWithX3({ fetchImpl });
    assert.equal(res.skippedDowngrades, 1);
    assert.equal(res.upserted.exercise, 0, 'a skipped downgrade is not counted as stored');
    const saved = (await store.getExercises())['e-1'];
    assert.equal(saved.recordedRepCount, 20);
    assert.equal(saved.peakForce, 155);
  });

  it('identifies as X3_USER_AGENT when set, and says when X3 may have changed its API', async () => {
    const seen: string[] = [];
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      seen.push((init?.headers as Record<string, string>)['User-Agent']);
      return new Response('gone', { status: 410 });
    };
    const saved = process.env.X3_USER_AGENT;
    try {
      await assert.rejects(syncWithX3({ fetchImpl }), /HTTP 410\)\. The private X3 API may have changed/);
      process.env.X3_USER_AGENT = 'X3F/300 CFNetwork/9999 Darwin/30.0.0';
      await assert.rejects(syncWithX3({ fetchImpl }));
    } finally {
      if (saved === undefined) delete process.env.X3_USER_AGENT;
      else process.env.X3_USER_AGENT = saved;
    }
    assert.match(seen[0], /^X3F\/252 /, 'default');
    assert.equal(seen[seen.length - 1], 'X3F/300 CFNetwork/9999 Darwin/30.0.0');
  });
  it('answers from the cache with a warning when X3 is down', async () => {
    const status = await ensureFreshData({
      fetchImpl: async () => new Response('Service Unavailable', { status: 503 }),
    });
    assert.equal(status.synced, false);
    assert.equal(status.complete, false);
    assert.match(String(status.error), /HTTP 503/);
    assert.equal(Object.keys(await store.getWorkouts()).length, 5);
  });

  it('refuses hashes or change pages in a shape it does not recognise, keeping cache and cursors', async () => {
    const before = await store.getSyncMeta();
    const hashes = { exerciseConfig: 'hash_ec_11111111', workoutConfig: 'hash_wc_11111111', workout: 'hash_wo_22222222', exercise: 'hash_ex_11111111' };
    const cases: Array<[string, (url: string) => Promise<Response>, RegExp]> = [
      ['hashes without workout', async () => jsonResponse({ ...hashes, workout: '' }), /missing workout\/exercise hashes/],
      ['hashes as a list', async () => jsonResponse([hashes]), /missing workout\/exercise hashes/],
      ['hashes as null', async () => jsonResponse(null), /invalid hashes payload/],
      [
        'changes page without a changes list',
        async (url) => jsonResponse(url.endsWith('/get-hashes-v2') ? hashes : { remaining: 0, items: [] }),
        /malformed changes page/,
      ],
    ];
    for (const [name, fetchImpl, error] of cases) {
      await assert.rejects(() => syncWithX3({ fetchImpl }), error, name);
      assert.equal(Object.keys(await store.getWorkouts()).length, 5, name);
      assert.deepEqual((await store.getSyncMeta()).cursors, before.cursors, name);
      assert.equal((await store.getSyncMeta()).hashes.workout, 'hash_wo_11111111', name);
    }
  });
});
