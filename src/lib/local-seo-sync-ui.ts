export const AUTO_SYNC_STALE_MS = 15 * 60 * 1000;

/**
 * Formats a sync timestamp into a truthful, human-readable "Last synced · ..." label.
 */
export function formatLastSyncedLabel(
  lastSyncedAt: string | Date | null | undefined,
  nowMs: number = Date.now()
): string {
  if (!lastSyncedAt) {
    return "Last synced · Never";
  }

  const parsed = lastSyncedAt instanceof Date ? lastSyncedAt : new Date(lastSyncedAt);
  const timeMs = parsed.getTime();
  if (!Number.isFinite(timeMs)) {
    return "Last synced · Never";
  }

  const diffMs = Math.max(0, nowMs - timeMs);
  const minutes = Math.floor(diffMs / 60_000);
  const hours = Math.floor(diffMs / 3_600_000);
  const days = Math.floor(diffMs / 86_400_000);

  if (minutes < 1) {
    return "Last synced · Just now";
  }
  if (hours < 1) {
    return `Last synced · ${minutes}m ago`;
  }
  if (days < 1) {
    return `Last synced · ${hours}h ago`;
  }
  if (days < 30) {
    return `Last synced · ${days}d ago`;
  }

  return `Last synced · ${parsed.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  })}`;
}

/**
 * Returns true when the last sync timestamp is missing, invalid, or older than staleMs.
 */
export function isSyncStale(
  lastSyncedAt: string | Date | null | undefined,
  staleMs: number = AUTO_SYNC_STALE_MS,
  nowMs: number = Date.now()
): boolean {
  if (!lastSyncedAt) return true;
  const timeMs = (lastSyncedAt instanceof Date ? lastSyncedAt : new Date(lastSyncedAt)).getTime();
  if (!Number.isFinite(timeMs)) return true;
  return nowMs - timeMs > staleMs;
}
