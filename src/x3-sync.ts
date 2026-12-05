import { metric } from '@vercel/functions';
import { getStore } from './store.js';
import type {
  BandEntry,
  CompactExercise,
  CompactRep,
  CompactWorkout,
  ExerciseConfig,
  ExerciseRepsRecord,
  HeartRateSummary,
  SyncCursor,
  SyncHashes,
  SyncTable,
  WorkoutConfig,
} from './types.js';
import { getValidX3AccessToken } from './x3-auth.js';

const SYNC_BASE_URL = 'https://sync.jbcapp.com';
const DEFAULT_CURSOR: SyncCursor = {
  date: '2020-01-01T00:00:00.000Z',
  id: '00000000-0000-0000-0000-000000000000',
};
const SYNC_TABLES: SyncTable[] = ['exerciseConfig', 'workoutConfig', 'workout', 'exercise'];
const AUTO_CHECK_COOLDOWN_MS = 2 * 60 * 1000; // 2 minutes

interface RawChange {
  id: string;
  table: string;
  action: 'update' | 'delete' | string;
  data: string;
}

interface GetChangesResponse {
  remaining: number;
  latestDate: string;
  latestId: string;
  changes: RawChange[];
}

async function x3Fetch<T>(path: string, body?: unknown): Promise<T> {
  const attempt = async (forceRefresh: boolean): Promise<Response> => {
    const token = await getValidX3AccessToken(forceRefresh);
    return fetch(`${SYNC_BASE_URL}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: '*/*',
        'User-Agent': 'X3F/252 CFNetwork/3896.200.61 Darwin/27.2.0',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  };

  let res = await attempt(false);
  if (res.status === 401) {
    res = await attempt(true);
  }
  if (!res.ok) {
    const text = await res.text();
    console.error(`X3 sync ${path} failed (${res.status}): ${text.slice(0, 300)}`);
    throw new Error(`Upstream X3 sync request failed (HTTP ${res.status})`);
  }
  return (await res.json()) as T;
}

function round(n: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(n * factor) / factor;
}

function parseHeartRate(raw: unknown): HeartRateSummary | undefined {
  if (!raw) return undefined;
  try {
    const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as {
      timedData?: number[];
    };
    const vals = (parsed.timedData ?? []).filter((v) => typeof v === 'number' && v > 0);
    if (vals.length === 0) return undefined;
    const sum = vals.reduce((a, b) => a + b, 0);
    return {
      avg: round(sum / vals.length, 1),
      min: Math.min(...vals),
      max: Math.max(...vals),
      samples: vals.length,
    };
  } catch {
    return undefined;
  }
}

function formatBandLabel(type: string, bands: BandEntry[]): string {
  const typePrefix =
    type === 'paraforce' ? 'ParaForce' : type === 'original' ? 'Original' : type || 'Unknown';
  if (!bands || bands.length === 0) return typePrefix;
  const parts = bands.map((b) => {
    const name = b.band.replace(/_/g, ' ');
    return b.count > 1 ? `${b.count}x ${name}` : name;
  });
  return `${typePrefix}: ${parts.join(' + ')}`;
}

function toCompactExerciseConfig(raw: Record<string, unknown>): ExerciseConfig {
  return {
    id: String(raw.id),
    name: String(raw.name ?? raw.id),
    isDefault: Boolean(raw.isDefault),
    createdAt: raw.created_at ? String(raw.created_at) : undefined,
    updatedAt: raw.updated_at ? String(raw.updated_at) : undefined,
  };
}

function toCompactWorkoutConfig(raw: Record<string, unknown>): WorkoutConfig {
  return {
    id: String(raw.id),
    name: String(raw.name ?? raw.id),
    isDefault: Boolean(raw.isDefault),
    exerciseConfigIds: Array.isArray(raw.exerciseConfigIds)
      ? raw.exerciseConfigIds.map(String)
      : [],
    createdAt: raw.created_at ? String(raw.created_at) : undefined,
    updatedAt: raw.updated_at ? String(raw.updated_at) : undefined,
  };
}

function toCompactWorkout(raw: Record<string, unknown>): CompactWorkout {
  const createdAt = String(raw.created_at ?? raw.updated_at ?? '');
  return {
    id: String(raw.id),
    createdAt,
    updatedAt: String(raw.updated_at ?? createdAt),
    date: createdAt.slice(0, 10),
    workoutConfigId: String(raw.workoutConfigId ?? ''),
    activeDurationSec: round(Number(raw.duration ?? 0) / 1000, 1),
    totalDurationSec: round(Number(raw.totalDuration ?? 0) / 1000, 1),
    heartRate: parseHeartRate(raw.heartRateData),
    note: typeof raw.note === 'string' ? raw.note : '',
    exerciseIds: Array.isArray(raw.exerciseIds) ? raw.exerciseIds.map(String) : [],
    appVersion: raw.appVersion ? String(raw.appVersion) : undefined,
  };
}

function toCompactExerciseWithReps(raw: Record<string, unknown>): {
  exercise: CompactExercise;
  repsRecord: ExerciseRepsRecord;
} {
  const createdAt = String(raw.created_at ?? raw.updated_at ?? '');
  const bandObj = (raw.band ?? {}) as { type?: string; bands?: BandEntry[] };
  const bandType = String(bandObj.type ?? 'unknown');
  const bands: BandEntry[] = Array.isArray(bandObj.bands)
    ? bandObj.bands.map((b) => ({
        band: String(b.band ?? 'unknown'),
        count: Number(b.count ?? 1),
      }))
    : [];

  const rawReps = Array.isArray(raw.repetitions) ? raw.repetitions : [];
  const reps: CompactRep[] = rawReps.map((r: Record<string, unknown>, idx: number) => ({
    rep: idx + 1,
    peakForce: Number(r.peakForce ?? 0),
    score: round(Number(r.score ?? 0), 2),
    durationSec: round(Number(r.duration ?? 0) / 1000, 2),
    apexIndex: typeof r.apexIndex === 'number' ? r.apexIndex : undefined,
  }));

  const totalForceScore = round(
    reps.reduce((acc, r) => acc + r.score, 0),
    2
  );
  const peakForce = reps.length > 0 ? Math.max(...reps.map((r) => r.peakForce)) : 0;
  const avgPeakForce =
    reps.length > 0 ? round(reps.reduce((a, r) => a + r.peakForce, 0) / reps.length, 1) : 0;
  const avgRepDurationSec =
    reps.length > 0 ? round(reps.reduce((a, r) => a + r.durationSec, 0) / reps.length, 2) : 0;

  const repCountOverride =
    typeof raw.repCountOverride === 'number' ? raw.repCountOverride : null;

  const id = String(raw.id);
  return {
    exercise: {
      id,
      workoutId: String(raw.workoutId ?? ''),
      exerciseConfigId: String(raw.exerciseConfigId ?? ''),
      createdAt,
      updatedAt: String(raw.updated_at ?? createdAt),
      date: createdAt.slice(0, 10),
      bandType,
      bands,
      bandLabel: formatBandLabel(bandType, bands),
      durationSec: round(Number(raw.duration ?? 0) / 1000, 1),
      repCount: repCountOverride ?? reps.length,
      recordedRepCount: reps.length,
      repCountOverride,
      totalForceScore,
      peakForce,
      avgPeakForce,
      avgRepDurationSec,
      isInaccurate: Boolean(raw.isInaccurate),
      note: typeof raw.note === 'string' ? raw.note : '',
    },
    repsRecord: { id, reps },
  };
}

export interface SyncResult {
  synced: boolean;
  complete: boolean;
  upserted: Record<SyncTable, number>;
  deleted: Record<SyncTable, number>;
  pagesFetched: number;
  remainingByTable: Partial<Record<SyncTable, number>>;
  durationMs: number;
}

export interface SyncOptions {
  /** Force re-checking/syncing even if hashes match or cooldown hasn't elapsed */
  forceFullResync?: boolean;
  /** Maximum wall-clock ms to spend syncing before saving progress and returning */
  timeBudgetMs?: number;
  /** Page size passed to /get-changes */
  pageLimit?: number;
}

export async function syncWithX3(options: SyncOptions = {}): Promise<SyncResult> {
  const startedAt = performance.now();
  const store = getStore();
  const timeBudgetMs = options.timeBudgetMs ?? 45_000;
  const pageLimit = options.pageLimit ?? 50;

  const upserted: Record<SyncTable, number> = {
    exerciseConfig: 0,
    workoutConfig: 0,
    workout: 0,
    exercise: 0,
  };
  const deleted: Record<SyncTable, number> = {
    exerciseConfig: 0,
    workoutConfig: 0,
    workout: 0,
    exercise: 0,
  };
  const remainingByTable: Partial<Record<SyncTable, number>> = {};
  let pagesFetched = 0;

  try {
    const meta = await store.getSyncMeta();
    const remoteHashes = await x3Fetch<SyncHashes>('/get-hashes-v2');
    const nowIso = new Date().toISOString();

    if (options.forceFullResync) {
      meta.hashes = {};
      meta.cursors = {};
    }

    const tablesToSync = SYNC_TABLES.filter(
      (t) => options.forceFullResync || meta.hashes[t] !== remoteHashes[t]
    );

    if (tablesToSync.length === 0) {
      meta.lastCheckedAt = nowIso;
      await store.setSyncMeta(meta);
      const durationMs = Math.round(performance.now() - startedAt);
      metric('x3.sync.completed', 1, { outcome: 'noop' });
      metric('x3.sync.duration_ms', durationMs);
      return {
        synced: false,
        complete: true,
        upserted,
        deleted,
        pagesFetched: 0,
        remainingByTable,
        durationMs,
      };
    }

    let complete = true;

    for (const table of tablesToSync) {
      let cursor: SyncCursor = meta.cursors[table] ?? { ...DEFAULT_CURSOR };
      let tableFinished = false;

      while (!tableFinished) {
        if (performance.now() - startedAt >= timeBudgetMs) {
          complete = false;
          break;
        }

        const page = await x3Fetch<GetChangesResponse>('/get-changes', {
          table,
          date: cursor.date,
          id: cursor.id,
          limit: pageLimit,
        });
        pagesFetched += 1;

        const deletes: string[] = [];
        const rawUpdates: Record<string, unknown>[] = [];

        for (const change of page.changes ?? []) {
          if (change.action === 'delete') {
            deletes.push(change.id);
          } else {
            try {
              const parsed = JSON.parse(change.data) as Record<string, unknown>;
              if (!parsed.id) parsed.id = change.id;
              rawUpdates.push(parsed);
            } catch {
              // ignore malformed record
            }
          }
        }

        if (table === 'exerciseConfig') {
          await store.upsertExerciseConfigs(rawUpdates.map(toCompactExerciseConfig), deletes);
        } else if (table === 'workoutConfig') {
          await store.upsertWorkoutConfigs(rawUpdates.map(toCompactWorkoutConfig), deletes);
        } else if (table === 'workout') {
          await store.upsertWorkouts(rawUpdates.map(toCompactWorkout), deletes);
        } else if (table === 'exercise') {
          const converted = rawUpdates.map(toCompactExerciseWithReps);
          await Promise.all([
            store.upsertExercises(
              converted.map((x) => x.exercise),
              deletes
            ),
            store.upsertExerciseReps(
              converted.map((x) => x.repsRecord),
              deletes
            ),
          ]);
        }

        upserted[table] += rawUpdates.length;
        deleted[table] += deletes.length;

        const nextCursor: SyncCursor = {
          date: page.latestDate || cursor.date,
          id: page.latestId || cursor.id,
        };

        const cursorStuck =
          nextCursor.date === cursor.date && nextCursor.id === cursor.id && page.remaining > 0;

        cursor = nextCursor;
        meta.cursors[table] = cursor;

        if ((page.remaining ?? 0) <= 0 || cursorStuck) {
          tableFinished = true;
          meta.hashes[table] = remoteHashes[table];
          remainingByTable[table] = 0;
        } else {
          remainingByTable[table] = page.remaining;
        }

        // Persist checkpoint after each page so partial backfills never lose work
        meta.lastCheckedAt = new Date().toISOString();
        meta.lastSyncedAt = meta.lastCheckedAt;
        await store.setSyncMeta(meta);
      }

      if (!complete) break;
    }

    const durationMs = Math.round(performance.now() - startedAt);
    metric('x3.sync.completed', 1, { outcome: complete ? 'success' : 'partial' });
    metric('x3.sync.duration_ms', durationMs);

    return {
      synced: true,
      complete,
      upserted,
      deleted,
      pagesFetched,
      remainingByTable,
      durationMs,
    };
  } catch (err) {
    metric('x3.sync.completed', 1, { outcome: 'error' });
    metric('x3.sync.duration_ms', Math.round(performance.now() - startedAt));
    throw err;
  }
}

/**
 * Ensures cached data is reasonably fresh without hammering sync.jbcapp.com
 * on rapid multi-tool turns. If the cache is empty, triggers an initial sync.
 */
export async function ensureFreshData(): Promise<{
  synced: boolean;
  complete: boolean;
  error?: string;
}> {
  const store = getStore();
  const meta = await store.getSyncMeta();
  const lastCheckedMs = meta.lastCheckedAt ? Date.parse(meta.lastCheckedAt) : 0;
  const hasAnyData = Boolean(meta.hashes.workout || meta.cursors.workout);

  if (hasAnyData && Date.now() - lastCheckedMs < AUTO_CHECK_COOLDOWN_MS) {
    return { synced: false, complete: true };
  }

  try {
    const res = await syncWithX3({ timeBudgetMs: 12_000 });
    return { synced: res.synced, complete: res.complete };
  } catch (err) {
    // If we already have cached workouts, serve them gracefully and surface the warning
    if (hasAnyData) {
      return {
        synced: false,
        complete: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    throw err;
  }
}
