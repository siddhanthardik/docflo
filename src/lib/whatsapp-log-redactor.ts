import crypto from 'crypto';

const LOG_SALT = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET || 'gyrex-wa-log-salt';

/**
 * Produces a stable, non-reversible 10-char salted hash for phone/JID correlation in logs
 * without exposing raw patient phone numbers (PHI).
 */
export function redactPhoneHash(rawPhoneOrJid?: string | null): string {
  if (!rawPhoneOrJid) return 'phone:none';
  const digits = String(rawPhoneOrJid).replace(/\D/g, '');
  const normalized = digits.length >= 10 ? digits.slice(-10) : digits || 'unknown';
  const hash = crypto
    .createHmac('sha256', LOG_SALT)
    .update(normalized)
    .digest('hex')
    .slice(0, 10);
  return `phone#${hash}`;
}

/**
 * Redacts phone numbers, JIDs, emails, and bearer/token strings from arbitrary log text.
 */
export function redactTextForLog(input?: string | null, maxLength = 240): string {
  if (!input) return '';
  let out = String(input)
    // Redact WhatsApp JIDs
    .replace(/\b\d{7,20}@(?:s\.whatsapp\.net|lid|g\.us|broadcast|newsletter)\b/gi, '[JID]')
    // Redact emails
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[EMAIL]')
    // Redact Bearer tokens / API keys / JWT-like strings
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[JWT]')
    // Redact 10-15 digit phone numbers (with optional +/spaces/dashes)
    .replace(/(?:\+?\d[\d\s-]{8,16}\d)/g, (match) => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 10 && digits.length <= 15 ? '[PHONE]' : match;
    });

  if (out.length > maxLength) {
    out = `${out.slice(0, maxLength)}...[truncated:${input.length}]`;
  }
  return out;
}

export interface RedactedErrorInfo {
  statusCode: number | null;
  errorName: string;
  errorMessage: string;
  payloadKeys: string[];
  payloadError?: string;
}

/**
 * Extracts diagnostic metadata from Baileys/Boom/Node errors while stripping any PHI or tokens.
 */
export function redactErrorForLog(err: unknown): RedactedErrorInfo {
  if (!err || typeof err !== 'object') {
    return {
      statusCode: null,
      errorName: typeof err,
      errorMessage: redactTextForLog(String(err ?? '')),
      payloadKeys: [],
    };
  }

  const anyErr = err as {
    name?: string;
    message?: string;
    output?: {
      statusCode?: number;
      payload?: Record<string, unknown>;
    };
    data?: Record<string, unknown>;
  };

  const statusCode =
    typeof anyErr.output?.statusCode === 'number' ? anyErr.output.statusCode : null;
  const payload = anyErr.output?.payload && typeof anyErr.output.payload === 'object'
    ? anyErr.output.payload
    : {};
  const payloadKeys = Object.keys(payload).slice(0, 12);
  const payloadError =
    typeof payload.error === 'string' ? redactTextForLog(payload.error, 80) : undefined;

  return {
    statusCode,
    errorName: anyErr.name || 'Error',
    errorMessage: redactTextForLog(anyErr.message || '', 200),
    payloadKeys,
    ...(payloadError ? { payloadError } : {}),
  };
}

export function waLogInfo(event: string, meta: Record<string, unknown> = {}): void {
  console.log(`[WhatsAppManager] ${event} ${JSON.stringify(meta)}`);
}

export function waLogWarn(event: string, meta: Record<string, unknown> = {}): void {
  console.warn(`[WhatsAppManager] ${event} ${JSON.stringify(meta)}`);
}

export function waLogError(event: string, meta: Record<string, unknown> = {}): void {
  console.error(`[WhatsAppManager] ${event} ${JSON.stringify(meta)}`);
}
