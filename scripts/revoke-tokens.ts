import { config } from 'dotenv';
config({ path: '.env.local' });

import { getStore } from '../src/store.js';

/**
 * Revokes every OAuth access and refresh token issued so far (e.g. after a leaked token
 * or a lost device). Connected clients such as Gemini must re-authorize with
 * MCP_PASSPHRASE. The static MCP_API_KEY bearer is not affected: rotate MCP_API_KEY for
 * that (safe once X3_TOKEN_ENCRYPTION_KEY is set, see README).
 *
 * Run against production after `npx vercel env pull .env.local --yes`.
 */
async function main() {
  const store = getStore();
  if (store.backend === 'local-file') {
    console.warn(
      'Warning: no Upstash credentials found, so this only affects the local dev store.\n' +
        'To revoke production tokens, run `npx vercel env pull .env.local --yes` first.'
    );
  }
  const before = await store.getRevocationEpoch();
  const after = await store.bumpRevocationEpoch();
  console.log(`Revoked all OAuth tokens on ${store.backend} (revocation epoch ${before} -> ${after}).`);
  console.log('Reconnect your MCP clients; they will be asked for MCP_PASSPHRASE again.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
