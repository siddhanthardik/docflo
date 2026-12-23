import * as fs from 'fs';
import * as path from 'path';
import type { ClinicConnectionHealthState } from '@/lib/whatsapp-disconnect-policy';

export const PAUSE_MARKER_FILENAME = '.wa_paused.json';
export const BAD_SESSION_STATE_FILENAME = '.wa_bad_session.json';
export const CREDS_FILENAME = 'creds.json';
export const CREDS_BACKUP_FILENAME = 'creds.json.bak';
export const BAD_SESSION_EPISODE_WINDOW_MS = 30 * 60 * 1000; // 30-minute fixed episode window

export interface PersistedPauseMarker {
  state: ClinicConnectionHealthState;
  statusCode: number | null;
  reason: string;
  pausedAt: string;
}

export interface PersistedBadSessionState {
  consecutiveFailures: number;
  episodeStartAt: string;
  lastFailureAt: string;
  lastReason: string;
  lastOpenDurationMs: number | null;
}

// Per-directory in-process serializer so concurrent failure-counter updates never lose increments
const badSessionWriteQueues = new Map<string, Promise<unknown>>();

/**
 * Crash-safe atomic file write: write to temp file in same directory -> fsync -> atomic rename.
 */
export function atomicWriteFileSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeSync(fd, content, 0, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

/**
 * H1: Persist terminal/restricted pause state on disk so PM2 restarts NEVER
 * automatically reconnect a 403/411/DEGRADED/PAUSED_CONFLICT clinic without explicit operator action.
 */
export function writePauseMarker(
  sessionDir: string,
  marker: Omit<PersistedPauseMarker, 'pausedAt'> & { pausedAt?: string }
): PersistedPauseMarker {
  const payload: PersistedPauseMarker = {
    state: marker.state,
    statusCode: marker.statusCode,
    reason: marker.reason,
    pausedAt: marker.pausedAt ?? new Date().toISOString(),
  };
  const markerPath = path.join(sessionDir, PAUSE_MARKER_FILENAME);
  atomicWriteFileSync(markerPath, JSON.stringify(payload, null, 2));
  return payload;
}

export function readPauseMarker(sessionDir: string): PersistedPauseMarker | null {
  try {
    const markerPath = path.join(sessionDir, PAUSE_MARKER_FILENAME);
    if (!fs.existsSync(markerPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Partial<PersistedPauseMarker>;
    if (!parsed || typeof parsed.state !== 'string') return null;
    return {
      state: parsed.state as ClinicConnectionHealthState,
      statusCode: typeof parsed.statusCode === 'number' ? parsed.statusCode : null,
      reason: typeof parsed.reason === 'string' ? parsed.reason : 'paused',
      pausedAt: typeof parsed.pausedAt === 'string' ? parsed.pausedAt : '',
    };
  } catch {
    return null;
  }
}

export function clearPauseMarker(sessionDir: string): boolean {
  try {
    const markerPath = path.join(sessionDir, PAUSE_MARKER_FILENAME);
    if (fs.existsSync(markerPath)) {
      fs.unlinkSync(markerPath);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Reads the persisted badSession (500) episode tracker from disk (survives socket generations & PM2 restarts).
 */
export function readBadSessionState(sessionDir: string): PersistedBadSessionState | null {
  try {
    const statePath = path.join(sessionDir, BAD_SESSION_STATE_FILENAME);
    if (!fs.existsSync(statePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Partial<PersistedBadSessionState>;
    if (!parsed || typeof parsed.consecutiveFailures !== 'number' || typeof parsed.episodeStartAt !== 'string') {
      return null;
    }
    return {
      consecutiveFailures: parsed.consecutiveFailures,
      episodeStartAt: parsed.episodeStartAt,
      lastFailureAt: typeof parsed.lastFailureAt === 'string' ? parsed.lastFailureAt : parsed.episodeStartAt,
      lastReason: typeof parsed.lastReason === 'string' ? parsed.lastReason : 'badSession',
      lastOpenDurationMs: typeof parsed.lastOpenDurationMs === 'number' ? parsed.lastOpenDurationMs : null,
    };
  } catch {
    return null;
  }
}

/**
 * Records a badSession (500) failure inside a fixed 30-minute episode window anchored at episodeStartAt.
 * Survives socket generations and PM2 process restarts without database migrations.
 */
export function recordBadSessionFailureSync(
  sessionDir: string,
  params: {
    reason: string;
    openDurationMs: number | null;
    now?: number;
    episodeWindowMs?: number;
  }
): PersistedBadSessionState {
  const nowMs = params.now ?? Date.now();
  const windowMs = params.episodeWindowMs ?? BAD_SESSION_EPISODE_WINDOW_MS;
  const nowIso = new Date(nowMs).toISOString();

  const existing = readBadSessionState(sessionDir);
  const existingStartMs = existing ? Date.parse(existing.episodeStartAt) : NaN;
  const withinFixedEpisode =
    Boolean(existing) &&
    Number.isFinite(existingStartMs) &&
    nowMs - existingStartMs <= windowMs;

  const nextState: PersistedBadSessionState = {
    consecutiveFailures: withinFixedEpisode ? (existing!.consecutiveFailures + 1) : 1,
    episodeStartAt: withinFixedEpisode ? existing!.episodeStartAt : nowIso,
    lastFailureAt: nowIso,
    lastReason: (params.reason || 'badSession').slice(0, 160),
    lastOpenDurationMs: params.openDurationMs,
  };

  const statePath = path.join(sessionDir, BAD_SESSION_STATE_FILENAME);
  atomicWriteFileSync(statePath, JSON.stringify(nextState, null, 2));
  return nextState;
}

/**
 * Concurrency-safe async wrapper serializing persistent bad-session counter updates per sessionDir.
 */
export function recordBadSessionFailure(
  sessionDir: string,
  params: {
    reason: string;
    openDurationMs: number | null;
    now?: number;
    episodeWindowMs?: number;
  }
): Promise<PersistedBadSessionState> {
  const key = path.resolve(sessionDir);
  const prev = badSessionWriteQueues.get(key) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => recordBadSessionFailureSync(sessionDir, params));
  badSessionWriteQueues.set(key, next);
  return next;
}

export function clearBadSessionState(sessionDir: string): boolean {
  try {
    const statePath = path.join(sessionDir, BAD_SESSION_STATE_FILENAME);
    if (fs.existsSync(statePath)) {
      fs.unlinkSync(statePath);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * H3: Validates that creds.json parses cleanly as JSON and atomically updates creds.json.bak.
 * Never overwrites a good backup with truncated/corrupt JSON.
 */
export function backupCredsAtomically(sessionDir: string): boolean {
  const credsPath = path.join(sessionDir, CREDS_FILENAME);
  const bakPath = path.join(sessionDir, CREDS_BACKUP_FILENAME);
  if (!fs.existsSync(credsPath)) return false;
  try {
    const raw = fs.readFileSync(credsPath, 'utf8');
    if (!raw.trim()) return false;
    JSON.parse(raw); // Verify JSON integrity before touching backup
    atomicWriteFileSync(bakPath, raw);
    return true;
  } catch {
    return false;
  }
}

export type CredsHealthResult =
  | { status: 'NO_SESSION_DIR' }
  | { status: 'EMPTY_DIR' }
  | { status: 'HEALTHY' }
  | { status: 'RECOVERED_FROM_BACKUP' }
  | { status: 'CORRUPT_OR_MISSING'; reason: string };

/**
 * H3: Crash-safe credential integrity check on boot/connect.
 * - Never touches a healthy creds.json.
 * - If creds.json was truncated/corrupted mid-write, atomically restores from verified creds.json.bak.
 * - Only reports CORRUPT_OR_MISSING if BOTH creds.json and creds.json.bak are unreadable.
 */
export function ensureHealthyCredsOrRecover(sessionDir: string): CredsHealthResult {
  if (!fs.existsSync(sessionDir)) {
    return { status: 'NO_SESSION_DIR' };
  }

  const credsPath = path.join(sessionDir, CREDS_FILENAME);
  const bakPath = path.join(sessionDir, CREDS_BACKUP_FILENAME);

  const nonMetaFiles = fs
    .readdirSync(sessionDir)
    .filter((f) => f !== PAUSE_MARKER_FILENAME && f !== BAD_SESSION_STATE_FILENAME && !f.includes('.tmp.'));
  if (nonMetaFiles.length === 0) {
    return { status: 'EMPTY_DIR' };
  }

  // 1. Check primary creds.json first — NEVER modify if healthy
  if (fs.existsSync(credsPath)) {
    try {
      const raw = fs.readFileSync(credsPath, 'utf8');
      if (raw.trim()) {
        JSON.parse(raw);
        // Seed initial verified atomic backup on first healthy boot if creds.json.bak does not yet exist
        if (!fs.existsSync(bakPath)) {
          atomicWriteFileSync(bakPath, raw);
        }
        return { status: 'HEALTHY' };
      }
    } catch {
      // Fall through to backup recovery
    }
  }

  // 2. Attempt atomic recovery from creds.json.bak
  if (fs.existsSync(bakPath)) {
    try {
      const bakRaw = fs.readFileSync(bakPath, 'utf8');
      if (bakRaw.trim()) {
        JSON.parse(bakRaw);
        atomicWriteFileSync(credsPath, bakRaw);
        return { status: 'RECOVERED_FROM_BACKUP' };
      }
    } catch {
      // Backup also unreadable
    }
  }

  return {
    status: 'CORRUPT_OR_MISSING',
    reason: fs.existsSync(credsPath) ? 'corrupted_creds_json' : 'missing_creds_json',
  };
}
