import makeWASocket, { useMultiFileAuthState, DisconnectReason, Browsers, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import * as fs from 'fs';
import * as path from 'path';
import { prisma } from '@/lib/prisma';
import { resolveGoogleReviewLink } from '@/services/review-dispatcher.service';
import { PlatformWhatsAppConciergeService } from '@/services/platform-whatsapp-concierge.service';
import { formatDoctorDisplayName, type MediaAttachment } from '@/services/ai-agents.service';
import { logSystemError } from '@/lib/logger';
import {
  createClinicAppointmentDateTimes,
  getClinicDayBounds,
  parseSessionOrTimeToHourMinute,
  resolveClinicTimezone,
  formatInClinicTime,
  formatInClinicDate,
  getClinicDateOnlyString,
  extractAgreedTimeFromHistory
} from '@/lib/timezone';
import { formatAppointmentConfirmationCard } from '@/lib/whatsapp-formatter';
import { resolveExactClinicLocation } from '@/lib/maps-helper';
import { formatPatientSalutation } from '@/lib/salutation';
import { VaccinationService } from '@/services/vaccination.service';
import { sanitizePersonName, isLikelyPersonName, isBotTemplateEcho } from '@/lib/utils';
import { WhatsAppOwnerLock } from '@/lib/whatsapp-owner-lock';
import {
  classifyDisconnect,
  applyJitter,
  isWatchdogEligible,
  type ClinicConnectionHealthState,
  CONFLICT_440_PAUSE_MS,
} from '@/lib/whatsapp-disconnect-policy';
import {
  redactPhoneHash,
  redactTextForLog,
  redactErrorForLog,
  waLogInfo,
  waLogWarn,
  waLogError,
} from '@/lib/whatsapp-log-redactor';
import {
  evaluateClinicalTriage,
  validateOutgoingAiResponse,
  SAFE_HUMAN_TAKEOVER_MINUTES,
} from '@/lib/medical-safety';
import {
  writePauseMarker,
  readPauseMarker,
  clearPauseMarker,
  backupCredsAtomically,
  ensureHealthyCredsOrRecover,
  recordBadSessionFailure,
  clearBadSessionState,
} from '@/lib/whatsapp-session-safety';
import {
  WhatsAppOutboxDispatcher,
  MediaSourceUnavailableError,
  isOutboxEnabled,
  buildOutboxIdempotencyKey,
  type OutboxRow,
  type OutboxPayload,
} from '@/lib/whatsapp-outbox';
import {
  isAppendSyncEnabled,
  evaluateAppendMessage,
  persistInboundWithDeduplication,
} from '@/lib/whatsapp-inbound-sync';

const ALLOWED_SESSION_ID_REGEX = /^(PLATFORM_SUPERADMIN|c[a-z0-9]{20,32})$/;
const PENDING_INTENT_TTL_MS = 15 * 60 * 1000; // M1: 15-minute TTL for staff pending intents
export const STABLE_CONNECTION_DURATION_MS = 120 * 1000; // 120s continuous open required before clearing failure counters

/**
 * Strict socket identity & generation guard:
 * Rejects stale callbacks if generation changed OR if sockets.get(doctorId) is undefined / replaced.
 */
export function isCurrentSocketEvent(
  currentGen: number | undefined,
  eventGen: number,
  currentSock: unknown,
  eventSock: unknown
): boolean {
  return currentGen === eventGen && currentSock !== undefined && currentSock === eventSock;
}

/**
 * Privacy-safe aggregate summary of a Baileys messages.upsert batch.
 * NEVER logs JIDs, phone numbers, message text, or cryptographic keys.
 */
export function summarizeUpsertBatchForDiagnostics(messages: any[]): {
  total: number;
  fromMe: number;
  group: number;
  broadcast: number;
  newsletter: number;
  direct: number;
  lid: number;
  ciphertextStub: number;
  missingMessage: number;
} {
  const counts = {
    total: Array.isArray(messages) ? messages.length : 0,
    fromMe: 0,
    group: 0,
    broadcast: 0,
    newsletter: 0,
    direct: 0,
    lid: 0,
    ciphertextStub: 0,
    missingMessage: 0,
  };
  if (!Array.isArray(messages)) return counts;

  for (const msg of messages) {
    if (msg?.key?.fromMe) counts.fromMe += 1;
    const jid = typeof msg?.key?.remoteJid === 'string' ? msg.key.remoteJid : '';
    if (jid.endsWith('@g.us') || jid.includes('@g.us') || Boolean(msg?.key?.participant)) {
      counts.group += 1;
    } else if (jid.includes('@broadcast')) {
      counts.broadcast += 1;
    } else if (jid.includes('@newsletter')) {
      counts.newsletter += 1;
    } else if (jid.endsWith('@lid')) {
      counts.lid += 1;
      counts.direct += 1;
    } else if (jid) {
      counts.direct += 1;
    }
    if (msg?.messageStubType === 2) {
      counts.ciphertextStub += 1;
    }
    if (!msg?.message) {
      counts.missingMessage += 1;
    }
  }
  return counts;
}

// Obfuscate directory resolution from Next.js Turbopack / Webpack static file tracer
function getAuthBaseDir(): string {
  const parts = ["auth", "info"];
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), parts.join("_"));
}

function getQuarantineBaseDir(): string {
  const parts = ["auth", "info", "quarantine"];
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), parts.join("_"));
}

export function getDoctorSessionDir(doctorId: string): string {
  if (!ALLOWED_SESSION_ID_REGEX.test(doctorId)) {
    throw new Error(`Invalid WhatsApp session identifier format`);
  }
  const baseDir = getAuthBaseDir();
  const resolved = path.resolve(/*turbopackIgnore: true*/ baseDir, doctorId);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error(`Path traversal rejected for WhatsApp session directory`);
  }
  return resolved;
}

class WhatsAppManager {
  private sockets: Map<string, ReturnType<typeof makeWASocket>> = new Map();
  private qrCodes: Map<string, string> = new Map(); // doctorId -> QR string
  private connectingDoctors: Set<string> = new Set(); // Guard against duplicate connect attempts
  private activeConnections: Set<string> = new Set(); // Tracks fully opened connections
  private reconnectAttempts: Map<string, number> = new Map(); // Tracks retry backoff per doctor/superadmin
  private lastConnectAttempt: Map<string, number> = new Map(); // doctorId -> timestamp of last connection attempt
  private connectionOpenAt: Map<string, number> = new Map(); // doctorId -> timestamp when connection opened (for warm-up)
  private lastMessageSentAt: Map<string, number> = new Map(); // doctorId -> timestamp of last outbound message (for pacing)
  private lastDisconnectNotificationAt: Map<string, number> = new Map(); // doctorId -> timestamp when disconnect notification was dispatched
  private lastDisconnectEmailAt: Map<string, number> = new Map(); // doctorId -> timestamp when disconnect email was dispatched (2h rate limit)
  private watchdogTimer: NodeJS.Timeout | null = null;
  private watchdogStartupTimer: NodeJS.Timeout | null = null;
  private automationsTimer: NodeJS.Timeout | null = null;
  private automationsStartupTimer: NodeJS.Timeout | null = null;

  // Single-owner PostgreSQL advisory lock, socket generation guard, tracked timers & health states (P0)
  private ownerLock: WhatsAppOwnerLock;
  private outboxDispatcher: WhatsAppOutboxDispatcher;
  private isShuttingDown = false;
  private mockOwnerActive = false;
  private socketGeneration: Map<string, number> = new Map();
  private reconnectTimers: Map<string, NodeJS.Timeout> = new Map();
  private stableResetTimers: Map<string, NodeJS.Timeout> = new Map();
  private connectionStable: Map<string, boolean> = new Map();
  private inboundHealthy: Map<string, boolean> = new Map();
  private lastInboundNotifyAt: Map<string, number> = new Map();
  private pendingNotificationsReady: Map<string, boolean> = new Map();
  private clinicHealthState: Map<string, ClinicConnectionHealthState> = new Map();
  private retryExhaustedAt: Map<string, number> = new Map();
  private consecutive515Count: Map<string, number> = new Map();
  private dailyWatchdogProbes: Map<string, { day: string; count: number }> = new Map();
  private saveCredsQueues: Map<string, Promise<void>> = new Map();
  private cachedWaVersion: { version: [number, number, number]; fetchedAt: number } | null = null;
  // Holds doctor-delegated tasks (patientPhone -> task)
  private delegatedDoctorTasks: Map<string, {
    id: string;
    doctorId: string;
    doctorPhone: string;
    patientName: string;
    patientPhone: string;
    actionType: string;
    instruction: string;
    targetTime?: string;
    status: 'IN_PROGRESS' | 'WAITING_FOR_PATIENT' | 'COMPLETED' | 'FAILED' | 'REQUIRES_DOCTOR_DECISION';
    createdAt: number;
  }> = new Map();

  // Holds mid-flight booking or schedule disruption intents (`${doctorId}:${last10}` -> intent with 15m TTL)
  private pendingIntents: Map<string,
    (
      | {
          type: 'AWAITING_PHONE';
          patientName: string;
          dateStr: string;
          timeStr: string;
          candidates?: Array<{ id: string; firstName: string; lastName: string; phone: string; lastVisit?: Date | null }>;
        }
      | {
          type: 'AWAITING_SELECTION';
          patientName: string;
          dateStr: string;
          timeStr: string;
          candidates: Array<{ id: string; firstName: string; lastName: string; phone: string; lastVisit?: Date | null }>;
        }
      | {
          type: 'AWAITING_SCHEDULE_CONFIRMATION';
          action: 'DELAY' | 'CANCEL' | 'PAUSE';
          delayMinutes?: number;
          impactedAptIds: string[];
        }
    ) & { createdAt: number }
  > = new Map();

  // M1: Tenant-scoped pending intent helpers with 15-minute TTL eviction
  private getActivePendingIntent(doctorId: string, rawPhone: string) {
    const key = this.getTenantPhoneKey(doctorId, rawPhone);
    const intent = this.pendingIntents.get(key);
    if (!intent) return undefined;
    if (Date.now() - intent.createdAt > PENDING_INTENT_TTL_MS) {
      this.pendingIntents.delete(key);
      waLogInfo('PENDING_INTENT_EXPIRED', { doctorId, phoneHash: redactPhoneHash(rawPhone) });
      return undefined;
    }
    return intent;
  }

  private setActivePendingIntent(
    doctorId: string,
    rawPhone: string,
    intent:
      | {
          type: 'AWAITING_PHONE';
          patientName: string;
          dateStr: string;
          timeStr: string;
          candidates?: Array<{ id: string; firstName: string; lastName: string; phone: string; lastVisit?: Date | null }>;
        }
      | {
          type: 'AWAITING_SELECTION';
          patientName: string;
          dateStr: string;
          timeStr: string;
          candidates: Array<{ id: string; firstName: string; lastName: string; phone: string; lastVisit?: Date | null }>;
        }
      | {
          type: 'AWAITING_SCHEDULE_CONFIRMATION';
          action: 'DELAY' | 'CANCEL' | 'PAUSE';
          delayMinutes?: number;
          impactedAptIds: string[];
        }
  ) {
    const key = this.getTenantPhoneKey(doctorId, rawPhone);
    this.pendingIntents.set(key, { ...intent, createdAt: Date.now() });
  }

  private processedMessageIds: Map<string, number> = new Map(); // msgId -> timestamp (5m TTL)

  // Platform-wide doctor/clinic numbers cache to prevent cross-clinic bot-to-bot loops
  private platformDoctorPhonesCache: Set<string> = new Set(); // "doctorId:last10"
  private lastPlatformPhonesFetch: number = 0;

  // Rate-limiting and debounce per patient phone: `${doctorId}:${patientPhone}`
  private aiReplyHistory: Map<string, number[]> = new Map(); // key -> timestamps[]
  private lastAiReplyTime: Map<string, number> = new Map(); // key -> timestamp
  private activeAiInFlight: Set<string> = new Set(); // "doctorId:phoneLast10" to prevent concurrent duplicate AI runs

  // Human Takeover tracking: key `${doctorId}:${phoneLast10}` -> expiry timestamp
  private humanTakeoverUntil: Map<string, number> = new Map();
  // Locked Safe Human Takeover (4h clinical/safety escalation — CANNOT be auto-unmuted by booking keywords)
  private lockedHumanTakeoverUntil: Map<string, number> = new Map();

  private getTenantPhoneKey(doctorId: string, rawPhone: string): string {
    const digits = (rawPhone || '').replace(/\D/g, '');
    const suffix = digits.length >= 10 ? digits.slice(-10) : digits || 'unknown';
    return `${doctorId}:${suffix}`;
  }

  recordHumanTakeover(doctorId: string, rawPhone: string, durationMinutes: number = 30) {
    if (!rawPhone) return;
    const digits = rawPhone.replace(/\D/g, '');
    const last10 = digits.slice(-10);
    if (last10.length === 10) {
      const key = `${doctorId}:${last10}`;
      const until = Date.now() + durationMinutes * 60 * 1000;
      this.humanTakeoverUntil.set(key, until);
      waLogInfo('HUMAN_TAKEOVER_ACTIVE', { doctorId, phoneHash: redactPhoneHash(rawPhone), durationMinutes });
    }
  }

  recordLockedHumanTakeover(doctorId: string, rawPhone: string, durationMinutes: number = SAFE_HUMAN_TAKEOVER_MINUTES) {
    if (!rawPhone) return;
    const key = this.getTenantPhoneKey(doctorId, rawPhone);
    const until = Date.now() + durationMinutes * 60 * 1000;
    this.lockedHumanTakeoverUntil.set(key, until);
    this.humanTakeoverUntil.set(key, until);
    waLogWarn('LOCKED_SAFE_HUMAN_TAKEOVER_ACTIVE', { doctorId, phoneHash: redactPhoneHash(rawPhone), durationMinutes });
  }

  isUnderLockedHumanTakeover(doctorId: string, rawPhone: string): boolean {
    if (!rawPhone) return false;
    const key = this.getTenantPhoneKey(doctorId, rawPhone);
    const expiry = this.lockedHumanTakeoverUntil.get(key);
    if (!expiry) return false;
    if (Date.now() > expiry) {
      this.lockedHumanTakeoverUntil.delete(key);
      return false;
    }
    return true;
  }

  isUnderHumanTakeover(doctorId: string, rawPhone: string): boolean {
    if (!rawPhone) return false;
    const digits = rawPhone.replace(/\D/g, '');
    const last10 = digits.slice(-10);
    if (last10.length !== 10) return false;
    const key = `${doctorId}:${last10}`;
    const expiry = this.humanTakeoverUntil.get(key);
    if (!expiry) return false;
    if (Date.now() > expiry) {
      this.humanTakeoverUntil.delete(key);
      return false;
    }
    return true;
  }

  clearHumanTakeover(doctorId: string, rawPhone: string) {
    if (!rawPhone) return;
    const digits = rawPhone.replace(/\D/g, '');
    const last10 = digits.slice(-10);
    if (last10.length === 10) {
      const key = `${doctorId}:${last10}`;
      this.humanTakeoverUntil.delete(key);
      console.log(`[WhatsAppManager] ⚡ Human takeover cleared for ${key}`);
    }
  }

  // Checks if a phone number belongs to ANY clinic, doctor, or staff registered on Gyrex
  async isPlatformClinicPhone(rawPhone: string, currentDoctorId: string): Promise<boolean> {
    if (!rawPhone) return false;
    const cleanDigits = rawPhone.replace(/\D/g, '');
    if (cleanDigits.length < 10) return false;
    const last10 = cleanDigits.slice(-10);

    const now = Date.now();
    if (now - this.lastPlatformPhonesFetch > 2 * 60 * 1000 || this.platformDoctorPhonesCache.size === 0) {
      try {
        const doctors = await prisma.doctor.findMany({
          where: { phone: { not: null } },
          select: { id: true, phone: true }
        });
        const practitioners = await prisma.practitioner.findMany({
          where: { phone: { not: null } },
          select: { doctorId: true, phone: true }
        });
        const staff = await prisma.staffMember.findMany({
          where: { phone: { not: null } },
          select: { doctorId: true, phone: true }
        });

        this.platformDoctorPhonesCache.clear();
        for (const d of doctors) {
          if (d.phone) {
            const digits = d.phone.replace(/\D/g, '');
            if (digits.length >= 10) {
              this.platformDoctorPhonesCache.add(`${d.id}:${digits.slice(-10)}`);
            }
          }
        }
        for (const p of practitioners) {
          if (p.phone) {
            const digits = p.phone.replace(/\D/g, '');
            if (digits.length >= 10) {
              this.platformDoctorPhonesCache.add(`${p.doctorId}:${digits.slice(-10)}`);
            }
          }
        }
        for (const s of staff) {
          if (s.phone) {
            const digits = s.phone.replace(/\D/g, '');
            if (digits.length >= 10) {
              this.platformDoctorPhonesCache.add(`${s.doctorId}:${digits.slice(-10)}`);
            }
          }
        }

        for (const [docId, sock] of this.sockets.entries()) {
          const userPhone = sock?.user?.id?.split(':')[0]?.replace(/\D/g, '');
          if (userPhone && userPhone.length >= 10) {
            this.platformDoctorPhonesCache.add(`${docId}:${userPhone.slice(-10)}`);
          }
        }

        this.lastPlatformPhonesFetch = now;
      } catch (err) {
        console.warn('[WhatsAppManager] Failed to refresh platform doctor phones cache:', err);
      }
    }

    for (const entry of this.platformDoctorPhonesCache) {
      const [docId, phoneLast10] = entry.split(':');
      if (phoneLast10 === last10 && docId !== currentDoctorId) {
        return true;
      }
    }

    return false;
  }

  // Rate limiter & cooldown check: minimum 4s debounce and max 6 replies in 60s per sender
  private checkAiRateLimit(doctorId: string, patientPhone: string, textMessage?: string): { allowed: boolean; reason?: string } {
    const key = `${doctorId}:${patientPhone.slice(-10)}`;
    const now = Date.now();

    // 0. Concurrency lock: prevent twin parallel AI responses when patient sends multiple images/messages at once
    if (this.activeAiInFlight.has(key)) {
      return { allowed: false, reason: "AI response already processing in-flight for this patient" };
    }

    // Intent check: if patient expresses appointment/clinical booking intent or direct answer, bypass the 4s cooldown
    // (a patient responding to a bot prompt quickly e.g. "Need appointment", "Yes", "Dr Chandra" within 1-3 seconds is expected human behavior)
    const isIntentExpressed = textMessage ? (
      /\b(?:appointment|book|schedule|consult|timing|timings|slot|slots|fee|fees|doctor|need|chahiye|milna|dr|karna|visit|checkup|test|report|help|aana|aaj|kal|today|tomorrow)\b/i.test(textMessage) ||
      /^(yes|haan|ha|theek|ok|okay|sure|no|nahi|na|done)\b/i.test(textMessage.trim())
    ) : false;

    // 1. Debounce: minimum 4 seconds between AI replies to same phone (unless explicit intent or direct answer is expressed)
    const lastReply = this.lastAiReplyTime.get(key) || 0;
    if (!isIntentExpressed && (now - lastReply < 4000)) {
      return { allowed: false, reason: `Cooldown active (${Math.ceil((4000 - (now - lastReply)) / 1000)}s)` };
    }

    // 2. Velocity limit: max 6 AI replies in 60 seconds
    const timestamps = (this.aiReplyHistory.get(key) || []).filter(t => now - t < 60000);
    if (timestamps.length >= 6) {
      return { allowed: false, reason: `Max 6 AI replies per minute exceeded (${timestamps.length}/6)` };
    }

    return { allowed: true };
  }

  // Record an AI reply for rate limiting
  private recordAiReply(doctorId: string, patientPhone: string) {
    const key = `${doctorId}:${patientPhone.slice(-10)}`;
    const now = Date.now();
    this.lastAiReplyTime.set(key, now);
    const timestamps = (this.aiReplyHistory.get(key) || []).filter(t => now - t < 60000);
    timestamps.push(now);
    this.aiReplyHistory.set(key, timestamps);
  }

  // Normalizes standard Markdown to WhatsApp-compatible native markdown formatting:
  // Converts double/triple asterisks (**bold** -> *bold*) and cleans up stray formatting
  private sanitizeWhatsAppMarkdown(text: string): string {
    if (!text) return "";
    let clean = text;
    // 1. Replace double or triple asterisks with single asterisk for WhatsApp mobile clients
    clean = clean.replace(/\*{2,}([^*\n]+)\*{2,}/g, (_, p1) => `*${p1.trim()}*`);
    // 2. Remove accidental leftover double asterisks
    clean = clean.replace(/\*{2,}/g, "*");
    return clean;
  }

  private isDuplicateMessage(doctorId: string, msgId?: string | null): boolean {
    if (!msgId) return false;
    const key = `${doctorId}:${msgId}`;
    const now = Date.now();
    if (this.processedMessageIds.size > 2000) {
      for (const [id, timestamp] of this.processedMessageIds.entries()) {
        if (now - timestamp > 30 * 60 * 1000) {
          this.processedMessageIds.delete(id);
        }
      }
    }
    if (this.processedMessageIds.has(key)) {
      return true;
    }
    this.processedMessageIds.set(key, now);
    return false;
  }

  constructor() {
    // Ensure auth folder exists with restricted permissions
    const authDir = getAuthBaseDir();
    if (!fs.existsSync(authDir)) {
      fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    }

    this.ownerLock = new WhatsAppOwnerLock({
      onLockAcquired: async () => {
        if (this.isShuttingDown) return;
        waLogInfo('OWNER_LOCK_ACQUIRED_BOOTING_SESSIONS');
        await this.autoConnectAll();
        this.startWatchdog();
        if (isOutboxEnabled()) {
          this.outboxDispatcher.start();
        }
      },
      onLockLost: async (reason) => {
        await this.fenceAllSockets(reason);
      },
    });

    this.outboxDispatcher = new WhatsAppOutboxDispatcher({
      isOwnerActive: () => this.isOwnerActive(),
      getClinicHealthState: (doctorId) =>
        this.clinicHealthState.get(doctorId) ??
        (this.isConnected(doctorId) ? 'CONNECTED_HEALTHY' : 'DISCONNECTED'),
      isClinicSocketReady: (doctorId) => this.isConnected(doctorId),
      sendViaSocket: async (row) => this.executeRawSocketSend(row),
    });
  }

  // Ephemeral in-memory buffers for Gyrex-generated business docs (invoices/receipts) ONLY during immediate send.
  // Never persisted to PostgreSQL WhatsAppOutbox; deleted immediately in finally.
  private ephemeralMediaBuffers: Map<string, Buffer> = new Map();

  // Single low-level Baileys transmission point invoked by WhatsAppOutboxDispatcher (H5).
  // Enforces owner lock, socket presence, and anti-ban warm-up/pacing.
  private async executeRawSocketSend(row: OutboxRow): Promise<{ waMessageId: string | null; sentAt: Date }> {
    if (!this.isOwnerActive()) {
      throw new Error('WhatsApp owner lock is not active');
    }
    const sock = this.sockets.get(row.doctorId);
    if (!sock || !this.activeConnections.has(row.doctorId)) {
      throw new Error('WhatsApp socket is not connected');
    }

    if (this.isWarmingUp(row.doctorId)) {
      await new Promise((res) => setTimeout(res, 4000));
    }

    const cleanPhone = this.normalizePhone(row.recipientPhone);
    const jid = row.recipientJid || `${cleanPhone}@s.whatsapp.net`;
    const payload = row.payload;

    let sent: any;
    if (payload.kind === 'document' || payload.kind === 'image') {
      const ephemeralBuffer = this.ephemeralMediaBuffers.get(row.id);
      if (!ephemeralBuffer) {
        // Original secure source/buffer is unavailable (e.g. post-restart retry): NEVER send incomplete caption-only message!
        throw new MediaSourceUnavailableError(
          `Original ${payload.kind} source unavailable for outbox ${row.id}; requires human intervention.`
        );
      }
      if (payload.kind === 'document') {
        sent = await sock.sendMessage(jid, {
          document: ephemeralBuffer,
          mimetype: payload.mimetype || 'application/pdf',
          fileName: payload.fileName || 'document.pdf',
          caption: payload.caption,
        });
      } else {
        sent = await sock.sendMessage(jid, {
          image: ephemeralBuffer,
          caption: payload.caption,
        });
      }
    } else {
      sent = await sock.sendMessage(
        jid,
        payload.linkPreview === null
          ? ({ text: payload.text || '', linkPreview: null } as any)
          : { text: payload.text || '' }
      );
    }

    let sentAt = new Date();
    if (sent && sent.messageTimestamp) {
      const ts = Number(sent.messageTimestamp);
      if (ts > 0) sentAt = new Date(ts * 1000);
    }
    const waMessageId = typeof sent?.key?.id === 'string' ? sent.key.id : null;
    this.lastMessageSentAt.set(row.doctorId, Date.now());
    return { waMessageId, sentAt };
  }

  /**
   * Centralized outbound send gateway (H5):
   * - When WA_OUTBOX_ENABLED=true: persists text & lightweight metadata to WhatsAppOutbox first (idempotent,
   *   ZERO Base64 media bytes in PostgreSQL), then dispatches via the single-owner lease + DELIVERY_UNCERTAIN pipeline.
   * - When WA_OUTBOX_ENABLED=false (default before DB migration): preserves existing P0 direct send.
   */
  private async sendViaOutboxOrDirect(params: {
    sock?: ReturnType<typeof makeWASocket> | null;
    doctorId: string;
    recipientPhone: string;
    recipientJid?: string;
    source: string;
    correlationId?: string | null;
    conversationId?: string | null;
    chatMessageId?: string | null;
    senderName?: string;
    payload: OutboxPayload;
    ephemeralBuffer?: Buffer;
  }): Promise<{ waMessageId: string | null; sentAt: Date; queuedOnly: boolean }> {
    const cleanPhone = this.normalizePhone(params.recipientPhone) || params.recipientPhone.replace(/\D/g, '');
    const targetJid = params.recipientJid || `${cleanPhone}@s.whatsapp.net`;

    if (isOutboxEnabled()) {
      const idempotencyKey = buildOutboxIdempotencyKey({
        doctorId: params.doctorId,
        source: params.source,
        recipientPhone: cleanPhone || targetJid,
        correlationId: params.correlationId,
        contentHashSource: params.payload.text || params.payload.caption || params.payload.fileName || '',
      });
      const { row, duplicate } = await this.outboxDispatcher.enqueue({
        doctorId: params.doctorId,
        recipientPhone: cleanPhone || targetJid,
        recipientJid: targetJid,
        idempotencyKey,
        payload: params.payload,
        conversationId: params.conversationId ?? null,
        chatMessageId: params.chatMessageId ?? null,
        senderName: params.senderName ?? null,
      });
      if (!duplicate) {
        if (params.ephemeralBuffer) {
          this.ephemeralMediaBuffers.set(row.id, params.ephemeralBuffer);
        }
        try {
          const outcome = await this.outboxDispatcher.processSingleRow(row);
          if (outcome === 'SENT') {
            const updated = await prisma.whatsAppOutbox.findUnique({ where: { id: row.id } }).catch(() => null);
            return {
              waMessageId: updated?.waMessageId ?? null,
              sentAt: updated?.sentAt ?? new Date(),
              queuedOnly: false,
            };
          }
        } finally {
          this.ephemeralMediaBuffers.delete(row.id);
        }
      }
      return { waMessageId: row.waMessageId ?? null, sentAt: row.sentAt ?? new Date(), queuedOnly: true };
    }

    // Legacy P0 direct path (active only when WA_OUTBOX_ENABLED !== 'true' before migration)
    const sock = params.sock ?? this.sockets.get(params.doctorId);
    if (!sock) {
      throw new Error('WhatsApp socket is not connected');
    }
    let sent: any;
    if (params.payload.kind === 'document' && params.ephemeralBuffer) {
      sent = await sock.sendMessage(targetJid, {
        document: params.ephemeralBuffer,
        mimetype: params.payload.mimetype || 'application/pdf',
        fileName: params.payload.fileName || 'document.pdf',
        caption: params.payload.caption,
      });
    } else if (params.payload.kind === 'image' && params.ephemeralBuffer) {
      sent = await sock.sendMessage(targetJid, {
        image: params.ephemeralBuffer,
        caption: params.payload.caption,
      });
    } else {
      sent = await sock.sendMessage(
        targetJid,
        params.payload.linkPreview === null
          ? ({ text: params.payload.text || '', linkPreview: null } as any)
          : { text: params.payload.text || '' }
      );
    }
    let sentAt = new Date();
    if (sent && sent.messageTimestamp) {
      const ts = Number(sent.messageTimestamp);
      if (ts > 0) sentAt = new Date(ts * 1000);
    }
    return {
      waMessageId: typeof sent?.key?.id === 'string' ? sent.key.id : null,
      sentAt,
      queuedOnly: false,
    };
  }

  isLocalMockMode(): boolean {
    return process.env.WA_LOCAL_MOCK_MODE === 'true' && process.env.NODE_ENV !== 'production';
  }

  isOwnerActive(): boolean {
    if (this.isLocalMockMode()) return !this.isShuttingDown && this.mockOwnerActive;
    return !this.isShuttingDown && this.ownerLock.isOwner();
  }

  /**
   * Safe local-only mock boot (Phase B1). Opens ZERO real Baileys sockets,
   * never reads/writes auth_info/, and never connects to any real WhatsApp account.
   */
  async startLocalMockMode(): Promise<boolean> {
    if (!this.isLocalMockMode()) return false;
    this.mockOwnerActive = true;
    waLogInfo('LOCAL_MOCK_MODE_STARTED', { realSocketsOpened: 0, authInfoTouched: false });
    return true;
  }

  setMockConnectionState(doctorId: string, state: ClinicConnectionHealthState): void {
    if (!this.isLocalMockMode()) {
      throw new Error('Mock mode is disabled outside local development');
    }
    this.clinicHealthState.set(doctorId, state);
    if (state === 'CONNECTED_HEALTHY') {
      this.activeConnections.add(doctorId);
      this.reconnectAttempts.delete(doctorId);
    } else {
      this.activeConnections.delete(doctorId);
    }
    waLogInfo('LOCAL_MOCK_STATE_UPDATED', { doctorId, state });
  }

  simulateMockDisconnect(doctorId: string, statusCode: number, attemptNumber = 1) {
    if (!this.isLocalMockMode()) {
      throw new Error('Mock mode is disabled outside local development');
    }
    const decision = classifyDisconnect({
      statusCode,
      isRegistered: true,
      attemptNumber,
      consecutive515Count: statusCode === 515 ? Math.max(0, attemptNumber - 1) : 0,
    });
    this.setMockConnectionState(doctorId, decision.nextState);
    waLogInfo('LOCAL_MOCK_DISCONNECT_SIMULATED', {
      doctorId,
      statusCode,
      action: decision.action,
      nextState: decision.nextState,
      preserveCreds: decision.preserveCreds,
    });
    return decision;
  }

  clearLockedHumanTakeover(doctorId: string, rawPhone: string): void {
    const key = this.getTenantPhoneKey(doctorId, rawPhone);
    this.lockedHumanTakeoverUntil.delete(key);
    this.humanTakeoverUntil.delete(key);
  }

