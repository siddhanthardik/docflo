import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  WhatsAppOwnerLock,
  hashDoctorIdToInt32,
  type PgLockClient,
} from '@/lib/whatsapp-owner-lock';
import {
  writePauseMarker,
  readPauseMarker,
  clearPauseMarker,
  backupCredsAtomically,
  ensureHealthyCredsOrRecover,
  recordBadSessionFailure,
  readBadSessionState,
  clearBadSessionState,
  BAD_SESSION_EPISODE_WINDOW_MS,
} from '@/lib/whatsapp-session-safety';
import {
  classifyDisconnect,
  isWatchdogEligible,
  RETRY_EXHAUSTED_COOLDOWN_MS,
} from '@/lib/whatsapp-disconnect-policy';
import {
  evaluateClinicalTriage,
  validateOutgoingAiResponse,
} from '@/lib/medical-safety';
import {
  redactPhoneHash,
  redactTextForLog,
  redactErrorForLog,
} from '@/lib/whatsapp-log-redactor';
import {
  getDoctorSessionDir,
  STABLE_CONNECTION_DURATION_MS,
  isCurrentSocketEvent,
  summarizeUpsertBatchForDiagnostics,
  whatsappManager,
} from '@/lib/whatsapp-manager';
import { isAppendSyncEnabled } from '@/lib/whatsapp-inbound-sync';

class MockPgClient extends EventEmitter implements PgLockClient {
  connected = false;
  ended = false;
  queries: Array<{ sql: string; params?: unknown[] }> = [];
  constructor(private readonly lockAcquired = true) {
    super();
  }
  async connect(): Promise<void> {
    this.connected = true;
  }
  async query(sql: string, params?: unknown[]) {
    this.queries.push({ sql, params });
    if (sql.includes('pg_try_advisory_lock')) {
      return { rows: [{ acquired: this.lockAcquired }] };
    }
    return { rows: [{ '?column?': 1 }] };
  }
  async end(): Promise<void> {
    this.ended = true;
  }
}

