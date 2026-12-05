import { metric } from '@vercel/functions';
import { getStore } from './store.js';
import type { X3AuthTokens } from './types.js';

const AUTH0_TOKEN_URL = 'https://auth.jaquishbiomedical.com/oauth/token';
const DEFAULT_CLIENT_ID = 'TW5gsB8G2AAJD7nYlQuX5lgEs6fdtGvl';
const EXPIRY_BUFFER_MS = 5 * 60 * 1000; // refresh 5 minutes before expiry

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

export async function refreshX3Token(currentRefreshToken?: string): Promise<X3AuthTokens> {
  const store = getStore();
  const stored = await store.getAuthTokens();
  const refreshToken =
    currentRefreshToken || stored?.refreshToken || process.env.X3_REFRESH_TOKEN?.trim();

  if (!refreshToken) {
    throw new Error(
      'X3_REFRESH_TOKEN is missing and the access token expired. Re-authenticate in the X3 Force app and update X3_REFRESH_TOKEN.'
    );
  }

  const clientId = process.env.X3_AUTH0_CLIENT_ID?.trim() || DEFAULT_CLIENT_ID;
  const startedAt = performance.now();

  try {
    const res = await fetch(AUTH0_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: '*/*',
        'User-Agent': 'X3F/252 CFNetwork/3896.200.61 Darwin/27.2.0',
      },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: refreshToken,
      }),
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

export async function getValidX3AccessToken(forceRefresh = false): Promise<string> {
  const store = getStore();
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

  const isExpired = !tokens.accessToken || Date.now() >= tokens.expiresAt - EXPIRY_BUFFER_MS;
  if (forceRefresh || isExpired) {
    tokens = await refreshX3Token(tokens.refreshToken);
  }

  return tokens.accessToken;
}
