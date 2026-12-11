import { Redis } from '@upstash/redis';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  CompactExercise,
  CompactRep,
  CompactWorkout,
  ExerciseConfig,
  ExerciseRepsRecord,
  OAuthClientRecord,
  OAuthCodeRecord,
  PendingDeletes,
  SyncMeta,
  WorkoutConfig,
  X3AuthTokens,
} from './types.js';

const KEYS = {
  auth: 'x3:auth',
  syncMeta: 'x3:sync_meta',
  pendingDeletes: 'x3:sync:pending_deletes',
  exerciseConfigs: 'x3:exercise_configs',
  workoutConfigs: 'x3:workout_configs',
  workouts: 'x3:workouts',
  exercises: 'x3:exercises',
  exerciseReps: 'x3:exercise_reps',
  dataVersion: 'x3:data_version',
  oauthClientPrefix: 'x3:oauth:client:',
  oauthCodePrefix: 'x3:oauth:code:',
  oauthRefreshPrefix: 'x3:oauth:rt:',
  oauthRevocationEpoch: 'x3:oauth:revocation_epoch',
  rateLimitPrefix: 'x3:rl:',
  lockPrefix: 'x3:lock:',
} as const;

interface EncryptedBlob {
  enc: 'aes-256-gcm';
  iv: string;
  tag: string;
  data: string;
}

function deriveKeyFromSecret(secret: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(secret, 'utf-8'), 'x3-mcp:auth:v1', 'auth-tokens', 32)
  );
}

/**
 * Secrets that may have encrypted the X3 tokens at rest, primary first.
 *
 * X3_TOKEN_ENCRYPTION_KEY is a dedicated secret so that rotating MCP_API_KEY (e.g. to
 * cut off a leaked bearer key) no longer makes the stored X3 tokens undecryptable.
 * MCP_API_KEY / MCP_PASSPHRASE are kept as fallbacks because they encrypted the data
 * before X3_TOKEN_ENCRYPTION_KEY existed; anything they decrypt is re-encrypted with
 * the primary key on read.
 */
function encryptionSecrets(): string[] {
  const candidates = [
    process.env.X3_TOKEN_ENCRYPTION_KEY?.trim(),
    process.env.MCP_API_KEY?.trim(),
    process.env.MCP_PASSPHRASE?.trim(),
  ].filter((v): v is string => Boolean(v));
  return Array.from(new Set(candidates));
}

function primaryEncryptionKey(): Buffer | null {
  const [primary] = encryptionSecrets();
  return primary ? deriveKeyFromSecret(primary) : null;
}

function isEncryptedBlob(val: unknown): val is EncryptedBlob {
  return (
    Boolean(val) &&
    typeof val === 'object' &&
    (val as EncryptedBlob).enc === 'aes-256-gcm' &&
    typeof (val as EncryptedBlob).iv === 'string' &&
    typeof (val as EncryptedBlob).tag === 'string' &&
    typeof (val as EncryptedBlob).data === 'string'
  );
}

function encryptTokens(tokens: X3AuthTokens): X3AuthTokens | EncryptedBlob {
  const key = primaryEncryptionKey();
  if (!key) return tokens;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(tokens), 'utf-8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    enc: 'aes-256-gcm',
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    data: ciphertext.toString('base64url'),
  };
}

function tryDecrypt(blob: EncryptedBlob, key: Buffer): X3AuthTokens | null {
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(blob.iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(blob.tag, 'base64url'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(blob.data, 'base64url')),
      decipher.final(),
    ]).toString('utf-8');
    return JSON.parse(plaintext) as X3AuthTokens;
  } catch {
    return null;
  }
}

interface DecryptResult {
  tokens: X3AuthTokens | null;
  /** True when the record should be rewritten under the primary key (plaintext or an older key). */
  needsReencrypt: boolean;
}

