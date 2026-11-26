export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse } from "next/server";
import { getSessionData } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { GooglePlacesProvider } from "@/lib/google-providers/GooglePlacesProvider";
import { GoogleNormalizer, NormalizedCompetitor } from "@/services/normalization/GoogleNormalizer";
import { fetchPlaceDetails, resolveDoctorPlace, extractNeighborhood } from "@/lib/audit/google-places";
import {
  normalizeKeywordForCache,
  findMatchingCompetitorCache,
  extractCompetitorSnapshotList,
  CompetitorSnapshotEnvelope,
} from "@/lib/local-seo/competitor-cache";

async function geocodeAddress(address: string, apiKey: string): Promise<{ lat: number; lng: number } | null> {
  if (!address.trim()) return null;
  try {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&key=${apiKey}`;
    const res = await fetch(url);
    const data = await res.json();
    if (data.results && data.results.length > 0) {
      const loc = data.results[0].geometry?.location;
      if (typeof loc?.lat === "number" && typeof loc?.lng === "number") {
        return { lat: loc.lat, lng: loc.lng };
      }
    }
  } catch (e) {
    console.warn("[Competitors] Geocoding failed:", e);
  }
  return null;
}

export async function GET(request: Request) {
  try {
    const session = await getSessionData();
    if (!session) return new NextResponse("Unauthorized", { status: 401 });

    const { searchParams } = new URL(request.url);
    const forceRefresh = searchParams.get("refresh") === "true" || searchParams.get("forceRefresh") === "true";
    const mode = searchParams.get("mode") || (searchParams.get("scope") === "nearby" ? "nearby" : "ranking");
    const customKeyword = searchParams.get("keyword")?.trim() || "";
    const scope = (searchParams.get("scope") || "local").toLowerCase() as "city" | "local" | "nearby";

    const account = await prisma.gbpAccount.findFirst({ where: { doctorId: session.doctorId } });
    if (!account) {
      return NextResponse.json({ error: "No GBP Account connected" }, { status: 400 });
    }
    const apiKey = process.env.GOOGLE_PLACES_API_KEY || process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY || "";

    // 1. Check keyword- and scope-isolated cache if not forcing refresh
    const normalizedCustomKeyword = customKeyword ? normalizeKeywordForCache(customKeyword) : "";
    const cutoff24h = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const recentSnapshots = await prisma.competitorSnapshot.findMany({
      where: {
        gbpAccountId: account.id,
        date: { gte: cutoff24h },
      },
      orderBy: { date: "desc" },
      take: 30,
    });

    if (!forceRefresh) {
      const cacheHit = findMatchingCompetitorCache(recentSnapshots, {
        gbpAccountId: account.id,
        mode,
        scope,
        normalizedKeyword: normalizedCustomKeyword || undefined,
        isDefaultQuery: !normalizedCustomKeyword,
      });

      if (cacheHit) {
        const { snapshot, envelope } = cacheHit;
        return NextResponse.json({
          data: envelope.competitors,
          source: "Observed Google Places API Position (Cached)",
          sourceDetails: "Positions reflect previously observed Google Places API coordinate results for this exact query and scope.",
          mode: envelope.mode,
          scope: envelope.scope,
          queryUsed: envelope.queryUsed,
          exactKeyword: envelope.exactKeyword,
          city: envelope.city ?? undefined,
          neighborhood: envelope.neighborhood ?? undefined,
          radiusMeters: envelope.mode === "nearby" ? (envelope.radiusMeters ?? 5000) : undefined,
          scanTimestamp: new Date(snapshot.date).toISOString(),
          lastUpdated: new Date(snapshot.date).toISOString(),
        });
      }
    }

    const latestSnapshot = recentSnapshots[0] || await prisma.competitorSnapshot.findFirst({
      where: { gbpAccountId: account.id },
      orderBy: { date: "desc" },
    });

    // Fallback to cache if no Google API key is configured
    if (!apiKey) {
      return NextResponse.json({
        data: extractCompetitorSnapshotList(latestSnapshot?.json),
        source: "Observed Google Places API Position (No API Key)",
        sourceDetails: "Positions reflect cached Google Places observations.",
        radiusMeters: 5000,
        scanTimestamp: latestSnapshot?.date?.toISOString() || null,
        lastUpdated: latestSnapshot?.date?.toISOString() || null,
      });
    }

    // 2. Resolve Clinic Profile & Verified Coordinates
    const profileSnap = await prisma.profileSnapshot.findFirst({
      where: { gbpAccountId: account.id },
      orderBy: { date: "desc" },
    });

    const profileData = (profileSnap?.json as any) || {};
    const insights = (account.insightsData as any) || {};
    const doctor = await prisma.doctor.findUnique({
      where: { id: session.doctorId },
      select: { specialty: true, clinicName: true, name: true, phone: true },
    });

    const gbpTitle = insights.name || profileData?.name || account.locationName || "";
    const doctorName = doctor?.name || "";
    const clinicFacilityName = doctor?.clinicName || "";
    const clinicName = gbpTitle || doctorName || clinicFacilityName || "Specialist Clinic";

    let verifiedPlaceId = (account.locationId && !account.locationId.includes("/")) ? account.locationId : "";
    let placeData = null;
    if (verifiedPlaceId) {
      placeData = await fetchPlaceDetails(verifiedPlaceId);
    }

    const fullAddress = placeData?.formattedAddress || insights.formattedAddress || profileData?.address || "";
    let lat: number | null = null;
    let lng: number | null = null;

    // Prioritize ground-truth GPS coordinates from Google
    if (typeof placeData?.lat === "number" && typeof placeData?.lng === "number") {
      lat = placeData.lat;
      lng = placeData.lng;
    } else if (typeof insights.location?.latitude === "number" && typeof insights.location?.longitude === "number") {
      lat = insights.location.latitude;
      lng = insights.location.longitude;
    } else if (typeof profileData?.lat === "number" && typeof profileData?.lng === "number") {
      lat = profileData.lat;
      lng = profileData.lng;
    } else if (typeof profileData?.location?.latitude === "number" && typeof profileData?.location?.longitude === "number") {
      lat = profileData.location.latitude;
      lng = profileData.location.longitude;
    }

    // Try resolving doctor place ID and GPS if still missing
    if (!verifiedPlaceId || !lat || !lng) {
      const candidateAddress = fullAddress || "";
      let resolved = gbpTitle ? await resolveDoctorPlace(gbpTitle, candidateAddress) : null;
      if (!resolved && doctorName && doctorName !== gbpTitle) {
        resolved = await resolveDoctorPlace(doctorName, candidateAddress);
      }
      if (!resolved && clinicFacilityName && clinicFacilityName !== gbpTitle) {
        resolved = await resolveDoctorPlace(clinicFacilityName, candidateAddress);
      }

      if (resolved) {
        verifiedPlaceId = resolved.placeId;
        if (typeof resolved.lat === "number" && typeof resolved.lng === "number") {
          lat = resolved.lat;
          lng = resolved.lng;
        }
      }
    }

    // Geocode physical address if coordinates remain missing
    if ((!lat || !lng) && fullAddress) {
      const geocoded = await geocodeAddress(fullAddress, apiKey);
      if (geocoded) {
        lat = geocoded.lat;
        lng = geocoded.lng;
      }
    }

    if (!lat || !lng) {
      const fallbackList = extractCompetitorSnapshotList(latestSnapshot?.json);
      if (fallbackList.length > 0) {
        return NextResponse.json({
          data: fallbackList,
          source: "Cached Local SEO Data (Location Verification Required)",
          radiusMeters: 5000,
          lastUpdated: latestSnapshot?.date?.toISOString() || null,
          warning: "Verified coordinates are missing from your Google Business Profile. Showing previously saved snapshot.",
        });
      }

      return NextResponse.json({
        error: "NO_COORDINATES",
        message: "Verified Google Business Profile coordinates are not available for your clinic. Please complete or verify your clinic address and location in Google Business Profile.",
        data: [],
      }, { status: 422 });
    }

    // Extract neighborhood and city context for search anchoring
    const extracted = await extractNeighborhood(fullAddress, apiKey);
    const safeCity = extracted?.city || "Delhi";
    const safeNeighborhood = extracted?.neighborhood || null;

    // 3. Resolve Healthcare Primary Category
    const primaryCategory = (
      placeData?.primaryTypeDisplayName ||
      placeData?.primaryType ||
      insights.primaryCategory ||
      profileData?.primaryCategory ||
      doctor?.specialty ||
      "Medical Clinic"
    );

    // 4. Fetch Competitors (Ranking mode or 5km Nearby Directory mode)
    let rawPlaces: any = null;
    const isNearbyMode = mode === "nearby";
    let queryToSearch = "";

    try {
      if (isNearbyMode) {
        rawPlaces = await GooglePlacesProvider.searchNearbyCompetitors(
          lat,
          lng,
          primaryCategory,
          apiKey,
          5000, // Exactly 5 km
          20
        );
      } else {
        // Keyword Ranking Mode:
        // PRESERVE exact keyword if user provided one. Do not strip city, locality, or words.
        if (customKeyword) {
          queryToSearch = customKeyword;
        } else {
          // Construct high-intent clinical search phrase based on scope
          if (scope === "local") {
            queryToSearch = safeNeighborhood
              ? `${primaryCategory} in ${safeNeighborhood}`
              : `${primaryCategory} near me`;
          } else {
            queryToSearch = safeCity
              ? `Best ${primaryCategory} in ${safeCity}`
              : `Best ${primaryCategory}`;
          }
        }

        // Location bias: 5km for local scope, 30km for city scope
        const biasRadius = scope === "local" ? 5000 : 30000;

        rawPlaces = await GooglePlacesProvider.searchTextCompetitors(
          queryToSearch,
          lat,
          lng,
          apiKey,
          biasRadius,
          20
        );
      }
    } catch (apiErr: any) {
      console.warn("[Competitors] Google Places API call failed:", apiErr.message);

      // Graceful fallback: return previously saved valid snapshot if refresh fails
      const fallbackList = extractCompetitorSnapshotList(latestSnapshot?.json);
      if (fallbackList.length > 0) {
        return NextResponse.json({
          data: fallbackList,
          source: "Cached Local SEO Data (Live refresh unavailable)",
          mode,
          radiusMeters: isNearbyMode ? 5000 : undefined,
          clinicCoordinates: { lat, lng },
          lastUpdated: latestSnapshot?.date?.toISOString() || null,
          warning: "Could not fetch fresh live data from Google Places. Displaying previously saved snapshot.",
        });
      }

      return NextResponse.json({
        error: "FETCH_FAILED",
        message: "Unable to retrieve competitors from Google Places API at this time.",
        data: [],
      }, { status: 502 });
    }

    // 5. Normalize results
    const normalizedCompetitors = GoogleNormalizer.normalizeCompetitors(
      rawPlaces,
      lat,
      lng,
      clinicName,
      verifiedPlaceId || undefined,
      {
        maxDistanceMeters: isNearbyMode ? 5000 : 0, // In ranking mode, do not discard distant competitors
        sortByDistance: isNearbyMode,              // In ranking mode, preserve observed Google Places search order
      }
    );

    // Also check doctor name or facility name matching to accurately tag isYou
    const candidateDoctorClean = doctorName.toLowerCase().replace(/[^a-z0-9]/g, "");
    const candidateClinicClean = clinicFacilityName.toLowerCase().replace(/[^a-z0-9]/g, "");
    const candidateGbpClean = gbpTitle.toLowerCase().replace(/[^a-z0-9]/g, "");

    for (const c of normalizedCompetitors) {
      if (c.isYou) continue;
      if (verifiedPlaceId && c.placeId && c.placeId === verifiedPlaceId) {
        c.isYou = true;
        continue;
      }
      const cNameClean = (c.name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      if (
        (candidateGbpClean.length > 5 && cNameClean.includes(candidateGbpClean)) ||
        (candidateDoctorClean.length > 5 && cNameClean.includes(candidateDoctorClean)) ||
        (candidateClinicClean.length > 5 && cNameClean.includes(candidateClinicClean))
      ) {
        c.isYou = true;
      }
    }

    const userRating = Number(insights.rating) || (typeof profileData?.rating === "number" ? profileData.rating : 4.9);
    const userReviews = Number(insights.user_ratings_total) || (typeof profileData?.reviewCount === "number" ? profileData.reviewCount : 0);

    // Determine clinic's observed rank in Google Places results (raw API order)
    const clinicMatch = normalizedCompetitors.find((c) => c.isYou);
    const inTop20 = Boolean(clinicMatch);
    const userRank = clinicMatch ? clinicMatch.rank : null;

    // 6. Ensure Clinic's own record (isYou: true) is preserved in the stored array for Opportunity Engine compatibility
    if (!inTop20) {
      normalizedCompetitors.push({
        id: "you",
        placeId: verifiedPlaceId || account.locationId || "you",
        name: clinicName,
        rating: userRating,
        reviewCount: userReviews,
        primaryCategory,
        category: primaryCategory,
        phone: insights.phoneNumbers?.primaryPhone || profileData?.phone || doctor?.phone || "",
        website: insights.websiteUri || profileData?.website || "",
        googleMapsUri: verifiedPlaceId
          ? `https://www.google.com/maps/place/?q=place_id:${verifiedPlaceId}`
          : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(clinicName)}`,
        formattedAddress: fullAddress || "",
        hasPhotos: true,
        isOpenNow: true,
        distanceMeters: 0,
        rank: 21, // Maintained for backward-compatibility with Opportunity Engine
        isYou: true,
        lat,
        lng,
        isHospital: Boolean(clinicFacilityName && !doctorName),
        isPractitioner: Boolean(doctorName),
        profileType: doctorName ? "doctor" : "clinic",
      });
    }

    // In ranking mode, filter out unrelated healthcare entities (dentists, pharmacies, diagnostic labs) unless isYou
    const filteredCompetitors = !isNearbyMode
      ? normalizedCompetitors.filter((c) => c.isYou || !c.specialtyMismatch)
      : normalizedCompetitors;

    // In ranking mode, sort by rank; in nearby mode, sorted by distance
    if (!isNearbyMode) {
      filteredCompetitors.sort((a, b) => a.rank - b.rank);
    }

    // 7. Strict Deduplication by Google Place ID and normalized clinic name
    const seenPlaceIds = new Set<string>();
    const seenNames = new Set<string>();
    let seenYou = false;

    const deduplicatedNormalized: NormalizedCompetitor[] = [];
    for (const item of filteredCompetitors) {
      const cleanKey = (item.name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const placeIdKey = item.placeId && item.placeId !== "you" ? item.placeId : "";

      if (item.isYou) {
        if (seenYou) continue;
        seenYou = true;
        if (placeIdKey) seenPlaceIds.add(placeIdKey);
        if (cleanKey) seenNames.add(cleanKey);
        deduplicatedNormalized.push(item);
        continue;
      }

      if (placeIdKey && seenPlaceIds.has(placeIdKey)) continue;
      if (cleanKey && seenNames.has(cleanKey)) continue;

      if (placeIdKey) seenPlaceIds.add(placeIdKey);
      if (cleanKey) seenNames.add(cleanKey);
      deduplicatedNormalized.push(item);
    }

    // Preserve original Google Places API positions without re-indexing after filtering or deduplication

    // 8. Cache result in database using structured envelope (preserves Opportunity Engine .competitors compatibility)
    const effectiveQuery = isNearbyMode ? primaryCategory : queryToSearch;
    const envelope: CompetitorSnapshotEnvelope<NormalizedCompetitor> = {
      sourceType: isNearbyMode ? "sync_nearby" : "keyword_ranking",
      mode: isNearbyMode ? "nearby" : "ranking",
      scope,
      keyword: effectiveQuery,
      normalizedKeyword: normalizeKeywordForCache(effectiveQuery),
      queryUsed: effectiveQuery,
      exactKeyword: effectiveQuery,
      isDefault: !customKeyword,
      city: safeCity,
      neighborhood: safeNeighborhood,
      radiusMeters: isNearbyMode ? 5000 : (scope === "local" ? 5000 : 30000),
      competitors: deduplicatedNormalized,
    };

    try {
      await prisma.competitorSnapshot.create({
        data: {
          gbpAccountId: account.id,
          locationId: account.locationId || "",
          date: new Date(),
          json: JSON.parse(JSON.stringify(envelope)),
        },
      });
    } catch (cacheErr) {
      console.warn("[Competitors] Snapshot cache write failed (non-critical):", cacheErr);
    }

    return NextResponse.json({
      data: deduplicatedNormalized,
      source: isNearbyMode
        ? "Observed Google Places API (5 km Radius)"
        : "Observed Google Places API Position",
      sourceDetails: "Rankings represent observed Google Places API positions around this coordinate. Consumer Google Maps and Google Search local-pack rankings may vary based on user location, personalization, and search intent.",
      mode,
      queryUsed: isNearbyMode ? undefined : queryToSearch,
      exactKeyword: isNearbyMode ? undefined : queryToSearch,
      userRank: isNearbyMode ? undefined : userRank,
      inTop20: isNearbyMode ? undefined : inTop20,
      scope,
      city: safeCity,
      neighborhood: safeNeighborhood,
      radiusMeters: isNearbyMode ? 5000 : undefined,
      clinicCoordinates: { lat, lng },
      scanTimestamp: new Date().toISOString(),
      lastUpdated: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error("Competitors API Error:", error);
    return new NextResponse("Internal Server Error", { status: 500 });
  }
}
