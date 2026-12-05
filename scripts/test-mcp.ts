import { config } from 'dotenv';
config({ path: '.env.local' });

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import app from '../server.js';

async function main() {
  const baseUrl = 'https://x3-mcp.example.test';

  // 1. Health check
  const healthRes = await app.request(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  console.log('[OK] GET /health ->', await healthRes.json());

  // 2. Unauthenticated POST /mcp should return 401 + WWW-Authenticate
  const unauthRes = await app.request(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(unauthRes.status, 401);
  const wwwAuth = unauthRes.headers.get('www-authenticate') ?? '';
  assert.ok(wwwAuth.includes('oauth-protected-resource'), `Missing WWW-Authenticate: ${wwwAuth}`);
  console.log('[OK] Unauthenticated POST /mcp -> 401 with WWW-Authenticate');

  // 3. Discovery metadata
  const prmRes = await app.request(`${baseUrl}/.well-known/oauth-protected-resource`);
  assert.equal(prmRes.status, 200);
  const asmRes = await app.request(`${baseUrl}/.well-known/oauth-authorization-server`);
  assert.equal(asmRes.status, 200);
  console.log('[OK] OAuth discovery metadata endpoints');

  // 4. Dynamic Client Registration + PKCE OAuth flow
  const regRes = await app.request(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Gemini Web Test',
      redirect_uris: ['https://vertexaisearch.cloud.google.com/oauth-redirect'],
    }),
  });
  assert.equal(regRes.status, 201);
  const reg = (await regRes.json()) as { client_id: string };
  assert.ok(reg.client_id);

  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const passphrase = process.env.MCP_PASSPHRASE || process.env.MCP_API_KEY || '';
  assert.ok(passphrase, 'MCP_PASSPHRASE or MCP_API_KEY must be set in .env.local');

  const form = new URLSearchParams({
    client_id: reg.client_id,
    redirect_uri: 'https://vertexaisearch.cloud.google.com/oauth-redirect',
    state: 'test-state-123',
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    scope: 'workouts:read',
    passphrase,
  });

  const authzRes = await app.request(`${baseUrl}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  assert.equal(authzRes.status, 302);
  const loc = new URL(authzRes.headers.get('location')!);
  const code = loc.searchParams.get('code')!;
  assert.ok(code);
  assert.equal(loc.searchParams.get('state'), 'test-state-123');

  const tokRes = await app.request(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: reg.client_id,
      redirect_uri: 'https://vertexaisearch.cloud.google.com/oauth-redirect',
      code,
      code_verifier: codeVerifier,
    }).toString(),
  });
  assert.equal(tokRes.status, 200);
  const tok = (await tokRes.json()) as { access_token: string; refresh_token: string };
  assert.ok(tok.access_token && tok.refresh_token);
  console.log('[OK] Full OAuth 2.1 + DCR + PKCE token exchange succeeded');

  // 5. Call MCP tools/list and tools/call with OAuth access_token
  const mcpCall = async (id: number, method: string, params?: unknown) => {
    const res = await app.request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${tok.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    assert.equal(res.status, 200, `MCP ${method} failed with ${res.status}: ${await res.clone().text()}`);
    return (await res.json()) as { result?: unknown; error?: unknown };
  };

  const listRes = await mcpCall(1, 'tools/list');
  const toolNames = ((listRes.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
  console.log('[OK] MCP tools/list ->', toolNames);

  const overviewRes = await mcpCall(2, 'tools/call', { name: 'get_overview', arguments: {} });
  const overviewText = (overviewRes.result as { content: Array<{ text: string }> }).content[0].text;
  const overview = JSON.parse(overviewText);
  console.log(
    `[OK] get_overview -> ${overview.totalWorkouts} workouts, ${overview.totalCompletedSets} sets (${overview.dateRange.firstDate} to ${overview.dateRange.latestDate})`
  );

  const trendRes = await mcpCall(3, 'tools/call', {
    name: 'get_exercise_trends',
    arguments: { exercise: 'Chest Press' },
  });
  const trendText = (trendRes.result as { content: Array<{ text: string }> }).content[0].text;
  const trend = JSON.parse(trendText);
  console.log(
    `[OK] get_exercise_trends("Chest Press") -> ${trend.setCount} sets, Peak Force PR: ${trend.personalRecords?.peakForce?.value} lbs on ${trend.personalRecords?.peakForce?.date}`
  );

  const workoutsRes = await mcpCall(4, 'tools/call', {
    name: 'list_workouts',
    arguments: { limit: 3 },
  });
  const workoutsText = (workoutsRes.result as { content: Array<{ text: string }> }).content[0].text;
  const workouts = JSON.parse(workoutsText);
  console.log(`[OK] list_workouts(limit=3) -> latest: ${workouts.workouts[0]?.date} (${workouts.workouts[0]?.workoutName})`);

  console.log('\nAll MCP + OAuth 2.1 checks passed!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
