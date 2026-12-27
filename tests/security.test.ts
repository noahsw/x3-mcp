import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import app from '../server.js';
import { LocalFileStore, setStoreForTesting } from '../src/store.js';

const BASE = 'https://x3-mcp.example.test';
const REDIRECT_URI = 'https://vertexaisearch.cloud.google.com/oauth-redirect';

describe('Security, OAuth 2.1, Rate Limiting & Encrypted Token Store', () => {
  let tmpDir: string;
  let storeFile: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-mcp-test-'));
    storeFile = path.join(tmpDir, 'store.json');
    setStoreForTesting(new LocalFileStore(storeFile));

    for (const k of ['MCP_API_KEY', 'MCP_PASSPHRASE', 'MCP_DISABLE_DCR', 'MCP_ALLOW_UNAUTHENTICATED', 'PUBLIC_ORIGIN']) {
      savedEnv[k] = process.env[k];
    }
    process.env.MCP_API_KEY = 'test-api-key-0123456789abcdef0123456789abcdef';
    process.env.MCP_PASSPHRASE = 'test-passphrase-super-secret';
    delete process.env.MCP_DISABLE_DCR;
    delete process.env.MCP_ALLOW_UNAUTHENTICATED;
    delete process.env.PUBLIC_ORIGIN;
  });

  afterEach(async () => {
    setStoreForTesting(null);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function registerClient(ip = '203.0.113.10') {
    const res = await app.request(`${BASE}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify({ client_name: 'Test Client', redirect_uris: [REDIRECT_URI] }),
    });
    return res;
  }

  it('sets strict security headers, minimal /health, and scopes CORS off /oauth/authorize', async () => {
    const health = await app.request(`${BASE}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok' });
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('referrer-policy'), 'same-origin');

    const mcpOpts = await app.request(`${BASE}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://gemini.google.com', 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(mcpOpts.headers.get('access-control-allow-origin'), '*');

    const authzGet = await app.request(`${BASE}/oauth/authorize`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(authzGet.headers.get('access-control-allow-origin'), null);
  });

  it('blocks open redirects, non-HTTPS DCR, PKCE downgrades, CSRF attacks, and wrong passphrases', async () => {
    // Non-HTTPS redirect_uri in DCR rejected
    const badDcr = await app.request(`${BASE}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Bad', redirect_uris: ['http://insecure.example/cb'] }),
    });
    assert.equal(badDcr.status, 400);

    // >20 redirect_uris rejected
    const tooManyDcr = await app.request(`${BASE}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Spam',
        redirect_uris: Array.from({ length: 21 }, (_, i) => `https://a${i}.example/cb`),
      }),
    });
    assert.equal(tooManyDcr.status, 400);
    const tooManyBody = (await tooManyDcr.json()) as { error_description?: string };
    assert.ok((tooManyBody.error_description ?? '').includes('at most 20'));

    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    // Unregistered client_id rejected
    const unknownClient = await app.request(
      `${BASE}/oauth/authorize?client_id=ghost&redirect_uri=${encodeURIComponent('https://evil.example/steal')}&code_challenge=${codeChallenge}&code_challenge_method=S256`
    );
    assert.equal(unknownClient.status, 400);

    // Register valid client
    const regRes = await registerClient();
    assert.equal(regRes.status, 201);
    const { client_id } = (await regRes.json()) as { client_id: string };

    // Unregistered redirect_uri for valid client rejected
    const wrongRedir = await app.request(
      `${BASE}/oauth/authorize?client_id=${client_id}&redirect_uri=${encodeURIComponent('https://evil.example/steal')}&code_challenge=${codeChallenge}&code_challenge_method=S256`
    );
    assert.equal(wrongRedir.status, 400);

    // Missing / plain PKCE rejected
    const plainPkce = await app.request(
      `${BASE}/oauth/authorize?client_id=${client_id}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&code_challenge=${codeChallenge}&code_challenge_method=plain`
    );
    assert.equal(plainPkce.status, 400);

    // Valid GET /oauth/authorize yields CSRF cookie & CSP (without form-action) and same-origin referrer policy
    const authzGet = await app.request(
      `${BASE}/oauth/authorize?client_id=${client_id}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&code_challenge=${codeChallenge}&code_challenge_method=S256`
    );
    assert.equal(authzGet.status, 200);
    const referrerPolicy = authzGet.headers.get('referrer-policy');
    assert.equal(referrerPolicy, 'same-origin');
    assert.notEqual(referrerPolicy, 'no-referrer');
    const csp = authzGet.headers.get('content-security-policy') ?? '';
    assert.ok(csp.includes("frame-ancestors 'none'"));
    assert.ok(csp.includes("default-src 'none'"));
    assert.ok(csp.includes("base-uri 'none'"));
    assert.doesNotMatch(csp, /form-action/i);
    const csrf = (authzGet.headers.get('set-cookie') ?? '').match(/x3_csrf=([^;]+)/)![1];

    // Wrong Origin rejected
    const badOrigin = await app.request(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://evil.example',
        Cookie: `x3_csrf=${csrf}`,
      },
      body: new URLSearchParams({
        client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        csrf_token: csrf,
        passphrase: process.env.MCP_PASSPHRASE!,
      }).toString(),
    });
    assert.equal(badOrigin.status, 403);

    // Null Origin is still rejected
    const nullOrigin = await app.request(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'null',
        Cookie: `x3_csrf=${csrf}`,
      },
      body: new URLSearchParams({
        client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        csrf_token: csrf,
        passphrase: process.env.MCP_PASSPHRASE!,
      }).toString(),
    });
    assert.equal(nullOrigin.status, 403);

    // Wrong passphrase rejected with 401
    const badPass = await app.request(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: BASE,
        Cookie: `x3_csrf=${csrf}`,
      },
      body: new URLSearchParams({
        client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        csrf_token: csrf,
        passphrase: 'wrong-password',
      }).toString(),
    });
    assert.equal(badPass.status, 401);
  });

  it('enforces single-use auth codes, PKCE verifier matching, and single-use refresh token rotation', async () => {
    const reg = (await (await registerClient()).json()) as { client_id: string };
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    const authzGet = await app.request(
      `${BASE}/oauth/authorize?client_id=${reg.client_id}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&code_challenge=${codeChallenge}&code_challenge_method=S256`
    );
    const csrf = (authzGet.headers.get('set-cookie') ?? '').match(/x3_csrf=([^;]+)/)![1];

    const authzPost = await app.request(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: BASE,
        Cookie: `x3_csrf=${csrf}`,
      },
      body: new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        csrf_token: csrf,
        passphrase: process.env.MCP_PASSPHRASE!,
      }).toString(),
    });
    assert.equal(authzPost.status, 302);
    const code = new URL(authzPost.headers.get('location')!).searchParams.get('code')!;

    // Wrong code_verifier fails AND consumes the single-use code
    const badVerifier = await app.request(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: reg.client_id,
        redirect_uri: REDIRECT_URI,
        code,
        code_verifier: crypto.randomBytes(32).toString('base64url'),
      }).toString(),
    });
    assert.equal(badVerifier.status, 400);

    // Replaying the consumed code with the real verifier must now fail too
    const replayCode = await app.request(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: reg.client_id,
        redirect_uri: REDIRECT_URI,
        code,
        code_verifier: codeVerifier,
      }).toString(),
    });
    assert.equal(replayCode.status, 400);

    // Mint a fresh code and complete legitimate exchange + refresh rotation
    const authzPost2 = await app.request(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: BASE,
        Cookie: `x3_csrf=${csrf}`,
      },
      body: new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        csrf_token: csrf,
        passphrase: process.env.MCP_PASSPHRASE!,
      }).toString(),
    });
    const code2 = new URL(authzPost2.headers.get('location')!).searchParams.get('code')!;

    const tokRes = await app.request(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: reg.client_id,
        redirect_uri: REDIRECT_URI,
        code: code2,
        code_verifier: codeVerifier,
      }).toString(),
    });
    assert.equal(tokRes.status, 200);
    const pair1 = (await tokRes.json()) as { access_token: string; refresh_token: string };

    // Rotate refresh token
    const rotRes = await app.request(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: pair1.refresh_token,
      }).toString(),
    });
    assert.equal(rotRes.status, 200);

    // Replaying old refresh token fails
    const replayRef = await app.request(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: pair1.refresh_token,
      }).toString(),
    });
    assert.equal(replayRef.status, 400);
  });

  it('enforces DCR rate limits (429) and MCP_DISABLE_DCR lockout (403)', async () => {
    for (let i = 0; i < 10; i++) {
      const r = await registerClient('198.51.100.42');
      assert.equal(r.status, 201);
    }
    const limited = await registerClient('198.51.100.42');
    assert.equal(limited.status, 429);

    process.env.MCP_DISABLE_DCR = 'true';
    const disabled = await registerClient('198.51.100.99');
    assert.equal(disabled.status, 403);
    const meta = (await (await app.request(`${BASE}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    assert.equal('registration_endpoint' in meta, false);
  });

  it('encrypts X3 Auth0 tokens at rest with AES-256-GCM and auto-migrates legacy plaintext records', async () => {
    const store = new LocalFileStore(storeFile);
    await store.setAuthTokens({
      accessToken: 'super-secret-access-token',
      refreshToken: 'super-secret-refresh-token',
      expiresAt: Date.now() + 60_000,
      updatedAt: new Date().toISOString(),
    });

    // Raw file on disk must NOT contain plaintext token strings
    const rawDisk = await fs.readFile(storeFile, 'utf-8');
    assert.equal(rawDisk.includes('super-secret-access-token'), false);
    assert.equal(rawDisk.includes('super-secret-refresh-token'), false);
    assert.ok(rawDisk.includes('"aes-256-gcm"'));

    // Decrypt round-trip returns original tokens
    const loaded = await store.getAuthTokens();
    assert.equal(loaded?.accessToken, 'super-secret-access-token');
    assert.equal(loaded?.refreshToken, 'super-secret-refresh-token');

    // Simulate legacy plaintext auth record -> reading auto-encrypts it on disk
    const parsed = JSON.parse(rawDisk) as Record<string, unknown>;
    parsed.auth = {
      accessToken: 'legacy-plaintext-access',
      refreshToken: 'legacy-plaintext-refresh',
      expiresAt: Date.now() + 60_000,
      updatedAt: new Date().toISOString(),
    };
    await fs.writeFile(storeFile, JSON.stringify(parsed), 'utf-8');

    const migrated = await store.getAuthTokens();
    assert.equal(migrated?.accessToken, 'legacy-plaintext-access');
    const afterDisk = await fs.readFile(storeFile, 'utf-8');
    assert.equal(afterDisk.includes('legacy-plaintext-access'), false);
    assert.ok(afterDisk.includes('"aes-256-gcm"'));
  });
});
