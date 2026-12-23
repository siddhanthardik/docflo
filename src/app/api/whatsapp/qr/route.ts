import { NextResponse } from "next/server";
import { getSessionData } from "@/lib/session";
import { whatsappManager } from "@/lib/whatsapp-manager";
import { prisma } from "@/lib/prisma";
import { waLogInfo, waLogError, redactErrorForLog } from "@/lib/whatsapp-log-redactor";
import QRCode from "qrcode";
import { entitlementGuard } from "@/lib/withEntitlements";

export async function GET(req: Request) {
  const { doctorId } = await getSessionData();
  if (!doctorId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const block = await entitlementGuard(doctorId, req, { module: "WHATSAPP_CRM" });
  if (block) return block;

  try {
    const url = new URL(req.url);
    const action = url.searchParams.get("action");

    // 1. If explicit connect requested via GET (NEVER clears persisted .wa_paused.json — explicit POST required to resume restricted/403 clinics)
    if (action === "connect") {
      whatsappManager.connect(doctorId).catch((e) => console.error("[WhatsApp QR] Explicit connect error:", e));
    }

    // 2. Query non-destructive state snapshot
    const state = whatsappManager.getConnectionStatus(doctorId);

    if (state.status === "CONNECTED") {
      return NextResponse.json({ status: "CONNECTED", qr: null, hasSavedSession: true }, { status: 200 });
    }

    if (state.status === "SCAN_QR" && state.qr) {
      const qrDataUrl = await QRCode.toDataURL(state.qr);
      return NextResponse.json(
        { status: "SCAN_QR", qr: qrDataUrl, hasSavedSession: false },
        { status: 200, headers: { "Cache-Control": "no-store, no-cache, must-revalidate" } }
      );
    }

    if (state.status === "CONNECTING") {
      return NextResponse.json({ 
        status: "CONNECTING", 
        hasSavedSession: state.hasSavedSession, 
        retryCount: state.retryCount,
        maxRetries: state.maxRetries,
        qr: null 
      }, { status: 200 });
    }

    // 3. If DISCONNECTED and this was an explicit connect request, wait a moment or let UI poll
    return NextResponse.json({ 
      status: "DISCONNECTED", 
      hasSavedSession: state.hasSavedSession, 
      retryCount: state.retryCount,
      maxRetries: state.maxRetries,
      qr: null 
    }, { status: 200 });
  } catch (error: any) {
    console.error("Error fetching QR:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const { doctorId } = await getSessionData();
  if (!doctorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const block = await entitlementGuard(doctorId, req, { module: "WHATSAPP_CRM" });
  if (block) return block;

  try {
    const body = await req.json().catch(() => ({} as Record<string, unknown>));
    const isExplicitOperatorResume = body?.action === "operator_resume";

    if (isExplicitOperatorResume) {
      const reason =
        typeof body?.reason === "string" && body.reason.trim().length > 0
          ? body.reason.trim().slice(0, 200)
          : "manual_operator_resume";

      await prisma.auditLog.create({
        data: {
          userId: doctorId,
          userType: "CLINIC",
          action: "WHATSAPP_OPERATOR_RESUME",
          details: {
            doctorId,
            reason,
            timestamp: new Date().toISOString(),
          },
          ipAddress: req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null,
          userAgent: req.headers.get("user-agent")?.slice(0, 200) || null,
        },
      });
      waLogInfo("API_OPERATOR_RESUME_REQUESTED", { doctorId });
    }

    // Correction C: Ordinary QR-generation POST requests MUST NOT clear persisted pause/bad-session markers.
    // Only an explicit authenticated & audited { action: "operator_resume" } request may clear failure markers.
    whatsappManager
      .connect(doctorId, { force: true, operatorResume: isExplicitOperatorResume })
      .catch((e) => {
        waLogError("QR_POST_CONNECT_ERROR", { doctorId, err: redactErrorForLog(e) });
      });

    const state = whatsappManager.getConnectionStatus(doctorId);
    return NextResponse.json({
      success: true,
      status: state.status,
      healthState: state.healthState,
      connectionStable: state.connectionStable,
      inboundHealthy: state.inboundHealthy,
      operatorResumed: isExplicitOperatorResume,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  const { doctorId } = await getSessionData();
  if (!doctorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const block = await entitlementGuard(doctorId, req, { module: "WHATSAPP_CRM" });
  if (block) return block;

  await whatsappManager.logout(doctorId);
  return NextResponse.json({ success: true });
}
