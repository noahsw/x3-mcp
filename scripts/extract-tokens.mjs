import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const capturesDir = path.resolve(process.cwd(), 'captures');
const envPath = path.resolve(process.cwd(), '.env.local');

if (!fs.existsSync(capturesDir)) {
  console.error('No captures/ directory found.');
  process.exit(1);
}

const harFiles = fs
  .readdirSync(capturesDir)
  .filter((f) => f.endsWith('.har'))
  .map((f) => path.join(capturesDir, f));

let accessToken = '';
let refreshToken = '';
let clientId = 'TW5gsB8G2AAJD7nYlQuX5lgEs6fdtGvl';

for (const file of harFiles) {
  try {
    const har = JSON.parse(fs.readFileSync(file, 'utf-8'));
    for (const entry of har?.log?.entries ?? []) {
      const url = entry?.request?.url ?? '';
      if (url.includes('auth.jaquishbiomedical.com/oauth/token') && entry?.response?.status === 200) {
        const reqText = entry?.request?.postData?.text;
        if (reqText) {
          try {
            const reqJson = JSON.parse(reqText);
            if (reqJson.client_id) clientId = reqJson.client_id;
          } catch {}
        }
        let resText = entry?.response?.content?.text ?? '';
        if (entry?.response?.content?.encoding === 'base64') {
          resText = Buffer.from(resText, 'base64').toString('utf-8');
        }
        const resJson = JSON.parse(resText);
        if (resJson.access_token) accessToken = resJson.access_token;
        if (resJson.refresh_token) refreshToken = resJson.refresh_token;
      }
    }
  } catch {
    // skip unreadable files
  }
}

if (!accessToken || !refreshToken) {
  console.error('Could not find Auth0 /oauth/token response with access_token and refresh_token in captures/*.har');
  process.exit(1);
}

// Preserve existing keys in .env.local if present
const existing = new Map();
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf-8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      existing.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  }
}

existing.set('X3_ACCESS_TOKEN', accessToken);
existing.set('X3_REFRESH_TOKEN', refreshToken);
existing.set('X3_AUTH0_CLIENT_ID', clientId);

if (!existing.get('MCP_API_KEY')) {
  existing.set('MCP_API_KEY', crypto.randomBytes(32).toString('hex'));
}
if (!existing.get('X3_TOKEN_ENCRYPTION_KEY')) {
  existing.set('X3_TOKEN_ENCRYPTION_KEY', crypto.randomBytes(32).toString('hex'));
}
if (!existing.get('MCP_PASSPHRASE')) {
  existing.set('MCP_PASSPHRASE', crypto.randomBytes(12).toString('base64url'));
}

const out = Array.from(existing.entries())
  .map(([k, v]) => `${k}=${v}`)
  .join('\n') + '\n';

fs.writeFileSync(envPath, out, { mode: 0o600 });
console.log('Wrote X3 tokens and MCP auth secrets to .env.local (mode 600).');
console.log('Keys configured:', Array.from(existing.keys()).join(', '));