  /**
   * Called ONCE by server.ts on boot. Acquires the dedicated PostgreSQL advisory lock
   * before opening any Baileys sockets or starting the watchdog.
   */
  async startOwnerProcess(): Promise<boolean> {
    if (this.isLocalMockMode()) {
      return this.startLocalMockMode();
    }
    if (this.isShuttingDown) return false;
    return this.ownerLock.acquireGlobalOwnerLock();
  }

  private cancelReconnectTimer(doctorId: string) {
    const timer = this.reconnectTimers.get(doctorId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(doctorId);
    }
  }

  private cancelStableResetTimer(doctorId: string) {
    const timer = this.stableResetTimers.get(doctorId);
    if (timer) {
      clearTimeout(timer);
      this.stableResetTimers.delete(doctorId);
    }
  }

  private teardownSocket(doctorId: string, existingSock?: ReturnType<typeof makeWASocket>) {
    this.cancelStableResetTimer(doctorId);
    const sock = existingSock ?? this.sockets.get(doctorId);
    if (!sock) return;
    try {
      sock.ev.removeAllListeners('connection.update');
      sock.ev.removeAllListeners('creds.update');
      sock.ev.removeAllListeners('messages.upsert');
      sock.ev.removeAllListeners('messages.update');
      sock.ev.removeAllListeners('messaging-history.set');
    } catch {
      // Ignore listener teardown errors
    }
    try {
      // Cleanly end the WebSocket — NEVER call sock.logout() during teardown/shutdown!
      sock.end(undefined);
    } catch {
      try {
        sock.ws.close();
      } catch {
        // Ignore close errors
      }
    }
    if (this.sockets.get(doctorId) === sock) {
      this.sockets.delete(doctorId);
    }
  }

  /**
   * Fail-closed fencing when dedicated DB advisory lock is lost:
   * cancels all timers and cleanly ends all local sockets WITHOUT logout or auth deletion.
   */
  async fenceAllSockets(reason: string): Promise<void> {
    waLogWarn('FENCING_ALL_SOCKETS', { reason, activeSockets: this.sockets.size });
    this.outboxDispatcher.stop();
    this.stopWatchdogTimers();
    for (const [doctorId, timer] of this.reconnectTimers.entries()) {
      clearTimeout(timer);
      this.reconnectTimers.delete(doctorId);
    }
    for (const [doctorId, timer] of this.stableResetTimers.entries()) {
      clearTimeout(timer);
      this.stableResetTimers.delete(doctorId);
    }
    for (const [doctorId, sock] of Array.from(this.sockets.entries())) {
      // Bump generation so late close callbacks are ignored
      this.socketGeneration.set(doctorId, (this.socketGeneration.get(doctorId) || 0) + 1);
      this.teardownSocket(doctorId, sock);
      this.connectingDoctors.delete(doctorId);
      this.activeConnections.delete(doctorId);
      this.connectionOpenAt.delete(doctorId);
      this.connectionStable.set(doctorId, false);
      this.inboundHealthy.set(doctorId, false);
      this.pendingNotificationsReady.set(doctorId, false);
      this.clinicHealthState.set(doctorId, 'DISCONNECTED');
    }
  }

