import { prisma as defaultPrisma } from '@/lib/prisma';
import { waLogInfo } from '@/lib/whatsapp-log-redactor';

export const DEFAULT_APPEND_MAX_AGE_HOURS = 6;
export const DEFAULT_APPEND_AI_CUTOFF_MINUTES = 15;

/**
 * Feature flag for durable `append` reconnect recovery — defaults to FALSE
 * until H5 migration is applied and validated.
 */
export function isAppendSyncEnabled(): boolean {
  return process.env.WA_APPEND_SYNC_ENABLED === 'true';
}

export function getAppendMaxAgeMs(): number {
  const hours = Number(process.env.WA_APPEND_MAX_AGE_HOURS || DEFAULT_APPEND_MAX_AGE_HOURS);
  const safeHours = Number.isFinite(hours) && hours > 0 && hours <= 24 ? hours : DEFAULT_APPEND_MAX_AGE_HOURS;
  return safeHours * 60 * 60 * 1000;
}

export function getAppendAiCutoffMs(): number {
  const mins = Number(process.env.WA_APPEND_AI_CUTOFF_MINUTES || DEFAULT_APPEND_AI_CUTOFF_MINUTES);
  const safeMins = Number.isFinite(mins) && mins > 0 && mins <= 60 ? mins : DEFAULT_APPEND_AI_CUTOFF_MINUTES;
  return safeMins * 60 * 1000;
}

export type AppendDecision =
  | 'IGNORE_FROM_ME'
  | 'IGNORE_NON_PATIENT_JID'
  | 'IGNORE_TOO_OLD'
  | 'PERSIST_HUMAN_FOLLOWUP'
  | 'PERSIST_AND_ALLOW_AI';

/**
 * Evaluates a Baileys `m.type === 'append'` message on reconnect:
 * - Ignores clinic's own messages (`fromMe: true`), groups (`@g.us`), broadcasts (`@broadcast`), newsletters (`@newsletter`).
 * - Ignores messages older than `maxAgeMs` (default 6h) to avoid reprocessing historical syncs.
 * - Messages between 15m and 6h old -> persisted in inbox & flagged for human follow-up (NO delayed AI reply).
 * - Messages < 15m old -> persisted and eligible for AI reply (if unread & no subsequent reply).
 */
export function evaluateAppendMessage(params: {
  fromMe?: boolean | null;
  remoteJid?: string | null;
  participant?: string | null;
  messageTimestampSec?: number | null;
  nowMs?: number;
  maxAgeMs?: number;
  aiCutoffMs?: number;
}): AppendDecision {
  if (params.fromMe) return 'IGNORE_FROM_ME';

  const jid = params.remoteJid || '';
  if (
    !jid ||
    jid.includes('@g.us') ||
    jid.includes('@broadcast') ||
    jid.includes('@newsletter') ||
    Boolean(params.participant)
  ) {
    return 'IGNORE_NON_PATIENT_JID';
  }

  const nowMs = params.nowMs ?? Date.now();
  const maxAgeMs = params.maxAgeMs ?? getAppendMaxAgeMs();
  const aiCutoffMs = params.aiCutoffMs ?? getAppendAiCutoffMs();

  if (!params.messageTimestampSec || params.messageTimestampSec <= 0) {
    return 'IGNORE_TOO_OLD';
  }

  const msgMs = params.messageTimestampSec * 1000;
  const ageMs = Math.max(0, nowMs - msgMs);

  if (ageMs > maxAgeMs) {
    return 'IGNORE_TOO_OLD';
  }
  if (ageMs > aiCutoffMs) {
    return 'PERSIST_HUMAN_FOLLOWUP';
  }
  return 'PERSIST_AND_ALLOW_AI';
}

/**
 * Durable inbound message deduplication via ChatMessage.waMessageId unique constraint.
 * Persists the inbound message identity BEFORE AI execution so duplicates across restarts
 * or concurrent upserts never trigger another AI response.
 */
export async function persistInboundWithDeduplication(params: {
  db?: typeof defaultPrisma;
  doctorId: string;
  conversationId: string;
  waMessageId: string | null | undefined;
  content: string;
  messageType?: string;
  senderName?: string;
  createdAt: Date;
  useDurableWaMessageId: boolean;
}): Promise<{ id: string | null; isDuplicate: boolean }> {
  const db = params.db ?? defaultPrisma;
  try {
    const created = await db.chatMessage.create({
      data: {
        conversationId: params.conversationId,
        direction: 'INCOMING',
        messageType: params.messageType ?? 'text',
        content: params.content,
        senderName: params.senderName ?? 'Patient',
        createdAt: params.createdAt,
        ...(params.useDurableWaMessageId && params.waMessageId
          ? { waMessageId: params.waMessageId, deliveryStatus: 'DELIVERED' }
          : {}),
      },
      select: { id: true },
    });
    return { id: created.id, isDuplicate: false };
  } catch (err: any) {
    if (err?.code === 'P2002') {
      waLogInfo('DURABLE_INBOUND_DUPLICATE_BLOCKED', {
        doctorId: params.doctorId,
        waMessageId: params.waMessageId ?? 'none',
      });
      return { id: null, isDuplicate: true };
    }
    throw err;
  }
}
