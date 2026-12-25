import { DisconnectReason } from '@whiskeysockets/baileys';

export type ClinicConnectionHealthState =
  | 'CONNECTED_HEALTHY'
  | 'CONNECTING'
  | 'DISCONNECTED'
  | 'AUTHENTICATION_REQUIRED'
  | 'RETRYING'
  | 'RETRY_EXHAUSTED'
  | 'DEGRADED'
  | 'PAUSED_CONFLICT'
  | 'DISCONNECTED_MANUAL'
  | 'UNKNOWN';

export type DisconnectAction =
  | 'HALT_QR_UNREGISTERED'
  | 'TERMINAL_LOGGED_OUT'
  | 'TERMINAL_FORBIDDEN_INVESTIGATE'
  | 'TERMINAL_MULTIDEVICE_MISMATCH'
  | 'PAUSE_CONFLICT_440'
  | 'RETRY_HTTP_405'
  | 'RETRY_FAST_515'
  | 'RETRY_BAD_SESSION_500'
  | 'RETRY_BACKOFF_503'
  | 'RETRY_BACKOFF_TRANSIENT';

export interface DisconnectDecision {
  action: DisconnectAction;
  sourceType: 'BAILEYS_ENUM' | 'RAW_HTTP_WS_HANDSHAKE' | 'TRANSPORT_UNKNOWN';
  nextState: ClinicConnectionHealthState;
  shouldRetry: boolean;
  maxRetries: number;
  baseDelayMs: number;
  refreshWaVersion: boolean;
  archiveAndClearCreds: boolean;
  preserveCreds: boolean;
  urgentOpsAlert: boolean;
  clinicAlertMessage?: string;
  diagnosticLabel: string;
}

export const TERMINAL_NON_WATCHDOG_STATES: ReadonlySet<ClinicConnectionHealthState> = new Set([
  'AUTHENTICATION_REQUIRED',
  'PAUSED_CONFLICT',
  'DISCONNECTED_MANUAL',
]);

export const RETRY_EXHAUSTED_COOLDOWN_MS = 60 * 60 * 1000; // 60 minutes
export const MAX_WATCHDOG_PROBES_PER_DAY = 3;
export const CONFLICT_440_PAUSE_MS = 10 * 60 * 1000; // 10 minutes

export function applyJitter(delayMs: number, jitterFraction = 0.2, randomFn = Math.random): number {
  const min = 1 - jitterFraction;
  const max = 1 + jitterFraction;
  const factor = min + randomFn() * (max - min);
  return Math.max(500, Math.round(delayMs * factor));
}

/**
 * Classifies a Baileys `connection === 'close'` event into an explicit, bounded policy.
 *
 * Key guarantees:
 * - Explicitly distinguishes Baileys DisconnectReason enum values from raw HTTP/WS handshake
 *   errors (such as HTTP 405, which is NOT in Baileys' DisconnectReason enum).
 * - Never claims HTTP 403 proves a permanent WhatsApp account ban; halts auto-retry,
 *   preserves creds, and escalates for manual phone verification.
 * - Never auto-deletes creds on 403, 405, 440, 500, 503, 408, or 428.
 * - Caps consecutive 515 restartRequired retries so it cannot loop indefinitely.
 */
