import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import app from '../server.js';
import { getStore, LocalFileStore, setStoreForTesting, type DataStore } from '../src/store.js';
import { getValidX3AccessToken } from '../src/x3-auth.js';
import { syncWithX3 } from '../src/x3-sync.js';
import { redisSkipReason, startTestRedis, type TestRedis } from './helpers/upstash-redis.js';

const BASE = 'https://x3-mcp.example.test';
const REDIRECT_URI = 'https://client.example.test/oauth-redirect';
const ENV_KEYS = [
  'MCP_API_KEY',
  'MCP_PASSPHRASE',
  'MCP_DISABLE_DCR',
  'MCP_ALLOW_UNAUTHENTICATED',
  'PUBLIC_ORIGIN',
  'X3_ACCESS_TOKEN',
  'X3_REFRESH_TOKEN',
];

function fakeJwt(expSec: number): string {
  const body = Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url');
  return `h.${body}.s`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const redisSkip = redisSkipReason();
let redis: TestRedis | undefined;
before(async () => {
  if (!redisSkip) redis = await startTestRedis();
});
after(async () => {
  await redis?.stop();
});

// Production runs on Upstash, where these races are decided by Redis, so every race runs on both stores.
const BACKENDS = [
  { name: 'LocalFileStore', skip: undefined as string | undefined },
  { name: 'UpstashStore on Redis', skip: redisSkip ?? undefined },
];

for (const backend of BACKENDS)
describe(`Concurrency safety (parallel tool calls / serverless invocations): ${backend.name}`, { skip: backend.skip }, () => {
  let tmpDir: string;
  let store: DataStore;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-concurrency-'));
    if (backend.name === 'LocalFileStore') {
      store = new LocalFileStore(path.join(tmpDir, 'store.json'));
      setStoreForTesting(store);
    } else {
      await redis!.useAsStore();
      store = getStore();
    }
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    process.env.MCP_API_KEY = 'test-api-key-0123456789abcdef0123456789abcdef';
    process.env.MCP_PASSPHRASE = 'test-passphrase-super-secret';
    for (const k of ENV_KEYS.slice(2)) delete process.env[k];
  });

  afterEach(async () => {
    redis?.restore();
    setStoreForTesting(null);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe('X3 Auth0 token refresh', () => {
    it('refreshes exactly once when many parallel calls see an expired token', async () => {
      await store.setAuthTokens({
        accessToken: 'expired-access',
        refreshToken: 'RT-1',
        expiresAt: 1,
        updatedAt: new Date().toISOString(),
      });
      const sent: string[] = [];
      const fetchImpl = async (_url: string, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)).refresh_token);
        await new Promise((r) => setTimeout(r, 25));
        return jsonResponse({ access_token: fakeJwt(Date.now() / 1000 + 86400), refresh_token: 'RT-2' });
      };

      const tokens = await Promise.all(
        Array.from({ length: 6 }, () => getValidX3AccessToken({ fetchImpl }))
      );

      assert.deepEqual(sent, ['RT-1'], 'the rotating refresh token must be exchanged exactly once');
      assert.equal(new Set(tokens).size, 1, 'every caller gets the same refreshed access token');
      assert.equal((await store.getAuthTokens())?.refreshToken, 'RT-2');
    });

    it('does not refresh again on 401 when another call already replaced the rejected token', async () => {
      const fresh = fakeJwt(Date.now() / 1000 + 86400);
      await store.setAuthTokens({
        accessToken: fresh,
        refreshToken: 'RT-2',
        expiresAt: Date.now() + 86_400_000,
        updatedAt: new Date().toISOString(),
      });
      let calls = 0;
      const fetchImpl = async () => {
        calls += 1;
        return jsonResponse({ access_token: fakeJwt(Date.now() / 1000 + 86400), refresh_token: 'RT-3' });
      };

      const token = await getValidX3AccessToken({ rejectedToken: 'old-access-token', fetchImpl });
      assert.equal(token, fresh);
      assert.equal(calls, 0);

      // ...but it does refresh when the stored token is the one that was rejected.
      await getValidX3AccessToken({ rejectedToken: fresh, fetchImpl });
      assert.equal(calls, 1);
    });
  });

  describe('X3 sync', () => {
    it('runs only one sync at a time; concurrent callers report alreadyRunning', async () => {
      await store.setAuthTokens({
        accessToken: 'valid',
        refreshToken: 'rt',
        expiresAt: Date.now() + 86_400_000,
        updatedAt: new Date().toISOString(),
      });
      let hashCalls = 0;
      const fetchImpl = async (url: string) => {
        if (url.endsWith('/get-hashes-v2')) {
          hashCalls += 1;
          await new Promise((r) => setTimeout(r, 30));
          return jsonResponse({ workout: 'hash_wo_1111', exercise: 'hash_ex_1111' });
        }
        return jsonResponse({ remaining: 0, latestDate: '', latestId: '', changes: [] });
      };

      const results = await Promise.all(
        Array.from({ length: 4 }, () => syncWithX3({ fetchImpl }))
      );
      assert.equal(results.filter((r) => !r.alreadyRunning).length, 1);
      assert.equal(results.filter((r) => r.alreadyRunning).length, 3);
      assert.equal(hashCalls, 1, 'parallel tool calls must not fan out parallel requests to X3');

      // Lock is released afterwards
      const again = await syncWithX3({ fetchImpl });
      assert.equal(again.alreadyRunning, undefined);
    });
  });

  describe('OAuth token endpoint', () => {
    async function mintCode() {
      const reg = (await (
        await app.request(`${BASE}/oauth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_name: 'Test', redirect_uris: [REDIRECT_URI] }),
        })
      ).json()) as { client_id: string };
      const verifier = crypto.randomBytes(40).toString('base64url');
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const q = new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      const page = await app.request(`${BASE}/oauth/authorize?${q}`);
      const cookie = page.headers.get('set-cookie')!.split(';')[0];
      const csrf = (await page.text()).match(/name="csrf_token" value="([^"]+)"/)![1];
      const approve = await app.request(`${BASE}/oauth/authorize`, {
        method: 'POST',
        headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          ...Object.fromEntries(q),
          csrf_token: csrf,
          passphrase: 'test-passphrase-super-secret',
        }).toString(),
      });
      const code = new URL(approve.headers.get('location')!).searchParams.get('code')!;
      return { clientId: reg.client_id, verifier, code };
    }

    const tokenRequest = (params: Record<string, string>) =>
      app.request(`${BASE}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
      });

    it('lets exactly one of several concurrent redemptions of an auth code succeed', async () => {
      const { clientId, verifier, code } = await mintCode();
      const params = {
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
      };
      const results = await Promise.all(Array.from({ length: 4 }, () => tokenRequest(params)));
      assert.equal(results.filter((r) => r.status === 200).length, 1);
    });

    it('rotates a refresh token once under concurrency without logging the client out on replay', async () => {
      const { clientId, verifier, code } = await mintCode();
      const pair = (await (
        await tokenRequest({
          grant_type: 'authorization_code',
          code,
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          code_verifier: verifier,
        })
      ).json()) as { refresh_token: string };

      const racing = await Promise.all(
        Array.from({ length: 4 }, () =>
          tokenRequest({ grant_type: 'refresh_token', refresh_token: pair.refresh_token })
        )
      );
      const winners = racing.filter((r) => r.status === 200);
      assert.equal(winners.length, 1, 'a refresh token must be single-use even under concurrency');

      // The losing replays are rejected, but nothing else is revoked: the token the
      // winner received keeps working.
      const rotated = (await winners[0].json()) as { refresh_token: string };
      const next = await tokenRequest({
        grant_type: 'refresh_token',
        refresh_token: rotated.refresh_token,
      });
      assert.equal(next.status, 200);
    });

    it('keeps sequential rotation working when there is no replay', async () => {
      const { clientId, verifier, code } = await mintCode();
      let pair = (await (
        await tokenRequest({
          grant_type: 'authorization_code',
          code,
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          code_verifier: verifier,
        })
      ).json()) as { refresh_token: string };
      for (let i = 0; i < 3; i++) {
        const res = await tokenRequest({ grant_type: 'refresh_token', refresh_token: pair.refresh_token });
        assert.equal(res.status, 200);
        pair = (await res.json()) as { refresh_token: string };
      }
    });
  });

});

