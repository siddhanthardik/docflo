import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { AIAgentsService } from "@/services/ai-agents.service";
import { verifyCronRequest } from "@/lib/cron-auth";
import { LocalSeoOpportunityService } from "@/services/local-seo-opportunity.service";

export async function GET(req: Request) {
  const unauth = verifyCronRequest(req);
  if (unauth) return unauth;
  try {
    console.log("[CRON] Starting Local SEO Copilot Agent...");
    
    const activeConfigs = await prisma.aIAgentConfig.findMany({
      where: { agentType: "LOCAL_SEO_COPILOT", enabled: true },
      include: {
        doctor: {
          include: {
            package: {
              include: {
                packageFeatures: {
                  include: { feature: true }
                }
              }
            }
          }
        }
      },
    });

    for (const config of activeConfigs) {
      const doctor = config.doctor;
      const pkgName = (doctor?.package?.name || "").toUpperCase();
      const isTrialActive = doctor?.subscriptionExpiry ? new Date(doctor.subscriptionExpiry) > new Date() : false;
      const isFeatureEnabled = (key: string) => {
        const feat = doctor?.package?.packageFeatures?.find(pf => pf.feature?.key === key);
        return feat?.isEnabled ?? false;
      };

      const hasAccess = isTrialActive || pkgName.includes("STARTER") || pkgName.includes("GROWTH") || pkgName.includes("PREMIUM") || pkgName.includes("AUTOPILOT") || pkgName.includes("TRIAL") || isFeatureEnabled("AI_SEO_COPILOT");
      if (!hasAccess) continue;

      const gbpAccount = await prisma.gbpAccount.findFirst({
        where: { doctorId: config.doctorId },
        orderBy: { updatedAt: "desc" },
      });

      if (!gbpAccount) continue;

      const evalContext = {
        doctorId: config.doctorId,
        gbpAccountId: gbpAccount.id,
        doctorSpecialty: doctor?.specialty ?? null,
      };
      const freshOpps = await LocalSeoOpportunityService.evaluateAll(evalContext);
      await LocalSeoOpportunityService.reconcileOpportunities(evalContext, freshOpps);

      console.log(`[Copilot Agent] Evaluated ${freshOpps.length} local growth opportunities for doctor ${config.doctorId}`);
    }

    return NextResponse.json({ success: true, message: "Google Maps & Local Growth Copilot CRON finished" });
  } catch (error: any) {
    console.error("[CRON] Ranking Engine error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