function decryptTokens(raw: unknown): DecryptResult {
  if (!raw || typeof raw !== 'object') return { tokens: null, needsReencrypt: false };
  if (isEncryptedBlob(raw)) {
    const secrets = encryptionSecrets();
    for (let i = 0; i < secrets.length; i++) {
      const tokens = tryDecrypt(raw, deriveKeyFromSecret(secrets[i]));
      if (tokens) return { tokens, needsReencrypt: i > 0 };
    }
    // Never return null here: callers treat null as "no tokens yet" and would re-seed from
    // X3_ACCESS_TOKEN / X3_REFRESH_TOKEN, silently replacing the live (rotated) refresh token
    // with a stale one. Fail loudly so the key can be restored instead.
    throw new Error(
      'Stored X3 tokens could not be decrypted with X3_TOKEN_ENCRYPTION_KEY, MCP_API_KEY or MCP_PASSPHRASE. ' +
        'If you rotated one of these, restore its previous value (or set the previous value as ' +
        'X3_TOKEN_ENCRYPTION_KEY). Otherwise delete the x3:auth record to re-seed from X3_ACCESS_TOKEN / X3_REFRESH_TOKEN.'
    );
  }
  const candidate = raw as Partial<X3AuthTokens>;
  if (typeof candidate.accessToken === 'string') {
    return { tokens: candidate as X3AuthTokens, needsReencrypt: primaryEncryptionKey() !== null };
  }
  return { tokens: null, needsReencrypt: false };
}

export interface DataStore {
  readonly backend: 'upstash-redis' | 'local-file';
  getAuthTokens(): Promise<X3AuthTokens | null>;
  setAuthTokens(tokens: X3AuthTokens): Promise<void>;

  getSyncMeta(): Promise<SyncMeta>;
  setSyncMeta(meta: SyncMeta): Promise<void>;

  /** Deletes held back by the sync's mass-delete guard, awaiting the user's decision. */
  getPendingDeletes(): Promise<PendingDeletes>;
  setPendingDeletes(pending: PendingDeletes): Promise<void>;

  getExerciseConfigs(): Promise<Record<string, ExerciseConfig>>;
  upsertExerciseConfigs(items: ExerciseConfig[], deletes: string[]): Promise<void>;

  getWorkoutConfigs(): Promise<Record<string, WorkoutConfig>>;
  upsertWorkoutConfigs(items: WorkoutConfig[], deletes: string[]): Promise<void>;

  getWorkouts(): Promise<Record<string, CompactWorkout>>;
  upsertWorkouts(items: CompactWorkout[], deletes: string[]): Promise<void>;

  getExercises(): Promise<Record<string, CompactExercise>>;
  upsertExercises(items: CompactExercise[], deletes: string[]): Promise<void>;

  /**
   * Changes whenever workouts, exercises or their configs change (any upsert or delete),
   * so readers can reuse a cached dataset until it does. Read it before reading the data:
   * a write that lands in between then shows up as a newer version on the next call.
   */
  getDataVersion(): Promise<number>;

  getExerciseRepsByIds(ids: string[]): Promise<Record<string, CompactRep[]>>;
  upsertExerciseReps(items: ExerciseRepsRecord[], deletes: string[]): Promise<void>;

  getOAuthClient(clientId: string): Promise<OAuthClientRecord | null>;
  setOAuthClient(record: OAuthClientRecord, ttlSeconds?: number): Promise<void>;

  setOAuthCode(code: string, record: OAuthCodeRecord, ttlSeconds: number): Promise<void>;
  /** Atomically fetches and deletes an auth code, so concurrent redemptions cannot both succeed. */
  consumeOAuthCode(code: string): Promise<OAuthCodeRecord | null>;

  getRevocationEpoch(): Promise<number>;
  /** Invalidates every OAuth access and refresh token issued so far; returns the new epoch. */
  bumpRevocationEpoch(): Promise<number>;
  setRefreshTokenJti(jti: string, ttlSeconds: number): Promise<void>;
  /** Atomically deletes a refresh token jti; returns true only for the single caller that removed it. */
  consumeRefreshTokenJti(jti: string): Promise<boolean>;

