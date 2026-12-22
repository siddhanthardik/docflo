import crypto from 'crypto';
import { prisma as defaultPrisma } from '@/lib/prisma';
import { applyJitter, type ClinicConnectionHealthState } from '@/lib/whatsapp-disconnect-policy';
import { redactErrorForLog, redactPhoneHash, waLogError, waLogInfo, waLogWarn } from '@/lib/whatsapp-log-redactor';

export type OutboxStatus =
  | 'PENDING'
  | 'SENDING'
  | 'RETRY_WAIT'
  | 'SENT'
  | 'DELIVERY_UNCERTAIN'
  | 'FAILED'
  | 'CANCELLED';

export type DeliveryStatus =
  | 'PENDING'
  | 'SENT'
  | 'DELIVERED'
  | 'READ'
  | 'FAILED'
  | 'DELIVERY_UNCERTAIN';

export interface OutboxPayload {
  kind: 'text' | 'document' | 'image';
  text?: string;
  caption?: string;
  fileName?: string;
  mimetype?: string;
  linkPreview?: null;
}

/**
 * Thrown when an outgoing business document/image (e.g., invoice/receipt) cannot be retried
 * because its original secure source/buffer is no longer available.
 * Never retried automatically and never downgraded to an incomplete text-only send.
 */
export class MediaSourceUnavailableError extends Error {
  readonly code = 'MEDIA_SOURCE_UNAVAILABLE_HUMAN_REVIEW_REQUIRED';
  constructor(message = 'Original media source is no longer available; human intervention required to resend.') {
    super(message);
    this.name = 'MediaSourceUnavailableError';
  }
}

