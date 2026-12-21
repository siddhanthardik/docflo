import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import {
  WhatsAppOwnerLock,
  hashDoctorIdToInt32,
  type PgLockClient,
} from '@/lib/whatsapp-owner-lock';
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
import { getDoctorSessionDir } from '@/lib/whatsapp-manager';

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
