import { describe, expect, it, vi, beforeEach } from "vitest";
import { formatLastSyncedLabel, isSyncStale, AUTO_SYNC_STALE_MS } from "@/lib/local-seo-sync-ui";

const { findFirstMock, getValidGbpAccessTokenMock } = vi.hoisted(() => ({
  findFirstMock: vi.fn(),
  getValidGbpAccessTokenMock: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    gbpAccount: {
      findFirst: findFirstMock,
      update: vi.fn(),
    },
  },
}));

vi.mock("@/lib/gbp-auth", () => ({
  getValidGbpAccessToken: getValidGbpAccessTokenMock,
}));

import { GoogleSyncEngine } from "@/services/sync-engine/GoogleSyncEngine";

describe("Local SEO Sync UI & Engine", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("formatLastSyncedLabel", () => {
    const now = new Date("2026-11-27T12:00:00.000Z").getTime();

    it("returns 'Last synced · Never' when timestamp is missing or invalid", () => {
      expect(formatLastSyncedLabel(null, now)).toBe("Last synced · Never");
      expect(formatLastSyncedLabel(undefined, now)).toBe("Last synced · Never");
      expect(formatLastSyncedLabel("not-a-date", now)).toBe("Last synced · Never");
    });

    it("formats sub-minute, minute, hour, day, and older timestamps without saying Connected", () => {
      expect(formatLastSyncedLabel(new Date(now - 20_000), now)).toBe("Last synced · Just now");
      expect(formatLastSyncedLabel(new Date(now - 7 * 60_000), now)).toBe("Last synced · 7m ago");
      expect(formatLastSyncedLabel(new Date(now - 5 * 3_600_000), now)).toBe("Last synced · 5h ago");
      expect(formatLastSyncedLabel(new Date(now - 3 * 86_400_000), now)).toBe("Last synced · 3d ago");

      const oldLabel = formatLastSyncedLabel(new Date(now - 120 * 86_400_000), now);
      expect(oldLabel).toMatch(/^Last synced · /);
      expect(oldLabel).not.toContain("Connected");
      expect(oldLabel).not.toContain("h ago");
    });
  });

  describe("isSyncStale", () => {
    const now = new Date("2026-11-27T12:00:00.000Z").getTime();

    it("detects stale or missing sync timestamps accurately", () => {
      expect(isSyncStale(null, AUTO_SYNC_STALE_MS, now)).toBe(true);
      expect(isSyncStale(new Date(now - 5 * 60_000), AUTO_SYNC_STALE_MS, now)).toBe(false);
      expect(isSyncStale(new Date(now - 20 * 60_000), AUTO_SYNC_STALE_MS, now)).toBe(true);
    });
  });

  describe("GoogleSyncEngine.syncAll", () => {
    it("skips sync when recently synced within 5 minutes and force is false", async () => {
      const recentSync = new Date(Date.now() - 60_000);
      findFirstMock.mockResolvedValueOnce({
        id: "gbp-1",
        doctorId: "doc-1",
        lastSyncAt: recentSync,
      });

      const result = await GoogleSyncEngine.syncAll("doc-1", { force: false });
      expect(result).toEqual({
        success: true,
        skipped: true,
        lastSyncAt: recentSync,
      });
      expect(getValidGbpAccessTokenMock).not.toHaveBeenCalled();
    });

    it("returns GBP_RECONNECT_REQUIRED instead of throwing when OAuth token refresh fails", async () => {
      const oldSync = new Date(Date.now() - 2 * 3_600_000);
      findFirstMock.mockResolvedValueOnce({
        id: "gbp-1",
        doctorId: "doc-1",
        lastSyncAt: oldSync,
      });
      getValidGbpAccessTokenMock.mockRejectedValueOnce(
        new Error("Failed to refresh Google Business Profile access token")
      );

      const result = await GoogleSyncEngine.syncAll("doc-1", { force: true });
      expect(result.success).toBe(false);
      expect(result.code).toBe("GBP_RECONNECT_REQUIRED");
      expect(result.lastSyncAt).toEqual(oldSync);
    });
  });
});
