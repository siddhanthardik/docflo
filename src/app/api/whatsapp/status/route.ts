import { NextResponse } from "next/server";
import { whatsappManager } from "@/lib/whatsapp-manager";
import { getSessionData } from "@/lib/session";
import { entitlementGuard } from "@/lib/withEntitlements";

export async function GET(req: Request) {
  try {
    const { doctorId } = await getSessionData();
    if (!doctorId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const block = await entitlementGuard(doctorId, req, { module: "WHATSAPP_CRM" });
    if (block) return block;

    const status = whatsappManager.getConnectionStatus(doctorId);
    const isReady = whatsappManager.isOwnerActive() && status.status === "CONNECTED";
    return NextResponse.json({
      isReady,
      ownerActive: whatsappManager.isOwnerActive(),
      status: status.status,
      healthState: status.healthState,
      connectionStable: status.connectionStable,
      inboundHealthy: status.inboundHealthy,
      lastInboundNotifyAt: status.lastInboundNotifyAt,
      hasSavedSession: status.hasSavedSession,
      retryCount: status.retryCount,
      maxRetries: status.maxRetries,
    });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
