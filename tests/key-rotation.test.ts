import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import app from '../server.js';
import { LocalFileStore, setStoreForTesting } from '../src/store.js';
import { getValidX3AccessToken } from '../src/x3-auth.js';

const BASE = 'https://x3-mcp.example.test';
const REDIRECT_URI = 'https://client.example.test/oauth-redirect';
const ENV_KEYS = [
  'MCP_API_KEY',
  'MCP_PASSPHRASE',
  'X3_TOKEN_ENCRYPTION_KEY',
  'X3_ACCESS_TOKEN',
  'X3_REFRESH_TOKEN',
  'MCP_DISABLE_DCR',
  'MCP_ALLOW_UNAUTHENTICATED',
  'PUBLIC_ORIGIN',
];
const TOKENS = {
  accessToken: 'live-access-token',
  refreshToken: 'live-rotated-refresh-token',
  expiresAt: Date.now() + 86_400_000,
  updatedAt: new Date().toISOString(),
};

describe('Key decoupling & OAuth revocation', () => {
  let tmpDir: string;
  let storeFile: string;
  let store: LocalFileStore;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-keys-'));
    storeFile = path.join(tmpDir, 'store.json');
    store = new LocalFileStore(storeFile);
    setStoreForTesting(store);
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.MCP_API_KEY = 'original-api-key-0123456789abcdef';
    process.env.MCP_PASSPHRASE = 'test-passphrase-super-secret';
  });

  afterEach(async () => {
    setStoreForTesting(null);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /**
   * Encrypts exactly as the server did before X3_TOKEN_ENCRYPTION_KEY existed (HKDF of
   * MCP_API_KEY), independently of the code under test, so this pins compatibility with
   * records already sitting in production Redis.
   */
  function legacyEncrypt(secret: string, tokens: typeof TOKENS) {
    const key = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret), 'x3-mcp:auth:v1', 'auth-tokens', 32));
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(tokens), 'utf-8'), cipher.final()]);
    return {
      enc: 'aes-256-gcm',
      iv: iv.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
      data: data.toString('base64url'),
    };
  }

  const authBlob = async () => JSON.stringify(JSON.parse(await fs.readFile(storeFile, 'utf-8')).auth);

  describe('X3 token encryption key', () => {
    it('migrates tokens encrypted under MCP_API_KEY to X3_TOKEN_ENCRYPTION_KEY and survives API key rotation', async () => {
      // Record written by a pre-existing deployment that only had MCP_API_KEY
      await store.setSyncMeta({ hashes: {}, cursors: {} }); // create the file
      const db = JSON.parse(await fs.readFile(storeFile, 'utf-8'));
      db.auth = legacyEncrypt(process.env.MCP_API_KEY!, TOKENS);
      await fs.writeFile(storeFile, JSON.stringify(db));
      const legacyBlob = await authBlob();

      process.env.X3_TOKEN_ENCRYPTION_KEY = 'dedicated-encryption-key-0123456789';
      assert.equal((await store.getAuthTokens())?.refreshToken, TOKENS.refreshToken);
      assert.notEqual(await authBlob(), legacyBlob, 'record is re-encrypted under the dedicated key on read');

      // Rotating the API key (e.g. after it leaked) must no longer lock the server out of X3
      process.env.MCP_API_KEY = 'rotated-api-key-fedcba9876543210';
      assert.equal((await store.getAuthTokens())?.refreshToken, TOKENS.refreshToken);
    });

    it('does not re-encrypt a record already under the primary key', async () => {
      process.env.X3_TOKEN_ENCRYPTION_KEY = 'dedicated-encryption-key-0123456789';
      await store.setAuthTokens(TOKENS);
      const blob = await authBlob();
      await store.getAuthTokens();
      assert.equal(await authBlob(), blob);
    });

    it('fails loudly on an undecryptable record instead of re-seeding stale env tokens over it', async () => {
      await store.setAuthTokens(TOKENS);
      const blob = await authBlob();

      // Key lost: the record can no longer be decrypted
      process.env.MCP_API_KEY = 'completely-different-api-key-000000';
      process.env.MCP_PASSPHRASE = 'different-passphrase';
      process.env.X3_ACCESS_TOKEN = 'stale-env-access-token';
      process.env.X3_REFRESH_TOKEN = 'stale-env-refresh-token';

      await assert.rejects(() => store.getAuthTokens(), /could not be decrypted/);
      await assert.rejects(() => getValidX3AccessToken(), /could not be decrypted/);
      assert.equal(await authBlob(), blob, 'the live (rotated) refresh token must not be overwritten');
    });
  });

  describe('OAuth revocation', () => {
    async function connectClient() {
      const reg = (await (
        await app.request(`${BASE}/oauth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_name: 'Test', redirect_uris: [REDIRECT_URI] }),
        })
      ).json()) as { client_id: string };
      const verifier = crypto.randomBytes(40).toString('base64url');
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const q = new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      const page = await app.request(`${BASE}/oauth/authorize?${q}`);
      const cookie = page.headers.get('set-cookie')!.split(';')[0];
      const csrf = (await page.text()).match(/name="csrf_token" value="([^"]+)"/)![1];
      const approve = await app.request(`${BASE}/oauth/authorize`, {
        method: 'POST',
        headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...Object.fromEntries(q), csrf_token: csrf, passphrase: 'test-passphrase-super-secret' }).toString(),
      });
      const code = new URL(approve.headers.get('location')!).searchParams.get('code')!;
      const res = await app.request(`${BASE}/oauth/token`, {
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
      return (await res.json()) as { access_token: string; refresh_token: string };
    }

    // An authenticated request that fails fast after auth (GET -> 405) vs. 401 when unauthenticated
    const mcpStatus = async (bearer: string) =>
      (await app.request(`${BASE}/mcp`, { headers: { Authorization: `Bearer ${bearer}` } })).status;

    const refresh = (refreshToken: string) =>
      app.request(`${BASE}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString(),
      });

    it('bumping the revocation epoch invalidates every issued access and refresh token', async () => {
      const pair = await connectClient();
      assert.equal(await mcpStatus(pair.access_token), 405);

      assert.equal(await store.bumpRevocationEpoch(), 1);

      assert.equal(await mcpStatus(pair.access_token), 401, 'access token revoked');
      const res = await refresh(pair.refresh_token);
      assert.equal(res.status, 400);
      assert.match(((await res.json()) as { error_description: string }).error_description, /revoked/);

      // The static API key bearer is unaffected (rotate MCP_API_KEY to revoke it)
      assert.equal(await mcpStatus(process.env.MCP_API_KEY!), 405);

      // Re-authorizing after revocation works and yields tokens valid under the new epoch
      const fresh = await connectClient();
      assert.equal(await mcpStatus(fresh.access_token), 405);
      assert.equal((await refresh(fresh.refresh_token)).status, 200);
    });
  });
});
