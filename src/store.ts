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
  SyncMeta,
  WorkoutConfig,
  X3AuthTokens,
} from './types.js';

const KEYS = {
  auth: 'x3:auth',
  syncMeta: 'x3:sync_meta',
  exerciseConfigs: 'x3:exercise_configs',
  workoutConfigs: 'x3:workout_configs',
  workouts: 'x3:workouts',
  exercises: 'x3:exercises',
  exerciseReps: 'x3:exercise_reps',
  oauthClientPrefix: 'x3:oauth:client:',
  oauthCodePrefix: 'x3:oauth:code:',
  oauthRefreshPrefix: 'x3:oauth:rt:',
  oauthRevocationEpoch: 'x3:oauth:revocation_epoch',
  rateLimitPrefix: 'x3:rl:',
} as const;

interface EncryptedBlob {
  enc: 'aes-256-gcm';
  iv: string;
  tag: string;
  data: string;
}

function deriveAuthEncryptionKey(): Buffer | null {
  const secret = process.env.MCP_API_KEY?.trim() || process.env.MCP_PASSPHRASE?.trim();
  if (!secret) return null;
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(secret, 'utf-8'), 'x3-mcp:auth:v1', 'auth-tokens', 32)
  );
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
  const key = deriveAuthEncryptionKey();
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

function decryptTokens(raw: unknown): { tokens: X3AuthTokens | null; wasPlaintext: boolean } {
  if (!raw || typeof raw !== 'object') return { tokens: null, wasPlaintext: false };
  if (isEncryptedBlob(raw)) {
    const key = deriveAuthEncryptionKey();
    if (!key) return { tokens: null, wasPlaintext: false };
    try {
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(raw.iv, 'base64url')
      );
      decipher.setAuthTag(Buffer.from(raw.tag, 'base64url'));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(raw.data, 'base64url')),
        decipher.final(),
      ]).toString('utf-8');
      return { tokens: JSON.parse(plaintext) as X3AuthTokens, wasPlaintext: false };
    } catch {
      return { tokens: null, wasPlaintext: false };
    }
  }
  const candidate = raw as Partial<X3AuthTokens>;
  if (typeof candidate.accessToken === 'string') {
    return { tokens: candidate as X3AuthTokens, wasPlaintext: true };
  }
  return { tokens: null, wasPlaintext: false };
}

export interface DataStore {
  readonly backend: 'upstash-redis' | 'local-file';
  getAuthTokens(): Promise<X3AuthTokens | null>;
  setAuthTokens(tokens: X3AuthTokens): Promise<void>;

  getSyncMeta(): Promise<SyncMeta>;
  setSyncMeta(meta: SyncMeta): Promise<void>;

  getExerciseConfigs(): Promise<Record<string, ExerciseConfig>>;
  upsertExerciseConfigs(items: ExerciseConfig[], deletes: string[]): Promise<void>;

  getWorkoutConfigs(): Promise<Record<string, WorkoutConfig>>;
  upsertWorkoutConfigs(items: WorkoutConfig[], deletes: string[]): Promise<void>;

  getWorkouts(): Promise<Record<string, CompactWorkout>>;
  upsertWorkouts(items: CompactWorkout[], deletes: string[]): Promise<void>;

  getExercises(): Promise<Record<string, CompactExercise>>;
  upsertExercises(items: CompactExercise[], deletes: string[]): Promise<void>;

  getExerciseRepsByIds(ids: string[]): Promise<Record<string, CompactRep[]>>;
  upsertExerciseReps(items: ExerciseRepsRecord[], deletes: string[]): Promise<void>;

  getOAuthClient(clientId: string): Promise<OAuthClientRecord | null>;
  setOAuthClient(record: OAuthClientRecord, ttlSeconds?: number): Promise<void>;

  getOAuthCode(code: string): Promise<OAuthCodeRecord | null>;
  setOAuthCode(code: string, record: OAuthCodeRecord, ttlSeconds: number): Promise<void>;
  deleteOAuthCode(code: string): Promise<void>;

  getRevocationEpoch(): Promise<number>;
  hasRefreshTokenJti(jti: string): Promise<boolean>;
  setRefreshTokenJti(jti: string, ttlSeconds: number): Promise<void>;
  deleteRefreshTokenJti(jti: string): Promise<void>;

  incrementRateLimit(bucket: string, windowSeconds: number): Promise<number>;
}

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

class UpstashStore implements DataStore {
  readonly backend = 'upstash-redis' as const;
  private redis: Redis;

  constructor(url: string, token: string) {
    this.redis = new Redis({ url, token });
  }