  incrementRateLimit(bucket: string, windowSeconds: number): Promise<number>;
  /** Current count in a rate-limit bucket without incrementing it (0 when absent or expired). */
  getRateLimitCount(bucket: string): Promise<number>;

  /**
   * Best-effort mutual exclusion across concurrent serverless invocations.
   * Returns an owner token when acquired, or null if another holder has it.
   */
  tryAcquireLock(name: string, ttlMs: number): Promise<string | null>;
  /** Releases the lock only if `token` still owns it. */
  releaseLock(name: string, token: string): Promise<void>;
}

/**
 * Polls tryAcquireLock until acquired or waitMs elapses. Returns the owner token or null.
 */
export async function acquireLock(
  store: DataStore,
  name: string,
  ttlMs: number,
  waitMs = 0,
  pollMs = 200
): Promise<string | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const token = await store.tryAcquireLock(name, ttlMs);
    if (token) return token;
    if (Date.now() + pollMs > deadline) return null;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

// Write ARGV[2] only if the key still holds exactly ARGV[1] (compare-and-set).
const COMPARE_AND_SET_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then redis.call('set', KEYS[1], ARGV[2]) return 1 else return 0 end";

// INCR and EXPIRE in one step: if the function died between two separate calls the counter
// would never expire, which for a global lockout bucket means locked out forever. Also heals
// any existing key that somehow lost its TTL.
const INCR_WITH_TTL_LUA =
  "local n = redis.call('INCR', KEYS[1]) if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end return n";

const RELEASE_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

const DEFAULT_SYNC_META: SyncMeta = {
  hashes: {},
  cursors: {},
};

const DEFAULT_CLIENT_TTL_SEC = 30 * 24 * 60 * 60; // 30 days

function parseHashMap<T>(raw: Record<string, unknown> | null): Record<string, T> {
  if (!raw) return {};
  const result: Record<string, T> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') {
      try {
        result[k] = JSON.parse(v) as T;
      } catch {
        // skip corrupted record
      }
    } else if (v && typeof v === 'object') {
      result[k] = v as T;
    }
  }
  return result;
}

// Upstash rejects requests over 1 MB on its smaller plans; stay well under it.
const PIPELINE_MAX_BYTES = 512 * 1024;
const HSET_MAX_BYTES = 128 * 1024;

class UpstashStore implements DataStore {
  readonly backend = 'upstash-redis' as const;
  private redis: Redis;
  /** Same database without JSON deserialization, for byte-exact compare-and-set. */
  private rawRedis: Redis;

  constructor(url: string, token: string) {
    this.redis = new Redis({ url, token });
    this.rawRedis = new Redis({ url, token, automaticDeserialization: false });
  }

  async getAuthTokens(): Promise<X3AuthTokens | null> {
    const stored = await this.rawRedis.get<string>(KEYS.auth);
    if (stored === null || stored === undefined) return null;
    let parsed: unknown = stored;
    if (typeof stored === 'string') {
      try {
        parsed = JSON.parse(stored);
      } catch {
        parsed = null;
      }
    }
    const { tokens, needsReencrypt } = decryptTokens(parsed);
    // Upgrade a plaintext or older-key record to the primary key. Compare-and-set so that if a
    // concurrent token refresh has just written new tokens, these older ones never overwrite them.
    if (tokens && needsReencrypt && typeof stored === 'string') {
      await this.rawRedis
        .eval(COMPARE_AND_SET_LUA, [KEYS.auth], [stored, JSON.stringify(encryptTokens(tokens))])
        .catch(() => {});
    }
    return tokens;
  }

  async setAuthTokens(tokens: X3AuthTokens): Promise<void> {
    await this.redis.set(KEYS.auth, encryptTokens(tokens));
  }

  async getSyncMeta(): Promise<SyncMeta> {
    return (await this.redis.get<SyncMeta>(KEYS.syncMeta)) ?? { ...DEFAULT_SYNC_META };
  }

  async setSyncMeta(meta: SyncMeta): Promise<void> {
    await this.redis.set(KEYS.syncMeta, meta);
  }

