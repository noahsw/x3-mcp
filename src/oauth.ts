import crypto from 'node:crypto';
import { metric } from '@vercel/functions';
import type { Context, Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { getStore } from './store.js';

const ACCESS_TOKEN_TTL_SEC = 24 * 60 * 60; // 24 hours
const REFRESH_TOKEN_TTL_SEC = 90 * 24 * 60 * 60; // 90 days
const AUTH_CODE_TTL_SEC = 5 * 60; // 5 minutes
// A client registration lives as long as its newest refresh token: each refresh renews it,
// so a connected client is never orphaned (with MCP_DISABLE_DCR it couldn't re-register).
const CLIENT_TTL_SEC = REFRESH_TOKEN_TTL_SEC;
/**
 * The only scope this server grants, whatever a client asks for: a requested scope is never
 * echoed into tokens or the consent page. RFC 6749 §3.3 allows granting a different scope
 * than requested; the token response's `scope` says which.
 */
const SUPPORTED_SCOPE = 'workouts:read';
const CSRF_COOKIE_NAME = 'x3_csrf';
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const SAFE_HOST_RE = /^[a-zA-Z0-9.-]+(:\d{1,5})?$/;

// Per-IP limits slow a single source; the global limits cap what any number of sources
// (or a spoofed/rotating client IP) can do in total.
const AUTHZ_IP_LIMIT = 10; // passphrase submissions per IP per window
const AUTHZ_IP_WINDOW_SEC = 15 * 60;
// Wrong passphrases from all sources combined before /oauth/authorize locks. While locked,
// even the correct passphrase is refused, so the lock can't be used as a guessing oracle.
// Already-issued tokens and the static MCP_API_KEY keep working during a lockout.
export const AUTHZ_GLOBAL_FAILURE_LIMIT = 20;
const AUTHZ_GLOBAL_FAILURE_WINDOW_SEC = 60 * 60;
const AUTHZ_GLOBAL_FAILURE_BUCKET = 'authz-fail:global';
const DCR_IP_LIMIT = 10;
const DCR_GLOBAL_LIMIT = 50;
const DCR_WINDOW_SEC = 60 * 60;
export const MAX_REDIRECT_URIS = 20;

/** Shorter than this, an MCP_API_KEY is logged as weak (it still works). */
const MIN_SIGNING_KEY_LENGTH = 32;
const OAUTH_NOT_CONFIGURED =
  'OAuth is disabled: set MCP_API_KEY (a long random secret, e.g. `openssl rand -hex 32`). ' +
  'It signs OAuth tokens; MCP_PASSPHRASE alone is not used for signing.';

/**
 * OAuth tokens are signed with MCP_API_KEY only. The passphrase is never a fallback:
 * it is typed by hand, so it is often short or memorable, and anyone holding a token
 * signed with it could guess it offline at billions of tries per second, then mint
 * their own tokens. The rate limits on /oauth/authorize don't slow an offline guess.
 */
function getSigningSecret(): string {
  const secret = process.env.MCP_API_KEY?.trim();
  if (!secret) throw new Error(OAUTH_NOT_CONFIGURED);
  return secret;
}

function isOAuthConfigured(): boolean {
  return Boolean(process.env.MCP_API_KEY?.trim());
}

function getExpectedPassphrase(): string {
  const pass = process.env.MCP_PASSPHRASE?.trim() || process.env.MCP_API_KEY?.trim();
  if (!pass) {
    throw new Error('MCP_PASSPHRASE or MCP_API_KEY must be configured.');
  }
  return pass;
}

/**
 * Auth is on unless explicitly disabled. A deployment that is missing its secrets fails
 * closed (every request is rejected) instead of serving workout data to anyone.
 */
export function isAuthEnabled(): boolean {
  return process.env.MCP_ALLOW_UNAUTHENTICATED !== 'true';
}

let warnedAuthConfig = false;
function warnOnAuthConfigOnce(): void {
  if (warnedAuthConfig) return;
  warnedAuthConfig = true;
  if (!isAuthEnabled()) {
    console.warn('[auth] MCP_ALLOW_UNAUTHENTICATED=true: /mcp is open to anyone who can reach this server.');
    return;
  }
  const apiKey = process.env.MCP_API_KEY?.trim();
  if (!apiKey) {
    console.error(
      process.env.MCP_PASSPHRASE?.trim()
        ? `[auth] MCP_PASSPHRASE is set but MCP_API_KEY is not. ${OAUTH_NOT_CONFIGURED} Every /mcp request will be rejected.`
        : '[auth] Neither MCP_API_KEY nor MCP_PASSPHRASE is set: every /mcp request will be rejected.'
    );
  } else if (apiKey.length < MIN_SIGNING_KEY_LENGTH) {
    console.warn(
      `[auth] MCP_API_KEY is shorter than ${MIN_SIGNING_KEY_LENGTH} characters. It signs OAuth tokens, so a ` +
        'short or guessable key can be recovered offline from any issued token. Use `openssl rand -hex 32`.'
    );
  }
}

// Per-process key for comparing secrets as fixed-length HMACs (see timingSafeEqualStr).
const COMPARE_KEY = crypto.randomBytes(32);

/**
 * Constant-time string comparison that also hides the length of the secret: both sides
 * are reduced to 32-byte HMACs first, so a wrong-length guess takes the same path and
 * time as a wrong same-length one.
 */
function timingSafeEqualStr(a: string, b: string): boolean {
  const digest = (v: string) => crypto.createHmac('sha256', COMPARE_KEY).update(v, 'utf-8').digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}


/**
 * The client address used for per-IP rate limits. Forwarding headers are client-controlled
 * unless a proxy we trust rewrites them, so they're only read when one does:
 * - On Vercel the edge overwrites X-Real-IP / X-Forwarded-For with the real client address.
 * - Behind your own reverse proxy, set MCP_TRUST_PROXY=true; the last X-Forwarded-For entry
 *   is the one that proxy appended (earlier entries may be forged).
 * Otherwise the TCP peer address is used when the runtime exposes it (@hono/node-server).
 * Unknown callers share one bucket, which is stricter, never looser.
 */
export function getClientIp(c: Context): string {
  if (process.env.VERCEL) {
    const ip = c.req.header('x-real-ip')?.trim() || c.req.header('x-forwarded-for')?.split(',')[0].trim();
    if (ip) return ip;
  } else if (process.env.MCP_TRUST_PROXY === 'true') {
    const ip = c.req.header('x-forwarded-for')?.split(',').pop()?.trim();
    if (ip) return ip;
  }
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress || 'unknown';
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

function isLoopbackHttp(u: URL): boolean {
  return u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname);
}

/**
 * HTTPS redirect URIs, plus http:// on a loopback address for native and CLI clients
 * (OAuth 2.1 §8.4.2, RFC 8252 §7.3): a code sent there never leaves the user's machine.
 */
function isValidRedirectUri(raw: string): boolean {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && !isLoopbackHttp(parsed)) return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.hash) return false;
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Exact match, except that a loopback redirect may use any port: native clients bind
 * an ephemeral port at request time (RFC 8252 §7.3).
 */
