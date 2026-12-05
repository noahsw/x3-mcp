import { config } from 'dotenv';
config({ path: '.env.local' });

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import app from '../server.js';

async function main() {
  const baseUrl = 'https://x3-mcp.example.test';
  const redirectUri = 'https://vertexaisearch.cloud.google.com/oauth-redirect';

  // 1. Minimal health check + security headers (no metadata leakage)
  const healthRes = await app.request(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');
  assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
  const healthJson = (await healthRes.json()) as Record<string, unknown>;
  assert.deepEqual(healthJson, { status: 'ok' });
  console.log('[OK] GET /health -> minimal payload + security headers');

  // 2. Unauthenticated POST /mcp should return 401 + WWW-Authenticate + no-store
  const unauthRes = await app.request(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(unauthRes.status, 401);
  assert.equal(unauthRes.headers.get('cache-control'), 'no-store');
  const wwwAuth = unauthRes.headers.get('www-authenticate') ?? '';
  assert.ok(wwwAuth.includes('oauth-protected-resource'), `Missing WWW-Authenticate: ${wwwAuth}`);
  console.log('[OK] Unauthenticated POST /mcp -> 401 with WWW-Authenticate & Cache-Control: no-store');

  // 3. Discovery metadata
  const prmRes = await app.request(`${baseUrl}/.well-known/oauth-protected-resource`);
  assert.equal(prmRes.status, 200);
  const asmRes = await app.request(`${baseUrl}/.well-known/oauth-authorization-server`);
  assert.equal(asmRes.status, 200);
  console.log('[OK] OAuth discovery metadata endpoints');

  // 4. Reject unknown client_id (open redirect protection)
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

  const unknownClientRes = await app.request(
    `${baseUrl}/oauth/authorize?client_id=unregistered&redirect_uri=${encodeURIComponent('https://evil.example/cb')}&code_challenge=${codeChallenge}&code_challenge_method=S256`
  );
  assert.equal(unknownClientRes.status, 400);
  console.log('[OK] Unknown client_id rejected with 400');

  // 5. Dynamic Client Registration
  const regRes = await app.request(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Gemini Web Test',
      redirect_uris: [redirectUri],
    }),
  });
  assert.equal(regRes.status, 201);
  const reg = (await regRes.json()) as { client_id: string };
  assert.ok(reg.client_id);

  // 6. Reject missing PKCE challenge (PKCE downgrade protection)
  const noPkceRes = await app.request(
    `${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}`
  );
  assert.equal(noPkceRes.status, 400);
  console.log('[OK] Missing PKCE code_challenge rejected with 400');

  // 7. GET /oauth/authorize -> CSRF cookie + CSP + hidden csrf_token
  const authzGetRes = await app.request(
    `${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=test-state-123&code_challenge=${codeChallenge}&code_challenge_method=S256&scope=workouts:read`
  );
  assert.equal(authzGetRes.status, 200);
  assert.ok((authzGetRes.headers.get('content-security-policy') ?? '').includes("frame-ancestors 'none'"));
  const setCookieHeader = authzGetRes.headers.get('set-cookie') ?? '';
  const cookieMatch = setCookieHeader.match(/x3_csrf=([^;]+)/);
  assert.ok(cookieMatch, 'Missing x3_csrf cookie');
  const csrfToken = cookieMatch[1];
  const html = await authzGetRes.text();
  assert.ok(html.includes(`name="csrf_token" value="${csrfToken}"`), 'Missing csrf_token in form');

  // 8. Reject POST /oauth/authorize without CSRF cookie
  const passphrase = process.env.MCP_PASSPHRASE || process.env.MCP_API_KEY || 'test-passphrase';
  const badCsrfRes = await app.request(`${baseUrl}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: baseUrl },
    body: new URLSearchParams({
      client_id: reg.client_id,
      redirect_uri: redirectUri,
      state: 'test-state-123',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      scope: 'workouts:read',
      passphrase,
      csrf_token: csrfToken,
    }).toString(),
  });
  assert.equal(badCsrfRes.status, 403);
  console.log('[OK] Missing CSRF cookie rejected with 403');

  // 9. Legitimate POST /oauth/authorize -> 302 with code
  const authzPostRes = await app.request(`${baseUrl}/oauth/authorize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: baseUrl,
      Cookie: `x3_csrf=${csrfToken}`,
    },
    body: new URLSearchParams({
      client_id: reg.client_id,
      redirect_uri: redirectUri,
      state: 'test-state-123',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      scope: 'workouts:read',
      passphrase,
      csrf_token: csrfToken,
    }).toString(),
  });
  assert.equal(authzPostRes.status, 302);
  const loc = new URL(authzPostRes.headers.get('location')!);
  const code = loc.searchParams.get('code')!;
  assert.ok(code);
  assert.equal(loc.searchParams.get('state'), 'test-state-123');

  // 10. Exchange authorization_code -> token pair + test single-use refresh rotation
  const tokRes = await app.request(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: reg.client_id,
      redirect_uri: redirectUri,
      code,
      code_verifier: codeVerifier,
    }).toString(),
  });
  assert.equal(tokRes.status, 200);
  assert.equal(tokRes.headers.get('cache-control'), 'no-store');
  const tok = (await tokRes.json()) as { access_token: string; refresh_token: string };
  assert.ok(tok.access_token && tok.refresh_token);

  const refRes1 = await app.request(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tok.refresh_token,
    }).toString(),
  });
  assert.equal(refRes1.status, 200);
  const tok2 = (await refRes1.json()) as { access_token: string; refresh_token: string };
  assert.ok(tok2.access_token && tok2.refresh_token !== tok.refresh_token);

  // Replaying old refresh_token must fail
  const replayRes = await app.request(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tok.refresh_token,
    }).toString(),
  });
  assert.equal(replayRes.status, 400);
  console.log('[OK] Full OAuth 2.1 + PKCE + CSRF + single-use refresh rotation verified');

  // 11. Authenticated MCP tools/list (works offline with Zod v4)
  const mcpCall = async (id: number, method: string, params?: unknown) => {
    const res = await app.request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${tok2.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    assert.equal(res.status, 200, `MCP ${method} failed with ${res.status}: ${await res.clone().text()}`);
    return (await res.json()) as { result?: unknown; error?: unknown };
  };

  const listRes = await mcpCall(1, 'tools/list');
  const toolNames = ((listRes.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
  assert.equal(toolNames.length, 8);
  assert.ok(toolNames.includes('get_strength_index'));
  assert.ok(toolNames.includes('get_muscle_strength'));
  console.log('[OK] MCP tools/list ->', toolNames);

  // Clean up ephemeral local-cache created by the offline test if no workout data exists
  const cachePath = path.resolve(process.cwd(), '.local-cache', 'x3-store.json');
  if (fs.existsSync(cachePath)) {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as { workouts?: Record<string, unknown> };
    if (!raw.workouts || Object.keys(raw.workouts).length === 0) {
      fs.rmSync(path.dirname(cachePath), { recursive: true, force: true });
    }
  }

  console.log('\nAll hardened MCP + OAuth 2.1 security checks passed!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
