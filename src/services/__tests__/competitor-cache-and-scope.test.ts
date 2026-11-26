import { describe, it, expect, vi, afterEach } from "vitest";
import {
  normalizeKeywordForCache,
  resolveGeographicScopeForKeyword,
  findMatchingCompetitorCache,
  extractCompetitorSnapshotList,
  CompetitorSnapshotEnvelope,
} from "@/lib/local-seo/competitor-cache";
import { GooglePlacesProvider } from "@/lib/google-providers/GooglePlacesProvider";
import { LocalSeoOpportunityService } from "@/services/local-seo-opportunity.service";

function makeSnapshot(
  gbpAccountId: string,
  keyword: string,
  scope: "local" | "city" | "nearby",
  competitorName: string,
  options?: {
    sourceType?: "keyword_ranking" | "sync_nearby";
    mode?: "ranking" | "nearby";
    isDefault?: boolean;
    ageHours?: number;
  }
) {
  const ageMs = (options?.ageHours ?? 1) * 60 * 60 * 1000;
  const date = new Date(Date.now() - ageMs);
  const envelope: CompetitorSnapshotEnvelope = {
    sourceType: options?.sourceType ?? "keyword_ranking",
    mode: options?.mode ?? "ranking",
    scope,
    keyword,
    normalizedKeyword: normalizeKeywordForCache(keyword),
    queryUsed: keyword,
    exactKeyword: keyword,
    isDefault: options?.isDefault ?? false,
    city: "Delhi",
    neighborhood: "Safdarjung Enclave",
    radiusMeters: scope === "local" ? 5000 : 30000,
    competitors: [
      { placeId: `place_${competitorName}`, name: competitorName, rank: 1, reviewCount: 120, rating: 4.9 },
      { placeId: "you_place", name: "Dr. Vinay Kumar Rai", rank: 4, reviewCount: 50, rating: 4.8, isYou: true },
    ],
  };
  return { gbpAccountId, date, json: envelope };
}