function isRegisteredRedirectUri(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let req: URL;
  try {
    req = new URL(requested);
  } catch {
    return false;
  }
  if (!isLoopbackHttp(req)) return false;
  return registered.some((r) => {
    try {
      const reg = new URL(r);
      return (
        isLoopbackHttp(reg) &&
        reg.hostname === req.hostname &&
        reg.pathname === req.pathname &&
        reg.search === req.search
      );
    } catch {
      return false;
    }
  });
}

function extractRedirectHosts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_REDIRECT_URIS + 5).map((u) => {
    if (typeof u !== 'string') return '<non-string>';
    try {
      return new URL(u).host || '<invalid>';
    } catch {
      return '<invalid>';
    }
  });
}

function logDcrRejection(reason: string, rawRedirectUris?: unknown): void {
  metric('x3.oauth.register', 1, { outcome: 'rejected', reason });
  if (rawRedirectUris === undefined) {
    console.warn(`[auth] /oauth/register rejected (${reason})`);
    return;
  }
  const count = Array.isArray(rawRedirectUris) ? rawRedirectUris.length : 0;
  const hosts = extractRedirectHosts(rawRedirectUris);
  console.warn(`[auth] /oauth/register rejected (${reason}): count=${count} hosts=${JSON.stringify(hosts)}`);
}