  async getPendingDeletes(): Promise<PendingDeletes> {
    return (await this.redis.get<PendingDeletes>(KEYS.pendingDeletes)) ?? {};
  }

  async setPendingDeletes(pending: PendingDeletes): Promise<void> {
    await this.redis.set(KEYS.pendingDeletes, pending);
  }

  private async getHash<T>(key: string): Promise<Record<string, T>> {
    const raw = await this.redis.hgetall<Record<string, unknown>>(key);
    return parseHashMap<T>(raw);
  }

  /**
   * Writes and deletes hash fields in as few HTTP round trips as possible: one pipeline per
   * ~PIPELINE_MAX_BYTES of payload (Upstash caps request size), usually exactly one. With
   * `bumpVersion`, the data version is incremented in the last request, after the writes.
   */
  private async writeHash(
    key: string,
    fields: Array<[string, string]>,
    deletes: string[],
    bumpVersion: boolean
  ): Promise<void> {
    if (fields.length === 0 && deletes.length === 0) return;
    let pipe = this.redis.pipeline();
    let batch: Record<string, string> = {};
    let batchBytes = 0;
    let pipeBytes = 0;
    let queued = 0;
    const flushBatch = () => {
      if (Object.keys(batch).length === 0) return;
      pipe.hset(key, batch);
      queued += 1;
      batch = {};
      batchBytes = 0;
    };
    for (const [field, value] of fields) {
      const size = field.length + value.length;
      if (batchBytes > 0 && batchBytes + size > HSET_MAX_BYTES) flushBatch();
      if (pipeBytes > 0 && pipeBytes + size > PIPELINE_MAX_BYTES) {
        flushBatch();
        await pipe.exec();
        pipe = this.redis.pipeline();
        queued = 0;
        pipeBytes = 0;
      }
      batch[field] = value;
      batchBytes += size;
      pipeBytes += size;
    }
    flushBatch();
    if (deletes.length > 0) {
      pipe.hdel(key, ...deletes);
      queued += 1;
    }
    if (bumpVersion) {
      pipe.incr(KEYS.dataVersion);
      queued += 1;
    }
    if (queued > 0) await pipe.exec();
  }

  private upsertHash<T extends { id: string }>(key: string, items: T[], deletes: string[]): Promise<void> {
    return this.writeHash(
      key,
      items.map((item) => [item.id, JSON.stringify(item)]),
      deletes,
      true
    );
  }

  async getDataVersion(): Promise<number> {
    return Number((await this.redis.get<number>(KEYS.dataVersion)) ?? 0);
  }

  getExerciseConfigs() {
    return this.getHash<ExerciseConfig>(KEYS.exerciseConfigs);
  }
  upsertExerciseConfigs(items: ExerciseConfig[], deletes: string[]) {
    return this.upsertHash(KEYS.exerciseConfigs, items, deletes);
  }

  getWorkoutConfigs() {
    return this.getHash<WorkoutConfig>(KEYS.workoutConfigs);
  }
  upsertWorkoutConfigs(items: WorkoutConfig[], deletes: string[]) {
    return this.upsertHash(KEYS.workoutConfigs, items, deletes);
  }

  getWorkouts() {
    return this.getHash<CompactWorkout>(KEYS.workouts);
  }
  upsertWorkouts(items: CompactWorkout[], deletes: string[]) {
    return this.upsertHash(KEYS.workouts, items, deletes);
  }

  getExercises() {
    return this.getHash<CompactExercise>(KEYS.exercises);
  }
  upsertExercises(items: CompactExercise[], deletes: string[]) {
    return this.upsertHash(KEYS.exercises, items, deletes);
  }

  async getExerciseRepsByIds(ids: string[]): Promise<Record<string, CompactRep[]>> {
    if (ids.length === 0) return {};
    const raw = await this.redis.hmget<Record<string, unknown>>(KEYS.exerciseReps, ...ids);
    return parseHashMap<CompactRep[]>(raw);
  }

