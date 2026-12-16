/**
 * A fake X3 backend (sync.jbcapp.com) and Auth0 token endpoint, serving a small but realistic
 * history in the raw shape the X3 app syncs: configs, workouts, and exercises with rep-by-rep
 * force curves. /get-changes pages through each table by (updated_at, id) like the real API.
 */
import crypto from 'node:crypto';

type Table = 'exerciseConfig' | 'workoutConfig' | 'workout' | 'exercise';
type RawRecord = Record<string, unknown> & { id: string; updated_at: string };

export const LIFTS = [
  { id: 'ec-chest', name: 'Chest Press', base: 300 },
  { id: 'ec-ohp', name: 'Overhead Press', base: 180 },
  { id: 'ec-tri', name: 'Tricep Press', base: 120 },
];

export const AUTH0_URL = 'https://auth.jaquishbiomedical.com/oauth/token';
export const X3_URL = 'https://sync.jbcapp.com';

const iso = (ms: number) => new Date(ms).toISOString();

/** `workouts` Push days, 2.5 days apart from 2026-09-01, three lifts of 8 reps each. */
export function buildX3History(workouts = 16): Record<Table, RawRecord[]> {
  const t0 = Date.parse('2026-09-01T17:00:00.000Z');
  const exercises: RawRecord[] = [];
  const workoutRows: RawRecord[] = [];
  for (let i = 0; i < workouts; i++) {
    const start = t0 + i * 2.5 * 86_400_000;
    const exerciseIds: string[] = [];
    LIFTS.forEach((lift, k) => {
      const id = `ex-${i}-${k}`;
      exerciseIds.push(id);
      const peak = lift.base * (1 + i * 0.004) * (1 + (((i + k) % 3) - 1) * 0.015);
      exercises.push({
        id,
        workoutId: `wo-${i}`,
        exerciseConfigId: lift.id,
        created_at: iso(start + k * 180_000),
        updated_at: iso(start + k * 180_000 + 60_000),
        band: { type: 'paraforce', bands: [{ band: 'gray', count: 1 }] },
        duration: 90_000,
        isInaccurate: false,
        note: i === 3 && k === 0 ? 'left shoulder tight' : '',
        repetitions: Array.from({ length: 8 }, (_, r) => {
          const repPeak = Math.round(peak * (r < 6 ? 1 - r * 0.01 : 0.7) * 10) / 10;
          return {
            peakForce: repPeak,
            duration: 4000,
            score: repPeak * 3,
            apexIndex: 4,
            values: JSON.stringify([0.3, 0.6, 0.85, 0.95, 1, 0.9, 0.6, 0.3].map((f) => Math.round(repPeak * f))),
          };
        }),
      });
    });
    workoutRows.push({
      id: `wo-${i}`,
      created_at: iso(start),
      updated_at: iso(start + 900_000),
      workoutConfigId: 'wc-push',
      duration: 600_000,
      totalDuration: 720_000,
      note: i === 5 ? 'felt strong' : '',
      exerciseIds,
      heartRateData: i % 2 === 0 ? JSON.stringify({ avg: 120 + i, max: 150 + i }) : undefined,
    });
  }
  return {
    exerciseConfig: LIFTS.map((l) => ({
      id: l.id,
      name: l.name,
      isDefault: true,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    })),
    workoutConfig: [
      {
        id: 'wc-push',
        name: 'Push',
        isDefault: true,
        exerciseConfigIds: LIFTS.map((l) => l.id),
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    workout: workoutRows,
    exercise: exercises,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export interface FakeX3 {
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  /** Paths requested, in order, e.g. "/get-changes workout" or "auth0". */
  calls: string[];
  /** Answer the next n requests to the sync API with 401 (an access token X3 stopped accepting). */
  rejectNext(n: number): void;
  /** Access tokens the sync API accepts; the fake Auth0 adds each one it issues. */
  validTokens: Set<string>;
}

export function fakeX3(data: Record<Table, RawRecord[]>): FakeX3 {
  const calls: string[] = [];
  const validTokens = new Set<string>();
  let reject = 0;
  let issued = 0;

  const hashes = () =>
    Object.fromEntries(
      (Object.keys(data) as Table[]).map((t) => [
        t,
        crypto.createHash('sha256').update(JSON.stringify(data[t])).digest('hex').slice(0, 16),
      ])
    );

  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === AUTH0_URL) {
      calls.push('auth0');
      issued += 1;
      const exp = Math.floor(Date.now() / 1000) + 86_400;
      const access = `h.${Buffer.from(JSON.stringify({ exp, n: issued })).toString('base64url')}.s`;
      validTokens.add(access);
      return json({ access_token: access, refresh_token: `rt-${issued}`, expires_in: 86_400 });
    }
    if (!url.startsWith(X3_URL)) throw new Error(`fake X3: unexpected URL ${url}`);
    const pathName = url.slice(X3_URL.length);
    const auth = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push(pathName === '/get-changes' ? `/get-changes ${body.table}` : pathName);
    if (reject > 0) {
      reject -= 1;
      return json({ error: 'unauthorized' }, 401);
    }
    if (!validTokens.has(auth)) return json({ error: 'unauthorized' }, 401);

    if (pathName === '/get-hashes-v2') return json(hashes());
    if (pathName === '/get-changes') {
      const table = body.table as Table;
      const after = (r: RawRecord) =>
        r.updated_at > String(body.date) || (r.updated_at === String(body.date) && r.id > String(body.id));
      const rows = [...data[table]]
        .sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.id.localeCompare(b.id))
        .filter(after);
      const page = rows.slice(0, Number(body.limit));
      const last = page[page.length - 1];
      return json({
        remaining: rows.length - page.length,
        latestDate: last?.updated_at ?? '',
        latestId: last?.id ?? '',
        changes: page.map((r) => ({ id: r.id, table, action: 'update', data: JSON.stringify(r) })),
      });
    }
    return json({ error: `fake X3: no route ${pathName}` }, 404);
  };

  return {
    fetchImpl,
    calls,
    validTokens,
    rejectNext(n) {
      reject = n;
    },
  };
}
