import { useEffect } from "react"
import { useMap, useMapsLibrary } from "@vis.gl/react-google-maps"
import { useTripPlan, type LatLng, type Place } from "../../contexts/TripPlanContext"
import { INTEREST_TYPE_MAP } from "../../constants/categories"
import { decodePolyline, formatDriveTime } from "../../utils/routeUtils"

interface RoutePolylineProps {
  startLatLng: LatLng
  endLatLng: LatLng
  waypoints?: LatLng[]
  fetchPlaces?: boolean
}

// --- Helper types ---

interface ApiPlace {
  id: string
  displayName?: { text: string }
  formattedAddress?: string
  location?: { latitude: number; longitude: number }
  rating?: number
  userRatingCount?: number
  photos?: { name: string }[]
  types?: string[]
  primaryType?: string
  nationalPhoneNumber?: string
  editorialSummary?: { text: string }
  googleMapsUri?: string
  priceLevel?: string // e.g. "PRICE_LEVEL_MODERATE"
}

// --- Module-level caches (survive re-renders and step navigation; reset on page refresh) ---

interface RouteCacheEntry {
  path: LatLng[]
  totalMeters: number
  totalSeconds: number
}

const routeCache = new Map<string, RouteCacheEntry>()
const placesCache = new Map<string, ApiPlace[]>()

function routeCacheKey(start: LatLng, end: LatLng, waypoints?: LatLng[]): string {
  const wps = waypoints && waypoints.length > 0
    ? "|" + waypoints.map((wp) => `${wp.lat.toFixed(5)},${wp.lng.toFixed(5)}`).join(";")
    : ""
  return `${start.lat.toFixed(5)},${start.lng.toFixed(5)}→${end.lat.toFixed(5)},${end.lng.toFixed(5)}${wps}`
}

function placesCacheKey(
  midpoint: LatLng,
  types: string[],
  radiusMeters: number,
  rankPreference: string
): string {
  return [
    `${midpoint.lat.toFixed(4)},${midpoint.lng.toFixed(4)}`,
    [...types].sort().join(","),
    Math.round(radiusMeters),
    rankPreference,
  ].join("|")
}

// --- Pure helper functions ---

function haversineDistanceMiles(a: LatLng, b: LatLng): number {
  const R = 3958.8
  const dLat = (b.lat - a.lat) * Math.PI / 180
  const dLng = (b.lng - a.lng) * Math.PI / 180
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLng / 2) ** 2
  return R * 2 * Math.asin(Math.sqrt(h))
}

function sampleMidpoints(path: LatLng[], intervalMiles: number, maxPoints: number): LatLng[] {
  if (path.length < 2) return path.length === 1 ? [path[0]] : []
  const points: LatLng[] = []
  let accumulated = 0, nextSample = intervalMiles
  for (let i = 1; i < path.length; i++) {
    if (points.length >= maxPoints) break
    const segDist = haversineDistanceMiles(path[i - 1], path[i])
    const prev = accumulated
    accumulated += segDist
    while (nextSample <= accumulated && points.length < maxPoints) {
      const t = (nextSample - prev) / segDist
      points.push({
        lat: path[i - 1].lat + t * (path[i].lat - path[i - 1].lat),
        lng: path[i - 1].lng + t * (path[i].lng - path[i - 1].lng),
      })
      nextSample += intervalMiles
    }
  }
  if (points.length === 0) points.push(path[Math.floor(path.length / 2)])
  return points
}

// Places API (New) returns price as an enum string; Place.priceLevel uses 0 = unknown/free, 1–4
const PRICE_LEVEL_NUMBERS: Record<string, number> = {
  PRICE_LEVEL_INEXPENSIVE: 1,
  PRICE_LEVEL_MODERATE: 2,
  PRICE_LEVEL_EXPENSIVE: 3,
  PRICE_LEVEL_VERY_EXPENSIVE: 4,
}

// Highest price level allowed for a budget; 0 = no filter.
// Filtered client-side because searchNearby rejects the `priceLevels` request field.
function getBudgetMaxPriceLevel(budget: string): number {
  switch (budget) {
    case "0-50":    return 1
    case "50-100":  return 2
    case "100-200": return 3
    default:        return 0 // "200+" — no filter, show all
  }
}