describe("GYREX Phase 2: Cache Isolation & Geographic Accuracy", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("isolates cache between Keyword A and Keyword B (Test 1 & 2: A -> B -> A)", () => {
    const snapA = makeSnapshot("acc_1", "Pediatrician near me", "local", "Clinic A");
    const snapB = makeSnapshot("acc_1", "Best Pediatrician in Delhi", "city", "Clinic B");
    const snapshots = [snapB, snapA]; // newest first

    // Query B must return Clinic B, never Clinic A
    const hitB = findMatchingCompetitorCache(snapshots, {
      gbpAccountId: "acc_1",
      mode: "ranking",
      scope: "city",
      normalizedKeyword: normalizeKeywordForCache("Best Pediatrician in Delhi"),
    });
    expect(hitB).not.toBeNull();
    expect(hitB?.envelope.competitors[0].name).toBe("Clinic B");
    expect(hitB?.envelope.queryUsed).toBe("Best Pediatrician in Delhi");
    expect(hitB?.envelope.exactKeyword).toBe("Best Pediatrician in Delhi");

    // Returning to Query A must return Clinic A, never Clinic B
    const hitA = findMatchingCompetitorCache(snapshots, {
      gbpAccountId: "acc_1",
      mode: "ranking",
      scope: "local",
      normalizedKeyword: normalizeKeywordForCache("Pediatrician near me"),
    });
    expect(hitA).not.toBeNull();
    expect(hitA?.envelope.competitors[0].name).toBe("Clinic A");
    expect(hitA?.envelope.queryUsed).toBe("Pediatrician near me");
  });

  it("isolates cache for the same keyword under different geographic scopes (Test 3)", () => {
    const localSnap = makeSnapshot("acc_1", "Best Pediatrician", "local", "Local Peer");
    const citySnap = makeSnapshot("acc_1", "Best Pediatrician", "city", "City Peer");
    const snapshots = [citySnap, localSnap];

    const localHit = findMatchingCompetitorCache(snapshots, {
      gbpAccountId: "acc_1",
      mode: "ranking",
      scope: "local",
      normalizedKeyword: "best pediatrician",
    });
    const cityHit = findMatchingCompetitorCache(snapshots, {
      gbpAccountId: "acc_1",
      mode: "ranking",
      scope: "city",
      normalizedKeyword: "best pediatrician",
    });

    expect(localHit?.envelope.competitors[0].name).toBe("Local Peer");
    expect(cityHit?.envelope.competitors[0].name).toBe("City Peer");
  });

  it("matches equivalent capitalization case-insensitively without mutating stored exactKeyword (Test 4 & 6)", () => {
    const snap = makeSnapshot("acc_1", "Pediatrician near me", "local", "Dr. Rajeev Seth");

    const hit = findMatchingCompetitorCache([snap], {
      gbpAccountId: "acc_1",
      mode: "ranking",
      scope: "local",
      normalizedKeyword: normalizeKeywordForCache("  pediatrician   NEAR me "),
    });

    expect(hit).not.toBeNull();
    expect(hit?.envelope.queryUsed).toBe("Pediatrician near me");
    expect(hit?.envelope.exactKeyword).toBe("Pediatrician near me");
  });

  it("ignores background sync (sourceType: 'sync_nearby') and unkeyed legacy arrays (Test 7 & 8)", () => {
    const syncSnap = makeSnapshot("acc_1", "Pediatrician", "nearby", "Nearby Directory Clinic", {
      sourceType: "sync_nearby",
      mode: "nearby",
    });
    const legacyArraySnap = {
      gbpAccountId: "acc_1",
      date: new Date(),
      json: [{ placeId: "legacy", name: "Legacy Clinic", rank: 1 }],
    };

    const hitForKeyword = findMatchingCompetitorCache([syncSnap, legacyArraySnap], {
      gbpAccountId: "acc_1",
      mode: "ranking",
      scope: "local",
      normalizedKeyword: "pediatrician near me",
    });
    const hitForDefault = findMatchingCompetitorCache([syncSnap, legacyArraySnap], {
      gbpAccountId: "acc_1",
      mode: "ranking",
      scope: "local",
      isDefaultQuery: true,
    });

    expect(hitForKeyword).toBeNull();
    expect(hitForDefault).toBeNull();
  });

  it("enforces GBP account ownership isolation on cache lookup (Test 9)", () => {
    const otherAccountSnap = makeSnapshot("acc_other", "Pediatrician near me", "local", "Other Clinic");

    const hit = findMatchingCompetitorCache([otherAccountSnap], {
      gbpAccountId: "acc_mine",
      mode: "ranking",
      scope: "local",
      normalizedKeyword: "pediatrician near me",
    });

    expect(hit).toBeNull();
  });

  it("resolves city vs local geographic bias accurately without modifying the keyword", () => {
    expect(resolveGeographicScopeForKeyword("Pediatrician near me", "Delhi", "Safdarjung Enclave")).toBe("local");
    expect(resolveGeographicScopeForKeyword("Best Pediatrician in Safdarjung Enclave", "Delhi", "Safdarjung Enclave")).toBe("local");
    expect(resolveGeographicScopeForKeyword("Best Pediatrician in Delhi", "Delhi", "Safdarjung Enclave")).toBe("city");
    expect(resolveGeographicScopeForKeyword("", "Delhi", "Safdarjung Enclave")).toBe("local");
  });

  it("preserves exact user-entered keyword in GooglePlacesProvider.searchTextCompetitors payload (Test 5)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ places: [] }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await GooglePlacesProvider.searchTextCompetitors(
      "Best Pediatrician in Delhi",
      28.5672,
      77.2001,
      "fake-key",
      30000,
      20
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.textQuery).toBe("Best Pediatrician in Delhi");
    expect(body.locationBias.circle.radius).toBe(30000);
  });

  it("remains 100% compatible with LocalSeoOpportunityService.evaluateCompetitorOpportunities", async () => {
    const envelopeSnap = makeSnapshot("acc_1", "Pediatrician near me", "local", "Dr. Rajeev Seth");
    expect(extractCompetitorSnapshotList(envelopeSnap.json)).toHaveLength(2);

    const opportunities = await LocalSeoOpportunityService.evaluateCompetitorOpportunities({
      doctorId: "doc_1",
      gbpAccountId: "acc_1",
      competitorSnapshot: envelopeSnap,
    });

    expect(opportunities.length).toBeGreaterThan(0);
    expect(opportunities[0].type).toBe("COMPETITOR_REVIEW_GAP");
    expect(opportunities[0].metadata?.competitorName).toBe("Dr. Rajeev Seth");
  });
});
