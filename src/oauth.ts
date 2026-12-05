import crypto from 'node:crypto';
import type { Context, Hono } from 'hono';
import { getStore } from './store.js';

const ACCESS_TOKEN_TTL_SEC = 24 * 60 * 60; // 24 hours
const REFRESH_TOKEN_TTL_SEC = 90 * 24 * 60 * 60; // 90 days
const AUTH_CODE_TTL_SEC = 5 * 60; // 5 minutes

function getSigningSecret(): string {
  const secret = process.env.MCP_API_KEY?.trim() || process.env.MCP_PASSPHRASE?.trim();
  if (!secret) {
    throw new Error('MCP_API_KEY or MCP_PASSPHRASE must be set in production.');
  }
  return secret;
}

function getExpectedPassphrase(): string {
  const pass = process.env.MCP_PASSPHRASE?.trim() || process.env.MCP_API_KEY?.trim();
  if (!pass) {
    throw new Error('MCP_PASSPHRASE or MCP_API_KEY must be configured.');
  }
  return pass;
}

export function isAuthEnabled(): boolean {
  if (process.env.MCP_ALLOW_UNAUTHENTICATED === 'true') return false;
  return Boolean(process.env.MCP_API_KEY?.trim() || process.env.MCP_PASSPHRASE?.trim() || process.env.VERCEL);
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf-8');
  const bBuf = Buffer.from(b, 'utf-8');
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

interface SignedTokenPayload {
  sub: string;
  typ: 'access' | 'refresh';
  cid: string;
  scope: string;
  iat: number;
  exp: number;
}

function signToken(payload: SignedTokenPayload): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const data = `${header}.${body}`;
  const sig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(data)
    .digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(token: string, expectedType: 'access' | 'refresh'): SignedTokenPayload | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, body, sig] = parts;
    const expectedSig = crypto
      .createHmac('sha256', getSigningSecret())
      .update(`${header}.${body}`)
      .digest('base64url');
    if (!timingSafeEqualStr(sig, expectedSig)) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf-8')) as SignedTokenPayload;
    if (payload.typ !== expectedType) return null;
    if (typeof payload.exp !== 'number' || Date.now() / 1000 >= payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

export function verifyBearerHeader(authHeader: string | undefined): boolean {
  if (!isAuthEnabled()) return true;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) return false;

  const staticApiKey = process.env.MCP_API_KEY?.trim();
  if (staticApiKey && timingSafeEqualStr(token, staticApiKey)) {
    return true;
  }

  return verifyToken(token, 'access') !== null;
}

export function getOrigin(c: Context): string {
  const proto = c.req.header('x-forwarded-proto') || new URL(c.req.url).protocol.replace(':', '');
  const host = c.req.header('x-forwarded-host') || c.req.header('host') || new URL(c.req.url).host;
  return `${proto}://${host}`;
}

