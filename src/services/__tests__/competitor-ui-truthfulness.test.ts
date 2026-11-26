import { describe, it, expect } from "vitest";
import {
  partitionCompetitorsForDisplay,
  resolveActiveCompetitorQuery,
  CompetitorPeerRow,
} from "@/lib/local-seo/competitor-grouping";

describe("GYREX Phase 3: UI Truthfulness & Competitor Simplification", () => {
  const sampleRows: CompetitorPeerRow[] = [
    { placeId: "hosp_1", name: "Max Multi-Specialty Hospital", rating: 4.7, reviewCount: 1500, rank: 1, isHospital: true, isPractitioner: false, profileType: "hospital" },
    { placeId: "doc_1", name: "Dr. Rajeev Seth", rating: 4.9, reviewCount: 789, rank: 2, isHospital: false, isPractitioner: true, profileType: "doctor" },
    { placeId: "hosp_2", name: "Wanshika Hospital", rating: 4.5, reviewCount: 291, rank: 3, isHospital: true, isPractitioner: false, profileType: "hospital" },
    { placeId: "doc_you", name: "Dr. Vinay Kumar Rai", rating: 4.8, reviewCount: 93, rank: 5, isYou: true, isHospital: false, isPractitioner: true, profileType: "doctor" },
    { placeId: "clinic_2", name: "Child Care Clinic", rating: 4.6, reviewCount: 40, rank: 7, isHospital: false, isPractitioner: false, profileType: "clinic" },
  ];

  it("displays exact active keyword consistently without appending locality or letting stale queryUsed override", () => {
    // Active user selection overrides stale queryUsed
    expect(
      resolveActiveCompetitorQuery("Best Pediatrician in Delhi", "Pediatrician in Safdarjung Enclave", "Pediatrician", "Safdarjung Enclave")
    ).toBe("Best Pediatrician in Delhi");

    // Exact custom keyword without locality is preserved verbatim
    expect(
      resolveActiveCompetitorQuery("Pediatrician near me", undefined, "Pediatrician", "Safdarjung Enclave")
    ).toBe("Pediatrician near me");

    // Empty selection uses queryUsed or default
    expect(
      resolveActiveCompetitorQuery("", "Pediatrician in Safdarjung Enclave", "Pediatrician", "Safdarjung Enclave")
    ).toBe("Pediatrician in Safdarjung Enclave");
  });

  it("separates Direct Specialty Peers from Institutional Visibility while preserving original Places rank", () => {
    const { directSpecialtyPeers, institutionalPeers } = partitionCompetitorsForDisplay(sampleRows);

    expect(directSpecialtyPeers.map((r) => r.placeId)).toEqual(["doc_1", "doc_you", "clinic_2"]);
    expect(institutionalPeers.map((r) => r.placeId)).toEqual(["hosp_1", "hosp_2"]);

    // Original Places API ranks must NOT be re-indexed
    expect(directSpecialtyPeers[0].rank).toBe(2);
    expect(directSpecialtyPeers[1].rank).toBe(5);
    expect(directSpecialtyPeers[2].rank).toBe(7);
    expect(institutionalPeers[0].rank).toBe(1);
    expect(institutionalPeers[1].rank).toBe(3);
  });

  it("calculates review-gap strictly from Direct Specialty Peers and ignores Institutional Visibility", () => {
    const withHospitals = partitionCompetitorsForDisplay(sampleRows);
    const withoutHospitals = partitionCompetitorsForDisplay(sampleRows.filter((r) => !r.isHospital));

    // Competitor ahead in Direct Specialty Peers is Dr. Rajeev Seth (789 reviews), NOT Wanshika Hospital (291) or Max Hospital (1500)
    expect(withHospitals.competitorAhead?.placeId).toBe("doc_1");
    expect(withHospitals.reviewsNeededToOvertake).toBe(789 - 93);

    // Removing/collapsing Institutional Visibility produces the exact same review-gap target
    expect(withoutHospitals.competitorAhead?.placeId).toBe(withHospitals.competitorAhead?.placeId);
    expect(withoutHospitals.reviewsNeededToOvertake).toBe(withHospitals.reviewsNeededToOvertake);
  });
});
