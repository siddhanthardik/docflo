export interface CompetitorPeerRow {
  placeId: string;
  name: string;
  rating: number;
  reviewCount: number;
  rank?: number;
  isYou?: boolean;
  isHospital?: boolean;
  isPractitioner?: boolean;
  profileType?: "doctor" | "hospital" | "clinic";
  [key: string]: any;
}

export interface PartitionedCompetitors<T extends CompetitorPeerRow> {
  directSpecialtyPeers: T[];
  institutionalPeers: T[];
  youRow: T | null;
  competitorAhead: T | null;
  reviewsNeededToOvertake: number;
}

/**
 * Separates competitors into:
 * - Direct Specialty Peers (doctors & specialty clinics + Your Clinic)
 * - Institutional Visibility (hospitals & multi-specialty networks)
 *
 * Preserves each competitor's original Places API rank without re-indexing,
 * and computes review-gap targets strictly from Direct Specialty Peers.
 */
export function partitionCompetitorsForDisplay<T extends CompetitorPeerRow>(
  rows: T[]
): PartitionedCompetitors<T> {
  const directSpecialtyPeers = rows.filter((r) => r.isYou || !r.isHospital);
  const institutionalPeers = rows.filter((r) => !r.isYou && Boolean(r.isHospital));

  const youIndex = directSpecialtyPeers.findIndex((r) => r.isYou);
  const youRow = youIndex !== -1 ? directSpecialtyPeers[youIndex] : null;
  const competitorAhead = youIndex > 0 ? directSpecialtyPeers[youIndex - 1] : null;
  const reviewsNeededToOvertake =
    competitorAhead && youRow
      ? Math.max(0, (competitorAhead.reviewCount || 0) - (youRow.reviewCount || 0))
      : 0;

  return {
    directSpecialtyPeers,
    institutionalPeers,
    youRow,
    competitorAhead,
    reviewsNeededToOvertake,
  };
}

/**
 * Resolves the canonical active query string for Competitor Insights.
 * Prioritizes the user's active selection so stale cached queryUsed never overrides it.
 */
export function resolveActiveCompetitorQuery(
  selectedKeyword: string,
  queryUsed: string | undefined,
  primaryCategory: string,
  safeNeighborhood: string | null
): string {
  const cleanSelected = (selectedKeyword || "").trim();
  if (cleanSelected) return cleanSelected;
  if (queryUsed && queryUsed.trim()) return queryUsed.trim();
  return safeNeighborhood
    ? `${primaryCategory} in ${safeNeighborhood}`
    : `${primaryCategory} near me`;
}
