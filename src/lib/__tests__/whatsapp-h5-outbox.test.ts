import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  WhatsAppOutboxDispatcher,
  MediaSourceUnavailableError,
  buildOutboxIdempotencyKey,
  computeNextDeliveryStatus,
  mapBaileysAckStatus,
  isOutboxEnabled,
  type OutboxRow,
} from '@/lib/whatsapp-outbox';
import {
  evaluateAppendMessage,
  persistInboundWithDeduplication,
  isAppendSyncEnabled,
} from '@/lib/whatsapp-inbound-sync';

/**
 * In-memory mock Prisma client simulating PostgreSQL unique constraints,
 * conditional atomic updateMany leases, and tenant-scoped ChatMessage lookups.
 */
function createMockDb() {
  const outbox = new Map<string, OutboxRow>();
  const chatMessages = new Map<
    string,
    {
      id: string;
      conversationId: string;
      doctorId: string;
      direction: string;
      content: string;
      waMessageId: string | null;
      deliveryStatus: string | null;
      deliveredAt: Date | null;
      readAt: Date | null;
    }
  >();
  let seq = 1;
  let failNextOutboxUpdate = false;

  const matchesWhere = (row: OutboxRow, where: any): boolean => {
    if (!where) return true;
    if (where.id && row.id !== where.id) return false;
    if (where.doctorId && row.doctorId !== where.doctorId) return false;
    if (where.waMessageId && row.waMessageId !== where.waMessageId) return false;
    if (where.status) {
      if (typeof where.status === 'string' && row.status !== where.status) return false;
      if (where.status.in && !where.status.in.includes(row.status)) return false;
    }
    if (where.nextAttemptAt?.lte && row.nextAttemptAt.getTime() > where.nextAttemptAt.lte.getTime()) return false;
    if (where.leaseUntil?.lt) {
      if (!row.leaseUntil || row.leaseUntil.getTime() >= where.leaseUntil.lt.getTime()) return false;
    }
    if (where.OR) {
      const anyOk = where.OR.some((clause: any) => {
        if ('leaseUntil' in clause && clause.leaseUntil === null) return row.leaseUntil === null;
        if (clause.leaseUntil?.lt) return row.leaseUntil !== null && row.leaseUntil.getTime() < clause.leaseUntil.lt.getTime();
        return false;
      });
      if (!anyOk) return false;
    }
    return true;
  };

  const db: any = {
    _outbox: outbox,
    _chatMessages: chatMessages,
    _setFailNextOutboxUpdate(v: boolean) {
      failNextOutboxUpdate = v;
    },
    whatsAppOutbox: {
      async create({ data }: any) {
        for (const existing of outbox.values()) {
          if (existing.idempotencyKey === data.idempotencyKey) {
            const err: any = new Error('Unique constraint failed');
            err.code = 'P2002';
            throw err;
          }
        }
        const now = new Date();
        const row: OutboxRow = {
          id: `ob_${seq++}`,
          doctorId: data.doctorId,
          conversationId: data.conversationId ?? null,
          chatMessageId: data.chatMessageId ?? null,
          idempotencyKey: data.idempotencyKey,
          recipientPhone: data.recipientPhone,
          recipientJid: data.recipientJid ?? null,
          senderName: data.senderName ?? null,
          payload: data.payload,
          status: data.status ?? 'PENDING',
          attempts: data.attempts ?? 0,
          maxAttempts: data.maxAttempts ?? 5,
          nextAttemptAt: data.nextAttemptAt ?? now,
          leaseUntil: data.leaseUntil ?? null,
          ownerInstanceId: data.ownerInstanceId ?? null,
          waMessageId: data.waMessageId ?? null,
          lastError: data.lastError ?? null,
          sentAt: data.sentAt ?? null,
          createdAt: now,
          updatedAt: now,
        };
        outbox.set(row.id, row);
        return { ...row };
      },
      async findUnique({ where }: any) {
        if (where.id) return outbox.has(where.id) ? { ...outbox.get(where.id)! } : null;
        if (where.idempotencyKey) {
          for (const r of outbox.values()) {
            if (r.idempotencyKey === where.idempotencyKey) return { ...r };
          }
        }
        return null;
      },
      async findMany({ where, take = 20 }: any) {
        return Array.from(outbox.values())
          .filter((r) => matchesWhere(r, where))
          .slice(0, take)
          .map((r) => ({ ...r }));
      },
      async update({ where, data }: any) {
        if (failNextOutboxUpdate) {
          failNextOutboxUpdate = false;
          throw new Error('Simulated DB crash after WhatsApp send');
        }
        const row = outbox.get(where.id);
        if (!row) throw new Error('Not found');
        Object.assign(row, data, { updatedAt: new Date() });
        return { ...row };
      },
      async updateMany({ where, data }: any) {
        let count = 0;
        for (const row of outbox.values()) {
          if (matchesWhere(row, where)) {
            const nextAttempts =
              data.attempts && typeof data.attempts === 'object' && 'increment' in data.attempts
                ? row.attempts + data.attempts.increment
                : data.attempts ?? row.attempts;
            Object.assign(row, { ...data, attempts: nextAttempts, updatedAt: new Date() });
            count += 1;
          }
        }
        return { count };
      },
    },
    chatMessage: {
      async create({ data }: any) {
        if (data.waMessageId) {
          for (const m of chatMessages.values()) {
            if (m.waMessageId === data.waMessageId) {
              const err: any = new Error('Unique constraint failed on waMessageId');
              err.code = 'P2002';
              throw err;
            }
          }
        }
        const id = `cm_${seq++}`;
        const row = {
          id,
          conversationId: data.conversationId,
          doctorId: data.conversationId.split(':')[0] || 'doc_a',
          direction: data.direction,
          content: data.content,
          waMessageId: data.waMessageId ?? null,
          deliveryStatus: data.deliveryStatus ?? null,
          deliveredAt: null,
          readAt: null,
        };
        chatMessages.set(id, row);
        return { ...row };
      },
      async findFirst({ where }: any) {
        for (const m of chatMessages.values()) {
          if (where.waMessageId && m.waMessageId !== where.waMessageId) continue;
          if (where.conversation?.doctorId && m.doctorId !== where.conversation.doctorId) continue;
          return { ...m };
        }
        return null;
      },
      async update({ where, data }: any) {
        const m = chatMessages.get(where.id);
        if (!m) throw new Error('Not found');
        Object.assign(m, data);
        return { ...m };
      },
      async updateMany({ where, data }: any) {
        let count = 0;
        for (const m of chatMessages.values()) {
          if (where.id && m.id !== where.id) continue;
          Object.assign(m, data);
          count += 1;
        }
        return { count };
      },
    },
  };
  return db;
}

