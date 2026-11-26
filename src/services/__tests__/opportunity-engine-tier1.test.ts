import { describe, expect, it, vi, beforeEach } from "vitest";

const { findManyRecsMock, updateRecMock, createRecMock, reviewCountMock } = vi.hoisted(() => ({
  findManyRecsMock: vi.fn(),
  updateRecMock: vi.fn(),
  createRecMock: vi.fn(),
  reviewCountMock: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    seoRecommendation: {
      findMany: findManyRecsMock,
      update: updateRecMock,
      create: createRecMock,
    },
    review: {
      count: reviewCountMock,
    },
  },
}));

import {
  LocalSeoOpportunityService,
  isCompatibleSpecialtyPeer,
} from "@/services/local-seo-opportunity.service";

describe("Local SEO Opportunity Engine — Tier 1 Fixes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("isCompatibleSpecialtyPeer", () => {
    it("excludes hospitals and unrelated medical specialties for a Pediatrician", () => {
      expect(
        isCompatibleSpecialtyPeer(
          { name: "Wanshika Hospital", isHospital: true, profileType: "hospital" },
          "Pediatrician"
        )
      ).toBe(false);

      expect(
        isCompatibleSpecialtyPeer(
          {
            name: "The Real Good Doctor - General Surgeon in Safdarjung Enclave, New Delhi | 24/7 Emergency, Bariatric Surgeries, Home Care",
            isHospital: false,
            profileType: "doctor",
          },
          "Pediatrician"
        )
      ).toBe(false);

      expect(
        isCompatibleSpecialtyPeer(
          { name: "Dr. Rajeev Seth", isHospital: false, profileType: "doctor" },
          "Pediatrician"
        )
      ).toBe(true);

      expect(
        isCompatibleSpecialtyPeer(
          { name: "Rainbow Child Care & Pediatrics", isHospital: false, profileType: "clinic" },
          "Pediatrician"
        )
      ).toBe(true);
    });
  });

  describe("evaluateCompetitorOpportunities", () => {
    it("ignores hospitals and incompatible specialties and computes gap for compatible peers only", async () => {
      const opps = await LocalSeoOpportunityService.evaluateCompetitorOpportunities({
        doctorId: "doc-1",
        gbpAccountId: "gbp-1",
        doctorSpecialty: "Pediatrician",
        competitorSnapshot: {
          json: {
            competitors: [
              { placeId: "you", name: "Dr. Vinay Kumar Rai", reviewCount: 90, isYou: true },
              {
                placeId: "surg-1",
                name: "The Real Good Doctor - General Surgeon in Safdarjung Enclave | Bariatric Surgeries",
                reviewCount: 169,
                isHospital: false,
                profileType: "doctor",
              },
              {
                placeId: "hosp-1",
                name: "Maanmati Hospital",
                reviewCount: 250,
                isHospital: true,
                profileType: "hospital",
              },
              {
                placeId: "ped-1",
                name: "Dr. Ritu Child Specialist & Pediatrician",
                reviewCount: 145,
                isHospital: false,
                profileType: "doctor",
              },
            ],
          },
        },
      });

      expect(opps).toHaveLength(1);
      expect(opps[0].entityKey).toBe("competitor:ped-1");
      expect(opps[0].metadata?.reviewGap).toBe(55);
    });
  });

  describe("reconcileOpportunities", () => {
    it("expires stale legacy PENDING rows so active opportunities respect the 6-card cap", async () => {
      const legacyRow = {
        id: "legacy-1",
        gbpAccountId: "gbp-1",
        category: "CONTENT",
        title: 'Publish a Google update about "Pediatrician"',
        description: "Plain text legacy recommendation",
        priority: "LOW",
        impact: "Maintains presence",
        status: "PENDING",
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      findManyRecsMock
        .mockResolvedValueOnce([legacyRow])
        .mockResolvedValueOnce([]);

      updateRecMock.mockResolvedValue({ ...legacyRow, status: "EXPIRED" });
      createRecMock.mockResolvedValue({ id: "v1-1", status: "PENDING" });

      const result = await LocalSeoOpportunityService.reconcileOpportunities(
        { doctorId: "doc-1", gbpAccountId: "gbp-1" },
        [
          {
            category: "CONTENT",
            type: "CONTENT_CADENCE",
            entityKey: "content:google-post-cadence",
            title: "Publish a Google Business Profile update",
            summary: "41 days since last post",
            evidence: {
              metric: "Days Since Last Google Post",
              observedValue: "41 days",
              context: "41 days ago",
            },
            opportunity: "41 days old",
            suggestedActions: [{ label: "Open Google Posts", actionType: "OPEN_POSTS", route: "/gbp/posts" }],
            priority: "HIGH",
          },
        ]
      );

      expect(updateRecMock).toHaveBeenCalledWith({
        where: { id: "legacy-1" },
        data: { status: "EXPIRED" },
      });
      expect(result.expiredCount).toBe(1);
      expect(result.createdCount).toBe(1);
    });
  });
});
