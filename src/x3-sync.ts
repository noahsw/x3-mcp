import { metric, waitUntil } from '@vercel/functions';
import { acquireLock, getStore } from './store.js';
import type {
  PendingDeletes,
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
import { getValidX3AccessToken, x3UserAgent } from './x3-auth.js';

const SYNC_BASE_URL = 'https://sync.jbcapp.com';
const DEFAULT_CURSOR: SyncCursor = {
  date: '2020-01-01T00:00:00.000Z',
  id: '00000000-0000-0000-0000-000000000000',
};
const SYNC_TABLES: SyncTable[] = ['exerciseConfig', 'workoutConfig', 'workout', 'exercise'];
const AUTO_CHECK_COOLDOWN_MS = 2 * 60 * 1000; // 2 minutes
const FETCH_TIMEOUT_MS = 10_000;
// Don't start a page with less budget left than this: it would likely be cut off and wasted.
const MIN_PAGE_BUDGET_MS = 1_500;
// How long a tool call waits for X3 to say whether anything changed (the hash check, plus a
// token refresh at most) before answering from the cache and syncing in the background.
const FRESHNESS_WAIT_MS = 2_500;
// Hard limit for the sync a tool call kicks off. When the hash check shows new data the call
// waits for the sync (so e.g. yesterday's workout is in the answer), but never past this.
const AUTO_SYNC_BUDGET_MS = 12_000;
const SYNC_LOCK_NAME = 'x3-sync';
const MAX_EXISTING_DELETES_PER_SYNC: Record<SyncTable, number> = {
  exerciseConfig: 5,
  workoutConfig: 5,
  workout: 3,
  exercise: 15,
};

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

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length >= 8;
}

function validateRemoteHashes(raw: unknown): SyncHashes {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Upstream X3 sync returned invalid hashes payload');
  }
  const h = raw as Record<string, unknown>;
  if (!isNonEmptyString(h.workout) || !isNonEmptyString(h.exercise)) {
    throw new Error('Upstream X3 sync hashes missing workout/exercise hashes — refusing to sync');
  }
  return h as SyncHashes;
}

function validateChangesPage(raw: unknown): GetChangesResponse {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as GetChangesResponse).changes)) {
    throw new Error('Upstream X3 sync returned malformed changes page — preserving local cache');
  }
  return raw as GetChangesResponse;
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