  async getAuthTokens(): Promise<X3AuthTokens | null> {
    const raw = await this.redis.get<unknown>(KEYS.auth);
    const { tokens, wasPlaintext } = decryptTokens(raw);
    // Seamlessly upgrade legacy plaintext auth record in Redis to AES-256-GCM
    if (tokens && wasPlaintext && deriveAuthEncryptionKey()) {
      await this.setAuthTokens(tokens).catch(() => {});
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

  private async getHash<T>(key: string): Promise<Record<string, T>> {
    const raw = await this.redis.hgetall<Record<string, unknown>>(key);
    return parseHashMap<T>(raw);
  }

  private async upsertHash<T extends { id: string }>(
    key: string,
    items: T[],
    deletes: string[]
  ): Promise<void> {
    if (items.length > 0) {
      const chunkSize = 25;
      for (let i = 0; i < items.length; i += chunkSize) {
        const chunk = items.slice(i, i + chunkSize);
        const payload: Record<string, string> = {};
        for (const item of chunk) {
          payload[item.id] = JSON.stringify(item);
        }
        await this.redis.hset(key, payload);
      }
    }
    if (deletes.length > 0) {
      await this.redis.hdel(key, ...deletes);
    }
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

  async upsertExerciseReps(items: ExerciseRepsRecord[], deletes: string[]) {
    if (items.length > 0) {
      const chunkSize = 20;
      for (let i = 0; i < items.length; i += chunkSize) {
        const chunk = items.slice(i, i + chunkSize);
        const payload: Record<string, string> = {};
        for (const item of chunk) {
          payload[item.id] = JSON.stringify(item.reps);
        }
        await this.redis.hset(KEYS.exerciseReps, payload);
      }
    }
    if (deletes.length > 0) {
      await this.redis.hdel(KEYS.exerciseReps, ...deletes);
    }
  }

  async getOAuthClient(clientId: string): Promise<OAuthClientRecord | null> {
    return (await this.redis.get<OAuthClientRecord>(`${KEYS.oauthClientPrefix}${clientId}`)) ?? null;
  }

  async setOAuthClient(record: OAuthClientRecord, ttlSeconds = DEFAULT_CLIENT_TTL_SEC): Promise<void> {
    await this.redis.set(`${KEYS.oauthClientPrefix}${record.clientId}`, record, { ex: ttlSeconds });
  }

  async getOAuthCode(code: string): Promise<OAuthCodeRecord | null> {
    return (await this.redis.get<OAuthCodeRecord>(`${KEYS.oauthCodePrefix}${code}`)) ?? null;
  }

  async setOAuthCode(code: string, record: OAuthCodeRecord, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${KEYS.oauthCodePrefix}${code}`, record, { ex: ttlSeconds });
  }

  async deleteOAuthCode(code: string): Promise<void> {
    await this.redis.del(`${KEYS.oauthCodePrefix}${code}`);
  }

  async getRevocationEpoch(): Promise<number> {
    const val = await this.redis.get<number>(KEYS.oauthRevocationEpoch);
    return typeof val === 'number' && Number.isFinite(val) ? val : 0;
  }

  async hasRefreshTokenJti(jti: string): Promise<boolean> {
    const val = await this.redis.get<unknown>(`${KEYS.oauthRefreshPrefix}${jti}`);
    return val !== null && val !== undefined;
  }

  async setRefreshTokenJti(jti: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${KEYS.oauthRefreshPrefix}${jti}`, 1, { ex: ttlSeconds });
  }

  async deleteRefreshTokenJti(jti: string): Promise<void> {
    await this.redis.del(`${KEYS.oauthRefreshPrefix}${jti}`);
  }

  async incrementRateLimit(bucket: string, windowSeconds: number): Promise<number> {
    const key = `${KEYS.rateLimitPrefix}${bucket}`;
    const count = await this.redis.incr(key);
    if (count === 1) {
      await this.redis.expire(key, windowSeconds);
    }
    return count;
  }
}

interface LocalFileDb {
  auth: X3AuthTokens | EncryptedBlob | null;
  syncMeta: SyncMeta;
  exerciseConfigs: Record<string, ExerciseConfig>;
  workoutConfigs: Record<string, WorkoutConfig>;
  workouts: Record<string, CompactWorkout>;
  exercises: Record<string, CompactExercise>;
  exerciseReps: Record<string, CompactRep[]>;
  oauthClients: Record<string, OAuthClientRecord>;
  oauthCodes: Record<string, OAuthCodeRecord>;
  oauthRefreshJtis: Record<string, number>;
  revocationEpoch: number;
}

const EMPTY_LOCAL_DB: LocalFileDb = {
  auth: null,
  syncMeta: { hashes: {}, cursors: {} },
  exerciseConfigs: {},
  workoutConfigs: {},
  workouts: {},
  exercises: {},
  exerciseReps: {},
  oauthClients: {},
  oauthCodes: {},
  oauthRefreshJtis: {},
  revocationEpoch: 0,
};

export class LocalFileStore implements DataStore {
  readonly backend = 'local-file' as const;
  private filePath: string;
  private rateLimits = new Map<string, { count: number; expiresAt: number }>();

  constructor(filePath?: string) {
    this.filePath = filePath ?? path.resolve(process.cwd(), '.local-cache', 'x3-store.json');
  }

  private async read(): Promise<LocalFileDb> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf-8');
      return { ...structuredClone(EMPTY_LOCAL_DB), ...JSON.parse(raw) } as LocalFileDb;
    } catch {
      return structuredClone(EMPTY_LOCAL_DB);
    }
  }

