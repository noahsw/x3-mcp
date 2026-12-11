import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { getStore, setStoreForTesting } from '../src/store.js';
import type { CompactExercise } from '../src/types.js';

type Command = Array<string | number>;

/**
 * Runs the real UpstashStore against a fake Upstash REST endpoint and records the commands
 * it sends, one entry per HTTP request.
 */
describe('UpstashStore writes', () => {
  const saved: Record<string, string | undefined> = {};
  const realFetch = globalThis.fetch;
  let requests: Command[][];

  beforeEach(() => {
    for (const k of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN']) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.UPSTASH_REDIS_REST_URL = 'https://fake-upstash.example.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'fake-token';
    requests = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Command | Command[];
      const commands = String(url).endsWith('/pipeline') ? (body as Command[]) : [body as Command];
      requests.push(commands);
      const results = commands.map(() => ({ result: 1 }));
      const payload = String(url).endsWith('/pipeline') ? results : results[0];
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    setStoreForTesting(null); // getStore() now builds an UpstashStore from the env
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    setStoreForTesting(null);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const exercise = (id: string, noteBytes = 0) =>
    ({ id, workoutId: 'w', note: 'x'.repeat(noteBytes) }) as unknown as CompactExercise;

  it('writes and deletes in one round trip', async () => {
    const store = getStore();
    assert.equal(store.backend, 'upstash-redis');

    await store.upsertExercises([exercise('a'), exercise('b'), exercise('c')], ['old']);
    assert.equal(requests.length, 1, 'one HTTP request');
    assert.deepEqual(
      requests[0].map((c) => c[0]),
      ['hset', 'hdel']
    );
    assert.deepEqual(requests[0][0].filter((_, i) => i >= 2 && i % 2 === 0), ['a', 'b', 'c']);
    assert.deepEqual(requests[0][1], ['hdel', 'x3:exercises', 'old']);

    await store.upsertExerciseReps([{ id: 'a', reps: [] }], ['old']);
    assert.equal(requests.length, 2);
    assert.deepEqual(
      requests[1].map((c) => c[0]),
      ['hset', 'hdel']
    );
  });

  it('sends nothing for an empty write', async () => {
    await getStore().upsertWorkouts([], []);
    assert.equal(requests.length, 0);
  });

  it('splits a large sync into requests under the size limit, writing each record once', async () => {
    const store = getStore();
    // ~2.4 MB: a first backfill of a long history
    const items = Array.from({ length: 3000 }, (_, i) => exercise(`e${i}`, 800));
    await store.upsertExercises(items, []);

    assert.ok(requests.length >= 4 && requests.length <= 6, `${requests.length} requests`);
    for (const req of requests) {
      assert.ok(JSON.stringify(req).length < 700 * 1024, 'each request well under 1 MB');
    }
    const written = requests.flat().filter((c) => c[0] === 'hset').flatMap((c) => c.filter((_, i) => i >= 2 && i % 2 === 0));
    assert.equal(written.length, 3000);
    assert.equal(new Set(written).size, 3000, 'every record written exactly once');
  });
});