async function x3Fetch<T>(
  path: string,
  body?: unknown,
  fetchImpl: FetchLike = fetch,
  timeoutMs = FETCH_TIMEOUT_MS
): Promise<T> {
  const send = (token: string): Promise<Response> =>
    fetchImpl(`${SYNC_BASE_URL}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: '*/*',
        'User-Agent': x3UserAgent(),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))), // must be a whole number of ms
    });

  let token = await getValidX3AccessToken({ fetchImpl });
  let res = await send(token);
  if (res.status === 401) {
    // Only refresh if nobody else has replaced the rejected token in the meantime.
    token = await getValidX3AccessToken({ rejectedToken: token, fetchImpl });
    res = await send(token);
  }
  if (!res.ok) {
    const text = await res.text();
    console.error(`X3 sync ${path} failed (${res.status}): ${text.slice(0, 300)}`);
    const hint =
      res.status === 400 || res.status === 403 || res.status === 404 || res.status === 410
        ? ' The private X3 API may have changed after an app update; see "X3 API changes" in the README.'
        : '';
    throw new Error(`Upstream X3 sync request failed (HTTP ${res.status}).${hint}`);
  }
  return (await res.json()) as T;
}

function round(n: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(n * factor) / factor;
}

export function parseHeartRate(raw: unknown): HeartRateSummary | undefined {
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

export function formatBandLabel(type: string, bands: BandEntry[]): string {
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

export function toCompactWorkout(raw: Record<string, unknown>): CompactWorkout {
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

function parseRepValues(raw: unknown): number[] {
  if (!raw) return [];
  let arr: unknown = raw;
  if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  const nums: number[] = [];
  for (const v of arr) {
    if (typeof v === 'number' && Number.isFinite(v)) nums.push(v);
  }
  return nums;
}

function meanOrUndefined(values: Array<number | undefined>, decimals = 2): number | undefined {
  const valid = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (valid.length === 0) return undefined;
  return round(valid.reduce((a, b) => a + b, 0) / valid.length, decimals);
}

export function toCompactExerciseWithReps(raw: Record<string, unknown>): {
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
  const reps: CompactRep[] = rawReps.map((r: Record<string, unknown>, idx: number) => {
    const peakForce = Number(r.peakForce ?? 0);
    const durationSec = round(Number(r.duration ?? 0) / 1000, 2);
    const apexIndex = typeof r.apexIndex === 'number' ? r.apexIndex : undefined;
    const samples = parseRepValues(r.values);

    let meanForce: number | undefined;
    let concentricSec: number | undefined;
    let eccentricSec: number | undefined;
    let forceFullness: number | undefined;
    let timeAbove80PctPeakSec: number | undefined;

    if (samples.length > 0) {
      const sum = samples.reduce((a, b) => a + b, 0);
      meanForce = round(sum / samples.length, 1);
      if (peakForce > 0) {
        forceFullness = round(meanForce / peakForce, 3);
        const threshold = 0.8 * peakForce;
        const aboveCount = samples.filter((v) => v >= threshold).length;
        timeAbove80PctPeakSec = round((aboveCount / samples.length) * durationSec, 2);
      }
      if (
        apexIndex !== undefined &&
        samples.length >= 2 &&
        apexIndex >= 0 &&
        apexIndex < samples.length
      ) {
        const concRatio = apexIndex / (samples.length - 1);
        concentricSec = round(durationSec * concRatio, 2);
        eccentricSec = round(Math.max(0, durationSec - concentricSec), 2);
      }
    }

    return {
      rep: idx + 1,
      peakForce,
      score: round(Number(r.score ?? 0), 2),
      durationSec,
      apexIndex,
      meanForce,
      concentricSec,
      eccentricSec,
      forceFullness,
      timeAbove80PctPeakSec,
    };
  });

  const totalForceScore = round(
    reps.reduce((acc, r) => acc + r.score, 0),
    2
  );
  const peakForce = reps.length > 0 ? Math.max(...reps.map((r) => r.peakForce)) : 0;
  const avgPeakForce =
    reps.length > 0 ? round(reps.reduce((a, r) => a + r.peakForce, 0) / reps.length, 1) : 0;
  const avgRepDurationSec =
    reps.length > 0 ? round(reps.reduce((a, r) => a + r.durationSec, 0) / reps.length, 2) : 0;

  // Separate full reps (>= 85% of top-5 working peak) from X3 diminishing-range partial reps
  let top5AvgPeakForce: number | undefined;
  let fullRepCount: number | undefined;
  let partialRepCount: number | undefined;
  let fullRepAvgPeakForce: number | undefined;
  let fullRepAvgMeanForce: number | undefined;
  let fullRepAvgForceFullness: number | undefined;
  let avgConcentricSec: number | undefined;
  let avgEccentricSec: number | undefined;
  let avgTimeAbove80PctPeakSec: number | undefined;

  if (reps.length > 0) {
    const topPeaks = reps
      .map((r) => r.peakForce)
      .sort((a, b) => b - a)
      .slice(0, Math.min(5, reps.length));
    top5AvgPeakForce = round(topPeaks.reduce((a, b) => a + b, 0) / topPeaks.length, 1);

    const fullThreshold = top5AvgPeakForce * 0.85;
    for (const r of reps) {
      r.isFullRep = top5AvgPeakForce > 0 ? r.peakForce >= fullThreshold : false;
    }

    const fullReps = reps.filter((r) => r.isFullRep);
    fullRepCount = fullReps.length;
    partialRepCount = reps.length - fullReps.length;

    const basis = fullReps.length > 0 ? fullReps : reps;
    fullRepAvgPeakForce = meanOrUndefined(basis.map((r) => r.peakForce), 1);
    fullRepAvgMeanForce = meanOrUndefined(basis.map((r) => r.meanForce), 1);
    fullRepAvgForceFullness = meanOrUndefined(basis.map((r) => r.forceFullness), 3);
    avgConcentricSec = meanOrUndefined(basis.map((r) => r.concentricSec), 2);
    avgEccentricSec = meanOrUndefined(basis.map((r) => r.eccentricSec), 2);
    avgTimeAbove80PctPeakSec = meanOrUndefined(basis.map((r) => r.timeAbove80PctPeakSec), 2);
  }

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
      top5AvgPeakForce,
      fullRepCount,
      partialRepCount,
      fullRepAvgPeakForce,
      fullRepAvgMeanForce,
      fullRepAvgForceFullness,
      avgConcentricSec,
      avgEccentricSec,
      avgTimeAbove80PctPeakSec,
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
  blockedDeletes: Record<SyncTable, number>;
  /**
   * Deletes held back by the mass-delete guard (this sync or earlier ones) that are still
   * waiting for the user to confirm (resolve_blocked_deletes). Their records stay in the cache.
   */
  pendingDeletes: Partial<Record<SyncTable, number>>;
  skippedDowngrades: number;
  pagesFetched: number;
  remainingByTable: Partial<Record<SyncTable, number>>;
  durationMs: number;
  /** True when another invocation held the sync lock, so this call did nothing. */
  alreadyRunning?: boolean;
}

export interface SyncOptions {
  /** Force re-checking/syncing even if hashes match or cooldown hasn't elapsed */
  forceFullResync?: boolean;
  /** Maximum wall-clock ms to spend syncing before saving progress and returning */
  timeBudgetMs?: number;
  /** Page size passed to /get-changes */
  pageLimit?: number;
  /** Optional custom fetch implementation (used in unit tests) */
  fetchImpl?: FetchLike;
  /** How long to wait for a concurrent sync to finish before giving up (default 0: don't wait) */
  lockWaitMs?: number;
  /** Called once X3's hashes are known, with the tables that have changes to fetch. */
  onHashesChecked?: (tablesToSync: SyncTable[]) => void;
}

function emptyTableCounts(): Record<SyncTable, number> {
  return { exerciseConfig: 0, workoutConfig: 0, workout: 0, exercise: 0 };
}

function countPending(pending: PendingDeletes): Partial<Record<SyncTable, number>> {
  const counts: Partial<Record<SyncTable, number>> = {};
  for (const table of SYNC_TABLES) {
    const n = Object.keys(pending[table] ?? {}).length;
    if (n > 0) counts[table] = n;
  }
  return counts;
}

/**
 * Runs one sync at a time across concurrent tool calls and serverless invocations,
 * so parallel tool calls never fan out parallel requests to X3 or race on cursors.
 */
export async function syncWithX3(options: SyncOptions = {}): Promise<SyncResult> {
  const store = getStore();
  const timeBudgetMs = options.timeBudgetMs ?? 45_000;
  // The budget is checked between pages, so allow for one in-flight page plus a token refresh.
  const lockTtlMs = timeBudgetMs + 3 * FETCH_TIMEOUT_MS;
  const lock = await acquireLock(store, SYNC_LOCK_NAME, lockTtlMs, options.lockWaitMs ?? 0);
  if (!lock) {
    metric('x3.sync.completed', 1, { outcome: 'already_running' });
    return {
      synced: false,
      complete: false,
      upserted: emptyTableCounts(),
      deleted: emptyTableCounts(),
      blockedDeletes: emptyTableCounts(),
      pendingDeletes: {},
      skippedDowngrades: 0,
      pagesFetched: 0,
      remainingByTable: {},
      durationMs: 0,
      alreadyRunning: true,
    };
  }
  try {
    return await runSync(options, timeBudgetMs);
  } finally {
    await store.releaseLock(SYNC_LOCK_NAME, lock).catch(() => {});
  }
}

async function runSync(options: SyncOptions, timeBudgetMs: number): Promise<SyncResult> {
  const startedAt = performance.now();
  const store = getStore();
  const pageLimit = options.pageLimit ?? 50;
  const fetchImpl = options.fetchImpl ?? fetch;
  // The budget is a hard wall-clock limit: each request's timeout is capped to what is left,
  // so a slow page can't stretch the sync (and the caller) past it. Token refreshes inside
  // x3Fetch keep their own 10s timeout; they are rare (about once a day).
  const deadline = startedAt + timeBudgetMs;
  const remainingMs = () => deadline - performance.now();

  const upserted = emptyTableCounts();
  const deleted = emptyTableCounts();
  const blockedDeletes = emptyTableCounts();
  let skippedDowngrades = 0;
  const remainingByTable: Partial<Record<SyncTable, number>> = {};
  let pagesFetched = 0;

  try {
    const meta = await store.getSyncMeta();
    const rawHashes = await x3Fetch<unknown>(
      '/get-hashes-v2',
      undefined,
      fetchImpl,
      Math.max(MIN_PAGE_BUDGET_MS, Math.min(FETCH_TIMEOUT_MS, remainingMs()))
    );
    const remoteHashes = validateRemoteHashes(rawHashes);
    const nowIso = new Date().toISOString();

    const workingMeta = {
      ...meta,
      hashes: options.forceFullResync ? {} : { ...meta.hashes },
      cursors: options.forceFullResync ? {} : { ...meta.cursors },
    };

    const tablesToSync = SYNC_TABLES.filter(
      (t) =>
        isNonEmptyString(remoteHashes[t]) &&
        (options.forceFullResync || workingMeta.hashes[t] !== remoteHashes[t])
    );

    options.onHashesChecked?.(tablesToSync);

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
        blockedDeletes,
        pendingDeletes: meta.pendingDeleteCounts ?? {},
        skippedDowngrades,
        pagesFetched: 0,
        remainingByTable,
        durationMs,
      };
    }

    // Snapshot existing keys/records once so we can enforce non-destructive delete circuit breakers
    // and prevent empty/corrupted cloud records from overwriting recorded workouts.
    const [existingExerciseConfigs, existingWorkoutConfigs, existingWorkouts, existingExercises] =
      await Promise.all([
        tablesToSync.includes('exerciseConfig')
          ? store.getExerciseConfigs()
          : Promise.resolve({} as Record<string, ExerciseConfig>),
        tablesToSync.includes('workoutConfig')
          ? store.getWorkoutConfigs()
          : Promise.resolve({} as Record<string, WorkoutConfig>),
        tablesToSync.includes('workout')
          ? store.getWorkouts()
          : Promise.resolve({} as Record<string, CompactWorkout>),
        tablesToSync.includes('exercise')
          ? store.getExercises()
          : Promise.resolve({} as Record<string, CompactExercise>),
      ]);

    const existingIdSets: Record<SyncTable, Set<string>> = {
      exerciseConfig: new Set(Object.keys(existingExerciseConfigs)),
      workoutConfig: new Set(Object.keys(existingWorkoutConfigs)),
      workout: new Set(Object.keys(existingWorkouts)),
      exercise: new Set(Object.keys(existingExercises)),
    };

    // Deletes the guard blocks are recorded here instead of being dropped: the cursor still
    // moves past them (holding it would freeze every later change on the table), so this list
    // is the only record that X3 asked for them. Saved before each cursor checkpoint.
    const pending = await store.getPendingDeletes();
    let pendingDirty = false;
    const unmarkPending = (table: SyncTable, ids: Iterable<string>) => {
      const forTable = pending[table];
      if (!forTable) return;
      for (const id of ids) {
        if (id in forTable) {
          delete forTable[id];
          pendingDirty = true;
        }
      }
    };

    let complete = true;

    for (const table of tablesToSync) {
      let cursor: SyncCursor = workingMeta.cursors[table] ?? { ...DEFAULT_CURSOR };
      let tableFinished = false;

      while (!tableFinished) {
        const pageTimeoutMs = Math.min(FETCH_TIMEOUT_MS, remainingMs());
        if (pageTimeoutMs < MIN_PAGE_BUDGET_MS) {
          complete = false;
          break;
        }

        let rawPage: unknown;
        try {
          rawPage = await x3Fetch<unknown>(
            '/get-changes',
            {
              table,
              date: cursor.date,
              id: cursor.id,
              limit: pageLimit,
            },
            fetchImpl,
            pageTimeoutMs
          );
        } catch (err) {
          // Cut off by the budget rather than by X3 being down: nothing from this page was
          // written and the cursor hasn't moved, so the next sync simply resumes here.
          if (pageTimeoutMs < FETCH_TIMEOUT_MS && isTimeout(err)) {
            complete = false;
            break;
          }
          throw err;
        }
        const page = validateChangesPage(rawPage);
        pagesFetched += 1;

        const candidateDeletes: string[] = [];
        const rawUpdates: Record<string, unknown>[] = [];

        for (const change of page.changes) {
          if (change.action === 'delete') {
            if (typeof change.id === 'string' && change.id) {
              candidateDeletes.push(change.id);
            }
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

        // Mass-delete circuit breaker: only count deletes targeting records we actually hold in cache.
        // If upstream attempts to wipe more than the safe per-sync limit, block all deletes for this page.
        const existingTargeted = candidateDeletes.filter((id) => existingIdSets[table].has(id));
        const maxAllowed = MAX_EXISTING_DELETES_PER_SYNC[table];
        let safeDeletes: string[] = [];
        if (deleted[table] + existingTargeted.length > maxAllowed) {
          blockedDeletes[table] += existingTargeted.length;
          const forTable = (pending[table] ??= {});
          const blockedAt = new Date().toISOString();
          for (const id of existingTargeted) forTable[id] ??= blockedAt;
          pendingDirty ||= existingTargeted.length > 0;
          console.error(
            `X3 sync safety guard blocked ${existingTargeted.length} delete(s) on ${table} (limit ${maxAllowed}); ` +
              'kept as pending deletes for the user to confirm'
          );
        } else {
          safeDeletes = existingTargeted;
          for (const id of safeDeletes) existingIdSets[table].delete(id);
          unmarkPending(table, safeDeletes);
        }
        // A record X3 sends again (updated or restored) is evidently not deleted
        unmarkPending(
          table,
          rawUpdates.map((u) => u.id).filter((id): id is string => typeof id === 'string')
        );

        let written = rawUpdates.length; // records actually stored (downgrades are skipped)
        if (table === 'exerciseConfig') {
          await store.upsertExerciseConfigs(rawUpdates.map(toCompactExerciseConfig), safeDeletes);
        } else if (table === 'workoutConfig') {
          await store.upsertWorkoutConfigs(rawUpdates.map(toCompactWorkoutConfig), safeDeletes);
        } else if (table === 'workout') {
          const compact = rawUpdates.map(toCompactWorkout);
          await store.upsertWorkouts(compact, safeDeletes);
          for (const w of compact) existingIdSets.workout.add(w.id);
        } else if (table === 'exercise') {
          const converted = rawUpdates.map(toCompactExerciseWithReps).filter((item) => {
            // No-downgrade guard: never overwrite an existing recorded exercise with a 0-rep payload
            const prev = existingExercises[item.exercise.id];
            if (prev && prev.recordedRepCount > 0 && item.exercise.recordedRepCount === 0) {
              skippedDowngrades += 1;
              return false;
            }
            existingExercises[item.exercise.id] = item.exercise;
            existingIdSets.exercise.add(item.exercise.id);
            return true;
          });
          written = converted.length;
          await Promise.all([
            store.upsertExercises(
              converted.map((x) => x.exercise),
              safeDeletes
            ),
            store.upsertExerciseReps(
              converted.map((x) => x.repsRecord),
              safeDeletes
            ),
          ]);
        }

        upserted[table] += written;
        deleted[table] += safeDeletes.length;

        const nextCursor: SyncCursor = {
          date: page.latestDate || cursor.date,
          id: page.latestId || cursor.id,
        };

        const cursorStuck =
          nextCursor.date === cursor.date && nextCursor.id === cursor.id && page.remaining > 0;

        cursor = nextCursor;
        workingMeta.cursors[table] = cursor;

        if ((page.remaining ?? 0) <= 0 || cursorStuck) {
          tableFinished = true;
          workingMeta.hashes[table] = remoteHashes[table];
          remainingByTable[table] = 0;
        } else {
          remainingByTable[table] = page.remaining;
        }

        // Persist checkpoint only after valid data has been merged safely. Pending deletes go
        // first: if we crashed between the two writes, the cursor must not have moved past
        // deletes that were never recorded.
        if (pendingDirty) {
          await store.setPendingDeletes(pending);
          pendingDirty = false;
        }
        workingMeta.pendingDeleteCounts = countPending(pending);
        workingMeta.lastCheckedAt = new Date().toISOString();
        workingMeta.lastSyncedAt = workingMeta.lastCheckedAt;
        await store.setSyncMeta(workingMeta);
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
      blockedDeletes,
      pendingDeletes: countPending(pending),
      skippedDowngrades,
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

export interface PendingDeleteEntry {
  table: SyncTable;
  id: string;
  blockedAt: string;
  /** What the record is, so the user can recognise it; null if it is no longer in the cache. */
  summary: Record<string, unknown> | null;
}

/** Lists deletes the mass-delete guard held back, with enough detail to decide on each. */
export async function listPendingDeletes(): Promise<PendingDeleteEntry[]> {
  const store = getStore();
  const pending = await store.getPendingDeletes();
  const counts = countPending(pending);
  if (Object.keys(counts).length === 0) return [];

  const [exerciseConfigs, workoutConfigs, workouts, exercises] = await Promise.all([
    counts.exerciseConfig || counts.exercise ? store.getExerciseConfigs() : Promise.resolve({} as Record<string, ExerciseConfig>),
    counts.workoutConfig || counts.workout ? store.getWorkoutConfigs() : Promise.resolve({} as Record<string, WorkoutConfig>),
    counts.workout ? store.getWorkouts() : Promise.resolve({} as Record<string, CompactWorkout>),
    counts.exercise ? store.getExercises() : Promise.resolve({} as Record<string, CompactExercise>),
  ]);

  const summarize = (table: SyncTable, id: string): Record<string, unknown> | null => {
    if (table === 'workout') {
      const w = workouts[id];
      return w
        ? {
            date: w.date,
            workoutName: workoutConfigs[w.workoutConfigId]?.name ?? null,
            exerciseCount: w.exerciseIds.length,
            activeDurationSec: w.activeDurationSec,
            note: w.note || undefined,
          }
        : null;
    }
    if (table === 'exercise') {
      const e = exercises[id];
      return e
        ? {
            date: e.date,
            exerciseName: exerciseConfigs[e.exerciseConfigId]?.name ?? null,
            band: e.bandLabel,
            reps: e.repCount,
            peakForce: e.peakForce,
            workoutId: e.workoutId,
          }
        : null;
    }
    const cfg = table === 'exerciseConfig' ? exerciseConfigs[id] : workoutConfigs[id];
    return cfg ? { name: cfg.name } : null;
  };

  return SYNC_TABLES.flatMap((table) =>
    Object.entries(pending[table] ?? {})
      .map(([id, blockedAt]) => ({ table, id, blockedAt, summary: summarize(table, id) }))
      .sort((a, b) => a.blockedAt.localeCompare(b.blockedAt))
  );
}

export interface ResolvePendingDeletesResult {
  action: 'apply' | 'keep';
  resolved: Partial<Record<SyncTable, number>>;
  /** Requested ids that weren't pending (already resolved, or never blocked). */
  notPending: string[];
  remaining: Partial<Record<SyncTable, number>>;
}

/**
 * Settles pending deletes. "apply" removes the records from the cache, as the sync would
 * have; "keep" leaves them and forgets the delete. Defaults to every pending delete, or only
 * `ids` / one `table` when given. Holds the sync lock so it can't interleave with a sync.
 */
export async function resolvePendingDeletes(options: {
  action: 'apply' | 'keep';
  table?: SyncTable;
  ids?: string[];
}): Promise<ResolvePendingDeletesResult> {
  const store = getStore();
  const lock = await acquireLock(store, SYNC_LOCK_NAME, 60_000, 20_000);
  if (!lock) throw new Error('A sync is still running. Please retry in a moment.');
  try {
    const pending = await store.getPendingDeletes();
    const requested = options.ids ? new Set(options.ids) : null;
    const resolved: Partial<Record<SyncTable, number>> = {};
    const matched = new Set<string>();

    for (const table of SYNC_TABLES) {
      if (options.table && options.table !== table) continue;
      const forTable = pending[table];
      if (!forTable) continue;
      const ids = Object.keys(forTable).filter((id) => !requested || requested.has(id));
      if (ids.length === 0) continue;

      if (options.action === 'apply') {
        if (table === 'exerciseConfig') await store.upsertExerciseConfigs([], ids);
        else if (table === 'workoutConfig') await store.upsertWorkoutConfigs([], ids);
        else if (table === 'workout') await store.upsertWorkouts([], ids);
        else {
          await store.upsertExercises([], ids);
          await store.upsertExerciseReps([], ids);
        }
      }
      for (const id of ids) {
        delete forTable[id];
        matched.add(id);
      }
      resolved[table] = ids.length;
    }

    await store.setPendingDeletes(pending);
    const meta = await store.getSyncMeta();
    meta.pendingDeleteCounts = countPending(pending);
    await store.setSyncMeta(meta);

    return {
      action: options.action,
      resolved,
      notPending: requested ? [...requested].filter((id) => !matched.has(id)) : [],
      remaining: meta.pendingDeleteCounts,
    };
  } finally {
    await store.releaseLock(SYNC_LOCK_NAME, lock).catch(() => {});
  }
}

export interface FreshnessStatus {
  synced: boolean;
  complete: boolean;
  inProgress?: boolean;
  /**
   * The check took longer than a tool call should wait, so this answer comes from the cache
   * while the sync finishes in the background; the next call will see its results.
   */
  refreshingInBackground?: boolean;
  error?: string;
  /** Present only when deletes are awaiting the user's decision. */
  pendingDeletes?: Partial<Record<SyncTable, number>>;
  pendingDeletesNote?: string;
}

function withPendingDeletes(
  status: FreshnessStatus,
  counts: Partial<Record<SyncTable, number>> | undefined
): FreshnessStatus {
  if (!counts || Object.keys(counts).length === 0) return status;
  const total = Object.values(counts).reduce((a, b) => a + (b ?? 0), 0);
  return {
    ...status,
    pendingDeletes: counts,
    pendingDeletesNote:
      `X3 asked to delete ${total} cached record(s), more than the sync's mass-delete safety limit allows at once, ` +
      'so they were kept. Tell the user, show them the records with list_blocked_deletes, and only after they ' +
      'confirm call resolve_blocked_deletes (apply = delete them, keep = keep them).',
  };
}