  upsertExerciseReps(items: ExerciseRepsRecord[], deletes: string[]) {
    // Reps aren't part of the cached dataset (they're read per workout), so no version bump.
    return this.writeHash(
      KEYS.exerciseReps,
      items.map((item) => [item.id, JSON.stringify(item.reps)]),
      deletes,
      false
    );
  }

  async getOAuthClient(clientId: string): Promise<OAuthClientRecord | null> {
    return (await this.redis.get<OAuthClientRecord>(`${KEYS.oauthClientPrefix}${clientId}`)) ?? null;
  }

  async setOAuthClient(record: OAuthClientRecord, ttlSeconds = DEFAULT_CLIENT_TTL_SEC): Promise<void> {
    await this.redis.set(`${KEYS.oauthClientPrefix}${record.clientId}`, record, { ex: ttlSeconds });
  }

  async setOAuthCode(code: string, record: OAuthCodeRecord, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${KEYS.oauthCodePrefix}${code}`, record, { ex: ttlSeconds });
  }

  async consumeOAuthCode(code: string): Promise<OAuthCodeRecord | null> {
    return (await this.redis.getdel<OAuthCodeRecord>(`${KEYS.oauthCodePrefix}${code}`)) ?? null;
  }

  async getRevocationEpoch(): Promise<number> {
    const val = await this.redis.get<number>(KEYS.oauthRevocationEpoch);
    return typeof val === 'number' && Number.isFinite(val) ? val : 0;
  }

  async bumpRevocationEpoch(): Promise<number> {
    return this.redis.incr(KEYS.oauthRevocationEpoch);
  }

  async setRefreshTokenJti(jti: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${KEYS.oauthRefreshPrefix}${jti}`, 1, { ex: ttlSeconds });
  }

  async consumeRefreshTokenJti(jti: string): Promise<boolean> {
    return (await this.redis.del(`${KEYS.oauthRefreshPrefix}${jti}`)) === 1;
  }


  async incrementRateLimit(bucket: string, windowSeconds: number): Promise<number> {
    const key = `${KEYS.rateLimitPrefix}${bucket}`;
    return Number(await this.redis.eval(INCR_WITH_TTL_LUA, [key], [String(windowSeconds)]));
  }

  async getRateLimitCount(bucket: string): Promise<number> {
    return Number((await this.redis.get(`${KEYS.rateLimitPrefix}${bucket}`)) ?? 0);
  }

  async tryAcquireLock(name: string, ttlMs: number): Promise<string | null> {
    const token = crypto.randomBytes(16).toString('hex');
    const ok = await this.redis.set(`${KEYS.lockPrefix}${name}`, token, { nx: true, px: ttlMs });
    return ok === 'OK' ? token : null;
  }

  async releaseLock(name: string, token: string): Promise<void> {
    await this.redis.eval(RELEASE_LOCK_LUA, [`${KEYS.lockPrefix}${name}`], [token]);
  }
}

interface LocalFileDb {
  auth: X3AuthTokens | EncryptedBlob | null;
  syncMeta: SyncMeta;
  pendingDeletes: PendingDeletes;
  exerciseConfigs: Record<string, ExerciseConfig>;
  workoutConfigs: Record<string, WorkoutConfig>;
  workouts: Record<string, CompactWorkout>;
  exercises: Record<string, CompactExercise>;
  exerciseReps: Record<string, CompactRep[]>;
  oauthClients: Record<string, OAuthClientRecord>;
  oauthCodes: Record<string, OAuthCodeRecord>;
  oauthRefreshJtis: Record<string, number>;
  revocationEpoch: number;
  dataVersion: number;
}

const EMPTY_LOCAL_DB: LocalFileDb = {
  auth: null,
  syncMeta: { hashes: {}, cursors: {} },
  pendingDeletes: {},
  exerciseConfigs: {},
  workoutConfigs: {},
  workouts: {},
  exercises: {},
  exerciseReps: {},
  oauthClients: {},
  oauthCodes: {},
  oauthRefreshJtis: {},
  revocationEpoch: 0,
  dataVersion: 0,
};