export interface OutboxRow {
  id: string;
  doctorId: string;
  conversationId: string | null;
  chatMessageId: string | null;
  idempotencyKey: string;
  recipientPhone: string;
  recipientJid: string | null;
  senderName: string | null;
  payload: OutboxPayload;
  status: OutboxStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: Date;
  leaseUntil: Date | null;
  ownerInstanceId: string | null;
  waMessageId: string | null;
  lastError: string | null;
  sentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EnqueueOutboxInput {
  doctorId: string;
  recipientPhone: string;
  recipientJid?: string | null;
  idempotencyKey: string;
  payload: OutboxPayload;
  conversationId?: string | null;
  chatMessageId?: string | null;
  senderName?: string | null;
  maxAttempts?: number;
}

export interface SendSocketResult {
  waMessageId: string | null;
  sentAt: Date;
}

export interface OutboxDispatcherDeps {
  db?: typeof defaultPrisma;
  ownerInstanceId?: string;
  isOwnerActive: () => boolean;
  getClinicHealthState: (doctorId: string) => ClinicConnectionHealthState;
  isClinicSocketReady: (doctorId: string) => boolean;
  sendViaSocket: (row: OutboxRow) => Promise<SendSocketResult>;
  leaseDurationMs?: number;
  pollIntervalMs?: number;
  perClinicPacingMs?: number;
  nowFn?: () => Date;
  randomFn?: () => number;
}

export const OUTBOX_BACKOFF_SCHEDULE_MS = [15_000, 45_000, 120_000, 300_000, 600_000];
export const DEFAULT_LEASE_DURATION_MS = 60_000;
export const DEFAULT_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_PER_CLINIC_PACING_MS = 3_000;

export const NON_RETRYABLE_CLINIC_STATES: ReadonlySet<ClinicConnectionHealthState> = new Set([
  'AUTHENTICATION_REQUIRED',
  'PAUSED_CONFLICT',
  'DISCONNECTED_MANUAL',
  'DEGRADED',
]);

/**
 * Feature flag — defaults to FALSE so production cannot activate H5 before
 * the additive migration is separately applied and validated.
 */
export function isOutboxEnabled(): boolean {
  return process.env.WA_OUTBOX_ENABLED === 'true';
}

/**
 * Builds a deterministic, collision-resistant idempotency key for outbound messages.
 */
export function buildOutboxIdempotencyKey(params: {
  doctorId: string;
  source: string;
  recipientPhone: string;
  correlationId?: string | null;
  contentHashSource?: string;
}): string {
  const digits = params.recipientPhone.replace(/\D/g, '').slice(-10) || 'unknown';
  if (params.correlationId) {
    return `${params.doctorId}:${params.source}:${digits}:${params.correlationId}`;
  }
  const digest = crypto
    .createHash('sha256')
    .update(`${params.doctorId}|${params.source}|${digits}|${params.contentHashSource ?? ''}`)
    .digest('hex')
    .slice(0, 24);
  return `${params.doctorId}:${params.source}:${digits}:${digest}`;
}

const DELIVERY_RANK: Record<DeliveryStatus, number> = {
  PENDING: 0,
  DELIVERY_UNCERTAIN: 0,
  SENT: 1,
  DELIVERED: 2,
  READ: 3,
  FAILED: -1,
};

/**
 * Monotonic delivery status transition:
 * - Never downgrades a later state (e.g., READ -> DELIVERED or DELIVERED -> SENT) when out-of-order events arrive.
 * - Never downgrades DELIVERED or READ to FAILED.
 */
export function computeNextDeliveryStatus(
  current: string | null | undefined,
  incoming: DeliveryStatus
): DeliveryStatus | null {
  if (!current) return incoming;
  const cur = current as DeliveryStatus;
  if (cur === incoming) return null;

  if (incoming === 'FAILED') {
    if (cur === 'DELIVERED' || cur === 'READ') return null;
    return 'FAILED';
  }

  const curRank = DELIVERY_RANK[cur] ?? 0;
  const nextRank = DELIVERY_RANK[incoming] ?? 0;
  if (nextRank > curRank) return incoming;
  return null;
}

/**
 * Maps Baileys WAMessageStatus numeric codes to canonical DeliveryStatus.
 * Baileys enum: 0=ERROR, 1=PENDING, 2=SERVER_ACK(SENT), 3=DELIVERY_ACK(DELIVERED), 4=READ, 5=PLAYED(READ).
 */
export function mapBaileysAckStatus(baileysStatus: number | null | undefined): DeliveryStatus | null {
  if (baileysStatus === 0) return 'FAILED';
  if (baileysStatus === 2) return 'SENT';
  if (baileysStatus === 3) return 'DELIVERED';
  if (baileysStatus === 4 || baileysStatus === 5) return 'READ';
  return null;
}

/**
 * Durable PostgreSQL-backed WhatsApp Outbox Dispatcher (H5).
 *
 * Design guarantees:
 * - Single-owner gated: non-owner process never claims or sends rows.
 * - Atomic conditional lease claim (`updateMany` with status + lease check) prevents concurrent double-sends.
 * - Crash between `sock.sendMessage()` and DB confirmation transitions expired `SENDING` leases to
 *   `DELIVERY_UNCERTAIN` — NEVER blindly resending unresolved uncertain deliveries.
 * - Honest delivery semantics: WhatsApp Web / Baileys does not support distributed 2PC; this provides
 *   bounded at-most-once / at-least-once with explicit reconciliation rather than claiming mathematical exactly-once.
 */
export class WhatsAppOutboxDispatcher {
  private readonly db: typeof defaultPrisma;
  private readonly ownerInstanceId: string;
  private readonly isOwnerActive: () => boolean;
  private readonly getClinicHealthState: (doctorId: string) => ClinicConnectionHealthState;
  private readonly isClinicSocketReady: (doctorId: string) => boolean;
  private readonly sendViaSocket: (row: OutboxRow) => Promise<SendSocketResult>;
  private readonly leaseDurationMs: number;
  private readonly pollIntervalMs: number;
  private readonly perClinicPacingMs: number;
  private readonly nowFn: () => Date;
  private readonly randomFn: () => number;

  private pollTimer: NodeJS.Timeout | null = null;
  private tickInFlight = false;
  private shuttingDown = false;
  private lastClinicSendAt = new Map<string, number>();

