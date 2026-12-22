-- H5 Additive Migration: Durable WhatsApp Message Outbox & ChatMessage Deduplication/Delivery Status
-- Safe for existing tenants and existing NULL waMessageId rows (zero destructive operations).
-- DO NOT apply to production without separate owner approval and Phase G staging rehearsal.

-- 1. Create WhatsAppOutboxStatus enum
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'WhatsAppOutboxStatus') THEN
    CREATE TYPE "WhatsAppOutboxStatus" AS ENUM (
      'PENDING',
      'SENDING',
      'RETRY_WAIT',
      'SENT',
      'DELIVERY_UNCERTAIN',
      'FAILED',
      'CANCELLED'
    );
  END IF;
END$$;

-- 2. Additive nullable columns on chat_messages (existing rows remain untouched with NULL)
ALTER TABLE "chat_messages"
  ADD COLUMN IF NOT EXISTS "waMessageId" TEXT,
  ADD COLUMN IF NOT EXISTS "deliveryStatus" TEXT,
  ADD COLUMN IF NOT EXISTS "deliveredAt" TIMESTAMP(3);

-- Unique index on nullable waMessageId (PostgreSQL allows multiple NULLs for legacy rows)
CREATE UNIQUE INDEX IF NOT EXISTS "chat_messages_waMessageId_key"
  ON "chat_messages"("waMessageId");

CREATE INDEX IF NOT EXISTS "chat_messages_conversationId_deliveryStatus_idx"
  ON "chat_messages"("conversationId", "deliveryStatus");

-- 3. Create durable whatsapp_outbox table
CREATE TABLE IF NOT EXISTS "whatsapp_outbox" (
  "id" TEXT NOT NULL,
  "doctorId" TEXT NOT NULL,
  "conversationId" TEXT,
  "chatMessageId" TEXT,
  "idempotencyKey" TEXT NOT NULL,
  "recipientPhone" TEXT NOT NULL,
  "recipientJid" TEXT,
  "senderName" TEXT,
  "payload" JSONB NOT NULL,
  "status" "WhatsAppOutboxStatus" NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "maxAttempts" INTEGER NOT NULL DEFAULT 5,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "leaseUntil" TIMESTAMP(3),
  "ownerInstanceId" TEXT,
  "waMessageId" TEXT,
  "lastError" TEXT,
  "sentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "whatsapp_outbox_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_outbox_idempotencyKey_key"
  ON "whatsapp_outbox"("idempotencyKey");

CREATE INDEX IF NOT EXISTS "whatsapp_outbox_status_nextAttemptAt_idx"
  ON "whatsapp_outbox"("status", "nextAttemptAt");

CREATE INDEX IF NOT EXISTS "whatsapp_outbox_doctorId_status_nextAttemptAt_idx"
  ON "whatsapp_outbox"("doctorId", "status", "nextAttemptAt");

CREATE INDEX IF NOT EXISTS "whatsapp_outbox_doctorId_waMessageId_idx"
  ON "whatsapp_outbox"("doctorId", "waMessageId");

CREATE INDEX IF NOT EXISTS "whatsapp_outbox_status_leaseUntil_idx"
  ON "whatsapp_outbox"("status", "leaseUntil");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_outbox_doctorId_fkey'
  ) THEN
    ALTER TABLE "whatsapp_outbox"
      ADD CONSTRAINT "whatsapp_outbox_doctorId_fkey"
      FOREIGN KEY ("doctorId") REFERENCES "doctors"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END$$;
