import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { createX3McpServer } from './src/mcp.js';
import { getOrigin, registerOAuthRoutes, verifyBearerHeader } from './src/oauth.js';

const app = new Hono();

// Baseline security headers for all responses
app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Frame-Options', 'DENY');
});

// Scope CORS strictly to MCP and OAuth discovery endpoints (not /oauth/authorize or /oauth/register)
const mcpCors = cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'Mcp-Session-Id', 'MCP-Protocol-Version'],
  exposeHeaders: ['Mcp-Session-Id', 'WWW-Authenticate'],
});
app.use('/mcp', mcpCors);
app.use('/.well-known/*', mcpCors);

// Minimal public info & health endpoints (no Redis hits, no workout metadata)
app.get('/', (c) => {
  return c.json({ name: 'x3-force-mcp', status: 'ok' });
});

app.get('/health', (c) => {
  return c.json({ status: 'ok' });
});

// OAuth 2.1 Discovery, Dynamic Client Registration, Authorize, and Token endpoints
registerOAuthRoutes(app);

// Streamable HTTP MCP Endpoint (stateless per-request transport for Vercel Serverless)
app.all('/mcp', async (c) => {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');

  if (!(await verifyBearerHeader(c.req.header('authorization')))) {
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
