import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { LocalFileStore, setStoreForTesting } from '../src/store.js';
import type { X3AuthTokens } from '../src/types.js';
import { getValidX3AccessToken } from '../src/x3-auth.js';
import { syncWithX3 } from '../src/x3-sync.js';
import { AUTH0_URL, buildX3History, fakeX3 } from './helpers/fake-x3.js';

const ENV_KEYS = ['X3_ACCESS_TOKEN', 'X3_REFRESH_TOKEN', 'X3_AUTH0_CLIENT_ID', 'X3_USER_AGENT', 'MCP_API_KEY'];

const jwt = (expSec: number, tag = '') =>
  `h.${Buffer.from(JSON.stringify({ exp: Math.floor(expSec), tag })).toString('base64url')}.s`;
const inOneDay = () => Date.now() / 1000 + 86_400;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('X3 access token', () => {
  let tmpDir: string;
  let store: LocalFileStore;
  const saved: Record<string, string | undefined> = {};
  let auth0Requests: Array<{ headers: Headers; body: Record<string, string> }>;

  /** Auth0 stand-in: answers with `reply` and records each request. */
  const auth0 =
    (reply: () => Response) =>
    async (url: string, init?: RequestInit): Promise<Response> => {
      assert.equal(url, AUTH0_URL);
      auth0Requests.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      return reply();
    };
  const expired = (refreshToken?: string): X3AuthTokens => ({
    accessToken: jwt(Date.now() / 1000 - 60),
    refreshToken,
    expiresAt: Date.now() - 60_000,
    updatedAt: new Date().toISOString(),
  });

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-auth-tokens-'));
    store = new LocalFileStore(path.join(tmpDir, 'store.json'));
    setStoreForTesting(store);
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.MCP_API_KEY = 'test-api-key-0123456789abcdef0123456789abcdef';
    auth0Requests = [];
  });

  afterEach(async () => {
    setStoreForTesting(null);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('starts from the env tokens on a fresh deploy, without calling Auth0', async () => {
    const access = jwt(inOneDay());
    process.env.X3_ACCESS_TOKEN = access;
    process.env.X3_REFRESH_TOKEN = 'env-refresh';
    const fetchImpl = auth0(() => json({}, 500));

    assert.equal(await getValidX3AccessToken({ fetchImpl }), access);
    assert.equal(auth0Requests.length, 0);
    const stored = await store.getAuthTokens();
    assert.equal(stored?.refreshToken, 'env-refresh');
    assert.ok(Math.abs(stored!.expiresAt - inOneDay() * 1000) < 5_000, 'expiry read from the JWT');
  });

  it('switches to a newer access token pasted into the env, but never to an older one', async () => {
    const storedAccess = jwt(Date.now() / 1000 + 3_600, 'stored');
    await store.setAuthTokens({
      accessToken: storedAccess,
      refreshToken: 'stored-refresh',
      expiresAt: Date.now() + 3_600_000,
      updatedAt: new Date().toISOString(),
    });

    process.env.X3_ACCESS_TOKEN = jwt(Date.now() / 1000 + 1_800, 'older');
    assert.equal(await getValidX3AccessToken(), storedAccess);

    const newer = jwt(inOneDay(), 'newer');
    process.env.X3_ACCESS_TOKEN = newer;
    process.env.X3_REFRESH_TOKEN = 'env-refresh';
    assert.equal(await getValidX3AccessToken(), newer);
    assert.equal((await store.getAuthTokens())?.refreshToken, 'env-refresh');
  });

  it('says which env vars to set when there are no tokens anywhere', async () => {
    await assert.rejects(() => getValidX3AccessToken(), /Set X3_ACCESS_TOKEN and X3_REFRESH_TOKEN/);
  });

  it('asks for a new refresh token instead of calling Auth0 without one', async () => {
    await store.setAuthTokens(expired(undefined));
    const fetchImpl = auth0(() => json({}, 500));
    await assert.rejects(() => getValidX3AccessToken({ fetchImpl }), /X3_REFRESH_TOKEN is missing/);
    assert.equal(auth0Requests.length, 0);
  });

  it('keeps the stored tokens when Auth0 refuses, and can try again straight away', async () => {
    const before = expired('rt-1');
    await store.setAuthTokens(before);
    await assert.rejects(
      () => getValidX3AccessToken({ fetchImpl: auth0(() => json({ error: 'invalid_grant' }, 403)) }),
      /HTTP 403/
    );
    assert.deepEqual(await store.getAuthTokens(), before);

    // The refresh lock was released: the next call doesn't wait on it.
    const fresh = jwt(inOneDay());
    const started = Date.now();
    assert.equal(
      await getValidX3AccessToken({ fetchImpl: auth0(() => json({ access_token: fresh, refresh_token: 'rt-2' })) }),
      fresh
    );
    assert.ok(Date.now() - started < 1_000);
    assert.equal((await store.getAuthTokens())?.refreshToken, 'rt-2');
  });

  it('keeps the refresh token when Auth0 does not rotate it, and falls back to expires_in', async () => {
    process.env.X3_AUTH0_CLIENT_ID = 'custom-client-id';
    process.env.X3_USER_AGENT = 'X3F/999 test';
    await store.setAuthTokens(expired('rt-keep'));
    const token = await getValidX3AccessToken({
      fetchImpl: auth0(() => json({ access_token: 'opaque-not-a-jwt', expires_in: 3_600 })),
    });

    assert.equal(token, 'opaque-not-a-jwt');
    const stored = await store.getAuthTokens();
    assert.equal(stored?.refreshToken, 'rt-keep');
    assert.ok(Math.abs(stored!.expiresAt - (Date.now() + 3_600_000)) < 5_000);
    assert.deepEqual(auth0Requests[0].body, {
      grant_type: 'refresh_token',
      client_id: 'custom-client-id',
      refresh_token: 'rt-keep',
    });
    assert.equal(auth0Requests[0].headers.get('user-agent'), 'X3F/999 test');
  });

  describe('when X3 rejects a token it issued (HTTP 401)', () => {
    const valid = (access: string): X3AuthTokens => ({
      accessToken: access,
      refreshToken: 'rt-0',
      expiresAt: Date.now() + 86_400_000,
      updatedAt: new Date().toISOString(),
    });

    it('refreshes once and retries the request', async () => {
      const x3 = fakeX3(buildX3History(2));
      x3.validTokens.add('revoked-early');
      await store.setAuthTokens(valid('revoked-early'));
      x3.rejectNext(1);

      const res = await syncWithX3({ fetchImpl: x3.fetchImpl });
      assert.equal(res.complete, true);
      assert.equal(res.upserted.workout, 2);
      assert.deepEqual(x3.calls.slice(0, 3), ['/get-hashes-v2', 'auth0', '/get-hashes-v2']);
      assert.equal(x3.calls.filter((c) => c === 'auth0').length, 1);
    });

    it('gives up after one refresh rather than looping', async () => {
      const x3 = fakeX3(buildX3History(2));
      x3.validTokens.add('revoked-early');
      await store.setAuthTokens(valid('revoked-early'));
      x3.rejectNext(10);

      await assert.rejects(() => syncWithX3({ fetchImpl: x3.fetchImpl }), /HTTP 401/);
      assert.deepEqual(x3.calls, ['/get-hashes-v2', 'auth0', '/get-hashes-v2']);
    });
  });
});