/**
 * Ensures cached data is reasonably fresh without hammering sync.jbcapp.com
 * on rapid multi-tool turns. If the cache is empty, triggers an initial sync.
 */
export async function ensureFreshData(
  options: { waitMs?: number; syncBudgetMs?: number; fetchImpl?: FetchLike } = {}
): Promise<FreshnessStatus> {
  const store = getStore();
  const meta = await store.getSyncMeta();
  const lastCheckedMs = meta.lastCheckedAt ? Date.parse(meta.lastCheckedAt) : 0;
  const hasAnyData = Boolean(meta.hashes.workout || meta.cursors.workout);

  if (hasAnyData && Date.now() - lastCheckedMs < AUTO_CHECK_COOLDOWN_MS) {
    return withPendingDeletes({ synced: false, complete: true }, meta.pendingDeleteCounts);
  }

  // With cached data, never block on another invocation's sync: serve the cache.
  // With an empty cache there is nothing to serve, so wait for the in-flight backfill.
  let onHashesChecked: (tables: SyncTable[]) => void = () => {};
  const hashesChecked = new Promise<'hashes-checked'>((resolve) => {
    onHashesChecked = () => resolve('hashes-checked');
  });
  const sync = syncWithX3({
    timeBudgetMs: options.syncBudgetMs ?? AUTO_SYNC_BUDGET_MS,
    lockWaitMs: hasAnyData ? 0 : 20_000,
    fetchImpl: options.fetchImpl,
    onHashesChecked,
  });

  if (!hasAnyData) {
    const res = await sync; // nothing cached yet: errors propagate to the caller
    if (res.alreadyRunning) {
      throw new Error('Initial X3 sync is still running in another request. Please retry shortly.');
    }
    return withPendingDeletes({ synced: res.synced, complete: res.complete }, res.pendingDeletes);
  }

  // Cached data exists. Wait briefly for X3 to say whether anything changed. If it did, wait
  // for the sync to bring it in (bounded by the sync's hard budget): stale data there would
  // be a wrong answer, e.g. a morning briefing missing yesterday's workout. If X3 is too slow
  // to even answer the hash check, answer from the cache and let the sync finish after the
  // response instead of making the user wait on an unresponsive upstream.
  const settled = sync.then(
    (res) => ({ res }),
    (err: unknown) => ({ err })
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const first = await Promise.race([
    settled,
    hashesChecked,
    new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), options.waitMs ?? FRESHNESS_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  const outcome = first === 'timeout' ? null : first === 'hashes-checked' ? await settled : first;

  if (outcome === null) {
    waitUntil(
      sync.catch((err) => {
        console.error('Background X3 sync failed:', err instanceof Error ? err.message : err);
      })
    );
    return withPendingDeletes(
      { synced: false, complete: false, inProgress: true, refreshingInBackground: true },
      meta.pendingDeleteCounts
    );
  }
  if ('err' in outcome) {
    // Serve the cached workouts and surface the warning
    const err = outcome.err;
    return withPendingDeletes(
      { synced: false, complete: false, error: err instanceof Error ? err.message : String(err) },
      meta.pendingDeleteCounts
    );
  }
  const res = outcome.res;
  if (res.alreadyRunning) {
    return withPendingDeletes({ synced: false, complete: false, inProgress: true }, meta.pendingDeleteCounts);
  }
  return withPendingDeletes({ synced: res.synced, complete: res.complete }, res.pendingDeletes);
}
