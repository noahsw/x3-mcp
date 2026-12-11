import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import app from '../server.js';
import { AUTHZ_GLOBAL_FAILURE_LIMIT } from '../src/oauth.js';
import { LocalFileStore, setStoreForTesting } from '../src/store.js';

const BASE = 'https://x3-mcp.example.test';
const REDIRECT_URI = 'https://client.example.test/oauth-redirect';
const PASSPHRASE = 'test-passphrase-super-secret';
const ENV_KEYS = [
  'MCP_API_KEY',
  'MCP_PASSPHRASE',
  'MCP_DISABLE_DCR',
  'MCP_ALLOW_UNAUTHENTICATED',
  'MCP_TRUST_PROXY',
  'PUBLIC_ORIGIN',
  'VERCEL',
];

describe('Auth hardening', () => {
  let tmpDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-auth-'));
    setStoreForTesting(new LocalFileStore(path.join(tmpDir, 'store.json')));
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.MCP_API_KEY = 'test-api-key-0123456789abcdef0123456789abcdef';
    process.env.MCP_PASSPHRASE = PASSPHRASE;
  });

  afterEach(async () => {
    setStoreForTesting(null);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // GET /mcp returns 405 once authenticated and 401 otherwise, without touching X3.
  const mcpStatus = async (bearer?: string) =>
    (await app.request(`${BASE}/mcp`, bearer ? { headers: { Authorization: `Bearer ${bearer}` } } : {})).status;

  /** A bare POST is enough to exercise the per-IP limiter, which runs before any validation. */
  const postAuthorize = (headers: Record<string, string>) =>
    app.request(`${BASE}/oauth/authorize`, { method: 'POST', headers, body: '' });

  describe('fails closed (#9)', () => {
    it('rejects every /mcp request when no secrets are configured off Vercel', async () => {
      delete process.env.MCP_API_KEY;
      delete process.env.MCP_PASSPHRASE;
      assert.equal(await mcpStatus(), 401);
      assert.equal(await mcpStatus('anything'), 401);
    });

    it('only opens /mcp when MCP_ALLOW_UNAUTHENTICATED=true is set explicitly', async () => {
      delete process.env.MCP_API_KEY;
      delete process.env.MCP_PASSPHRASE;
      process.env.MCP_ALLOW_UNAUTHENTICATED = 'true';
      assert.equal(await mcpStatus(), 405);
      process.env.MCP_ALLOW_UNAUTHENTICATED = '1'; // anything but "true" keeps auth on
      assert.equal(await mcpStatus(), 401);
    });
  });

  describe('the passphrase never signs tokens (#10)', () => {
    /** An access token shaped exactly like the server's, HMAC-signed with `secret`. */
    function forgeAccessToken(secret: string): string {
      const now = Math.floor(Date.now() / 1000);
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const body = Buffer.from(
        JSON.stringify({ sub: 'x3-owner', typ: 'access', cid: 'c', scope: 'workouts:read', ver: 0, iat: now, exp: now + 3600 })
      ).toString('base64url');
      const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
      return `${header}.${body}.${sig}`;
    }

    it('rejects a token signed with the passphrase, so guessing it offline buys nothing', async () => {
      delete process.env.MCP_API_KEY;
      assert.equal(await mcpStatus(forgeAccessToken(PASSPHRASE)), 401);
      process.env.MCP_API_KEY = 'test-api-key-0123456789abcdef0123456789abcdef';
      assert.equal(await mcpStatus(forgeAccessToken(PASSPHRASE)), 401);
    });

    it('accepts tokens signed with MCP_API_KEY whatever the passphrase is', async () => {
      const token = forgeAccessToken(process.env.MCP_API_KEY!);
      assert.equal(await mcpStatus(token), 405);
      process.env.MCP_PASSPHRASE = 'a-different-passphrase';
      assert.equal(await mcpStatus(token), 405, 'changing the passphrase does not log clients out');
    });

    it('with only MCP_PASSPHRASE set, OAuth refuses to start instead of issuing passphrase-signed tokens', async () => {
      const reg = (await (
        await app.request(`${BASE}/oauth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_name: 'Test', redirect_uris: [REDIRECT_URI] }),
        })
      ).json()) as { client_id: string };
      const q = new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: crypto.createHash('sha256').update('v'.repeat(43)).digest('base64url'),
        code_challenge_method: 'S256',
      });
      const page = await app.request(`${BASE}/oauth/authorize?${q}`);
      const cookie = page.headers.get('set-cookie')!.split(';')[0];
      const csrf = (await page.text()).match(/name="csrf_token" value="([^"]+)"/)![1];

      delete process.env.MCP_API_KEY;

      const getRes = await app.request(`${BASE}/oauth/authorize?${q}`);
      assert.equal(getRes.status, 500);
      assert.match(await getRes.text(), /MCP_API_KEY/);

      const postRes = await app.request(`${BASE}/oauth/authorize`, {
        method: 'POST',
        headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...Object.fromEntries(q), csrf_token: csrf, passphrase: PASSPHRASE }).toString(),
      });
      assert.equal(postRes.status, 500, 'the right passphrase gets no code');
      assert.equal(postRes.headers.get('location'), null);

      const tokRes = await app.request(`${BASE}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'x' }).toString(),
      });
      assert.equal(tokRes.status, 500);
      assert.equal(((await tokRes.json()) as { error: string }).error, 'server_error');
    });
  });

  describe('client IP for rate limits (#8)', () => {
    it('ignores X-Forwarded-For off Vercel, so rotating it does not bypass the per-IP limit', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) {
        statuses.push((await postAuthorize({ 'x-forwarded-for': `198.51.100.${i}` })).status);
      }
      assert.ok(statuses.slice(0, 10).every((s) => s !== 429));
      assert.equal(statuses[10], 429);
    });

    it('with MCP_TRUST_PROXY=true keys on the entry the proxy appended, not the forgeable first one', async () => {
      process.env.MCP_TRUST_PROXY = 'true';
      for (let i = 0; i < 10; i++) {
        await postAuthorize({ 'x-forwarded-for': `10.0.0.${i}, 203.0.113.7` });
      }
      assert.equal((await postAuthorize({ 'x-forwarded-for': '10.9.9.9, 203.0.113.7' })).status, 429);
      assert.notEqual((await postAuthorize({ 'x-forwarded-for': '10.0.0.1, 203.0.113.8' })).status, 429);
    });

    it("on Vercel trusts the edge's X-Real-IP", async () => {
      process.env.VERCEL = '1';
      for (let i = 0; i < 10; i++) await postAuthorize({ 'x-real-ip': '203.0.113.7' });
      assert.equal((await postAuthorize({ 'x-real-ip': '203.0.113.7' })).status, 429);
      assert.notEqual((await postAuthorize({ 'x-real-ip': '203.0.113.8' })).status, 429);
    });
  });

  describe('global limits (#8)', () => {
    beforeEach(() => {
      process.env.VERCEL = '1'; // so each attempt can come from a distinct, trusted client IP
    });

    async function startAuthorization() {
      const reg = (await (
        await app.request(`${BASE}/oauth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-real-ip': '192.0.2.1' },
          body: JSON.stringify({ client_name: 'Test', redirect_uris: [REDIRECT_URI] }),
        })
      ).json()) as { client_id: string };
      const verifier = crypto.randomBytes(40).toString('base64url');
      const q = new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      });
      const page = await app.request(`${BASE}/oauth/authorize?${q}`);
      const cookie = page.headers.get('set-cookie')!.split(';')[0];
      const csrf = (await page.text()).match(/name="csrf_token" value="([^"]+)"/)![1];

      let ipCounter = 0;
      const submit = (passphrase: string) =>
        app.request(`${BASE}/oauth/authorize`, {
          method: 'POST',
          headers: {
            cookie,
            'Content-Type': 'application/x-www-form-urlencoded',
            'x-real-ip': `198.18.0.${++ipCounter}`, // a fresh IP every time: per-IP limit never trips
          },
          body: new URLSearchParams({ ...Object.fromEntries(q), csrf_token: csrf, passphrase }).toString(),
        });

      const redeem = async (res: Response) => {
        const code = new URL(res.headers.get('location')!).searchParams.get('code')!;
        const tok = await app.request(`${BASE}/oauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            client_id: reg.client_id,
            redirect_uri: REDIRECT_URI,
            code_verifier: verifier,
          }).toString(),
        });
        return ((await tok.json()) as { access_token: string }).access_token;
      };
      return { submit, redeem };
    }

    it('locks authorization after too many wrong passphrases from many IPs, even for the right one', async () => {
      const { submit, redeem } = await startAuthorization();

      for (let i = 0; i < AUTHZ_GLOBAL_FAILURE_LIMIT - 1; i++) {
        assert.equal((await submit('wrong-guess')).status, 401);
      }
      // One below the limit, the owner can still connect
      const ok = await submit(PASSPHRASE);
      assert.equal(ok.status, 302);
      const accessToken = await redeem(ok);

      assert.equal((await submit('wrong-guess')).status, 401); // reaches the limit
      const locked = await submit(PASSPHRASE);
      assert.equal(locked.status, 429, 'a correct guess during lockout must not be distinguishable');
      assert.equal((await submit('wrong-guess')).status, 429);

      // Existing sessions and the static API key are unaffected
      assert.equal(await mcpStatus(accessToken), 405);
      assert.equal(await mcpStatus(process.env.MCP_API_KEY), 405);
    });

    it('caps client registrations across all IPs', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 51; i++) {
        const res = await app.request(`${BASE}/oauth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-real-ip': `198.18.1.${i}` },
          body: JSON.stringify({ client_name: 'Spam', redirect_uris: [REDIRECT_URI] }),
        });
        statuses.push(res.status);
      }
      assert.ok(statuses.slice(0, 50).every((s) => s === 201));
      assert.equal(statuses[50], 429);
    });
  });
});
