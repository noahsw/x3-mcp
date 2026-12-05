import 'dotenv/config';
import { config } from 'dotenv';
config({ path: '.env.local', override: true });

import { serve } from '@hono/node-server';
import app from '../server.js';

const port = Number(process.env.PORT ?? 3456);
console.log(`Starting x3-mcp local server on http://localhost:${port}`);
serve({ fetch: app.fetch, port });