export function classifyDisconnect(params: {
  statusCode: number | undefined | null;
  errorMessage?: string;
  isRegistered: boolean;
  attemptNumber: number; // 1-based count of retries for this disconnect cycle
  consecutive515Count?: number;
  badSessionCount?: number; // Independent persistent count within 30-min fixed episode window
}): DisconnectDecision {
  const { statusCode, errorMessage = '', isRegistered, attemptNumber, consecutive515Count = 0, badSessionCount } = params;

  // 0. Unregistered QR pairing session — never auto-reconnect
  if (!isRegistered) {
    return {
      action: 'HALT_QR_UNREGISTERED',
      sourceType: statusCode === DisconnectReason.timedOut ? 'BAILEYS_ENUM' : 'TRANSPORT_UNKNOWN',
      nextState: 'DISCONNECTED',
      shouldRetry: false,
      maxRetries: 0,
      baseDelayMs: 0,
      refreshWaVersion: false,
      archiveAndClearCreds: false,
      preserveCreds: true,
      urgentOpsAlert: false,
      diagnosticLabel: errorMessage.includes('QR refs attempts ended') ? 'QR_PAIRING_TIMEOUT' : 'UNREGISTERED_CLOSE',
    };
  }

  // 1. 401 loggedOut — unambiguous device unlink / session revocation
  if (statusCode === DisconnectReason.loggedOut) {
    return {
      action: 'TERMINAL_LOGGED_OUT',
      sourceType: 'BAILEYS_ENUM',
      nextState: 'AUTHENTICATION_REQUIRED',
      shouldRetry: false,
      maxRetries: 0,
      baseDelayMs: 0,
      refreshWaVersion: false,
      archiveAndClearCreds: true,
      preserveCreds: false,
      urgentOpsAlert: false,
      clinicAlertMessage: 'Your WhatsApp Business device was unlinked on your phone. Please scan the QR code in Settings to reconnect.',
      diagnosticLabel: 'BAILEYS_401_LOGGED_OUT',
    };
  }

  // 2. 403 forbidden — DO NOT assume permanent ban; halt auto-retry, preserve creds, alert ops
  if (statusCode === DisconnectReason.forbidden) {
    return {
      action: 'TERMINAL_FORBIDDEN_INVESTIGATE',
      sourceType: 'BAILEYS_ENUM',
      nextState: 'AUTHENTICATION_REQUIRED',
      shouldRetry: false,
      maxRetries: 0,
      baseDelayMs: 0,
      refreshWaVersion: false,
      archiveAndClearCreds: false,
      preserveCreds: true,
      urgentOpsAlert: true,
      clinicAlertMessage: 'WhatsApp rejected the connection (code 403). Auto-retry is paused to protect your number. Please check your WhatsApp Business mobile app and contact support.',
      diagnosticLabel: 'BAILEYS_403_FORBIDDEN_MANUAL_CHECK',
    };
  }

  // 3. 411 multideviceMismatch — terminal until controlled QR re-link
  if (statusCode === DisconnectReason.multideviceMismatch) {
    return {
      action: 'TERMINAL_MULTIDEVICE_MISMATCH',
      sourceType: 'BAILEYS_ENUM',
      nextState: 'AUTHENTICATION_REQUIRED',
      shouldRetry: false,
      maxRetries: 0,
      baseDelayMs: 0,
      refreshWaVersion: false,
      archiveAndClearCreds: false,
      preserveCreds: true,
      urgentOpsAlert: true,
      clinicAlertMessage: 'WhatsApp multi-device state changed on your phone. Please re-link via QR in Settings.',
      diagnosticLabel: 'BAILEYS_411_MULTIDEVICE_MISMATCH',
    };
  }

  // 4. 440 connectionReplaced — competing socket; pause 10 min, never fight in a loop
  if (statusCode === DisconnectReason.connectionReplaced) {
    return {
      action: 'PAUSE_CONFLICT_440',
      sourceType: 'BAILEYS_ENUM',
      nextState: 'PAUSED_CONFLICT',
      shouldRetry: false,
      maxRetries: 0,
      baseDelayMs: CONFLICT_440_PAUSE_MS,
      refreshWaVersion: false,
      archiveAndClearCreds: false,
      preserveCreds: true,
      urgentOpsAlert: true,
      clinicAlertMessage: 'WhatsApp session conflict detected (code 440). Reconnection is temporarily paused while the system verifies single-session ownership.',
      diagnosticLabel: 'BAILEYS_440_SOCKET_CONFLICT',
    };
  }

  // 5. 405 — RAW HTTP/WebSocket handshake error (NOT in Baileys DisconnectReason enum!)
  // Multiple possible causes (WA Web version mismatch, rapid reconnect rate-limit, IP/proxy, bad reg state).
  if (statusCode === 405) {
    const schedule = [60_000, 180_000, 600_000];
    const maxRetries = 3;
    const exhausted = attemptNumber > maxRetries;
    return {
      action: 'RETRY_HTTP_405',
      sourceType: 'RAW_HTTP_WS_HANDSHAKE',
      nextState: exhausted ? 'RETRY_EXHAUSTED' : 'RETRYING',
      shouldRetry: !exhausted,
      maxRetries,
      baseDelayMs: exhausted ? 0 : schedule[Math.min(attemptNumber - 1, schedule.length - 1)],
      refreshWaVersion: attemptNumber === 1,
      archiveAndClearCreds: false,
      preserveCreds: true,
      urgentOpsAlert: exhausted,
      clinicAlertMessage: exhausted
        ? 'WhatsApp handshake was repeatedly rejected (HTTP 405). Reconnection paused for technical investigation.'
        : undefined,
      diagnosticLabel: 'RAW_HTTP_405_HANDSHAKE_REJECTED',
    };
  }

  // 6. 515 restartRequired — fast retry (max 3 consecutive, then falls into transient backoff)
  if (statusCode === DisconnectReason.restartRequired) {
    if (consecutive515Count < 3) {
      return {
        action: 'RETRY_FAST_515',
        sourceType: 'BAILEYS_ENUM',
        nextState: 'RETRYING',
        shouldRetry: true,
        maxRetries: 3,
        baseDelayMs: 1_500,
        refreshWaVersion: false,
        archiveAndClearCreds: false,
        preserveCreds: true,
        urgentOpsAlert: false,
        diagnosticLabel: 'BAILEYS_515_RESTART_REQUIRED',
      };
    }
    // Exceeded 3 consecutive 515s -> fall through to bounded transient backoff
  }

  // 7. 500 badSession — 3 retries after initial failure; on 4th total failure within 30-min fixed episode -> DEGRADED, NEVER auto-delete creds
  if (statusCode === DisconnectReason.badSession) {
    const schedule = [30_000, 90_000, 300_000];
    const maxRetries = 3;
    const effectiveFailures = badSessionCount ?? attemptNumber;
    const exhausted = effectiveFailures > maxRetries;
    return {
      action: 'RETRY_BAD_SESSION_500',
      sourceType: 'BAILEYS_ENUM',
      nextState: exhausted ? 'DEGRADED' : 'RETRYING',
      shouldRetry: !exhausted,
      maxRetries,
      baseDelayMs: exhausted ? 0 : schedule[Math.min(Math.max(0, effectiveFailures - 1), schedule.length - 1)],
      refreshWaVersion: false,
      archiveAndClearCreds: false,
      preserveCreds: true,
      urgentOpsAlert: exhausted,
      clinicAlertMessage: exhausted
        ? 'WhatsApp session experienced repeated session errors (code 500) within 30 minutes and has been paused in DEGRADED state. Operations has been alerted.'
        : undefined,
      diagnosticLabel: exhausted ? 'BAILEYS_500_BAD_SESSION_LOOP' : 'BAILEYS_500_BAD_SESSION',
    };
  }

  // 8. 503 unavailableService — slower bounded backoff (max 5)
  if (statusCode === DisconnectReason.unavailableService) {
    const schedule = [30_000, 60_000, 120_000, 300_000, 600_000];
    const maxRetries = 5;
    const exhausted = attemptNumber > maxRetries;
    return {
      action: 'RETRY_BACKOFF_503',
      sourceType: 'BAILEYS_ENUM',
      nextState: exhausted ? 'RETRY_EXHAUSTED' : 'RETRYING',
      shouldRetry: !exhausted,
      maxRetries,
      baseDelayMs: exhausted ? 0 : schedule[Math.min(attemptNumber - 1, schedule.length - 1)],
      refreshWaVersion: false,
      archiveAndClearCreds: false,
      preserveCreds: true,
      urgentOpsAlert: exhausted,
      clinicAlertMessage: exhausted
        ? 'WhatsApp servers are temporarily unavailable (code 503). Automatic retries paused; will probe again later.'
        : undefined,
      diagnosticLabel: 'BAILEYS_503_UNAVAILABLE',
    };
  }

  // 9. 408 timedOut/connectionLost, 428 connectionClosed, or raw transport drop — bounded backoff (max 5)
  const schedule = [10_000, 30_000, 60_000, 120_000, 300_000];
  const maxRetries = 5;
  const exhausted = attemptNumber > maxRetries;
  const isKnownEnum =
    statusCode === DisconnectReason.timedOut ||
    statusCode === DisconnectReason.connectionLost ||
    statusCode === DisconnectReason.connectionClosed ||
    statusCode === DisconnectReason.restartRequired;

  return {
    action: 'RETRY_BACKOFF_TRANSIENT',
    sourceType: isKnownEnum ? 'BAILEYS_ENUM' : 'TRANSPORT_UNKNOWN',
    nextState: exhausted ? 'RETRY_EXHAUSTED' : 'RETRYING',
    shouldRetry: !exhausted,
    maxRetries,
    baseDelayMs: exhausted ? 0 : schedule[Math.min(attemptNumber - 1, schedule.length - 1)],
    refreshWaVersion: false,
    archiveAndClearCreds: false,
    preserveCreds: true,
    urgentOpsAlert: false,
    clinicAlertMessage: exhausted
      ? `WhatsApp connection is temporarily offline after ${maxRetries} reconnect attempts. Please check your phone's internet connection.`
      : undefined,
    diagnosticLabel: `TRANSIENT_${statusCode ?? 'UNKNOWN'}`,
  };
}

/**
 * Determines whether the background watchdog is permitted to revive a clinic session.
 * Prevents the watchdog from defeating bounded retry caps or looping on terminal auth errors.
 */
export function isWatchdogEligible(params: {
  state: ClinicConnectionHealthState;
  hasActiveRetryTimer: boolean;
  retryExhaustedAt?: number | null;
  dailyProbeCount?: number;
  now?: number;
}): boolean {
  const {
    state,
    hasActiveRetryTimer,
    retryExhaustedAt = null,
    dailyProbeCount = 0,
    now = Date.now(),
  } = params;

  if (hasActiveRetryTimer) return false;
  if (state === 'CONNECTED_HEALTHY' || state === 'CONNECTING') return false;
  if (TERMINAL_NON_WATCHDOG_STATES.has(state)) return false;
  if (state === 'DEGRADED') return false;

  if (state === 'RETRY_EXHAUSTED') {
    if (dailyProbeCount >= MAX_WATCHDOG_PROBES_PER_DAY) return false;
    if (retryExhaustedAt && now - retryExhaustedAt < RETRY_EXHAUSTED_COOLDOWN_MS) {
      return false;
    }
    return true;
  }

  return true;
}
