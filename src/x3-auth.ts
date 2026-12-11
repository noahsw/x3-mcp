import { metric } from '@vercel/functions';
import { acquireLock, type DataStore, getStore } from './store.js';
import type { X3AuthTokens } from './types.js';

const AUTH0_TOKEN_URL = 'https://auth.jaquishbiomedical.com/oauth/token';
const DEFAULT_CLIENT_ID = 'TW5gsB8G2AAJD7nYlQuX5lgEs6fdtGvl';
/**
 * X3 has no public API: this server talks to the iOS app's private backend and identifies as
 * the app. When an app update changes what the backend accepts, set X3_USER_AGENT (and
 * X3_AUTH0_CLIENT_ID) from a fresh capture instead of editing code.
 */
const DEFAULT_USER_AGENT = 'X3F/252 CFNetwork/3896.200.61 Darwin/27.2.0';

export function x3UserAgent(): string {
  return process.env.X3_USER_AGENT?.trim() || DEFAULT_USER_AGENT;
}
const EXPIRY_BUFFER_MS = 5 * 60 * 1000; // refresh 5 minutes before expiry
const AUTH0_TIMEOUT_MS = 10_000;
const REFRESH_LOCK_NAME = 'x3-auth-refresh';
// Must comfortably exceed one Auth0 round trip (AUTH0_TIMEOUT_MS) plus the store write.
const REFRESH_LOCK_TTL_MS = 25_000;
const REFRESH_LOCK_WAIT_MS = 12_000;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function decodeJwtExpMs(token: string): number {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return 0;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8')) as {
      exp?: number;
    };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

async function seedTokensFromEnv(): Promise<X3AuthTokens | null> {
  const accessToken = process.env.X3_ACCESS_TOKEN?.trim();
  const refreshToken = process.env.X3_REFRESH_TOKEN?.trim();

  if (!accessToken && !refreshToken) {
    return null;
  }

  const tokens: X3AuthTokens = {
    accessToken: accessToken || '',
    refreshToken: refreshToken || undefined,
    expiresAt: accessToken ? decodeJwtExpMs(accessToken) : 0,
    updatedAt: new Date().toISOString(),
  };

  await getStore().setAuthTokens(tokens);
  return tokens;
}

/**
 * Exchanges the refresh token with Auth0. Must only be called while holding the
 * refresh lock (see getValidX3AccessToken): Auth0 rotates refresh tokens, and two
 * concurrent exchanges of the same token can trip reuse detection and revoke the
 * entire token family, locking the server out until tokens are re-captured.
 */
async function refreshX3Token(
  store: DataStore,
  currentRefreshToken: string | undefined,
  fetchImpl: FetchLike
): Promise<X3AuthTokens> {
  const refreshToken = currentRefreshToken || process.env.X3_REFRESH_TOKEN?.trim();

  if (!refreshToken) {
    throw new Error(
      'X3_REFRESH_TOKEN is missing and the access token expired. Re-authenticate in the X3 Force app and update X3_REFRESH_TOKEN.'
    );
  }

  const clientId = process.env.X3_AUTH0_CLIENT_ID?.trim() || DEFAULT_CLIENT_ID;
  const startedAt = performance.now();

  try {
    const res = await fetchImpl(AUTH0_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: '*/*',
        'User-Agent': x3UserAgent(),
      },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(AUTH0_TIMEOUT_MS),
    });

    if (!res.ok) {
      const body = await res.text();
      console.error(`Auth0 refresh failed (${res.status}): ${body.slice(0, 300)}`);
      metric('x3.auth.refresh', 1, { outcome: 'error' });
      throw new Error(`Upstream Auth0 token refresh failed (HTTP ${res.status})`);
    }

    const json = (await res.json()) as {
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
    };

    const expiresAt =
      decodeJwtExpMs(json.access_token) ||
      Date.now() + (json.expires_in ?? 2592000) * 1000;

    const updated: X3AuthTokens = {
      accessToken: json.access_token,
      // Persist rotated refresh_token if Auth0 returned a new one; otherwise retain existing
      refreshToken: json.refresh_token || refreshToken,
      expiresAt,
      updatedAt: new Date().toISOString(),
    };

    await store.setAuthTokens(updated);
    metric('x3.auth.refresh', 1, { outcome: 'success' });
    return updated;
  } catch (err) {
    metric('x3.auth.refresh', 1, { outcome: 'error' });
    throw err;
  } finally {
    metric('x3.auth.refresh_duration_ms', performance.now() - startedAt);
  }
}

async function loadTokens(store: DataStore): Promise<X3AuthTokens> {
  let tokens = await store.getAuthTokens();

  if (!tokens) {
    tokens = await seedTokensFromEnv();
  }

  if (!tokens) {
    throw new Error(
      'X3 auth tokens are not configured. Set X3_ACCESS_TOKEN and X3_REFRESH_TOKEN environment variables.'
    );
  }

  // If env var has a newer access token than what's stored (e.g. user manually rotated env vars), prefer it
  const envAccess = process.env.X3_ACCESS_TOKEN?.trim();
  if (envAccess && envAccess !== tokens.accessToken) {
    const envExp = decodeJwtExpMs(envAccess);
    if (envExp > tokens.expiresAt) {
      tokens = {
        accessToken: envAccess,
        refreshToken: process.env.X3_REFRESH_TOKEN?.trim() || tokens.refreshToken,
        expiresAt: envExp,
        updatedAt: new Date().toISOString(),
      };
      await store.setAuthTokens(tokens);
    }
  }

  return tokens;
}

function needsRefresh(tokens: X3AuthTokens, rejectedToken?: string): boolean {
  if (!tokens.accessToken) return true;
  if (rejectedToken && tokens.accessToken === rejectedToken) return true;
  return Date.now() >= tokens.expiresAt - EXPIRY_BUFFER_MS;
}

export interface GetAccessTokenOptions {
  /**
   * An access token the X3 API just rejected with 401. A refresh happens only if the
   * stored token is still this one; if another invocation already refreshed, its new
   * token is returned instead of rotating the refresh token a second time.
   */
  rejectedToken?: string;
  /** Optional fetch implementation for the Auth0 call (tests). */
  fetchImpl?: FetchLike;
}

export async function getValidX3AccessToken(options: GetAccessTokenOptions = {}): Promise<string> {
  const store = getStore();
  const tokens = await loadTokens(store);
  if (!needsRefresh(tokens, options.rejectedToken)) {
    return tokens.accessToken;
  }

  // Serialize refreshes across concurrent tool calls / serverless invocations.
  const lock = await acquireLock(store, REFRESH_LOCK_NAME, REFRESH_LOCK_TTL_MS, REFRESH_LOCK_WAIT_MS);
  if (!lock) {
    throw new Error('Timed out waiting for a concurrent X3 token refresh to finish. Please retry.');
  }
  try {
    // Re-read under the lock: whoever held it before us may already have refreshed.
    const current = await loadTokens(store);
    if (!needsRefresh(current, options.rejectedToken)) {
      return current.accessToken;
    }
    const refreshed = await refreshX3Token(store, current.refreshToken, options.fetchImpl ?? fetch);
    return refreshed.accessToken;
  } finally {
    await store.releaseLock(REFRESH_LOCK_NAME, lock).catch(() => {});
  }
}