describe('LocalFileStore under concurrency', () => {
  let tmpDir: string;
  let storeFile: string;
  let store: LocalFileStore;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-concurrency-'));
    storeFile = path.join(tmpDir, 'store.json');
    store = new LocalFileStore(storeFile);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe('read-modify-write', () => {
    it('keeps every write when read-modify-write calls run concurrently', async () => {
      await store.upsertWorkouts(
        [{ id: 'existing', createdAt: '', updatedAt: '', date: '', workoutConfigId: '', activeDurationSec: 0, totalDurationSec: 0, note: '', exerciseIds: [] }],
        []
      );
      await Promise.all([
        store.upsertWorkoutConfigs([{ id: 'wc', name: 'W', isDefault: false, exerciseConfigIds: [] }], []),
        store.upsertExerciseConfigs([{ id: 'ec', name: 'E', isDefault: false }], []),
        store.upsertExerciseReps([{ id: 'ex', reps: [] }], []),
        store.setSyncMeta({ hashes: { workout: 'h' }, cursors: {} }),
      ]);

      JSON.parse(await fs.readFile(storeFile, 'utf-8')); // file is valid JSON
      assert.ok((await store.getWorkouts()).existing);
      assert.ok((await store.getWorkoutConfigs()).wc);
      assert.ok((await store.getExerciseConfigs()).ec);
      assert.ok((await store.getExerciseRepsByIds(['ex'])).ex);
      assert.equal((await store.getSyncMeta()).hashes.workout, 'h');
    });

    it('refuses to read or overwrite a corrupted file instead of treating it as empty', async () => {
      await fs.writeFile(storeFile, '{"workouts": {"keep": ');
      await assert.rejects(() => store.getWorkouts(), /corrupted/);
      await assert.rejects(() => store.upsertWorkouts([], []), /corrupted/);
      assert.equal(await fs.readFile(storeFile, 'utf-8'), '{"workouts": {"keep": ');
    });
  });
});
