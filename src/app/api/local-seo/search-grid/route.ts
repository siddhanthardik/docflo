import { NextResponse } from "next/server";
import { getSessionData } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { extractNeighborhood, unifiedGeoGrid, calculateCompositeRank, calculateSoLV, fetchPlaceDetails, resolveDoctorPlace } from "@/lib/audit/google-places";

const GRID_SIZE = 5;
const SPACING_METERS = 500;
const CACHE_HOURS = 24;

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const searchKeyword = url.searchParams.get("keyword") || "";
    const radiusStep = url.searchParams.get("radiusStep");
    const parsedSpacing = radiusStep ? parseInt(radiusStep, 10) : undefined;
    const spacingFilter = parsedSpacing && !isNaN(parsedSpacing) ? { spacingMeters: parsedSpacing } : {};

    const session = await getSessionData();
    if (!session) return new NextResponse("Unauthorized", { status: 401 });

    const account = await prisma.gbpAccount.findFirst({ where: { doctorId: session.doctorId } });
    if (!account) {
      return NextResponse.json({ error: "No GBP Account connected" }, { status: 400 });
    }

    // Get default high-intent keyword if no keyword provided
    let targetKeyword = (searchKeyword || "").trim();
    if (!targetKeyword) {
      const profileSnap = await prisma.profileSnapshot.findFirst({
        where: { gbpAccountId: account.id },
        orderBy: { date: "desc" },
      });
      const profileData = profileSnap?.json as any;
      const category = (profileData?.primaryCategory || "doctor").trim();
      targetKeyword = `${category} near me`;
    }

    // Return cached data if within 24h
    const cached = await prisma.searchGridSnapshot.findFirst({
      where: { 
        gbpAccountId: account.id,
        keyword: { equals: targetKeyword, mode: "insensitive" },
        ...spacingFilter,
      },
      orderBy: { date: "desc" },
    });

    if (cached) {
      const ageHours = (Date.now() - new Date(cached.date).getTime()) / 1000 / 3600;
      const gridArray = Array.isArray(cached.json) ? (cached.json as any[]) : [];
      const solvData = calculateSoLV(gridArray);
      const compositeData = calculateCompositeRank(gridArray, 21, 21);

      if (ageHours < CACHE_HOURS) {
        return NextResponse.json({
          data: {
            grid: cached.json,
            gridSize: cached.gridSize,
            centerLat: cached.centerLat,
            centerLng: cached.centerLng,
            spacingMeters: cached.spacingMeters,
            businessName: cached.businessName,
            keyword: cached.keyword,
            exactKeyword: cached.keyword,
            compositeData,
            solvData,
            cached: true,
            cacheAge: Math.round(ageHours),
            scanTimestamp: cached.date.toISOString(),
          },
          source: "Observed Google Places API Position",
          sourceDetails: {
            provider: "Google Places API (Coordinate Proximity)",
            isTrueMapsSerp: false,
            description: "Calculated from Google Places API coordinate observations around the clinic."
          },
          lastUpdated: cached.date,
        });
      }
    }

    const gridArray = cached && Array.isArray(cached.json) ? (cached.json as any[]) : [];
    const solvData = calculateSoLV(gridArray);

    return NextResponse.json({
      data: cached ? {
        grid: cached.json,
        gridSize: cached.gridSize,
        centerLat: cached.centerLat,
        centerLng: cached.centerLng,
        spacingMeters: cached.spacingMeters,
        businessName: cached.businessName,
        keyword: cached.keyword,
        exactKeyword: cached.keyword,
        solvData,
        cached: true,
        cacheAge: 99,
        scanTimestamp: cached.date.toISOString(),
      } : null,
      source: "Observed Google Places API Position",
      sourceDetails: {
        provider: "Google Places API (Coordinate Proximity)",
        isTrueMapsSerp: false,
        description: "Calculated from Google Places API coordinate observations around the clinic."
      },
      lastUpdated: cached?.date || null,
      requiresRefresh: true,
    });
  } catch (error: any) {
    console.error("Search Grid GET Error:", error);
    return new NextResponse("Internal Server Error", { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const session = await getSessionData();
    if (!session) return new NextResponse("Unauthorized", { status: 401 });

    const account = await prisma.gbpAccount.findFirst({ where: { doctorId: session.doctorId } });
    if (!account) {
      return NextResponse.json({ error: "No GBP Account connected" }, { status: 400 });
    }
    const apiKey = process.env.GOOGLE_PLACES_API_KEY || "";

    if (!apiKey) {
      return NextResponse.json({ error: "Google Places API key not configured" }, { status: 400 });
    }

    const body = await request.json().catch(() => ({}));
    
    // Get profile data for address/name
    const profileSnap = await prisma.profileSnapshot.findFirst({
      where: { gbpAccountId: account.id },
      orderBy: { date: "desc" },
    });
    const profileData = profileSnap?.json as any;
    const insights = (account.insightsData as any) || {};
    const doctor = await prisma.doctor.findUnique({
      where: { id: session.doctorId },
      select: { clinicName: true, name: true },
    });

    const gbpTitle = insights.name || profileData?.name || account.locationName || "";
    const doctorName = doctor?.name || "";
    const clinicFacilityName = doctor?.clinicName || "";
    const businessName = gbpTitle || doctorName || clinicFacilityName || "Clinic";
    const primaryCategory = (profileData?.primaryCategory || "doctor").trim();
    const defaultKeyword = `${primaryCategory} near me`;
    const searchKeyword = (body.keyword && typeof body.keyword === "string" && body.keyword.trim()) ? body.keyword.trim() : defaultKeyword;
    const address = insights.formattedAddress || profileData?.address || "";

    // Resolve and verify clinic Place ID consistently with Competitor Insights
    let verifiedPlaceId =
      profileData?.placeId ||
      insights?.placeId ||
      (account.locationId && !account.locationId.includes("/") ? account.locationId : "") ||
      "";
    let placeData = null;
    if (verifiedPlaceId) {
      placeData = await fetchPlaceDetails(verifiedPlaceId);
    }

    const fullAddress = placeData?.formattedAddress || address;

    // Geocode address to get center lat/lng using unified extractNeighborhood
    const extracted = await extractNeighborhood(fullAddress, apiKey);
    if (!extracted) {
      return NextResponse.json({ error: "Could not determine clinic neighborhood. Please ensure your GBP profile has a valid address." }, { status: 400 });
    }

    // Prioritize ground-truth GPS coordinates from verified Google Place / GBP
    let centerLat =
      (typeof placeData?.lat === "number" ? placeData.lat : null) ??
      (typeof insights.location?.latitude === "number" ? insights.location.latitude : null) ??
      profileData?.lat ??
      profileData?.location?.latitude;
    let centerLng =
      (typeof placeData?.lng === "number" ? placeData.lng : null) ??
      (typeof insights.location?.longitude === "number" ? insights.location.longitude : null) ??
      profileData?.lng ??
      profileData?.location?.longitude;

    const { searchPhrase } = extracted;

    // Resolve Place ID and GPS via Google Places if still missing
    if (!verifiedPlaceId || !centerLat || !centerLng) {
      let resolved = gbpTitle ? await resolveDoctorPlace(gbpTitle, fullAddress) : null;
      if (!resolved && doctorName && doctorName !== gbpTitle) {
        resolved = await resolveDoctorPlace(doctorName, fullAddress);
      }
      if (!resolved && clinicFacilityName && clinicFacilityName !== gbpTitle) {
        resolved = await resolveDoctorPlace(clinicFacilityName, fullAddress);
      }

      if (resolved) {
        if (!verifiedPlaceId) verifiedPlaceId = resolved.placeId;
        if ((!centerLat || !centerLng) && typeof resolved.lat === "number" && typeof resolved.lng === "number") {
          centerLat = resolved.lat;
          centerLng = resolved.lng;
        }
      }
    }

    // If GPS missing from profile, geocode the address
    if (!centerLat || !centerLng) {
      try {
        const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(fullAddress)}&key=${apiKey}`;
        const res = await fetch(url);
        const data = await res.json();
        if (data.results && data.results.length > 0) {
          const loc = data.results[0].geometry.location;
          centerLat = loc.lat;
          centerLng = loc.lng;
        }
      } catch (e) {}
    }

    // Hard fallback to extracted neighborhood centroid
    if (!centerLat || !centerLng) {
      centerLat = extracted.lat;
      centerLng = extracted.lng;
    }

    const requestSpacing = body.radiusStep ? parseInt(body.radiusStep, 10) : SPACING_METERS;
    const finalSpacing = isNaN(requestSpacing) ? SPACING_METERS : requestSpacing;

    // Run unified 25-point GeoGrid around the exact clinic GPS
    const gridData = await unifiedGeoGrid(
      searchKeyword,
      searchPhrase,
      centerLat,
      centerLng,
      businessName,
      apiKey,
      GRID_SIZE,
      finalSpacing,
      verifiedPlaceId || undefined
    );

    const compositeData = calculateCompositeRank(gridData.ranks, gridData.centroidRank, gridData.organicRank);
    const solvData = calculateSoLV(gridData.ranks);

    // Do not persist an all-error scan to DB or report misleading 0% visibility
    if (solvData.scanStatus === "all_error") {
      return NextResponse.json(
        {
          error: "All Google Places API grid requests failed. Existing cached snapshots were preserved.",
          data: {
            grid: gridData.ranks,
            solvData,
            keyword: searchKeyword,
            exactKeyword: searchKeyword,
            verifiedPlaceId: verifiedPlaceId || null,
          },
        },
        { status: 502 }
      );
    }

    // Save to DB
    await prisma.searchGridSnapshot.create({
      data: {
        gbpAccountId: account.id,
        locationId: account.locationId || "",
        date: new Date(),
        gridSize: GRID_SIZE,
        centerLat,
        centerLng,
        spacingMeters: finalSpacing,
        businessName,
        keyword: searchKeyword,
        json: gridData.ranks as any, // Array of { lat, lng, row, col, rank, found, status }
      },
    });

    const nowIso = new Date().toISOString();

    return NextResponse.json({
      data: {
        grid: gridData.ranks,
        compositeData,
        solvData,
        searchContext: searchPhrase,
        gridSize: GRID_SIZE,
        centerLat,
        centerLng,
        spacingMeters: finalSpacing,
        businessName,
        keyword: searchKeyword,
        exactKeyword: searchKeyword,
        verifiedPlaceId: verifiedPlaceId || null,
        scanTimestamp: nowIso,
        cached: false,
        cacheAge: 0,
      },
      source: "Observed Google Places API Position",
      sourceDetails: {
        provider: "Google Places API (Coordinate Proximity)",
        isTrueMapsSerp: false,
        description: "Calculated from Google Places API coordinate observations around the clinic."
      },
      lastUpdated: nowIso,
    });
  } catch (error: any) {
    console.error("Search Grid POST Error:", error);
    return NextResponse.json({ error: error.message || "Failed to generate search grid" }, { status: 500 });
  }
}