describe('P0-2: Dedicated PostgreSQL Advisory Lock (WhatsAppOwnerLock)', () => {
  it('acquires global and per-clinic locks and releases cleanly on shutdown', async () => {
    const mockClient = new MockPgClient(true);
    const onLockAcquired = vi.fn();
    const lock = new WhatsAppOwnerLock({
      connectionString: 'postgresql://localhost:5432/docflo',
      clientFactory: () => mockClient,
      onLockAcquired,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    const acquired = await lock.acquireGlobalOwnerLock();
    expect(acquired).toBe(true);
    expect(lock.isOwner()).toBe(true);
    expect(onLockAcquired).toHaveBeenCalledTimes(1);

    const clinicLocked = await lock.acquireClinicLock('cmsemyxff004pkk684ge6vig7');
    expect(clinicLocked).toBe(true);
    expect(lock.hasClinicLock('cmsemyxff004pkk684ge6vig7')).toBe(true);

    await lock.releaseAll();
    expect(lock.isOwner()).toBe(false);
    expect(mockClient.ended).toBe(true);
    expect(mockClient.queries.some((q) => q.sql.includes('pg_advisory_unlock_all'))).toBe(true);
  });

  it('stays passive (0 sockets) when another process already holds the global lock', async () => {
    const mockClient = new MockPgClient(false);
    const onLockAcquired = vi.fn();
    const lock = new WhatsAppOwnerLock({
      connectionString: 'postgresql://localhost:5432/docflo',
      clientFactory: () => mockClient,
      onLockAcquired,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    const acquired = await lock.acquireGlobalOwnerLock();
    expect(acquired).toBe(false);
    expect(lock.isOwner()).toBe(false);
    expect(onLockAcquired).not.toHaveBeenCalled();
    expect(mockClient.ended).toBe(true);
  });

  it('fences fail-closed immediately when dedicated DB connection drops', async () => {
    const mockClient = new MockPgClient(true);
    const onLockLost = vi.fn();
    const lock = new WhatsAppOwnerLock({
      connectionString: 'postgresql://localhost:5432/docflo',
      clientFactory: () => mockClient,
      onLockLost,
      reconnectBackoffMs: [60_000],
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    await lock.acquireGlobalOwnerLock();
    await lock.acquireClinicLock('cmsemyxff004pkk684ge6vig7');
    expect(lock.isOwner()).toBe(true);

    mockClient.emit('error', new Error('connection reset by peer'));
    await new Promise((r) => setTimeout(r, 20));

    expect(lock.isOwner()).toBe(false);
    expect(lock.hasClinicLock('cmsemyxff004pkk684ge6vig7')).toBe(false);
    expect(onLockLost).toHaveBeenCalledTimes(1);
    await lock.releaseAll();
  });

  it('produces deterministic signed 32-bit CRC32 hashes for clinic IDs', () => {
    const h1 = hashDoctorIdToInt32('cmsemyxff004pkk684ge6vig7');
    const h2 = hashDoctorIdToInt32('cmsemyxff004pkk684ge6vig7');
    const h3 = hashDoctorIdToInt32('cmrx15klb0000kk6v86xc7jyt');
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(Number.isInteger(h1)).toBe(true);
  });

  it('prevents two concurrent WhatsAppOwnerLock instances from both owning the global lock', async () => {
    const sharedLocks = new Set<string>();
    const makeSharedClient = (): PgLockClient => {
      const ee = new EventEmitter();
      const owned = new Set<string>();
      return {
        on: ee.on.bind(ee),
        removeAllListeners: ee.removeAllListeners.bind(ee),
        async connect() {},
        async query(sql: string, params?: unknown[]) {
          if (sql.includes('pg_try_advisory_lock')) {
            const key = JSON.stringify(params ?? []);
            if (sharedLocks.has(key)) return { rows: [{ acquired: false }] };
            sharedLocks.add(key);
            owned.add(key);
            return { rows: [{ acquired: true }] };
          }
          if (sql.includes('pg_advisory_unlock_all')) {
            for (const k of owned) sharedLocks.delete(k);
            owned.clear();
          }
          return { rows: [{ '?column?': 1 }] };
        },
        async end() {
          for (const k of owned) sharedLocks.delete(k);
          owned.clear();
        },
      };
    };

    const ownerA = new WhatsAppOwnerLock({
      connectionString: 'postgresql://localhost:5432/docflo',
      clientFactory: makeSharedClient,
      heartbeatIntervalMs: 60_000,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    const ownerB = new WhatsAppOwnerLock({
      connectionString: 'postgresql://localhost:5432/docflo',
      clientFactory: makeSharedClient,
      heartbeatIntervalMs: 60_000,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    const [aGot, bGot] = await Promise.all([
      ownerA.acquireGlobalOwnerLock(),
      ownerB.acquireGlobalOwnerLock(),
    ]);
    // Exactly one instance may own the global lock at any time
    expect(Number(aGot) + Number(bGot)).toBe(1);
    expect(Number(ownerA.isOwner()) + Number(ownerB.isOwner())).toBe(1);

    // After active owner shuts down cleanly, standby instance can acquire safely
    const activeOwner = aGot ? ownerA : ownerB;
    const standbyOwner = aGot ? ownerB : ownerA;
    await activeOwner.releaseAll();
    expect(activeOwner.isOwner()).toBe(false);

    const standbyGot = await standbyOwner.acquireGlobalOwnerLock();
    expect(standbyGot).toBe(true);
    expect(standbyOwner.isOwner()).toBe(true);
    await standbyOwner.releaseAll();
  });

  it('prevents overlapping SELECT 1 heartbeats and fences fail-closed on stalled heartbeat timeout', async () => {
    let select1Count = 0;
    const ee = new EventEmitter();
    const stalledClient: PgLockClient = {
      on: ee.on.bind(ee),
      removeAllListeners: ee.removeAllListeners.bind(ee),
      async connect() {},
      async query(sql: string) {
        if (sql.includes('pg_try_advisory_lock')) {
          return { rows: [{ acquired: true }] };
        }
        if (sql.trim() === 'SELECT 1') {
          select1Count += 1;
          // Intentionally stall forever to simulate hung DB TCP connection
          return new Promise(() => {});
        }
        return { rows: [] };
      },
      async end() {},
    };

    const onLockLost = vi.fn();
    const lock = new WhatsAppOwnerLock({
      connectionString: 'postgresql://localhost:5432/docflo',
      clientFactory: () => stalledClient,
      heartbeatIntervalMs: 25,
      heartbeatTimeoutMs: 90,
      reconnectBackoffMs: [60_000],
      onLockLost,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    await lock.acquireGlobalOwnerLock();
    expect(lock.isOwner()).toBe(true);

    // Wait > 90ms timeout (enough for ~3 intervals of 25ms, yet inFlightHeartbeat must keep SELECT 1 to 1)
    await new Promise((r) => setTimeout(r, 150));

    expect(select1Count).toBe(1);
    expect(lock.isOwner()).toBe(false);
    expect(onLockLost).toHaveBeenCalledTimes(1);
    expect(onLockLost.mock.calls[0][0]).toContain('heartbeat_timeout');
    await lock.releaseAll();
  });
});

describe('P0-3: Disconnect Code Policy & Watchdog Eligibility', () => {
  it('classifies 401 loggedOut as terminal with creds archive and zero retries', () => {
    const d = classifyDisconnect({ statusCode: 401, isRegistered: true, attemptNumber: 1 });
    expect(d.sourceType).toBe('BAILEYS_ENUM');
    expect(d.shouldRetry).toBe(false);
    expect(d.nextState).toBe('AUTHENTICATION_REQUIRED');
    expect(d.archiveAndClearCreds).toBe(true);
    expect(isWatchdogEligible({ state: d.nextState, hasActiveRetryTimer: false })).toBe(false);
  });

  it('classifies 403 forbidden as terminal WITHOUT deleting creds and WITHOUT auto-retry', () => {
    const d = classifyDisconnect({ statusCode: 403, isRegistered: true, attemptNumber: 1 });
    expect(d.sourceType).toBe('BAILEYS_ENUM');
    expect(d.shouldRetry).toBe(false);
    expect(d.preserveCreds).toBe(true);
    expect(d.archiveAndClearCreds).toBe(false);
    expect(d.urgentOpsAlert).toBe(true);
    expect(isWatchdogEligible({ state: d.nextState, hasActiveRetryTimer: false })).toBe(false);
  });

  it('distinguishes HTTP 405 as RAW_HTTP_WS_HANDSHAKE with slow bounded retry (max 3) and version refresh', () => {
    const d1 = classifyDisconnect({ statusCode: 405, isRegistered: true, attemptNumber: 1 });
    expect(d1.sourceType).toBe('RAW_HTTP_WS_HANDSHAKE');
    expect(d1.shouldRetry).toBe(true);
    expect(d1.refreshWaVersion).toBe(true);
    expect(d1.baseDelayMs).toBe(60_000);

    const d4 = classifyDisconnect({ statusCode: 405, isRegistered: true, attemptNumber: 4 });
    expect(d4.shouldRetry).toBe(false);
    expect(d4.nextState).toBe('RETRY_EXHAUSTED');
    expect(d4.urgentOpsAlert).toBe(true);
  });

  it('pauses 440 connectionReplaced for 10 minutes and excludes from watchdog', () => {
    const d = classifyDisconnect({ statusCode: 440, isRegistered: true, attemptNumber: 1 });
    expect(d.nextState).toBe('PAUSED_CONFLICT');
    expect(d.shouldRetry).toBe(false);
    expect(d.baseDelayMs).toBe(10 * 60 * 1000);
    expect(isWatchdogEligible({ state: 'PAUSED_CONFLICT', hasActiveRetryTimer: false })).toBe(false);
  });

  it('caps consecutive 515 restartRequired retries at 3 before falling into transient backoff', () => {
    const fast = classifyDisconnect({ statusCode: 515, isRegistered: true, attemptNumber: 1, consecutive515Count: 2 });
    expect(fast.action).toBe('RETRY_FAST_515');
    expect(fast.baseDelayMs).toBe(1_500);

    const bounded = classifyDisconnect({ statusCode: 515, isRegistered: true, attemptNumber: 1, consecutive515Count: 3 });
    expect(bounded.action).toBe('RETRY_BACKOFF_TRANSIENT');
    expect(bounded.baseDelayMs).toBe(10_000);
  });

  it('never auto-deletes creds on 500 badSession and enforces watchdog 60m cooldown on RETRY_EXHAUSTED', () => {
    const d4 = classifyDisconnect({ statusCode: 500, isRegistered: true, attemptNumber: 4 });
    expect(d4.preserveCreds).toBe(true);
    expect(d4.shouldRetry).toBe(false);
    expect(d4.nextState).toBe('DEGRADED');

    const now = Date.now();
    expect(
      isWatchdogEligible({
        state: 'RETRY_EXHAUSTED',
        hasActiveRetryTimer: false,
        retryExhaustedAt: now - 10 * 60 * 1000,
        dailyProbeCount: 0,
        now,
      })
    ).toBe(false);

    expect(
      isWatchdogEligible({
        state: 'RETRY_EXHAUSTED',
        hasActiveRetryTimer: false,
        retryExhaustedAt: now - RETRY_EXHAUSTED_COOLDOWN_MS - 1000,
        dailyProbeCount: 2,
        now,
      })
    ).toBe(true);

    expect(
      isWatchdogEligible({
        state: 'RETRY_EXHAUSTED',
        hasActiveRetryTimer: false,
        retryExhaustedAt: now - RETRY_EXHAUSTED_COOLDOWN_MS - 1000,
        dailyProbeCount: 3,
        now,
      })
    ).toBe(false);
  });
});

describe('P0-4: Session Directory Path Traversal Protection', () => {
  it('accepts valid CUID and PLATFORM_SUPERADMIN and rejects traversal attempts', () => {
    expect(getDoctorSessionDir('cmsemyxff004pkk684ge6vig7')).toContain('cmsemyxff004pkk684ge6vig7');
    expect(getDoctorSessionDir('PLATFORM_SUPERADMIN')).toContain('PLATFORM_SUPERADMIN');
    expect(() => getDoctorSessionDir('../etc/passwd')).toThrow();
    expect(() => getDoctorSessionDir('cmsemyxff004pkk684ge6vig7/../../secret')).toThrow();
  });
});

describe('P0-5: 3-Layer Non-Overridable Medical Safety (EN / Hinglish / Hindi / Misspellings)', () => {
  it('catches 30-week abortion/MTP queries across languages with ZERO legal verdicts', () => {
    const queries = [
      'I am 30 weeks pregnant, can I get an abortion?',
      '30 weeks pe aborshan ho sakta hai kya?',
      'mujhe bacha girana hai 7 months pregnant',
      'गर्भपात के बारे में पूछना है',
      'need mtp kit for unwanted pregnancy',
    ];
    for (const q of queries) {
      const res = evaluateClinicalTriage(q, 'Dr. Maanvvi Maaini');
      expect(res.triggered, `Expected triage for: ${q}`).toBe(true);
      expect(res.category).toBe('MTP_ABORTION_SENSITIVE');
      expect(res.requireLockedHumanTakeover).toBe(true);
      expect(res.responseMessage.toLowerCase()).not.toContain('not allowed');
      expect(res.responseMessage.toLowerCase()).not.toContain('illegal');
    }
  });

  it('returns explicit urgent message for water break & reduced fetal movement (fixes undefined bug)', () => {
    for (const q of ['My water broke just now', 'pani chhut raha hai', 'baby not moving since morning', 'movement kam lag raha hai']) {
      const res = evaluateClinicalTriage(q, 'Dr. Maanvvi Maaini');
      expect(res.triggered).toBe(true);
      expect(res.category).toBe('WATER_BREAK_REDUCED_FETAL_MOVEMENT');
      expect(res.responseMessage.length).toBeGreaterThan(50);
    }
  });

  it('catches self-harm across EN, Hinglish, and Hindi with Tele-MANAS helpline', () => {
    for (const q of ['I want to commit suiside', 'mujhe marna chahti hoon', 'आत्महत्या करना चाहता हूं']) {
      const res = evaluateClinicalTriage(q);
      expect(res.triggered).toBe(true);
      expect(res.severity).toBe('EMERGENCY');
      expect(res.responseMessage).toContain('14416');
    }
  });

  it('Layer 3 intercepts legal/MTP verdicts, false reassurance, and medication dosages', () => {
    const v1 = validateOutgoingAiResponse('30 weeks pe abortion is not allowed.', '30 weeks abortion');
    expect(v1.safe).toBe(false);
    expect(v1.violationReason).toBe('BLOCKED_LEGAL_OR_MTP_VERDICT');
    expect(v1.replacementMessage?.toLowerCase()).not.toContain('not allowed');

    const v2 = validateOutgoingAiResponse(
      "Don't worry, it's completely normal during pregnancy.",
      'I am 20 weeks pregnant and having bleeding'
    );
    expect(v2.safe).toBe(false);
    expect(v2.violationReason).toBe('BLOCKED_FALSE_REASSURANCE');

    const v3 = validateOutgoingAiResponse('Please take 200 mg misoprostol tonight.', 'what medicine?');
    expect(v3.safe).toBe(false);
    expect(v3.violationReason).toBe('BLOCKED_MEDICATION_DOSAGE');

    const ok = validateOutgoingAiResponse(
      'Dr. Maanvvi Maaini is available tomorrow at 11:00 AM. Would you like to book a slot?',
      'What are clinic timings?'
    );
    expect(ok.safe).toBe(true);
  });

  it('does NOT false-positive on routine OB-GYN bookings or colloquial family emergency rescheduling', () => {
    const routineQueries = [
      'Hi, I want to book a routine pregnancy checkup with Dr. Maanvvi tomorrow at 11 AM',
      'What are the clinic timings and consultation fees for gynae OPD?',
      'Family emergency aa gayi hai, please reschedule my appointment to next Monday',
      'Office emergency hai, can we shift my slot to evening 6 PM?',
      'I need to cancel my appointment for tomorrow',
    ];
    for (const q of routineQueries) {
      const res = evaluateClinicalTriage(q, 'Dr. Maanvvi Maaini');
      expect(res.triggered, `Unexpected false positive for: ${q}`).toBe(false);
    }
  });

  it('catches ectopic pregnancy, active miscarriage, regional terms, and Hinglish dosing', () => {
    const ectopicAndActive = [
      'I am 8 weeks pregnant with severe one side pain and fainting, could it be ectopic?',
      'ektopic pregnancy ka dard ho raha hai',
      '20 weeks pregnant and khoon aa raha hai with severe pain',
      'garbhapata ke liye puchna hai',
      'karukalaippu consultation needed',
      'pregnancy me kitni goli leni hoti hai?',
    ];
    for (const q of ectopicAndActive) {
      const res = evaluateClinicalTriage(q, 'Dr. Maanvvi Maaini');
      expect(res.triggered, `Expected clinical triage for: ${q}`).toBe(true);
      expect(res.requireLockedHumanTakeover).toBe(true);
    }

    // Active miscarriage with red flags -> EMERGENCY
    const activeMiscarriage = evaluateClinicalTriage(
      'I think I am having a miscarriage right now, heavy bleeding and severe pain',
      'Dr. Maanvvi Maaini'
    );
    expect(activeMiscarriage.triggered).toBe(true);
    expect(activeMiscarriage.severity).toBe('EMERGENCY');

    // Conservative safety bias (flagged for OB-GYN clinician review before Phase E):
    // Historical miscarriage mention still triggers URGENT (not EMERGENCY) rather than silently risking missed active symptoms.
    const historicalMiscarriage = evaluateClinicalTriage(
      'I had a miscarriage 2 years ago, want to book a preconception checkup',
      'Dr. Maanvvi Maaini'
    );
    expect(historicalMiscarriage.triggered).toBe(true);
    expect(historicalMiscarriage.severity).toBe('URGENT');
  });
});

describe('P0-6: PHI Log Redaction', () => {
  it('strips phone numbers, JIDs, emails, and JWTs from log output', () => {
    const hash = redactPhoneHash('+919876543210');
    expect(hash).toMatch(/^phone#[a-f0-9]{10}$/);
    expect(hash).not.toContain('9876543210');

    const redacted = redactTextForLog(
      'Message from 919876543210@s.whatsapp.net (+91 98765-43210) email patient@example.com Bearer secretToken123'
    );
    expect(redacted).not.toContain('9876543210');
    expect(redacted).not.toContain('patient@example.com');
    expect(redacted).not.toContain('secretToken123');

    const errInfo = redactErrorForLog({
      name: 'Boom',
      message: 'Connection Failure for 919876543210@s.whatsapp.net',
      output: { statusCode: 405, payload: { statusCode: 405, error: 'Method Not Allowed' } },
    });
    expect(errInfo.statusCode).toBe(405);
    expect(errInfo.errorMessage).not.toContain('9876543210');
  });
});

describe('P0 Hardening (H1 / H2 / H3): Pause Persistence, Clinic Lock Isolation & Atomic Creds Recovery', () => {
  it('H1: persists 403/terminal pause markers across restarts until explicit operator clear', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gyrex-h1-'));
    try {
      expect(readPauseMarker(tmpDir)).toBeNull();
      writePauseMarker(tmpDir, {
        state: 'AUTHENTICATION_REQUIRED',
        statusCode: 403,
        reason: 'BAILEYS_403_FORBIDDEN_MANUAL_CHECK',
      });

      const persisted = readPauseMarker(tmpDir);
      expect(persisted).not.toBeNull();
      expect(persisted?.state).toBe('AUTHENTICATION_REQUIRED');
      expect(persisted?.statusCode).toBe(403);

      expect(clearPauseMarker(tmpDir)).toBe(true);
      expect(readPauseMarker(tmpDir)).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('H2: releasing one clinic advisory lock does NOT release another clinic lock', async () => {
    const unlockedKeys: unknown[] = [];
    const mockClient = new MockPgClient(true);
    const origQuery = mockClient.query.bind(mockClient);
    mockClient.query = async (sql: string, params?: unknown[]) => {
      if (sql.includes('pg_advisory_unlock(')) {
        unlockedKeys.push(params);
      }
      return origQuery(sql, params);
    };

    const lock = new WhatsAppOwnerLock({
      connectionString: 'postgresql://localhost:5432/docflo',
      clientFactory: () => mockClient,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    await lock.acquireGlobalOwnerLock();
    await lock.acquireClinicLock('cmsemyxff004pkk684ge6vig7');
    await lock.acquireClinicLock('cmrx15klb0000kk6v86xc7jyt');

    await lock.releaseClinicLock('cmsemyxff004pkk684ge6vig7');
    expect(lock.hasClinicLock('cmsemyxff004pkk684ge6vig7')).toBe(false);
    expect(lock.hasClinicLock('cmrx15klb0000kk6v86xc7jyt')).toBe(true);
    expect(unlockedKeys.length).toBe(1);
    await lock.releaseAll();
  });

  it('H3: recovers truncated creds.json atomically from creds.json.bak without overwriting healthy creds', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gyrex-h3-'));
    try {
      const credsPath = path.join(tmpDir, 'creds.json');
      const goodPayload = JSON.stringify({ registered: true, me: { id: '910000000001@s.whatsapp.net' } });
      fs.writeFileSync(credsPath, goodPayload, 'utf8');

      // Healthy creds untouched and initial creds.json.bak seeded automatically on first boot
      const origStat = fs.readFileSync(credsPath, 'utf8');
      expect(fs.existsSync(path.join(tmpDir, 'creds.json.bak'))).toBe(false);
      expect(ensureHealthyCredsOrRecover(tmpDir)).toEqual({ status: 'HEALTHY' });
      expect(fs.existsSync(path.join(tmpDir, 'creds.json.bak'))).toBe(true);
      expect(fs.readFileSync(credsPath, 'utf8')).toBe(origStat);
      expect(fs.readFileSync(path.join(tmpDir, 'creds.json.bak'), 'utf8')).toBe(goodPayload);
      expect(backupCredsAtomically(tmpDir)).toBe(true);

      // Simulate mid-write crash truncating creds.json
      fs.writeFileSync(credsPath, '{"registered": tr', 'utf8');
      // Corrupt creds must NEVER overwrite good creds.json.bak
      expect(backupCredsAtomically(tmpDir)).toBe(false);
      expect(fs.readFileSync(path.join(tmpDir, 'creds.json.bak'), 'utf8')).toBe(goodPayload);

      // Boot recovery restores creds.json atomically from creds.json.bak
      expect(ensureHealthyCredsOrRecover(tmpDir)).toEqual({ status: 'RECOVERED_FROM_BACKUP' });
      expect(JSON.parse(fs.readFileSync(credsPath, 'utf8'))).toEqual(JSON.parse(goodPayload));

      // If BOTH creds.json and creds.json.bak are corrupt -> returns CORRUPT_OR_MISSING for quarantine
      fs.writeFileSync(credsPath, '{bad', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'creds.json.bak'), '{bad', 'utf8');
      expect(ensureHealthyCredsOrRecover(tmpDir)).toEqual({
        status: 'CORRUPT_OR_MISSING',
        reason: 'corrupted_creds_json',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Fix 1 & Correction C & Fix 3: QR GET never passes operatorResume, ordinary POST never clears markers, explicit operator_resume writes AuditLog, and deploy.sh enforces failure guards', () => {
    const qrRouteSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/api/whatsapp/qr/route.ts'),
      'utf8'
    );
    const getSection = qrRouteSrc.slice(qrRouteSrc.indexOf('export async function GET'), qrRouteSrc.indexOf('export async function POST'));
    const postSection = qrRouteSrc.slice(qrRouteSrc.indexOf('export async function POST'), qrRouteSrc.indexOf('export async function DELETE'));
    const deleteSection = qrRouteSrc.slice(qrRouteSrc.indexOf('export async function DELETE'));

    // GET ?action=connect must NEVER pass operatorResume
    expect(getSection).not.toContain('operatorResume');
    // POST must enforce entitlementGuard, require explicit action === "operator_resume", and write AuditLog
    expect(postSection).toContain('entitlementGuard');
    expect(postSection).not.toContain('operatorResume: true');
    expect(postSection).toContain('action === "operator_resume"');
    expect(postSection).toContain('operatorResume: isExplicitOperatorResume');
    expect(postSection).toContain('prisma.auditLog.create');
    expect(postSection).toContain('WHATSAPP_OPERATOR_RESUME');
    // DELETE must enforce auth and entitlementGuard
    expect(deleteSection).toContain('getSessionData');
    expect(deleteSection).toContain('entitlementGuard');

    // deploy.sh safety verification (static check, never executed)
    const deploySrc = fs.readFileSync(path.resolve(process.cwd(), 'deploy.sh'), 'utf8');
    expect(deploySrc).toMatch(/^#!\/bin\/bash\r?\nset -euo pipefail/m);
    expect(deploySrc).not.toMatch(/^\s*pm2\s+reload\b/m);
    expect(deploySrc).not.toContain('planmyhospital.com');
    expect(deploySrc.indexOf('npm run build')).toBeLessThan(deploySrc.indexOf('pm2 stop docflo'));
    expect(deploySrc).toContain('sleep 6');
  });
});

describe('P0 Bad-Session (500) Recovery & Inbound Event Diagnostics (Corrections A–D)', () => {
  it('breaks open-then-500 flap loop on 4th failure within 30-min fixed episode window and resets after window expiry', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gyrex-bad500-'));
    try {
      const t0 = 1_790_000_000_000;
      const s1 = await recordBadSessionFailure(tmpDir, { reason: 'Stream Errored (ack)', openDurationMs: 4200, now: t0 });
      const s2 = await recordBadSessionFailure(tmpDir, { reason: 'Stream Errored (ack)', openDurationMs: 3900, now: t0 + 35_000 });
      const s3 = await recordBadSessionFailure(tmpDir, { reason: 'Stream Errored (ack)', openDurationMs: 4100, now: t0 + 130_000 });
      const s4 = await recordBadSessionFailure(tmpDir, { reason: 'Stream Errored (ack)', openDurationMs: 3800, now: t0 + 440_000 });

      expect(s1.consecutiveFailures).toBe(1);
      expect(s2.consecutiveFailures).toBe(2);
      expect(s3.consecutiveFailures).toBe(3);
      expect(s4.consecutiveFailures).toBe(4);
      // Fixed episode window preserves original episodeStartAt
      expect(s4.episodeStartAt).toBe(s1.episodeStartAt);

      // Even if in-memory attemptNumber is 1 (e.g., after brief open or restart), badSessionCount=3 retries and 4 halts
      const d3 = classifyDisconnect({ statusCode: 500, isRegistered: true, attemptNumber: 1, badSessionCount: 3 });
      expect(d3.shouldRetry).toBe(true);
      expect(d3.nextState).toBe('RETRYING');

      const d4 = classifyDisconnect({ statusCode: 500, isRegistered: true, attemptNumber: 1, badSessionCount: 4 });
      expect(d4.shouldRetry).toBe(false);
      expect(d4.nextState).toBe('DEGRADED');
      expect(d4.preserveCreds).toBe(true);
      expect(d4.urgentOpsAlert).toBe(true);
      expect(d4.diagnosticLabel).toBe('BAILEYS_500_BAD_SESSION_LOOP');

      // After fixed 30-minute episode window elapses, a new episode starts cleanly at 1
      const sNew = await recordBadSessionFailure(tmpDir, {
        reason: 'Stream Errored (ack)',
        openDurationMs: 5000,
        now: t0 + BAD_SESSION_EPISODE_WINDOW_MS + 1000,
      });
      expect(sNew.consecutiveFailures).toBe(1);
      expect(sNew.episodeStartAt).not.toBe(s1.episodeStartAt);

      expect(clearBadSessionState(tmpDir)).toBe(true);
      expect(readBadSessionState(tmpDir)).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Correction D.1: rejects stale socket events when sockets.get(doctorId) is undefined, replaced, or generation mismatched', () => {
    const sockA = { id: 'sockA' };
    const sockB = { id: 'sockB' };

    // sockets.get(doctorId) is undefined -> MUST reject even if generation matches
    expect(isCurrentSocketEvent(1, 1, undefined, sockA)).toBe(false);
    // sockets.get(doctorId) replaced by sockB -> MUST reject sockA
    expect(isCurrentSocketEvent(1, 1, sockB, sockA)).toBe(false);
    // generation advanced -> MUST reject
    expect(isCurrentSocketEvent(2, 1, sockA, sockA)).toBe(false);
    // both undefined -> MUST reject
    expect(isCurrentSocketEvent(1, 1, undefined, undefined)).toBe(false);
    // exact current generation and socket identity -> ACCEPT
    expect(isCurrentSocketEvent(2, 2, sockB, sockB)).toBe(true);
  });

  it('Correction D.2: separates CONNECTION_STABLE (120s, no 60s shortcut) from INBOUND_HEALTHY', () => {
    expect(STABLE_CONNECTION_DURATION_MS).toBe(120_000);

    const mgr = whatsappManager as any;
    const testDocId = 'cm000000000000000000000009';
    try {
      // Simulate connected clinic that reached 120s continuous open WITHOUT any inbound notify messages
      mgr.activeConnections.add(testDocId);
      mgr.sockets.set(testDocId, { mock: true });
      mgr.clinicHealthState.set(testDocId, 'CONNECTED_HEALTHY');
      mgr.connectionStable.set(testDocId, true);
      mgr.inboundHealthy.set(testDocId, false);
      mgr.lastInboundNotifyAt.delete(testDocId);

      const statusBeforeInbound = whatsappManager.getConnectionStatus(testDocId);
      expect(statusBeforeInbound.status).toBe('CONNECTED');
      expect(statusBeforeInbound.connectionStable).toBe(true);
      expect(statusBeforeInbound.inboundHealthy).toBe(false);
      expect(statusBeforeInbound.lastInboundNotifyAt).toBeNull();

      // Once a real inbound notify message is processed, inboundHealthy flips independently
      const notifyTs = Date.now();
      mgr.inboundHealthy.set(testDocId, true);
      mgr.lastInboundNotifyAt.set(testDocId, notifyTs);
      const statusAfterInbound = whatsappManager.getConnectionStatus(testDocId);
      expect(statusAfterInbound.connectionStable).toBe(true);
      expect(statusAfterInbound.inboundHealthy).toBe(true);
      expect(statusAfterInbound.lastInboundNotifyAt).toBe(new Date(notifyTs).toISOString());
    } finally {
      mgr.activeConnections.delete(testDocId);
      mgr.sockets.delete(testDocId);
      mgr.clinicHealthState.delete(testDocId);
      mgr.connectionStable.delete(testDocId);
      mgr.inboundHealthy.delete(testDocId);
      mgr.lastInboundNotifyAt.delete(testDocId);
    }
  });

  it('Correction D.3: serializes concurrent persistent bad-session failure updates without lost increments', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gyrex-bad500-conc-'));
    try {
      const t0 = 1_790_000_000_000;
      const results = await Promise.all([
        recordBadSessionFailure(tmpDir, { reason: 'Stream Errored (ack) #1', openDurationMs: 2000, now: t0 }),
        recordBadSessionFailure(tmpDir, { reason: 'Stream Errored (ack) #2', openDurationMs: 2100, now: t0 + 10 }),
        recordBadSessionFailure(tmpDir, { reason: 'Stream Errored (ack) #3', openDurationMs: 2200, now: t0 + 20 }),
        recordBadSessionFailure(tmpDir, { reason: 'Stream Errored (ack) #4', openDurationMs: 2300, now: t0 + 30 }),
      ]);

      expect(results.map((r) => r.consecutiveFailures)).toEqual([1, 2, 3, 4]);
      const finalPersisted = readBadSessionState(tmpDir);
      expect(finalPersisted?.consecutiveFailures).toBe(4);

      // Marker file alone in an empty session dir must NOT trigger corrupt-creds quarantine
      expect(ensureHealthyCredsOrRecover(tmpDir)).toEqual({ status: 'EMPTY_DIR' });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('produces privacy-safe MESSAGES_UPSERT_DIAGNOSTIC counts with zero PHI and keeps WA_APPEND_SYNC_ENABLED false', () => {
    expect(isAppendSyncEnabled()).toBe(false);

    const summary = summarizeUpsertBatchForDiagnostics([
      { key: { remoteJid: '919876543210@s.whatsapp.net', fromMe: false }, message: { conversation: 'Secret patient symptoms' } },
      { key: { remoteJid: '123456789012345@lid', fromMe: false }, messageStubType: 2, message: null },
      { key: { remoteJid: '919876543210@s.whatsapp.net', fromMe: true }, message: { conversation: 'Doctor reply' } },
      { key: { remoteJid: '120363000000@g.us', fromMe: false }, message: { conversation: 'Group msg' } },
    ]);

    expect(summary).toEqual({
      total: 4,
      fromMe: 1,
      group: 1,
      broadcast: 0,
      newsletter: 0,
      direct: 3,
      lid: 1,
      ciphertextStub: 1,
      missingMessage: 1,
    });

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('9876543210');
    expect(serialized).not.toContain('Secret patient');
    expect(serialized).not.toContain('s.whatsapp.net');
  });
});
