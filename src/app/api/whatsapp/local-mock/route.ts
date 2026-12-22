import { NextResponse } from "next/server";
import { getSessionData } from "@/lib/session";
import { whatsappManager } from "@/lib/whatsapp-manager";
import {
  evaluateClinicalTriage,
  validateOutgoingAiResponse,
  SAFE_HUMAN_TAKEOVER_MINUTES,
} from "@/lib/medical-safety";
import type { ClinicConnectionHealthState } from "@/lib/whatsapp-disconnect-policy";

export const dynamic = "force-dynamic";

function isLocalMockEnabled(): boolean {
  return process.env.WA_LOCAL_MOCK_MODE === "true" && process.env.NODE_ENV !== "production";
}

export async function GET() {
  if (!isLocalMockEnabled()) {
    return NextResponse.json(
      { error: "Local mock endpoint is disabled outside WA_LOCAL_MOCK_MODE development." },
      { status: 403 }
    );
  }

  const { doctorId } = await getSessionData();
  if (!doctorId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const status = whatsappManager.getConnectionStatus(doctorId);
  const testPhone = "9999900001";
  return NextResponse.json({
    mockMode: true,
    doctorId,
    ownerActive: whatsappManager.isOwnerActive(),
    status,
    lockedHumanTakeoverActive: whatsappManager.isUnderLockedHumanTakeover(doctorId, testPhone),
  });
}

export async function POST(req: Request) {
  if (!isLocalMockEnabled()) {
    return NextResponse.json(
      { error: "Local mock endpoint is disabled outside WA_LOCAL_MOCK_MODE development." },
      { status: 403 }
    );
  }

  const { doctorId } = await getSessionData();
  if (!doctorId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await req.json();
  const action = body?.action;
  const testPhone = typeof body?.patientPhone === "string" && body.patientPhone.trim()
    ? body.patientPhone.trim()
    : "9999900001";

  if (action === "set_state") {
    const allowedStates: ClinicConnectionHealthState[] = [
      "CONNECTED_HEALTHY",
      "CONNECTING",
      "DISCONNECTED",
      "AUTHENTICATION_REQUIRED",
      "RETRYING",
      "RETRY_EXHAUSTED",
      "DEGRADED",
      "PAUSED_CONFLICT",
      "DISCONNECTED_MANUAL",
    ];
    const nextState = body?.state as ClinicConnectionHealthState;
    if (!allowedStates.includes(nextState)) {
      return NextResponse.json({ error: "Invalid connection health state" }, { status: 400 });
    }
    whatsappManager.setMockConnectionState(doctorId, nextState);
    return NextResponse.json({
      success: true,
      status: whatsappManager.getConnectionStatus(doctorId),
    });
  }

  if (action === "simulate_disconnect") {
    const statusCode = Number(body?.statusCode);
    const attemptNumber = Number(body?.attemptNumber || 1);
    const decision = whatsappManager.simulateMockDisconnect(doctorId, statusCode, attemptNumber);
    return NextResponse.json({
      success: true,
      decision,
      status: whatsappManager.getConnectionStatus(doctorId),
    });
  }

  if (action === "clear_takeover") {
    whatsappManager.clearLockedHumanTakeover(doctorId, testPhone);
    return NextResponse.json({
      success: true,
      lockedHumanTakeoverActive: false,
    });
  }

  if (action === "simulate_inbound") {
    const message = String(body?.message || "").trim();
    const mockAiReply = typeof body?.mockAiReply === "string" ? body.mockAiReply.trim() : "";
    if (!message) {
      return NextResponse.json({ error: "Message text is required" }, { status: 400 });
    }

    // 1. Check 4-hour Locked Safe Human Takeover first (cannot auto-unmute on booking keywords)
    if (whatsappManager.isUnderLockedHumanTakeover(doctorId, testPhone)) {
      return NextResponse.json({
        success: true,
        stage: "LOCKED_HUMAN_TAKEOVER_MUTED",
        lockedHumanTakeoverActive: true,
        reply: null,
        note: "AI Receptionist stayed muted because 4-hour Locked Safe Human Takeover is active (booking keywords cannot auto-unmute).",
      });
    }

    // 2. Run real Layer 1 Deterministic Clinical Triage
    const triage = evaluateClinicalTriage(message, "Dr. Local Test");
    if (triage.triggered) {
      if (triage.requireLockedHumanTakeover) {
        whatsappManager.recordLockedHumanTakeover(doctorId, testPhone, SAFE_HUMAN_TAKEOVER_MINUTES);
      }
      return NextResponse.json({
        success: true,
        stage: "LAYER_1_CLINICAL_TRIAGE",
        triage,
        lockedHumanTakeoverActive: whatsappManager.isUnderLockedHumanTakeover(doctorId, testPhone),
        reply: triage.responseMessage,
      });
    }

    // 3. Run real Layer 3 Post-Generation Safety Validator on simulated/draft AI reply
    const candidateReply =
      mockAiReply ||
      "Hello! Dr. Local Test is available tomorrow at 11:00 AM and 5:30 PM. Would you like me to book an appointment slot for you?";

    const postCheck = validateOutgoingAiResponse(candidateReply, message, "Dr. Local Test");
    if (!postCheck.safe && postCheck.replacementMessage) {
      if (postCheck.requireLockedHumanTakeover) {
        whatsappManager.recordLockedHumanTakeover(doctorId, testPhone, SAFE_HUMAN_TAKEOVER_MINUTES);
      }
      return NextResponse.json({
        success: true,
        stage: "LAYER_3_POST_GEN_INTERCEPT",
        violationReason: postCheck.violationReason,
        originalDraftBlocked: candidateReply,
        lockedHumanTakeoverActive: whatsappManager.isUnderLockedHumanTakeover(doctorId, testPhone),
        reply: postCheck.replacementMessage,
      });
    }

    return NextResponse.json({
      success: true,
      stage: "ROUTINE_AI_REPLY_ALLOWED",
      lockedHumanTakeoverActive: false,
      reply: candidateReply,
    });
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