  private stopWatchdogTimers() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.watchdogStartupTimer) {
      clearTimeout(this.watchdogStartupTimer);
      this.watchdogStartupTimer = null;
    }
    if (this.automationsTimer) {
      clearInterval(this.automationsTimer);
      this.automationsTimer = null;
    }
    if (this.automationsStartupTimer) {
      clearTimeout(this.automationsStartupTimer);
      this.automationsStartupTimer = null;
    }
  }

  async gracefulShutdown(signal: string): Promise<void> {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;
    waLogInfo('GRACEFUL_SHUTDOWN_START', { signal, activeSockets: this.sockets.size });
    await this.fenceAllSockets(`shutdown:${signal}`);
    await this.ownerLock.releaseAll();
    waLogInfo('GRACEFUL_SHUTDOWN_COMPLETE', { signal });
  }

  /**
   * Moves a corrupted/unreadable session directory to auth_info_quarantine/<doctorId>_<ts>/
   * instead of deleting it, preserving forensic evidence and preventing accidental session wipes.
   */
  private quarantineSessionDir(doctorId: string, reason: string): string | null {
    try {
      const sessionDir = getDoctorSessionDir(doctorId);
      if (!fs.existsSync(sessionDir)) return null;
      const qBase = getQuarantineBaseDir();
      if (!fs.existsSync(qBase)) {
        fs.mkdirSync(qBase, { recursive: true, mode: 0o700 });
      }
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const qDest = path.join(qBase, `${doctorId}_${ts}`);
      fs.renameSync(sessionDir, qDest);
      waLogError('SESSION_QUARANTINED', { doctorId, reason, quarantineName: path.basename(qDest) });
      return qDest;
    } catch (err) {
      waLogError('SESSION_QUARANTINE_FAILED', { doctorId, reason, err: redactErrorForLog(err) });
      return null;
    }
  }

  private archiveSessionDirBeforeClear(doctorId: string, reason: string): void {
    try {
      const sessionDir = getDoctorSessionDir(doctorId);
      if (!fs.existsSync(sessionDir)) return;
      const qBase = getQuarantineBaseDir();
      if (!fs.existsSync(qBase)) {
        fs.mkdirSync(qBase, { recursive: true, mode: 0o700 });
      }
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const backupDest = path.join(qBase, `${doctorId}_archived_${reason}_${ts}`);
      fs.cpSync(sessionDir, backupDest, { recursive: true });
      waLogInfo('SESSION_ARCHIVED_BEFORE_CLEAR', { doctorId, reason, archiveName: path.basename(backupDest) });
    } catch (err) {
      waLogWarn('SESSION_ARCHIVE_WARNING', { doctorId, reason, err: redactErrorForLog(err) });
    }
  }

  // Archives and clears session directory ONLY on explicit 401 loggedOut or user-initiated DELETE /api/whatsapp/qr
  clearSession(doctorId: string, reason: string = 'manual_logout') {
    waLogInfo('CLEARING_SESSION_STATE', { doctorId, reason });
    this.cancelReconnectTimer(doctorId);
    this.cancelStableResetTimer(doctorId);
    this.socketGeneration.set(doctorId, (this.socketGeneration.get(doctorId) || 0) + 1);
    this.teardownSocket(doctorId);

    this.qrCodes.delete(doctorId);
    this.connectingDoctors.delete(doctorId);
    this.activeConnections.delete(doctorId);
    this.reconnectAttempts.delete(doctorId);
    this.lastConnectAttempt.delete(doctorId);
    this.connectionOpenAt.delete(doctorId);
    this.connectionStable.delete(doctorId);
    this.inboundHealthy.delete(doctorId);
    this.lastInboundNotifyAt.delete(doctorId);
    this.pendingNotificationsReady.delete(doctorId);
    this.lastMessageSentAt.delete(doctorId);
    this.consecutive515Count.delete(doctorId);
    this.retryExhaustedAt.delete(doctorId);
    this.clinicHealthState.set(
      doctorId,
      reason === 'logged_out_401' ? 'AUTHENTICATION_REQUIRED' : 'DISCONNECTED_MANUAL'
    );
    void this.ownerLock.releaseClinicLock(doctorId);

    const sessionDir = getDoctorSessionDir(doctorId);
    if (fs.existsSync(sessionDir)) {
      this.archiveSessionDirBeforeClear(doctorId, reason);
      try {
        fs.rmSync(sessionDir, { recursive: true, force: true });
      } catch (err) {
        waLogError('CLEAR_SESSION_RM_FAILED', { doctorId, err: redactErrorForLog(err) });
      }
    }
  }

  // Dispatches an immediate high-priority in-app alert and notifies the clinic that WhatsApp is disconnected
  async notifyDoctorDisconnected(doctorId: string, reason: string = "Connection closed") {
    if (doctorId === 'PLATFORM_SUPERADMIN') return;

    // Rate-limit notifications to once every 30 minutes to prevent noise
    const lastNotif = this.lastDisconnectNotificationAt.get(doctorId) || 0;
    if (Date.now() - lastNotif < 1800000) {
      return;
    }
    this.lastDisconnectNotificationAt.set(doctorId, Date.now());

    console.warn(`[WhatsAppManager] Dispatching disconnect alert for doctor ${doctorId}: ${reason}`);

    try {
      // 1. Create In-App Notification
      await prisma.notification.create({
        data: {
          doctorId,
          title: "WhatsApp Disconnected ⚠️",
          message: "Your clinic's WhatsApp Business connection is offline. Patient AI auto-replies, reminders, and notifications are paused. Tap to reconnect now.",
          type: "ERROR",
          actionUrl: "/settings/whatsapp",
        }
      });

      // 2. Fetch Doctor Profile to send Urgent Email Alert
      const doctor = await prisma.doctor.findUnique({
        where: { id: doctorId },
        select: { name: true, clinicName: true, email: true, phone: true }
      });

      // 3. Dispatch Email Alert (throttled to max 1 email per 2 hours to avoid inbox flood)
      if (doctor?.email) {
        const lastEmail = this.lastDisconnectEmailAt.get(doctorId) || 0;
        const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
        if (Date.now() - lastEmail >= TWO_HOURS_MS) {
          this.lastDisconnectEmailAt.set(doctorId, Date.now());
          const { sendWhatsAppDisconnectedEmail } = await import('@/lib/email');
          const baseUrl = process.env.NEXTAUTH_URL || process.env.NEXT_PUBLIC_APP_URL || "https://gyrex.in";
          sendWhatsAppDisconnectedEmail({
            doctorEmail: doctor.email,
            doctorName: doctor.name,
            clinicName: doctor.clinicName,
            reason,
            reconnectUrl: `${baseUrl}/settings/whatsapp`
          }).then(res => {
            if (res.success) {
              waLogInfo('DISCONNECT_EMAIL_DISPATCHED', { doctorId });
            } else {
              waLogWarn('DISCONNECT_EMAIL_FAILED', { doctorId, err: redactErrorForLog(res.error) });
            }
          }).catch(emailErr => {
            waLogError('DISCONNECT_EMAIL_ERROR', { doctorId, err: redactErrorForLog(emailErr) });
          });
        } else {
          waLogInfo('DISCONNECT_EMAIL_THROTTLED', { doctorId });
        }
      }
    } catch (e) {
      waLogError('DISCONNECT_NOTIFICATION_FAILED', { doctorId, err: redactErrorForLog(e) });
    }
  }

  // Runtime session file reader that prevents Next.js Turbopack / Webpack from statically indexing filesystem files
  private readRuntimeSessionFile(dir: string, file: string): string | null {
    try {
      const fullPath = path.resolve(dir, file);
      const readFn = (fs as any)['readFileSync'];
      if (fs.existsSync(fullPath)) {
        return readFn(fullPath, 'utf8');
      }
    } catch {
      return null;
    }
    return null;
  }

  // Resolves a LID to a phone number using Baileys reverse mapping files
  async resolveLidToPhone(doctorId: string, lid: string): Promise<string> {
    try {
      const sessionDir = getDoctorSessionDir(doctorId);
      const fileName = `lid-mapping-${lid}_reverse.json`;
      const raw = this.readRuntimeSessionFile(sessionDir, fileName);
      if (raw) {
        const rawPhone = JSON.parse(raw);
        return String(rawPhone || '').replace('@s.whatsapp.net', '');
      }
    } catch (e) {
      console.error(`[WhatsAppManager] Failed to parse lid mapping for ${lid}:`, e);
    }
    return lid;
  }

  // Normalizes phone numbers to standard format (E.164 without +)
  normalizePhone(phone: string): string {
    if (!phone) return "";
    let cleanPhone = phone.replace(/\D/g, '');
    if (cleanPhone.length === 10) {
      cleanPhone = `91${cleanPhone}`;
    }
    return cleanPhone;
  }

  // Robust comparison comparing the core 10-digit number
  isPhoneMatch(phoneA?: string | null, phoneB?: string | null): boolean {
    if (!phoneA || !phoneB) return false;
    const digitsA = phoneA.replace(/\D/g, '');
    const digitsB = phoneB.replace(/\D/g, '');
    const last10A = digitsA.length >= 10 ? digitsA.slice(-10) : digitsA;
    const last10B = digitsB.length >= 10 ? digitsB.slice(-10) : digitsB;
    return !!last10A && !!last10B && last10A === last10B;
  }

  // Sends an outbound WhatsApp message to a patient, ensures conversation exists in CRM, and saves ChatMessage record
  async sendOutboundPatientMessage(
    sock: any,
    doctorId: string,
    rawPhone: string,
    text: string,
    patientId?: string | null,
    patientName?: string | null
  ): Promise<boolean> {
    try {
      const normalizedPhone = this.normalizePhone(rawPhone);
      if (!normalizedPhone || normalizedPhone.length < 10) {
        waLogError('OUTBOUND_INVALID_PHONE', { doctorId, phoneHash: redactPhoneHash(rawPhone) });
        return false;
      }

      // 1. Anti-Ban Guard: Enforce 10s quiet warm-up period after connection opens
      if (this.isWarmingUp(doctorId)) {
        console.log(`[WhatsAppManager] Device for ${doctorId} is in 10s post-connect warm-up. Pausing outbound message briefly.`);
        await new Promise(res => setTimeout(res, 4000));
      }

      // 2. Anti-Ban Guard: Human jitter and pacing (minimum 3s between messages per doctor)
      const now = Date.now();
      const lastSent = this.lastMessageSentAt.get(doctorId) || 0;
      if (now - lastSent < 3000) {
        const jitter = Math.floor(Math.random() * 2000) + 1500; // 1.5s - 3.5s jitter
        await new Promise(res => setTimeout(res, jitter));
      }
      this.lastMessageSentAt.set(doctorId, Date.now());

      const cleanText = this.sanitizeWhatsAppMarkdown(text);
      const patientJid = `${normalizedPhone}@s.whatsapp.net`;
      const dispatchRes = await this.sendViaOutboxOrDirect({
        sock,
        doctorId,
        recipientPhone: normalizedPhone,
        recipientJid: patientJid,
        source: 'outbound_patient',
        senderName: 'AI Assistant',
        payload: { kind: 'text', text: cleanText },
      });
      waLogInfo('OUTBOUND_MESSAGE_SENT', { doctorId, phoneHash: redactPhoneHash(normalizedPhone) });

      const sentDate = dispatchRes.sentAt;

      // Ensure Conversation exists and is tracked in CRM inbox (deduplicate by 10-digit suffix)
      const last10 = normalizedPhone.slice(-10);
      let conversation = await prisma.conversation.findFirst({
        where: {
          doctorId,
          OR: [
            { patientPhone: normalizedPhone },
            { patientPhone: last10 },
            { patientPhone: { endsWith: last10 } }
          ]
        }
      });

      if (!conversation) {
        conversation = await prisma.conversation.create({
          data: {
            doctorId,
            patientPhone: normalizedPhone,
            patientName: patientName || `Patient +${normalizedPhone}`,
            patientId: patientId || null,
            status: "OPEN",
            lastMessageAt: sentDate,
            createdAt: sentDate,
          }
        });
      } else {
        await prisma.conversation.update({
          where: { id: conversation.id },
          data: {
            lastMessageAt: sentDate,
            status: "OPEN",
            ...(patientName ? { patientName } : {}),
            ...(patientId ? { patientId } : {})
          }
        });
      }

      // Record outbound chat message in CRM with exact WhatsApp timestamp
      await prisma.chatMessage.create({
        data: {
          conversationId: conversation.id,
          direction: "OUTGOING",
          messageType: "text",
          content: cleanText,
          senderName: "AI Assistant",
          createdAt: sentDate,
          ...(isOutboxEnabled() && dispatchRes.waMessageId
            ? { waMessageId: dispatchRes.waMessageId, deliveryStatus: dispatchRes.queuedOnly ? 'PENDING' : 'SENT' }
            : {}),
        }
      });

      this.recordAiReply(doctorId, normalizedPhone);

      return true;
    } catch (err) {
      waLogError('OUTBOUND_MESSAGE_SEND_ERROR', { doctorId, phoneHash: redactPhoneHash(rawPhone), err: redactErrorForLog(err) });
      return false;
    }
  }

  // Connects or reconnects a doctor's WhatsApp session
  async connect(doctorId: string, options: { force?: boolean; operatorResume?: boolean } = {}) {
    // -1. Hard safety block in Local Mock Mode: NEVER open real Baileys sockets or touch auth_info/
    if (this.isLocalMockMode()) {
      this.setMockConnectionState(doctorId, 'CONNECTED_HEALTHY');
      return;
    }

    // 0. Fail-closed single-owner guard: NEVER open sockets if shutting down or advisory lock is not held
    if (this.isShuttingDown || !this.ownerLock.isOwner()) {
      waLogWarn('CONNECT_REJECTED_NO_OWNER_LOCK', { doctorId, shuttingDown: this.isShuttingDown });
      return;
    }

    // H1: Check persisted pause marker BEFORE opening any socket (survives PM2 restarts!)
    const sessionDir = getDoctorSessionDir(doctorId);
    const existingPauseMarker = readPauseMarker(sessionDir);
    if (existingPauseMarker) {
      if (options.operatorResume) {
        clearPauseMarker(sessionDir);
        clearBadSessionState(sessionDir);
        this.reconnectAttempts.delete(doctorId);
        this.consecutive515Count.delete(doctorId);
        this.retryExhaustedAt.delete(doctorId);
        waLogInfo('OPERATOR_CLEARED_PAUSE_MARKER', { doctorId, previousState: existingPauseMarker.state });
      } else {
        this.clinicHealthState.set(doctorId, existingPauseMarker.state);
        waLogWarn('CONNECT_BLOCKED_PERSISTED_PAUSE_MARKER', {
          doctorId,
          state: existingPauseMarker.state,
          statusCode: existingPauseMarker.statusCode,
          reason: existingPauseMarker.reason,
        });
        return;
      }
    } else if (options.operatorResume) {
      clearBadSessionState(sessionDir);
      this.reconnectAttempts.delete(doctorId);
      this.consecutive515Count.delete(doctorId);
      this.retryExhaustedAt.delete(doctorId);
    }

    // 1. Guard against in-flight connection attempts
    if (this.connectingDoctors.has(doctorId)) {
      waLogInfo('CONNECT_ALREADY_IN_PROGRESS', { doctorId });
      return;
    }

    // 2. Guard: If already connected and not forced, do not reconnect
    if (!options.force && this.isConnected(doctorId)) {
      waLogInfo('CONNECT_ALREADY_CONNECTED', { doctorId });
      return;
    }

    // 3. Rate-limit connect calls: Cooldown of 30 seconds between fresh connection requests (unless forced)
    const now = Date.now();
    const lastAttempt = this.lastConnectAttempt.get(doctorId) || 0;
    if (!options.force && now - lastAttempt < 30000) {
      const waitRemaining = Math.ceil((30000 - (now - lastAttempt)) / 1000);
      waLogInfo('CONNECT_RATE_LIMIT_ACTIVE', { doctorId, waitRemaining });
      return;
    }

    // 4. Per-clinic PostgreSQL advisory lock (defense-in-depth)
    const clinicLocked = await this.ownerLock.acquireClinicLock(doctorId);
    if (!clinicLocked) {
      waLogWarn('CONNECT_REJECTED_CLINIC_LOCK_HELD', { doctorId });
      return;
    }

    let keepClinicLock = false;
    this.cancelReconnectTimer(doctorId);
    this.cancelStableResetTimer(doctorId);
    this.lastConnectAttempt.set(doctorId, now);
    this.connectingDoctors.add(doctorId);
    this.clinicHealthState.set(doctorId, 'CONNECTING');
    const myGen = (this.socketGeneration.get(doctorId) || 0) + 1;
    this.socketGeneration.set(doctorId, myGen);
    waLogInfo('STARTING_CONNECTION', { doctorId, gen: myGen, force: Boolean(options.force) });

    try {
      // Clean up any pre-existing dangling socket safely (ALL listeners removed, sock.end() called)
      this.teardownSocket(doctorId);

      // H3: Crash-safe credential integrity check & atomic backup recovery (NEVER overwrites healthy creds.json)
      const credsCheck = ensureHealthyCredsOrRecover(sessionDir);
      if (credsCheck.status === 'RECOVERED_FROM_BACKUP') {
        waLogWarn('CREDS_RECOVERED_FROM_ATOMIC_BACKUP', { doctorId });
      } else if (credsCheck.status === 'CORRUPT_OR_MISSING') {
        this.quarantineSessionDir(doctorId, credsCheck.reason);
        this.connectingDoctors.delete(doctorId);
        this.clinicHealthState.set(doctorId, 'AUTHENTICATION_REQUIRED');
        writePauseMarker(sessionDir, {
          state: 'AUTHENTICATION_REQUIRED',
          statusCode: null,
          reason: credsCheck.reason,
        });
        this.notifyDoctorDisconnected(
          doctorId,
          'WhatsApp session credentials were unreadable and have been quarantined. Please re-link via QR in Settings.'
        );
        return;
      }

      let authState;
      try {
        authState = await useMultiFileAuthState(sessionDir);
      } catch (e) {
        waLogError('AUTH_STATE_LOAD_FAILED_QUARANTINING', { doctorId, err: redactErrorForLog(e) });
        this.quarantineSessionDir(doctorId, 'useMultiFileAuthState_error');
        this.connectingDoctors.delete(doctorId);
        this.clinicHealthState.set(doctorId, 'AUTHENTICATION_REQUIRED');
        writePauseMarker(sessionDir, {
          state: 'AUTHENTICATION_REQUIRED',
          statusCode: null,
          reason: 'useMultiFileAuthState_error',
        });
        this.notifyDoctorDisconnected(
          doctorId,
          'WhatsApp session state could not be loaded and was quarantined for safety. Please re-link via QR in Settings.'
        );
        return;
      }
      const { state, saveCreds } = authState;

      // H3: Serialize saveCreds per clinic + atomically update verified creds.json.bak
      const safeSaveCreds = () => {
        const prev = this.saveCredsQueues.get(doctorId) || Promise.resolve();
        const next = prev
          .catch(() => {})
          .then(async () => {
            await saveCreds();
            backupCredsAtomically(sessionDir);
          })
          .catch((e) => {
            waLogError('SAVE_CREDS_ERROR', { doctorId, err: redactErrorForLog(e) });
          });
        this.saveCredsQueues.set(doctorId, next);
        return next;
      };

      // Use cached WA Web version (refreshed every 6h or explicitly on HTTP 405)
      let version: [number, number, number] = [2, 3000, 1015901307];
      const versionCacheAgeMs = this.cachedWaVersion ? Date.now() - this.cachedWaVersion.fetchedAt : Infinity;
      if (this.cachedWaVersion && versionCacheAgeMs < 6 * 60 * 60 * 1000) {
        version = this.cachedWaVersion.version;
      } else {
        try {
          const vInfo = await fetchLatestBaileysVersion();
          if (vInfo && Array.isArray(vInfo.version) && vInfo.version.length === 3) {
            version = vInfo.version as [number, number, number];
            this.cachedWaVersion = { version, fetchedAt: Date.now() };
          }
        } catch (vErr) {
          waLogWarn('FETCH_WA_VERSION_FALLBACK', { doctorId, err: redactErrorForLog(vErr) });
        }
      }

      // Baileys configuration with realistic browser fingerprint and anti-ban safeguards
      const sock = makeWASocket({
        version: version as any,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys),
        },
        printQRInTerminal: false,
        generateHighQualityLinkPreview: false,
        browser: Browsers.macOS('Desktop'),
        markOnlineOnConnect: false, // Do not instantly broadcast presence on connect (anti-bot safeguard)
        syncFullHistory: false,
        keepAliveIntervalMs: 30000,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        retryRequestDelayMs: 3000,
      });

      this.sockets.set(doctorId, sock);
      keepClinicLock = true;

      sock.ev.on('creds.update', async () => {
        if (!isCurrentSocketEvent(this.socketGeneration.get(doctorId), myGen, this.sockets.get(doctorId), sock)) {
          return;
        }
        await safeSaveCreds();
      });

      sock.ev.on('connection.update', async (update) => {
        // Correction A: Strict socket identity AND generation guard
        // Rejects late/stale events if generation changed OR sockets.get(doctorId) is undefined / replaced
        if (!isCurrentSocketEvent(this.socketGeneration.get(doctorId), myGen, this.sockets.get(doctorId), sock)) {
          return;
        }

        const { connection, lastDisconnect, qr } = update;

        if (update.receivedPendingNotifications) {
          this.pendingNotificationsReady.set(doctorId, true);
          const openedAt = this.connectionOpenAt.get(doctorId);
          waLogInfo('PENDING_NOTIFICATIONS_RECEIVED', {
            doctorId,
            gen: myGen,
            openDurationMs: openedAt ? Date.now() - openedAt : null,
          });
        }

        if (qr) {
          waLogInfo('QR_GENERATED', { doctorId, gen: myGen });
          this.qrCodes.set(doctorId, qr);
        }

        if (connection === 'close') {
          const openedAt = this.connectionOpenAt.get(doctorId);
          const openDurationMs = openedAt ? Date.now() - openedAt : null;
          const wasStable = this.connectionStable.get(doctorId) === true;

          this.cancelStableResetTimer(doctorId);
          this.connectionStable.set(doctorId, false);
          this.inboundHealthy.set(doctorId, false);
          this.pendingNotificationsReady.set(doctorId, false);

          if (this.sockets.get(doctorId) === sock) {
            this.sockets.delete(doctorId);
          }
          this.connectingDoctors.delete(doctorId);
          this.activeConnections.delete(doctorId);
          this.connectionOpenAt.delete(doctorId);

          if (this.isShuttingDown || !this.ownerLock.isOwner()) {
            this.clinicHealthState.set(doctorId, 'DISCONNECTED');
            return;
          }

          const errInfo = redactErrorForLog(lastDisconnect?.error);
          const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
          const isRegistered = Boolean(state.creds?.registered || state.creds?.me);
          const nextAttempt = (this.reconnectAttempts.get(doctorId) || 0) + 1;
          const prev515 = statusCode === DisconnectReason.restartRequired
            ? (this.consecutive515Count.get(doctorId) || 0)
            : 0;

          let badSessionCount: number | undefined;
          if (statusCode === DisconnectReason.badSession) {
            const badState = await recordBadSessionFailure(sessionDir, {
              reason: errInfo.errorMessage || 'badSession_500',
              openDurationMs,
            });
            badSessionCount = badState.consecutiveFailures;
          }

          const decision = classifyDisconnect({
            statusCode,
            errorMessage: errInfo.errorMessage,
            isRegistered,
            attemptNumber: nextAttempt,
            consecutive515Count: prev515,
            badSessionCount,
          });

          waLogWarn('CONNECTION_CLOSED', {
            doctorId,
            gen: myGen,
            statusCode: statusCode ?? null,
            sourceType: decision.sourceType,
            action: decision.action,
            nextState: decision.nextState,
            attempt: nextAttempt,
            maxRetries: decision.maxRetries,
            badSessionCount: badSessionCount ?? null,
            openDurationMs,
            wasStable,
            diagnosticLabel: decision.diagnosticLabel,
            error: errInfo,
          });

          this.clinicHealthState.set(doctorId, decision.nextState);

          if (decision.action === 'HALT_QR_UNREGISTERED') {
            this.qrCodes.delete(doctorId);
            this.reconnectAttempts.delete(doctorId);
            this.consecutive515Count.delete(doctorId);
            void this.ownerLock.releaseClinicLock(doctorId);
            return;
          }

          if (decision.action === 'TERMINAL_LOGGED_OUT') {
            this.clearSession(doctorId, 'logged_out_401');
            logSystemError(new Error(`WhatsApp user explicitly logged out (code 401) for doctor ${doctorId}`), {
              path: 'whatsapp-manager:connection',
              method: 'WA_TERMINAL_AUTH_FAILURE',
              metadata: { doctorId, statusCode: 401, diagnosticLabel: decision.diagnosticLabel },
            });
            if (decision.clinicAlertMessage) {
              this.notifyDoctorDisconnected(doctorId, decision.clinicAlertMessage);
            }
            return;
          }

          if (decision.action === 'TERMINAL_FORBIDDEN_INVESTIGATE' || decision.action === 'TERMINAL_MULTIDEVICE_MISMATCH') {
            // H1: Preserve creds on disk, persist pause marker across restarts, release clinic lock, halt auto-retry
            this.reconnectAttempts.delete(doctorId);
            this.consecutive515Count.delete(doctorId);
            writePauseMarker(sessionDir, {
              state: 'AUTHENTICATION_REQUIRED',
              statusCode: statusCode ?? null,
              reason: decision.diagnosticLabel,
            });
            void this.ownerLock.releaseClinicLock(doctorId);
            logSystemError(new Error(`WhatsApp terminal disconnect (${decision.diagnosticLabel}) for doctor ${doctorId}`), {
              path: 'whatsapp-manager:connection',
              method: 'WA_TERMINAL_AUTH_FAILURE',
              metadata: { doctorId, statusCode, diagnosticLabel: decision.diagnosticLabel, error: errInfo },
            });
            if (decision.clinicAlertMessage) {
              this.notifyDoctorDisconnected(doctorId, decision.clinicAlertMessage);
            }
            return;
          }

          if (decision.action === 'PAUSE_CONFLICT_440') {
            this.reconnectAttempts.delete(doctorId);
            this.consecutive515Count.delete(doctorId);
            writePauseMarker(sessionDir, {
              state: 'PAUSED_CONFLICT',
              statusCode: 440,
              reason: decision.diagnosticLabel,
            });
            void this.ownerLock.releaseClinicLock(doctorId);
            logSystemError(new Error(`WhatsApp 440 socket conflict for doctor ${doctorId}`), {
              path: 'whatsapp-manager:connection',
              method: 'WA_SOCKET_CONFLICT_440',
              metadata: { doctorId, statusCode: 440, pauseMs: CONFLICT_440_PAUSE_MS, error: errInfo },
            });
            if (decision.clinicAlertMessage) {
              this.notifyDoctorDisconnected(doctorId, decision.clinicAlertMessage);
            }
            // Single quiet re-check after 10 minutes
            this.cancelReconnectTimer(doctorId);
            const conflictTimer = setTimeout(() => {
              this.reconnectTimers.delete(doctorId);
              if (!this.isShuttingDown && this.ownerLock.isOwner() && this.clinicHealthState.get(doctorId) === 'PAUSED_CONFLICT') {
                this.connect(doctorId, { force: true, operatorResume: true }).catch((e) => {
                  waLogError('CONFLICT_RECHECK_FAILED', { doctorId, err: redactErrorForLog(e) });
                });
              }
            }, CONFLICT_440_PAUSE_MS);
            if (conflictTimer.unref) conflictTimer.unref();
            this.reconnectTimers.set(doctorId, conflictTimer);
            return;
          }

          if (!decision.shouldRetry) {
            this.reconnectAttempts.delete(doctorId);
            this.consecutive515Count.delete(doctorId);
            if (decision.nextState === 'RETRY_EXHAUSTED') {
              this.retryExhaustedAt.set(doctorId, Date.now());
            } else if (decision.nextState === 'DEGRADED') {
              writePauseMarker(sessionDir, {
                state: 'DEGRADED',
                statusCode: statusCode ?? null,
                reason: decision.diagnosticLabel,
              });
            }
            void this.ownerLock.releaseClinicLock(doctorId);
            if (decision.urgentOpsAlert) {
              logSystemError(new Error(`WhatsApp retries exhausted (${decision.diagnosticLabel}) for doctor ${doctorId}`), {
                path: 'whatsapp-manager:connection',
                method: 'WA_RETRY_EXHAUSTED',
                metadata: { doctorId, statusCode, diagnosticLabel: decision.diagnosticLabel, error: errInfo },
              });
            }
            if (decision.clinicAlertMessage) {
              this.notifyDoctorDisconnected(doctorId, decision.clinicAlertMessage);
            }
            return;
          }

          // Bounded retry with jitter
          if (decision.refreshWaVersion) {
            this.cachedWaVersion = null;
          }
          if (decision.action === 'RETRY_FAST_515') {
            this.consecutive515Count.set(doctorId, prev515 + 1);
          } else {
            this.consecutive515Count.delete(doctorId);
            this.reconnectAttempts.set(doctorId, nextAttempt);
          }

          const jitteredDelayMs = decision.action === 'RETRY_FAST_515'
            ? decision.baseDelayMs
            : applyJitter(decision.baseDelayMs, 0.2);

          waLogInfo('SCHEDULING_BOUNDED_RECONNECT', {
            doctorId,
            action: decision.action,
            attempt: nextAttempt,
            maxRetries: decision.maxRetries,
            delaySec: Math.round(jitteredDelayMs / 1000),
          });

          this.cancelReconnectTimer(doctorId);
          const timer = setTimeout(() => {
            this.reconnectTimers.delete(doctorId);
            if (this.isShuttingDown || !this.ownerLock.isOwner()) return;
            this.connect(doctorId, { force: true }).catch((e) => {
              waLogError('AUTO_RECONNECT_ATTEMPT_FAILED', { doctorId, attempt: nextAttempt, err: redactErrorForLog(e) });
            });
          }, jitteredDelayMs);
          if (timer.unref) timer.unref();
          this.reconnectTimers.set(doctorId, timer);
        } else if (connection === 'open') {
          waLogInfo('CONNECTION_OPEN_VERIFIED', {
            doctorId,
            gen: myGen,
            connectionStable: false,
            inboundHealthy: false,
            stableThresholdSec: Math.round(STABLE_CONNECTION_DURATION_MS / 1000),
          });
          clearPauseMarker(sessionDir);
          this.sockets.set(doctorId, sock);
          keepClinicLock = true;
          this.qrCodes.delete(doctorId);
          this.connectingDoctors.delete(doctorId);
          this.activeConnections.add(doctorId);
          this.clinicHealthState.set(doctorId, 'CONNECTED_HEALTHY');
          this.connectionOpenAt.set(doctorId, Date.now()); // Start 10s warm-up timer
          this.connectionStable.set(doctorId, false);
          this.inboundHealthy.set(doctorId, false);
          this.pendingNotificationsReady.set(doctorId, false);

          // Approved Parameter 3 & 4 + Correction B:
          // Require 120s continuous open before resetting failure counters (NO 60s early shortcut).
          // CONNECTION_STABLE is strictly separated from INBOUND_HEALTHY.
          this.cancelStableResetTimer(doctorId);
          const stableTimer = setTimeout(() => {
            this.stableResetTimers.delete(doctorId);
            if (
              this.isShuttingDown ||
              !this.ownerLock.isOwner() ||
              !isCurrentSocketEvent(this.socketGeneration.get(doctorId), myGen, this.sockets.get(doctorId), sock) ||
              !this.activeConnections.has(doctorId)
            ) {
              return;
            }
            this.connectionStable.set(doctorId, true);
            this.reconnectAttempts.delete(doctorId);
            this.consecutive515Count.delete(doctorId);
            this.retryExhaustedAt.delete(doctorId);
            clearBadSessionState(sessionDir);

            const opened = this.connectionOpenAt.get(doctorId);
            waLogInfo('CONNECTION_STABLE_CONFIRMED', {
              doctorId,
              gen: myGen,
              openDurationMs: opened ? Date.now() - opened : STABLE_CONNECTION_DURATION_MS,
              connectionStable: true,
              inboundHealthy: this.inboundHealthy.get(doctorId) === true,
              receivedPendingNotifications: this.pendingNotificationsReady.get(doctorId) === true,
            });

            // Auto-resolve unread WhatsApp Disconnected alerts only after 120s continuous stability
            prisma.notification.updateMany({
              where: {
                doctorId,
                title: { contains: "WhatsApp Disconnected" },
                isRead: false
              },
              data: { isRead: true }
            }).catch((e) => waLogError('CLEAR_DISCONNECT_NOTIFS_FAILED', { doctorId, err: redactErrorForLog(e) }));
          }, STABLE_CONNECTION_DURATION_MS);
          if (stableTimer.unref) stableTimer.unref();
          this.stableResetTimers.set(doctorId, stableTimer);
        }
      });

      sock.ev.on('messages.update', async (updates) => {
        if (!isCurrentSocketEvent(this.socketGeneration.get(doctorId), myGen, this.sockets.get(doctorId), sock)) {
          return;
        }
        if (!isOutboxEnabled()) return;
        for (const u of updates) {
          const waMessageId = u.key?.id;
          const status = u.update?.status;
          if (!waMessageId || typeof status !== 'number') continue;
          try {
            await this.outboxDispatcher.reconcileDeliveryAck({
              doctorId,
              waMessageId,
              baileysStatus: status,
            });
          } catch (ackErr) {
            waLogWarn('MESSAGES_UPDATE_ACK_ERROR', { doctorId, waMessageId, err: redactErrorForLog(ackErr) });
          }
        }
      });

      sock.ev.on('messages.upsert', async (m) => {
        if (!isCurrentSocketEvent(this.socketGeneration.get(doctorId), myGen, this.sockets.get(doctorId), sock)) {
          return;
        }
        const openedAt = this.connectionOpenAt.get(doctorId);
        const batchDiag = summarizeUpsertBatchForDiagnostics(m.messages);
        waLogInfo('MESSAGES_UPSERT_DIAGNOSTIC', {
          doctorId,
          gen: myGen,
          upsertType: m.type,
          batchCount: batchDiag.total,
          openDurationMs: openedAt ? Date.now() - openedAt : null,
          receivedPendingNotifications: this.pendingNotificationsReady.get(doctorId) === true,
          appendSyncEnabled: isAppendSyncEnabled(),
          counts: batchDiag,
        });

        if (m.type === 'notify') {
          const hasProcessableInbound = m.messages.some(
            (msg) => !msg?.key?.fromMe && Boolean(msg?.message) && msg?.messageStubType !== 2
          );
          if (hasProcessableInbound) {
            this.inboundHealthy.set(doctorId, true);
            this.lastInboundNotifyAt.set(doctorId, Date.now());
          }
          for (const msg of m.messages) {
            await this.processSingleIncomingMessage(sock, doctorId, msg, myGen, { upsertType: 'notify' });
          }
          return;
        }

        if (m.type === 'append' && isAppendSyncEnabled()) {
          for (const msg of m.messages) {
            const rawTs = msg.messageTimestamp ? Number(msg.messageTimestamp) : null;
            const decision = evaluateAppendMessage({
              fromMe: msg.key?.fromMe,
              remoteJid: msg.key?.remoteJid,
              participant: msg.key?.participant,
              messageTimestampSec: rawTs,
            });
            if (decision === 'PERSIST_AND_ALLOW_AI') {
              await this.processSingleIncomingMessage(sock, doctorId, msg, myGen, {
                upsertType: 'append',
                suppressAiForHumanFollowup: false,
              });
            } else if (decision === 'PERSIST_HUMAN_FOLLOWUP') {
              await this.processSingleIncomingMessage(sock, doctorId, msg, myGen, {
                upsertType: 'append',
                suppressAiForHumanFollowup: true,
              });
            }
          }
        }
      });
    } catch (err: any) {
      waLogError('CONNECT_UNHANDLED_ERROR', { doctorId, err: redactErrorForLog(err) });
      this.connectingDoctors.delete(doctorId);
      logSystemError(err, {
        path: 'whatsapp-manager:connect',
        method: 'WA_CONNECTION_ERROR',
        metadata: { doctorId, error: redactErrorForLog(err) }
      });
    } finally {
      // H2: Always release per-clinic advisory lock on early exit / failure so locks never leak
      if (!keepClinicLock) {
        await this.ownerLock.releaseClinicLock(doctorId);
      }
    }
  }

  /**
   * Processes a single incoming WhatsApp message in isolation so any early `return;`
   * exits ONLY this message without aborting subsequent messages in the upsert batch (P0-7).
   */
  private async processSingleIncomingMessage(
    sock: ReturnType<typeof makeWASocket>,
    doctorId: string,
    msg: any,
    myGen: number,
    upsertOptions: { upsertType?: 'notify' | 'append'; suppressAiForHumanFollowup?: boolean } = {}
  ): Promise<void> {
    if (!isCurrentSocketEvent(this.socketGeneration.get(doctorId), myGen, this.sockets.get(doctorId), sock)) {
      return;
    }
    if (msg.key.fromMe) {
      const recipientJid = msg.key.remoteJid;
      if (recipientJid && !recipientJid.includes('@g.us') && !recipientJid.includes('@broadcast') && !recipientJid.includes('@newsletter')) {
        this.recordHumanTakeover(doctorId, recipientJid, 30);
      }
      return;
    }
    if (!msg.message) return;

    const msgId = msg.key.id;
    if (this.isDuplicateMessage(doctorId, msgId)) {
      waLogInfo('DUPLICATE_MESSAGE_SKIPPED', { doctorId, msgId });
      return;
    }

    const remoteJid = msg.key.remoteJid;
    if (!remoteJid) return;

        // 🛡️ PROTOCOL-LEVEL ZERO-TOKEN GATEKEEPER:
        // Immediately drop non-patient sources (Channels/Newsletters, Groups, Broadcasts, and 18-digit server JIDs)
        // BEFORE media downloads, Whisper audio transcriptions, or database queries!
        const isNewsletter = remoteJid.endsWith('@newsletter') || remoteJid.includes('@newsletter');
        const isGroup = remoteJid.endsWith('@g.us') || remoteJid.includes('@g.us') || Boolean(msg.key.participant);
        const isBroadcast = remoteJid.includes('@broadcast');
        const rawJidDigits = remoteJid.split('@')[0].replace(/\D/g, '');
        const isServerChannelId = rawJidDigits.startsWith('120363');
        const isInvalidPhoneLength = rawJidDigits.length > 15 || (rawJidDigits.length < 7 && rawJidDigits !== '0');

        if (isNewsletter || isGroup || isBroadcast || isServerChannelId || isInvalidPhoneLength) {
          // Silently drop non-patient broadcasts and channels with 0 token spend
          return;
        }

        let textMessage = msg.message.conversation || msg.message.extendedTextMessage?.text;

        // Extract true message delivery timestamp from WhatsApp (never use arbitrary server time)
        let messageDate: Date;
        if (msg.messageTimestamp) {
          const ts = typeof msg.messageTimestamp === "number"
            ? msg.messageTimestamp
            : Number(msg.messageTimestamp);
          messageDate = ts > 0 ? new Date(ts * 1000) : new Date();
        } else {
          messageDate = new Date();
        }

        // Incoming patient-shared document or image:
        // PRODUCT POLICY: Gyrex is NOT a medical media archive. Never download, retain, or OCR patient
        // media bytes/URLs — store only minimal conversation metadata and never claim AI inspected the file.
        const docMsg = msg.message.documentMessage || msg.message.documentWithCaptionMessage?.message?.documentMessage;
        const imgMsg = msg.message.imageMessage;
        const mediaAttachment: MediaAttachment | undefined = undefined;

        if (docMsg || imgMsg) {
          const isDoc = Boolean(docMsg);
          const rawCaption = isDoc ? docMsg?.caption : imgMsg?.caption;
          const attachmentMarker = isDoc
            ? `[Patient shared a document — not downloaded or archived; please review directly in WhatsApp]`
            : `[Patient shared an image — not downloaded or archived; please review directly in WhatsApp]`;

          if (rawCaption && rawCaption.trim()) {
            textMessage = `${rawCaption.trim()}\n${attachmentMarker}`;
          } else if (!textMessage) {
            textMessage = attachmentMarker;
          }

          waLogInfo('INCOMING_MEDIA_METADATA_ONLY', {
            doctorId,
            msgId: msgId ?? null,
            mediaType: isDoc ? 'document' : 'image',
            downloaded: false,
          });
        }

        // Voice Note Transcription (Audio Message Fallback via OpenAI Whisper)
        if (!textMessage && msg.message.audioMessage && process.env.OPENAI_API_KEY) {
          try {
            const { downloadMediaMessage } = await import("@whiskeysockets/baileys");
            const audioBuffer = await downloadMediaMessage(msg, "buffer", {});
            if (audioBuffer && audioBuffer.length > 0) {
              const OpenAI = (await import("openai")).default;
              const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
              const { toFile } = await import("openai");
              const file = await toFile(audioBuffer, "voice_note.ogg", { type: "audio/ogg" });
              const transcription = await openai.audio.transcriptions.create({
                file,
                model: "whisper-1",
              });
              if (transcription.text) {
                textMessage = transcription.text.trim();
                waLogInfo('VOICE_NOTE_TRANSCRIBED', { doctorId, phoneHash: redactPhoneHash(remoteJid), contentLength: textMessage.length });

                // Telemetry for Voice Transcription
                if (doctorId && !doctorId.startsWith("mock-")) {
                  const estTokens = Math.ceil(textMessage.length / 4) + 100;
                  prisma.aiTokenLog.create({
                    data: {
                      doctorId,
                      feature: "WHATSAPP_VOICE_NOTE",
                      provider: "OPENAI",
                      model: "whisper-1",
                      promptTokens: 100,
                      completionTokens: Math.ceil(textMessage.length / 4),
                      totalTokens: estTokens,
                      estimatedCostInr: 0.25,
                    }
                  }).catch(e => console.warn("[Telemetry] Voice note logging error:", e?.message || e));
                }
              }
            }
          } catch (audioErr) {
            console.warn(`[WhatsAppManager] Voice note transcription failed:`, audioErr);
          }
        }

        if (remoteJid && textMessage) {
          let rawPhone = remoteJid.replace('@s.whatsapp.net', '').replace('@lid', '');
          
          if (remoteJid.includes('@lid')) {
            rawPhone = await this.resolveLidToPhone(doctorId, rawPhone);
          }
          
          const patientPhone = this.normalizePhone(rawPhone);
          const cleanPhoneDigits = patientPhone.replace(/\D/g, '');

          // Double check normalized phone against invalid or 18-digit channel IDs
          if (cleanPhoneDigits.startsWith('120363') || cleanPhoneDigits.length > 15 || cleanPhoneDigits.length < 7) {
            waLogInfo('IGNORED_INVALID_CHANNEL_PHONE', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
            return;
          }

          waLogInfo('INCOMING_MESSAGE_RECEIVED', {
            doctorId,
            phoneHash: redactPhoneHash(patientPhone),
            contentLength: textMessage.length,
          });

          // --- Shield 1: Comprehensive Spam, Sports, Betting & Gaming Filter ---
          const spamKeywords = [
            "balde vs gavi", "keep playing", "ow.ly", "youtu.be", "bit.ly", "t.me", 
            "earn money", "crypto", "bitcoin", "casino", "derby score", "leaderboard", 
            "win prizes", "prediction", "match prediction", "betting", "lottery", 
            "jackpot", "bonus cash", "click here 🔗", "telegram channel", "fantasy cricket", 
            "dream11", "rummy", "online earning", "work from home earn", "subscribe to my channel",
            "mancity.co", "mancity.com", "fcbarcelona", "barça xi", "city+"
          ];
          const textLowerForSpam = textMessage.toLowerCase();
          const isSpamKeyword = spamKeywords.some(keyword => textLowerForSpam.includes(keyword));

          // Shield 2: Bank OTPs, Carrier SMS forwards, Transaction Alerts
          const isOtpOrBankingSms = /\b(your otp is|one time password|do not share this otp|credited with inr|debited by inr|account balance is inr|recharge successful|pack expired)\b/i.test(textMessage);

          if (isSpamKeyword || isOtpOrBankingSms) {
            waLogInfo('BLOCKED_SPAM_OR_OTP', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
            return; // Skip processing this message entirely
          }

          // --- Shield 3: Unsolicited External Promotional Link Drops from Unknown Senders ---
          const hasUrl = /https?:\/\/[^\s]+|www\.[^\s]+|[a-z0-9-]+\.(?:com|co|io|link|app|xyz|me|club|live|tv)\/[^\s]*/i.test(textMessage);
          if (hasUrl) {
            const clinicalKeywords = [
              "appointment", "clinic", "hospital", "consult", "consultation",
              "fever", "cough", "cold", "pain", "headache", "vomiting", "diarrhea", "rash",
              "baby", "child", "infant", "pediatric", "bache", "bimar", "dawai", "medicine",
              "report", "test", "scan", "ultrasound", "blood", "cbc", "kft", "lft", "timing",
              "fees", "opd", "morning", "evening", "slot", "schedule", "visit", "vaccine", "vaccination"
            ];
            const hasClinicalIntent = clinicalKeywords.some(kw => textLowerForSpam.includes(kw));
            if (!hasClinicalIntent) {
              waLogInfo('BLOCKED_NON_CLINICAL_LINK', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
              return;
            }
          }

          // --- Shield 4: Bot Template Echo Filter ---
          if (isBotTemplateEcho(textMessage)) {
            waLogInfo('IGNORED_BOT_TEMPLATE_ECHO', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
            return; // Skip processing this message entirely
          }

          // --- Special Routing: Super Admin Platform WhatsApp Bot (Audits, Sales, Support) ---
          if (doctorId === 'PLATFORM_SUPERADMIN') {
            waLogInfo('ROUTING_TO_SUPERADMIN_CONCIERGE', { phoneHash: redactPhoneHash(patientPhone) });
            try {
              await PlatformWhatsAppConciergeService.handleIncomingMessage(patientPhone, textMessage, doctorId);
            } catch (conciergeErr: any) {
              waLogError('CONCIERGE_ERROR', { phoneHash: redactPhoneHash(patientPhone), err: redactErrorForLog(conciergeErr) });
              logSystemError(conciergeErr, {
                path: 'whatsapp-manager:concierge',
                method: 'WA_CONCIERGE_ERROR',
                metadata: { doctorId, phoneHash: redactPhoneHash(patientPhone), contentLength: textMessage.length }
              });
            }
            return;
          }

          // --- Process the incoming message via AI Agents ---
          let inFlightKey: string | null = null;
          try {
            // 1. Fetch Doctor and Practitioners to detect Staff
            const doctorInfo = await prisma.doctor.findUnique({
              where: { id: doctorId },
              select: { 
                enableAIAutoResponder: true,
                timezone: true,
                phone: true,
                name: true,
                clinicName: true,
                specialty: true,
                address: true,
                city: true,
                googleReviewLink: true,
                createdAt: true,
                subscriptionStatus: true,
                subscriptionExpiry: true,
                opdStatus: true,
                opdDelayMinutes: true,
                opdStatusNote: true,
                opdStatusUpdatedAt: true,
                opdPausedUntil: true,
                opdPauseReason: true,
                maxDailyAiBookings: true,
                maxMorningAiBookings: true,
                maxEveningAiBookings: true,
                aiSlotPacing: true,
                workingHoursStart: true,
                workingHoursEnd: true,
                package: {
                  include: {
                    packageFeatures: {
                      include: { feature: true }
                    }
                  }
                }
              }
            });

            // Fetch connected GMB profile for clinic address (most recently synced)
            const gbpAccount = await prisma.gbpAccount.findFirst({
              where: { doctorId },
              orderBy: { lastSyncAt: 'desc' },
              select: { insightsData: true }
            });
            const gbpInsights = (gbpAccount?.insightsData && typeof gbpAccount.insightsData === 'object')
              ? gbpAccount.insightsData as Record<string, any>
              : null;

            const resolvedClinicLocation = resolveExactClinicLocation(doctorInfo, gbpAccount);
            const clinicAddress = resolvedClinicLocation.address;
            const clinicMapsUri = resolvedClinicLocation.mapsUrl;

            // Auto-heal doctor record if GMB has verified address and doctor table is contradictory or missing address
            if (gbpInsights?.formattedAddress && (doctorInfo?.address !== gbpInsights.formattedAddress || (doctorInfo?.city && !gbpInsights.formattedAddress.toLowerCase().includes(doctorInfo.city.toLowerCase())))) {
              prisma.doctor.update({
                where: { id: doctorId },
                data: {
                  address: gbpInsights.formattedAddress,
                  city: gbpInsights.formattedAddress.split(",").slice(-3, -2)[0]?.trim() || undefined,
                }
              }).catch(() => {});
            }

            const clinicWebsite = await prisma.clinicWebsite.findUnique({
              where: { doctorId },
              select: { subdomain: true, customDomain: true, siteTitle: true }
            });
            const websiteUrl = clinicWebsite?.customDomain
              ? `https://${clinicWebsite.customDomain}`
              : (clinicWebsite?.subdomain ? `https://${clinicWebsite.subdomain}.gyrex.in` : null);

            const practitioners = await prisma.practitioner.findMany({
              where: { doctorId, isActive: true },
              select: {
                id: true,
                phone: true,
                name: true,
                specialty: true,
                qualification: true,
                consultationFee: true,
                workingDays: true,
                workingHoursStart: true,
                workingHoursEnd: true,
                isOwner: true,
              },
              orderBy: { displayOrder: "asc" }
            });

            // Cascading specialty resolution:
            // 1. Doctor.specialty (direct setting)
            // 2. Owner Practitioner specialty (Settings -> Doctors & OPD)
            // 3. First active Practitioner specialty
            // 4. GBP Primary Category (from Google Business Profile insightsData)
            const ownerPractitioner = practitioners.find(p => p.isOwner) || practitioners[0];
            const gbpPrimaryCategory = gbpInsights?.categories?.primaryCategory?.displayName ||
              (typeof gbpInsights?.primaryCategory === 'string' ? gbpInsights.primaryCategory : undefined);

            const effectiveDoctorSpecialty = 
              doctorInfo?.specialty?.trim() ||
              ownerPractitioner?.specialty?.trim() ||
              gbpPrimaryCategory?.trim() ||
              undefined;

            // Auto-heal Doctor.specialty in DB if missing but available via Owner Practitioner or GBP
            if (!doctorInfo?.specialty?.trim() && effectiveDoctorSpecialty) {
              prisma.doctor.update({
                where: { id: doctorId },
                data: { specialty: effectiveDoctorSpecialty }
              }).catch(() => {});
            }

            const staffMembers = await prisma.staffMember.findMany({
              where: { doctorId, isActive: true },
              select: { id: true, name: true, phone: true, role: true }
            });

            const matchedPractitioner = practitioners.find(p => p.phone && this.isPhoneMatch(p.phone, patientPhone));
            const matchedStaff = staffMembers.find(s => s.phone && this.isPhoneMatch(s.phone, patientPhone));
            const isOwnerMatch = doctorInfo?.phone && this.isPhoneMatch(doctorInfo.phone, patientPhone);

            const isStaff = !!matchedPractitioner || !!matchedStaff || !!isOwnerMatch;
            const staffName = matchedPractitioner?.name || matchedStaff?.name || doctorInfo?.name || "Doctor";
            const isDiagnosticStaff = Boolean(
              matchedStaff && 
              /lab|pathology|diagnostic|radiology|scan|imaging|sample/i.test(matchedStaff.name)
            );

            // Check Whitelist Diagnostic Partners configured by Doctor in WhatsApp Settings
            const appointmentAgentConfig = await prisma.aIAgentConfig.findUnique({
              where: { doctorId_agentType: { doctorId, agentType: "APPOINTMENT" } },
              select: { config: true }
            });
            const rawAgentCfg = (appointmentAgentConfig?.config as any) || {};
            const whitelistPartners = (rawAgentCfg.diagnosticPartners || []) as Array<{ name: string; phone: string }>;
            const silentPartnerPhones = (rawAgentCfg.silentPartnerNumbers || []) as string[];

            const matchedWhitelistPartner = whitelistPartners.find(p => p.phone && this.isPhoneMatch(p.phone, patientPhone));
            const isSilentPartnerPhone = silentPartnerPhones.some(p => this.isPhoneMatch(p, patientPhone));
            const isDiagnosticPartner = isDiagnosticStaff || Boolean(matchedWhitelistPartner) || isSilentPartnerPhone;
            const diagnosticPartnerName = matchedWhitelistPartner?.name || (isDiagnosticStaff ? staffName : "Diagnostic Partner");

            if (isDiagnosticPartner) {
              waLogInfo('SENDER_RECOGNIZED_DIAGNOSTIC_PARTNER', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
            } else if (isStaff) {
              waLogInfo('SENDER_RECOGNIZED_STAFF', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
            } else {
              waLogInfo('SENDER_RECOGNIZED_PATIENT', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
            }

            let patient = null;
            if (!isStaff) {
              // Find patient with resilient 10-digit matching across formats (+91, 91, 10-digit)
              const cleanPtDigits = patientPhone.replace(/\D/g, '');
              const last10Digits = cleanPtDigits.length >= 10 ? cleanPtDigits.slice(-10) : cleanPtDigits;
              patient = await prisma.patient.findFirst({
                where: {
                  doctorId,
                  OR: [
                    { phone: patientPhone },
                    { phone: `+${patientPhone}` },
                    ...(last10Digits.length >= 10 ? [{ phone: { endsWith: last10Digits } }] : [])
                  ]
                },
              });

              // If no patient exists, do NOT auto-create an ACTIVE patient in CRM!
              // The incoming message creates or updates a Conversation only.
              // A Patient record is only created upon confirmed booking ([BOOK_APPOINTMENT]) or explicit CRM registration.
              if (patient) {
                // Self-heal: Clean up emojis or legacy artifacts from existing patient records
                const cleanFirst = sanitizePersonName(patient.firstName || "");
                let cleanLast = sanitizePersonName(patient.lastName || "");
                if (cleanLast.startsWith("+")) cleanLast = "";

                if ((cleanFirst && cleanFirst !== patient.firstName) || cleanLast !== (patient.lastName || "")) {
                  patient = await prisma.patient.update({
                    where: { id: patient.id },
                    data: {
                      firstName: cleanFirst || "Patient",
                      lastName: cleanLast
                    }
                  });
                  waLogInfo('PATIENT_NAME_SANITIZED', { doctorId, patientId: patient.id });
                }
              }

              if (patient && !isStaff && /^(stop|unsubscribe|optout|opt-out)$/i.test(textMessage.trim())) {
                await prisma.patient.update({
                  where: { id: patient.id },
                  data: { isBlocked: true }
                });
                waLogInfo('PATIENT_OPTED_OUT_STOP', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                
                try {
                  const optOutReply = "You have successfully opted out of automated messages from our clinic. You will no longer receive automated surveys or reminders.";
                  await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'opt_out_reply', correlationId: msgId, payload: { kind: 'text', text: optOutReply } });
                } catch (e: any) {
                  waLogWarn('OPT_OUT_CONFIRMATION_FAILED', { doctorId, phoneHash: redactPhoneHash(patientPhone), err: redactErrorForLog(e) });
                }
                return;
              }

              if (patient && patient.isBlocked) {
                waLogInfo('IGNORED_BLOCKED_PATIENT', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                return; // Skip processing
              }
            }

            const formattedPhoneName = patientPhone.startsWith("+") ? patientPhone : `+${patientPhone}`;

            const rawPatientName = isDiagnosticPartner
              ? `${diagnosticPartnerName} (Diagnostic Partner)`
              : (isStaff
                  ? (staffName ? `${staffName} (Doctor/Staff)` : "Clinic Staff/Doctor")
                  : (patient
                      ? `${patient.firstName} ${patient.lastName}`.trim()
                      : formattedPhoneName));
            const patientName = isDiagnosticPartner || isStaff || patient ? (sanitizePersonName(rawPatientName) || "Patient") : formattedPhoneName;

            // Find or create Conversation (deduplicate by 10-digit suffix)
            const last10Incoming = patientPhone.slice(-10);
            let conversation = await prisma.conversation.findFirst({
              where: {
                doctorId,
                OR: [
                  { patientPhone },
                  { patientPhone: last10Incoming },
                  { patientPhone: { endsWith: last10Incoming } }
                ]
              }
            });

            if (!conversation) {
              conversation = await prisma.conversation.create({
                data: {
                  doctorId,
                  patientPhone,
                  patientName,
                  patientId: isStaff ? null : (patient ? patient.id : null),
                  status: "OPEN",
                  lastMessageAt: messageDate,
                  createdAt: messageDate,
                }
              });
            } else {
              const updatedData: any = {
                lastMessageAt: messageDate, 
                unreadCount: { increment: 1 }, 
                status: "OPEN",
              };
              // Link patientId if an existing patient was found and conversation didn't have one
              if (!conversation.patientId && patient) {
                updatedData.patientId = patient.id;
              }
              if (patient && patient.firstName !== "Patient" && (!conversation.patientName || conversation.patientName === "Patient" || conversation.patientName.includes("+"))) {
                updatedData.patientName = `${patient.firstName} ${patient.lastName}`.trim();
              } else if (!patient && !isStaff && conversation.patientName !== formattedPhoneName) {
                // If unregistered, ensure name is strictly the phone number, removing legacy pushNames
                updatedData.patientName = formattedPhoneName;
              }
              await prisma.conversation.update({
                where: { id: conversation.id },
                data: updatedData
              });
            }

            // Determine message type for CRM display (metadata only — no media bytes downloaded)
            const chatMessageType = docMsg
              ? "document"
              : (imgMsg ? "image" : (msg.message.audioMessage ? "audio" : "text"));

            // H5: Durable inbound deduplication via ChatMessage.waMessageId BEFORE AI execution
            const persistedInbound = await persistInboundWithDeduplication({
              doctorId,
              conversationId: conversation.id,
              waMessageId: msgId,
              content: textMessage,
              messageType: chatMessageType,
              senderName: patientName,
              createdAt: messageDate,
              useDurableWaMessageId: isOutboxEnabled() || isAppendSyncEnabled(),
            });
            if (persistedInbound.isDuplicate) {
              return;
            }

            // H5: Older `append` messages (15m–6h) are persisted in inbox & flagged for human follow-up (NO delayed AI reply)
            if (upsertOptions.suppressAiForHumanFollowup) {
              await prisma.conversation.update({
                where: { id: conversation.id },
                data: { unreadCount: { increment: 1 } },
              }).catch(() => {});
              await prisma.chatMessage.create({
                data: {
                  conversationId: conversation.id,
                  direction: "INTERNAL_NOTE",
                  messageType: "text",
                  content: "⏳ Missed While Offline — Recovered via reconnect sync. Needs staff follow-up (automated AI reply suppressed).",
                  senderName: "System",
                  createdAt: new Date(),
                },
              }).catch(() => {});
              waLogInfo('APPEND_MESSAGE_ROUTED_TO_HUMAN_FOLLOWUP', { doctorId, conversationId: conversation.id });
              return;
            }

            // 🛡️ 1. STAFF MEDIA & REPORT UPLOAD SILENCE FILTER
            // When recognized clinic staff or doctor uploads or shares a report, document, or media file,
            // silently ingest into the chat history without triggering Staff Assistant AI or consuming tokens.
            if (isStaff && (mediaAttachment || docMsg || imgMsg)) {
              waLogInfo('STAFF_MEDIA_STORED_NO_AI', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
              return;
            }

            // 🛡️ 1b. DIAGNOSTIC LAB / PARTNER SILENT FILTER
            // When messages or reports arrive from a registered diagnostic lab, pathology center, or scan partner:
            // silently ingest into conversation without triggering AI Receptionist or consuming tokens.
            if (isDiagnosticPartner) {
              waLogInfo('DIAGNOSTIC_PARTNER_STORED_NO_AI', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
              return;
            }

            // 🛡️ 2. ZERO-TOKEN DIAGNOSTIC REPORT / DOCUMENT INGESTION FILTER
            // When a patient or external contact shares a diagnostic document (PDF, scan, medical report)
            // without an explicit booking intent (e.g. appointment, book, slot, timing):
            // - Bypass multimodal vision OCR (0 tokens spent)
            // - Acknowledge receipt with the clinic consultation guidance message:
            //   "Namaste 🙏 Thank you. Your diagnostic report has been received. Please present this report to Dr. {DoctorName} during your consultation."
            const hasMediaReport = Boolean(mediaAttachment) || Boolean(docMsg) || Boolean(imgMsg);
            if (hasMediaReport && !isStaff) {
              const cleanCaption = textMessage
                .replace(/\[Patient shared diagnostic document:[^\]]*\]/gi, '')
                .replace(/\[Patient shared a medical image\/photo\]/gi, '')
                .trim();

              const isExplicitBookingIntent = /(?:appointment|book|schedule|visit|slot|timing|fees?|available|milan|dikhana|dikha sakte|checkup)/i.test(cleanCaption);

              if (!isExplicitBookingIntent) {
                waLogInfo('REPORT_RECEIVED_ZERO_TOKEN_ACK', { doctorId, phoneHash: redactPhoneHash(patientPhone) });

                const rawDocName = doctorInfo?.name || "the Doctor";
                const { formatDoctorDisplayName } = await import("@/lib/utils");
                const doctorDisplayName = formatDoctorDisplayName(rawDocName);

                const reportReply = `Namaste 🙏 Thank you. Your diagnostic report has been received. Please present this report to ${doctorDisplayName} during your consultation.`;

                await this.sendOutboundPatientMessage(sock, doctorId, patientPhone, reportReply).catch((err) => {
                  waLogWarn('REPORT_CONFIRMATION_SEND_FAILED', { doctorId, phoneHash: redactPhoneHash(patientPhone), err: redactErrorForLog(err) });
                });

                return;
              }
            }

            // 🛡️ UPSTREAM MULTI-CLASS INTENT GATEKEEPER (Pharma, CME, Academic Spam, Personal, OTPs, Diagnostic Lab Alerts)
            if (!isStaff) {
              const { classifyWhatsAppMessage } = await import("@/lib/whatsapp-intent-classifier");
              const classification = classifyWhatsAppMessage(textMessage, doctorInfo?.name, patientPhone);

              if (classification.category === "TRANSACTIONAL_OTP" || classification.category === "ACADEMIC_PUBLISHING_SPAM") {
                waLogInfo('INTENT_CLASSIFIER_IGNORED', { doctorId, phoneHash: redactPhoneHash(patientPhone), category: classification.category });
                return;
              }

              if (classification.category === "DIAGNOSTIC_LAB_NOTICE") {
                waLogInfo('INTENT_DIAGNOSTIC_LAB_NOTICE', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                return;
              }

              if (classification.category === "CME_ACADEMIC_WEBINAR") {
                waLogInfo('INTENT_CME_WEBINAR_FORWARDED', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                const docPhoneClean = (doctorInfo?.phone || "").replace(/\D/g, '');
                if (docPhoneClean.length >= 10 && !this.isPhoneMatch(docPhoneClean, patientPhone)) {
                  const alertMsg = `🎓 *CME / Academic Webinar Received*\n\nA clinical webinar invitation was received on clinic WhatsApp from *${patientPhone}*:\n\n${classification.doctorNotificationBody || textMessage.slice(0, 300)}`;
                  await this.sendOutboundPatientMessage(sock, doctorId, docPhoneClean, alertMsg).catch(() => {});
                }
                return;
              }

              if (classification.category === "PHARMA_MEDICAL_REP") {
                waLogInfo('INTENT_PHARMA_PROMO_FORWARDED', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                const docPhoneClean = (doctorInfo?.phone || "").replace(/\D/g, '');
                if (docPhoneClean.length >= 10 && !this.isPhoneMatch(docPhoneClean, patientPhone)) {
                  const alertMsg = `💊 *Pharma / MR Update Received*\n\nFrom: *${patientPhone}*\n\n"${textMessage.slice(0, 250)}..."`;
                  await this.sendOutboundPatientMessage(sock, doctorId, docPhoneClean, alertMsg).catch(() => {});
                }
                return;
              }

              if (classification.category === "PERSONAL_PEER") {
                waLogInfo('INTENT_PERSONAL_PEER_ALERTED', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                const docPhoneClean = (doctorInfo?.phone || "").replace(/\D/g, '');
                if (docPhoneClean.length >= 10 && !this.isPhoneMatch(docPhoneClean, patientPhone)) {
                  const alertMsg = `📱 *Personal Message Received*\n\nFrom: *${patientPhone}*\n"${textMessage}"\n\n_(The AI receptionist stayed silent so you can reply personally.)_`;
                  await this.sendOutboundPatientMessage(sock, doctorId, docPhoneClean, alertMsg).catch(() => {});
                }
                return;
              }
            }

            // Check if this is a reply to the review survey or a recent completed appointment
            let pendingAppointment = null;
            if (!isStaff && patient) {
              pendingAppointment = await prisma.appointment.findFirst({
                where: {
                  doctorId,
                  patientId: patient.id,
                  reviewStatus: "SURVEY_SENT"
                },
                orderBy: { createdAt: "desc" }
              });

              if (!pendingAppointment) {
                pendingAppointment = await prisma.appointment.findFirst({
                  where: {
                    doctorId,
                    patientId: patient.id,
                    status: "COMPLETED",
                    reviewStatus: { in: ["NOT_SENT", "SURVEY_SENT"] }
                  },
                  orderBy: { createdAt: "desc" }
                });
              }
            }

            // Check recent outgoing chat message to see if a review survey was sent
            // ── Check if incoming message is a booking request ────────────────
            const textLower = textMessage.trim().toLowerCase();
            const isBookingRequest = /appointment|book|visit|schedule|consult|slot|timing|fee|doctor|vaccine|vaccination/i.test(textLower);

            // Check if the last outgoing message was sent by AI Assistant
            const lastOutgoingMsg = await prisma.chatMessage.findFirst({
              where: { conversationId: conversation.id, direction: "OUTGOING" },
              orderBy: { createdAt: "desc" }
            });

            const isLastMsgFromAI = lastOutgoingMsg?.senderName === "AI Assistant";
            const lastMsgContent = lastOutgoingMsg?.content?.toLowerCase() || "";

            // Context-Aware Intent Detection
            const isSurveyContext = !isLastMsgFromAI && (lastMsgContent.includes("happy with your care") || lastMsgContent.includes("rate your experience") || lastMsgContent.includes("reply *yes*") || lastMsgContent.includes("opt out"));
            const isConfirmationContext = !isLastMsgFromAI && (lastMsgContent.includes("reminder") || lastMsgContent.includes("appointment tomorrow"));

            const isYes = /^(yes|y|yeah|yep|sure|absolutely|of course|great|good|ok|okay|thx|thanks|1|👍|😊|🌟|❤️)$/i.test(textLower) || 
              textLower === "yes" || textLower === "yeah" || textLower === "sure" || textLower === "ok" || textLower === "okay";
            const isNo = /^(no|n|nope|nah|never|bad|2)$/i.test(textLower) || textLower === "no" || textLower === "bad" || textLower === "poor";

            // 🛡️ LOCKED SAFE HUMAN TAKEOVER (4h Clinical/Safety Escalation — NEVER auto-unmutes on booking keywords)
            if (!isStaff && this.isUnderLockedHumanTakeover(doctorId, patientPhone)) {
              waLogInfo('LOCKED_SAFE_TAKEOVER_MUTE', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
              return;
            }

            // 🛡️ LAYER 1 — NON-OVERRIDABLE DETERMINISTIC CLINICAL TRIAGE (Runs BEFORE LLM & BEFORE trainingPrompt)
            if (!isStaff && textMessage) {
              const triage = evaluateClinicalTriage(textMessage, formatDoctorDisplayName(doctorInfo?.name));
              if (triage.triggered && triage.responseMessage) {
                waLogWarn('CLINICAL_TRIAGE_TRIGGERED', {
                  doctorId,
                  phoneHash: redactPhoneHash(patientPhone),
                  category: triage.category,
                  severity: triage.severity,
                  conversationId: conversation.id,
                });
                const safeReply = this.sanitizeWhatsAppMarkdown(triage.responseMessage);
                await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'clinical_triage', correlationId: msgId, conversationId: conversation.id, senderName: 'AI Assistant', payload: { kind: 'text', text: safeReply } });
                const triageOutTime = new Date();
                await prisma.chatMessage.create({
                  data: {
                    conversationId: conversation.id,
                    direction: "OUTGOING",
                    messageType: "text",
                    content: safeReply,
                    senderName: "AI Assistant",
                    createdAt: triageOutTime,
                  },
                });
                await prisma.conversation.update({
                  where: { id: conversation.id },
                  data: { lastMessageAt: triageOutTime },
                });
                if (triage.requireLockedHumanTakeover) {
                  this.recordLockedHumanTakeover(doctorId, patientPhone, SAFE_HUMAN_TAKEOVER_MINUTES);
                }
                if (triage.notifyClinicUrgent) {
                  prisma.notification.create({
                    data: {
                      doctorId,
                      title: "Urgent Patient Inquiry — Needs Doctor Review",
                      message: "A patient message triggered a clinical safety escalation. AI auto-replies are paused for 4 hours for this conversation.",
                      type: triage.severity === "EMERGENCY" ? "ERROR" : "WARNING",
                      actionUrl: `/whatsapp?conversation=${conversation.id}`,
                    },
                  }).catch((nErr) => waLogWarn('TRIAGE_NOTIF_CREATE_FAILED', { doctorId, err: redactErrorForLog(nErr) }));
                }
                return;
              }
            }

            // 🛡️ SMART INTENT-AWARE HUMAN TAKEOVER (Auto-Mute with Booking Wake-Up)
            // If clinic staff or doctor was recently chatting manually with this patient (within 30 mins):
            const isMemoryTakeover = this.isUnderHumanTakeover(doctorId, patientPhone);
            const isDbTakeover = Boolean(
              lastOutgoingMsg &&
              !isLastMsgFromAI &&
              (messageDate.getTime() - new Date(lastOutgoingMsg.createdAt).getTime() < 30 * 60 * 1000)
            );
            const isHumanTakeoverActive = (isMemoryTakeover || isDbTakeover) && !isStaff && !isSurveyContext && !isConfirmationContext;

            if (isHumanTakeoverActive) {
              const explicitBookingIntent = /(?:appointment|book|schedule|visit|slot|timing|time\s*slot|available|milan|dikhana|dikha sakte|checkup|aana chahta|fees?|charges?|consultation)/i.test(textMessage);

              if (explicitBookingIntent) {
                waLogInfo('HUMAN_TAKEOVER_AUTO_UNMUTE_BOOKING', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                this.clearHumanTakeover(doctorId, patientPhone);
              } else {
                waLogInfo('HUMAN_TAKEOVER_MUTED', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                return;
              }
            }

            // ── DECOUPLED SURVEY RESPONSE HANDLING ──────────────────────────
            // Google Policy Compliance: Survey result NEVER gates Google review invitation.
            // All respondents are scheduled for a delayed neutral Google review invitation 24 hours later.
            if (isSurveyContext) {
              const doctorData = await prisma.doctor.findUnique({ 
                where: { id: doctorId }, 
                select: { clinicName: true, name: true }
              });
              const clinicName = doctorData?.clinicName || "our clinic";

              if (isYes) {
                // POSITIVE SURVEY RESPONSE: Warm acknowledgment; schedule delayed invitation
                const replyText = `Thank you so much for your positive feedback! We are delighted to hear that you had a good experience at ${clinicName}. Wishing you the very best of health!`;
                await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'survey_or_confirm', correlationId: msgId, conversationId: conversation.id, senderName: 'Clinic', payload: { kind: 'text', text: replyText } });
                const outTime = new Date();
                await prisma.chatMessage.create({
                  data: { conversationId: conversation.id, direction: "OUTGOING", messageType: "text", content: replyText, senderName: "Clinic", createdAt: outTime }
                });
                await prisma.conversation.update({
                  where: { id: conversation.id },
                  data: { lastMessageAt: outTime }
                });

                if (pendingAppointment) {
                  await prisma.appointment.update({
                    where: { id: pendingAppointment.id },
                    data: { reviewStatus: "POSITIVE_RESPONSE" }
                  });

                  // Store immutable survey-completion event timestamp in AppointmentFollowUp
                  await prisma.appointmentFollowUp.create({
                    data: {
                      appointmentId: pendingAppointment.id,
                      type: "SURVEY_RESPONSE_POSITIVE",
                      sentAt: messageDate,
                    }
                  });

                  // Log scheduling audit entry
                  await prisma.auditLog.create({
                    data: {
                      userId: doctorId,
                      userType: "CLINIC",
                      action: "REVIEW_INVITATION_SCHEDULED",
                      details: {
                        appointmentId: pendingAppointment.id,
                        patientId: patient?.id,
                        channel: "WHATSAPP",
                        reason: "COMPLETED_EXPERIENCE_SURVEY",
                        surveyResponse: "POSITIVE",
                        delayHours: 24,
                      }
                    }
                  });
                }

                return; // Don't pass to AI agent
              } else if (isNo) {
                // NEGATIVE SURVEY RESPONSE: Sincere apology + internal service recovery workflow
                // CRITICAL: Does NOT suppress the 24h delayed Google review invitation.
                const replyText = `We are so sorry to hear that we didn't meet your expectations. We take patient feedback very seriously.\n\nCould you please share a bit more about what went wrong? Our management team will review your feedback immediately so we can make things right.`;
                await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'survey_or_confirm', correlationId: msgId, conversationId: conversation.id, senderName: 'Clinic', payload: { kind: 'text', text: replyText } });
                const outTimeNo = new Date();
                await prisma.chatMessage.create({
                  data: { conversationId: conversation.id, direction: "OUTGOING", messageType: "text", content: replyText, senderName: "Clinic", createdAt: outTimeNo }
                });
                await prisma.conversation.update({
                  where: { id: conversation.id },
                  data: { lastMessageAt: outTimeNo }
                });
                
                // Alert Clinic Owner via an internal note for service recovery
                await prisma.chatMessage.create({
                  data: { conversationId: conversation.id, direction: "INTERNAL_NOTE", messageType: "text", content: "🚨 ALERT: Patient expressed dissatisfaction with their recent consultation.", senderName: "System", createdAt: outTimeNo }
                });

                if (pendingAppointment) {
                  await prisma.appointment.update({
                    where: { id: pendingAppointment.id },
                    data: { reviewStatus: "NEGATIVE_RESPONSE" }
                  });

                  // Store immutable survey-completion event timestamp in AppointmentFollowUp
                  await prisma.appointmentFollowUp.create({
                    data: {
                      appointmentId: pendingAppointment.id,
                      type: "SURVEY_RESPONSE_NEGATIVE",
                      sentAt: messageDate,
                    }
                  });

                  // Log scheduling audit entry
                  await prisma.auditLog.create({
                    data: {
                      userId: doctorId,
                      userType: "CLINIC",
                      action: "REVIEW_INVITATION_SCHEDULED",
                      details: {
                        appointmentId: pendingAppointment.id,
                        patientId: patient?.id,
                        channel: "WHATSAPP",
                        reason: "COMPLETED_EXPERIENCE_SURVEY",
                        surveyResponse: "NEGATIVE",
                        delayHours: 24,
                      }
                    }
                  });
                }

                return; // Don't pass to AI agent
              } else {
                // ARBITRARY / FREE-TEXT / NEUTRAL SURVEY RESPONSE:
                // Per policy: Do NOT classify as POSITIVE_RESPONSE. Acknowledge and schedule review invitation.
                const replyText = `Thank you for sharing your feedback with our clinic team. We truly appreciate you taking the time to help us improve.`;
                await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'survey_or_confirm', correlationId: msgId, conversationId: conversation.id, senderName: 'Clinic', payload: { kind: 'text', text: replyText } });
                const outTimeOther = new Date();
                await prisma.chatMessage.create({
                  data: { conversationId: conversation.id, direction: "OUTGOING", messageType: "text", content: replyText, senderName: "Clinic", createdAt: outTimeOther }
                });
                await prisma.conversation.update({
                  where: { id: conversation.id },
                  data: { lastMessageAt: outTimeOther }
                });

                if (pendingAppointment) {
                  // Keep reviewStatus intact (do not assign false positive status)
                  // Store immutable survey-completion event timestamp in AppointmentFollowUp
                  await prisma.appointmentFollowUp.create({
                    data: {
                      appointmentId: pendingAppointment.id,
                      type: "SURVEY_RESPONSE_CUSTOM",
                      sentAt: messageDate,
                    }
                  });

                  // Log scheduling audit entry
                  await prisma.auditLog.create({
                    data: {
                      userId: doctorId,
                      userType: "CLINIC",
                      action: "REVIEW_INVITATION_SCHEDULED",
                      details: {
                        appointmentId: pendingAppointment.id,
                        patientId: patient?.id,
                        channel: "WHATSAPP",
                        reason: "COMPLETED_EXPERIENCE_SURVEY",
                        surveyResponse: "CUSTOM",
                        delayHours: 24,
                      }
                    }
                  });
                }

                return; // Don't pass to AI agent
              }
            }

            // Check if patient is confirming an appointment
            const textLowerConfirm = textMessage.trim().toLowerCase();
            const isConfirming = isConfirmationContext && (isYes || textLowerConfirm.includes("confirm"));

            if (isConfirming && patient) {
              // Find nearest upcoming unconfirmed appointment
              const upcomingAppointment = await prisma.appointment.findFirst({
                where: {
                  doctorId,
                  patientId: patient.id,
                  date: { gte: new Date() },
                },
                orderBy: { date: 'asc' }
              });

              if (upcomingAppointment) {
                // We ensure it is set to CONFIRMED (in case it was changed)
                await prisma.appointment.update({
                  where: { id: upcomingAppointment.id },
                  data: { status: "CONFIRMED" }
                });

                const replyText = `Wonderful! Your appointment is fully confirmed. We're looking forward to seeing you soon. Drive safely! 🚗`;
                await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'survey_or_confirm', correlationId: msgId, conversationId: conversation.id, senderName: 'Clinic', payload: { kind: 'text', text: replyText } });
                
                const outTimeConf = new Date();
                await prisma.chatMessage.create({
                  data: {
                    conversationId: conversation.id,
                    direction: "OUTGOING",
                    messageType: "text",
                    content: replyText,
                    senderName: "Clinic",
                    createdAt: outTimeConf,
                  }
                });

                await prisma.conversation.update({
                  where: { id: conversation.id },
                  data: { lastMessageAt: outTimeConf }
                });

                return; // Don't pass to AI agent
              }
            }

            // ── Check if patient is replying to a Delegated Doctor Task ────────
            if (!isStaff) {
              const delegatedKey = this.getTenantPhoneKey(doctorId, patientPhone);
              const activeDelegatedTask = this.delegatedDoctorTasks.get(delegatedKey);
              if (activeDelegatedTask && Date.now() - activeDelegatedTask.createdAt > 24 * 60 * 60 * 1000) {
                this.delegatedDoctorTasks.delete(delegatedKey);
              } else if (activeDelegatedTask && activeDelegatedTask.doctorId === doctorId) {
                const cleanPtName = activeDelegatedTask.patientName;
                const docPhone = activeDelegatedTask.doctorPhone.replace(/\D/g, '');
                
                const isPositiveResponse = /yes|haan|theek|fine|sure|confirm|agreed|ok|okay|aunga|ayenge|aa sakti/i.test(textMessage);
                const hasTimeShift = /(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)|(kal|parso|evening|morning|shift|badal|nahi|cannot|cancel)/i.test(textMessage);

                if (isPositiveResponse && !hasTimeShift) {
                  activeDelegatedTask.status = 'COMPLETED';
                  this.delegatedDoctorTasks.delete(delegatedKey);
                  
                  // Notify Doctor on WhatsApp
                  const docAlert = `🔔 *Task Completed, Doctor*\n\n👤 Patient: *${cleanPtName}* (${patientPhone})\n💬 Response: "${textMessage.trim()}"\n✅ Action: Patient confirmed the requested instruction (${activeDelegatedTask.instruction}).`;
                  await this.sendOutboundPatientMessage(sock, doctorId, docPhone, docAlert).catch(() => {});
                  waLogInfo('DELEGATED_TASK_COMPLETED', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                } else if (hasTimeShift) {
                  activeDelegatedTask.status = 'REQUIRES_DOCTOR_DECISION';
                  
                  // Notify Doctor for decision
                  const docAlert = `⚠️ *Patient Update (Requires Doctor Decision)*\n\n👤 Patient: *${cleanPtName}* (${patientPhone})\n💬 Response: "${textMessage.trim()}"\n\nDoctor, how would you like me to proceed with ${cleanPtName}?`;
                  await this.sendOutboundPatientMessage(sock, doctorId, docPhone, docAlert).catch(() => {});
                  waLogInfo('DELEGATED_TASK_NEEDS_DOCTOR', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                }
              }
            }

            const agentConfig = await prisma.aIAgentConfig.findUnique({
              where: { doctorId_agentType: { doctorId, agentType: "APPOINTMENT" } }
            });

            // ── 14-Day Free Trial & Package Subscription Access Control ────────
            const now = new Date();
            const pkgName = (doctorInfo?.package?.name || "").toUpperCase();
            const hasExplicitExpiry = Boolean(doctorInfo?.subscriptionExpiry);
            const isExpiryInFuture = doctorInfo?.subscriptionExpiry ? new Date(doctorInfo.subscriptionExpiry) > now : false;

            // 1. Paid Package Upgrade: Active if doctor has an assigned paid plan (Starter, Growth, Premium, Enterprise)
            // and status is not CANCELED, and expiry (if explicitly set) has not passed.
            const hasPaidPackage = Boolean(
              doctorInfo?.package && 
              !pkgName.includes("FREE") && 
              doctorInfo?.subscriptionStatus !== "CANCELED" &&
              (!hasExplicitExpiry || isExpiryInFuture)
            );

            // 2. Free 14-Day Trial: Active if doctor signed up within the last 14 days OR has an active trial expiry
            const isWithin14DaysOfSignup = doctorInfo?.createdAt 
              ? (now.getTime() - new Date(doctorInfo.createdAt).getTime() <= 14 * 24 * 60 * 60 * 1000)
              : false;

            const isTrialActive = isWithin14DaysOfSignup || (hasExplicitExpiry && isExpiryInFuture);

            const hasAiReceptionistAccess = hasPaidPackage || isTrialActive;

            if (!hasAiReceptionistAccess) {
              console.log(`[WhatsAppManager] 14-day trial expired for doctor ${doctorId}. AI Receptionist is paused until package upgrade.`);
              
              // Create a dashboard notification for the doctor (rate-limited to 1 per 24h)
              prisma.notification.findFirst({
                where: {
                  doctorId,
                  title: { contains: "14-Day Free Trial Ended" },
                  createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) }
                }
              }).then(recentNotif => {
                if (!recentNotif) {
                  prisma.notification.create({
                    data: {
                      doctorId,
                      title: "14-Day Free Trial Ended ⏳",
                      message: "Your 14-day free trial has ended. Please upgrade your package to reactivate 24/7 AI Receptionist auto-replies & automated patient bookings.",
                      type: "WARNING",
                      actionUrl: "/settings/subscription"
                    }
                  }).catch(() => {});
                }
              }).catch(() => {});

              return; // Skip auto-responder execution
            }

            // AI Receptionist is enabled by default during 14-day trial and on active paid packages
            const isAutoResponderEnabled = doctorInfo?.enableAIAutoResponder !== false && (agentConfig ? agentConfig.enabled : true);

            if (isAutoResponderEnabled) {
              // ── Shield 1: Cross-Clinic Bot-to-Bot Loop Prevention ────────────
              const isOtherPlatformClinic = await this.isPlatformClinicPhone(patientPhone, doctorId);
              if (isOtherPlatformClinic) {
                waLogInfo('CROSS_CLINIC_BOT_LOOP_BLOCKED', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                return;
              }

              // ── Shield 5: Self-Message / Note-to-Self Prevention ─────────────
              // True self-message occurs when the connected WhatsApp device sends a message to itself ("Message yourself").
              const isDeviceItself = Boolean(sock.user?.id && this.isPhoneMatch(sock.user.id.split(':')[0], patientPhone));
              if (isDeviceItself) {
                const lowerCmd = textMessage.toLowerCase();
                const isDoctorCommandOrQuery =
                  // OPD & Schedule modification commands
                  /(?:running\s+)?\d+\s*(?:mins?|minutes?|hr|hour|hours?)\s+late/i.test(lowerCmd) ||
                  /late\s+by\s+\d+/i.test(lowerCmd) ||
                  /cancel\s+(?:all\s+)?(?:today'?s?|evening|morning)?\s*(?:opd|appointments?)/i.test(lowerCmd) ||
                  /emergency.*cancel/i.test(lowerCmd) ||
                  /(?:pause|stop|block)\s+(?:new\s+)?(?:booking|patient|opd|appointment)/i.test(lowerCmd) ||
                  /resume\s+(?:normal\s+)?opd/i.test(lowerCmd) ||
                  /opd\s+active/i.test(lowerCmd) ||
                  // Appointment & schedule inquiries (English & Hindi/Hinglish)
                  /\b(?:appointment|appointments|schedule|slot|slots|booking|bookings|patient|patients|opd|timing|timings|status|update)\b/i.test(lowerCmd) ||
                  /\b(?:kitne|kitna|kitni|aaj|kal|today|tomorrow|batao|dikhao|bataiye|dikhaye|tell\s+me|show|check|list|summary)\b/i.test(lowerCmd) ||
                  /\b(?:mere|mera|meri|my|hamare|our)\b.*\b(?:appointment|patient|booking|schedule|slot)/i.test(lowerCmd) ||
                  /\b(?:how\s+many|who\s+is\s+next|next\s+patient|kaun\s+hai|kiska\s+hai)\b/i.test(lowerCmd) ||
                  // Delegated tasks & actions
                  /\b(?:message|msg|tell|inform|remind|call|bhejo|bolo|bol\s+do|reschedule|shift|badlo|book|add)\b/i.test(lowerCmd) ||
                  // Assistant addressing / greetings
                  /\b(?:riya|assistant|receptionist|help|madad|suno|sunna)\b/i.test(lowerCmd) ||
                  /^(?:hi|hello|hey|namaste)\b/i.test(lowerCmd.trim());

                if (!isDoctorCommandOrQuery) {
                  waLogInfo('NOTE_TO_SELF_BYPASSED', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                  return;
                }
              }

              // ── Shield 3: Sliding-Window Rate Limiter & Debounce Cooldown ────
              let rateCheck = this.checkAiRateLimit(doctorId, patientPhone, textMessage);
              if (!rateCheck.allowed && rateCheck.reason?.startsWith("Cooldown active")) {
                const key = `${doctorId}:${patientPhone.slice(-10)}`;
                const lastReply = this.lastAiReplyTime.get(key) || 0;
                const waitMs = Math.max(100, 4000 - (Date.now() - lastReply));
                if (waitMs <= 4000) {
                  waLogInfo('COOLDOWN_WAIT_ACTIVE', { doctorId, phoneHash: redactPhoneHash(patientPhone), waitMs });
                  await new Promise(resolve => setTimeout(resolve, waitMs));
                  rateCheck = this.checkAiRateLimit(doctorId, patientPhone, textMessage);
                }
              }

              if (!rateCheck.allowed) {
                waLogInfo('AI_RATE_LIMIT_TRIGGERED', { doctorId, phoneHash: redactPhoneHash(patientPhone), reason: rateCheck.reason });
                return;
              }

              inFlightKey = `${doctorId}:${patientPhone.slice(-10)}`;
              this.activeAiInFlight.add(inFlightKey);

              const { AIAgentsService } = await import('@/services/ai-agents.service');
                
                const recentMessages = await prisma.chatMessage.findMany({
                  where: { conversationId: conversation.id },
                  orderBy: { createdAt: "desc" },
                  take: 12,
                });

                // ── Shield 4: Consecutive AI Turn Circuit Breaker ─────────────────
                // Protects against infinite bot loops if the bot talks to an automated machine without patient replying.
                // A patient's incoming reply or a new session (e.g. gap > 2 hours) MUST reset this count so returning patients are never blocked.
                if (!isStaff) {
                  let consecutiveUnansweredAiCount = 0;
                  // Exclude the current incoming message itself (recentMessages[0]) when evaluating prior history
                  const priorHistory = recentMessages.slice(1);
                  
                  // If the current message arrived after a conversation pause (> 2 hours since last message),
                  // it is a brand new user visit/session — reset consecutive unreplied count immediately.
                  const lastPriorMsgTime = priorHistory[0]?.createdAt ? new Date(priorHistory[0].createdAt).getTime() : 0;
                  const isNewSessionAfterBreak = (messageDate.getTime() - lastPriorMsgTime) > (2 * 60 * 60 * 1000);

                  if (!isNewSessionAfterBreak) {
                    for (const m of priorHistory) {
                      if (m.direction === "INCOMING") {
                        // Patient sent a message previously in this session — unbroken chain of AI messages ends here
                        break;
                      }
                      if (m.direction === "OUTGOING" && (m.senderName === "AI Assistant" || m.senderName === "Clinic")) {
                        consecutiveUnansweredAiCount++;
                      } else {
                        break;
                      }
                    }
                  }

                  const isExplicitBookingIntent = /appointment|book|schedule|consult|slot|timing|fee|cancel|reschedule/i.test(textMessage);
                  if (consecutiveUnansweredAiCount >= 6 && !isExplicitBookingIntent) {
                    waLogWarn('AI_CIRCUIT_BREAKER_TRIPPED', { doctorId, phoneHash: redactPhoneHash(patientPhone), consecutiveUnansweredAiCount });
                    if (consecutiveUnansweredAiCount === 6) {
                      const safetyHandoff = `Thank you! I have shared your inquiry with our clinic front desk team. A staff member will respond to you shortly. 🙏`;
                      await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'circuit_breaker_handoff', correlationId: msgId, conversationId: conversation.id, senderName: 'AI Assistant', payload: { kind: 'text', text: safetyHandoff } });
                      const outHandoffTime = new Date();
                      await prisma.chatMessage.create({
                        data: {
                          conversationId: conversation.id,
                          direction: "OUTGOING",
                          messageType: "text",
                          content: safetyHandoff,
                          senderName: "AI Assistant",
                          createdAt: outHandoffTime,
                        }
                      });
                      await prisma.conversation.update({
                        where: { id: conversation.id },
                        data: { lastMessageAt: outHandoffTime }
                      });
                      this.recordAiReply(doctorId, patientPhone);
                    }
                    return;
                  }
                }

              const conversationHistoryStrings: string[] = recentMessages
                .slice()
                .reverse()
                .map(rm => `${rm.direction === "INCOMING" ? (isStaff ? "Staff" : "Patient") : (isStaff ? "Assistant" : "Clinic")}: ${rm.content}`);

              const effectiveConfig = (agentConfig?.config as any) || {
                mode: "handoff",
                tone: "warm_receptionist",
                assistantName: "Riya",
                servicesOffered: doctorInfo?.specialty ? `${doctorInfo.specialty} Consultation & Treatment` : "General OPD Consultation, Health Checkup",
                clinicTimings: "Mon-Sat: 10:00 AM - 1:30 PM & 5:00 PM - 8:30 PM",
              };

              let aiReply = "";

              // Check if doctor is responding to a pending booking intent (disambiguation)
              if (isStaff) {
                const pendingIntent = this.getActivePendingIntent(doctorId, patientPhone);
                if (pendingIntent) {
                  const replyText = textMessage.trim();
                  let handled = false;

                  if (pendingIntent.type === 'AWAITING_PHONE') {
                    // Doctor provided phone number for a new patient
                    const phoneDigits = replyText.replace(/\D/g, '');
                    if (phoneDigits.length >= 10) {
                      this.pendingIntents.delete(this.getTenantPhoneKey(doctorId, patientPhone));
                      handled = true;
                      try {
                        const { patientName, dateStr, timeStr } = pendingIntent;
                        const nameParts = patientName.split(' ');
                        const last10 = phoneDigits.slice(-10);
                        let newPatient = await prisma.patient.findFirst({
                          where: {
                            doctorId,
                            OR: [
                              { phone: phoneDigits },
                              { phone: `+${phoneDigits}` },
                              { phone: { endsWith: last10 } }
                            ],
                            firstName: { equals: nameParts[0], mode: 'insensitive' }
                          }
                        });
                        if (!newPatient) {
                          const normalizedPhone = phoneDigits.length === 10 ? `+91${phoneDigits}` : (phoneDigits.startsWith("+") ? phoneDigits : `+${phoneDigits}`);
                          newPatient = await prisma.patient.create({
                            data: {
                              doctorId,
                              firstName: nameParts[0],
                              lastName: nameParts.slice(1).join(' ') || '',
                              phone: normalizedPhone,
                              patientType: 'ACTIVE'
                            }
                          });
                        }

                        const clinicTz = resolveClinicTimezone(doctorInfo?.timezone);
                        const { hour, minute } = parseSessionOrTimeToHourMinute(timeStr, 18);
                        const { startTime, endTime, dbAppointmentDate, timeLabel, dateLabel } = createClinicAppointmentDateTimes({
                          dateStr,
                          hour,
                          minute,
                          durationMinutes: 60,
                          timezone: clinicTz
                        });

                        await prisma.appointment.create({
                          data: { patientId: newPatient.id, doctorId, practitionerId: matchedPractitioner?.id || null, date: dbAppointmentDate, startTime, endTime, status: 'CONFIRMED', type: 'IN_CLINIC', notes: 'Booked via Staff AI Assistant (new patient)' }
                        });

                        const docName = formatDoctorDisplayName(doctorInfo?.name);
                        const ptSal = formatPatientSalutation(newPatient);
                        const ptMsg = ptSal.isMinor
                          ? `Dear Parent, an appointment for *${ptSal.fullNameWithSalutation}* with ${docName} has been confirmed for *${dateLabel} at ${timeLabel}*. Please arrive a few minutes early. Looking forward to seeing you! 😊`
                          : `Hi ${ptSal.greetingName}, your appointment with ${docName} has been confirmed for *${dateLabel} at ${timeLabel}*. Please arrive a few minutes early. Looking forward to seeing you! 😊`;
                        await this.sendOutboundPatientMessage(sock, doctorId, phoneDigits, ptMsg, newPatient.id, ptSal.fullNameWithSalutation);

                        const confirmMsg = `Done, Doctor! I have created a new patient profile for *${patientName}* and booked their appointment on ${dateLabel} at ${timeLabel}. A WhatsApp confirmation has been sent to them.`;
                        await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'staff_confirm', correlationId: msgId, conversationId: conversation.id, senderName: 'AI Assistant', payload: { kind: 'text', text: confirmMsg } });
                        const outStaff1 = new Date();
                        await prisma.chatMessage.create({ data: { conversationId: conversation.id, direction: 'OUTGOING', messageType: 'text', content: confirmMsg, senderName: 'AI Assistant', createdAt: outStaff1 } });
                        await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: outStaff1 } });
                        return;
                      } catch (e) {
                        console.error('[WhatsAppManager] AWAITING_PHONE resolution error:', e);
                      }
                    }
                  } else if (pendingIntent.type === 'AWAITING_SELECTION' && pendingIntent.candidates) {
                    // Doctor replied with "1", "2", or last 4 digits of phone
                    const selectionNum = parseInt(replyText) - 1;
                    const phoneDigits4 = replyText.replace(/\D/g, '');
                    type Candidate = { id: string; firstName: string; lastName: string; phone: string; lastVisit?: Date | null };
                    let selectedPatient: Candidate | null = null;
                    if (!isNaN(selectionNum) && selectionNum >= 0 && selectionNum < pendingIntent.candidates.length) {
                      selectedPatient = pendingIntent.candidates[selectionNum];
                    }
                    if (!selectedPatient && phoneDigits4.length >= 4) {
                      selectedPatient = pendingIntent.candidates.find(c => c.phone?.endsWith(phoneDigits4)) ?? null;
                    }
                    if (selectedPatient) {
                       this.pendingIntents.delete(this.getTenantPhoneKey(doctorId, patientPhone));
                       handled = true;
                       try {
                         const { dateStr, timeStr } = pendingIntent;
                         const clinicTz = resolveClinicTimezone(doctorInfo?.timezone);
                         const { hour, minute } = parseSessionOrTimeToHourMinute(timeStr, 18);
                         const { startTime, endTime, dbAppointmentDate, timeLabel, dateLabel } = createClinicAppointmentDateTimes({
                           dateStr,
                           hour,
                           minute,
                           durationMinutes: 60,
                           timezone: clinicTz
                         });

                         await prisma.appointment.create({
                           data: { patientId: selectedPatient.id, doctorId, practitionerId: matchedPractitioner?.id || null, date: dbAppointmentDate, startTime, endTime, status: 'CONFIRMED', type: 'IN_CLINIC', notes: 'Booked via Staff AI Assistant' }
                         });

                         const docName = formatDoctorDisplayName(doctorInfo?.name);
                         if (selectedPatient.phone) {
                            const ptSal = formatPatientSalutation(selectedPatient);
                            const ptMsg = ptSal.isMinor
                              ? `Dear Parent, an appointment for *${ptSal.fullNameWithSalutation}* with ${docName} has been confirmed for *${dateLabel} at ${timeLabel}*. Please arrive a few minutes early. Looking forward to seeing you! 😊`
                              : `Hi ${ptSal.greetingName}, your appointment with ${docName} has been confirmed for *${dateLabel} at ${timeLabel}*. Please arrive a few minutes early. Looking forward to seeing you! 😊`;
                            await this.sendOutboundPatientMessage(sock, doctorId, selectedPatient.phone, ptMsg, selectedPatient.id, ptSal.fullNameWithSalutation);
                          }
                         const confirmMsg = `Confirmed, Doctor! I have booked the appointment for *${selectedPatient.firstName} ${selectedPatient.lastName}* on ${dateLabel} at ${timeLabel} and sent them a WhatsApp confirmation.`;
                         await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'staff_confirm', correlationId: msgId, conversationId: conversation.id, senderName: 'AI Assistant', payload: { kind: 'text', text: confirmMsg } });
                         const outStaff2 = new Date();
                         await prisma.chatMessage.create({ data: { conversationId: conversation.id, direction: 'OUTGOING', messageType: 'text', content: confirmMsg, senderName: 'AI Assistant', createdAt: outStaff2 } });
                         await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: outStaff2 } });
                         return;
                       } catch (e) {
                         console.error('[WhatsAppManager] AWAITING_SELECTION resolution error:', e);
                       }
                    } else if (phoneDigits4.length >= 10) {
                      // Doctor provided a FULL phone number — treat as brand new patient
                      this.pendingIntents.delete(this.getTenantPhoneKey(doctorId, patientPhone));
                      handled = true;
                      try {
                        const { patientName, dateStr, timeStr } = pendingIntent;
                        const nameParts = patientName.split(' ');
                        const last10_4 = phoneDigits4.slice(-10);
                        let newPatient = await prisma.patient.findFirst({
                          where: {
                            doctorId,
                            OR: [
                              { phone: phoneDigits4 },
                              { phone: `+${phoneDigits4}` },
                              { phone: { endsWith: last10_4 } }
                            ],
                            firstName: { equals: nameParts[0], mode: 'insensitive' }
                          }
                        });
                        if (!newPatient) {
                          newPatient = await prisma.patient.create({
                            data: {
                              doctorId,
                              firstName: nameParts[0],
                              lastName: nameParts.slice(1).join(' ') || '',
                              phone: phoneDigits4,
                              patientType: 'ACTIVE'
                            }
                          });
                        }
                        const clinicTz = resolveClinicTimezone(doctorInfo?.timezone);
                        const { hour, minute } = parseSessionOrTimeToHourMinute(timeStr, 18);
                        const { startTime, endTime, dbAppointmentDate, timeLabel, dateLabel } = createClinicAppointmentDateTimes({
                          dateStr,
                          hour,
                          minute,
                          durationMinutes: 60,
                          timezone: clinicTz
                        });
                        await prisma.appointment.create({
                          data: { patientId: newPatient.id, doctorId, practitionerId: matchedPractitioner?.id || null, date: dbAppointmentDate, startTime, endTime, status: 'CONFIRMED', type: 'IN_CLINIC', notes: 'Booked via Staff AI Assistant (new patient)' }
                        });
                        const docName = formatDoctorDisplayName(staffName || doctorInfo?.name);
                        const ptMsg = `Hi ${newPatient.firstName}, your appointment with ${docName} has been confirmed for *${dateLabel} at ${timeLabel}*. Please arrive a few minutes early. Looking forward to seeing you! 😊`;
                        await this.sendOutboundPatientMessage(sock, doctorId, phoneDigits4, ptMsg, newPatient.id, patientName);
                        const confirmMsg = `Done, Doctor! I have created a new profile for *${patientName}* (Phone: ${phoneDigits4}) and confirmed their appointment on ${dateLabel} at ${timeLabel}. A WhatsApp confirmation has been sent.`;
                        await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'staff_confirm', correlationId: msgId, conversationId: conversation.id, senderName: 'AI Assistant', payload: { kind: 'text', text: confirmMsg } });
                        const outStaff3 = new Date();
                        await prisma.chatMessage.create({ data: { conversationId: conversation.id, direction: 'OUTGOING', messageType: 'text', content: confirmMsg, senderName: 'AI Assistant', createdAt: outStaff3 } });
                        await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: outStaff3 } });
                        return;
                      } catch (e) {
                        console.error('[WhatsAppManager] New patient from AWAITING_SELECTION error:', e);
                      }
                    }
                  } else if (pendingIntent.type === 'AWAITING_SCHEDULE_CONFIRMATION') {
                    const isYes = /^(1|yes|haan|ha|confirm|theek|ok|sure|proceed|do it)/i.test(replyText);
                    const isNo = /^(2|no|nahi|na|cancel|discard|stop|abort)/i.test(replyText);

                    if (isYes) {
                      this.pendingIntents.delete(this.getTenantPhoneKey(doctorId, patientPhone));
                      handled = true;
                      const { action, delayMinutes, impactedAptIds } = pendingIntent;

                      try {
                        if (action === 'DELAY') {
                          const delay = delayMinutes || 30;
                          await prisma.doctor.update({
                            where: { id: doctorId },
                            data: {
                              opdStatus: "RUNNING_LATE",
                              opdDelayMinutes: delay,
                              opdStatusNote: `Running ${delay} mins late`,
                              opdStatusUpdatedAt: new Date()
                            }
                          });

                          const apts = await prisma.appointment.findMany({
                            where: { id: { in: impactedAptIds }, doctorId },
                            include: { patient: true }
                          });

                          let count = 0;
                          const clinicTz = resolveClinicTimezone(doctorInfo?.timezone);
                          const docName = formatDoctorDisplayName(doctorInfo?.name);
                          for (const apt of apts) {
                            if (apt.startTime) {
                              const newStart = new Date(apt.startTime.getTime() + delay * 60000);
                              const newEnd = apt.endTime ? new Date(apt.endTime.getTime() + delay * 60000) : new Date(newStart.getTime() + 30 * 60000);
                              const upd = await prisma.appointment.updateMany({
                                where: { id: apt.id, doctorId },
                                data: { startTime: newStart, endTime: newEnd }
                              });
                              if (upd.count > 0 && apt.patient?.phone && apt.patient.doctorId === doctorId) {
                                const newTimeStr = newStart.toLocaleTimeString('en-IN', {
                                  timeZone: clinicTz,
                                  hour: 'numeric',
                                  minute: '2-digit',
                                  hour12: true,
                                });
                                const msg = `⚠️ *OPD Timing Update*\n\nHi ${apt.patient.firstName}, ${docName} is currently running approx *${delay} minutes late* due to urgent hospital procedures. Your appointment is now scheduled for *${newTimeStr}* today. Thank you for your patience! 😊`;
                                await this.sendOutboundPatientMessage(sock, doctorId, apt.patient.phone, msg, apt.patient.id, `${apt.patient.firstName} ${apt.patient.lastName}`.trim());
                                count++;
                              }
                            }
                          }

                          const confirmMsg = `✅ Confirmed, Doctor! Your OPD schedule has been delayed by *${delay} minutes* in Gyrex, and WhatsApp delay notifications have been dispatched to *${count} booked patients*.`;
                          await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'staff_confirm', correlationId: msgId, conversationId: conversation.id, senderName: 'AI Assistant', payload: { kind: 'text', text: confirmMsg } });
                          const outStaffDelay = new Date();
                          await prisma.chatMessage.create({ data: { conversationId: conversation.id, direction: 'OUTGOING', messageType: 'text', content: confirmMsg, senderName: 'AI Assistant', createdAt: outStaffDelay } });
                          await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: outStaffDelay } });
                          return;
                        } else if (action === 'CANCEL') {
                          await prisma.doctor.update({
                            where: { id: doctorId },
                            data: {
                              opdStatus: "CANCELLED",
                              opdStatusNote: "Emergency cancel",
                              opdStatusUpdatedAt: new Date()
                            }
                          });

                          const apts = await prisma.appointment.findMany({
                            where: { id: { in: impactedAptIds }, doctorId },
                            include: { patient: true }
                          });

                          let count = 0;
                          const docName = formatDoctorDisplayName(doctorInfo?.name);
                          for (const apt of apts) {
                            const upd = await prisma.appointment.updateMany({
                              where: { id: apt.id, doctorId },
                              data: { status: "CANCELLED" }
                            });
                            if (upd.count > 0 && apt.patient?.phone && apt.patient.doctorId === doctorId) {
                              const msg = `⚠️ *Important Clinic Notice*\n\nDear ${apt.patient.firstName}, ${docName} had an unexpected hospital emergency and will not be available for OPD consultations today. We sincerely apologize for any inconvenience. Please reply here to reschedule for tomorrow or call the clinic.`;
                              await this.sendOutboundPatientMessage(sock, doctorId, apt.patient.phone, msg, apt.patient.id, `${apt.patient.firstName} ${apt.patient.lastName}`.trim());
                              count++;
                            }
                          }

                          const confirmMsg = `✅ Confirmed, Doctor! Today's OPD is marked as *Emergency Cancelled* in Gyrex. Cancellation notices have been sent to *${count} booked patients*, and new WhatsApp bookings for today are paused.`;
                          await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'staff_confirm', correlationId: msgId, conversationId: conversation.id, senderName: 'AI Assistant', payload: { kind: 'text', text: confirmMsg } });
                          const outStaffCancel = new Date();
                          await prisma.chatMessage.create({ data: { conversationId: conversation.id, direction: 'OUTGOING', messageType: 'text', content: confirmMsg, senderName: 'AI Assistant', createdAt: outStaffCancel } });
                          await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: outStaffCancel } });
                          return;
                        } else if (action === 'PAUSE') {
                          await prisma.doctor.update({
                            where: { id: doctorId },
                            data: {
                              opdStatus: "PAUSED",
                              opdStatusNote: "Paused online bookings for today",
                              opdStatusUpdatedAt: new Date()
                            }
                          });

                          const confirmMsg = `✅ Confirmed, Doctor! New online WhatsApp bookings are now *PAUSED for today*. Your existing *${impactedAptIds.length} booked appointment(s)* remain safe and active.`;
                          await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'staff_confirm', correlationId: msgId, conversationId: conversation.id, senderName: 'AI Assistant', payload: { kind: 'text', text: confirmMsg } });
                          const outStaffPause = new Date();
                          await prisma.chatMessage.create({ data: { conversationId: conversation.id, direction: 'OUTGOING', messageType: 'text', content: confirmMsg, senderName: 'AI Assistant', createdAt: outStaffPause } });
                          await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: outStaffPause } });
                          return;
                        }
                      } catch (e) {
                        console.error('[WhatsAppManager] Schedule confirmation error:', e);
                      }
                    } else if (isNo) {
                      this.pendingIntents.delete(this.getTenantPhoneKey(doctorId, patientPhone));
                      handled = true;
                      const abortMsg = `Understood, Doctor! I have cancelled this request. No changes were made to your Gyrex schedule or patient appointments.`;
                      await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'staff_abort', correlationId: msgId, conversationId: conversation.id, senderName: 'AI Assistant', payload: { kind: 'text', text: abortMsg } });
                      const outStaffAbort = new Date();
                      await prisma.chatMessage.create({ data: { conversationId: conversation.id, direction: 'OUTGOING', messageType: 'text', content: abortMsg, senderName: 'AI Assistant', createdAt: outStaffAbort } });
                      await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: outStaffAbort } });
                      return;
                    }
                  }
                }
              }

              if (isStaff) {
                // ── Doctor Natural Language Schedule Command Detection ──────────
                const lowerText = textMessage.toLowerCase();
                const delayMatch = lowerText.match(/(?:running\s+)?(\d{1,2})\s*(?:mins?|minutes?|hr|hour|hours?)\s+late/i)
                  || lowerText.match(/late\s+by\s+(\d{1,2})\s*(?:mins?|minutes?|hr|hour|hours?)/i);
                const isCancelToday = /cancel\s+(?:all\s+)?(?:today'?s?|evening|morning)?\s*(?:opd|appointments?)/i.test(lowerText) || /emergency.*cancel/i.test(lowerText);
                const isPauseToday = /(?:pause|stop|block)\s+(?:new\s+)?(?:booking|patient|opd|appointment)/i.test(lowerText);
                const isResumeOpd = /resume\s+(?:normal\s+)?opd/i.test(lowerText) || /opd\s+active/i.test(lowerText);

                if (isResumeOpd) {
                  await prisma.doctor.update({
                    where: { id: doctorId },
                    data: { opdStatus: "ACTIVE", opdDelayMinutes: 0, opdStatusNote: null, opdStatusUpdatedAt: new Date() }
                  });
                  const resumeMsg = `✅ Done, Doctor! Your OPD status is back to *Active Normal Schedule*. Online WhatsApp bookings are operating as usual.`;
                  await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'staff_resume', correlationId: msgId, conversationId: conversation.id, senderName: 'AI Assistant', payload: { kind: 'text', text: resumeMsg } });
                  const outStaffResume = new Date();
                  await prisma.chatMessage.create({ data: { conversationId: conversation.id, direction: 'OUTGOING', messageType: 'text', content: resumeMsg, senderName: 'AI Assistant', createdAt: outStaffResume } });
                  await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: outStaffResume } });
                  return;
                }

                if (delayMatch || isCancelToday || isPauseToday) {
                  const staffClinicTz = resolveClinicTimezone(doctorInfo?.timezone);
                  const { startOfDay: todayStart, endOfDay: todayEnd } = getClinicDayBounds(new Date(), staffClinicTz);
                  const cutoffTime = new Date(Date.now() - 15 * 60 * 1000);

                  const todayApts = await prisma.appointment.findMany({
                    where: {
                      doctorId,
                      date: { gte: todayStart, lte: todayEnd },
                      startTime: { gte: cutoffTime },
                      status: "CONFIRMED"
                    },
                    include: { patient: true },
                    orderBy: { startTime: 'asc' }
                  });

                  if (delayMatch) {
                    let mins = parseInt(delayMatch[1]);
                    if (/hr|hour/i.test(delayMatch[0])) mins = mins * 60;

                    const summaryLines = todayApts.map((a, i) => {
                      const orig = a.startTime ? a.startTime.toLocaleTimeString('en-IN', {
                        timeZone: staffClinicTz,
                        hour: 'numeric',
                        minute: '2-digit',
                        hour12: true,
                      }) : 'N/A';
                      const newT = a.startTime ? new Date(a.startTime.getTime() + mins * 60000).toLocaleTimeString('en-IN', {
                        timeZone: staffClinicTz,
                        hour: 'numeric',
                        minute: '2-digit',
                        hour12: true,
                      }) : 'N/A';
                      return `  ${i + 1}. *${a.patient.firstName} ${a.patient.lastName}* (${orig} ➔ ${newT})`;
                    });

                    this.setActivePendingIntent(doctorId, patientPhone, {
                      type: 'AWAITING_SCHEDULE_CONFIRMATION',
                      action: 'DELAY',
                      delayMinutes: mins,
                      impactedAptIds: todayApts.map(a => a.id)
                    });

                    const msg = `Doctor, I detected an OPD Schedule Delay request:\n\n⏱️ *Delay*: *${mins} Minutes* for Today's OPD.\n👥 *Impacted Booked Patients* (${todayApts.length}):\n${summaryLines.length > 0 ? summaryLines.join('\n') : '  (No appointments booked yet)'}\n\nShould I shift their appointment times in Gyrex and send polite WhatsApp delay notices to them?\n\n👉 Reply *1* or *CONFIRM* to apply & notify patients.\n👉 Reply *2* or *NO* to cancel.`;
                    await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'staff_opd_reply', correlationId: msgId, conversationId: conversation.id, senderName: 'AI Assistant', payload: { kind: 'text', text: msg } });
                    const outStaffDelayAlert = new Date();
                    await prisma.chatMessage.create({ data: { conversationId: conversation.id, direction: 'OUTGOING', messageType: 'text', content: msg, senderName: 'AI Assistant', createdAt: outStaffDelayAlert } });
                    await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: outStaffDelayAlert } });
                    return;
                  } else if (isCancelToday) {
                    this.setActivePendingIntent(doctorId, patientPhone, {
                      type: 'AWAITING_SCHEDULE_CONFIRMATION',
                      action: 'CANCEL',
                      impactedAptIds: todayApts.map(a => a.id)
                    });

                    const msg = `⚠️ *Emergency OPD Cancellation Request*\n\nDoctor, you have *${todayApts.length} confirmed appointments* booked for today.\n\nShould I mark today's OPD as Emergency Cancelled, update their status in Gyrex, and send polite cancellation/reschedule messages to all ${todayApts.length} patients?\n\n👉 Reply *1* or *CONFIRM* to proceed.\n👉 Reply *2* or *NO* to keep appointments unchanged.`;
                    await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'staff_opd_reply', correlationId: msgId, conversationId: conversation.id, senderName: 'AI Assistant', payload: { kind: 'text', text: msg } });
                    const outStaffCancelAlert = new Date();
                    await prisma.chatMessage.create({ data: { conversationId: conversation.id, direction: 'OUTGOING', messageType: 'text', content: msg, senderName: 'AI Assistant', createdAt: outStaffCancelAlert } });
                    await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: outStaffCancelAlert } });
                    return;
                  } else if (isPauseToday) {
                    this.setActivePendingIntent(doctorId, patientPhone, {
                      type: 'AWAITING_SCHEDULE_CONFIRMATION',
                      action: 'PAUSE',
                      impactedAptIds: todayApts.map(a => a.id)
                    });

                    const msg = `Doctor, I received your request to *PAUSE new WhatsApp bookings for today*.\n\n• Existing booked appointments (${todayApts.length}) will remain valid and active.\n• New inquiring patients will be offered tomorrow's slots or clinic walk-in consultations.\n\n👉 Reply *1* or *CONFIRM* to pause today's bookings.\n👉 Reply *2* or *NO* to keep bookings open.`;
                    await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: patientPhone, recipientJid: remoteJid, source: 'staff_opd_reply', correlationId: msgId, conversationId: conversation.id, senderName: 'AI Assistant', payload: { kind: 'text', text: msg } });
                    const outStaffPauseAlert = new Date();
                    await prisma.chatMessage.create({ data: { conversationId: conversation.id, direction: 'OUTGOING', messageType: 'text', content: msg, senderName: 'AI Assistant', createdAt: outStaffPauseAlert } });
                    await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: outStaffPauseAlert } });
                    return;
                  }
                }

                const history = conversationHistoryStrings;

                const staffClinicTz = resolveClinicTimezone(doctorInfo?.timezone);
                const { startOfDay: today } = getClinicDayBounds(new Date(), staffClinicTz);
                const weekEnd = new Date(today.getTime() + 7 * 24 * 60 * 60 * 1000);
                
                const appointmentWhere: any = {
                  doctorId,
                  date: { gte: today, lt: weekEnd }
                };
                if (matchedPractitioner && !matchedPractitioner.isOwner) {
                  appointmentWhere.practitionerId = matchedPractitioner.id;
                }

                const appointments = await prisma.appointment.findMany({
                  where: appointmentWhere,
                  include: { patient: true, practitioner: true },
                  orderBy: { date: 'asc' }
                });

                aiReply = await AIAgentsService.runStaffAssistantAgent(
                  doctorId,
                  textMessage,
                  history,
                  appointments,
                  { 
                    doctorName: staffName,
                    clinicName: doctorInfo?.clinicName || undefined,
                    assistantName: effectiveConfig?.assistantName || "Riya",
                    timezone: staffClinicTz
                  }
                );
              } else {
                const history = conversationHistoryStrings;

                const clinicPhone = doctorInfo?.phone || "";

                // Calculate Live Schedule Context & Daily Quota
                const clinicTzForApts = resolveClinicTimezone(doctorInfo?.timezone);
                const { startOfDay: todayStart, endOfDay: todayEnd } = getClinicDayBounds(new Date(), clinicTzForApts);

                const todayAppointments = await prisma.appointment.findMany({
                  where: {
                    doctorId,
                    date: { gte: todayStart, lte: todayEnd },
                    status: { in: ["SCHEDULED", "CONFIRMED", "CHECKED_IN"] }
                  },
                  select: { startTime: true, notes: true }
                });

                const todayAiCount = todayAppointments.filter(a => 
                  a.notes?.toLowerCase().includes("ai") || a.notes?.toLowerCase().includes("whatsapp")
                ).length;

                const maxDaily = doctorInfo?.maxDailyAiBookings ?? 10;
                const isTodayQuotaFull = maxDaily !== null && todayAiCount >= maxDaily;

                const bookedSlotsToday = todayAppointments
                  .filter(a => a.startTime)
                  .map(a => a.startTime.toLocaleTimeString("en-IN", {
                    timeZone: clinicTzForApts,
                    hour: "numeric",
                    minute: "2-digit",
                    hour12: true,
                  }));

                // ── Auto-Reset Stale OPD Status from Previous Days ──
                const nowClinic = new Date();
                const todayClinicDateStr = nowClinic.toLocaleDateString("en-CA", { timeZone: clinicTzForApts });
                const statusUpdatedDateStr = doctorInfo?.opdStatusUpdatedAt
                  ? new Date(doctorInfo.opdStatusUpdatedAt).toLocaleDateString("en-CA", { timeZone: clinicTzForApts })
                  : null;

                // Check if multi-day pause is still active in the future
                const isPauseActive =
                  doctorInfo?.opdStatus === "PAUSED" &&
                  doctorInfo?.opdPausedUntil &&
                  new Date(doctorInfo.opdPausedUntil) > nowClinic;

                const isStaleOpdStatus = !isPauseActive && statusUpdatedDateStr && statusUpdatedDateStr < todayClinicDateStr;
                const effectiveOpdStatus = (isStaleOpdStatus || !doctorInfo?.opdStatus) ? "ACTIVE" : doctorInfo.opdStatus;
                const effectiveOpdDelay = isStaleOpdStatus ? 0 : (doctorInfo?.opdDelayMinutes || 0);
                const effectiveOpdNote = isStaleOpdStatus ? null : (doctorInfo?.opdStatusNote || null);

                if (isStaleOpdStatus && doctorInfo?.opdStatus !== "ACTIVE") {
                  prisma.doctor.update({
                    where: { id: doctorId },
                    data: { opdStatus: "ACTIVE", opdDelayMinutes: 0, opdStatusNote: null, opdPausedUntil: null, opdPauseReason: null, opdStatusUpdatedAt: new Date() }
                  }).catch(e => console.warn(`[WhatsAppManager] Failed to background auto-reset stale OPD status:`, e));
                }

                // Fetch existing family member records and active appointments on this phone to prevent hallucinations
                const cleanPtDigitsForApts = patientPhone.replace(/\D/g, '');
                const last10ForApts = cleanPtDigitsForApts.length >= 10 ? cleanPtDigitsForApts.slice(-10) : cleanPtDigitsForApts;
                const existingFamilyPatients = await prisma.patient.findMany({
                  where: {
                    doctorId,
                    OR: [
                      { phone: patientPhone },
                      { phone: `+${patientPhone}` },
                      ...(last10ForApts.length >= 10 ? [{ phone: { endsWith: last10ForApts } }] : [])
                    ]
                  },
                  select: { id: true, firstName: true, lastName: true, dateOfBirth: true, gender: true, vaccinationOptOut: true }
                });
                const existingFamilyNames = existingFamilyPatients
                  .map(p => `${p.firstName} ${p.lastName || ''}`.trim())
                  .filter(name => name.toLowerCase() !== 'patient' && !name.startsWith('+'));

                const patientIds = existingFamilyPatients.map(p => p.id);

                // Fetch existing vaccine records for matched family members
                let existingVaccineRecords: any[] = [];
                try {
                  existingVaccineRecords = await (prisma as any).patientVaccineRecord.findMany({
                    where: { patientId: { in: patientIds } },
                    orderBy: { dueDate: "asc" }
                  });
                } catch (vErr) {
                  console.warn("[WhatsAppManager] Could not load vaccine records:", vErr);
                }

                const familyProfiles = existingFamilyPatients.map(p => {
                  const pVaccines = existingVaccineRecords.filter(v => v.patientId === p.id);
                  const dobStr = p.dateOfBirth ? p.dateOfBirth.toISOString().split('T')[0] : null;
                  return {
                    id: p.id,
                    fullName: `${p.firstName} ${p.lastName || ''}`.trim(),
                    firstName: p.firstName,
                    dateOfBirth: dobStr,
                    gender: p.gender,
                    vaccinationOptOut: p.vaccinationOptOut,
                    totalVaccinesScheduled: pVaccines.length,
                    pendingVaccines: pVaccines.filter(v => v.status === 'PENDING').slice(0, 5).map(v => ({
                      milestone: v.milestone,
                      vaccineName: v.vaccineName,
                      dueDate: v.dueDate.toISOString().split('T')[0]
                    }))
                  };
                });

                const { startOfDay: clinicTodayStart } = getClinicDayBounds(new Date(), clinicTzForApts);
                const upcomingApts = await prisma.appointment.findMany({
                  where: {
                    doctorId,
                    patientId: { in: patientIds },
                    status: { in: ["CONFIRMED", "SCHEDULED", "CHECKED_IN"] },
                    date: { gte: clinicTodayStart }
                  },
                  orderBy: { date: "asc" },
                  include: { practitioner: true, patient: true }
                });

                const activeAppointments = upcomingApts.map(a => ({
                  date: a.date.toLocaleDateString("en-IN", { timeZone: clinicTzForApts, weekday: "long", year: "numeric", month: "long", day: "numeric" }),
                  time: a.startTime ? a.startTime.toLocaleTimeString("en-IN", { timeZone: clinicTzForApts, hour: "numeric", minute: "2-digit", hour12: true }) : "Scheduled Session",
                  doctorName: a.practitioner?.name || doctorInfo?.name || ownerPractitioner?.name || "Doctor",
                  specialty: a.practitioner?.specialty || effectiveDoctorSpecialty || "General",
                  status: a.status,
                  type: a.type,
                  patientName: a.patient ? `${a.patient.firstName} ${a.patient.lastName || ''}`.trim() : "Patient"
                }));

                const scheduleContext = {
                  opdStatus: effectiveOpdStatus,
                  opdDelayMinutes: effectiveOpdDelay,
                  opdStatusNote: effectiveOpdNote,
                  opdPausedUntil: isPauseActive && doctorInfo?.opdPausedUntil ? doctorInfo.opdPausedUntil.toISOString() : null,
                  opdPauseReason: isPauseActive ? (doctorInfo?.opdPauseReason || "OUT_OF_STATION") : null,
                  maxDailyAiBookings: maxDaily,
                  todayAiCount,
                  isTodayQuotaFull,
                  bookedSlotsToday,
                  pacingStrategy: doctorInfo?.aiSlotPacing || "STAGGERED",
                  activeAppointments,
                  existingFamilyNames,
                  familyProfiles,
                  clinicTimezone: clinicTzForApts
                };

                aiReply = await AIAgentsService.runAppointmentAgent(
                  doctorId,
                  textMessage,
                  history,
                  effectiveConfig,
                  clinicPhone,
                  {
                    doctorName: doctorInfo?.name || ownerPractitioner?.name || undefined,
                    clinicName: doctorInfo?.clinicName || undefined,
                    specialty: effectiveDoctorSpecialty || effectiveConfig?.specialty || undefined
                  },
                  clinicAddress,
                  clinicMapsUri,
                  practitioners,
                  websiteUrl,
                  scheduleContext,
                  mediaAttachment
                );
              }

              if (!aiReply || aiReply.includes("[NO_REPLY]") || aiReply.trim() === "[NO_REPLY]") {
                waLogInfo('AI_SUPPRESSED_NO_REPLY', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                return;
              }

              let finalAiReply = aiReply;

              if (aiReply) {
                // 1. Intercept Delegated Patient Task Tag
                const delegateTaskRegex = /\[DELEGATE_PATIENT_TASK:\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^\]]+)\]/i;
                const delegateMatch = aiReply.match(delegateTaskRegex);

                if (delegateMatch && isStaff) {
                  const [fullTag, targetIdentifier, actionType, targetTime, instruction] = delegateMatch;
                  try {
                    const cleanId = targetIdentifier.trim();
                    const cleanDigits = cleanId.replace(/\D/g, '');
                    
                    let targetPatient = null;
                    if (cleanDigits.length >= 10) {
                      targetPatient = await prisma.patient.findFirst({
                        where: { doctorId, phone: { endsWith: cleanDigits.slice(-10) } }
                      });
                    }
                    if (!targetPatient) {
                      const nameParts = cleanId.split(/\s+/);
                      targetPatient = await prisma.patient.findFirst({
                        where: {
                          doctorId,
                          firstName: { equals: nameParts[0], mode: 'insensitive' }
                        }
                      });
                    }

                    if (!targetPatient || !targetPatient.phone) {
                      finalAiReply = finalAiReply.replace(fullTag, "").trim();
                      finalAiReply += `\n\n*(Doctor, I couldn't find "${cleanId}" in your patient database. Please provide their mobile number so I can contact them.)*`;
                    } else {
                      const ptPhone = targetPatient.phone.replace(/\D/g, '');
                      const docName = formatDoctorDisplayName(staffName || doctorInfo?.name);
                      
                      // Construct polite message to patient
                      const patientOutbound = `Namaste ${targetPatient.firstName}! 🙏\n${docName}'s clinic here. ${instruction.trim()}\n\nPlease reply here to let us know.`;
                      
                      await this.sendOutboundPatientMessage(
                        sock,
                        doctorId,
                        ptPhone,
                        patientOutbound,
                        targetPatient.id,
                        `${targetPatient.firstName} ${targetPatient.lastName}`.trim()
                      );

                      // Register delegated task in memory (tenant-scoped composite key)
                      this.delegatedDoctorTasks.set(this.getTenantPhoneKey(doctorId, ptPhone), {
                        id: `task_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
                        doctorId,
                        doctorPhone: patientPhone,
                        patientName: `${targetPatient.firstName} ${targetPatient.lastName}`.trim(),
                        patientPhone: ptPhone,
                        actionType: actionType.trim(),
                        instruction: instruction.trim(),
                        targetTime: targetTime.trim(),
                        status: 'WAITING_FOR_PATIENT',
                        createdAt: Date.now()
                      });

                      waLogInfo('DELEGATED_TASK_REGISTERED', { doctorId, phoneHash: redactPhoneHash(ptPhone), actionType: actionType.trim() });
                      finalAiReply = finalAiReply.replace(fullTag, "").trim();
                    }
                  } catch (dErr) {
                    waLogError('DELEGATED_TASK_ERROR', { doctorId, err: redactErrorForLog(dErr) });
                    finalAiReply = finalAiReply.replace(fullTag, "").trim();
                    finalAiReply += `\n\n*(Doctor, I couldn't send the message to the patient due to a temporary WhatsApp connection issue. Task not completed.)*`;
                  }
                }

                // 2. Intercept Staff Cancellation Tags (MANDATORY doctorId tenant scoping — P0-4)
                const cancelRegex = /\[CANCEL_APPOINTMENT:\s*([^\]]+)\]/i;
                const cancelMatch = aiReply.match(cancelRegex);

                if (cancelMatch && isStaff) {
                  const [fullTag, appointmentId] = cancelMatch;
                  try {
                    const apt = await prisma.appointment.findFirst({
                      where: { id: appointmentId.trim(), doctorId },
                      include: { patient: true }
                    });
                    if (apt && apt.status !== "CANCELLED") {
                       const updated = await prisma.appointment.updateMany({
                         where: { id: apt.id, doctorId, status: { not: "CANCELLED" } },
                         data: { status: "CANCELLED" }
                       });
                       finalAiReply = finalAiReply.replace(fullTag, "").trim();
                       
                       // Notify patient via WhatsApp (only if update matched and patient belongs to this tenant)
                       if (updated.count > 0 && apt.patient?.phone && apt.patient.doctorId === doctorId) {
                          const clinicTz = resolveClinicTimezone(doctorInfo?.timezone);
                          const docName = formatDoctorDisplayName(doctorInfo?.name);
                          const salutation = formatPatientSalutation(apt.patient || {});
                          const dateFormatted = formatInClinicDate(apt.date, clinicTz, { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' });
                          const timeFormatted = apt.startTime ? ` at ${formatInClinicTime(apt.startTime, clinicTz)}` : '';
                          const msg = `Hi ${salutation.greetingName}, I hope you are having a good day. I'm reaching out because ${docName} had an unexpected change in schedule, and unfortunately, we need to cancel your appointment on ${dateFormatted}${timeFormatted}.\n\nWe sincerely apologize for any inconvenience this may cause you. Please reply to this message if you would like us to help you find a new time that works for you. We are here to help!`;
                          await this.sendOutboundPatientMessage(sock, doctorId, apt.patient.phone, msg, apt.patient.id, `${apt.patient.firstName} ${apt.patient.lastName}`.trim());
                        }
                    } else if (!apt) {
                      waLogWarn('CANCEL_APPOINTMENT_NOT_FOUND_FOR_TENANT', { doctorId, appointmentId: appointmentId.trim() });
                      finalAiReply = finalAiReply.replace(fullTag, "").trim();
                      finalAiReply += `\n\n*(Doctor, appointment ID "${appointmentId.trim()}" was not found for your clinic.)*`;
                    }
                  } catch (e) {
                    waLogError('CANCEL_APPOINTMENT_ERROR', { doctorId, err: redactErrorForLog(e) });
                    finalAiReply = finalAiReply.replace(fullTag, "").trim();
                    finalAiReply += `\n\n*(Doctor, could not cancel the appointment due to a database error.)*`;
                  }
                }

                const rescheduleRegex = /\[RESCHEDULE_APPOINTMENT:\s*([^,]+),\s*([^,]+),\s*([^\]]+)\]/i;
                const rescheduleMatch = aiReply.match(rescheduleRegex);

                if (rescheduleMatch && isStaff) {
                  const [fullTag, appointmentId, dateStr, sessionStr] = rescheduleMatch;
                  try {
                    const apt = await prisma.appointment.findFirst({
                      where: { id: appointmentId.trim(), doctorId },
                      include: { patient: true }
                    });
                    
                    if (apt) {
                      const clinicTz = resolveClinicTimezone(doctorInfo?.timezone);
                      const { startOfDay: todayStart } = getClinicDayBounds(new Date(), clinicTz);
                      const { hour, minute } = parseSessionOrTimeToHourMinute(sessionStr, sessionStr.toLowerCase().includes("morning") ? 10 : 17);
                      const { startTime, endTime, dbAppointmentDate, timeLabel, dateLabel } = createClinicAppointmentDateTimes({
                        dateStr,
                        hour,
                        minute,
                        durationMinutes: 60,
                        timezone: clinicTz
                      });

                      if (dbAppointmentDate >= todayStart) {
                        const updated = await prisma.appointment.updateMany({
                          where: { id: apt.id, doctorId },
                          data: {
                            status: "CONFIRMED",
                            date: dbAppointmentDate,
                            startTime,
                            endTime,
                            notes: `Rescheduled via AI Assistant (${sessionStr.trim()})`
                          }
                        });
                        
                        finalAiReply = finalAiReply.replace(fullTag, "").trim();
                        
                        // Notify patient via WhatsApp (only if tenant-verified)
                        if (updated.count > 0 && apt.patient?.phone && apt.patient.doctorId === doctorId) {
                          const patientJid = `${apt.patient.phone.replace(/\D/g, '')}@s.whatsapp.net`;
                          const salutation = formatPatientSalutation(apt.patient || {});
                          const msg = `🔄 *Appointment Rescheduled*\n\nHi ${salutation.greetingName}, the clinic has rescheduled your appointment to *${dateLabel} at ${timeLabel}*. Reply here if this time does not work for you.`;
                          await this.sendViaOutboxOrDirect({ sock, doctorId, recipientPhone: apt.patient.phone, recipientJid: patientJid, source: 'reschedule_notice', correlationId: `${apt.id}:${dateLabel}`, senderName: 'Clinic', payload: { kind: 'text', text: msg } });
                          waLogInfo('RESCHEDULE_NOTIFICATION_SENT', { doctorId, phoneHash: redactPhoneHash(apt.patient.phone) });
                        }
                      }
                    } else {
                      waLogWarn('RESCHEDULE_APPOINTMENT_NOT_FOUND_FOR_TENANT', { doctorId, appointmentId: appointmentId.trim() });
                    }
                  } catch (e) {
                    console.error("[WhatsAppManager] Reschedule Error:", e);
                    finalAiReply = finalAiReply.replace(fullTag, "").trim();
                  }
                }

                // 3. Intercept Patient Messaging Tag
                const messagePatientRegex = /\[MESSAGE_PATIENT:\s*([^,]+),\s*([^\]]+)\]/i;
                const msgMatch = aiReply.match(messagePatientRegex);
                
                if (msgMatch && isStaff) {
                  const [fullTag, targetPhone, msgContent] = msgMatch;
                  try {
                    const cleanPhone = targetPhone.replace(/\D/g, '');
                    if (!cleanPhone) {
                      finalAiReply = finalAiReply.replace(fullTag, "").trim();
                      finalAiReply += "\n\n*(System Note: Could not send the message because the patient's phone number was missing or invalid in my context.)*";
                      throw new Error("Empty phone number in MESSAGE_PATIENT tag");
                    }
                    const patientJid = `${cleanPhone}@s.whatsapp.net`;
                    
                    const patientRecord = await prisma.patient.findFirst({ where: { phone: { endsWith: cleanPhone.slice(-10) }, doctorId } });
                    const ptName = patientRecord ? `${patientRecord.firstName} ${patientRecord.lastName}`.trim() : "Patient";
                    
                    // Send message via Baileys & record in CRM
                    await this.sendOutboundPatientMessage(sock, doctorId, cleanPhone, msgContent.trim(), patientRecord?.id || null, ptName);
                    waLogInfo('AI_RELAYED_MESSAGE_TO_PATIENT', { doctorId, phoneHash: redactPhoneHash(patientJid) });

                    finalAiReply = finalAiReply.replace(fullTag, "").trim();
                  } catch (e) {
                    console.error("[WhatsAppManager] Message Relay Error:", e);
                    finalAiReply = finalAiReply.replace(fullTag, "").trim();
                    finalAiReply += "\n\n*(Doctor, I couldn't deliver the WhatsApp message to the patient due to a delivery error.)*";
                  }
                }

                // 4. Intercept Doctor-initiated new appointment booking
                const bookNewRegex = /\[BOOK_NEW_APPOINTMENT:\s*([^,]+),\s*([^,]+),\s*([^,\]]+)(?:,\s*([^\]]+))?\]/i;
                const bookNewMatch = aiReply.match(bookNewRegex);

                if (bookNewMatch && isStaff) {
                  const [fullTag, patientName, dateStr, timeStr, phoneFromTag] = bookNewMatch;
                  const cleanName = patientName.trim();
                  const cleanDate = dateStr.trim();
                  const cleanTime = timeStr.trim();
                  // If AI extracted a phone number upfront, use it to skip disambiguation entirely
                  const prefilledPhone = phoneFromTag ? phoneFromTag.trim().replace(/\D/g, '') : '';

                  try {
                    // Parse appointment date & time
                    const clinicTz = resolveClinicTimezone(doctorInfo?.timezone);
                    const { hour, minute } = parseSessionOrTimeToHourMinute(cleanTime, 18);
                    const { startTime, endTime, dbAppointmentDate, timeLabel, dateLabel } = createClinicAppointmentDateTimes({
                      dateStr: cleanDate,
                      hour,
                      minute,
                      durationMinutes: 60,
                      timezone: clinicTz
                    });
                    const appointmentDate = dbAppointmentDate;

                    finalAiReply = finalAiReply.replace(fullTag, '').trim();

                    // If the doctor already provided a phone number → check if patient exists before creating
                    if (prefilledPhone.length >= 10) {
                      const nameParts = cleanName.split(' ');
                      const last10_pref = prefilledPhone.slice(-10);
                      let newPatient = await prisma.patient.findFirst({
                        where: {
                          doctorId,
                          OR: [
                            { phone: prefilledPhone },
                            { phone: `+${prefilledPhone}` },
                            { phone: { endsWith: last10_pref } }
                          ],
                          firstName: { equals: nameParts[0], mode: 'insensitive' }
                        }
                      });
                      if (!newPatient) {
                        const normalizedPrefilled = prefilledPhone.length === 10 ? `+91${prefilledPhone}` : (prefilledPhone.startsWith("+") ? prefilledPhone : `+${prefilledPhone}`);
                        newPatient = await prisma.patient.create({
                          data: {
                            doctorId,
                            firstName: nameParts[0],
                            lastName: nameParts.slice(1).join(' ') || '',
                            phone: normalizedPrefilled,
                            patientType: 'ACTIVE'
                          }
                        });
                      }
                      await prisma.appointment.create({
                        data: { patientId: newPatient.id, doctorId, practitionerId: matchedPractitioner?.id || null, date: appointmentDate, startTime, endTime, status: 'CONFIRMED', type: 'IN_CLINIC', notes: 'Booked via Staff AI Assistant' }
                      });
                      const ptMsg = formatAppointmentConfirmationCard({
                        patient: newPatient,
                        doctorName: matchedPractitioner?.name || staffName || doctorInfo?.name || ownerPractitioner?.name,
                        specialty: matchedPractitioner?.specialty || effectiveDoctorSpecialty || "General Physician",
                        clinicName: doctorInfo?.clinicName,
                        startTime: startTime,
                        clinicTz: clinicTz,
                        consultationFee: matchedPractitioner?.consultationFee,
                        address: clinicAddress || doctorInfo?.address,
                        city: clinicAddress ? null : doctorInfo?.city,
                        mapsUrl: clinicMapsUri
                      });
                      await this.sendOutboundPatientMessage(sock, doctorId, prefilledPhone, ptMsg, newPatient.id, `${newPatient.firstName} ${newPatient.lastName}`.trim());
                      finalAiReply += `\n\nDone, Doctor! I have created a new patient profile for *${cleanName}* and confirmed their appointment on ${dateLabel} at ${timeLabel}. A WhatsApp confirmation card has been sent to them.`;
                    } else {
                      // No phone provided upfront: search by name
                      const nameParts2 = cleanName.split(' ');
                      const firstName = nameParts2[0];
                      const lastName = nameParts2.length > 1 ? nameParts2.slice(1).join(' ') : '';

                      const exactMatches = await prisma.patient.findMany({
                        where: {
                          doctorId,
                          firstName: { equals: firstName, mode: 'insensitive' },
                          ...(lastName ? { lastName: { equals: lastName, mode: 'insensitive' } } : {})
                        },
                        include: { appointments: { orderBy: { date: 'desc' }, take: 1 } },
                        take: 10
                      });

                      if (exactMatches.length === 1) {
                        // SCENARIO 1: Exact single match - book immediately
                        const pt = exactMatches[0];
                        await prisma.appointment.create({
                          data: { patientId: pt.id, doctorId, practitionerId: matchedPractitioner?.id || null, date: appointmentDate, startTime, endTime, status: 'CONFIRMED', type: 'IN_CLINIC', notes: 'Booked via Staff AI Assistant' }
                        });
                        if (pt.phone) {
                          const ptMsg = formatAppointmentConfirmationCard({
                            patient: pt,
                            doctorName: matchedPractitioner?.name || staffName || doctorInfo?.name || ownerPractitioner?.name,
                            specialty: matchedPractitioner?.specialty || effectiveDoctorSpecialty || "General Physician",
                            clinicName: doctorInfo?.clinicName,
                            startTime: startTime,
                            clinicTz: clinicTz,
                            consultationFee: matchedPractitioner?.consultationFee,
                            address: clinicAddress || doctorInfo?.address,
                            city: clinicAddress ? null : doctorInfo?.city,
                            mapsUrl: clinicMapsUri
                          });
                          await this.sendOutboundPatientMessage(sock, doctorId, pt.phone, ptMsg, pt.id, `${pt.firstName} ${pt.lastName}`.trim());
                          finalAiReply += `\n\nDone, Doctor! I have booked the appointment for ${pt.firstName} ${pt.lastName} on ${dateLabel} at ${timeLabel} and sent them a WhatsApp confirmation card.`;
                        }

                      } else if (exactMatches.length > 1) {
                        // SCENARIO 2: Multiple patients with same name - ask doctor to disambiguate
                        const candidateLines = exactMatches.map((pt, i) => {
                          const lastVisitDate = pt.appointments[0]?.date;
                          const lastVisit = lastVisitDate ? new Date(lastVisitDate).toLocaleDateString('en-IN', { timeZone: clinicTz, day: 'numeric', month: 'short', year: 'numeric' }) : 'No prior visit';
                          const maskedPhone = pt.phone ? `${pt.phone.slice(0, -4).replace(/./g, 'x')}${pt.phone.slice(-4)}` : 'N/A';
                          return `  ${i + 1}. ${pt.firstName} ${pt.lastName} | Phone: ${maskedPhone} | Last visit: ${lastVisit}`;
                        });
                        this.setActivePendingIntent(doctorId, patientPhone, {
                          type: 'AWAITING_SELECTION',
                          patientName: cleanName,
                          dateStr: cleanDate,
                          timeStr: cleanTime,
                          candidates: exactMatches.map(pt => ({ id: pt.id, firstName: pt.firstName, lastName: pt.lastName, phone: pt.phone, lastVisit: pt.appointments[0]?.date ?? null }))
                        });
                        finalAiReply += `\n\nDoctor, I found ${exactMatches.length} patients named *${cleanName}*. Which one would you like to book for?\n\n${candidateLines.join('\n')}\n\nPlease reply with the number (1, 2...) or the last 4 digits of their phone to confirm.`;

                      } else {
                        // SCENARIO 3: No exact match - fuzzy search
                        const fuzzyMatches = await prisma.patient.findMany({
                          where: {
                            doctorId,
                            OR: [
                              { firstName: { contains: firstName, mode: 'insensitive' } },
                              { lastName: { contains: lastName || firstName, mode: 'insensitive' } }
                            ]
                          },
                          take: 3
                        });

                        if (fuzzyMatches.length > 0) {
                          // SCENARIO 4: Fuzzy match - ask to confirm
                          const fuzzyLines = fuzzyMatches.map((pt, i) => `  ${i + 1}. ${pt.firstName} ${pt.lastName} | Phone: ...${pt.phone?.slice(-4) || 'N/A'}`).join('\n');
                          this.setActivePendingIntent(doctorId, patientPhone, {
                            type: 'AWAITING_SELECTION',
                            patientName: cleanName,
                            dateStr: cleanDate,
                            timeStr: cleanTime,
                            candidates: fuzzyMatches.map(pt => ({ id: pt.id, firstName: pt.firstName, lastName: pt.lastName, phone: pt.phone, lastVisit: null }))
                          });
                          finalAiReply += `\n\nDoctor, I couldn't find an exact match for *${cleanName}*. Did you mean one of these patients?\n\n${fuzzyLines}\n\nReply with the number to confirm, or share the full name + phone number if this is a new patient.`;
                        } else {
                          // Brand new patient — ask for phone number first
                          this.setActivePendingIntent(doctorId, patientPhone, {
                            type: 'AWAITING_PHONE',
                            patientName: cleanName,
                            dateStr: cleanDate,
                            timeStr: cleanTime
                          });
                          finalAiReply += `\n\nDoctor, *${cleanName}* is not in your patient records yet. Could you please share their WhatsApp number so I can create their profile and send them an appointment confirmation?`;
                        }
                      }
                    } // end else (no prefilled phone)
                  } catch (e) {
                    console.error('[WhatsAppManager] BOOK_NEW_APPOINTMENT Error:', e);
                    finalAiReply = finalAiReply.replace(fullTag, '').trim();
                  }
                }

                // 2. Intercept Patient Cancellation Tag, Intent, or AI Acknowledgment
                const patientCancelRegex = /\[(?:CANCEL_PATIENT_APPOINTMENT|PATIENT_CANCEL_APPOINTMENT|CANCEL_APPOINTMENT)(?::\s*([^\]]+))?\]/i;
                const ptCancelMatch = aiReply.match(patientCancelRegex);
                const isPatientCancelTag = !!ptCancelMatch;

                // Match English & Hindi phrases in any word order:
                // e.g., "Sushmita ka appointment cancel karna hai", "appointment cancel kar do", "cancel my appointment", "slot cancel", "cancel karna hai", "nahi aa paunga"
                const isCancelWord = /\b(?:cancel|cancellation|radd|hata(?:o|na|de|do)?)\b/i.test(textMessage);
                const isAppointmentWord = /\b(?:appointment|booking|slot|visit)\b/i.test(textMessage);
                const isHindiCancelPhrase = /nahi\s+aa\s*(?:paunga|sakta|sakenge|payenge|paenge|payega)|aana\s+nahi\s+hai|cancel\s*(?:karo|karna|kar|kr|do|hoga)/i.test(textMessage);
                const isPatientCancelIntent = !isStaff && ((isCancelWord && (isAppointmentWord || isHindiCancelPhrase)) || isHindiCancelPhrase);

                // Also detect if the AI text itself acknowledged cancellation even if the tag was omitted
                const isAiAcknowledgedCancel = !isStaff && /(?:appointment|booking)\s+(?:has\s+been\s+)?(?:cancelled|canceled)|(?:appointment|booking|slot).*(?:cancel|radd)\s+kar\s+diya/i.test(aiReply);

                if ((isPatientCancelTag || isPatientCancelIntent || isAiAcknowledgedCancel) && !isStaff) {
                  try {
                    const clinicTz = resolveClinicTimezone(doctorInfo?.timezone);
                    const { startOfDay: today } = getClinicDayBounds(new Date(), clinicTz);

                    // Extract target beneficiary if specified in tag or mentioned in message
                    const rawCancelTarget = ptCancelMatch?.[1]?.trim().toLowerCase();
                    let targetFirstName: string | null = null;
                    if (rawCancelTarget && rawCancelTarget !== "patient") {
                      targetFirstName = rawCancelTarget.split(' ')[0];
                    } else {
                      // Check if any patient registered under this phone has their firstName in textMessage or aiReply
                      const registeredPts = await prisma.patient.findMany({
                        where: {
                          phone: { in: [patientPhone, `+${patientPhone}`, patientPhone.slice(-10)] },
                          doctorId
                        }
                      });
                      const combinedTxt = `${textMessage} ${aiReply}`.toLowerCase();
                      const matchedPt = registeredPts.find(p => p.firstName && p.firstName.length > 2 && combinedTxt.includes(p.firstName.toLowerCase()));
                      if (matchedPt) {
                        targetFirstName = matchedPt.firstName.toLowerCase();
                      }
                    }

                    const activeApt = await prisma.appointment.findFirst({
                      where: {
                        doctorId,
                        OR: [
                          ...(patient ? [{ patientId: patient.id }] : []),
                          { patient: { phone: { in: [patientPhone, `+${patientPhone}`, patientPhone.slice(-10)] } } }
                        ],
                        ...(targetFirstName ? { patient: { firstName: { equals: targetFirstName, mode: 'insensitive' } } } : {}),
                        date: { gte: today },
                        status: { in: ["SCHEDULED", "CONFIRMED", "CHECKED_IN"] }
                      },
                      orderBy: { date: 'asc' },
                      include: { patient: true }
                    });

                    if (activeApt) {
                      await prisma.appointment.update({
                        where: { id: activeApt.id },
                        data: { status: "CANCELLED", notes: `${activeApt.notes || ""} [Cancelled by Patient on WhatsApp]`.trim() }
                      });
                      waLogInfo('PATIENT_APPOINTMENT_CANCELLED', { doctorId, appointmentId: activeApt.id, phoneHash: redactPhoneHash(patientPhone) });

                      // Notify Doctor on WhatsApp immediately so doctor knows slot is now open
                      if (doctorInfo?.phone) {
                        const clinicTz = resolveClinicTimezone(doctorInfo?.timezone);
                        const docPhoneClean = doctorInfo.phone.replace(/\D/g, '');
                        const dateLabel = (activeApt.startTime || activeApt.date).toLocaleDateString('en-IN', { timeZone: clinicTz, weekday: 'short', day: 'numeric', month: 'short' });
                        const timeLabel = activeApt.startTime ? activeApt.startTime.toLocaleTimeString('en-IN', { timeZone: clinicTz, hour: '2-digit', minute: '2-digit' }) : 'Scheduled Time';
                        const cleanPtName = activeApt.patient ? `${activeApt.patient.firstName} ${activeApt.patient.lastName}`.trim() : (patient ? `${patient.firstName} ${patient.lastName}`.trim() : 'Patient');
                        
                        const docAlert = `🔔 *Patient Appointment Cancelled*\n\n👤 Patient: *${cleanPtName}* (${patientPhone})\n📅 Cancelled Slot: *${dateLabel} at ${timeLabel}*\n\n✨ This slot is now *OPEN & Available* for new bookings in your Gyrex calendar.`;
                        await this.sendOutboundPatientMessage(sock, doctorId, docPhoneClean, docAlert).catch(() => {});
                      }
                    }
                    finalAiReply = finalAiReply.replace(/\[(?:CANCEL_PATIENT_APPOINTMENT|PATIENT_CANCEL_APPOINTMENT|CANCEL_APPOINTMENT)(?::.*?)?\]/gi, "").trim();
                  } catch (cancelErr) {
                    console.error("[WhatsAppManager] Patient Cancellation Error:", cancelErr);
                  }
                }

                // 2.5 Intercept Patient Reschedule Tag
                const patientRescheduleRegex = /\[RESCHEDULE_APPOINTMENT:\s*([^,]+),\s*([^,]+)(?:,\s*([^\]]+))?\]/i;
                const resMatch = aiReply.match(patientRescheduleRegex);
                if (resMatch && !isStaff) {
                  const [, resDateStr, rawResSessionStr, rawPtName] = resMatch;
                  const resSessionStr = extractAgreedTimeFromHistory(rawResSessionStr, textMessage, conversationHistoryStrings);
                  try {
                    const clinicTz = resolveClinicTimezone(doctorInfo?.timezone);
                    const { startOfDay: todayStart } = getClinicDayBounds(new Date(), clinicTz);

                    const cleanTargetPtName = rawPtName?.trim().toLowerCase();
                    const existingActiveApt = await prisma.appointment.findFirst({
                      where: {
                        doctorId,
                        OR: [
                          ...(patient ? [{ patientId: patient.id }] : []),
                          { patient: { phone: { in: [patientPhone, `+${patientPhone}`, patientPhone.slice(-10)] } } }
                        ],
                        ...(cleanTargetPtName ? { patient: { firstName: { equals: cleanTargetPtName.split(' ')[0], mode: 'insensitive' } } } : {}),
                        date: { gte: todayStart },
                        status: { in: ["SCHEDULED", "CONFIRMED"] }
                      },
                      include: { patient: true, practitioner: true },
                      orderBy: { date: 'asc' }
                    });

                    if (existingActiveApt) {
                      let targetDateStr = resDateStr.trim();
                      const cleanStr = targetDateStr.toLowerCase();
                      const nowInClinic = new Date();
                      if (cleanStr.includes("today") || cleanStr.includes("aaj")) {
                        targetDateStr = getClinicDateOnlyString(nowInClinic, clinicTz);
                      } else if (cleanStr.includes("tomorrow") || cleanStr.includes("kal")) {
                        const tmrw = new Date(nowInClinic.getTime() + 24 * 60 * 60 * 1000);
                        targetDateStr = getClinicDateOnlyString(tmrw, clinicTz);
                      } else {
                        targetDateStr = getClinicDateOnlyString(targetDateStr, clinicTz);
                      }

                      const isMorning = resSessionStr.toLowerCase().includes("morning");
                      const { hour, minute } = parseSessionOrTimeToHourMinute(resSessionStr, isMorning ? 10 : 17, {
                        morningOpd: effectiveConfig?.morningOpd || doctorInfo?.workingHoursStart,
                        eveningOpd: effectiveConfig?.eveningOpd,
                        workingHoursStart: doctorInfo?.workingHoursStart
                      });
                      const { startTime, endTime, dbAppointmentDate } = createClinicAppointmentDateTimes({
                        dateStr: targetDateStr,
                        hour,
                        minute,
                        durationMinutes: 60,
                        timezone: clinicTz
                      });

                      await prisma.appointment.update({
                        where: { id: existingActiveApt.id },
                        data: {
                          date: dbAppointmentDate,
                          startTime,
                          endTime,
                          notes: `${existingActiveApt.notes || ""} [Rescheduled via WhatsApp to ${resSessionStr.trim()}]`.trim()
                        }
                      });
                      waLogInfo('PATIENT_APPOINTMENT_RESCHEDULED', { doctorId, appointmentId: existingActiveApt.id, phoneHash: redactPhoneHash(patientPhone), targetDateStr });

                      const resPractitioner = existingActiveApt.practitioner || practitioners.find(p => p.id === existingActiveApt.practitionerId) || practitioners[0];
                      const updatedCard = formatAppointmentConfirmationCard({
                        patient: {
                          firstName: existingActiveApt.patient?.firstName || patient?.firstName,
                          lastName: existingActiveApt.patient?.lastName || patient?.lastName,
                          gender: existingActiveApt.patient?.gender || patient?.gender,
                          dateOfBirth: existingActiveApt.patient?.dateOfBirth
                        },
                        doctorName: resPractitioner?.name || doctorInfo?.name || ownerPractitioner?.name,
                        specialty: resPractitioner?.specialty || effectiveDoctorSpecialty || "General Physician",
                        clinicName: doctorInfo?.clinicName,
                        startTime: startTime,
                        clinicTz: clinicTz,
                        consultationFee: resPractitioner?.consultationFee,
                        address: clinicAddress || doctorInfo?.address,
                        city: clinicAddress ? null : doctorInfo?.city,
                        mapsUrl: clinicMapsUri
                      });

                      finalAiReply = updatedCard;

                      if (doctorInfo?.phone) {
                        const docPhoneClean = doctorInfo.phone.replace(/\D/g, '');
                        const dateLabel = dbAppointmentDate.toLocaleDateString('en-IN', { timeZone: clinicTz, weekday: 'short', day: 'numeric', month: 'short' });
                        const timeLabel = startTime.toLocaleTimeString('en-IN', { timeZone: clinicTz, hour: '2-digit', minute: '2-digit' });
                        const cleanPtName = existingActiveApt.patient ? `${existingActiveApt.patient.firstName} ${existingActiveApt.patient.lastName}`.trim() : (patient ? `${patient.firstName} ${patient.lastName}`.trim() : 'Patient');
                        
                        const docAlert = `🔔 *Patient Appointment Rescheduled*\n\n👤 Patient: *${cleanPtName}* (${patientPhone})\n📅 New Slot: *${dateLabel} at ${timeLabel}* (${resSessionStr.trim()})\n\n✨ Updated in your Gyrex calendar.`;
                        await this.sendOutboundPatientMessage(sock, doctorId, docPhoneClean, docAlert).catch(() => {});
                      }
                      
                      await this.sendOutboundPatientMessage(sock, doctorId, patientPhone, finalAiReply, existingActiveApt.patientId, existingActiveApt.patient?.firstName || "Patient");
                      return;
                    }
                    finalAiReply = finalAiReply.replace(patientRescheduleRegex, "").trim();
                  } catch (resErr) {
                    console.error("[WhatsAppManager] Patient Rescheduling Error:", resErr);
                  }
                }

                // 2.6 Intercept Status / Resend Confirmation Card Requests
                const isResendConfirmationTag = /\[RESEND_CONFIRMATION\]/i.test(aiReply);
                const isConfirmationRequestText = /(?:send\s*(?:me\s*)?(?:the\s*)?confirmation|confirmation\s*card\s*(?:bhej|send|share)|confirm\s*(?:ho\s*gaya|status)|share\s*confirmation)/i.test(textMessage);

                if ((isResendConfirmationTag || isConfirmationRequestText) && !isStaff) {
                  try {
                    const clinicTz = resolveClinicTimezone(doctorInfo?.timezone);
                    const { startOfDay: todayStart } = getClinicDayBounds(new Date(), clinicTz);

                    // Check if a specific patient is mentioned in textMessage
                    const registeredPts = await prisma.patient.findMany({
                      where: {
                        phone: { in: [patientPhone, `+${patientPhone}`, patientPhone.slice(-10)] },
                        doctorId
                      }
                    });
                    const matchedPt = registeredPts.find(p => p.firstName && p.firstName.length > 2 && textMessage.toLowerCase().includes(p.firstName.toLowerCase()));

                    const activeAppointment = await prisma.appointment.findFirst({
                      where: {
                        doctorId,
                        OR: [
                          ...(patient ? [{ patientId: patient.id }] : []),
                          { patient: { phone: { in: [patientPhone, `+${patientPhone}`, patientPhone.slice(-10)] } } }
                        ],
                        ...(matchedPt ? { patientId: matchedPt.id } : {}),
                        date: { gte: todayStart },
                        status: { in: ["SCHEDULED", "CONFIRMED"] }
                      },
                      include: { patient: true, practitioner: true },
                      orderBy: [{ updatedAt: 'desc' }, { date: 'asc' }]
                    });

                    if (activeAppointment && activeAppointment.startTime) {
                      const pDoc = activeAppointment.practitioner || practitioners.find(p => p.id === activeAppointment.practitionerId) || practitioners[0];
                      const card = formatAppointmentConfirmationCard({
                        patient: {
                          firstName: activeAppointment.patient?.firstName || patient?.firstName,
                          lastName: activeAppointment.patient?.lastName || patient?.lastName,
                          gender: activeAppointment.patient?.gender || patient?.gender,
                          dateOfBirth: activeAppointment.patient?.dateOfBirth
                        },
                        doctorName: pDoc?.name || doctorInfo?.name || ownerPractitioner?.name,
                        specialty: pDoc?.specialty || effectiveDoctorSpecialty || "General Physician",
                        clinicName: doctorInfo?.clinicName,
                        startTime: activeAppointment.startTime,
                        clinicTz: clinicTz,
                        consultationFee: pDoc?.consultationFee,
                        address: clinicAddress || doctorInfo?.address,
                        city: clinicAddress ? null : doctorInfo?.city,
                        mapsUrl: clinicMapsUri
                      });

                      finalAiReply = card;
                      await this.sendOutboundPatientMessage(sock, doctorId, patientPhone, finalAiReply, activeAppointment.patientId, activeAppointment.patient?.firstName || "Patient");
                      return;
                    }
                  } catch (cardErr) {
                    console.error("[WhatsAppManager] Resend Confirmation Card Error:", cardErr);
                  }
                }

                // 3. Intercept Patient Booking Tag (with Name, Age, Gender, and Doctor support)
                const bookingTagPattern = /\[(?:BOOK_APPOINTMENT|BOOK_NEW_APPOINTMENT):\s*([^\]]+)\]/i;
                let rawTagMatch = aiReply.match(bookingTagPattern);

                let fullTag = "";
                let dateStr = "";
                let sessionStr = "";
                let patientFullName = "";
                let rawAgeStr = "";
                let rawGenderStr = "";
                let rawDoctorName = "";

                if (rawTagMatch && !isStaff) {
                  fullTag = rawTagMatch[0];
                  const parts = rawTagMatch[1].split(',').map(s => s.trim());
                  dateStr = parts[0] || "";
                  sessionStr = extractAgreedTimeFromHistory(parts[1] || "", textMessage, conversationHistoryStrings);
                  patientFullName = sanitizePersonName(parts[2] || "");
                  rawAgeStr = parts[3] || "";
                  rawGenderStr = parts[4] || "";
                  rawDoctorName = parts[5] || "";

                  // If doctor name was accidentally placed in age or gender slot
                  if (!rawDoctorName) {
                    if (/^(dr\.?|doctor)\b/i.test(rawGenderStr) || practitioners.some(p => p.name.toLowerCase().includes(rawGenderStr.toLowerCase()))) {
                      rawDoctorName = rawGenderStr;
                      rawGenderStr = "";
                    } else if (/^(dr\.?|doctor)\b/i.test(rawAgeStr) || practitioners.some(p => p.name.toLowerCase().includes(rawAgeStr.toLowerCase()))) {
                      rawDoctorName = rawAgeStr;
                      rawAgeStr = "";
                    }
                  }
                } else if (!rawTagMatch && !isStaff) {
                  // Safety net: Check if the AI textually confirmed an appointment but the tag was omitted or malformed
                  const isExistingInquiry = /(?:send\s*(?:me\s*)?confirmation|when\s*is|kab\s*hai|status|already|is\s*(?:it|this)\s*confirm)/i.test(textMessage);
                  const isConfirmationReply = !isExistingInquiry && /(?:appointment\s*(?:is\s*)?confirm|slot\s*(?:is\s*)?confirm|request\s*note\s*kar\s*li|booked\s*(?:your\s*)?appointment|appointment\s*request\s*register|aapka\s*appointment\s*confirm|slot\s*reserve|booking\s*confirm)/i.test(aiReply);
                  if (isConfirmationReply) {
                    const clinicTzFallback = resolveClinicTimezone(doctorInfo?.timezone);
                    const todayStrFallback = getClinicDateOnlyString(new Date(), clinicTzFallback);
                    dateStr = todayStrFallback;
                    const combined = `${textMessage} ${aiReply}`.toLowerCase();
                    if (/\b(kal|tomorrow)\b/.test(combined)) {
                      const tm = new Date();
                      tm.setDate(tm.getDate() + 1);
                      dateStr = getClinicDateOnlyString(tm, clinicTzFallback);
                    } else if (/\b(parso|day after)\b/.test(combined)) {
                      const da = new Date();
                      da.setDate(da.getDate() + 2);
                      dateStr = getClinicDateOnlyString(da, clinicTzFallback);
                    }
                    const timeM = combined.match(/(\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm|baje)?)/i);
                    const rawFallbackSession = timeM ? timeM[1].replace(".", ":").trim() : (combined.includes("morning") ? "Morning" : "Evening");
                    sessionStr = extractAgreedTimeFromHistory(rawFallbackSession, textMessage, conversationHistoryStrings);
                    patientFullName = (patient?.firstName && patient.firstName !== "Patient") ? sanitizePersonName(`${patient.firstName} ${patient.lastName || ""}`) : "Patient";
                    fullTag = `[BOOK_APPOINTMENT: ${dateStr}, ${sessionStr}, ${patientFullName}]`;
                  }
                }

                if (fullTag && !isStaff) {
                  // PROXY / FAMILY MEMBER INTERCEPTOR:
                  // If patient says "apne papa ka", "father ke liye", "mummy ka" but no beneficiary name has been given yet,
                  // DO NOT confirm or book on the sender's existing profile!
                  const isProxyFamilyMessage = /\b(papa|father|pitaji|daddy|dad|mummy|mother|mataji|mom|wife|patni|husband|pati|beta|son|beti|daughter|brother|bhai|sister|behan|bhabhi)\b/i.test(textMessage);
                  const isBeneficiaryUnspecified = !patientFullName || 
                    patientFullName.toLowerCase() === "patient" || 
                    (patient?.firstName && patientFullName.toLowerCase() === patient.firstName.toLowerCase()) ||
                    /\b(papa|father|pitaji|daddy|dad|mummy|mother|mataji|mom|wife|patni|husband|pati|beta|son|beti|daughter|brother|bhai|sister|behan)\b/i.test(patientFullName);

                  if (isProxyFamilyMessage && isBeneficiaryUnspecified) {
                    const relation = textMessage.match(/\b(papa|father|pitaji|daddy|dad|mummy|mother|mataji|mom|wife|patni|husband|pati|beta|son|beti|daughter|brother|bhai|sister|behan)\b/i)?.[1]?.toLowerCase() || "family member";
                    const relationLabel = ["papa", "father", "pitaji", "dad", "daddy"].includes(relation) ? "father / papa" : relation;
                    waLogInfo('PROXY_BOOKING_MISSING_BENEFICIARY', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                    
                    finalAiReply = finalAiReply.replace(fullTag, "").trim();
                    finalAiReply = `Ji bilkul! Kripya apne ${relationLabel} ji ka Full Name aur Age share kar dijiye taaki main unke naam se appointment register kar sakoon. 🙏`;
                    await this.sendOutboundPatientMessage(sock, doctorId, patientPhone, finalAiReply, patient?.id || null, patient?.firstName || "Patient");
                    return;
                  }

                  try {
                    const cleanPtDigitsBk = patientPhone.replace(/\D/g, '');
                    const last10Bk = cleanPtDigitsBk.length >= 10 ? cleanPtDigitsBk.slice(-10) : cleanPtDigitsBk;

                    // Bulletproof phone validation
                    if (cleanPtDigitsBk.length < 10) {
                      waLogInfo('BOOKING_HALTED_INVALID_PHONE', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                      return;
                    }

                    const nameParts = (patientFullName || "").trim().split(/\s+/);
                    const candidateFirstName = nameParts[0] || "";
                    const candidateLastName = nameParts.slice(1).join(" ") || "";

                    // Bulletproof name validation: do not create appointment if candidate name is empty, "Patient", too short, or a relation word
                    const isRelationWord = /^(papa|father|pitaji|daddy|dad|mummy|mother|mataji|mom|wife|patni|husband|pati|beta|son|beti|daughter|brother|bhai|sister|behan|bhabhi|chachi|chacha|uncle|aunt)$/i.test(candidateFirstName);
                    if (!candidateFirstName || candidateFirstName.toLowerCase() === "patient" || candidateFirstName.length < 2 || isRelationWord) {
                      waLogInfo('BOOKING_HALTED_INVALID_NAME', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                      finalAiReply = finalAiReply.replace(fullTag, "").trim();
                      finalAiReply = `Kripya patient ka Full Name aur Age share kar dijiye taaki main unke naam se appointment register kar sakoon. 🙏`;
                      await this.sendOutboundPatientMessage(sock, doctorId, patientPhone, finalAiReply, patient?.id || null, patient?.firstName || "Patient");
                      return;
                    }

                    // Clean age & calculate exact/approximate DOB
                    let exactDob: Date | null = null;
                    let parsedAge: number | null = null;

                    if (rawAgeStr) {
                      const cleanStr = rawAgeStr.trim();

                      // 1. Check for standard date formats (DD/MM/YYYY, DD-MM-YYYY, YYYY-MM-DD, or DD Mon YYYY)
                      const dmyMatch = cleanStr.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})$/);
                      const ymdMatch = cleanStr.match(/^(\d{4})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})$/);
                      const textParsed = Date.parse(cleanStr);

                      if (dmyMatch) {
                        const day = parseInt(dmyMatch[1], 10);
                        const month = parseInt(dmyMatch[2], 10) - 1;
                        const year = parseInt(dmyMatch[3], 10);
                        const d = new Date(year, month, day);
                        if (!isNaN(d.getTime()) && d <= new Date()) {
                          exactDob = d;
                        }
                      } else if (ymdMatch) {
                        const year = parseInt(ymdMatch[1], 10);
                        const month = parseInt(ymdMatch[2], 10) - 1;
                        const day = parseInt(ymdMatch[3], 10);
                        const d = new Date(year, month, day);
                        if (!isNaN(d.getTime()) && d <= new Date()) {
                          exactDob = d;
                        }
                      } else if (!isNaN(textParsed) && !/^\d+$/.test(cleanStr)) {
                        const d = new Date(textParsed);
                        if (d <= new Date()) {
                          exactDob = d;
                        }
                      }

                      // 2. Check for age with units (e.g. "32 months", "18 days", "2 weeks", "4 yrs"):
                      if (!exactDob) {
                        const unitMatch = cleanStr.match(/(\d+)\s*(days?|d|weeks?|w|months?|m|years?|yrs?|y)?/i);
                        if (unitMatch) {
                          const val = parseInt(unitMatch[1], 10);
                          const unit = (unitMatch[2] || "").toLowerCase();
                          const now = new Date();

                          if (unit.startsWith("d")) {
                            exactDob = new Date(now.getTime() - val * 24 * 60 * 60 * 1000);
                          } else if (unit.startsWith("w")) {
                            exactDob = new Date(now.getTime() - val * 7 * 24 * 60 * 60 * 1000);
                          } else if (unit.startsWith("m")) {
                            const d = new Date();
                            d.setMonth(d.getMonth() - val);
                            exactDob = d;
                          } else {
                            parsedAge = val;
                            if (val > 0 && val < 125) {
                              exactDob = new Date(now.getFullYear() - val, now.getMonth(), now.getDate());
                            }
                          }
                        }
                      }
                    }

                    if (exactDob) {
                      parsedAge = Math.max(0, new Date().getFullYear() - exactDob.getFullYear());
                    }

                    if (!exactDob && !parsedAge) {
                      console.log(`[WhatsAppManager] 🛑 Booking halted: Patient DOB/Age is missing or null.`);
                      finalAiReply = finalAiReply.replace(fullTag, "").trim();
                      finalAiReply = `Kripya patient ki Date of Birth (DOB) ya Age share karein taaki main appointment booking process complete kar sakoon. 🙏`;
                      await this.sendOutboundPatientMessage(sock, doctorId, patientPhone, finalAiReply, patient?.id || null, patient?.firstName || "Patient");
                      return;
                    }

                    // Clean gender: enforce strict gender tokens and ensure doctor names are never parsed as gender
                    let parsedGender: string | null = null;
                    if (rawGenderStr) {
                      const gClean = rawGenderStr.trim().toLowerCase();
                      const isDoctorIdentifier = /^(dr\.?|doctor)\b/i.test(gClean) || practitioners.some(p => p.name.toLowerCase().includes(gClean));
                      if (!isDoctorIdentifier) {
                        if (/^(m|male|boy|man)$/i.test(gClean) || (/\bmale\b/i.test(gClean) && !/\bfemale\b/i.test(gClean))) {
                          parsedGender = "MALE";
                        } else if (/^(f|female|girl|woman|lady)$/i.test(gClean) || /\bfemale\b/i.test(gClean)) {
                          parsedGender = "FEMALE";
                        } else if (/^(o|other)$/i.test(gClean)) {
                          parsedGender = "OTHER";
                        }
                      } else if (!rawDoctorName) {
                        rawDoctorName = rawGenderStr;
                      }
                    }

                    const approximateDob = exactDob;

                    // 1. Resolve Family Member Identity: Match strictly by (phone + firstName) or secondary guardian phones
                    let targetPatient = await prisma.patient.findFirst({
                      where: {
                        doctorId,
                        OR: [
                          { phone: patientPhone },
                          { phone: `+${patientPhone}` },
                          ...(last10Bk.length >= 10 ? [{ phone: { endsWith: last10Bk } }] : []),
                          { secondaryPhones: { has: patientPhone } },
                          { secondaryPhones: { has: `+${patientPhone}` } }
                        ],
                        firstName: { equals: candidateFirstName, mode: "insensitive" }
                      }
                    });

                    if (!targetPatient) {
                      // Check if existing patient on this phone is an unvisited virgin lead with zero medical history
                      let isVirginPlaceholder = false;
                      if (patient && (patient.firstName === "Patient" || patient.firstName === "Lead" || patient.tags.includes("WhatsApp Lead") || patient.tags.includes("WhatsApp"))) {
                        const invCount = await prisma.invoice.count({ where: { patientId: patient.id } });
                        const aptCount = await prisma.appointment.count({ where: { patientId: patient.id } });
                        if (invCount === 0 && aptCount === 0) {
                          isVirginPlaceholder = true;
                        }
                      }

                      if (isVirginPlaceholder && patient) {
                        // Only an untouched blank lead can have its initial name set
                        targetPatient = await prisma.patient.update({
                          where: { id: patient.id },
                          data: {
                            firstName: candidateFirstName,
                            lastName: candidateLastName,
                            ...(parsedGender ? { gender: parsedGender } : {}),
                            ...(approximateDob ? { dateOfBirth: approximateDob } : {})
                          }
                        });
                        waLogInfo('LEAD_CONVERTED_TO_PATIENT', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                      } else {
                        // Enforce max 4 family members under the same mobile number
                        const existingFamilyCount = await prisma.patient.count({
                          where: {
                            doctorId,
                            OR: [
                              { phone: patientPhone },
                              { phone: `+${patientPhone}` },
                              ...(last10Bk.length >= 10 ? [{ phone: { endsWith: last10Bk } }] : [])
                            ]
                          }
                        });

                        if (existingFamilyCount >= 4) {
                          waLogInfo('BOOKING_HALTED_MAX_FAMILY_MEMBERS', { doctorId, phoneHash: redactPhoneHash(patientPhone) });
                          finalAiReply = finalAiReply.replace(fullTag, "").trim();
                          finalAiReply = `Is mobile number par already 4 family members registered hain. Naye patient ke liye kripya alag mobile number share karein ya clinic reception se sampark karein. 🙏`;
                          await this.sendOutboundPatientMessage(sock, doctorId, patientPhone, finalAiReply, patient?.id || null, patient?.firstName || "Patient");
                          return;
                        }

                        // Create dedicated patient profile for this booking
                        const normalizedPatientPhone = patientPhone.length === 10 ? `+91${patientPhone}` : (patientPhone.startsWith("+") ? patientPhone : `+${patientPhone}`);
                        const defaultPractitioner = practitioners.length === 1 ? practitioners[0] : (practitioners.find(p => p.isOwner) || null);
                        targetPatient = await prisma.patient.create({
                          data: {
                            doctorId,
                            firstName: candidateFirstName,
                            lastName: candidateLastName,
                            phone: normalizedPatientPhone,
                            gender: parsedGender,
                            dateOfBirth: approximateDob,
                            patientType: "ACTIVE",
                            primaryPractitionerId: defaultPractitioner?.id || null,
                            tags: existingFamilyCount > 0 ? ["WhatsApp", "Family Member"] : ["WhatsApp"]
                          }
                        });
                        waLogInfo('PATIENT_PROFILE_CREATED', { doctorId, phoneHash: redactPhoneHash(patientPhone), familyCount: existingFamilyCount });
                      }
                    } else {
                      // Target patient already exists: update ONLY missing optional fields — NEVER overwrite firstName or existing non-empty lastName!
                      const updates: any = {};
                      if (!targetPatient.gender && parsedGender) updates.gender = parsedGender;
                      if (!targetPatient.dateOfBirth && approximateDob) updates.dateOfBirth = approximateDob;
                      if (candidateLastName && (!targetPatient.lastName || targetPatient.lastName.trim() === "")) updates.lastName = candidateLastName;
                      if (Object.keys(updates).length > 0) {
                        targetPatient = await prisma.patient.update({
                          where: { id: targetPatient.id },
                          data: updates
                        });
                      }
                    }

                    // Ensure conversation is linked to the booked patient
                    if (conversation && targetPatient) {
                      await prisma.conversation.update({
                        where: { id: conversation.id },
                        data: {
                          patientId: targetPatient.id,
                          patientName: `${targetPatient.firstName} ${targetPatient.lastName}`.trim()
                        }
                      }).catch(() => {});
                    }

                    // 2. Parse Date with intelligent fallback
                    const clinicTz = resolveClinicTimezone(doctorInfo?.timezone);
                    const { startOfDay: today } = getClinicDayBounds(new Date(), clinicTz);

                    let appointmentDate = new Date(dateStr.trim());

                    if (isNaN(appointmentDate.getTime())) {
                      const cleanStr = dateStr.trim().toLowerCase();
                      if (cleanStr.includes("today") || cleanStr.includes("aaj")) {
                        appointmentDate = new Date(today);
                      } else if (cleanStr.includes("tomorrow") || cleanStr.includes("kal")) {
                        appointmentDate = new Date(today);
                        appointmentDate.setDate(appointmentDate.getDate() + 1);
                      } else if (cleanStr.includes("day after") || cleanStr.includes("parso")) {
                        appointmentDate = new Date(today);
                        appointmentDate.setDate(appointmentDate.getDate() + 2);
                      }
                    }
                    
                    if (!isNaN(appointmentDate.getTime()) && appointmentDate >= today) {
                      // ── HARD SAFETY GATE: Block bookings if doctor OPD is paused and requested date is in paused window ──
                      if (doctorInfo?.opdStatus === "PAUSED" && doctorInfo?.opdPausedUntil) {
                        const pauseExpires = new Date(doctorInfo.opdPausedUntil);
                        if (appointmentDate < pauseExpires) {
                          console.log(`[WhatsAppManager] 🛑 Blocked booking attempt on ${appointmentDate.toISOString()} because doctor is PAUSED until ${pauseExpires.toISOString()}`);
                          finalAiReply = finalAiReply.replace(fullTag, "").trim();
                          const returnLabel = pauseExpires.toLocaleDateString("en-IN", {
                            timeZone: clinicTz,
                            weekday: "long",
                            month: "short",
                            day: "numeric"
                          });
                          finalAiReply = `Doctor filhal clinic mein uplabdh nahi hain aur consultations *${returnLabel}* tak paused hain. Kripya ${returnLabel} ya uske baad ka appointment slot schedule karein. 🙏`;
                          await this.sendOutboundPatientMessage(sock, doctorId, patientPhone, finalAiReply, patient?.id || null, patient?.firstName || "Patient");
                          return;
                        }
                      }

                      // Check daily quota for that date in clinic timezone
                      const { startOfDay: startOfBookingDay, endOfDay: endOfBookingDay } = getClinicDayBounds(appointmentDate, clinicTz);

                      const existingAiBookings = await prisma.appointment.count({
                        where: {
                          doctorId,
                          date: { gte: startOfBookingDay, lte: endOfBookingDay },
                          notes: { contains: "AI" }
                        }
                      });

                      const maxDaily = doctorInfo?.maxDailyAiBookings ?? 10;

                      if (maxDaily !== null && existingAiBookings >= maxDaily) {
                        finalAiReply = finalAiReply.replace(fullTag, "").trim();
                        finalAiReply += `\n\n*(Note: Our online WhatsApp slots for this date are fully reserved. For urgent consultations, direct walk-in consultations are available at the clinic reception.)*`;
                      } else {
                        const isMorning = sessionStr.toLowerCase().includes("morning");
                        const { hour, minute } = parseSessionOrTimeToHourMinute(sessionStr, isMorning ? 10 : 17, {
                          morningOpd: effectiveConfig?.morningOpd || doctorInfo?.workingHoursStart,
                          eveningOpd: effectiveConfig?.eveningOpd,
                          workingHoursStart: doctorInfo?.workingHoursStart
                        });

                        // 3. Construct Exact Clinic Timezone Timestamps
                        const { startTime, endTime, dbAppointmentDate, dateOnlyStr } = createClinicAppointmentDateTimes({
                          dateStr: appointmentDate,
                          hour,
                          minute,
                          durationMinutes: 60,
                          timezone: clinicTz
                        });

                        // Detect In-Clinic vs Tele-Consultation
                        const isTele = /tele|video|online|virtual|remote/i.test(`${sessionStr} ${textMessage} ${aiReply}`);
                        const appointmentType = isTele ? "TELE_CONSULTATION" : "IN_CLINIC";
                        const slotTimeStr = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
                        let chosenPractitioner = null;

                        // 1. Check if doctor name was passed in the booking tag
                        if (rawDoctorName && rawDoctorName.trim()) {
                          const cleanDocTarget = rawDoctorName.trim().toLowerCase();
                          chosenPractitioner = practitioners.find(p => {
                            const pName = p.name.toLowerCase();
                            const pBare = pName.replace(/^dr\.?\s*/i, '');
                            return pName.includes(cleanDocTarget) || cleanDocTarget.includes(pBare);
                          }) || null;
                        }

                        // 2. If not specified in tag, check if any doctor is named in conversation or AI reply
                        if (!chosenPractitioner) {
                          const combinedText = `${aiReply} ${textMessage}`.toLowerCase();
                          chosenPractitioner = practitioners.find(p => {
                            const pName = p.name.toLowerCase();
                            const pBare = pName.replace(/^dr\.?\s*/i, '');
                            return combinedText.includes(pName) || (pBare.length > 3 && combinedText.includes(pBare));
                          }) || null;
                        }

                        // 3. Match by shift working hours (e.g. 10:00 AM -> Morning doctor; 18:00 -> Evening doctor)
                        const onDutyDoctor = practitioners.find(p => {
                          if (!p.workingHoursStart || !p.workingHoursEnd) return false;
                          return slotTimeStr >= p.workingHoursStart && slotTimeStr <= p.workingHoursEnd;
                        });

                        // If on-duty doctor is found and (no doctor chosen OR chosen doctor's shift doesn't match the slot time):
                        if (onDutyDoctor && (!chosenPractitioner || (chosenPractitioner.workingHoursStart && chosenPractitioner.workingHoursEnd && (slotTimeStr < chosenPractitioner.workingHoursStart || slotTimeStr > chosenPractitioner.workingHoursEnd)))) {
                          console.log(`[WhatsAppManager] 🕒 Slot time ${slotTimeStr} matches on-duty doctor ${onDutyDoctor.name} (replaces ${chosenPractitioner?.name || 'none'})`);
                          chosenPractitioner = onDutyDoctor;
                        }

                        if (!chosenPractitioner) {
                          chosenPractitioner = practitioners.find(p => p.isOwner) || practitioners[0];
                        }

                        // ── Deterministic Schedule Guard: Enforce Day-of-Week & Operating Hours ──
                        const { validateAppointmentSlot } = await import("@/lib/schedule-validator");
                        const slotValidation = validateAppointmentSlot({
                          appointmentDate,
                          hour,
                          minute,
                          modality: appointmentType,
                          clinicTimezone: clinicTz,
                          config: effectiveConfig,
                          doctorInfo,
                          practitioner: chosenPractitioner
                        });

                        if (!slotValidation.isValid) {
                          console.log(`[WhatsAppManager] 🛑 Slot validation blocked invalid booking: ${dateOnlyStr} ${slotTimeStr} for ${chosenPractitioner?.name || "Doctor"} (${slotValidation.reason})`);
                          finalAiReply = finalAiReply.replace(fullTag, "").trim();
                          finalAiReply = slotValidation.correctiveMessage || `Clinic is not available for in-clinic consultations at ${slotTimeStr} on ${slotValidation.dayOfWeek}. Please choose a time within active OPD hours.`;
                          await this.sendOutboundPatientMessage(sock, doctorId, patientPhone, finalAiReply, targetPatient.id, `${candidateFirstName} ${candidateLastName}`.trim());
                          return;
                        }

                        // Check if this patient already has an active upcoming appointment
                        const activeAppointment = await prisma.appointment.findFirst({
                          where: {
                            patientId: targetPatient.id,
                            doctorId: doctorId,
                            date: { gte: today },
                            status: "CONFIRMED"
                          },
                          orderBy: { date: 'asc' }
                        });

                        let shouldNotifyDoctor = false;
                        let actionTitle = "New Appointment booked";

                        if (activeAppointment) {
                          const isSameDate = getClinicDateOnlyString(activeAppointment.date, clinicTz) === dateOnlyStr;
                          const isSameTime = activeAppointment.startTime && Math.abs(activeAppointment.startTime.getTime() - startTime.getTime()) < 5 * 60 * 1000;

                          if (isSameDate && isSameTime) {
                            console.log(`[WhatsAppManager] ℹ️ Duplicate booking request for same slot ${dateOnlyStr} ${slotTimeStr}. Resending existing card, skipping doctor update alert.`);
                            shouldNotifyDoctor = false;
                          } else {
                            // Patient is moving / re-booking to a new slot (e.g. after cancellation or slot change)
                            // Atomically update the existing appointment to the new slot in the database
                            await prisma.appointment.update({
                              where: { id: activeAppointment.id },
                              data: {
                                practitionerId: chosenPractitioner?.id || activeAppointment.practitionerId,
                                date: dbAppointmentDate,
                                startTime: startTime,
                                endTime: endTime,
                                status: "CONFIRMED",
                                notes: `${activeAppointment.notes || ""} [Shifted/Re-booked via WhatsApp to ${dateOnlyStr} ${sessionStr.trim()}]`.trim(),
                                type: appointmentType
                              }
                            });
                            waLogInfo('APPOINTMENT_SLOT_UPDATED', { doctorId, appointmentId: activeAppointment.id, dateOnlyStr });
                            shouldNotifyDoctor = true;
                            actionTitle = "Patient Appointment Updated / Shifted";
                          }
                        } else {
                          // Fresh appointment creation in CRM
                          await prisma.appointment.create({
                            data: {
                              patientId: targetPatient.id,
                              doctorId: doctorId,
                              practitionerId: chosenPractitioner?.id || null,
                              date: dbAppointmentDate,
                              startTime: startTime,
                              endTime: endTime,
                              status: "CONFIRMED",
                              notes: isTele 
                                ? `Booked via WhatsApp AI Assistant (Tele-Consultation / ${sessionStr.trim()})`
                                : `Booked via WhatsApp AI Assistant (${sessionStr.trim()})`,
                              type: appointmentType
                            }
                          });

                          waLogInfo('APPOINTMENT_BOOKED', { doctorId, appointmentType, phoneHash: redactPhoneHash(patientPhone), dateOnlyStr });
                          shouldNotifyDoctor = true;
                          actionTitle = "New Appointment booked";
                        }

                        // If pediatric clinic, auto-initialize IAP vaccination schedule based on patient's DOB
                        if (targetPatient.dateOfBirth) {
                          const isPediatricDoctor = Boolean(
                            (effectiveDoctorSpecialty && /pediatric|child|infant|neonato|neonat/i.test(effectiveDoctorSpecialty)) ||
                            (chosenPractitioner?.specialty && /pediatric|child|infant|neonato|neonat/i.test(chosenPractitioner.specialty))
                          );
                          if (isPediatricDoctor) {
                            VaccinationService.initializeScheduleForPatient(targetPatient.id, doctorId, targetPatient.dateOfBirth).catch(err => {
                              console.error("[WhatsAppManager] Failed to initialize IAP vaccine schedule:", err);
                            });
                          }
                        }

                        // Format patient confirmation card matching reference design
                        finalAiReply = formatAppointmentConfirmationCard({
                          patient: {
                            firstName: targetPatient.firstName,
                            lastName: targetPatient.lastName,
                            gender: targetPatient.gender,
                            age: parsedAge,
                            dateOfBirth: targetPatient.dateOfBirth
                          },
                          doctorName: chosenPractitioner?.name || doctorInfo?.name || ownerPractitioner?.name,
                          specialty: chosenPractitioner?.specialty || effectiveDoctorSpecialty || "General Physician",
                          clinicName: doctorInfo?.clinicName,
                          startTime: startTime,
                          clinicTz: clinicTz,
                          consultationFee: chosenPractitioner?.consultationFee,
                          isTele: isTele,
                          address: clinicAddress || doctorInfo?.address,
                          city: clinicAddress ? null : doctorInfo?.city,
                          mapsUrl: clinicMapsUri
                        });

                        // Notify Doctor on WhatsApp with AI Receptionist Name & Patient Demographics (Only on real booking or real shift)
                        if (shouldNotifyDoctor && doctorInfo?.phone) {
                          const aiConfig = await prisma.aIAgentConfig.findUnique({
                            where: { doctorId_agentType: { doctorId, agentType: "APPOINTMENT" } }
                          });
                          const rawCfg = (aiConfig?.config as any) || {};
                          const assistantName = rawCfg.assistantName || "Riya";

                          const ageLabel = parsedAge ? `Age: ${parsedAge}` : "";
                          const genderLabel = parsedGender ? (parsedGender === "MALE" ? "Male" : (parsedGender === "FEMALE" ? "Female" : parsedGender)) : "";
                          const demoBadgeParts = [ageLabel, genderLabel].filter(Boolean).join(", ");
                          const demoBadge = demoBadgeParts ? ` (${demoBadgeParts})` : "";

                          const docPhoneClean = doctorInfo.phone.replace(/\D/g, '');
                          const dateLabel = dbAppointmentDate.toLocaleDateString('en-IN', { timeZone: clinicTz, weekday: 'short', day: 'numeric', month: 'short' });
                          const timeLabel = startTime.toLocaleTimeString('en-IN', { timeZone: clinicTz, hour: '2-digit', minute: '2-digit' });
                          const cleanPtName = `${candidateFirstName} ${candidateLastName}`.trim();
                          const bookedDoctorLabel = formatDoctorDisplayName(chosenPractitioner?.name || doctorInfo?.name);
                          
                          const isShift = actionTitle.includes("Updated");
                          const docAlert = `🔔 *${actionTitle} by your AI Receptionist ${assistantName} (${isTele ? "🌐 Video Tele-Consult" : "🏥 In-Clinic Visit"})*\n\n👤 Patient: *${cleanPtName}*${demoBadge} (${patientPhone})\n👨‍⚕️ Doctor: *${bookedDoctorLabel}* (${chosenPractitioner?.specialty || "General"})\n📅 Slot: *${dateLabel} at ${timeLabel}* (${sessionStr.trim()})\n\n✨ This appointment has been ${isShift ? "updated in" : "added to"} your Gyrex calendar.`;
                          await this.sendOutboundPatientMessage(sock, doctorId, docPhoneClean, docAlert).catch(() => {});
                        }
                      }
                    } else {
                      // Invalid date
                      finalAiReply = finalAiReply.replace(fullTag, "").trim();
                      finalAiReply += "\n\n*(Note: There was an issue processing the requested date. Please call the clinic to finalize your slot.)*";
                    }
                  } catch (e) {
                    console.error("[WhatsAppManager] Agentic Booking Error:", e);
                    finalAiReply = finalAiReply.replace(fullTag, "").trim();
                  }
                }

                // Process [RECORD_CHILD_DOB_AND_VACCINES: ChildName, YYYY-MM-DD]
                const recordDobMatch = finalAiReply.match(/\[RECORD_CHILD_DOB_AND_VACCINES:\s*([^,\]]+),\s*([^\]]+)\]/i);
                if (recordDobMatch) {
                  const rawChildName = recordDobMatch[1].trim();
                  const rawDobStr = recordDobMatch[2].trim();
                  finalAiReply = finalAiReply.replace(recordDobMatch[0], "").trim();

                  try {
                    const parsedDob = new Date(rawDobStr);
                    if (!isNaN(parsedDob.getTime())) {
                      const familyPts = await prisma.patient.findMany({
                        where: {
                          doctorId,
                          phone: { contains: patientPhone.slice(-10) }
                        }
                      });

                      let targetPt = familyPts.find(p => {
                        const fullName = `${p.firstName || ""} ${p.lastName || ""}`.toLowerCase();
                        return rawChildName.toLowerCase().split(/\s+/).some(part => part.length > 2 && fullName.includes(part));
                      });

                      if (!targetPt && familyPts.length === 1) {
                        targetPt = familyPts[0];
                      }

                      if (targetPt) {
                        await prisma.patient.update({
                          where: { id: targetPt.id },
                          data: { dateOfBirth: parsedDob }
                        });
                        await VaccinationService.initializeScheduleForPatient(targetPt.id, doctorId, parsedDob);
                        waLogInfo('VACCINE_SCHEDULE_INITIALIZED', { doctorId, patientId: targetPt.id });
                      }
                    }
                  } catch (vErr) {
                    console.error("[WhatsAppManager] Error processing RECORD_CHILD_DOB_AND_VACCINES:", vErr);
                  }
                }

                // Process [OPT_IN_VACCINATION_REMINDERS: ChildName]
                const optInMatch = finalAiReply.match(/\[OPT_IN_VACCINATION_REMINDERS:\s*([^\]]+)\]/i);
                if (optInMatch) {
                  const rawChildName = optInMatch[1].trim();
                  finalAiReply = finalAiReply.replace(optInMatch[0], "").trim();

                  try {
                    const familyPts = await prisma.patient.findMany({
                      where: {
                        doctorId,
                        phone: { contains: patientPhone.slice(-10) }
                      }
                    });

                    let targetPt = familyPts.find(p => {
                      const fullName = `${p.firstName || ""} ${p.lastName || ""}`.toLowerCase();
                      return rawChildName.toLowerCase().split(/\s+/).some(part => part.length > 2 && fullName.includes(part));
                    });

                    if (!targetPt && familyPts.length === 1) {
                      targetPt = familyPts[0];
                    }

                    if (targetPt) {
                      await prisma.patient.update({
                        where: { id: targetPt.id },
                        data: { vaccinationOptOut: false }
                      });
                      waLogInfo('VACCINATION_REMINDERS_OPTED_IN', { doctorId, patientId: targetPt.id });
                    }
                  } catch (optErr) {
                    console.error("[WhatsAppManager] Error processing OPT_IN_VACCINATION_REMINDERS:", optErr);
                  }
                }

                // Send reply via Baileys
                // Strip any stray internal AI action tags before sending to doctor or patient
                finalAiReply = finalAiReply.replace(/\[(RESCHEDULE_APPOINTMENT|CANCEL_APPOINTMENT|CANCEL_PATIENT_APPOINTMENT|PATIENT_CANCEL_APPOINTMENT|BOOK_NEW_APPOINTMENT|MESSAGE_PATIENT|BOOK_APPOINTMENT|RESEND_CONFIRMATION|RECORD_CHILD_DOB_AND_VACCINES|OPT_IN_VACCINATION_REMINDERS)(?::.*?)?\]/gi, "").trim();
                finalAiReply = this.sanitizeWhatsAppMarkdown(finalAiReply);

                // Layer 3 — Non-Overridable Post-Generation Safety Validator (before sock.sendMessage)
                if (!isStaff && finalAiReply) {
                  const postSafety = validateOutgoingAiResponse(
                    finalAiReply,
                    textMessage,
                    formatDoctorDisplayName(doctorInfo?.name)
                  );
                  if (!postSafety.safe && postSafety.replacementMessage) {
                    waLogWarn('AI_SAFETY_INTERCEPT', {
                      doctorId,
                      phoneHash: redactPhoneHash(patientPhone),
                      reason: postSafety.violationReason,
                      conversationId: conversation.id,
                    });
                    finalAiReply = this.sanitizeWhatsAppMarkdown(postSafety.replacementMessage);
                    if (postSafety.requireLockedHumanTakeover) {
                      this.recordLockedHumanTakeover(doctorId, patientPhone, SAFE_HUMAN_TAKEOVER_MINUTES);
                      prisma.notification.create({
                        data: {
                          doctorId,
                          title: "Urgent Patient Inquiry — Needs Doctor Review",
                          message: "A patient message triggered a clinical safety escalation. AI auto-replies are paused for 4 hours for this conversation.",
                          type: "WARNING",
                          actionUrl: `/whatsapp?conversation=${conversation.id}`,
                        },
                      }).catch((nErr) => waLogWarn('SAFETY_NOTIF_CREATE_FAILED', { doctorId, err: redactErrorForLog(nErr) }));
                    }
                  }
                }

                const aiDispatch = await this.sendViaOutboxOrDirect({
                  sock,
                  doctorId,
                  recipientPhone: patientPhone,
                  recipientJid: remoteJid,
                  source: 'ai_reply',
                  correlationId: msgId,
                  conversationId: conversation.id,
                  senderName: 'AI Assistant',
                  payload: { kind: 'text', text: finalAiReply },
                });
                
                // Create OUTGOING ChatMessage
                const outgoingTime = aiDispatch.sentAt;
                await prisma.chatMessage.create({
                  data: {
                    conversationId: conversation.id,
                    direction: "OUTGOING",
                    messageType: "text",
                    content: finalAiReply,
                    senderName: "AI Assistant",
                    createdAt: outgoingTime,
                    ...(isOutboxEnabled() && aiDispatch.waMessageId
                      ? { waMessageId: aiDispatch.waMessageId, deliveryStatus: aiDispatch.queuedOnly ? 'PENDING' : 'SENT' }
                      : {}),
                  }
                });
                
                await prisma.conversation.update({
                  where: { id: conversation.id },
                  data: { lastMessageAt: outgoingTime }
                });

                this.recordAiReply(doctorId, patientPhone);
              }
            }
          } catch (err: any) {
            waLogError('MESSAGE_PROCESSING_ERROR', {
              doctorId,
              phoneHash: redactPhoneHash(remoteJid),
              contentLength: textMessage?.length || 0,
              err: redactErrorForLog(err),
            });
            logSystemError(err, {
              path: 'whatsapp-manager:messages.upsert',
              method: 'WA_MESSAGE_PROCESSING_ERROR',
              metadata: {
                doctorId,
                phoneHash: redactPhoneHash(remoteJid),
                contentLength: textMessage?.length || 0,
              },
            });
          } finally {
            if (inFlightKey) {
              this.activeAiInFlight.delete(inFlightKey);
            }
          }
        }
  }

  getQR(doctorId: string): string | null {
    return this.qrCodes.get(doctorId) || null;
  }

  isConnected(doctorId: string): boolean {
    if (this.isLocalMockMode()) {
      return this.clinicHealthState.get(doctorId) === 'CONNECTED_HEALTHY';
    }
    const sock = this.sockets.get(doctorId);
    return !!sock && this.activeConnections.has(doctorId) && !this.qrCodes.has(doctorId);
  }

  isConnecting(doctorId: string): boolean {
    return this.connectingDoctors.has(doctorId);
  }

  isWarmingUp(doctorId: string): boolean {
    const opened = this.connectionOpenAt.get(doctorId);
    if (!opened) return false;
    return Date.now() - opened < 10000; // 10s quiet period
  }

  getConnectionStatus(doctorId: string): {
    status: 'CONNECTED' | 'SCAN_QR' | 'CONNECTING' | 'DISCONNECTED';
    healthState: ClinicConnectionHealthState;
    connectionStable: boolean;
    inboundHealthy: boolean;
    lastInboundNotifyAt: string | null;
    qr: string | null;
    hasSavedSession: boolean;
    retryCount: number;
    maxRetries: number;
  } {
    const healthState: ClinicConnectionHealthState =
      this.clinicHealthState.get(doctorId) ??
      (this.isConnected(doctorId) ? 'CONNECTED_HEALTHY' : 'DISCONNECTED');
    const connectionStable = this.connectionStable.get(doctorId) === true;
    const inboundHealthy = this.inboundHealthy.get(doctorId) === true;
    const lastNotifyTs = this.lastInboundNotifyAt.get(doctorId);
    const lastInboundNotifyAt = lastNotifyTs ? new Date(lastNotifyTs).toISOString() : null;

    const isConn = this.isConnected(doctorId);
    if (isConn) {
      return {
        status: 'CONNECTED',
        healthState: 'CONNECTED_HEALTHY',
        connectionStable,
        inboundHealthy,
        lastInboundNotifyAt,
        qr: null,
        hasSavedSession: true,
        retryCount: this.reconnectAttempts.get(doctorId) || 0,
        maxRetries: 5,
      };
    }

    const qrStr = this.getQR(doctorId);
    if (qrStr) {
      return {
        status: 'SCAN_QR',
        healthState: 'CONNECTING',
        connectionStable: false,
        inboundHealthy: false,
        lastInboundNotifyAt,
        qr: qrStr,
        hasSavedSession: false,
        retryCount: this.reconnectAttempts.get(doctorId) || 0,
        maxRetries: 5,
      };
    }

    const retryCount = this.reconnectAttempts.get(doctorId) || 0;
    const isConnecting = this.connectingDoctors.has(doctorId) || retryCount > 0;

    if (isConnecting) {
      return {
        status: 'CONNECTING',
        healthState: retryCount > 0 ? 'RETRYING' : 'CONNECTING',
        connectionStable: false,
        inboundHealthy: false,
        lastInboundNotifyAt,
        qr: null,
        hasSavedSession: this.hasSavedSession(doctorId),
        retryCount,
        maxRetries: 5,
      };
    }

    return {
      status: 'DISCONNECTED',
      healthState,
      connectionStable: false,
      inboundHealthy: false,
      lastInboundNotifyAt,
      qr: null,
      hasSavedSession: this.hasSavedSession(doctorId),
      retryCount: 0,
      maxRetries: 5,
    };
  }

  hasSavedSession(doctorId: string): boolean {
    try {
      const sessionDir = getDoctorSessionDir(doctorId);
      const credsPath = path.join(sessionDir, 'creds.json');
      if (!fs.existsSync(credsPath)) return false;
      const credsRaw = fs.readFileSync(credsPath, 'utf8');
      const parsed = JSON.parse(credsRaw);
      return Boolean(parsed?.registered || parsed?.me);
    } catch {
      return false;
    }
  }

  async logout(doctorId: string) {
    this.clearSession(doctorId, 'manual_logout');
  }

  // Helper to send outbound messages manually (from inbox or campaigns)
  async sendMessage(doctorId: string, phone: string, text: string, senderName: string = "Clinic AI") {
    if (this.isLocalMockMode()) {
      waLogInfo('LOCAL_MOCK_OUTBOUND_SUPPRESSED', {
        doctorId,
        phoneHash: redactPhoneHash(phone),
        contentLength: text.length,
        senderName,
      });
      return { key: { id: `mock_${Date.now()}` }, mock: true };
    }
    // L2: Explicit owner-active check before attempting outbound WhatsApp send
    if (!this.isOwnerActive()) {
      const err = new Error("WhatsApp owner lock is not active on this process. Outbound send rejected.");
      waLogWarn('SEND_REJECTED_NOT_OWNER', { doctorId, phoneHash: redactPhoneHash(phone) });
      throw err;
    }
    const sock = this.sockets.get(doctorId);
    if (!sock || !this.activeConnections.has(doctorId)) {
      const err = new Error("WhatsApp is not connected or device is logged out. Please connect your device in WhatsApp Settings.");
      logSystemError(err, {
        path: 'whatsapp-manager:sendMessage',
        method: 'WA_SEND_FAILED',
        metadata: { doctorId, phoneHash: redactPhoneHash(phone) }
      });
      throw err;
    }
    
    const cleanPhone = this.normalizePhone(phone);
    if (!cleanPhone) throw new Error("Invalid patient phone number");

    let jid = `${cleanPhone}@s.whatsapp.net`;
    try {
      const results = await sock.onWhatsApp(cleanPhone);
      if (results && results.length > 0 && results[0]?.jid) {
        jid = results[0].jid;
      }
    } catch (e) {
      waLogWarn('ON_WHATSAPP_VERIFY_WARNING', { doctorId, phoneHash: redactPhoneHash(cleanPhone), err: redactErrorForLog(e) });
    }

    // 1. Anti-Ban Guard: Enforce 10s quiet warm-up period after connection opens
    if (this.isWarmingUp(doctorId)) {
      console.log(`[WhatsAppManager] Device for ${doctorId} is in 10s post-connect warm-up. Pausing outbound message briefly.`);
      await new Promise(res => setTimeout(res, 4000));
    }

    // 2. Anti-Ban Guard: Human jitter and pacing (minimum 3s between messages per doctor)
    const now = Date.now();
    const lastSent = this.lastMessageSentAt.get(doctorId) || 0;
    if (now - lastSent < 3000) {
      const jitter = Math.floor(Math.random() * 2000) + 1500; // 1.5s - 3.5s jitter
      await new Promise(res => setTimeout(res, jitter));
    }
    this.lastMessageSentAt.set(doctorId, Date.now());

    const dispatchRes = await this.sendViaOutboxOrDirect({
      sock,
      doctorId,
      recipientPhone: cleanPhone,
      recipientJid: jid,
      source: `api_send:${senderName}`,
      senderName,
      payload: { kind: 'text', text, linkPreview: null },
    });
    if (!dispatchRes) {
      const err = new Error("Failed to deliver message via WhatsApp. Please check WhatsApp connection status.");
      logSystemError(err, {
        path: 'whatsapp-manager:sendMessage',
        method: 'WA_SEND_FAILED',
        metadata: { doctorId, phoneHash: redactPhoneHash(cleanPhone) }
      });
      throw err;
    }

    // Activate Human Takeover window if a doctor or staff member sent this message manually
    if (senderName !== "AI Assistant" && senderName !== "Clinic AI") {
      this.recordHumanTakeover(doctorId, cleanPhone, 30);
    }

    const sentDate = dispatchRes.sentAt;

    // Ensure Conversation & ChatMessage are recorded in WhatsApp CRM
    let createdMessage: any = null;
    try {
      const last10Out = cleanPhone.slice(-10);
      let conversation = await prisma.conversation.findFirst({
        where: {
          doctorId,
          OR: [
            { patientPhone: cleanPhone },
            { patientPhone: last10Out },
            { patientPhone: { endsWith: last10Out } }
          ]
        }
      });

      if (!conversation) {
        const pt = await prisma.patient.findFirst({
          where: {
            doctorId,
            OR: [
              { phone: cleanPhone },
              { phone: `+${cleanPhone}` },
              { phone: { endsWith: cleanPhone.slice(-10) } }
            ]
          }
        });
        const ptName = pt ? `${pt.firstName} ${pt.lastName}`.trim() : `Patient +${cleanPhone}`;

        conversation = await prisma.conversation.create({
          data: {
            doctorId,
            patientPhone: cleanPhone,
            patientName: ptName,
            patientId: pt?.id || null,
            status: "OPEN",
            lastMessageAt: sentDate,
            createdAt: sentDate,
          }
        });
      } else {
        await prisma.conversation.update({
          where: { id: conversation.id },
          data: { lastMessageAt: sentDate, status: "OPEN" }
        });
      }

      createdMessage = await prisma.chatMessage.create({
        data: {
          conversationId: conversation.id,
          direction: "OUTGOING",
          messageType: "text",
          content: text,
          senderName,
          createdAt: sentDate,
          ...(isOutboxEnabled() && dispatchRes.waMessageId
            ? { waMessageId: dispatchRes.waMessageId, deliveryStatus: dispatchRes.queuedOnly ? 'PENDING' : 'SENT' }
            : {}),
        }
      });
    } catch (crmErr) {
      waLogWarn('OUTBOUND_CRM_RECORD_FAILED', { doctorId, phoneHash: redactPhoneHash(cleanPhone), err: redactErrorForLog(crmErr) });
    }

    return { cleanPhone, message: createdMessage };
  }

  async sendDocument(doctorId: string, phone: string, buffer: Buffer, fileName: string, caption?: string) {
    if (!this.isLocalMockMode() && !this.isOwnerActive()) {
      throw new Error("WhatsApp owner lock is not active on this process");
    }
    const sock = this.sockets.get(doctorId);
    if (!this.isLocalMockMode() && !isOutboxEnabled() && !sock) {
      throw new Error("WhatsApp not connected for this doctor");
    }

    const cleanPhone = this.normalizePhone(phone);
    const jid = `${cleanPhone}@s.whatsapp.net`;
    const res = await this.sendViaOutboxOrDirect({
      sock,
      doctorId,
      recipientPhone: cleanPhone,
      recipientJid: jid,
      source: 'document',
      payload: {
        kind: 'document',
        mimetype: 'application/pdf',
        fileName,
        caption,
      },
      ephemeralBuffer: buffer,
    });

    this.recordHumanTakeover(doctorId, cleanPhone, 30);
    return { cleanPhone, sentDate: res.sentAt };
  }

  async sendImage(doctorId: string, phone: string, buffer: Buffer, caption?: string) {
    if (!this.isLocalMockMode() && !this.isOwnerActive()) {
      throw new Error("WhatsApp owner lock is not active on this process");
    }
    const sock = this.sockets.get(doctorId);
    if (!this.isLocalMockMode() && !isOutboxEnabled() && !sock) {
      throw new Error("WhatsApp not connected for this doctor");
    }

    const cleanPhone = this.normalizePhone(phone);
    const jid = `${cleanPhone}@s.whatsapp.net`;
    const res = await this.sendViaOutboxOrDirect({
      sock,
      doctorId,
      recipientPhone: cleanPhone,
      recipientJid: jid,
      source: 'image',
      payload: {
        kind: 'image',
        caption,
      },
      ephemeralBuffer: buffer,
    });

    this.recordHumanTakeover(doctorId, cleanPhone, 30);
    return { cleanPhone, sentDate: res.sentAt };
  }

  // Auto-connect all saved sessions on boot
  async autoConnectAll() {
    if (this.isLocalMockMode()) {
      waLogInfo('AUTO_CONNECT_SKIPPED_LOCAL_MOCK_MODE');
      return;
    }
    if (this.isShuttingDown || !this.ownerLock.isOwner()) {
      waLogWarn('AUTO_CONNECT_SKIPPED_NO_OWNER_LOCK');
      return;
    }
    const authDir = getAuthBaseDir();
    if (!fs.existsSync(authDir)) return;

    const dirs = fs.readdirSync(authDir, { withFileTypes: true });
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      const doctorId = dir.name;
      if (!ALLOWED_SESSION_ID_REGEX.test(doctorId)) continue;
      const pauseMarker = readPauseMarker(getDoctorSessionDir(doctorId));
      if (pauseMarker) {
        this.clinicHealthState.set(doctorId, pauseMarker.state);
        waLogWarn('AUTO_CONNECT_SKIPPED_PAUSED_MARKER', { doctorId, state: pauseMarker.state, statusCode: pauseMarker.statusCode });
        continue;
      }
      if (this.hasSavedSession(doctorId)) {
        if (!this.isConnected(doctorId) && !this.connectingDoctors.has(doctorId)) {
          waLogInfo('AUTO_CONNECTING_SAVED_SESSION', { doctorId });
          this.connect(doctorId).catch((e) => waLogError('AUTO_CONNECT_ERROR', { doctorId, err: redactErrorForLog(e) }));
        }
      }
    }
  }

  // Persistent 24/7 background watchdog — strictly respects terminal states, active retry timers & 60m cooldowns
  startWatchdog() {
    if (this.isLocalMockMode()) {
      waLogInfo('WATCHDOG_SKIPPED_LOCAL_MOCK_MODE');
      return;
    }
    if (this.watchdogTimer || this.isShuttingDown || !this.ownerLock.isOwner()) return;
    waLogInfo('WATCHDOG_STARTED');

    const runWatchdogSweep = async () => {
      if (this.isShuttingDown || !this.ownerLock.isOwner()) return;
      try {
        const authDir = getAuthBaseDir();
        if (!fs.existsSync(authDir)) return;

        const todayKey = new Date().toISOString().slice(0, 10);
        const dirs = fs.readdirSync(authDir, { withFileTypes: true });
        for (const dir of dirs) {
          if (!dir.isDirectory()) continue;
          const doctorId = dir.name;
          if (!ALLOWED_SESSION_ID_REGEX.test(doctorId)) continue;
          const pauseMarker = readPauseMarker(getDoctorSessionDir(doctorId));
          if (pauseMarker) {
            this.clinicHealthState.set(doctorId, pauseMarker.state);
            continue;
          }
          if (!this.hasSavedSession(doctorId)) continue;

          const state: ClinicConnectionHealthState =
            this.clinicHealthState.get(doctorId) ??
            (this.isConnected(doctorId) ? 'CONNECTED_HEALTHY' : 'DISCONNECTED');

          const probeRecord = this.dailyWatchdogProbes.get(doctorId);
          const dailyProbeCount = probeRecord && probeRecord.day === todayKey ? probeRecord.count : 0;

          const eligible = isWatchdogEligible({
            state,
            hasActiveRetryTimer: this.reconnectTimers.has(doctorId) || this.connectingDoctors.has(doctorId),
            retryExhaustedAt: this.retryExhaustedAt.get(doctorId) ?? null,
            dailyProbeCount,
          });

          if (!eligible) continue;

          if (state === 'RETRY_EXHAUSTED') {
            this.dailyWatchdogProbes.set(doctorId, { day: todayKey, count: dailyProbeCount + 1 });
            this.retryExhaustedAt.set(doctorId, Date.now());
          }

          waLogInfo('WATCHDOG_REVIVING_SESSION', { doctorId, previousState: state });
          this.connect(doctorId).catch((e) =>
            waLogError('WATCHDOG_REVIVE_FAILED', { doctorId, err: redactErrorForLog(e) })
          );
        }
      } catch (err) {
        waLogError('WATCHDOG_SWEEP_ERROR', { err: redactErrorForLog(err) });
      }
    };

    // Run every 30 seconds
    this.watchdogTimer = setInterval(runWatchdogSweep, 30000);
    if (this.watchdogTimer.unref) this.watchdogTimer.unref();
    // Initial sweep after 10 seconds
    this.watchdogStartupTimer = setTimeout(runWatchdogSweep, 10000);
    if (this.watchdogStartupTimer.unref) this.watchdogStartupTimer.unref();

    // Autonomous Background Automations Runner (24h/2h Reminders, 45-90m Review Surveys)
    const runAutonomousAutomations = async () => {
      if (this.isShuttingDown || !this.ownerLock.isOwner()) return;
      try {
        const { ReminderService } = await import("@/services/reminder.service");
        const reminderService = new ReminderService();
        await reminderService.sendAppointmentReminders().catch((e) => waLogError('AUTONOMOUS_REMINDERS_ERROR', { err: redactErrorForLog(e) }));

        const { ReviewDispatcherService } = await import("@/services/review-dispatcher.service");
        await ReviewDispatcherService.evaluateAppointments().catch((e) => waLogError('AUTONOMOUS_REVIEWS_ERROR', { err: redactErrorForLog(e) }));
      } catch (autoErr) {
        waLogError('AUTONOMOUS_AUTOMATIONS_ERROR', { err: redactErrorForLog(autoErr) });
      }
    };

    // Run automations every 3 minutes (180,000 ms)
    this.automationsTimer = setInterval(runAutonomousAutomations, 180000);
    if (this.automationsTimer.unref) this.automationsTimer.unref();
    // Initial automation sweep 15 seconds after server start
    this.automationsStartupTimer = setTimeout(runAutonomousAutomations, 15000);
    if (this.automationsStartupTimer.unref) this.automationsStartupTimer.unref();
  }

  // Helper to check if any sockets exist
  hasAnyConnection(): boolean {
    return this.sockets.size > 0;
  }
}

// Unconditional globalThis singleton in ALL environments (development AND production)
// so Next.js route bundles inside the same Node process share one WhatsAppManager instance.
// ZERO module-level side effects: server.ts calls whatsappManager.startOwnerProcess() once on boot.
declare global {
  // eslint-disable-next-line no-var
  var _whatsappManager: WhatsAppManager | undefined;
}

const manager = globalThis._whatsappManager ?? new WhatsAppManager();
globalThis._whatsappManager = manager;

export const whatsappManager = manager;

