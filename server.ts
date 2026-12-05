import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { createX3McpServer } from './src/mcp.js';
import { getOrigin, registerOAuthRoutes, verifyBearerHeader } from './src/oauth.js';
import { getStore } from './src/store.js';

const app = new Hono();

app.use(
  '*',
  cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'Mcp-Session-Id', 'MCP-Protocol-Version'],
    exposeHeaders: ['Mcp-Session-Id', 'WWW-Authenticate'],
  })
);

// Public health & info endpoint
app.get('/', (c) => {
  return c.json({
    name: 'x3-force-mcp',
    status: 'ok',
    mcpEndpoint: `${getOrigin(c)}/mcp`,
    storageBackend: getStore().backend,
  });
});

app.get('/health', async (c) => {
  const store = getStore();
  const meta = await store.getSyncMeta();
  return c.json({
    status: 'ok',
    storageBackend: store.backend,
    lastSyncedAt: meta.lastSyncedAt ?? null,
    lastCheckedAt: meta.lastCheckedAt ?? null,
  });
});

// OAuth 2.1 Discovery, Dynamic Client Registration, Authorize, and Token endpoints
registerOAuthRoutes(app);

// Streamable HTTP MCP Endpoint (stateless per-request transport for Vercel Serverless)
app.all('/mcp', async (c) => {
  if (!verifyBearerHeader(c.req.header('authorization'))) {
    const origin = getOrigin(c);
    c.header(
      'WWW-Authenticate',
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`
    );
    return c.json({ error: 'unauthorized', error_description: 'Valid Bearer token required' }, 401);
  }

  // Stateless Streamable HTTP handles POST (JSON-RPC). GET/DELETE return 405 cleanly if not supported.
  if (c.req.method !== 'POST') {
    return c.text('Method Not Allowed. Use POST /mcp with Streamable HTTP JSON-RPC.', 405, {
      Allow: 'POST, OPTIONS',
    });
  }

  const server = createX3McpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(c.req.raw);
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
});

export default app;