describe('H5 Durable WhatsApp Message Outbox (P1)', () => {
  it('1 & 2. Enqueues durably and deduplicates identical idempotencyKey requests', async () => {
    const db = createMockDb();
    const dispatcher = new WhatsAppOutboxDispatcher({
      db,
      isOwnerActive: () => true,
      getClinicHealthState: () => 'CONNECTED_HEALTHY',
      isClinicSocketReady: () => true,
      sendViaSocket: async () => ({ waMessageId: 'wa_1', sentAt: new Date() }),
    });

    const key = buildOutboxIdempotencyKey({
      doctorId: 'doc_a',
      source: 'ai_reply',
      recipientPhone: '+919876543210',
      correlationId: 'in_msg_1',
    });

    const first = await dispatcher.enqueue({
      doctorId: 'doc_a',
      recipientPhone: '919876543210',
      idempotencyKey: key,
      payload: { kind: 'text', text: 'Hello' },
    });
    const second = await dispatcher.enqueue({
      doctorId: 'doc_a',
      recipientPhone: '919876543210',
      idempotencyKey: key,
      payload: { kind: 'text', text: 'Hello' },
    });

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.row.id).toBe(first.row.id);
    expect(db._outbox.size).toBe(1);
  });

  it('3 & 4. Enforces single-owner guard and strict tenant isolation', async () => {
    const db = createMockDb();
    const sendSpy = vi.fn(async () => ({ waMessageId: 'wa_1', sentAt: new Date() }));

    // Non-owner dispatcher cannot claim or send
    const nonOwner = new WhatsAppOutboxDispatcher({
      db,
      isOwnerActive: () => false,
      getClinicHealthState: () => 'CONNECTED_HEALTHY',
      isClinicSocketReady: () => true,
      sendViaSocket: sendSpy,
    });

    const { row } = await nonOwner.enqueue({
      doctorId: 'doc_a',
      recipientPhone: '919876543210',
      idempotencyKey: 'doc_a:k1',
      payload: { kind: 'text', text: 'Hi' },
    });

    expect(await nonOwner.runSweep()).toBe(0);
    expect(sendSpy).not.toHaveBeenCalled();

    // Cross-tenant claim attempt fails
    const owner = new WhatsAppOutboxDispatcher({
      db,
      isOwnerActive: () => true,
      getClinicHealthState: () => 'CONNECTED_HEALTHY',
      isClinicSocketReady: () => true,
      sendViaSocket: sendSpy,
    });
    expect(await owner.claimRow(row.id, 'doc_b')).toBeNull();
  });

  it('5. Prevents two concurrent dispatchers from claiming and sending the same row', async () => {
    const db = createMockDb();
    const sendSpy = vi.fn(async () => ({ waMessageId: 'wa_concurrent', sentAt: new Date() }));

    const d1 = new WhatsAppOutboxDispatcher({
      db,
      ownerInstanceId: 'owner-1',
      isOwnerActive: () => true,
      getClinicHealthState: () => 'CONNECTED_HEALTHY',
      isClinicSocketReady: () => true,
      sendViaSocket: sendSpy,
      perClinicPacingMs: 0,
    });
    const d2 = new WhatsAppOutboxDispatcher({
      db,
      ownerInstanceId: 'owner-2',
      isOwnerActive: () => true,
      getClinicHealthState: () => 'CONNECTED_HEALTHY',
      isClinicSocketReady: () => true,
      sendViaSocket: sendSpy,
      perClinicPacingMs: 0,
    });

    const { row } = await d1.enqueue({
      doctorId: 'doc_a',
      recipientPhone: '919876543210',
      idempotencyKey: 'doc_a:race',
      payload: { kind: 'text', text: 'Only once' },
    });

    const [r1, r2] = await Promise.all([d1.processSingleRow(row), d2.processSingleRow(row)]);
    expect([r1, r2].filter((x) => x === 'SENT').length).toBe(1);
    expect([r1, r2].filter((x) => x === 'SKIPPED').length).toBe(1);
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  it('6 & 7. Sends successfully, persists waMessageId, and updates linked ChatMessage to SENT', async () => {
    const db = createMockDb();
    const cm = await db.chatMessage.create({
      data: { conversationId: 'doc_a:conv1', direction: 'OUTGOING', content: 'Confirmed' },
    });
    const dispatcher = new WhatsAppOutboxDispatcher({
      db,
      isOwnerActive: () => true,
      getClinicHealthState: () => 'CONNECTED_HEALTHY',
      isClinicSocketReady: () => true,
      sendViaSocket: async () => ({ waMessageId: 'WA_SENT_123', sentAt: new Date('2026-12-22T01:00:00Z') }),
      perClinicPacingMs: 0,
    });

    const { row } = await dispatcher.enqueue({
      doctorId: 'doc_a',
      recipientPhone: '919876543210',
      idempotencyKey: 'doc_a:confirm:1',
      chatMessageId: cm.id,
      payload: { kind: 'text', text: 'Confirmed' },
    });

    expect(await dispatcher.processSingleRow(row)).toBe('SENT');
    const saved = db._outbox.get(row.id)!;
    expect(saved.status).toBe('SENT');
    expect(saved.waMessageId).toBe('WA_SENT_123');
    expect(saved.leaseUntil).toBeNull();
    expect(db._chatMessages.get(cm.id)?.waMessageId).toBe('WA_SENT_123');
    expect(db._chatMessages.get(cm.id)?.deliveryStatus).toBe('SENT');
  });

  it('8 & 9. Applies bounded retry backoff on transient errors and halts immediately on terminal auth state', async () => {
    const db = createMockDb();
    const now = new Date('2026-12-22T01:00:00Z');
    const dispatcher = new WhatsAppOutboxDispatcher({
      db,
      isOwnerActive: () => true,
      getClinicHealthState: (id) => (id === 'doc_403' ? 'AUTHENTICATION_REQUIRED' : 'CONNECTED_HEALTHY'),
      isClinicSocketReady: () => true,
      sendViaSocket: async () => {
        throw new Error('ECONNRESET transient drop');
      },
      nowFn: () => now,
      randomFn: () => 0.5,
      perClinicPacingMs: 0,
    });

    // Transient failure -> RETRY_WAIT with future nextAttemptAt
    const { row: transientRow } = await dispatcher.enqueue({
      doctorId: 'doc_ok',
      recipientPhone: '919876543210',
      idempotencyKey: 'doc_ok:transient',
      maxAttempts: 2,
      payload: { kind: 'text', text: 'Retry me' },
    });
    expect(await dispatcher.processSingleRow(transientRow)).toBe('RETRY_WAIT');
    const after1 = db._outbox.get(transientRow.id)!;
    expect(after1.status).toBe('RETRY_WAIT');
    expect(after1.attempts).toBe(1);
    expect(after1.nextAttemptAt.getTime()).toBeGreaterThan(now.getTime());

    // Second failure exhausts maxAttempts=2 -> FAILED
    after1.nextAttemptAt = now;
    expect(await dispatcher.processSingleRow(after1)).toBe('FAILED');
    expect(db._outbox.get(transientRow.id)?.status).toBe('FAILED');

    // Terminal auth state (403/401) -> FAILED immediately with 0 socket attempts
    const { row: authRow } = await dispatcher.enqueue({
      doctorId: 'doc_403',
      recipientPhone: '919876543210',
      idempotencyKey: 'doc_403:blocked',
      payload: { kind: 'text', text: 'Should not send' },
    });
    expect(await dispatcher.processSingleRow(authRow)).toBe('FAILED');
    expect(db._outbox.get(authRow.id)?.attempts).toBe(0);
    expect(db._outbox.get(authRow.id)?.lastError).toContain('TERMINAL_CLINIC_STATE');
  });

  it('10, 11, 12, 13 & 14. Handles crash before send, crash during send (expired lease), and crash after WA accept -> DELIVERY_UNCERTAIN without blind resend', async () => {
    const db = createMockDb();
    let currentTime = new Date('2026-12-22T01:00:00Z');
    const sendSpy = vi.fn(async () => ({ waMessageId: 'WA_ACCEPTED_999', sentAt: currentTime }));

    const dispatcher = new WhatsAppOutboxDispatcher({
      db,
      isOwnerActive: () => true,
      getClinicHealthState: () => 'CONNECTED_HEALTHY',
      isClinicSocketReady: () => true,
      sendViaSocket: sendSpy,
      nowFn: () => currentTime,
      leaseDurationMs: 60_000,
      perClinicPacingMs: 0,
    });

    // (10) Crash after enqueue before send: row stays PENDING, picked up cleanly after restart
    const { row: preCrashRow } = await dispatcher.enqueue({
      doctorId: 'doc_a',
      recipientPhone: '919876543210',
      idempotencyKey: 'doc_a:pre_crash',
      payload: { kind: 'text', text: 'Survives restart' },
    });
    expect(await dispatcher.runSweep()).toBe(1);
    expect(db._outbox.get(preCrashRow.id)?.status).toBe('SENT');

    // (11 & 14) Crash during sending -> expired SENDING lease -> DELIVERY_UNCERTAIN (never resent!)
    const { row: midCrashRow } = await dispatcher.enqueue({
      doctorId: 'doc_a',
      recipientPhone: '919876543210',
      idempotencyKey: 'doc_a:mid_crash',
      payload: { kind: 'text', text: 'Mid-send crash' },
    });
    const claimed = await dispatcher.claimRow(midCrashRow.id, 'doc_a');
    expect(claimed?.status).toBe('SENDING');
    // Advance clock past leaseUntil (60s)
    currentTime = new Date(currentTime.getTime() + 65_000);
    const recovered = await dispatcher.recoverExpiredLeases();
    expect(recovered).toBe(1);
    expect(db._outbox.get(midCrashRow.id)?.status).toBe('DELIVERY_UNCERTAIN');

    // Sweep must NEVER auto-resend DELIVERY_UNCERTAIN
    sendSpy.mockClear();
    expect(await dispatcher.runSweep()).toBe(0);
    expect(sendSpy).not.toHaveBeenCalled();

    // (12 & 13) Crash AFTER WhatsApp accepted message before DB save -> DELIVERY_UNCERTAIN
    const { row: postSendCrashRow } = await dispatcher.enqueue({
      doctorId: 'doc_a',
      recipientPhone: '919876543210',
      idempotencyKey: 'doc_a:post_send_crash',
      payload: { kind: 'text', text: 'Accepted by WA then DB error' },
    });
    db._setFailNextOutboxUpdate(true);
    const outcome = await dispatcher.processSingleRow(postSendCrashRow);
    expect(outcome).toBe('DELIVERY_UNCERTAIN');
    expect(db._outbox.get(postSendCrashRow.id)?.status).toBe('DELIVERY_UNCERTAIN');
    // Still never blindly resent on subsequent sweeps
    sendSpy.mockClear();
    expect(await dispatcher.runSweep()).toBe(0);
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('15. Deduplicates duplicate inbound waMessageId across restarts via DB uniqueness', async () => {
    const db = createMockDb();
    const first = await persistInboundWithDeduplication({
      db,
      doctorId: 'doc_a',
      conversationId: 'doc_a:conv1',
      waMessageId: 'INBOUND_WA_777',
      content: 'Book appointment',
      createdAt: new Date(),
      useDurableWaMessageId: true,
    });
    const replayAfterRestart = await persistInboundWithDeduplication({
      db,
      doctorId: 'doc_a',
      conversationId: 'doc_a:conv1',
      waMessageId: 'INBOUND_WA_777',
      content: 'Book appointment',
      createdAt: new Date(),
      useDurableWaMessageId: true,
    });

    expect(first.isDuplicate).toBe(false);
    expect(replayAfterRestart.isDuplicate).toBe(true);
    expect(db._chatMessages.size).toBe(1);
  });

  it('16 & 17. Reconciles messages.update ACKs monotonically and never downgrades out-of-order events', async () => {
    const db = createMockDb();
    const cm = await db.chatMessage.create({
      data: {
        conversationId: 'doc_a:conv1',
        direction: 'OUTGOING',
        content: 'Reminder',
        waMessageId: 'WA_ACK_1',
        deliveryStatus: 'SENT',
      },
    });
    // Also seed a DELIVERY_UNCERTAIN outbox row with matching waMessageId
    const uncertain = await db.whatsAppOutbox.create({
      data: {
        doctorId: 'doc_a',
        recipientPhone: '919876543210',
        idempotencyKey: 'doc_a:uncertain_ack',
        payload: { kind: 'text', text: 'Reminder' },
        status: 'DELIVERY_UNCERTAIN',
        waMessageId: 'WA_ACK_1',
      },
    });

    const dispatcher = new WhatsAppOutboxDispatcher({
      db,
      isOwnerActive: () => true,
      getClinicHealthState: () => 'CONNECTED_HEALTHY',
      isClinicSocketReady: () => true,
      sendViaSocket: async () => ({ waMessageId: null, sentAt: new Date() }),
    });

    // Out-of-order: READ (4) arrives first -> updates to READ & reconciles DELIVERY_UNCERTAIN -> SENT
    const r1 = await dispatcher.reconcileDeliveryAck({ doctorId: 'doc_a', waMessageId: 'WA_ACK_1', baileysStatus: 4 });
    expect(r1.updatedChatMessage).toBe(true);
    expect(r1.reconciledOutbox).toBe(true);
    expect(db._chatMessages.get(cm.id)?.deliveryStatus).toBe('READ');
    expect(db._outbox.get(uncertain.id)?.status).toBe('SENT');

    // Late DELIVERED (3) arrives AFTER READ -> MUST NOT downgrade!
    const r2 = await dispatcher.reconcileDeliveryAck({ doctorId: 'doc_a', waMessageId: 'WA_ACK_1', baileysStatus: 3 });
    expect(r2.updatedChatMessage).toBe(false);
    expect(db._chatMessages.get(cm.id)?.deliveryStatus).toBe('READ');

    // Late FAILED (0) arrives AFTER READ -> MUST NOT downgrade!
    expect(computeNextDeliveryStatus('READ', 'FAILED')).toBeNull();
    expect(mapBaileysAckStatus(2)).toBe('SENT');
    expect(mapBaileysAckStatus(3)).toBe('DELIVERED');
    expect(mapBaileysAckStatus(5)).toBe('READ');

    // Wrong tenant ACK must NOT touch doc_a's message
    const crossTenant = await dispatcher.reconcileDeliveryAck({ doctorId: 'doc_b', waMessageId: 'WA_ACK_1', baileysStatus: 4 });
    expect(crossTenant.updatedChatMessage).toBe(false);
  });

  it('18, 19 & 20. Classifies recent append (<15m), older append (15m–6h human followup), >6h ignored, and filters groups/broadcasts/fromMe', () => {
    const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0);
    const secAgo = (s: number) => Math.floor((nowMs - s * 1000) / 1000);

    // Recent (<15m) -> eligible for AI
    expect(
      evaluateAppendMessage({
        fromMe: false,
        remoteJid: '919876543210@s.whatsapp.net',
        messageTimestampSec: secAgo(5 * 60),
        nowMs,
      })
    ).toBe('PERSIST_AND_ALLOW_AI');

    // 2 hours old -> persist for human follow-up, NO delayed AI reply
    expect(
      evaluateAppendMessage({
        fromMe: false,
        remoteJid: '919876543210@s.whatsapp.net',
        messageTimestampSec: secAgo(2 * 60 * 60),
        nowMs,
      })
    ).toBe('PERSIST_HUMAN_FOLLOWUP');

    // 10 hours old -> ignored
    expect(
      evaluateAppendMessage({
        fromMe: false,
        remoteJid: '919876543210@s.whatsapp.net',
        messageTimestampSec: secAgo(10 * 60 * 60),
        nowMs,
      })
    ).toBe('IGNORE_TOO_OLD');

    // Clinic own message, groups, broadcasts, newsletters -> ignored
    expect(evaluateAppendMessage({ fromMe: true, remoteJid: '919876543210@s.whatsapp.net', messageTimestampSec: secAgo(60), nowMs })).toBe('IGNORE_FROM_ME');
    expect(evaluateAppendMessage({ fromMe: false, remoteJid: '12345@g.us', messageTimestampSec: secAgo(60), nowMs })).toBe('IGNORE_NON_PATIENT_JID');
    expect(evaluateAppendMessage({ fromMe: false, remoteJid: 'status@broadcast', messageTimestampSec: secAgo(60), nowMs })).toBe('IGNORE_NON_PATIENT_JID');
    expect(evaluateAppendMessage({ fromMe: false, remoteJid: 'news@newsletter', messageTimestampSec: secAgo(60), nowMs })).toBe('IGNORE_NON_PATIENT_JID');
  });

  it('21. Feature flags default to FALSE and migration SQL is purely additive', () => {
    delete process.env.WA_OUTBOX_ENABLED;
    delete process.env.WA_APPEND_SYNC_ENABLED;
    expect(isOutboxEnabled()).toBe(false);
    expect(isAppendSyncEnabled()).toBe(false);

    const migPath = path.resolve(
      process.cwd(),
      'prisma/migrations/20261222015500_h5_whatsapp_outbox_and_dedup/migration.sql'
    );
    expect(fs.existsSync(migPath)).toBe(true);
    const sql = fs.readFileSync(migPath, 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "whatsapp_outbox"');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS "waMessageId" TEXT');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS "deliveryStatus" TEXT');
    expect(sql).not.toMatch(/\b(DROP\s+TABLE|TRUNCATE|DELETE\s+FROM)\b/i);
  });

  it('22. Enforces no-media-archiving policy: zero Base64 in outbox, marks missing media source FAILED for human review, and does not download incoming patient docs/images', async () => {
    const db = createMockDb();
    const dispatcher = new WhatsAppOutboxDispatcher({
      db,
      isOwnerActive: () => true,
      getClinicHealthState: () => 'CONNECTED_HEALTHY',
      isClinicSocketReady: () => true,
      sendViaSocket: async () => {
        throw new MediaSourceUnavailableError();
      },
      perClinicPacingMs: 0,
    });

    // Outbox stores ONLY lightweight metadata (no Base64 bytes)
    const { row } = await dispatcher.enqueue({
      doctorId: 'doc_a',
      recipientPhone: '919876543210',
      idempotencyKey: 'doc_a:invoice:inv_101',
      payload: { kind: 'document', fileName: 'invoice_101.pdf', mimetype: 'application/pdf', caption: 'Your clinic invoice' },
    });
    expect(JSON.stringify(row.payload)).not.toContain('mediaBase64');

    // Missing secure source -> FAILED immediately for human intervention (never retried, never downgraded to text-only)
    const outcome = await dispatcher.processSingleRow(row);
    expect(outcome).toBe('FAILED');
    expect(db._outbox.get(row.id)?.status).toBe('FAILED');
    expect(db._outbox.get(row.id)?.lastError).toBe('MEDIA_SOURCE_UNAVAILABLE_HUMAN_REVIEW_REQUIRED');

    // Static verification: OutboxPayload & whatsapp-manager have zero mediaBase64 persistence and do not download incoming docs/images
    const outboxSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/whatsapp-outbox.ts'), 'utf8');
    const managerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/whatsapp-manager.ts'), 'utf8');
    expect(outboxSrc).not.toContain('mediaBase64');
    expect(managerSrc).not.toContain('mediaBase64');
    expect(managerSrc).toContain('INCOMING_MEDIA_METADATA_ONLY');
  });
});