async function fetchPlacesAtPoint(
  midpoint: LatLng,
  types: string[],
  apiKey: string,
  radiusMeters: number,
  rankPreference: string
): Promise<ApiPlace[]> {
  const key = placesCacheKey(midpoint, types, radiusMeters, rankPreference)
  if (placesCache.has(key)) return placesCache.get(key)!

  const body = {
    locationRestriction: {
      circle: {
        center: { latitude: midpoint.lat, longitude: midpoint.lng },
        radius: radiusMeters,
      },
    },
    includedTypes: types,
    maxResultCount: 20,
    rankPreference,
  }
  const res = await fetch("https://places.googleapis.com/v1/places:searchNearby", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": apiKey,
      "X-Goog-FieldMask":
        "places.id,places.displayName,places.formattedAddress,places.location," +
        "places.rating,places.userRatingCount,places.photos,places.types,places.primaryType," +
        "places.nationalPhoneNumber,places.editorialSummary,places.googleMapsUri,places.priceLevel",
    },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => null) as { error?: { message?: string } } | null
    console.warn(`Places searchNearby failed (${res.status}) for [${types.join(", ")}]: ${err?.error?.message ?? "unknown error"}`)
    return []
  }
  const data = await res.json() as { places?: ApiPlace[] }
  const places = data.places ?? []
  placesCache.set(key, places)
  return places
}

function toPlace(raw: ApiPlace, startLatLng: LatLng, apiKey: string): Place {
  const lat = raw.location?.latitude ?? 0
  const lng = raw.location?.longitude ?? 0
  const distMiles = haversineDistanceMiles(startLatLng, { lat, lng })
  return {
    id: raw.id,
    name: raw.displayName?.text ?? "Unknown Place",
    address: raw.formattedAddress ?? "",
    latLng: { lat, lng },
    rating: raw.rating ?? 0,
    totalRatings: raw.userRatingCount ?? 0,
    photoUrl: raw.photos?.[0]
      ? `https://places.googleapis.com/v1/${raw.photos[0].name}/media?maxHeightPx=400&maxWidthPx=400&key=${apiKey}`
      : null,
    types: raw.types ?? [],
    distanceFromStart: Math.round(distMiles * 10) / 10,
    driveTimeFromStart: formatDriveTime(distMiles / 55),
    phone: raw.nationalPhoneNumber ?? null,
    description: raw.editorialSummary?.text ?? null,
    mapsUrl: raw.googleMapsUri ?? null,
    priceLevel: PRICE_LEVEL_NUMBERS[raw.priceLevel ?? ""] ?? 0,
  }
}

// --- Component ---