/**
 * Single-process JSON file store for local development and tests.
 *
 * Every operation runs through an in-process queue so concurrent read-modify-write
 * calls (e.g. the parallel exercise + reps upserts during sync) cannot interleave,
 * and writes go to a temp file that is atomically renamed into place so a reader
 * never observes a half-written file. A file that exists but fails to parse is an
 * error rather than an empty database, so corruption can never be "repaired" by
 * silently persisting an empty store over it. Not safe across multiple processes.
 */
export class LocalFileStore implements DataStore {
  readonly backend = 'local-file' as const;
  private filePath: string;
  private rateLimits = new Map<string, { count: number; expiresAt: number }>();
  private locks = new Map<string, { token: string; expiresAt: number }>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(filePath?: string) {
    this.filePath = filePath ?? path.resolve(process.cwd(), '.local-cache', 'x3-store.json');
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private async read(): Promise<LocalFileDb> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(EMPTY_LOCAL_DB);
      throw err;
    }
    try {
      return { ...structuredClone(EMPTY_LOCAL_DB), ...JSON.parse(raw) } as LocalFileDb;
    } catch {
      throw new Error(
        `Local store ${this.filePath} is corrupted (invalid JSON); refusing to overwrite it. Fix or delete the file.`
      );
    }
  }

  private async write(db: LocalFileDb): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(db, null, 2), { encoding: 'utf-8', mode: 0o600 });
    await fs.rename(tmp, this.filePath);
  }

  /** Reads the db; no write. */
  private view<T>(fn: (db: LocalFileDb) => T): Promise<T> {
    return this.exclusive(async () => fn(await this.read()));
  }

  /** Reads, mutates and writes the db as one serialized step. */
  private mutate<T>(fn: (db: LocalFileDb) => T): Promise<T> {
    return this.exclusive(async () => {
      const db = await this.read();
      const result = fn(db);
      await this.write(db);
      return result;
    });
  }

  getAuthTokens() {
    return this.exclusive(async () => {
      const db = await this.read();
      const { tokens, needsReencrypt } = decryptTokens(db.auth);
      if (tokens && needsReencrypt) {
        db.auth = encryptTokens(tokens);
        await this.write(db);
      }
      return tokens;
    });
  }
  async setAuthTokens(tokens: X3AuthTokens) {
    await this.mutate((db) => {
      db.auth = encryptTokens(tokens);
    });
  }

  getSyncMeta() {
    return this.view((db) => db.syncMeta);
  }
  getPendingDeletes() {
    return this.view((db) => db.pendingDeletes);
  }
  async setPendingDeletes(pending: PendingDeletes) {
    await this.mutate((db) => {
      db.pendingDeletes = pending;
    });
  }
  async setSyncMeta(meta: SyncMeta) {
    await this.mutate((db) => {
      db.syncMeta = meta;
    });
  }

  getExerciseConfigs() {
    return this.view((db) => db.exerciseConfigs);
  }
  async upsertExerciseConfigs(items: ExerciseConfig[], deletes: string[]) {
    await this.mutate((db) => {
      for (const item of items) db.exerciseConfigs[item.id] = item;
      for (const id of deletes) delete db.exerciseConfigs[id];
      if (items.length > 0 || deletes.length > 0) db.dataVersion += 1;
    });
  }

  getWorkoutConfigs() {
    return this.view((db) => db.workoutConfigs);
  }
  async upsertWorkoutConfigs(items: WorkoutConfig[], deletes: string[]) {
    await this.mutate((db) => {
      for (const item of items) db.workoutConfigs[item.id] = item;
      for (const id of deletes) delete db.workoutConfigs[id];
      if (items.length > 0 || deletes.length > 0) db.dataVersion += 1;
    });
  }

  getWorkouts() {
    return this.view((db) => db.workouts);
  }
  async upsertWorkouts(items: CompactWorkout[], deletes: string[]) {
    await this.mutate((db) => {
      for (const item of items) db.workouts[item.id] = item;
      for (const id of deletes) delete db.workouts[id];
      if (items.length > 0 || deletes.length > 0) db.dataVersion += 1;
    });
  }

  getExercises() {
    return this.view((db) => db.exercises);
  }
  async upsertExercises(items: CompactExercise[], deletes: string[]) {
    await this.mutate((db) => {
      for (const item of items) db.exercises[item.id] = item;
      for (const id of deletes) delete db.exercises[id];
      if (items.length > 0 || deletes.length > 0) db.dataVersion += 1;
    });
  }

  getDataVersion() {
    return this.view((db) => db.dataVersion);
  }

  getExerciseRepsByIds(ids: string[]) {
    return this.view((db) => {
      const out: Record<string, CompactRep[]> = {};
      for (const id of ids) {
        if (db.exerciseReps[id]) out[id] = db.exerciseReps[id];
      }
      return out;
    });
  }
  async upsertExerciseReps(items: ExerciseRepsRecord[], deletes: string[]) {
    await this.mutate((db) => {
      for (const item of items) db.exerciseReps[item.id] = item.reps;
      for (const id of deletes) delete db.exerciseReps[id];
    });
  }

  getOAuthClient(clientId: string) {
    return this.view((db) => db.oauthClients[clientId] ?? null);
  }
  async setOAuthClient(record: OAuthClientRecord) {
    await this.mutate((db) => {
      db.oauthClients[record.clientId] = record;
    });
  }

  async setOAuthCode(code: string, record: OAuthCodeRecord, _ttlSeconds: number) {
    await this.mutate((db) => {
      db.oauthCodes[code] = record;
    });
  }
  consumeOAuthCode(code: string) {
    return this.mutate((db) => {
      const rec = db.oauthCodes[code];
      delete db.oauthCodes[code];
      if (!rec || Date.now() > rec.expiresAt) return null;
      return rec;
    });
  }

  getRevocationEpoch() {
    return this.view((db) => db.revocationEpoch ?? 0);
  }
  bumpRevocationEpoch() {
    return this.mutate((db) => {
      db.revocationEpoch = (db.revocationEpoch ?? 0) + 1;
      return db.revocationEpoch;
    });
  }

  async setRefreshTokenJti(jti: string, ttlSeconds: number) {
    await this.mutate((db) => {
      db.oauthRefreshJtis[jti] = Date.now() + ttlSeconds * 1000;
    });
  }
  consumeRefreshTokenJti(jti: string) {
    return this.mutate((db) => {
      const exp = db.oauthRefreshJtis[jti];
      delete db.oauthRefreshJtis[jti];
      return Boolean(exp) && Date.now() <= exp;
    });
  }

  async incrementRateLimit(bucket: string, windowSeconds: number): Promise<number> {
    const now = Date.now();
    const entry = this.rateLimits.get(bucket);
    if (!entry || now >= entry.expiresAt) {
      this.rateLimits.set(bucket, { count: 1, expiresAt: now + windowSeconds * 1000 });
      return 1;
    }
    entry.count += 1;
    return entry.count;
  }

  async getRateLimitCount(bucket: string): Promise<number> {
    const entry = this.rateLimits.get(bucket);
    return entry && Date.now() < entry.expiresAt ? entry.count : 0;
  }

  async tryAcquireLock(name: string, ttlMs: number): Promise<string | null> {
    const now = Date.now();
    const held = this.locks.get(name);
    if (held && now < held.expiresAt) return null;
    const token = crypto.randomBytes(16).toString('hex');
    this.locks.set(name, { token, expiresAt: now + ttlMs });
    return token;
  }

  async releaseLock(name: string, token: string): Promise<void> {
    if (this.locks.get(name)?.token === token) this.locks.delete(name);
  }
}

let _store: DataStore | null = null;

export function setStoreForTesting(store: DataStore | null): void {
  _store = store;
}

export function getStore(): DataStore {
  if (_store) return _store;
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (redisUrl && redisToken) {
    _store = new UpstashStore(redisUrl, redisToken);
  } else {
    _store = new LocalFileStore();
  }
  return _store;
}
