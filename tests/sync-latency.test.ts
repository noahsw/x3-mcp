import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import app from '../server.js';
import { LocalFileStore, setStoreForTesting } from '../src/store.js';
import { ensureFreshData, syncWithX3 } from '../src/x3-sync.js';

const OLD_HASHES = {
  exerciseConfig: 'hash_ec_11111111',
  workoutConfig: 'hash_wc_11111111',
  workout: 'hash_wo_11111111',
  exercise: 'hash_ex_11111111',
};
const NEW_HASHES = { ...OLD_HASHES, workout: 'hash_wo_22222222' };

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

/** Resolves after `ms`, or rejects like fetch does when `signal` aborts first. */
function delay(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(signal.reason);
    });
  });
}

/** X3 with a changed workout hash; each request takes `latencyMs`. */
function slowX3(latencyMs: number, changesLatencyMs = latencyMs) {
  let requests = 0;
  const fetchImpl = async (url: string, init?: RequestInit) => {
    requests += 1;
    if (url.endsWith('/get-hashes-v2')) {
      await delay(latencyMs, init?.signal);
      return jsonResponse(NEW_HASHES);
    }
    await delay(changesLatencyMs, init?.signal);
    return jsonResponse({ remaining: 0, latestDate: '2026-12-06T00:00:00.000Z', latestId: 'w-9', changes: [] });
  };
  return { fetchImpl, requests: () => requests };
}

