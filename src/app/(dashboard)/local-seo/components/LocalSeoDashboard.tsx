"use client";

import { useState, useEffect, useCallback } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useLocationContext } from "@/contexts/LocationContext";
import { useLocalSeoModule } from "@/hooks/use-local-seo";
import { formatLastSyncedLabel, isSyncStale, AUTO_SYNC_STALE_MS } from "@/lib/local-seo-sync-ui";
import { Skeleton } from "@/components/ui/skeleton";
import {
  TrendingUp, Zap, RefreshCw, Search,
  LayoutDashboard, Users, ShieldCheck,
  Sparkles, LayoutGrid, AlertTriangle
} from "lucide-react";
import { Button } from "@/components/ui/button";

import { OverviewTab } from "./OverviewTab";
import { ProfileHealth } from "./ProfileHealth";
import { CompetitorInsights } from "./CompetitorInsights";
import { AiSearchReadiness } from "./AiSearchReadiness";
import { SearchGrid } from "./SearchGrid";
import { RecommendationsList } from "./RecommendationsList";
import { LocalSeoErrorBoundary } from "./LocalSeoErrorBoundary";

type Tab = "overview" | "rank-tracker" | "competitors" | "profile-health" | "recommendations";

const TABS: { id: Tab; label: string; icon: React.ReactNode }[] = [
  { id: "overview", label: "Overview", icon: <LayoutDashboard className="w-4 h-4" /> },
  { id: "rank-tracker", label: "Rank Tracker", icon: <LayoutGrid className="w-4 h-4" /> },
  { id: "competitors", label: "Competitors", icon: <Users className="w-4 h-4" /> },
  { id: "profile-health", label: "Profile Health", icon: <ShieldCheck className="w-4 h-4" /> },
  { id: "recommendations", label: "Recommendations", icon: <Sparkles className="w-4 h-4" /> },
];

const VALID_TABS: Tab[] = ["overview", "rank-tracker", "competitors", "profile-health", "recommendations"];

