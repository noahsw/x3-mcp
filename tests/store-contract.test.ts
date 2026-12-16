import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { getStore, LocalFileStore, setStoreForTesting, type DataStore } from '../src/store.js';
import type { CompactExercise, CompactWorkout, OAuthCodeRecord, X3AuthTokens } from '../src/types.js';
import { redisSkipReason, startTestRedis, type TestRedis } from './helpers/upstash-redis.js';

/**
 * The same behaviour checks against both stores: LocalFileStore (dev and most other tests) and
 * UpstashStore on a real Redis (production). A difference between the two is a bug that the
 * rest of the suite, which runs on LocalFileStore, cannot see.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Backend {
  name: string;
  skip: string | false;
  setUp(): Promise<DataStore>;
  tearDown(): Promise<void>;
  /** The stored x3:auth record exactly as it sits on disk / in Redis. */
  rawAuth(): Promise<string>;
  writeRawAuth(json: string): Promise<void>;
}

const redisSkip = redisSkipReason();
let redis: TestRedis | undefined;
before(async () => {
  if (!redisSkip) redis = await startTestRedis();
});
after(async () => {
  await redis?.stop();
});

let tmpDir = '';
const local: Backend = {
  name: 'LocalFileStore',
  skip: false,
  async setUp() {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-contract-'));
    const store = new LocalFileStore(path.join(tmpDir, 'store.json'));
    setStoreForTesting(store);
    return store;
  },
  async tearDown() {
    setStoreForTesting(null);
    await fs.rm(tmpDir, { recursive: true, force: true });
  },
  async rawAuth() {
    const db = JSON.parse(await fs.readFile(path.join(tmpDir, 'store.json'), 'utf-8'));
    return JSON.stringify(db.auth);
  },
  async writeRawAuth(json) {
    const file = path.join(tmpDir, 'store.json');
    const db = JSON.parse(await fs.readFile(file, 'utf-8').catch(() => '{}'));
    await fs.writeFile(file, JSON.stringify({ ...db, auth: JSON.parse(json) }));
  },
};

const upstash: Backend = {
  name: 'UpstashStore on Redis',
  skip: redisSkip ?? false,
  async setUp() {
    await redis!.useAsStore();
    const store = getStore();
    assert.equal(store.backend, 'upstash-redis');
    return store;
  },
  async tearDown() {
    redis!.restore();
  },
  async rawAuth() {
    return String(await redis!.command('GET', 'x3:auth'));
  },
  async writeRawAuth(json) {
    await redis!.command('SET', 'x3:auth', json);
  },
};

const tokens: X3AuthTokens = {
  accessToken: 'access-token-value',
  refreshToken: 'refresh-token-value',
  expiresAt: 1_900_000_000_000,
  updatedAt: '2026-12-16T00:00:00.000Z',
};

const workout = (id: string, note: string): CompactWorkout => ({
  id,
  createdAt: '2026-12-01T17:00:00.000Z',
  updatedAt: '2026-12-01T17:00:00.000Z',
  date: '2026-12-01',
  workoutConfigId: 'cfg',
  activeDurationSec: 600,
  totalDurationSec: 700,
  note,
  exerciseIds: [],
});

const codeRecord = (expiresInMs: number): OAuthCodeRecord => ({
  clientId: 'client-1',
  redirectUri: 'https://client.example.test/cb',
  codeChallenge: 'challenge',
  codeChallengeMethod: 'S256',
  scope: 'workouts:read',
  expiresAt: Date.now() + expiresInMs,
});

