export type SyncTable = 'exerciseConfig' | 'workoutConfig' | 'workout' | 'exercise';

export interface SyncHashes {
  user?: string;
  exerciseConfig?: string;
  workoutConfig?: string;
  workout?: string;
  exercise?: string;
}

export interface SyncCursor {
  date: string;
  id: string;
}

export type SyncCursors = Partial<Record<SyncTable, SyncCursor>>;

export interface SyncMeta {
  hashes: SyncHashes;
  cursors: SyncCursors;
  lastCheckedAt?: string;
  lastSyncedAt?: string;
  /** Per-table count of PendingDeletes, so every tool call can surface them without loading the list. */
  pendingDeleteCounts?: Partial<Record<SyncTable, number>>;
}

/**
 * Deletes sent by X3 that the mass-delete safety guard held back, kept until the user
 * confirms or rejects them: table -> record id -> ISO time it was first blocked.
 */
export type PendingDeletes = Partial<Record<SyncTable, Record<string, string>>>;

export interface X3AuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number; // unix epoch ms
  updatedAt: string;
}

export interface ExerciseConfig {
  id: string;
  name: string;
  isDefault: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface WorkoutConfig {
  id: string;
  name: string;
  isDefault: boolean;
  exerciseConfigIds: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface HeartRateSummary {
  avg: number;
  min: number;
  max: number;
  samples: number;
}

export interface CompactWorkout {
  id: string;
  createdAt: string;
  updatedAt: string;
  date: string; // YYYY-MM-DD: stored as the UTC date; loadDataset() replaces it with the USER_TIMEZONE date
  workoutConfigId: string;
  workoutName?: string;
  activeDurationSec: number;
  totalDurationSec: number;
  heartRate?: HeartRateSummary;
  note: string;
  exerciseIds: string[];
  appVersion?: string;
}

export interface BandEntry {
  band: string;
  count: number;
}

export interface CompactRep {
  rep: number; // 1-indexed
  peakForce: number;
  score: number;
  durationSec: number;
  apexIndex?: number;
  meanForce?: number;
  concentricSec?: number;
  eccentricSec?: number;
  forceFullness?: number;
  timeAbove80PctPeakSec?: number;
  isFullRep?: boolean;
}

export interface CompactExercise {
  id: string;
  workoutId: string;
  exerciseConfigId: string;
  exerciseName?: string;
  createdAt: string;
  updatedAt: string;
  date: string; // YYYY-MM-DD: stored as the UTC date; loadDataset() replaces it with the USER_TIMEZONE date
  bandType: string;
  bands: BandEntry[];
  bandLabel: string;
  durationSec: number;
  repCount: number;
  recordedRepCount: number;
  repCountOverride: number | null;
  totalForceScore: number;
  peakForce: number;
  avgPeakForce: number;
  avgRepDurationSec: number;
  top5AvgPeakForce?: number;
  fullRepCount?: number;
  partialRepCount?: number;
  fullRepAvgPeakForce?: number;
  fullRepAvgMeanForce?: number;
  fullRepAvgForceFullness?: number;
  avgConcentricSec?: number;
  avgEccentricSec?: number;
  avgTimeAbove80PctPeakSec?: number;
  isInaccurate: boolean;
  note: string;
}

export interface ExerciseRepsRecord {
  id: string;
  reps: CompactRep[];
}

export interface OAuthClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  createdAt: string;
}

export interface OAuthCodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  expiresAt: number;
}
