import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { LocalFileStore, setStoreForTesting } from '../src/store.js';
import type { CompactExercise, CompactWorkout } from '../src/types.js';
import { syncWithX3 } from '../src/x3-sync.js';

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
    const saved = (await store.getExercises())['e-1'];
    assert.equal(saved.recordedRepCount, 20);
    assert.equal(saved.peakForce, 155);
  });
});
