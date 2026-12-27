import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import app from '../server.js';
import { MAX_REDIRECT_URIS } from '../src/oauth.js';
import { LocalFileStore, setStoreForTesting } from '../src/store.js';
import type { OAuthClientRecord } from '../src/types.js';

const BASE = 'https://x3-mcp.example.test';
const PASSPHRASE = 'test-passphrase-super-secret';
type TokenBody = { access_token: string; refresh_token: string; scope: string; token_type: string; error?: string; error_description?: string };
const ENV_KEYS = ['MCP_API_KEY', 'MCP_PASSPHRASE', 'MCP_DISABLE_DCR', 'MCP_ALLOW_UNAUTHENTICATED', 'PUBLIC_ORIGIN', 'VERCEL'];

describe('OAuth protocol details', () => {
  let tmpDir: string;
  let store: LocalFileStore;
  const savedEnv: Record<string, string | undefined> = {};
  let ipCounter = 0;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-oauth-details-'));
    store = new LocalFileStore(path.join(tmpDir, 'store.json'));
    setStoreForTesting(store);
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.MCP_API_KEY = 'test-api-key-0123456789abcdef0123456789abcdef';
    process.env.MCP_PASSPHRASE = PASSPHRASE;
    process.env.VERCEL = '1'; // trust x-real-ip, so each call can use its own rate-limit bucket
  });

  afterEach(async () => {
    setStoreForTesting(null);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const freshIp = () => ({ 'x-real-ip': `198.18.2.${++ipCounter % 250}` });

  async function register(redirectUris: string[]) {
    return app.request(`${BASE}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...freshIp() },
      body: JSON.stringify({ client_name: 'Test', redirect_uris: redirectUris }),
    });
  }

  /** Registers `registered`, authorizes with `redirectUri`, and returns the authorize POST response. */
  async function authorize(registered: string[], redirectUri: string, extra: Record<string, string> = {}) {
    const { client_id } = (await (await register(registered)).json()) as { client_id: string };
    const verifier = crypto.randomBytes(40).toString('base64url');
    const q = new URLSearchParams({
      client_id,
      redirect_uri: redirectUri,
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      ...extra,
    });
    const page = await app.request(`${BASE}/oauth/authorize?${q}`, { headers: freshIp() });
    if (page.status !== 200) return { page, client_id, verifier };
    const html = await page.text();
    const cookie = page.headers.get('set-cookie')!.split(';')[0];
    const csrf = html.match(/name="csrf_token" value="([^"]+)"/)![1];
    const res = await app.request(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded', ...freshIp() },
      body: new URLSearchParams({ ...Object.fromEntries(q), csrf_token: csrf, passphrase: PASSPHRASE }).toString(),
    });
    return { page, html, res, client_id, verifier };
  }

  async function token(params: Record<string, string>) {
    const res = await app.request(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...freshIp() },
      body: new URLSearchParams(params).toString(),
    });
    return { status: res.status, body: (await res.json()) as TokenBody };
  }

  async function connect(redirectUri = 'https://client.example.test/cb', extra: Record<string, string> = {}) {
    const { res, client_id, verifier } = await authorize([redirectUri], redirectUri, extra);
    const code = new URL(res!.headers.get('location')!).searchParams.get('code')!;
    const tok = await token({ grant_type: 'authorization_code', code, client_id, redirect_uri: redirectUri, code_verifier: verifier });
    assert.equal(tok.status, 200, JSON.stringify(tok.body));
    return { ...tok.body, client_id };
  }

  const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf-8'));

  describe('scope', () => {
    it('grants only workouts:read, never echoing what the client asked for', async () => {
      const { html } = await authorize(['https://client.example.test/cb'], 'https://client.example.test/cb', {
        scope: 'admin <b>everything</b>',
      });
      assert.ok(!html!.includes('admin'), 'requested scope not shown on the consent page');

      const tok = await connect('https://client.example.test/cb', { scope: 'admin write:all' });
      assert.equal(tok.scope, 'workouts:read');
      assert.equal(claims(tok.access_token).scope, 'workouts:read');
      assert.equal(claims(tok.refresh_token).scope, 'workouts:read');
    });
  });

  describe('refresh tokens and their client', () => {
    it('rejects a refresh by a different client_id', async () => {
      const a = await connect();
      const r = await token({ grant_type: 'refresh_token', refresh_token: a.refresh_token, client_id: 'mcp_someone_else' });
      assert.equal(r.status, 400);
      assert.equal(r.body.error_description, 'client_id mismatch');
      // Not consumed by the failed attempt
      const ok = await token({ grant_type: 'refresh_token', refresh_token: a.refresh_token, client_id: a.client_id });
      assert.equal(ok.status, 200);
    });

    it('rejects a refresh once the client registration is gone', async () => {
      const a = await connect();
      const db = JSON.parse(await fs.readFile(path.join(tmpDir, 'store.json'), 'utf-8'));
      delete db.oauthClients[a.client_id];
      await fs.writeFile(path.join(tmpDir, 'store.json'), JSON.stringify(db));
      const r = await token({ grant_type: 'refresh_token', refresh_token: a.refresh_token });
      assert.equal(r.status, 400);
      assert.equal(r.body.error_description, 'Client is no longer registered');
    });

    it('renews the client registration for as long as the refresh token it just issued', async () => {
      // LocalFileStore keeps clients forever; record the TTL the server asks Redis for.
      const ttls: Array<number | undefined> = [];
      const spied = store as unknown as { setOAuthClient: (r: OAuthClientRecord, ttl?: number) => Promise<void> };
      const real = store.setOAuthClient.bind(store);
      spied.setOAuthClient = async (record, ttl) => {
        ttls.push(ttl);
        return real(record);
      };
      const a = await connect();
      const r = await token({ grant_type: 'refresh_token', refresh_token: a.refresh_token, client_id: a.client_id });
      assert.equal(r.status, 200);
      const refreshLifetime = claims(r.body.refresh_token).exp - claims(r.body.refresh_token).iat;
      assert.deepEqual(ttls, [refreshLifetime, refreshLifetime], 'set at registration and renewed on refresh');
    });
  });

  it('advertises only the token endpoint auth method it supports', async () => {
    const meta = (await (await app.request(`${BASE}/.well-known/oauth-authorization-server`)).json()) as {
      token_endpoint_auth_methods_supported: string[];
    };
    assert.deepEqual(meta.token_endpoint_auth_methods_supported, ['none']);
  });

  describe('loopback redirects for native and CLI clients', () => {
    it('accepts http:// on 127.0.0.1, [::1] and localhost, and nothing else over http', async () => {
      for (const uri of ['http://127.0.0.1:33418/callback', 'http://[::1]:8080/cb', 'http://localhost:5173/oauth/callback']) {
        assert.equal((await register([uri])).status, 201, uri);
      }
      for (const uri of ['http://example.com/cb', 'http://127.0.0.1.evil.example/cb', 'http://10.0.0.1/cb', 'http://localhost.evil.example/cb']) {
        assert.equal((await register([uri])).status, 400, uri);
      }
    });

    it('lets a loopback client use any port, but not another path or host', async () => {
      const ok = await authorize(['http://127.0.0.1:1111/callback'], 'http://127.0.0.1:54321/callback');
      assert.equal(ok.res!.status, 302);
      assert.ok(ok.res!.headers.get('location')!.startsWith('http://127.0.0.1:54321/callback?code='));

      for (const uri of ['http://127.0.0.1:54321/other', 'http://localhost:1111/callback', 'https://127.0.0.1:54321/callback']) {
        const bad = await authorize(['http://127.0.0.1:1111/callback'], uri);
        assert.equal(bad.page.status, 400, uri);
      }
      // An HTTPS redirect still has to match exactly, port included
      const https = await authorize(['https://client.example.test/cb'], 'https://client.example.test:8443/cb');
      assert.equal(https.page.status, 400);
    });

    it('a loopback code redeems with the exact redirect_uri it was issued for', async () => {
      const tok = await connect('http://127.0.0.1:40000/cb');
      assert.equal(tok.token_type, 'Bearer');
    });
  });

  it('compares the passphrase without revealing its length', async () => {
    const { client_id } = (await (await register(['https://client.example.test/cb'])).json()) as { client_id: string };
    const q = new URLSearchParams({
      client_id,
      redirect_uri: 'https://client.example.test/cb',
      code_challenge: 'c'.repeat(43),
      code_challenge_method: 'S256',
    });
    const page = await app.request(`${BASE}/oauth/authorize?${q}`, { headers: freshIp() });
    const cookie = page.headers.get('set-cookie')!.split(';')[0];
    const csrf = (await page.text()).match(/name="csrf_token" value="([^"]+)"/)![1];

    const compared: Array<[number, number]> = [];
    const real = crypto.timingSafeEqual;
    crypto.timingSafeEqual = ((a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => {
      compared.push([a.byteLength, b.byteLength]);
      return real(a, b);
    }) as typeof crypto.timingSafeEqual;
    try {
      const res = await app.request(`${BASE}/oauth/authorize`, {
        method: 'POST',
        headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded', ...freshIp() },
        body: new URLSearchParams({ ...Object.fromEntries(q), csrf_token: csrf, passphrase: 'x' }).toString(),
      });
      assert.equal(res.status, 401);
    } finally {
      crypto.timingSafeEqual = real;
    }
    // CSRF token and passphrase: both compared in constant time, as equal-length digests,
    // even though the 1-character guess is far shorter than the real passphrase.
    assert.deepEqual(compared, [
      [32, 32],
      [32, 32],
    ]);
  });

  describe('token endpoint refusals', () => {
    const REDIRECT = 'https://client.example.test/cb';

    /** A fresh, unredeemed code for a newly registered client. */
    async function freshCode() {
      const { res, client_id, verifier } = await authorize([REDIRECT], REDIRECT);
      return { code: new URL(res!.headers.get('location')!).searchParams.get('code')!, client_id, verifier };
    }

    it('rejects a code presented by another client or for another redirect_uri, and burns it', async () => {
      for (const wrong of ['client_id', 'redirect_uri'] as const) {
        const { code, client_id, verifier } = await freshCode();
        const right = { grant_type: 'authorization_code', code, client_id, redirect_uri: REDIRECT, code_verifier: verifier };
        const bad = await token({
          ...right,
          [wrong]: wrong === 'client_id' ? 'someone-else' : 'https://client.example.test/other',
        });
        assert.equal(bad.status, 400, wrong);
        assert.equal(bad.body.error, 'invalid_grant', wrong);
        // A code that was tried by the wrong party is spent, so it can't be retried with the right values.
        assert.equal((await token(right)).body.error, 'invalid_grant', wrong);
      }
    });

    it('rejects a code redemption missing any required field', async () => {
      const { code, client_id, verifier } = await freshCode();
      const full = { grant_type: 'authorization_code', code, client_id, redirect_uri: REDIRECT, code_verifier: verifier };
      for (const field of ['code', 'client_id', 'redirect_uri', 'code_verifier'] as const) {
        const { [field]: _, ...missing } = full;
        const res = await token(missing);
        assert.equal(res.status, 400, field);
        assert.equal(res.body.error, 'invalid_request', field);
      }
      assert.equal((await token(full)).status, 200, 'none of those attempts used up the code');
    });

    it('rejects refresh tokens that are forged, are access tokens, or are missing', async () => {
      const { access_token, refresh_token } = await connect();
      const [h, p] = refresh_token.split('.');
      for (const bad of ['', 'not-a-token', access_token, `${h}.${p}.${'A'.repeat(43)}`]) {
        const res = await token({ grant_type: 'refresh_token', refresh_token: bad });
        assert.equal(res.status, 400, bad.slice(0, 20));
        assert.equal(res.body.error, 'invalid_grant');
      }
    });

    it('rejects unknown grant types', async () => {
      const res = await token({ grant_type: 'client_credentials' });
      assert.equal(res.status, 400);
      assert.equal(res.body.error, 'unsupported_grant_type');
    });

    it('accepts a JSON body as well as a form', async () => {
      const { code, client_id, verifier } = await freshCode();
      const res = await app.request(`${BASE}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...freshIp() },
        body: JSON.stringify({ grant_type: 'authorization_code', code, client_id, redirect_uri: REDIRECT, code_verifier: verifier }),
      });
      assert.equal(res.status, 200);
      assert.ok(((await res.json()) as TokenBody).access_token);
    });

    it('refuses to issue a code without PKCE S256 or for an unknown client', async () => {
      assert.equal((await authorize([REDIRECT], REDIRECT, { code_challenge_method: 'plain' })).page.status, 400);
      assert.equal((await authorize([REDIRECT], REDIRECT, { client_id: 'not-registered' })).page.status, 400);

      // The consent form re-checks everything it is posted, not just what the GET showed.
      const { client_id } = (await (await register([REDIRECT])).json()) as { client_id: string };
      const q = new URLSearchParams({
        client_id,
        redirect_uri: REDIRECT,
        code_challenge: crypto.createHash('sha256').update('verifier').digest('base64url'),
        code_challenge_method: 'S256',
      });
      const page = await app.request(`${BASE}/oauth/authorize?${q}`, { headers: freshIp() });
      const cookie = page.headers.get('set-cookie')!.split(';')[0];
      const csrf = (await page.text()).match(/name="csrf_token" value="([^"]+)"/)![1];
      const post = (changes: Record<string, string>) =>
        app.request(`${BASE}/oauth/authorize`, {
          method: 'POST',
          headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded', ...freshIp() },
          body: new URLSearchParams({ ...Object.fromEntries(q), csrf_token: csrf, passphrase: PASSPHRASE, ...changes }).toString(),
        });
      const tampered: Array<Record<string, string>> = [
        { code_challenge_method: 'plain' },
        { code_challenge: '' },
        { client_id: 'not-registered' },
        { redirect_uri: 'https://client.example.test/other' },
      ];
      for (const changes of tampered) {
        const res = await post(changes);
        assert.equal(res.status, 400, JSON.stringify(changes));
        assert.equal(res.headers.get('location'), null, JSON.stringify(changes));
      }
    });
  });

  describe('dynamic client registration', () => {
    it('registers a Gemini-shaped client with 6 HTTPS callbacks and normalizes auth method to none', async () => {
      const callbacks = [
        'https://oauth-redirect.googleusercontent.com/r/one',
        'https://oauth-redirect.googleusercontent.com/r/two',
        'https://oauth-redirect-test.googleusercontent.com/r/one',
        'https://oauth-redirect-test.googleusercontent.com/r/two',
        'https://oauth-redirect-sandbox.googleusercontent.com/r/one',
        'https://oauth-redirect-sandbox.googleusercontent.com/r/two',
      ];
      const res = await app.request(`${BASE}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...freshIp() },
        body: JSON.stringify({
          client_name: 'Gemini',
          redirect_uris: callbacks,
          token_endpoint_auth_method: 'client_secret_basic',
        }),
      });
      assert.equal(res.status, 201);
      const body = (await res.json()) as {
        client_id: string;
        redirect_uris: string[];
        token_endpoint_auth_method: string;
      };
      assert.equal(typeof body.client_id, 'string');
      assert.ok(body.client_id.length > 0);
      assert.deepEqual(body.redirect_uris, callbacks);
      assert.equal(body.token_endpoint_auth_method, 'none');
    });

    it('accepts MAX_REDIRECT_URIS callbacks and rejects MAX_REDIRECT_URIS + 1', async () => {
      const atLimit = Array.from({ length: MAX_REDIRECT_URIS }, (_, i) => `https://a${i}.example/cb`);
      const ok = await register(atLimit);
      assert.equal(ok.status, 201);
      const okBody = (await ok.json()) as { redirect_uris: string[] };
      assert.deepEqual(okBody.redirect_uris, atLimit);

      const overLimit = Array.from({ length: MAX_REDIRECT_URIS + 1 }, (_, i) => `https://a${i}.example/cb`);
      const bad = await register(overLimit);
      assert.equal(bad.status, 400);
      const badBody = (await bad.json()) as { error: string; error_description: string };
      assert.equal(badBody.error, 'invalid_client_metadata');
      assert.match(badBody.error_description, /at most 20/);
    });

    it('logs rejected registrations with reason and callback hosts only (no paths or queries)', async () => {
      const warnings: string[] = [];
      const realWarn = console.warn;
      console.warn = (...args: unknown[]) => void warnings.push(args.join(' '));
      try {
        const tooMany = [
          'https://a0.example/secret-path?token=xyz',
          ...Array.from({ length: MAX_REDIRECT_URIS }, (_, i) => `https://a${i + 1}.example/cb`),
        ];
        assert.equal((await register(tooMany)).status, 400);
        assert.equal((await register(['http://insecure.example/private?key=1'])).status, 400);
      } finally {
        console.warn = realWarn;
      }

      assert.ok(
        warnings.some((w) => w.includes('too_many_redirect_uris') && w.includes('a0.example')),
        JSON.stringify(warnings)
      );
      assert.ok(
        warnings.some((w) => w.includes('invalid_redirect_uri') && w.includes('insecure.example')),
        JSON.stringify(warnings)
      );
      const joined = warnings.join('\n');
      assert.equal(joined.includes('/secret-path'), false);
      assert.equal(joined.includes('token=xyz'), false);
      assert.equal(joined.includes('/private'), false);
      assert.equal(joined.includes('key=1'), false);
    });
  });

  describe('authorize page security headers', () => {
    it('uses Referrer-Policy same-origin and omits form-action from CSP on GET and 401 POST', async () => {
      const redirectUri = 'https://client.example.test/cb';
      const { client_id } = (await (await register([redirectUri])).json()) as { client_id: string };
      const q = new URLSearchParams({
        client_id,
        redirect_uri: redirectUri,
        code_challenge: crypto.createHash('sha256').update('v'.repeat(43)).digest('base64url'),
        code_challenge_method: 'S256',
      });

      const getRes = await app.request(`${BASE}/oauth/authorize?${q}`, { headers: freshIp() });
      assert.equal(getRes.status, 200);
      const cookie = getRes.headers.get('set-cookie')!.split(';')[0];
      const csrf = (await getRes.text()).match(/name="csrf_token" value="([^"]+)"/)![1];

      const postRes = await app.request(`${BASE}/oauth/authorize`, {
        method: 'POST',
        headers: { cookie, Origin: BASE, 'Content-Type': 'application/x-www-form-urlencoded', ...freshIp() },
        body: new URLSearchParams({ ...Object.fromEntries(q), csrf_token: csrf, passphrase: 'wrong' }).toString(),
      });
      assert.equal(postRes.status, 401);

      for (const [label, res] of [
        ['GET', getRes],
        ['POST 401', postRes],
      ] as const) {
        const referrerPolicy = res.headers.get('referrer-policy');
        assert.equal(referrerPolicy, 'same-origin', label);
        assert.notEqual(referrerPolicy, 'no-referrer', label);
        const csp = res.headers.get('content-security-policy') ?? '';
        assert.ok(csp.includes("frame-ancestors 'none'"), label);
        assert.doesNotMatch(csp, /form-action/i, label);
      }
    });
  });
});
