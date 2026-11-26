import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSessionData } from "@/lib/session";
import { LocalSeoOpportunityService } from "@/services/local-seo-opportunity.service";

async function resolveGbpAccount(doctorId: string, locationId?: string | null) {
  if (locationId) {
    const matched = await prisma.gbpAccount.findFirst({
      where: {
        doctorId,
        OR: [
          { id: locationId },
          { locationId },
          { locationName: locationId },
        ],
      },
    });
    if (matched) return matched;
  }

  return prisma.gbpAccount.findFirst({
    where: { doctorId },
    orderBy: { updatedAt: "desc" },
  });
}

export async function GET(req: Request) {
  try {
    const session = await getSessionData();
    if (!session || !session.doctorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const url = new URL(req.url);
    const locationId = url.searchParams.get("locationId");

    const gbpAccount = await resolveGbpAccount(session.doctorId, locationId);

    if (!gbpAccount) {
      return NextResponse.json({ recommendations: [] });
    }

    let recommendations = await prisma.seoRecommendation.findMany({
      where: { gbpAccountId: gbpAccount.id },
      orderBy: [
        { status: 'desc' },
        { createdAt: 'desc' }
      ]
    });

    // Auto-reconcile if no recommendations exist yet, or if snapshots updated since last reconciliation
    let shouldReconcile = recommendations.length === 0;
    if (!shouldReconcile) {
      const latestRecUpdatedAt = Math.max(
        ...recommendations.map((r) => new Date(r.updatedAt).getTime()).filter(Number.isFinite)
      );
      const [latestGrid, latestComp, latestPost] = await Promise.all([
        prisma.searchGridSnapshot.findFirst({
          where: { gbpAccountId: gbpAccount.id },
          orderBy: { date: "desc" },
          select: { date: true },
        }),
        prisma.competitorSnapshot.findFirst({
          where: { gbpAccountId: gbpAccount.id },
          orderBy: { date: "desc" },
          select: { date: true },
        }),
        prisma.gbpPostSnapshot.findFirst({
          where: { gbpAccountId: gbpAccount.id },
          orderBy: { date: "desc" },
          select: { date: true },
        }),
      ]);
      const latestSnapMs = Math.max(
        latestGrid?.date ? new Date(latestGrid.date).getTime() : 0,
        latestComp?.date ? new Date(latestComp.date).getTime() : 0,
        latestPost?.date ? new Date(latestPost.date).getTime() : 0
      );
      if (latestSnapMs > latestRecUpdatedAt) {
        shouldReconcile = true;
      }
    }

    if (shouldReconcile) {
      const doctor = await prisma.doctor.findUnique({
        where: { id: session.doctorId },
        select: { specialty: true },
      });
      const evalContext = {
        doctorId: session.doctorId,
        gbpAccountId: gbpAccount.id,
        doctorSpecialty: doctor?.specialty ?? null,
      };
      const initialOpps = await LocalSeoOpportunityService.evaluateAll(evalContext);
      const result = await LocalSeoOpportunityService.reconcileOpportunities(evalContext, initialOpps);
      recommendations = result.allRecommendations;
    }

    return NextResponse.json({ recommendations });
  } catch (error) {
    console.error("GET /api/local-seo/recommendations error:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const session = await getSessionData();
    if (!session || !session.doctorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const doctorId = session.doctorId;

    const body = await req.json().catch(() => ({}));
    const { locationId } = body;

    const gbpAccount = await resolveGbpAccount(doctorId, locationId);

    if (!gbpAccount) {
      return NextResponse.json({ error: "No GBP Account found" }, { status: 404 });
    }

    const doctor = await prisma.doctor.findUnique({
      where: { id: doctorId },
      select: { specialty: true },
    });

    // Evaluate all growth opportunities across ranking, grid, competitors, reviews, and content
    const evalContext = {
      doctorId,
      gbpAccountId: gbpAccount.id,
      doctorSpecialty: doctor?.specialty ?? null,
    };
    const freshOpps = await LocalSeoOpportunityService.evaluateAll(evalContext);

    // Reconcile deterministically with existing database records
    const result = await LocalSeoOpportunityService.reconcileOpportunities(evalContext, freshOpps);

    return NextResponse.json({
      recommendations: result.allRecommendations,
      newTasksCount: result.createdCount,
    });
  } catch (error) {
    console.error("POST /api/local-seo/recommendations error:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