// ── Main Dashboard ──────────────────────────────────────────────────────────
export function LocalSeoDashboard() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { connected, activeLocationId, isLoading: contextLoading } = useLocationContext();
  const [runningAnalysis, setRunningAnalysis] = useState(false);
  const [autoSyncing, setAutoSyncing] = useState(false);
  const [syncNeedsReconnect, setSyncNeedsReconnect] = useState(false);
  const urlTab = searchParams.get("tab") as Tab | null;
  const initialTab: Tab = urlTab && VALID_TABS.includes(urlTab) ? urlTab : "overview";
  const [activeTab, setActiveTab] = useState<Tab>(initialTab);

  useEffect(() => {
    const paramTab = searchParams.get("tab") as Tab | null;
    if (paramTab && VALID_TABS.includes(paramTab)) {
      setActiveTab(paramTab);
    }
  }, [searchParams]);

  const handleSelectTab = useCallback((tab: Tab) => {
    setActiveTab(tab);
    const params = new URLSearchParams(searchParams.toString());
    params.set("tab", tab);
    if (tab !== "rank-tracker") {
      params.delete("keyword");
      params.delete("view");
    }
    router.replace(`/local-seo?${params.toString()}`, { scroll: false });
  }, [router, searchParams]);

  const { data: overviewData, isLoading: overviewLoading, refetch: refetchOverview, lastUpdated } = useLocalSeoModule<any>("overview");
  const { data: visibilityScoreData } = useLocalSeoModule<any>("visibility-score");
  const { data: profileHealthData } = useLocalSeoModule<any>("profile-health");
  const { data: reputationData } = useLocalSeoModule<any>("reputation");
  const { data: performanceData } = useLocalSeoModule<any>("performance");
  const { data: keywordData } = useLocalSeoModule<any>("keywords");
  const { data: postData } = useLocalSeoModule<any>("posts");
  const { data: servicesData } = useLocalSeoModule<any>("services");

  const queryClient = useQueryClient();
  const loading = contextLoading || overviewLoading;

  useEffect(() => {
    if (typeof window !== "undefined" && sessionStorage.getItem("gyrex_sync_reconnect_required") === "1") {
      setSyncNeedsReconnect(true);
    }

    const handleSyncStart = () => {
      setAutoSyncing(true);
    };
    const handleSynced = (event: Event) => {
      setAutoSyncing(false);
      const detail = (event as CustomEvent)?.detail;
      if (detail?.code === "GBP_RECONNECT_REQUIRED") {
        setSyncNeedsReconnect(true);
        return;
      }
      if (detail?.success !== false) {
        setSyncNeedsReconnect(false);
        queryClient.invalidateQueries({ queryKey: ["local-seo"] });
      }
    };
    window.addEventListener("gyrex:gbp-sync-start", handleSyncStart);
    window.addEventListener("gyrex:gbp-synced", handleSynced);
    return () => {
      window.removeEventListener("gyrex:gbp-sync-start", handleSyncStart);
      window.removeEventListener("gyrex:gbp-synced", handleSynced);
    };
  }, [queryClient]);

  const runAnalysis = useCallback(async (force: boolean = true) => {
    if (!activeLocationId) return;
    setRunningAnalysis(true);
    try {
      const res = await fetch(`/api/local-seo/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        setSyncNeedsReconnect(false);
        if (typeof window !== "undefined") {
          sessionStorage.setItem("gyrex_last_auto_sync", Date.now().toString());
          sessionStorage.removeItem("gyrex_sync_reconnect_required");
        }
        await queryClient.invalidateQueries({ queryKey: ["local-seo"] });
      } else if (data?.code === "GBP_RECONNECT_REQUIRED") {
        setSyncNeedsReconnect(true);
        if (typeof window !== "undefined") {
          sessionStorage.setItem("gyrex_last_auto_sync", Date.now().toString());
          sessionStorage.setItem("gyrex_sync_reconnect_required", "1");
        }
      }
    } catch (e) {
      console.error(e);
    } finally {
      setRunningAnalysis(false);
    }
  }, [activeLocationId, queryClient]);

  // Auto-sync when dashboard data is stale and no recent auto-sync has run in this session
  useEffect(() => {
    if (!connected || !activeLocationId || overviewLoading || runningAnalysis || autoSyncing || syncNeedsReconnect) {
      return;
    }
    if (!isSyncStale(lastUpdated, AUTO_SYNC_STALE_MS)) {
      return;
    }
    if (typeof window !== "undefined") {
      const lastAutoSync = sessionStorage.getItem("gyrex_last_auto_sync");
      if (lastAutoSync && Date.now() - Number(lastAutoSync) <= AUTO_SYNC_STALE_MS) {
        return;
      }
    }
    void runAnalysis(false);
  }, [connected, activeLocationId, overviewLoading, lastUpdated, runningAnalysis, autoSyncing, syncNeedsReconnect, runAnalysis]);

  if (loading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-14 w-full rounded-xl" />
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <div className="lg:col-span-2 space-y-5">
            <Skeleton className="h-44 w-full rounded-2xl" />
            <Skeleton className="h-48 w-full rounded-2xl" />
          </div>
          <div className="space-y-5">
            <Skeleton className="h-28 w-full rounded-2xl" />
            <Skeleton className="h-24 w-full rounded-2xl" />
            <Skeleton className="h-20 w-full rounded-2xl" />
          </div>
        </div>
      </div>
    );
  }

  if (!connected) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] text-center">
        <div className="w-20 h-20 rounded-full bg-indigo-50 flex items-center justify-center mb-6">
          <TrendingUp className="h-10 w-10 text-indigo-400" />
        </div>
        <h2 className="text-2xl font-bold text-gray-900 mb-3">Google Local Search</h2>
        <p className="text-gray-500 mb-8 max-w-md mx-auto leading-relaxed">
          Connect your Google Business Profile to unlock real patient discovery metrics, actionable recommendations, and performance tracking.
        </p>
        <Button asChild size="lg" className="bg-[#4F46E5] hover:bg-[#4338CA]">
          <a href="/gbp">Connect Profile</a>
        </Button>
      </div>
    );
  }

  if (!activeLocationId) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] text-center">
        <div className="w-20 h-20 rounded-full bg-indigo-50 flex items-center justify-center mb-6">
          <Search className="h-10 w-10 text-indigo-400" />
        </div>
        <h2 className="text-2xl font-bold text-gray-900 mb-3">Select a Location</h2>
        <p className="text-gray-500 mb-8 max-w-md mx-auto leading-relaxed">
          Please select a location from the dropdown in the navigation bar to view its local search intelligence.
        </p>
      </div>
    );
  }

  if (!overviewData || !overviewData.businessName) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] text-center">
        <div className="w-20 h-20 rounded-full bg-indigo-50 flex items-center justify-center mb-6">
          <Search className="h-10 w-10 text-indigo-600" />
        </div>
        <h2 className="text-2xl font-bold text-gray-900 mb-4">Ready to analyze your Local SEO?</h2>
        <p className="text-gray-500 mb-8 max-w-lg mx-auto leading-relaxed">
          Our engine will sync your Google Business Profile data to generate a personalized action plan and performance dashboard.
        </p>
        <Button onClick={() => runAnalysis(true)} disabled={runningAnalysis} size="lg" className="bg-[#4F46E5] hover:bg-[#4338CA]">
          {runningAnalysis
            ? <><RefreshCw className="mr-2 h-5 w-5 animate-spin" />Syncing Data...</>
            : <><Zap className="mr-2 h-5 w-5" />Run First Analysis</>}
        </Button>
      </div>
    );
  }

  const lastSyncedStr = lastUpdated ? String(lastUpdated) : null;
  const isSyncing = runningAnalysis || autoSyncing;

  return (
    <div className="max-w-7xl mx-auto pb-16 space-y-6">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 tracking-tight">Local Presence</h1>
          <p className="text-xs sm:text-sm text-gray-500 mt-1">
            Your Google visibility, profile performance and patient discovery.
          </p>
          <p className="text-xs sm:text-sm text-gray-700 mt-1.5 flex items-center gap-2">
            <span className="font-semibold text-gray-900">{overviewData.businessName}</span>
            <span className="text-gray-300">|</span>
            <span className="text-gray-500">{overviewData.primaryCategory || "Medical Clinic"}</span>
          </p>
        </div>
        <div className="flex items-center gap-3">
          {isSyncing ? (
            <div className="inline-flex items-center gap-2 bg-indigo-50/90 text-indigo-700 px-3 py-1.5 rounded-full border border-indigo-100 text-xs font-medium">
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              <span>Syncing data...</span>
            </div>
          ) : syncNeedsReconnect ? (
            <a
              href="/gbp"
              className="inline-flex items-center gap-2 bg-amber-50/90 hover:bg-amber-100/80 text-amber-800 px-3 py-1.5 rounded-full border border-amber-200 text-xs font-medium transition-colors"
              title="Google Business Profile authorization expired. Click to reconnect."
            >
              <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
              <span>Sync paused · Reconnect Google</span>
            </a>
          ) : (
            <div className="inline-flex items-center gap-2 bg-emerald-50/90 text-emerald-700 px-3 py-1.5 rounded-full border border-emerald-100 text-xs font-medium">
              <span className="relative flex h-2 w-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
              </span>
              <span>{formatLastSyncedLabel(lastSyncedStr)}</span>
            </div>
          )}
          <Button
            onClick={() => runAnalysis(true)}
            disabled={isSyncing}
            className="bg-[#4F46E5] hover:bg-[#4338CA] text-white shadow-xs font-semibold px-4 py-2 rounded-xl text-xs flex items-center gap-2 transition-all cursor-pointer h-9"
          >
            {isSyncing
              ? <><RefreshCw className="w-3.5 h-3.5 animate-spin" />Syncing...</>
              : <><RefreshCw className="w-3.5 h-3.5" />Sync Data</>}
          </Button>
        </div>
      </div>

      {/* Tab Navigation Pill Bar */}
      <div className="flex items-center gap-2.5 overflow-x-auto pb-1 no-scrollbar">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => handleSelectTab(tab.id)}
            className={`
              inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-medium whitespace-nowrap transition-all cursor-pointer border
              ${activeTab === tab.id
                ? "bg-[#4F46E5] text-white border-transparent shadow-xs font-semibold"
                : "bg-white text-gray-600 hover:text-gray-900 hover:bg-gray-50/80 border-gray-200/80 shadow-2xs"
              }
            `}
          >
            {tab.icon}
            {tab.label}
          </button>
        ))}
      </div>

      {/* ── OVERVIEW TAB ── */}
      {activeTab === "overview" && (
        <LocalSeoErrorBoundary tabName="Overview">
          <OverviewTab
            overviewData={overviewData}
            visibilityScoreData={visibilityScoreData}
            profileHealthData={profileHealthData}
            reputationData={reputationData}
            performanceData={performanceData}
            keywordData={keywordData}
            postData={postData}
            servicesData={servicesData}
            onNavigateTab={(tab) => handleSelectTab(tab)}
          />
        </LocalSeoErrorBoundary>
      )}

      {/* ── RANK TRACKER TAB ── */}
      {activeTab === "rank-tracker" && (
        <LocalSeoErrorBoundary tabName="Rank Tracker">
          <div className="w-full">
            <SearchGrid />
          </div>
        </LocalSeoErrorBoundary>
      )}

      {/* ── COMPETITORS TAB ── */}
      {activeTab === "competitors" && (
        <LocalSeoErrorBoundary tabName="Competitors">
          <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
            <div className="p-4 sm:p-6 border-b border-gray-100 flex items-start sm:items-center justify-between flex-col sm:flex-row gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
                  <Users className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-lg font-bold text-gray-900 tracking-tight">Competitor Ranking & Intelligence</h2>
                  <p className="text-xs text-gray-400 mt-0.5">
                    {overviewData?.primaryCategory || "Healthcare Practice"} · Observed Google Places API Positioning
                  </p>
                </div>
              </div>
              <div className="text-xs text-gray-400 bg-gray-50/80 rounded-xl px-3 py-1.5 border border-gray-100 font-medium">
                Places Search Visibility
              </div>
            </div>
            <div className="p-4 sm:p-6">
              <CompetitorInsights />
            </div>
          </div>
        </LocalSeoErrorBoundary>
      )}

      {/* ── PROFILE HEALTH TAB ── */}
      {activeTab === "profile-health" && (
        <LocalSeoErrorBoundary tabName="Profile Health">
          <div className="space-y-6">
            <ProfileHealth />
            <AiSearchReadiness />
          </div>
        </LocalSeoErrorBoundary>
      )}

      {/* ── RECOMMENDATIONS TAB ── */}
      {activeTab === "recommendations" && (
        <LocalSeoErrorBoundary tabName="Recommendations">
          <RecommendationsList onNavigateTab={(tab) => handleSelectTab(tab)} />
        </LocalSeoErrorBoundary>
      )}
    </div>
  );
}