describe('Sync latency (tool calls must not wait on X3)', () => {
  let tmpDir: string;
  let store: LocalFileStore;
  const savedKey = process.env.MCP_API_KEY;

  async function seed(withData: boolean) {
    await store.setAuthTokens({
      accessToken: 'fake-access-token',
      refreshToken: 'fake-refresh-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      updatedAt: new Date().toISOString(),
    });
    await store.setSyncMeta(
      withData
        ? {
            hashes: { ...OLD_HASHES },
            cursors: { workout: { date: '2026-12-01T00:00:00.000Z', id: 'w-5' } },
            lastCheckedAt: '2026-12-01T00:00:00.000Z', // stale: past the 2-minute cooldown
          }
        : { hashes: {}, cursors: {} }
    );
  }

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-latency-'));
    store = new LocalFileStore(path.join(tmpDir, 'store.json'));
    setStoreForTesting(store);
    process.env.MCP_API_KEY = 'test-key-0123456789abcdef0123456789abcdef';
  });

  afterEach(async () => {
    setStoreForTesting(null);
    if (savedKey === undefined) delete process.env.MCP_API_KEY;
    else process.env.MCP_API_KEY = savedKey;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('answers from the cache when X3 is slow, and finishes the sync in the background', async () => {
    await seed(true);
    const x3 = slowX3(300);

    const started = performance.now();
    const status = await ensureFreshData({ waitMs: 50, fetchImpl: x3.fetchImpl });
    const elapsed = performance.now() - started;

    assert.ok(elapsed < 250, `returned after ${elapsed.toFixed(0)}ms; must not wait for X3`);
    assert.equal(status.refreshingInBackground, true);
    assert.equal((await store.getSyncMeta()).hashes.workout, OLD_HASHES.workout, 'not synced yet');

    // A second call while the background sync holds the lock doesn't start another one
    const second = await ensureFreshData({ waitMs: 50, fetchImpl: x3.fetchImpl });
    assert.equal(second.inProgress, true);

    // The background sync completes on its own and the next call sees fresh data
    await delay(900);
    const meta = await store.getSyncMeta();
    assert.equal(meta.hashes.workout, NEW_HASHES.workout);
    assert.ok(Date.now() - Date.parse(meta.lastCheckedAt!) < 5_000);
    assert.equal(x3.requests(), 2, 'one hash check + one page, no duplicate sync');
    assert.deepEqual(await ensureFreshData({ fetchImpl: x3.fetchImpl }), { synced: false, complete: true });
  });

  it("waits for new data once X3 says there is some (the morning-brief case)", async () => {
    await seed(true);
    // Hash check is quick and shows a change; fetching the new workout takes 400ms,
    // far longer than the 50ms wait for the hash check.
    const x3 = slowX3(10, 400);

    const started = performance.now();
    const status = await ensureFreshData({ waitMs: 50, fetchImpl: x3.fetchImpl });
    const elapsed = performance.now() - started;

    assert.deepEqual(status, { synced: true, complete: true }, 'answer includes the new data');
    assert.ok(elapsed >= 400, `returned after ${elapsed.toFixed(0)}ms, before the new data arrived`);
    assert.equal((await store.getSyncMeta()).hashes.workout, NEW_HASHES.workout);
  });

  it('never waits past the sync budget, even for new data', async () => {
    await seed(true);
    const x3 = slowX3(10, 30_000); // hash check fine, changes page hangs

    const started = performance.now();
    const status = await ensureFreshData({ waitMs: 50, syncBudgetMs: 2_000, fetchImpl: x3.fetchImpl });
    const elapsed = performance.now() - started;

    assert.ok(elapsed < 2_300, `waited ${elapsed.toFixed(0)}ms with a 2000ms budget`);
    assert.deepEqual(status, { synced: true, complete: false });
  });

  it('still returns the synced result when X3 answers within the wait', async () => {
    await seed(true);
    const status = await ensureFreshData({ waitMs: 1_000, fetchImpl: slowX3(10).fetchImpl });
    assert.deepEqual(status, { synced: true, complete: true });
    assert.equal((await store.getSyncMeta()).hashes.workout, NEW_HASHES.workout);
  });

  it('waits for the initial sync when there is nothing cached to serve', async () => {
    await seed(false);
    const status = await ensureFreshData({ waitMs: 20, fetchImpl: slowX3(150).fetchImpl });
    assert.equal(status.refreshingInBackground, undefined);
    assert.equal(status.complete, true);
    assert.equal((await store.getSyncMeta()).hashes.workout, NEW_HASHES.workout);
  });

  it('a background sync that fails is logged, never an unhandled rejection', async () => {
    await seed(true);
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    const errors: unknown[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => void errors.push(args.join(' '));
    try {
      const fetchImpl = async () => {
        await delay(150);
        return new Response('down', { status: 503 });
      };
      const status = await ensureFreshData({ waitMs: 20, fetchImpl });
      assert.equal(status.refreshingInBackground, true);
      await delay(400);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      console.error = realError;
    }
    assert.deepEqual(unhandled, []);
    assert.ok(errors.some((e) => String(e).includes('Background X3 sync failed')));
  });

  it('sync_workouts waits out a sync already running in the background instead of reporting nothing', async () => {
    await seed(true);
    // Another tool call's background sync holds the lock for 300ms more
    const held = await store.tryAcquireLock('x3-sync', 60_000);
    assert.ok(held);
    const release = setTimeout(() => void store.releaseLock('x3-sync', held), 300);

    const realFetch = globalThis.fetch;
    globalThis.fetch = slowX3(10).fetchImpl as typeof fetch;
    try {
      const started = performance.now();
      const res = await app.request('https://x3-mcp.example.test/mcp', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.MCP_API_KEY}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'sync_workouts', arguments: {} },
        }),
      });
      const body = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      assert.ok(!body.result.isError, body.result.content[0].text);
      const out = JSON.parse(body.result.content[0].text);

      assert.ok(performance.now() - started >= 300, 'waited for the running sync');
      assert.equal(out.upToDate, true);
      assert.equal(out.alreadyRunning, undefined);
      assert.equal(out.note, undefined);
      assert.equal((await store.getSyncMeta()).hashes.workout, NEW_HASHES.workout);
    } finally {
      globalThis.fetch = realFetch;
      clearTimeout(release);
    }
  });

  it('treats the time budget as a hard limit: a hung page is cut off, not waited out', async () => {
    await seed(true);
    // Hash check is quick; the changes page would take 30s (longer than the 10s request timeout)
    const x3 = slowX3(10, 30_000);

    const started = performance.now();
    const res = await syncWithX3({ timeBudgetMs: 2_000, fetchImpl: x3.fetchImpl });
    const elapsed = performance.now() - started;

    assert.ok(elapsed < 2_300, `sync took ${elapsed.toFixed(0)}ms with a 2000ms budget`);
    assert.equal(res.complete, false, 'reported as partial, not thrown as an error');
    const meta = await store.getSyncMeta();
    assert.equal(meta.hashes.workout, OLD_HASHES.workout, 'table not marked synced');
    assert.equal(meta.cursors.workout?.id, 'w-5', 'cursor unchanged, so the next sync resumes here');
  });
});