for (const backend of [local, upstash]) {
  describe(`DataStore contract: ${backend.name}`, { skip: backend.skip || undefined }, () => {
    let store: DataStore;
    const saved: Record<string, string | undefined> = {};

    beforeEach(async () => {
      for (const k of ['X3_TOKEN_ENCRYPTION_KEY', 'MCP_API_KEY', 'MCP_PASSPHRASE']) saved[k] = process.env[k];
      process.env.X3_TOKEN_ENCRYPTION_KEY = 'contract-test-encryption-key-0123456789';
      delete process.env.MCP_API_KEY;
      delete process.env.MCP_PASSPHRASE;
      store = await backend.setUp();
    });

    afterEach(async () => {
      await backend.tearDown();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    it('round-trips the X3 tokens and keeps them encrypted at rest', async () => {
      assert.equal(await store.getAuthTokens(), null);
      await store.setAuthTokens(tokens);
      assert.deepEqual(await store.getAuthTokens(), tokens);
      const raw = await backend.rawAuth();
      assert.match(raw, /"enc":"aes-256-gcm"/);
      assert.ok(!raw.includes(tokens.accessToken) && !raw.includes(tokens.refreshToken!), raw);
    });

    it('encrypts a legacy plaintext token record the first time it is read', async () => {
      await store.setSyncMeta({ hashes: {}, cursors: {} }); // the local file must exist first
      await backend.writeRawAuth(JSON.stringify(tokens));
      assert.deepEqual(await store.getAuthTokens(), tokens);
      const raw = await backend.rawAuth();
      assert.match(raw, /"enc":"aes-256-gcm"/);
      assert.ok(!raw.includes(tokens.accessToken), raw);
      assert.deepEqual(await store.getAuthTokens(), tokens);
    });

    it('defaults sync state to empty and round-trips it', async () => {
      assert.deepEqual(await store.getSyncMeta(), { hashes: {}, cursors: {} });
      assert.deepEqual(await store.getPendingDeletes(), {});
      const meta = {
        hashes: { workout: 'hw', exercise: 'he' },
        cursors: { workout: { date: '2026-12-01T00:00:00Z', id: 'w1' } },
        lastCheckedAt: '2026-12-16T00:00:00.000Z',
        pendingDeleteCounts: { workout: 4 },
      };
      await store.setSyncMeta(meta);
      assert.deepEqual(await store.getSyncMeta(), meta);
      const pending = { workout: { w1: '2026-12-15T00:00:00.000Z' } };
      await store.setPendingDeletes(pending);
      assert.deepEqual(await store.getPendingDeletes(), pending);
    });

    it('upserts, overwrites and deletes records, keeping values that look like JSON as strings', async () => {
      // Notes are free text: a value that happens to parse as JSON must come back unchanged.
      const notes = ['123', 'null', 'true', '{"a":1}', '[1,2]', '💪 Ünïcode', ''];
      await store.upsertWorkouts(notes.map((n, i) => workout(`w${i}`, n)), []);
      const got = await store.getWorkouts();
      assert.deepEqual(Object.keys(got).sort(), notes.map((_, i) => `w${i}`).sort());
      notes.forEach((n, i) => assert.strictEqual(got[`w${i}`].note, n));

      await store.upsertWorkouts([workout('w0', 'edited')], ['w1', 'never-existed']);
      const after = await store.getWorkouts();
      assert.equal(after.w0.note, 'edited');
      assert.ok(!('w1' in after));
      assert.equal(Object.keys(after).length, notes.length - 1);

      await store.upsertExerciseConfigs([{ id: '42', name: 'Chest Press', isDefault: true }], []);
      assert.deepEqual(await store.getExerciseConfigs(), { '42': { id: '42', name: 'Chest Press', isDefault: true } });
      await store.upsertWorkoutConfigs([{ id: 'wc', name: 'Push', isDefault: false, exerciseConfigIds: ['42'] }], []);
      assert.deepEqual((await store.getWorkoutConfigs()).wc.exerciseConfigIds, ['42']);
      await store.upsertExercises([{ id: 'e1', workoutId: 'w0', note: '0' } as unknown as CompactExercise], []);
      assert.strictEqual((await store.getExercises()).e1.note, '0');
    });

    it('reads reps only for the ids asked, including an empty rep list', async () => {
      const reps = [{ i: 0, peak: 301.5, values: [1, 2.5, 3] }] as never;
      await store.upsertExerciseReps(
        [
          { id: 'e1', reps },
          { id: 'e2', reps: [] },
          { id: 'e3', reps },
        ],
        []
      );
      assert.deepEqual(await store.getExerciseRepsByIds([]), {});
      assert.deepEqual(await store.getExerciseRepsByIds(['e1', 'e2', 'missing']), { e1: reps, e2: [] });
      await store.upsertExerciseReps([], ['e1']);
      assert.deepEqual(await store.getExerciseRepsByIds(['e1', 'e3']), { e3: reps });
    });

    it('stores OAuth clients and lets exactly one concurrent caller consume an auth code', async () => {
      const client = {
        clientId: 'client-1',
        clientName: 'Test',
        redirectUris: ['https://client.example.test/cb'],
        createdAt: '2026-12-16T00:00:00.000Z',
      };
      assert.equal(await store.getOAuthClient('client-1'), null);
      await store.setOAuthClient(client, 3600);
      assert.deepEqual(await store.getOAuthClient('client-1'), client);

      const record = codeRecord(60_000);
      await store.setOAuthCode('code-1', record, 60);
      const results = await Promise.all(Array.from({ length: 6 }, () => store.consumeOAuthCode('code-1')));
      assert.equal(results.filter(Boolean).length, 1);
      assert.deepEqual(results.find(Boolean), record);
      assert.equal(await store.consumeOAuthCode('code-1'), null);
      assert.equal(await store.consumeOAuthCode('unknown'), null);
    });

    it('does not hand out an auth code after it expires', async () => {
      await store.setOAuthCode('code-2', codeRecord(1000), 1);
      await sleep(1100);
      assert.equal(await store.consumeOAuthCode('code-2'), null);
    });

    it('lets exactly one concurrent caller consume a refresh token id, until it expires', async () => {
      await store.setRefreshTokenJti('jti-1', 60);
      const results = await Promise.all(Array.from({ length: 6 }, () => store.consumeRefreshTokenJti('jti-1')));
      assert.deepEqual(results.filter(Boolean), [true]);
      assert.equal(await store.consumeRefreshTokenJti('jti-1'), false);

      await store.setRefreshTokenJti('jti-2', 1);
      await sleep(1100);
      assert.equal(await store.consumeRefreshTokenJti('jti-2'), false);
    });

    it('starts the revocation epoch at 0 and counts up', async () => {
      assert.strictEqual(await store.getRevocationEpoch(), 0);
      assert.strictEqual(await store.bumpRevocationEpoch(), 1);
      assert.strictEqual(await store.bumpRevocationEpoch(), 2);
      assert.strictEqual(await store.getRevocationEpoch(), 2);
    });

    it('counts rate-limit hits within the window and starts over after it', async () => {
      assert.strictEqual(await store.getRateLimitCount('b'), 0);
      const counts = await Promise.all(Array.from({ length: 5 }, () => store.incrementRateLimit('b', 1)));
      assert.deepEqual(counts.sort(), [1, 2, 3, 4, 5]);
      assert.strictEqual(await store.getRateLimitCount('b'), 5);
      assert.strictEqual(await store.getRateLimitCount('other'), 0);
      await sleep(1100);
      assert.strictEqual(await store.getRateLimitCount('b'), 0);
      assert.strictEqual(await store.incrementRateLimit('b', 1), 1);
    });

    it('gives a lock to one holder at a time, frees it only for that holder, and lets it expire', async () => {
      const tokensWon = (await Promise.all(Array.from({ length: 5 }, () => store.tryAcquireLock('l', 10_000)))).filter(
        Boolean
      ) as string[];
      assert.equal(tokensWon.length, 1);
      await store.releaseLock('l', 'not-the-holder');
      assert.equal(await store.tryAcquireLock('l', 10_000), null, 'a stranger cannot release it');
      await store.releaseLock('l', tokensWon[0]);
      const second = await store.tryAcquireLock('l', 150);
      assert.ok(second);
      assert.equal(await store.tryAcquireLock('l', 150), null);
      await sleep(250);
      assert.ok(await store.tryAcquireLock('l', 150), 'an abandoned lock expires');
    });
  });
}

describe('UpstashStore specifics', { skip: redisSkip ?? undefined }, () => {
  let store: DataStore;
  beforeEach(async () => {
    await redis!.useAsStore();
    store = getStore();
  });
  afterEach(() => redis!.restore());

  it('expires OAuth clients after the TTL it is given', async () => {
    await store.setOAuthClient(
      { clientId: 'c', clientName: 'C', redirectUris: [], createdAt: '' },
      3600
    );
    const ttl = Number(await redis!.command('TTL', 'x3:oauth:client:c'));
    assert.ok(ttl > 3500 && ttl <= 3600, `TTL ${ttl}`);
  });

  it('gives a rate-limit counter that lost its TTL a new one, so it cannot lock out forever', async () => {
    await redis!.command('SET', 'x3:rl:stuck', '7');
    assert.equal(await store.incrementRateLimit('stuck', 900), 8);
    const ttl = Number(await redis!.command('TTL', 'x3:rl:stuck'));
    assert.ok(ttl > 0 && ttl <= 900, `TTL ${ttl}`);
  });

  it('skips a corrupted hash value instead of failing every read', async () => {
    await store.upsertWorkouts([workout('good', '')], []);
    await redis!.command('HSET', 'x3:workouts', 'bad', '{"id":"bad",');
    assert.deepEqual(Object.keys(await store.getWorkouts()), ['good']);
  });

  it('does not let a stale token upgrade overwrite tokens refreshed in the meantime', async () => {
    process.env.X3_TOKEN_ENCRYPTION_KEY = 'contract-test-encryption-key-0123456789';
    try {
      // A plaintext record is read (and queued for re-encryption) while another invocation
      // writes freshly refreshed tokens: the compare-and-set must leave the fresh ones alone.
      await redis!.command('SET', 'x3:auth', JSON.stringify(tokens));
      const fresh = { ...tokens, accessToken: 'fresh-access', refreshToken: 'fresh-refresh' };
      await Promise.all([store.getAuthTokens(), store.setAuthTokens(fresh)]);
      assert.deepEqual(await store.getAuthTokens(), fresh);
    } finally {
      delete process.env.X3_TOKEN_ENCRYPTION_KEY;
    }
  });
});
