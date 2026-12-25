import { Client } from 'pg';

export const LOCK_GLOBAL_WA_OWNER = '748392011001';
export const LOCK_NS_CLINIC = 748392;

export interface PgLockClient {
  connect(): Promise<void>;
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
  on(event: 'error' | 'end', listener: (...args: unknown[]) => void): void;
  removeAllListeners?(event?: string): void;
}

export interface WhatsAppOwnerLockOptions {
  connectionString?: string;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  reconnectBackoffMs?: number[];
  clientFactory?: (connectionString: string) => PgLockClient;
  onLockAcquired?: () => void | Promise<void>;
  onLockLost?: (reason: string) => void | Promise<void>;
  logger?: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
}

/**
 * Deterministic signed 32-bit CRC32 hash for PostgreSQL two-key advisory locks:
 * pg_try_advisory_lock(LOCK_NS_CLINIC, hashDoctorIdToInt32(doctorId))
 */
export function hashDoctorIdToInt32(doctorId: string): number {
  let crc = 0xffffffff;
  for (let i = 0; i < doctorId.length; i++) {
    crc ^= doctorId.charCodeAt(i);
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) | 0;
}

/**
 * Dedicated, non-pooled PostgreSQL advisory lock manager for the single WhatsApp owner.
 *
 * Why a dedicated pg.Client instead of Prisma:
 * PostgreSQL session-level advisory locks are bound to a single TCP database session.
 * Prisma routes queries across a connection pool and cannot guarantee session affinity.
 *
 * Fail-closed fencing:
 * If the dedicated DB connection drops or heartbeat times out, PostgreSQL automatically
 * releases the session advisory locks. We immediately fence the local owner (pause
 * watchdog/timers and cleanly end local Baileys sockets without logout) until the lock
 * is cleanly re-acquired.
 */
export class WhatsAppOwnerLock {
  private client: PgLockClient | null = null;
  private lockHeld = false;
  private heldClinicLocks = new Set<string>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private inFlightHeartbeat = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private shuttingDown = false;
  private acquiring = false;

