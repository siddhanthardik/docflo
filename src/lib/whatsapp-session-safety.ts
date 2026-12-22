import * as fs from 'fs';
import * as path from 'path';
import type { ClinicConnectionHealthState } from '@/lib/whatsapp-disconnect-policy';

export const PAUSE_MARKER_FILENAME = '.wa_paused.json';
export const CREDS_FILENAME = 'creds.json';
export const CREDS_BACKUP_FILENAME = 'creds.json.bak';

export interface PersistedPauseMarker {
  state: ClinicConnectionHealthState;
  statusCode: number | null;
  reason: string;
  pausedAt: string;
}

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
    .filter((f) => f !== PAUSE_MARKER_FILENAME && !f.includes('.tmp.'));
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
