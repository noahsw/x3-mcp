import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import app from '../server.js';
import { LocalFileStore, setStoreForTesting } from '../src/store.js';

const API_KEY = 'test-api-key-0123456789abcdef0123456789abcdef';

describe('Tool input validation and errors', () => {
  let tmpDir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-tool-inputs-'));
    const store = new LocalFileStore(path.join(tmpDir, 'store.json'));
    setStoreForTesting(store);
    for (const k of ['MCP_API_KEY', 'MCP_ALLOW_UNAUTHENTICATED']) saved[k] = process.env[k];
    process.env.MCP_API_KEY = API_KEY;
    delete process.env.MCP_ALLOW_UNAUTHENTICATED;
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

  /** Returns whether the call failed and the text the model would see. */
  async function call(name: string, args: Record<string, unknown>) {
    const res = await app.request('https://x3-mcp.example.test/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = (await res.json()) as {
      result?: { content: Array<{ text: string }>; isError?: boolean };
      error?: { message: string };
    };
    if (body.error) return { failed: true, text: body.error.message };
    return { failed: Boolean(body.result!.isError), text: body.result!.content[0].text };
  }

  it('rejects impossible calendar dates instead of returning null figures', async () => {
    for (const bad of ['2026-02-31', '2026-02-29', '2026-13-01', '2026-4-01']) {
      const r = await call('list_workouts', { startDate: bad });
      assert.equal(r.failed, true, bad);
    }
    const r = await call('compare_periods', {
      periodAStart: '2026-01-01',
      periodAEnd: '2026-02-31',
      periodBStart: '2026-03-01',
      periodBEnd: '2026-03-31',
    });
    assert.equal(r.failed, true);
    assert.equal((await call('list_workouts', { startDate: '2028-02-29' })).failed, false, 'leap day is real');
  });

  it('rejects a reversed date range rather than inflating per-week rates', async () => {
    const r = await call('compare_periods', {
      periodAStart: '2026-01-01',
      periodAEnd: '2026-01-31',
      periodBStart: '2026-03-31',
      periodBEnd: '2026-03-01',
    });
    assert.equal(r.failed, true);
    assert.match(r.text, /periodBStart 2026-03-31 is after its end date 2026-03-01/);

    for (const tool of ['list_workouts', 'get_exercise_trends', 'get_strength_index']) {
      const res = await call(tool, { exercise: 'Chest Press', startDate: '2026-05-01', endDate: '2026-04-01' });
      assert.equal(res.failed, true, tool);
      assert.match(res.text, /after its end date/, tool);
    }
  });

  it('responds with compact JSON (indentation only costs tokens)', async () => {
    const r = await call('list_workouts', { limit: 5 });
    assert.equal(r.failed, false, r.text);
    assert.ok(!r.text.includes('\n'), r.text.slice(0, 80));
    assert.ok('workouts' in JSON.parse(r.text));
  });

  it('get_workout_details marks an unknown workout as an error', async () => {
    const r = await call('get_workout_details', { workoutId: 'no-such-workout' });
    assert.equal(r.failed, true);
    assert.match(r.text, /Workout not found: no-such-workout/);
  });
});