function verifyPkceS256(verifier: string, challenge: string): boolean {
  const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
  return timingSafeEqualStr(computed, challenge);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderAuthorizePage(params: {
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  error?: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize X3 Force MCP</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f1115; color: #f3f4f6; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 16px; }
    .card { background: #181c24; border: 1px solid #2b3240; border-radius: 14px; padding: 28px; max-width: 400px; width: 100%; box-shadow: 0 12px 32px rgba(0,0,0,0.4); }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { color: #9ca3af; font-size: 14px; line-height: 1.5; margin: 0 0 20px; }
    .meta { background: #11141a; border-radius: 8px; padding: 10px 12px; font-size: 12px; color: #cbd5e1; margin-bottom: 18px; word-break: break-all; }
    label { display: block; font-size: 13px; margin-bottom: 6px; color: #e5e7eb; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #374151; background: #0f1115; color: #fff; font-size: 15px; margin-bottom: 16px; }
    button { width: 100%; padding: 11px; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; }
    button:hover { background: #2563eb; }
    .error { background: #451a1a; border: 1px solid #991b1b; color: #fecaca; padding: 10px; border-radius: 8px; font-size: 13px; margin-bottom: 16px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Connect X3 Force MCP</h1>
    <p><strong>${escapeHtml(params.clientName)}</strong> is requesting read-only access to your X3 Force workout history.</p>
    <div class="meta">Scope: ${escapeHtml(params.scope || 'workouts:read')}<br />Redirect: ${escapeHtml(params.redirectUri)}</div>
    ${params.error ? `<div class="error">${escapeHtml(params.error)}</div>` : ''}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <label for="passphrase">MCP Passphrase</label>
      <input id="passphrase" name="passphrase" type="password" required autofocus autocomplete="current-password" />
      <button type="submit">Approve &amp; Connect</button>
    </form>
  </div>
</body>
</html>`;
}

export function registerOAuthRoutes(app: Hono): void {
  // RFC 9728 Protected Resource Metadata (root and /mcp-scoped variants)
  const protectedResourceHandler = (c: Context) => {
    const origin = getOrigin(c);
    return c.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      scopes_supported: ['workouts:read'],
    });
  };
  app.get('/.well-known/oauth-protected-resource', protectedResourceHandler);
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResourceHandler);

  // RFC 8414 Authorization Server Metadata
  app.get('/.well-known/oauth-authorization-server', (c) => {
    const origin = getOrigin(c);
    return c.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      scopes_supported: ['workouts:read'],
    });
  });

  // RFC 7591 Dynamic Client Registration (used by Gemini / MCP clients)
  app.post('/oauth/register', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      client_name?: string;
      redirect_uris?: string[];
    };
    const redirectUris = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter((u): u is string => typeof u === 'string' && u.startsWith('https://'))
      : [];

    if (redirectUris.length === 0) {
      return c.json(
        { error: 'invalid_client_metadata', error_description: 'At least one https redirect_uri is required' },
        400
      );
    }

    const clientId = `mcp_${crypto.randomBytes(16).toString('hex')}`;
    const clientName = body.client_name?.trim() || 'MCP Client';

    await getStore().setOAuthClient({
      clientId,
      clientName,
      redirectUris,
      createdAt: new Date().toISOString(),
    });

    return c.json(
      {
        client_id: clientId,
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
      201
    );
  });

  // OAuth 2.1 Authorization screen
  app.get('/oauth/authorize', async (c) => {
    const clientId = c.req.query('client_id') || '';
    const redirectUri = c.req.query('redirect_uri') || '';
    const state = c.req.query('state') || '';
    const codeChallenge = c.req.query('code_challenge') || '';
    const codeChallengeMethod = c.req.query('code_challenge_method') || 'S256';
    const scope = c.req.query('scope') || 'workouts:read';

    if (!clientId || !redirectUri) {
      return c.text('Missing client_id or redirect_uri', 400);
    }

    const client = await getStore().getOAuthClient(clientId);
    // If client was dynamically registered, enforce its redirect_uri whitelist
    if (client && !client.redirectUris.includes(redirectUri)) {
      return c.text('redirect_uri is not registered for this client_id', 400);
    }

    return c.html(
      renderAuthorizePage({
        clientId,
        clientName: client?.clientName ?? clientId,
        redirectUri,
        state,
        codeChallenge,
        codeChallengeMethod,
        scope,
      })
    );
  });

  app.post('/oauth/authorize', async (c) => {
    const form = await c.req.parseBody();
    const clientId = String(form.client_id ?? '');
    const redirectUri = String(form.redirect_uri ?? '');
    const state = String(form.state ?? '');
    const codeChallenge = String(form.code_challenge ?? '');
    const codeChallengeMethod = String(form.code_challenge_method ?? 'S256');
    const scope = String(form.scope ?? 'workouts:read');
    const passphrase = String(form.passphrase ?? '');

    const client = await getStore().getOAuthClient(clientId);
    if (client && !client.redirectUris.includes(redirectUri)) {
      return c.text('redirect_uri is not registered for this client_id', 400);
    }

    let expected: string;
    try {
      expected = getExpectedPassphrase();
    } catch {
      return c.text('Server is missing MCP_PASSPHRASE / MCP_API_KEY configuration.', 500);
    }

    if (!timingSafeEqualStr(passphrase, expected)) {
      return c.html(
        renderAuthorizePage({
          clientId,
          clientName: client?.clientName ?? clientId,
          redirectUri,
          state,
          codeChallenge,
          codeChallengeMethod,
          scope,
          error: 'Incorrect passphrase. Please try again.',
        }),
        401
      );
    }

    const code = crypto.randomBytes(32).toString('base64url');
    await getStore().setOAuthCode(
      code,
      {
        clientId,
        redirectUri,
        codeChallenge,
        codeChallengeMethod,
        scope,
        expiresAt: Date.now() + AUTH_CODE_TTL_SEC * 1000,
      },
      AUTH_CODE_TTL_SEC
    );

    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    if (state) target.searchParams.set('state', state);
    return c.redirect(target.toString(), 302);
  });

  // OAuth 2.1 Token endpoint
  app.post('/oauth/token', async (c) => {
    const contentType = c.req.header('content-type') || '';
    let params: Record<string, string> = {};

    if (contentType.includes('application/json')) {
      const json = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      for (const [k, v] of Object.entries(json)) {
        if (v !== undefined && v !== null) params[k] = String(v);
      }
    } else {
      const form = await c.req.parseBody();
      for (const [k, v] of Object.entries(form)) {
        if (typeof v === 'string') params[k] = v;
      }
    }

    const grantType = params.grant_type;
    const nowSec = Math.floor(Date.now() / 1000);

    if (grantType === 'authorization_code') {
      const code = params.code || '';
      const redirectUri = params.redirect_uri || '';
      const codeVerifier = params.code_verifier || '';
      const clientId = params.client_id || '';

      const record = await getStore().getOAuthCode(code);
      if (!record) {
        return c.json({ error: 'invalid_grant', error_description: 'Invalid or expired code' }, 400);
      }
      // Single-use code
      await getStore().deleteOAuthCode(code);

      if (clientId && record.clientId !== clientId) {
        return c.json({ error: 'invalid_grant', error_description: 'client_id mismatch' }, 400);
      }
      if (redirectUri && record.redirectUri !== redirectUri) {
        return c.json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' }, 400);
      }
      if (record.codeChallenge) {
        if (!codeVerifier || !verifyPkceS256(codeVerifier, record.codeChallenge)) {
          return c.json(
            { error: 'invalid_grant', error_description: 'PKCE code_verifier mismatch' },
            400
          );
        }
      }

      const accessToken = signToken({
        sub: 'x3-owner',
        typ: 'access',
        cid: record.clientId,
        scope: record.scope,
        iat: nowSec,
        exp: nowSec + ACCESS_TOKEN_TTL_SEC,
      });
      const refreshToken = signToken({
        sub: 'x3-owner',
        typ: 'refresh',
        cid: record.clientId,
        scope: record.scope,
        iat: nowSec,
        exp: nowSec + REFRESH_TOKEN_TTL_SEC,
      });

      return c.json({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: ACCESS_TOKEN_TTL_SEC,
        refresh_token: refreshToken,
        scope: record.scope,
      });
    }

    if (grantType === 'refresh_token') {
      const incoming = params.refresh_token || '';
      const verified = verifyToken(incoming, 'refresh');
      if (!verified) {
        return c.json(
          { error: 'invalid_grant', error_description: 'Invalid or expired refresh_token' },
          400
        );
      }

      const accessToken = signToken({
        sub: verified.sub,
        typ: 'access',
        cid: verified.cid,
        scope: verified.scope,
        iat: nowSec,
        exp: nowSec + ACCESS_TOKEN_TTL_SEC,
      });
      const refreshToken = signToken({
        sub: verified.sub,
        typ: 'refresh',
        cid: verified.cid,
        scope: verified.scope,
        iat: nowSec,
        exp: nowSec + REFRESH_TOKEN_TTL_SEC,
      });

      return c.json({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: ACCESS_TOKEN_TTL_SEC,
        refresh_token: refreshToken,
        scope: verified.scope,
      });
    }

    return c.json({ error: 'unsupported_grant_type' }, 400);
  });
}
