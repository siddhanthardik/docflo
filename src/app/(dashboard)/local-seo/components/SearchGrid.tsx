"use client";

import { useState, useMemo, useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { MapPin, RefreshCw, Clock, Info, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useLocalSeoModule } from "@/hooks/use-local-seo";
import { RankTrackerMap } from "./RankTrackerMap";

interface GridCell {
  row: number;
  col: number;
  lat: number;
  lng: number;
  rank: number;
  found: boolean;
}

export function SearchGrid() {
  const searchParams = useSearchParams();
  const urlKeyword = (searchParams.get("keyword") || "").trim();
  const [keywordInput, setKeywordInput] = useState<string>(urlKeyword);
  const [activeKeyword, setActiveKeyword] = useState<string>(urlKeyword);

  useEffect(() => {
    if (urlKeyword) {
      setActiveKeyword(urlKeyword);
      setKeywordInput(urlKeyword);
    }
  }, [urlKeyword]);
  const [gridRadiusStep, setGridRadiusStep] = useState<number>(1000); // 200m, 500m, 1km, 2km
  const [scannedGridData, setScannedGridData] = useState<any | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { data: overviewData } = useLocalSeoModule<any>('overview');
  const { data: keywordsData } = useLocalSeoModule<any>('keywords');

  const defaultCategory = (overviewData?.primaryCategory || "Pediatrician").trim();
  const defaultKeyword = `${defaultCategory} near me`;
  const effectiveKeyword = activeKeyword || defaultKeyword;

  const { data: serverGridData, isLoading, refetch } = useLocalSeoModule<any>(
    'search-grid', 
    { keyword: effectiveKeyword, radiusStep: String(gridRadiusStep) }
  );

  // Use freshly scanned grid data ONLY if it matches BOTH effective keyword AND active radius step
  const gridData = useMemo(() => {
    if (
      scannedGridData &&
      (scannedGridData.keyword || scannedGridData.exactKeyword)?.toLowerCase() === effectiveKeyword.toLowerCase() &&
      Number(scannedGridData.spacingMeters) === gridRadiusStep
    ) {
      return scannedGridData;
    }
    return serverGridData;
  }, [scannedGridData, serverGridData, effectiveKeyword, gridRadiusStep]);

  // Dynamic Keyword Pill Generator with Strict Case-Insensitive Deduplication
  const dynamicSuggestedKeywords = useMemo(() => {
    const list: string[] = [];
    const seen = new Set<string>();

    const addWord = (w?: any) => {
      if (!w || typeof w !== "string") return;
      const clean = w.trim();
      const lower = clean.toLowerCase();
      if (clean && !seen.has(lower)) {
        seen.add(lower);
        list.push(clean);
      }
    };

    // 1. High-intent local query by default (e.g. "Pediatrician near me")
    addWord(defaultKeyword);

    // 2. City-based variation (e.g. "best pediatrician in south delhi" or "best pediatrician in delhi")
    const safeCity = overviewData?.city || "Delhi";
    addWord(`best ${defaultCategory.toLowerCase()} in ${safeCity.toLowerCase()}`);

    // 3. Historical search terms observed from GBP
    if (keywordsData?.searchKeywordsCounts && Array.isArray(keywordsData.searchKeywordsCounts)) {
      keywordsData.searchKeywordsCounts.forEach((kw: any) => {
        const word = typeof kw === "string" ? kw : kw.searchKeyword;
        addWord(word);
      });
    }

    // 4. Primary category alone
    addWord(defaultCategory);

    return list.slice(0, 8);
  }, [defaultKeyword, defaultCategory, overviewData?.city, keywordsData?.searchKeywordsCounts]);

  const handleScanKeyword = async (targetKw: string) => {
    setRefreshing(true);
    setError(null);
    try {
      const res = await fetch('/api/local-seo/search-grid', { 
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ keyword: targetKw, radiusStep: gridRadiusStep })
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error || "Failed to generate grid");
      } else if (json.data) {
        setScannedGridData(json.data);
        await refetch();
      }
    } catch (e: any) {
      setError("Network error. Please try again.");
    } finally {
      setRefreshing(false);
    }
  };

  const handleSelectPill = async (kw: string) => {
    const term = kw.trim();
    if (!term) return;
    setKeywordInput(term);
    setActiveKeyword(term);
    setError(null);

    // Check if we already have this in cache via GET first
    setRefreshing(true);
    try {
      const checkRes = await fetch(`/api/local-seo/search-grid?keyword=${encodeURIComponent(term)}&radiusStep=${gridRadiusStep}`, { 
        cache: "no-store",
        headers: { "Cache-Control": "no-cache" }
      });
      const checkJson = await checkRes.json();
      if (checkRes.ok && checkJson.data?.grid && Array.isArray(checkJson.data.grid) && checkJson.data.grid.length > 0 && !checkJson.requiresRefresh) {
        // Cache hit: immediately display grid
        setScannedGridData(checkJson.data);
        setRefreshing(false);
        return;
      }
      // Cache miss: run live scan
      await handleScanKeyword(term);
    } catch {
      await handleScanKeyword(term);
    }
  };

  const handleRefresh = async () => {
    await handleScanKeyword(effectiveKeyword);
  };

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (keywordInput.trim()) {
      handleSelectPill(keywordInput.trim());
    }
  };

  if (isLoading && !gridData) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-24 w-full rounded-2xl" />
        <Skeleton className="h-96 w-full rounded-2xl" />
      </div>
    );
  }

  const grid: GridCell[] = gridData?.grid || [];
  const businessName = gridData?.businessName || overviewData?.businessName || "Your Clinic";
  const cached = gridData?.cached;
  const cacheAge = gridData?.cacheAge || 0;
  const requiresRefresh = !gridData || gridData.requiresRefresh;

  const activeDisplayQuery = activeKeyword || gridData?.exactKeyword || gridData?.keyword || defaultKeyword;

  return (
    <div className="space-y-6">
      {/* ── CARD 1: LOCAL RANK TRACKER HEADER & CONTROLS ── */}
      <div className="bg-white rounded-2xl border border-gray-100 p-6 shadow-sm">
        {/* Header & Controls Row */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5">
              <h2 className="text-lg font-bold text-gray-900 tracking-tight">
                Local Rank Tracker
              </h2>
              <span className="text-[11px] font-semibold bg-indigo-50 text-indigo-700 px-2.5 py-0.5 rounded-full border border-indigo-100/70">
                5×5 Observed Places Grid
              </span>
            </div>
            <p className="text-xs text-gray-400 mt-1">
              Observed Google Places API positions across 25 coordinate points around your clinic
            </p>
            {cached && cacheAge < 99 && (
              <div className="flex items-center gap-1.5 mt-1 text-[11px] text-gray-400">
                <Clock className="w-3 h-3" />
                <span>Scanned {cacheAge}h ago · Refreshes every 24h</span>
              </div>
            )}
          </div>

          {/* Controls: Radius Segmented Control + Refresh Grid Button */}
          <div className="flex flex-wrap items-center gap-3">
            {/* Segmented Radius Selector */}
            <div className="flex items-center bg-gray-100/80 p-1 rounded-xl border border-gray-200/50" role="group" aria-label="Coverage Radius Selector">
              <span className="text-[10px] font-bold text-gray-400 uppercase tracking-wider px-2.5 hidden sm:inline">
                Radius
              </span>
              {[
                { label: "200m", val: 200 },
                { label: "500m", val: 500 },
                { label: "1km", val: 1000 },
                { label: "2km", val: 2000 },
              ].map((r) => (
                <button
                  key={r.val}
                  type="button"
                  aria-pressed={gridRadiusStep === r.val}
                  aria-label={`Select ${r.label} radius`}
                  onClick={() => setGridRadiusStep(r.val)}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer ${
                    gridRadiusStep === r.val
                      ? "bg-white text-indigo-700 shadow-xs border border-gray-200/60"
                      : "text-gray-500 hover:text-gray-900"
                  }`}
                >
                  {r.label}
                </button>
              ))}
            </div>

            <Button
              onClick={() => handleRefresh()}
              disabled={refreshing}
              size="sm"
              aria-label="Refresh Search Grid"
              className="bg-[#4F46E5] hover:bg-[#4338CA] text-white font-semibold shadow-xs h-9 px-4 rounded-xl text-xs flex items-center gap-1.5 transition-all cursor-pointer"
            >
              {refreshing ? (
                <><RefreshCw className="w-3.5 h-3.5 mr-1 animate-spin" />Scanning...</>
              ) : (
                <><RefreshCw className="w-3.5 h-3.5 mr-1" />Refresh Grid</>
              )}
            </Button>
          </div>
        </div>
      </div>

      {/* ── CARD 2: TRACK KEYWORD GRID & INTERACTIVE GOOGLE MAP ── */}
      <div className="bg-white rounded-2xl border border-gray-100 p-6 shadow-sm space-y-5">
        {/* Header Row */}
        <div className="flex items-center justify-between">
          <h3 className="text-base font-bold text-gray-900">Track Keyword Grid</h3>
          <span className="text-xs text-gray-400">
            Active Query: <strong className="text-indigo-600 font-semibold">&ldquo;{activeDisplayQuery}&rdquo;</strong>
          </span>
        </div>

        {/* Search Input Bar */}
        <form onSubmit={handleSearch} className="flex gap-2.5" role="search" aria-label="Search and track keyword">
          <div className="relative flex-1 flex items-center">
            <Search className="w-4 h-4 text-gray-400 absolute left-3.5 pointer-events-none" aria-hidden="true" />
            <input
              type="text"
              aria-label="Track Keyword Input"
              placeholder={`e.g. ${defaultCategory} near me, Best ${defaultCategory} in ${overviewData?.city || "Delhi"}...`}
              className="w-full h-10 pl-10 pr-4 rounded-xl border border-gray-200 bg-gray-50/50 text-sm text-gray-900 placeholder:text-gray-400 transition-all focus:outline-none focus:border-indigo-500 focus:bg-white focus:ring-2 focus:ring-indigo-500/20"
              value={keywordInput}
              onChange={(e) => setKeywordInput(e.target.value)}
            />
          </div>
          <Button
            type="submit"
            aria-label="Track Keyword"
            className="h-10 bg-[#4F46E5] hover:bg-[#4338CA] text-white font-semibold px-6 rounded-xl text-sm shadow-xs transition-colors cursor-pointer"
          >
            Track
          </Button>
        </form>

        {/* Target Keywords Chips */}
        {dynamicSuggestedKeywords.length > 0 && (
          <div className="space-y-2">
            <span className="text-xs font-normal text-gray-400">Target Keywords:</span>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Suggested target keywords">
              {dynamicSuggestedKeywords.map((kw, i) => {
                const isSelected = activeDisplayQuery.toLowerCase() === kw.toLowerCase();
                return (
                  <button
                    key={i}
                    type="button"
                    aria-pressed={isSelected}
                    aria-label={`Select keyword ${kw}`}
                    onClick={() => handleSelectPill(kw)}
                    className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs transition-all cursor-pointer border ${
                      isSelected
                        ? "bg-indigo-50 text-indigo-700 border-indigo-200 font-semibold shadow-2xs"
                        : "bg-gray-50/80 hover:bg-gray-100 text-gray-700 border-gray-200/80 font-medium"
                    }`}
                  >
                    <span className="text-amber-500 font-bold text-xs" aria-hidden="true">#</span>
                    <span>{kw}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {error && (
          <div className="bg-red-50 border border-red-100 rounded-xl p-3 text-xs text-red-700">
            {error}
          </div>
        )}

        {/* Empty / Scan Required State */}
        {requiresRefresh && !refreshing && grid.length === 0 && (
          <div className="border-2 border-dashed border-gray-200 rounded-2xl p-12 text-center bg-gray-50/40">
            <div className="w-12 h-12 bg-indigo-50 rounded-full flex items-center justify-center mx-auto mb-3">
              <MapPin className="w-6 h-6 text-indigo-500" />
            </div>
            <h4 className="text-base font-semibold text-gray-800 mb-1">
              Scan Required for {gridRadiusStep >= 1000 ? `${gridRadiusStep / 1000}km` : `${gridRadiusStep}m`} Grid
            </h4>
            <p className="text-xs text-gray-500 mb-5 max-w-md mx-auto">
              No cached snapshot exists for &ldquo;{activeDisplayQuery}&rdquo; at {gridRadiusStep}m spacing. Click below to scan 25 coordinates around your clinic and observe Google Places API positions.
            </p>
            <Button onClick={() => handleRefresh()} disabled={refreshing} className="bg-[#4F46E5] hover:bg-[#4338CA] rounded-xl font-semibold text-xs h-9 px-4 cursor-pointer">
              {refreshing ? <><RefreshCw className="w-3.5 h-3.5 mr-1.5 animate-spin" />Scanning...</> : `Scan ${gridRadiusStep >= 1000 ? `${gridRadiusStep / 1000}km` : `${gridRadiusStep}m`} Grid`}
            </Button>
          </div>
        )}

        {/* Map Header Info & Map Container */}
        {(grid.length > 0 || refreshing) && (
          <div className="space-y-3 pt-2">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 text-xs px-1">
              <div className="flex items-center gap-1.5 font-semibold text-gray-800">
                <MapPin className="w-3.5 h-3.5 text-[#4F46E5] shrink-0" />
                <span>Center: <strong className="text-gray-900">{businessName}</strong></span>
              </div>
              <div className="text-gray-400 text-[11px]">
                Coverage: {(gridRadiusStep * 2) / 1000}km radius ({gridRadiusStep}m node interval)
              </div>
            </div>

            {/* Interactive Leaflet Google Maps with Non-Destructive Loading Overlay */}
            <div className="relative rounded-2xl overflow-hidden border border-gray-200/80">
              <RankTrackerMap
                grid={grid}
                centerLat={gridData?.centerLat || overviewData?.lat}
                centerLng={gridData?.centerLng || overviewData?.lng}
                businessName={businessName}
                spacingMeters={gridRadiusStep}
                keyword={activeDisplayQuery}
              />

              {refreshing && (
                <div className="absolute inset-0 z-[1000] bg-white/70 backdrop-blur-[1px] flex flex-col items-center justify-center gap-3 transition-all">
                  <div className="p-3.5 bg-white shadow-lg rounded-2xl border border-gray-100 flex items-center gap-3">
                    <RefreshCw className="w-5 h-5 animate-spin text-indigo-600 shrink-0" />
                    <div className="text-left">
                      <p className="text-xs font-bold text-gray-900">Scanning 25 Grid Points</p>
                      <p className="text-[11px] text-gray-500">Observing Google Places rankings for &ldquo;{activeDisplayQuery}&rdquo;...</p>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Clean Accessible Map Legend */}
            <div className="flex flex-wrap items-center gap-4 text-xs text-gray-500 pt-1 px-1">
              <div className="flex items-center gap-1.5 font-medium">
                <span className="w-3 h-3 rounded-full bg-emerald-500 inline-block" />
                <span>Observed 1–3 (Top 3 Pack)</span>
              </div>
              <div className="flex items-center gap-1.5 font-medium">
                <span className="w-3 h-3 rounded-full bg-amber-500 inline-block" />
                <span>Observed 4–8 (Page 1)</span>
              </div>
              <div className="flex items-center gap-1.5 font-medium">
                <span className="w-3 h-3 rounded-full bg-indigo-500 inline-block" />
                <span>Observed 9–20</span>
              </div>
              <div className="flex items-center gap-1.5 font-medium">
                <span className="w-3 h-3 rounded-full bg-rose-500 inline-block" />
                <span>&gt;20 (Outside Top 20)</span>
              </div>
              <div className="flex items-center gap-1.5 font-medium">
                <span className="w-3 h-3 rounded-full bg-[#4F46E5] inline-block" />
                <span>Your Clinic</span>
              </div>
              {gridData?.solvData?.errorCount > 0 && (
                <div className="flex items-center gap-1.5 font-medium text-slate-600">
                  <span className="w-3 h-3 rounded-full bg-slate-500 inline-block" />
                  <span>API Error ({gridData.solvData.errorCount} excluded)</span>
                </div>
              )}
              <div className="flex items-center gap-1 ml-auto text-gray-400 text-[11px]">
                <Info className="w-3.5 h-3.5" />
                <span>Click any marker to inspect rank and distance</span>
              </div>
            </div>

            {/* Transparent Methodology & Scan Timestamp Notice */}
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 p-3 bg-gray-50/80 rounded-xl border border-gray-200/70 text-xs text-gray-500 mt-2">
              <div className="flex items-center gap-1.5 flex-wrap">
                <Info className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                <span>
                  <strong>Observed Google Places API Position</strong> · Exact Query: &ldquo;<strong className="text-gray-900">{gridData?.exactKeyword || activeDisplayQuery}</strong>&rdquo;
                  {gridData?.scanTimestamp && ` · Scanned on ${new Date(gridData.scanTimestamp).toLocaleDateString()} at ${new Date(gridData.scanTimestamp).toLocaleTimeString()}`}
                </span>
              </div>
              <span className="text-[11px] text-gray-400">
                Grid positions reflect Places API observations around each coordinate
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