  constructor(deps: OutboxDispatcherDeps) {
    this.db = deps.db ?? defaultPrisma;
    this.ownerInstanceId = deps.ownerInstanceId ?? `gyrex-owner-${process.pid}`;
    this.isOwnerActive = deps.isOwnerActive;
    this.getClinicHealthState = deps.getClinicHealthState;
    this.isClinicSocketReady = deps.isClinicSocketReady;
    this.sendViaSocket = deps.sendViaSocket;
    this.leaseDurationMs = deps.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
    this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.perClinicPacingMs = deps.perClinicPacingMs ?? DEFAULT_PER_CLINIC_PACING_MS;
    this.nowFn = deps.nowFn ?? (() => new Date());
    this.randomFn = deps.randomFn ?? Math.random;
  }

  /**
   * Durably enqueues an outbound WhatsApp job before any send attempt.
   * Duplicate idempotencyKeys return the existing row without creating duplicate jobs.
   */
  async enqueue(input: EnqueueOutboxInput): Promise<{ row: OutboxRow; duplicate: boolean }> {
    const now = this.nowFn();
    try {
      const created = await this.db.whatsAppOutbox.create({
        data: {
          doctorId: input.doctorId,
          conversationId: input.conversationId ?? null,
          chatMessageId: input.chatMessageId ?? null,
          idempotencyKey: input.idempotencyKey,
          recipientPhone: input.recipientPhone,
          recipientJid: input.recipientJid ?? null,
          senderName: input.senderName ?? null,
          payload: input.payload as any,
          status: 'PENDING',
          attempts: 0,
          maxAttempts: input.maxAttempts ?? 5,
          nextAttemptAt: now,
        },
      });
      waLogInfo('OUTBOX_ENQUEUED', {
        doctorId: input.doctorId,
        outboxId: created.id,
        phoneHash: redactPhoneHash(input.recipientPhone),
        kind: input.payload.kind,
      });
      return { row: created as unknown as OutboxRow, duplicate: false };
    } catch (err: any) {
      if (err?.code === 'P2002') {
        const existing = await this.db.whatsAppOutbox.findUnique({
          where: { idempotencyKey: input.idempotencyKey },
        });
        if (existing) {
          waLogInfo('OUTBOX_DUPLICATE_ENQUEUE_SKIPPED', {
            doctorId: input.doctorId,
            outboxId: existing.id,
            status: existing.status,
          });
          return { row: existing as unknown as OutboxRow, duplicate: true };
        }
      }
      throw err;
    }
  }

  /**
   * Recovers rows left in SENDING after their processing lease expired (e.g. crash during/after send).
   * CRITICAL: Transitions expired SENDING rows to DELIVERY_UNCERTAIN — NEVER blindly resends!
   */
  async recoverExpiredLeases(): Promise<number> {
    if (!this.isOwnerActive()) return 0;
    const now = this.nowFn();
    const res = await this.db.whatsAppOutbox.updateMany({
      where: {
        status: 'SENDING',
        leaseUntil: { lt: now },
      },
      data: {
        status: 'DELIVERY_UNCERTAIN',
        leaseUntil: null,
        lastError: 'LEASE_EXPIRED_DURING_SEND_OUTCOME_UNCERTAIN',
      },
    });
    if (res.count > 0) {
      waLogWarn('OUTBOX_EXPIRED_LEASES_MARKED_UNCERTAIN', { count: res.count });
    }
    return res.count;
  }

  /**
   * Atomically claims a single eligible PENDING/RETRY_WAIT row using conditional updateMany
   * so two concurrent dispatchers can never claim the same row.
   */
  async claimRow(rowId: string, doctorId: string): Promise<OutboxRow | null> {
    if (!this.isOwnerActive() || this.shuttingDown) return null;
    const now = this.nowFn();
    const leaseUntil = new Date(now.getTime() + this.leaseDurationMs);

    const claimed = await this.db.whatsAppOutbox.updateMany({
      where: {
        id: rowId,
        doctorId,
        status: { in: ['PENDING', 'RETRY_WAIT'] },
        nextAttemptAt: { lte: now },
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
      },
      data: {
        status: 'SENDING',
        leaseUntil,
        ownerInstanceId: this.ownerInstanceId,
        attempts: { increment: 1 },
      },
    });

    if (claimed.count !== 1) return null;
    const fresh = await this.db.whatsAppOutbox.findUnique({ where: { id: rowId } });
    return fresh as unknown as OutboxRow | null;
  }