  private readonly connectionString: string;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly reconnectBackoffMs: number[];
  private readonly clientFactory: (connectionString: string) => PgLockClient;
  private readonly onLockAcquired?: () => void | Promise<void>;
  private readonly onLockLost?: (reason: string) => void | Promise<void>;
  private readonly log: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };

  constructor(options: WhatsAppOwnerLockOptions = {}) {
    this.connectionString = options.connectionString ?? process.env.DATABASE_URL ?? '';
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 30_000;
    this.reconnectBackoffMs = options.reconnectBackoffMs ?? [5_000, 15_000, 30_000];
    this.clientFactory =
      options.clientFactory ??
      ((cs: string) =>
        new Client({
          connectionString: cs,
          keepAlive: true,
          keepAliveInitialDelayMillis: 10_000,
          application_name: 'gyrex-whatsapp-owner-lock',
        }) as unknown as PgLockClient);
    this.onLockAcquired = options.onLockAcquired;
    this.onLockLost = options.onLockLost;
    this.log = options.logger ?? {
      info: (m) => console.log(`[WhatsAppOwnerLock] ${m}`),
      warn: (m) => console.warn(`[WhatsAppOwnerLock] ${m}`),
      error: (m) => console.error(`[WhatsAppOwnerLock] ${m}`),
    };
  }

  isOwner(): boolean {
    return this.lockHeld && !this.shuttingDown && this.client !== null;
  }

  hasClinicLock(doctorId: string): boolean {
    return this.isOwner() && this.heldClinicLocks.has(doctorId);
  }

  /**
   * Attempts to open a dedicated PostgreSQL connection and acquire the global
   * WhatsApp owner advisory lock. Never throws on contention — returns false cleanly.
   */
  async acquireGlobalOwnerLock(): Promise<boolean> {
    if (this.shuttingDown) return false;
    if (this.lockHeld && this.client) return true;
    if (this.acquiring) return false;

    if (!this.connectionString) {
      this.log.error('DATABASE_URL is not configured; cannot acquire WhatsApp owner lock (fail-closed).');
      return false;
    }

    this.acquiring = true;
    let candidate: PgLockClient | null = null;
    try {
      candidate = this.clientFactory(this.connectionString);
      await candidate.connect();

      const res = await candidate.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [
        LOCK_GLOBAL_WA_OWNER,
      ]);
      const acquired = Boolean(res.rows?.[0]?.acquired);

      if (!acquired) {
        this.log.warn('WA_OWNER_LOCK_HELD_ELSEWHERE: Another process owns WhatsApp sessions. Staying passive (0 sockets).');
        try {
          await candidate.end();
        } catch {
          // Ignore close error
        }
        return false;
      }

      this.client = candidate;
      this.lockHeld = true;
      this.reconnectAttempt = 0;

      const activeClient = candidate;
      activeClient.on('error', (err: unknown) => {
        if (this.client !== activeClient) return;
        const msg = err instanceof Error ? err.message : 'DB socket error';
        void this.handleConnectionLoss(`pg_client_error:${msg}`);
      });

      activeClient.on('end', () => {
        if (this.client !== activeClient) return;
        void this.handleConnectionLoss('pg_client_ended');
      });

      this.startHeartbeat(activeClient);
      this.log.info('Acquired global WhatsApp owner PostgreSQL advisory lock.');

      if (this.onLockAcquired) {
        try {
          await this.onLockAcquired();
        } catch (cbErr) {
          this.log.error(`onLockAcquired callback error: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`);
        }
      }

      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.error(`Failed to acquire global WhatsApp owner lock: ${msg}`);
      if (candidate) {
        try {
          await candidate.end();
        } catch {
          // Ignore cleanup error
        }
      }
      this.scheduleReconnect();
      return false;
    } finally {
      this.acquiring = false;
    }
  }

  /**
   * Acquires per-clinic advisory lock on the same dedicated PostgreSQL session
   * (defense-in-depth in P0/P1 and sharding-ready for P2).
   */
  async acquireClinicLock(doctorId: string): Promise<boolean> {
    if (!this.isOwner() || !this.client) {
      this.log.warn(`Cannot acquire clinic lock for ${doctorId}: global owner lock not held.`);
      return false;
    }
    if (this.heldClinicLocks.has(doctorId)) {
      return true;
    }

    try {
      const clinicKey = hashDoctorIdToInt32(doctorId);
      const res = await this.client.query(
        'SELECT pg_try_advisory_lock($1::int, $2::int) AS acquired',
        [LOCK_NS_CLINIC, clinicKey]
      );
      const acquired = Boolean(res.rows?.[0]?.acquired);
      if (acquired) {
        this.heldClinicLocks.add(doctorId);
      } else {
        this.log.warn(`Clinic advisory lock for ${doctorId} is held elsewhere. Skipping socket open.`);
      }
      return acquired;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.error(`Clinic lock query failed for ${doctorId}: ${msg}`);
      void this.handleConnectionLoss(`clinic_lock_query_failed:${msg}`);
      return false;
    }
  }

  async releaseClinicLock(doctorId: string): Promise<void> {
    if (!this.heldClinicLocks.has(doctorId)) return;
    this.heldClinicLocks.delete(doctorId);
    if (!this.client) return;
    try {
      const clinicKey = hashDoctorIdToInt32(doctorId);
      await this.client.query('SELECT pg_advisory_unlock($1::int, $2::int)', [
        LOCK_NS_CLINIC,
        clinicKey,
      ]);
    } catch {
      // Ignore unlock error during teardown
    }
  }

  private startHeartbeat(activeClient: PgLockClient) {
    this.stopHeartbeat();
    this.inFlightHeartbeat = false;
    this.heartbeatTimer = setInterval(() => {
      if (this.shuttingDown || this.client !== activeClient) return;
      if (this.inFlightHeartbeat) {
        this.log.warn('Skipping overlapping PostgreSQL advisory lock heartbeat while previous probe is still in flight.');
        return;
      }
      void this.runHeartbeat(activeClient);
    }, this.heartbeatIntervalMs);
    if (this.heartbeatTimer.unref) {
      this.heartbeatTimer.unref();
    }
  }

  private async runHeartbeat(activeClient: PgLockClient): Promise<void> {
    if (this.inFlightHeartbeat || this.shuttingDown || this.client !== activeClient) return;
    this.inFlightHeartbeat = true;
    let timeoutHandle: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        activeClient.query('SELECT 1'),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error('heartbeat_timeout')), this.heartbeatTimeoutMs);
        }),
      ]);
    } catch (err) {
      if (this.client !== activeClient) return;
      const msg = err instanceof Error ? err.message : String(err);
      await this.handleConnectionLoss(`heartbeat_failed:${msg}`);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      this.inFlightHeartbeat = false;
    }
  }

  private stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.inFlightHeartbeat = false;
  }

  private async handleConnectionLoss(reason: string): Promise<void> {
    if (this.shuttingDown) return;
    const wasHeld = this.lockHeld;
    this.lockHeld = false;
    this.heldClinicLocks.clear();
    this.stopHeartbeat();

    const deadClient = this.client;
    this.client = null;
    if (deadClient) {
      try {
        deadClient.removeAllListeners?.('error');
        deadClient.removeAllListeners?.('end');
        await deadClient.end();
      } catch {
        // Ignore close error on already-dead socket
      }
    }

    if (wasHeld) {
      this.log.error(`CRITICAL: Dedicated advisory lock connection lost (${reason}). Fencing local WhatsApp owner.`);
      if (this.onLockLost) {
        try {
          await this.onLockLost(reason);
        } catch (cbErr) {
          this.log.error(`onLockLost callback error: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`);
        }
      }
    }

    this.scheduleReconnect();
  }

  private scheduleReconnect() {
    if (this.shuttingDown || this.reconnectTimer) return;
    const idx = Math.min(this.reconnectAttempt, this.reconnectBackoffMs.length - 1);
    const delayMs = this.reconnectBackoffMs[idx] ?? 30_000;
    this.reconnectAttempt += 1;

    this.log.warn(`Scheduling advisory lock DB reconnect in ${Math.round(delayMs / 1000)}s (attempt #${this.reconnectAttempt})...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.acquireGlobalOwnerLock();
    }, delayMs);
    if (this.reconnectTimer.unref) {
      this.reconnectTimer.unref();
    }
  }

  /**
   * Graceful shutdown: unlock all advisory locks and close dedicated pg.Client.
   */
  async releaseAll(): Promise<void> {
    this.shuttingDown = true;
    this.lockHeld = false;
    this.heldClinicLocks.clear();
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const activeClient = this.client;
    this.client = null;
    if (activeClient) {
      try {
        activeClient.removeAllListeners?.('error');
        activeClient.removeAllListeners?.('end');
        await activeClient.query('SELECT pg_advisory_unlock_all()');
      } catch {
        // Ignore unlock error on shutdown
      }
      try {
        await activeClient.end();
      } catch {
        // Ignore end error on shutdown
      }
    }
    this.log.info('Released all WhatsApp PostgreSQL advisory locks cleanly.');
  }
}
