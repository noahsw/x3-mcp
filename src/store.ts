import { Redis } from '@upstash/redis';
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
} as const;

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
  setOAuthClient(record: OAuthClientRecord): Promise<void>;

  getOAuthCode(code: string): Promise<OAuthCodeRecord | null>;
  setOAuthCode(code: string, record: OAuthCodeRecord, ttlSeconds: number): Promise<void>;
  deleteOAuthCode(code: string): Promise<void>;
}

const DEFAULT_SYNC_META: SyncMeta = {
  hashes: {},
  cursors: {},
};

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
    return (await this.redis.get<X3AuthTokens>(KEYS.auth)) ?? null;
  }

  async setAuthTokens(tokens: X3AuthTokens): Promise<void> {
    await this.redis.set(KEYS.auth, tokens);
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
      // Chunk writes to stay well under Upstash REST request size limits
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
    const parsed = parseHashMap<CompactRep[]>(raw);
    return parsed;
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

  async setOAuthClient(record: OAuthClientRecord): Promise<void> {
    await this.redis.set(`${KEYS.oauthClientPrefix}${record.clientId}`, record);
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
}

interface LocalFileDb {
  auth: X3AuthTokens | null;
  syncMeta: SyncMeta;
  exerciseConfigs: Record<string, ExerciseConfig>;
  workoutConfigs: Record<string, WorkoutConfig>;
  workouts: Record<string, CompactWorkout>;
  exercises: Record<string, CompactExercise>;
  exerciseReps: Record<string, CompactRep[]>;
  oauthClients: Record<string, OAuthClientRecord>;
  oauthCodes: Record<string, OAuthCodeRecord>;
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
};

class LocalFileStore implements DataStore {
  readonly backend = 'local-file' as const;
  private filePath: string;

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
    await fs.writeFile(this.filePath, JSON.stringify(db, null, 2), 'utf-8');
  }

  async getAuthTokens() {
    return (await this.read()).auth;
  }
  async setAuthTokens(tokens: X3AuthTokens) {
    const db = await this.read();
    db.auth = tokens;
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
}

let _store: DataStore | null = null;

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