  /**
   * Processes one eligible outbox row end-to-end with strict owner, terminal-state,
   * pacing, retry-backoff, and crash-uncertain protections.
   */
  async processSingleRow(candidate: OutboxRow): Promise<'SENT' | 'RETRY_WAIT' | 'FAILED' | 'DELIVERY_UNCERTAIN' | 'SKIPPED'> {
    if (!this.isOwnerActive() || this.shuttingDown) return 'SKIPPED';

    // Never auto-retry DELIVERY_UNCERTAIN, SENT, FAILED, or CANCELLED
    if (candidate.status !== 'PENDING' && candidate.status !== 'RETRY_WAIT') {
      return 'SKIPPED';
    }

    const clinicState = this.getClinicHealthState(candidate.doctorId);
    if (NON_RETRYABLE_CLINIC_STATES.has(clinicState)) {
      // Terminal auth/restriction state: do NOT hammer WhatsApp; fail/hold cleanly
      await this.db.whatsAppOutbox.updateMany({
        where: { id: candidate.id, doctorId: candidate.doctorId, status: { in: ['PENDING', 'RETRY_WAIT'] } },
        data: {
          status: 'FAILED',
          leaseUntil: null,
          lastError: `TERMINAL_CLINIC_STATE:${clinicState}`,
        },
      });
      if (candidate.chatMessageId) {
        await this.db.chatMessage.updateMany({
          where: { id: candidate.chatMessageId },
          data: { deliveryStatus: 'FAILED' },
        }).catch(() => {});
      }
      waLogWarn('OUTBOX_HALTED_TERMINAL_CLINIC_STATE', {
        doctorId: candidate.doctorId,
        outboxId: candidate.id,
        clinicState,
      });
      return 'FAILED';
    }

    // Per-clinic pacing guard
    const nowMs = this.nowFn().getTime();
    const lastSent = this.lastClinicSendAt.get(candidate.doctorId) || 0;
    if (nowMs - lastSent < this.perClinicPacingMs) {
      return 'SKIPPED';
    }

    // Check socket readiness BEFORE claiming lease (prevents burning attempts while offline)
    if (!this.isClinicSocketReady(candidate.doctorId)) {
      const nextRetry = new Date(nowMs + applyJitter(OUTBOX_BACKOFF_SCHEDULE_MS[0], 0.2, this.randomFn));
      await this.db.whatsAppOutbox.updateMany({
        where: { id: candidate.id, doctorId: candidate.doctorId, status: 'PENDING' },
        data: { status: 'RETRY_WAIT', nextAttemptAt: nextRetry, lastError: 'SOCKET_NOT_READY' },
      });
      return 'RETRY_WAIT';
    }

    const claimed = await this.claimRow(candidate.id, candidate.doctorId);
    if (!claimed) return 'SKIPPED';

    let sendResult: SendSocketResult | null = null;
    try {
      sendResult = await this.sendViaSocket(claimed);
      this.lastClinicSendAt.set(claimed.doctorId, this.nowFn().getTime());
    } catch (sendErr) {
      // Non-retryable missing media source: mark FAILED for human intervention immediately (never send incomplete text!)
      if (sendErr instanceof MediaSourceUnavailableError || (sendErr as any)?.code === 'MEDIA_SOURCE_UNAVAILABLE_HUMAN_REVIEW_REQUIRED') {
        await this.db.whatsAppOutbox.update({
          where: { id: claimed.id },
          data: {
            status: 'FAILED',
            leaseUntil: null,
            lastError: 'MEDIA_SOURCE_UNAVAILABLE_HUMAN_REVIEW_REQUIRED',
          },
        });
        if (claimed.chatMessageId) {
          await this.db.chatMessage.updateMany({
            where: { id: claimed.chatMessageId },
            data: { deliveryStatus: 'FAILED' },
          }).catch(() => {});
        }
        waLogWarn('OUTBOX_MEDIA_SOURCE_UNAVAILABLE_HUMAN_REVIEW', {
          doctorId: claimed.doctorId,
          outboxId: claimed.id,
          kind: claimed.payload.kind,
        });
        return 'FAILED';
      }

      // Pre-send / socket error — WhatsApp did NOT accept the message; safe for bounded retry
      const errInfo = redactErrorForLog(sendErr);
      const exhausted = claimed.attempts >= claimed.maxAttempts;
      const backoffIdx = Math.min(Math.max(0, claimed.attempts - 1), OUTBOX_BACKOFF_SCHEDULE_MS.length - 1);
      const delayMs = applyJitter(OUTBOX_BACKOFF_SCHEDULE_MS[backoffIdx], 0.2, this.randomFn);
      const nextAttemptAt = new Date(this.nowFn().getTime() + delayMs);

      await this.db.whatsAppOutbox.update({
        where: { id: claimed.id },
        data: {
          status: exhausted ? 'FAILED' : 'RETRY_WAIT',
          leaseUntil: null,
          nextAttemptAt: exhausted ? this.nowFn() : nextAttemptAt,
          lastError: `${errInfo.errorName}:${errInfo.statusCode ?? 'NONE'}:${errInfo.errorMessage}`.slice(0, 240),
        },
      });
      if (exhausted && claimed.chatMessageId) {
        await this.db.chatMessage.updateMany({
          where: { id: claimed.chatMessageId },
          data: { deliveryStatus: 'FAILED' },
        }).catch(() => {});
      }
      waLogWarn('OUTBOX_SEND_FAILED', {
        doctorId: claimed.doctorId,
        outboxId: claimed.id,
        attempts: claimed.attempts,
        maxAttempts: claimed.maxAttempts,
        exhausted,
        err: errInfo,
      });
      return exhausted ? 'FAILED' : 'RETRY_WAIT';
    }

    // CRITICAL WINDOW: WhatsApp ACCEPTED the message. Persist waMessageId + SENT.
    // If DB save fails here, mark DELIVERY_UNCERTAIN (never blindly re-send!).
    try {
      await this.db.whatsAppOutbox.update({
        where: { id: claimed.id },
        data: {
          status: 'SENT',
          waMessageId: sendResult.waMessageId,
          sentAt: sendResult.sentAt,
          leaseUntil: null,
          lastError: null,
        },
      });

      if (claimed.chatMessageId) {
        await this.db.chatMessage.updateMany({
          where: { id: claimed.chatMessageId },
          data: {
            ...(sendResult.waMessageId ? { waMessageId: sendResult.waMessageId } : {}),
            deliveryStatus: 'SENT',
          },
        }).catch((e) => {
          waLogWarn('OUTBOX_CHAT_MESSAGE_LINK_FAILED', {
            doctorId: claimed.doctorId,
            outboxId: claimed.id,
            err: redactErrorForLog(e),
          });
        });
      }

      waLogInfo('OUTBOX_SENT', {
        doctorId: claimed.doctorId,
        outboxId: claimed.id,
        hasWaMessageId: Boolean(sendResult.waMessageId),
      });
      return 'SENT';
    } catch (persistErr) {
      waLogError('OUTBOX_POST_SEND_DB_SAVE_FAILED_UNCERTAIN', {
        doctorId: claimed.doctorId,
        outboxId: claimed.id,
        err: redactErrorForLog(persistErr),
      });
      // Attempt best-effort transition to DELIVERY_UNCERTAIN (if DB is unreachable, lease expiry handles it)
      await this.db.whatsAppOutbox.updateMany({
        where: { id: claimed.id, doctorId: claimed.doctorId, status: 'SENDING' },
        data: {
          status: 'DELIVERY_UNCERTAIN',
          leaseUntil: null,
          lastError: 'POST_SEND_DB_PERSIST_FAILED',
        },
      }).catch(() => {});
      return 'DELIVERY_UNCERTAIN';
    }
  }