export default function RoutePolyline({ startLatLng, endLatLng, waypoints, fetchPlaces = true }: RoutePolylineProps) {
  const map = useMap()
  const mapsLib = useMapsLibrary("maps")
  const coreLib = useMapsLibrary("core")
  const { state, dispatch } = useTripPlan()

  useEffect(() => {
    if (!map || !mapsLib || !coreLib) return

    let cancelled = false
    let polyline: google.maps.Polyline | null = null

    const run = async () => {
      const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY as string

      // --- Fetch route polyline (cached) ---
      const cacheKey = routeCacheKey(startLatLng, endLatLng, waypoints)
      let routeEntry = routeCache.get(cacheKey)

      if (!routeEntry) {
        const res = await fetch(
          "https://routes.googleapis.com/directions/v2:computeRoutes",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Goog-Api-Key": apiKey,
              "X-Goog-FieldMask": "routes.polyline,routes.legs",
            },
            body: JSON.stringify({
              origin: { location: { latLng: { latitude: startLatLng.lat, longitude: startLatLng.lng } } },
              destination: { location: { latLng: { latitude: endLatLng.lat, longitude: endLatLng.lng } } },
              ...(waypoints && waypoints.length > 0 && {
                intermediates: waypoints.map((wp) => ({
                  location: { latLng: { latitude: wp.lat, longitude: wp.lng } },
                })),
              }),
              travelMode: "DRIVE",
              polylineQuality: "HIGH_QUALITY",
            }),
          }
        )

        if (!res.ok || cancelled) return

        const data = await res.json() as {
          routes?: {
            polyline: { encodedPolyline: string }
            legs?: { distanceMeters?: number; duration?: string }[]
          }[]
        }
        if (cancelled || !data.routes?.[0]?.polyline?.encodedPolyline) return

        const route = data.routes[0]
        const totalMeters = route.legs?.reduce((sum, leg) => sum + (leg.distanceMeters ?? 0), 0) ?? 0
        const totalSeconds = route.legs?.reduce((sum, leg) => {
          return sum + parseInt((leg.duration ?? "0s").replace("s", ""), 10)
        }, 0) ?? 0

        routeEntry = { path: decodePolyline(route.polyline.encodedPolyline), totalMeters, totalSeconds }
        routeCache.set(cacheKey, routeEntry)
      }

      if (cancelled) return

      const { path, totalMeters, totalSeconds } = routeEntry
      if (totalMeters > 0) {
        dispatch({
          type: "SET_ROUTE_STATS",
          payload: {
            distanceMiles: Math.round(totalMeters * 0.000621371 * 10) / 10,
            driveTime: formatDriveTime(totalSeconds / 3600),
          },
        })
      }

      // --- Draw polyline ---
      polyline = new mapsLib.Polyline({
        path,
        strokeColor: "#1a6b6b",
        strokeWeight: 5,
        strokeOpacity: 0.85,
        map,
      })

      const bounds = new coreLib.LatLngBounds()
      path.forEach((pt) => bounds.extend(pt))
      map.fitBounds(bounds, 40)

      // --- Fetch places along route ---
      if (!fetchPlaces || cancelled) return
      if (state.selectedInterests.length === 0) return

      const searchRadiusMiles = parseFloat(state.searchRadius ?? "25")
      const radiusMeters = searchRadiusMiles * 1609.34
      const maxPriceLevel = getBudgetMaxPriceLevel(state.budget)
      const rankPreference = state.rankPreference ?? "POPULARITY"

      // Sample evenly along the full route. Interval = 2× search radius ensures circles
      // overlap at their edges (no dead zones). Cap at 12 samples to bound API call count.
      const routeDistanceMiles = routeEntry.totalMeters * 0.000621371
      const MAX_SAMPLES = 12
      const sampleCount = Math.max(1, Math.min(
        Math.ceil(routeDistanceMiles / (searchRadiusMiles * 2)),
        MAX_SAMPLES
      ))
      const intervalMiles = routeDistanceMiles / sampleCount
      const midpoints = sampleMidpoints(path, intervalMiles, sampleCount)

      // One call per category × per midpoint — ensures every selected category gets results
      const allRaw = await Promise.all(
        state.selectedInterests.flatMap((catId) => {
          const types = INTEREST_TYPE_MAP[catId] ?? []
          return midpoints.map((mp) => fetchPlacesAtPoint(mp, types, apiKey, radiusMeters, rankPreference))
        })
      )
      if (cancelled) return

      // Places with no listed price (parks, trails, etc.) are kept regardless of budget
      const seen = new Map<string, Place>()
      for (const raw of allRaw.flat()) {
        if (seen.has(raw.id)) continue
        const place = toPlace(raw, startLatLng, apiKey)
        if (maxPriceLevel > 0 && place.priceLevel > maxPriceLevel) continue
        seen.set(raw.id, place)
      }
      const places = [...seen.values()].sort((a, b) => b.rating - a.rating)
      dispatch({ type: "SET_AVAILABLE_STOPS", payload: places })
    }

    run().catch(() => { /* errors are handled inside run() via early returns */ })

    return () => {
      cancelled = true
      polyline?.setMap(null)
    }
  }, [map, mapsLib, coreLib, startLatLng, endLatLng, waypoints, state.selectedInterests, state.budget, state.searchRadius, state.rankPreference, dispatch, fetchPlaces])

  return null
}
