export type CompetitorScope = "local" | "city" | "nearby";
export type CompetitorMode = "ranking" | "nearby";

export interface CompetitorSnapshotEnvelope<T = any> {
  sourceType: "keyword_ranking" | "sync_nearby";
  mode: CompetitorMode;
  scope: CompetitorScope;
  keyword: string;
  normalizedKeyword: string;
  queryUsed: string;
  exactKeyword: string;
  isDefault?: boolean;
  city?: string | null;
  neighborhood?: string | null;
  radiusMeters?: number;
  competitors: T[];
}

/**
 * Normalizes a keyword strictly for cache-key comparison.
 * Never mutates the outbound search keyword sent to Google Places API.
 */
export function normalizeKeywordForCache(keyword?: string | null): string {
  if (!keyword || typeof keyword !== "string") return "";
  return keyword.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Determines whether a keyword targets a local neighborhood / "near me"
 * or a broader city-wide market, without altering the search query itself.
 */
export function resolveGeographicScopeForKeyword(
  keyword?: string | null,
  city?: string | null,
  neighborhood?: string | null
): "local" | "city" {
  const clean = (keyword || "").trim();
  if (!clean) return "local";

  const lower = clean.toLowerCase();

  // "near me" always anchors to the clinic's verified local coordinates
  if (/\bnear\s+me\b/i.test(lower)) {
    return "local";
  }

  // Explicit neighborhood match stays in local 5km bias
  const cleanNeighborhood = (neighborhood || "").trim().toLowerCase();
  if (cleanNeighborhood && lower.includes(cleanNeighborhood)) {
    return "local";
  }

  // Explicit city match (when neighborhood isn't targeted) widens to city bias (30km)
  const cleanCity = (city || "").trim().toLowerCase();
  if (cleanCity && lower.includes(cleanCity)) {
    return "city";
  }

  // Common Indian metro / city-level intent without neighborhood
  if (/\b(?:in|across|around)\s+(?:delhi|new\s+delhi|south\s+delhi|north\s+delhi|east\s+delhi|west\s+delhi|ncr|mumbai|bangalore|bengaluru|hyderabad|chennai|kolkata|pune|ahmedabad|jaipur|lucknow|patna|gurgaon|gurugram|noida)\b/i.test(lower)) {
    return "city";
  }

  return "local";
}

/**
 * Safely extracts the competitor array from either a structured envelope
 * or a legacy raw array snapshot.
 */
export function extractCompetitorSnapshotList(rawJson: any): any[] {
  if (!rawJson) return [];
  if (Array.isArray(rawJson)) return rawJson;
  if (typeof rawJson === "object" && Array.isArray(rawJson.competitors)) {
    return rawJson.competitors;
  }
  return [];
}

/**
 * Finds the newest valid keyword-ranking cache entry matching (gbpAccountId, normalizedKeyword, scope, mode).
 * Explicitly excludes background sync snapshots (sourceType: "sync_nearby") and unkeyed legacy arrays.
 */
export function findMatchingCompetitorCache(
  snapshots: Array<{ gbpAccountId?: string; date: Date | string; json: any }>,
  options: {
    gbpAccountId: string;
    mode: string;
    scope: string;
    normalizedKeyword?: string;
    isDefaultQuery?: boolean;
    maxAgeHours?: number;
    nowMs?: number;
  }
): { snapshot: { gbpAccountId?: string; date: Date | string; json: any }; envelope: CompetitorSnapshotEnvelope } | null {
  const maxAgeMs = (options.maxAgeHours ?? 24) * 60 * 60 * 1000;
  const nowMs = options.nowMs ?? Date.now();

  for (const snap of snapshots) {
    if (!snap || !snap.json) continue;
    if (snap.gbpAccountId && snap.gbpAccountId !== options.gbpAccountId) continue;

    const ageMs = nowMs - new Date(snap.date).getTime();
    if (isNaN(ageMs) || ageMs >= maxAgeMs) continue;

    const raw = snap.json;
    // Unkeyed legacy arrays cannot guarantee keyword/scope isolation; skip for cache hits
    if (Array.isArray(raw) || typeof raw !== "object") continue;

    // Never serve background Nearby sync dumps as keyword-ranking cache
    if (raw.sourceType === "sync_nearby") continue;
    if (raw.sourceType !== "keyword_ranking") continue;

    if (raw.mode !== options.mode || raw.scope !== options.scope) continue;
    if (!Array.isArray(raw.competitors) || raw.competitors.length === 0) continue;

    if (options.normalizedKeyword) {
      if (raw.normalizedKeyword === options.normalizedKeyword) {
        return { snapshot: snap, envelope: raw as CompetitorSnapshotEnvelope };
      }
    } else if (options.isDefaultQuery) {
      if (raw.isDefault === true) {
        return { snapshot: snap, envelope: raw as CompetitorSnapshotEnvelope };
      }
    }
  }

  return null;
}