  /**
   * Runs one bounded dispatcher sweep (recover expired leases + process due PENDING/RETRY_WAIT rows).
   */
  async runSweep(limit = 20): Promise<number> {
    if (!this.isOwnerActive() || this.shuttingDown || this.tickInFlight) return 0;
    this.tickInFlight = true;
    try {
      await this.recoverExpiredLeases();
      const now = this.nowFn();
      const candidates = await this.db.whatsAppOutbox.findMany({
        where: {
          status: { in: ['PENDING', 'RETRY_WAIT'] },
          nextAttemptAt: { lte: now },
          OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
        },
        orderBy: { nextAttemptAt: 'asc' },
        take: limit,
      });

      let processed = 0;
      for (const row of candidates) {
        if (!this.isOwnerActive() || this.shuttingDown) break;
        const outcome = await this.processSingleRow(row as unknown as OutboxRow);
        if (outcome !== 'SKIPPED') processed += 1;
      }
      return processed;
    } catch (err) {
      waLogError('OUTBOX_SWEEP_ERROR', { err: redactErrorForLog(err) });
      return 0;
    } finally {
      this.tickInFlight = false;
    }
  }

  /**
   * Reconciles Baileys `messages.update` delivery acknowledgements (SENT/DELIVERED/READ/FAILED)
   * with strict tenant scoping and monotonic state transitions (never downgrading READ -> DELIVERED).
   * Also reconciles DELIVERY_UNCERTAIN outbox rows when a matching waMessageId ACK arrives!
   */
  async reconcileDeliveryAck(params: {
    doctorId: string;
    waMessageId: string;
    baileysStatus: number | null | undefined;
  }): Promise<{ updatedChatMessage: boolean; reconciledOutbox: boolean; nextStatus: DeliveryStatus | null }> {
    const incoming = mapBaileysAckStatus(params.baileysStatus);
    if (!incoming || !params.waMessageId) {
      return { updatedChatMessage: false, reconciledOutbox: false, nextStatus: null };
    }

    const now = this.nowFn();
    let updatedChatMessage = false;
    let reconciledOutbox = false;

    // 1. Update ChatMessage scoped strictly to this doctorId (via conversation relation)
    const msg = await this.db.chatMessage.findFirst({
      where: {
        waMessageId: params.waMessageId,
        conversation: { doctorId: params.doctorId },
      },
      select: { id: true, deliveryStatus: true },
    });

    let appliedStatus: DeliveryStatus | null = null;
    if (msg) {
      const next = computeNextDeliveryStatus(msg.deliveryStatus, incoming);
      if (next) {
        appliedStatus = next;
        await this.db.chatMessage.update({
          where: { id: msg.id },
          data: {
            deliveryStatus: next,
            ...(next === 'DELIVERED' ? { deliveredAt: now } : {}),
            ...(next === 'READ' ? { readAt: now } : {}),
          },
        });
        updatedChatMessage = true;
      }
    }

    // 2. Reconcile DELIVERY_UNCERTAIN outbox row if matching waMessageId ACK confirms delivery
    if (incoming === 'SENT' || incoming === 'DELIVERED' || incoming === 'READ') {
      const rec = await this.db.whatsAppOutbox.updateMany({
        where: {
          doctorId: params.doctorId,
          waMessageId: params.waMessageId,
          status: 'DELIVERY_UNCERTAIN',
        },
        data: {
          status: 'SENT',
          sentAt: now,
          lastError: null,
        },
      });
      if (rec.count > 0) {
        reconciledOutbox = true;
        waLogInfo('OUTBOX_UNCERTAIN_RECONCILED_BY_ACK', {
          doctorId: params.doctorId,
          waMessageId: params.waMessageId,
          ackStatus: incoming,
        });
      }
    }

    return { updatedChatMessage, reconciledOutbox, nextStatus: appliedStatus ?? incoming };
  }

  start(): void {
    if (this.pollTimer || this.shuttingDown) return;
    this.shuttingDown = false;
    waLogInfo('OUTBOX_DISPATCHER_STARTED', { pollIntervalMs: this.pollIntervalMs });
    this.pollTimer = setInterval(() => {
      void this.runSweep();
    }, this.pollIntervalMs);
    if (this.pollTimer.unref) this.pollTimer.unref();
  }

  stop(): void {
    this.shuttingDown = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
      waLogInfo('OUTBOX_DISPATCHER_STOPPED');
    }
  }
}