  private async write(db: LocalFileDb): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(this.filePath, JSON.stringify(db, null, 2), { encoding: 'utf-8', mode: 0o600 });
  }

  async getAuthTokens() {
    const db = await this.read();
    const { tokens, wasPlaintext } = decryptTokens(db.auth);
    if (tokens && wasPlaintext && deriveAuthEncryptionKey()) {
      await this.setAuthTokens(tokens);
    }
    return tokens;
  }
  async setAuthTokens(tokens: X3AuthTokens) {
    const db = await this.read();
    db.auth = encryptTokens(tokens);
    await this.write(db);
  }

  async getSyncMeta() {
    return (await this.read()).syncMeta;
  }
  async setSyncMeta(meta: SyncMeta) {
    const db = await this.read();
    db.syncMeta = meta;
    await this.write(db);
  }

  async getExerciseConfigs() {
    return (await this.read()).exerciseConfigs;
  }
  async upsertExerciseConfigs(items: ExerciseConfig[], deletes: string[]) {
    const db = await this.read();
    for (const item of items) db.exerciseConfigs[item.id] = item;
    for (const id of deletes) delete db.exerciseConfigs[id];
    await this.write(db);
  }

  async getWorkoutConfigs() {
    return (await this.read()).workoutConfigs;
  }
  async upsertWorkoutConfigs(items: WorkoutConfig[], deletes: string[]) {
    const db = await this.read();
    for (const item of items) db.workoutConfigs[item.id] = item;
    for (const id of deletes) delete db.workoutConfigs[id];
    await this.write(db);
  }

  async getWorkouts() {
    return (await this.read()).workouts;
  }
  async upsertWorkouts(items: CompactWorkout[], deletes: string[]) {
    const db = await this.read();
    for (const item of items) db.workouts[item.id] = item;
    for (const id of deletes) delete db.workouts[id];
    await this.write(db);
  }

  async getExercises() {
    return (await this.read()).exercises;
  }
  async upsertExercises(items: CompactExercise[], deletes: string[]) {
    const db = await this.read();
    for (const item of items) db.exercises[item.id] = item;
    for (const id of deletes) delete db.exercises[id];
    await this.write(db);
  }

  async getExerciseRepsByIds(ids: string[]) {
    const db = await this.read();
    const out: Record<string, CompactRep[]> = {};
    for (const id of ids) {
      if (db.exerciseReps[id]) out[id] = db.exerciseReps[id];
    }
    return out;
  }
  async upsertExerciseReps(items: ExerciseRepsRecord[], deletes: string[]) {
    const db = await this.read();
    for (const item of items) db.exerciseReps[item.id] = item.reps;
    for (const id of deletes) delete db.exerciseReps[id];
    await this.write(db);
  }

  async getOAuthClient(clientId: string) {
    return (await this.read()).oauthClients[clientId] ?? null;
  }
  async setOAuthClient(record: OAuthClientRecord) {
    const db = await this.read();
    db.oauthClients[record.clientId] = record;
    await this.write(db);
  }

  async getOAuthCode(code: string) {
    const db = await this.read();
    const rec = db.oauthCodes[code];
    if (!rec) return null;
    if (Date.now() > rec.expiresAt) {
      delete db.oauthCodes[code];
      await this.write(db);
      return null;
    }
    return rec;
  }
  async setOAuthCode(code: string, record: OAuthCodeRecord, _ttlSeconds: number) {
    const db = await this.read();
    db.oauthCodes[code] = record;
    await this.write(db);
  }
  async deleteOAuthCode(code: string) {
    const db = await this.read();
    delete db.oauthCodes[code];
    await this.write(db);
  }

  async getRevocationEpoch() {
    return (await this.read()).revocationEpoch ?? 0;
  }

  async hasRefreshTokenJti(jti: string) {
    const db = await this.read();
    const exp = db.oauthRefreshJtis[jti];
    if (!exp) return false;
    if (Date.now() > exp) {
      delete db.oauthRefreshJtis[jti];
      await this.write(db);
      return false;
    }
    return true;
  }

  async setRefreshTokenJti(jti: string, ttlSeconds: number) {
    const db = await this.read();
    db.oauthRefreshJtis[jti] = Date.now() + ttlSeconds * 1000;
    await this.write(db);
  }

  async deleteRefreshTokenJti(jti: string) {
    const db = await this.read();
    delete db.oauthRefreshJtis[jti];
    await this.write(db);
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
