/**
 * Runs the production UpstashStore against a real Redis.
 *
 * The @upstash/redis client talks HTTP to Upstash's REST API. Here a fake fetch answers for a
 * fake Upstash URL and passes each command straight through to a throwaway redis-server, so
 * the store's commands, Lua scripts, NX/PX locks, TTLs and the client's JSON
 * (de)serialization all run for real. Only the HTTP hop is simulated.
 *
 * Each test file starts its own redis-server on a unix socket in a temp directory, so files
 * running in parallel never share data. Without redis-server on PATH the tests are skipped
 * locally, and fail in CI (CI=true) so they can't silently stop running there.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setStoreForTesting } from '../../src/store.js';

export const FAKE_UPSTASH_URL = 'https://fake-upstash.example.test';
const ENV_KEYS = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN'];

type Reply = string | number | null | Reply[];
type Outcome = { result: Reply } | { error: string };

/** Minimal RESP2 client: enough to forward commands and read their replies in order. */
class RespConnection {
  private buf = Buffer.alloc(0);
  private waiting: Array<(o: Outcome) => void> = [];

  constructor(private readonly sock: net.Socket) {
    sock.on('data', (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      for (;;) {
        const parsed = parseReply(this.buf, 0);
        if (!parsed) break;
        this.buf = this.buf.subarray(parsed.end);
        this.waiting.shift()?.(parsed.outcome);
      }
    });
  }

  /** Sends commands in one write; replies come back in the same order. */
  send(commands: string[][]): Promise<Outcome[]> {
    const replies = commands.map(() => new Promise<Outcome>((resolve) => this.waiting.push(resolve)));
    const parts: Buffer[] = [];
    for (const cmd of commands) {
      parts.push(Buffer.from(`*${cmd.length}\r\n`));
      for (const arg of cmd) {
        const b = Buffer.from(arg, 'utf-8');
        parts.push(Buffer.from(`$${b.length}\r\n`), b, Buffer.from('\r\n'));
      }
    }
    this.sock.write(Buffer.concat(parts));
    return Promise.all(replies);
  }

  close(): void {
    this.sock.destroy();
  }
}

function parseReply(buf: Buffer, start: number): { outcome: Outcome; end: number } | null {
  const lineEnd = buf.indexOf('\r\n', start);
  if (lineEnd < 0) return null;
  const type = String.fromCharCode(buf[start]);
  const line = buf.toString('utf-8', start + 1, lineEnd);
  const next = lineEnd + 2;
  switch (type) {
    case '+':
      return { outcome: { result: line }, end: next };
    case '-':
      return { outcome: { error: line }, end: next };
    case ':':
      return { outcome: { result: Number(line) }, end: next };
    case '$': {
      const len = Number(line);
      if (len < 0) return { outcome: { result: null }, end: next };
      if (buf.length < next + len + 2) return null;
      return { outcome: { result: buf.toString('utf-8', next, next + len) }, end: next + len + 2 };
    }
    case '*': {
      const count = Number(line);
      if (count < 0) return { outcome: { result: null }, end: next };
      const items: Reply[] = [];
      let pos = next;
      for (let i = 0; i < count; i++) {
        const item = parseReply(buf, pos);
        if (!item) return null;
        if ('error' in item.outcome) return { outcome: item.outcome, end: item.end };
        items.push(item.outcome.result);
        pos = item.end;
      }
      return { outcome: { result: items }, end: pos };
    }
    default:
      throw new Error(`Unexpected RESP reply type ${JSON.stringify(type)}`);
  }
}

export interface TestRedis {
  /** Runs one command directly against Redis, bypassing the store (for inspecting raw values). */
  command(...args: Array<string | number>): Promise<Reply>;
  /**
   * Empties Redis, points the Upstash env vars at the fake URL and makes getStore() build a
   * fresh UpstashStore. Call in beforeEach.
   */
  useAsStore(): Promise<void>;
  /** Restores the env vars and fetch. Call in afterEach. */
  restore(): void;
  stop(): Promise<void>;
}

function redisServerAvailable(): boolean {
  return spawnSync('redis-server', ['--version'], { stdio: 'ignore' }).status === 0;
}

/** Why the Redis-backed tests can't run here, or null when they can. */
export function redisSkipReason(): string | null {
  if (redisServerAvailable()) return null;
  if (process.env.CI) {
    throw new Error('redis-server is not installed; CI must install it so the Upstash store tests run.');
  }
  return 'redis-server is not installed (apt install redis-server / brew install redis)';
}

async function connect(socketPath: string): Promise<net.Socket> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      return await new Promise<net.Socket>((resolve, reject) => {
        const sock = net.connect({ path: socketPath }, () => resolve(sock));
        sock.once('error', reject);
      });
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

export async function startTestRedis(): Promise<TestRedis> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'x3-redis-'));
  const socketPath = path.join(dir, 'redis.sock');
  const child: ChildProcess = spawn(
    'redis-server',
    ['--port', '0', '--unixsocket', socketPath, '--save', '', '--appendonly', 'no', '--dir', dir],
    { stdio: 'ignore' }
  );
  const kill = () => child.kill('SIGKILL');
  process.once('exit', kill);

  const conn = new RespConnection(await connect(socketPath));
  const realFetch = globalThis.fetch;
  const savedEnv: Record<string, string | undefined> = {};

  const command = async (...args: Array<string | number>): Promise<Reply> => {
    const [outcome] = await conn.send([args.map(String)]);
    if ('error' in outcome) throw new Error(outcome.error);
    return outcome.result;
  };

  // Mirrors Upstash's REST API: POST <url> with one command, or <url>/pipeline with a list.
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(FAKE_UPSTASH_URL)) return realFetch(input, init);
    const body = JSON.parse(String(init?.body)) as Array<unknown> | Array<Array<unknown>>;
    const pipeline = url.endsWith('/pipeline');
    const commands = (pipeline ? body : [body]) as Array<Array<unknown>>;
    const outcomes = await conn.send(commands.map((c) => c.map(String)));
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
    if (pipeline) return json(outcomes);
    return 'error' in outcomes[0] ? json(outcomes[0], 400) : json(outcomes[0]);
  };

  return {
    command,
    async useAsStore() {
      await command('FLUSHALL');
      for (const k of ENV_KEYS) {
        if (!(k in savedEnv)) savedEnv[k] = process.env[k];
        delete process.env[k];
      }
      process.env.UPSTASH_REDIS_REST_URL = FAKE_UPSTASH_URL;
      process.env.UPSTASH_REDIS_REST_TOKEN = 'fake-token';
      globalThis.fetch = fakeFetch as typeof fetch;
      setStoreForTesting(null); // getStore() now builds an UpstashStore from the env
    },
    restore() {
      globalThis.fetch = realFetch;
      setStoreForTesting(null);
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
    async stop() {
      conn.close();
      kill();
      process.removeListener('exit', kill);
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}