interface SignedTokenPayload {
  sub: string;
  typ: 'access' | 'refresh';
  cid: string;
  scope: string;
  jti?: string;
  ver?: number;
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

export async function verifyBearerHeader(authHeader: string | undefined): Promise<boolean> {
  warnOnAuthConfigOnce();
  if (!isAuthEnabled()) return true;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) return false;

  const staticApiKey = process.env.MCP_API_KEY?.trim();
  if (staticApiKey && timingSafeEqualStr(token, staticApiKey)) {
    return true;
  }

  const verified = verifyToken(token, 'access');
  if (!verified) return false;
  const epoch = await getStore().getRevocationEpoch();
  if ((verified.ver ?? 0) < epoch) return false;
  return true;
}

export function getOrigin(c: Context): string {
  const pinned = process.env.PUBLIC_ORIGIN?.trim();
  if (pinned) return pinned.replace(/\/+$/, '');

  const reqUrl = new URL(c.req.url);
  const rawProto = c.req.header('x-forwarded-proto')?.split(',')[0].trim() || reqUrl.protocol.replace(':', '');
  const proto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
  const rawHost = c.req.header('x-forwarded-host')?.split(',')[0].trim() || c.req.header('host')?.trim() || reqUrl.host;
  const host = SAFE_HOST_RE.test(rawHost) ? rawHost : reqUrl.host;
  return `${proto}://${host}`;
}

function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (verifier.length < 43 || verifier.length > 128) return false;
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

function setNoStoreHeaders(c: Context): void {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
}

function setHtmlSecurityHeaders(c: Context): void {
  setNoStoreHeaders(c);
  c.header('X-Frame-Options', 'DENY');
  // Deliberately omit form-action: Chromium enforces it on redirects after a form POST,
  // blocking the 302 callback redirect to the MCP client (and any hops after it).
  // Redirect targets are already restricted to registered redirect_uris.
  c.header(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"
  );
}

function renderAuthorizePage(params: {
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  csrfToken: string;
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
      <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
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

async function issueTokenPair(clientId: string, scope: string) {
  const store = getStore();
  const epoch = await store.getRevocationEpoch();
  const nowSec = Math.floor(Date.now() / 1000);
  const refreshJti = crypto.randomBytes(24).toString('base64url');

  await store.setRefreshTokenJti(refreshJti, REFRESH_TOKEN_TTL_SEC);

  const accessToken = signToken({
    sub: 'x3-owner',
    typ: 'access',
    cid: clientId,
    scope,
    ver: epoch,
    iat: nowSec,
    exp: nowSec + ACCESS_TOKEN_TTL_SEC,
  });

  const refreshToken = signToken({
    sub: 'x3-owner',
    typ: 'refresh',
    cid: clientId,
    scope,
    jti: refreshJti,
    ver: epoch,
    iat: nowSec,
    exp: nowSec + REFRESH_TOKEN_TTL_SEC,
  });

  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SEC,
    refresh_token: refreshToken,
    scope,
  };
}

export function registerOAuthRoutes(app: Hono): void {
  // RFC 9728 Protected Resource Metadata (root and /mcp-scoped variants)
  const protectedResourceHandler = (c: Context) => {
    const origin = getOrigin(c);
    return c.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      scopes_supported: [SUPPORTED_SCOPE],
    });
  };
  app.get('/.well-known/oauth-protected-resource', protectedResourceHandler);
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResourceHandler);

  // RFC 8414 Authorization Server Metadata
  app.get('/.well-known/oauth-authorization-server', (c) => {
    const origin = getOrigin(c);
    const dcrEnabled = process.env.MCP_DISABLE_DCR !== 'true';
    return c.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      ...(dcrEnabled ? { registration_endpoint: `${origin}/oauth/register` } : {}),
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [SUPPORTED_SCOPE],
    });
  });

  // RFC 7591 Dynamic Client Registration (rate-limited, bounded, with TTL)
  app.post('/oauth/register', async (c) => {
    setNoStoreHeaders(c);

    if (process.env.MCP_DISABLE_DCR === 'true') {
      logDcrRejection('registration_disabled');
      return c.json(
        { error: 'registration_disabled', error_description: 'Dynamic client registration is disabled' },
        403
      );
    }

    const ip = getClientIp(c);
    const ipHits = await getStore().incrementRateLimit(`dcr:${ip}`, DCR_WINDOW_SEC);
    const globalHits = await getStore().incrementRateLimit('dcr:global', DCR_WINDOW_SEC);
    if (ipHits > DCR_IP_LIMIT || globalHits > DCR_GLOBAL_LIMIT) {
      logDcrRejection(ipHits > DCR_IP_LIMIT ? 'rate_limit_ip' : 'rate_limit_global');
      return c.json({ error: 'too_many_requests', error_description: 'Rate limit exceeded' }, 429);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      client_name?: unknown;
      redirect_uris?: unknown;
    };

    if (
      !Array.isArray(body.redirect_uris) ||
      body.redirect_uris.length === 0 ||
      body.redirect_uris.length > MAX_REDIRECT_URIS
    ) {
      const reason = !Array.isArray(body.redirect_uris)
        ? 'redirect_uris_not_array'
        : body.redirect_uris.length === 0
          ? 'redirect_uris_empty'
          : 'too_many_redirect_uris';
      logDcrRejection(reason, body.redirect_uris);
      return c.json(
        {
          error: 'invalid_client_metadata',
          error_description: `redirect_uris must be a non-empty array of at most ${MAX_REDIRECT_URIS} HTTPS (or http://127.0.0.1) URIs`,
        },
        400
      );
    }

    const redirectUris = body.redirect_uris.filter(
      (u): u is string => typeof u === 'string' && isValidRedirectUri(u)
    );
    if (redirectUris.length !== body.redirect_uris.length) {
      logDcrRejection('invalid_redirect_uri', body.redirect_uris);
      return c.json(
        {
          error: 'invalid_client_metadata',
          error_description: 'Every redirect_uri must be HTTPS, or http:// on 127.0.0.1, [::1] or localhost',
        },
        400
      );
    }

    const rawName = typeof body.client_name === 'string' ? body.client_name.trim() : '';
    const clientName = (rawName || 'MCP Client').slice(0, 128);
    const clientId = `mcp_${crypto.randomBytes(16).toString('hex')}`;

    await getStore().setOAuthClient(
      {
        clientId,
        clientName,
        redirectUris,
        createdAt: new Date().toISOString(),
      },
      CLIENT_TTL_SEC
    );

    metric('x3.oauth.register', 1, { outcome: 'success' });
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

  // OAuth 2.1 Authorization screen (strict client_id, redirect_uri, PKCE S256, CSRF cookie)
  app.get('/oauth/authorize', async (c) => {
    setHtmlSecurityHeaders(c);

    const clientId = c.req.query('client_id') || '';
    const redirectUri = c.req.query('redirect_uri') || '';
    const state = c.req.query('state') || '';
    const codeChallenge = c.req.query('code_challenge') || '';
    const codeChallengeMethod = c.req.query('code_challenge_method') || '';
    const scope = SUPPORTED_SCOPE;

    if (!clientId || !isValidRedirectUri(redirectUri)) {
      return c.text('Invalid or missing client_id or redirect_uri', 400);
    }

    const client = await getStore().getOAuthClient(clientId);
    if (!client || !isRegisteredRedirectUri(client.redirectUris, redirectUri)) {
      return c.text('Unknown client_id or unregistered redirect_uri', 400);
    }

    if (codeChallengeMethod !== 'S256' || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
      return c.text('PKCE S256 code_challenge is required', 400);
    }

    if (!isOAuthConfigured()) {
      warnOnAuthConfigOnce();
      return c.text(OAUTH_NOT_CONFIGURED, 500);
    }

    const csrfToken = crypto.randomBytes(32).toString('base64url');
    const isHttps = getOrigin(c).startsWith('https://');
    setCookie(c, CSRF_COOKIE_NAME, csrfToken, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: isHttps,
      path: '/oauth/authorize',
      maxAge: 600,
    });

    return c.html(
      renderAuthorizePage({
        clientId,
        clientName: client.clientName,
        redirectUri,
        state,
        codeChallenge,
        codeChallengeMethod,
        scope,
        csrfToken,
      })
    );
  });

  app.post('/oauth/authorize', async (c) => {
    setHtmlSecurityHeaders(c);

    // Rate-limit login attempts per IP
    const ip = getClientIp(c);
    const hits = await getStore().incrementRateLimit(`authz:${ip}`, AUTHZ_IP_WINDOW_SEC);
    if (hits > AUTHZ_IP_LIMIT) {
      return c.text('Too many authorization attempts. Please wait 15 minutes and try again.', 429);
    }

    // Verify Origin matches our server when present
    const originHeader = c.req.header('origin');
    if (originHeader && originHeader !== getOrigin(c)) {
      return c.text('Invalid request origin', 403);
    }

    const form = await c.req.parseBody();
    const clientId = String(form.client_id ?? '');
    const redirectUri = String(form.redirect_uri ?? '');
    const state = String(form.state ?? '');
    const codeChallenge = String(form.code_challenge ?? '');
    const codeChallengeMethod = String(form.code_challenge_method ?? '');
    const scope = SUPPORTED_SCOPE;
    const passphrase = String(form.passphrase ?? '');
    const csrfFormToken = String(form.csrf_token ?? '');
    const csrfCookieToken = getCookie(c, CSRF_COOKIE_NAME) ?? '';

    if (!csrfFormToken || !csrfCookieToken || !timingSafeEqualStr(csrfFormToken, csrfCookieToken)) {
      return c.text('Invalid or expired CSRF token. Please restart authorization.', 403);
    }

    if (!clientId || !isValidRedirectUri(redirectUri)) {
      return c.text('Invalid client_id or redirect_uri', 400);
    }

    const client = await getStore().getOAuthClient(clientId);
    if (!client || !isRegisteredRedirectUri(client.redirectUris, redirectUri)) {
      return c.text('Unknown client_id or unregistered redirect_uri', 400);
    }

    if (codeChallengeMethod !== 'S256' || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
      return c.text('PKCE S256 code_challenge is required', 400);
    }

    // No signing key means no token could be issued, so don't check (or count) the passphrase.
    if (!isOAuthConfigured()) {
      warnOnAuthConfigOnce();
      return c.text(OAUTH_NOT_CONFIGURED, 500);
    }
    const expected = getExpectedPassphrase();

    // Global lockout, checked before the passphrase so a correct guess during a lockout
    // is indistinguishable from a wrong one.
    if ((await getStore().getRateLimitCount(AUTHZ_GLOBAL_FAILURE_BUCKET)) >= AUTHZ_GLOBAL_FAILURE_LIMIT) {
      console.warn('[auth] /oauth/authorize locked: too many failed passphrase attempts');
      return c.text(
        'Authorization is temporarily locked after too many failed passphrase attempts. Try again in an hour. ' +
          'Clients that are already connected are not affected.',
        429
      );
    }

    if (!timingSafeEqualStr(passphrase, expected)) {
      await getStore().incrementRateLimit(AUTHZ_GLOBAL_FAILURE_BUCKET, AUTHZ_GLOBAL_FAILURE_WINDOW_SEC);
      return c.html(
        renderAuthorizePage({
          clientId,
          clientName: client.clientName,
          redirectUri,
          state,
          codeChallenge,
          codeChallengeMethod,
          scope,
          csrfToken: csrfCookieToken,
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

  // OAuth 2.1 Token endpoint (rate-limited, strict PKCE + single-use refresh rotation)
  app.post('/oauth/token', async (c) => {
    setNoStoreHeaders(c);

    if (!isOAuthConfigured()) {
      warnOnAuthConfigOnce();
      return c.json({ error: 'server_error', error_description: OAUTH_NOT_CONFIGURED }, 500);
    }

    const ip = getClientIp(c);
    const hits = await getStore().incrementRateLimit(`tok:${ip}`, 900);
    if (hits > 30) {
      return c.json({ error: 'too_many_requests', error_description: 'Rate limit exceeded' }, 429);
    }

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
    const store = getStore();

    if (grantType === 'authorization_code') {
      const code = params.code || '';
      const redirectUri = params.redirect_uri || '';
      const codeVerifier = params.code_verifier || '';
      const clientId = params.client_id || '';

      if (!code || !clientId || !redirectUri || !codeVerifier) {
        return c.json(
          { error: 'invalid_request', error_description: 'code, client_id, redirect_uri, and code_verifier are required' },
          400
        );
      }

      // Atomic get-and-delete: exactly one concurrent redemption can ever receive the record.
      const record = await store.consumeOAuthCode(code);
      if (!record) {
        return c.json({ error: 'invalid_grant', error_description: 'Invalid or expired code' }, 400);
      }

      if (record.clientId !== clientId) {
        return c.json({ error: 'invalid_grant', error_description: 'client_id mismatch' }, 400);
      }
      if (record.redirectUri !== redirectUri) {
        return c.json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' }, 400);
      }
      if (!record.codeChallenge || !verifyPkceS256(codeVerifier, record.codeChallenge)) {
        return c.json(
          { error: 'invalid_grant', error_description: 'PKCE code_verifier mismatch' },
          400
        );
      }

      return c.json(await issueTokenPair(record.clientId, record.scope));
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

      const epoch = await store.getRevocationEpoch();
      if ((verified.ver ?? 0) < epoch) {
        return c.json(
          { error: 'invalid_grant', error_description: 'Refresh token has been revoked' },
          400
        );
      }

      if (!verified.jti) {
        return c.json({ error: 'invalid_grant', error_description: 'Refresh token is not rotatable' }, 400);
      }

      // A refresh token is bound to the client it was issued to (OAuth 2.1 §4.3.1), and that
      // client must still be registered.
      if (params.client_id && params.client_id !== verified.cid) {
        return c.json({ error: 'invalid_grant', error_description: 'client_id mismatch' }, 400);
      }
      const client = await store.getOAuthClient(verified.cid);
      if (!client) {
        return c.json({ error: 'invalid_grant', error_description: 'Client is no longer registered' }, 400);
      }

      // Single-use rotation: the atomic delete lets exactly one concurrent caller through.
      const consumed = await store.consumeRefreshTokenJti(verified.jti);
      if (!consumed) {
        // Deliberately no family-wide revocation on replay: a client retrying after a lost
        // response would otherwise be logged out. The replayed token is simply rejected.
        return c.json(
          { error: 'invalid_grant', error_description: 'Refresh token already used or revoked' },
          400
        );
      }

      // Keep the registration alive as long as the refresh token just issued.
      await store.setOAuthClient(client, CLIENT_TTL_SEC);
      return c.json(await issueTokenPair(verified.cid, SUPPORTED_SCOPE));
    }

    return c.json({ error: 'unsupported_grant_type' }, 400);
  });
}
