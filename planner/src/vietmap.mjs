// VIETMAP Maps API v4 client (backend-only Services key via env.VIETMAP_API_KEY).
// Security: NEVER expose, return, or log API keys or raw query strings containing apikey=.
// Resilience: Always check HTTP status BEFORE parsing JSON (423 returns plain text, 401 returns empty body).
// Automatically falls back to FOSSGIS Valhalla / Photon OSM when key is missing, rate-limited, locked, or errors.

import crypto from "node:crypto";

import {
  TURN_ARRIVE,
  TURN_LEFT,
  TURN_RIGHT,
  TURN_STRAIGHT,
  TURN_UTURN,
  MAX_ROUTE_VERTS,
} from "./protocol.mjs";
import { bearingDeg, simplifyPreservingVertices, MAX_WAYPOINTS } from "./valhalla.mjs";

const VIETMAP_BASE = "https://maps.vietmap.vn/api";
const USER_AGENT = "GarMap-Planner/0.5.0 (+https://garmap.example.com)";
const DEFAULT_ROUTE_TTL_SEC = 900; // 15 min
const DEFAULT_GEOCODE_TTL_SEC = 1800; // 30 min
const DEFAULT_PLACE_TTL_SEC = 7 * 24 * 3600; // 7 days (ref_id -> coordinates)
const DEFAULT_DAILY_ROUTE_CAP = 240; // conservative cap under Trial 250/day routing & 500/day general limit
const MAX_MEM_CACHE = 120;

export function redactSecret(text, apiKey = "") {
  let out = String(text ?? "");
  out = out.replace(/apikey=[^&\s"']+/gi, "apikey=[REDACTED]");
  out = out.replace(/refid=[^&\s"']+/gi, "refid=[REDACTED]");
  if (apiKey && typeof apiKey === "string" && apiKey.length >= 6) {
    out = out.split(apiKey).join("[REDACTED]");
  }
  return out;
}

export function estimateVietmapRouteTransactions(pointCount) {
  const n = Math.max(2, Math.floor(Number(pointCount) || 2));
  return Math.floor(n / 5) + 1;
}

export function decodePolyline5(encoded) {
  const coords = [];
  let index = 0;
  let lat = 0;
  let lon = 0;
  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let b;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    lon += result & 1 ? ~(result >> 1) : result >> 1;

    coords.push([lat / 1e5, lon / 1e5]);
  }
  return coords;
}

/**
 * Map Vietmap / GraphHopper-style instruction sign code to GarMap compact turn enum.
 * Note: Exact sign table should be re-verified against live Trial responses in Hanoi.
 */
export function mapVietmapSign(sign, isLast = false) {
  if (isLast || sign === 4) return TURN_ARRIVE;
  switch (sign) {
    case -98:
    case -8:
    case 8:
      return TURN_UTURN;
    case -3:
    case -2:
    case -1:
    case -7:
      return TURN_LEFT;
    case 1:
    case 2:
    case 3:
    case 7:
      return TURN_RIGHT;
    default:
      return TURN_STRAIGHT;
  }
}

function haversineM(a, b) {
  const dLat = ((b[0] - a[0]) * Math.PI) / 180;
  const dLon = ((b[1] - a[1]) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a[0] * Math.PI) / 180) *
      Math.cos((b[0] * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(s)));
}

function makeVietmapError(message, { code = "vietmap_unavailable", status = 502, cooldownMs = 60_000, apiKey = "" } = {}) {
  const err = new Error(redactSecret(message, apiKey));
  err.code = code;
  err.status = status;
  err.cooldownMs = cooldownMs;
  err.fallbackEligible = true;
  return err;
}

function throwForHttpStatus(res, apiKey, contextLabel) {
  if (res.status === 401) {
    throw makeVietmapError(`Vietmap ${contextLabel}: unauthorized (401).`, {
      code: "vietmap_auth_failed",
      status: 401,
      cooldownMs: 10 * 60_000,
      apiKey,
    });
  }
  if (res.status === 423) {
    throw makeVietmapError(`Vietmap ${contextLabel}: quota reached or API locked (423).`, {
      code: "vietmap_quota_or_locked",
      status: 423,
      cooldownMs: 30 * 60_000,
      apiKey,
    });
  }
  if (res.status === 429) {
    throw makeVietmapError(`Vietmap ${contextLabel}: rate limited (429).`, {
      code: "vietmap_rate_limited",
      status: 429,
      cooldownMs: 2 * 60_000,
      apiKey,
    });
  }
  throw makeVietmapError(`Vietmap ${contextLabel}: HTTP ${res.status}.`, {
    code: "vietmap_unavailable",
    status: res.status >= 500 ? 502 : 422,
    cooldownMs: 60_000,
    apiKey,
  });
}

function buildRouteCacheKey(start, end, waypoints, vehicleMode) {
  const round = (n) => Number(n).toFixed(4); // ~11 m precision
  const pts = [start, ...(Array.isArray(waypoints) ? waypoints : []), end]
    .map((p) => `${round(p.lat)},${round(p.lon)}`)
    .join("|");
  return "rt:" + crypto.createHash("sha256").update(`${vehicleMode}:${pts}`).digest("hex").slice(0, 24);
}

function lruGet(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    map.delete(key);
    return null;
  }
  map.delete(key);
  map.set(key, entry);
  return entry.value;
}

function lruSet(map, key, value, ttlSec) {
  if (map.size >= MAX_MEM_CACHE) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlSec * 1000 });
}

export async function fetchVietmapRoute(
  start,
  end,
  waypoints = [],
  { apiKey = "", fetchFn = fetch, vehicleMode = "motorcycle" } = {}
) {
  if (!apiKey) {
    throw makeVietmapError("Vietmap API key not configured.", {
      code: "vietmap_unconfigured",
      status: 503,
      cooldownMs: 0,
    });
  }
  if (vehicleMode === "pedestrian") {
    throw makeVietmapError("Vietmap Route v4 does not document pedestrian profile.", {
      code: "vietmap_unsupported_vehicle",
      status: 422,
      cooldownMs: 0,
      apiKey,
    });
  }
  const stops = Array.isArray(waypoints) ? waypoints : [];
  if (stops.length > MAX_WAYPOINTS) {
    const err = new Error(`Quá nhiều điểm dừng (tối đa ${MAX_WAYPOINTS} điểm dừng trung gian).`);
    err.status = 400;
    err.fallbackEligible = false;
    throw err;
  }

  const vmVehicle = vehicleMode === "auto" ? "car" : "motorcycle";
  const allPts = [start, ...stops, end];
  const params = new URLSearchParams();
  params.set("apikey", apiKey);
  for (const pt of allPts) {
    params.append("point", `${pt.lat},${pt.lon}`);
  }
  params.set("points_encoded", "false");
  params.set("vehicle", vmVehicle);

  const url = `${VIETMAP_BASE}/route/v4?${params.toString()}`;
  let res;
  try {
    res = await fetchFn(url, {
      method: "GET",
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(12000),
    });
  } catch (err) {
    throw makeVietmapError(`Vietmap route network error: ${err?.message || "timeout"}`, {
      code: "vietmap_unavailable",
      cooldownMs: 60_000,
      apiKey,
    });
  }

  // IMPORTANT: Check HTTP status BEFORE parsing JSON (423 returns plain text, 401 returns empty body).
  if (!res.ok) {
    throwForHttpStatus(res, apiKey, "route");
  }

  let json;
  try {
    json = await res.json();
  } catch {
    throw makeVietmapError("Vietmap route returned invalid JSON.", {
      code: "vietmap_unavailable",
      cooldownMs: 60_000,
      apiKey,
    });
  }

  const path = json?.paths?.[0];
  if (!path || !path.points) {
    throw makeVietmapError("Vietmap route response missing paths[0].points.", {
      code: "vietmap_unavailable",
      cooldownMs: 60_000,
      apiKey,
    });
  }

  let rawShape;
  if (typeof path.points === "string") {
    rawShape = decodePolyline5(path.points);
  } else if (Array.isArray(path.points?.coordinates)) {
    rawShape = path.points.coordinates.map(([lon, lat]) => [lat, lon]);
  } else {
    throw makeVietmapError("Vietmap route response has unsupported points geometry.", {
      code: "vietmap_unavailable",
      cooldownMs: 60_000,
      apiKey,
    });
  }

  if (rawShape.length < 2) {
    throw makeVietmapError("Vietmap returned degenerate route shape.", {
      code: "vietmap_unavailable",
      cooldownMs: 60_000,
      apiKey,
    });
  }

  const rawInstructions = Array.isArray(path.instructions) ? path.instructions : [];
  const filteredInstructions = rawInstructions.filter((_, idx) => {
    // Skip redundant depart instruction when subsequent maneuvers exist (matches Valhalla behavior).
    if (idx === 0 && rawInstructions.length > 1 && rawInstructions[0].sign !== 4) {
      return false;
    }
    return true;
  });

  // Match intermediate stop vertices by nearest point on rawShape (ordered forward).
  const stopRawIndices = [];
  let searchFrom = 0;
  for (const stop of stops) {
    let bestIdx = searchFrom;
    let bestD = Infinity;
    for (let i = searchFrom; i < rawShape.length; i++) {
      const d = haversineM(rawShape[i], [stop.lat, stop.lon]);
      if (d < bestD) {
        bestD = d;
        bestIdx = i;
      }
    }
    stopRawIndices.push(bestIdx);
    searchFrom = bestIdx;
  }

  const keepSet = new Set([0, rawShape.length - 1, ...stopRawIndices]);
  for (const inst of filteredInstructions) {
    const startIdx = Array.isArray(inst?.interval) ? inst.interval[0] : 0;
    if (typeof startIdx === "number" && startIdx >= 0 && startIdx < rawShape.length) {
      keepSet.add(startIdx);
    }
  }

  let tol = 3.0;
  let simplified = simplifyPreservingVertices(rawShape, keepSet, tol);
  while (simplified.shape.length > MAX_ROUTE_VERTS && tol < 30.0) {
    tol += 3.0;
    simplified = simplifyPreservingVertices(rawShape, keepSet, tol);
  }

  const shape = simplified.shape;
  const oldToNew = simplified.oldToNew;
  const cumM = new Array(shape.length).fill(0);
  for (let i = 1; i < shape.length; i++) {
    cumM[i] = cumM[i - 1] + haversineM(shape[i - 1], shape[i]);
  }

  const maneuvers = filteredInstructions.map((inst, idx) => {
    const rawIdx = Math.min(
      rawShape.length - 1,
      Math.max(0, Number(Array.isArray(inst?.interval) ? inst.interval[0] : 0) || 0)
    );
    const vIdx =
      oldToNew.get(rawIdx) ??
      Math.min(shape.length - 1, Math.round((rawIdx / (rawShape.length - 1)) * (shape.length - 1)));
    const nextIdx = Math.min(shape.length - 1, vIdx + 1);
    const exitBearingDeg =
      nextIdx > vIdx
        ? bearingDeg(shape[vIdx], shape[nextIdx])
        : vIdx > 0
          ? bearingDeg(shape[vIdx - 1], shape[vIdx])
          : 0;
    const isLast = idx === filteredInstructions.length - 1;
    const signNum = Number.isInteger(inst?.sign) ? inst.sign : 0;

    return {
      vertexIdx: vIdx,
      turnType: mapVietmapSign(signNum, isLast && signNum === 4),
      valhallaType: signNum,
      instruction: typeof inst?.text === "string" ? inst.text : "",
      streetName: typeof inst?.street_name === "string" ? inst.street_name : "",
      lat: shape[vIdx][0],
      lon: shape[vIdx][1],
      cumDistM: Math.round(cumM[vIdx]),
      nextDistM: 0,
      exitBearingDeg,
    };
  });

  for (let i = 0; i < maneuvers.length; i++) {
    maneuvers[i].nextDistM =
      i + 1 < maneuvers.length ? Math.max(0, maneuvers[i + 1].cumDistM - maneuvers[i].cumDistM) : 0;
  }

  const stopCumDistM = stopRawIndices.map((rawIdx) => {
    const vIdx =
      oldToNew.get(rawIdx) ??
      Math.min(shape.length - 1, Math.round((rawIdx / (rawShape.length - 1)) * (shape.length - 1)));
    return Math.round(cumM[vIdx] || 0);
  });

  const totalDistM = Math.round(cumM[cumM.length - 1]);
  const durationSec = Math.round((Number(path.time) || 0) / 1000);
  const estTx = estimateVietmapRouteTransactions(allPts.length);

  return {
    source: "vietmap-route-v4",
    totalDistM,
    durationSec,
    shape,
    maneuvers,
    stopCumDistM,
    rawVertCount: rawShape.length,
    estimatedTransactions: estTx,
    capabilities: {
      speedLimits: false,
      speedCameras: false,
      tolls: Array.isArray(path.tolls),
    },
  };
}

export async function searchVietmapPlaces(
  query,
  {
    apiKey = "",
    fetchFn = fetch,
    focusLat = 21.0285,
    focusLon = 105.8542,
    limit = 3,
    placeCache = null,
  } = {}
) {
  if (!apiKey) {
    throw makeVietmapError("Vietmap API key not configured.", {
      code: "vietmap_unconfigured",
      status: 503,
      cooldownMs: 0,
    });
  }
  const q = String(query || "").trim();
  if (q.length < 2) return { results: [], estimatedTransactions: 0 };

  const autoParams = new URLSearchParams({
    apikey: apiKey,
    text: q,
    focus: `${focusLat},${focusLon}`,
  });
  let autoRes;
  try {
    autoRes = await fetchFn(`${VIETMAP_BASE}/autocomplete/v4?${autoParams.toString()}`, {
      method: "GET",
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    throw makeVietmapError(`Vietmap autocomplete error: ${err?.message || "timeout"}`, {
      code: "vietmap_unavailable",
      cooldownMs: 60_000,
      apiKey,
    });
  }

  if (!autoRes.ok) {
    throwForHttpStatus(autoRes, apiKey, "autocomplete");
  }

  let items;
  try {
    items = await autoRes.json();
  } catch {
    throw makeVietmapError("Vietmap autocomplete returned invalid JSON.", {
      code: "vietmap_unavailable",
      cooldownMs: 60_000,
      apiKey,
    });
  }
  if (!Array.isArray(items)) return { results: [], estimatedTransactions: 1 };

  let estimatedTransactions = 1; // autocomplete/v4
  const results = [];
  for (const item of items.slice(0, Math.max(1, Math.min(5, limit)))) {
    const refId = typeof item?.ref_id === "string" ? item.ref_id : "";
    if (!refId) continue;

    const cacheKey = "pl:" + crypto.createHash("sha256").update(refId).digest("hex").slice(0, 24);
    let place = placeCache ? await placeCache.get(cacheKey) : null;
    if (!place) {
      const placeParams = new URLSearchParams({ apikey: apiKey, refid: refId });
      let placeRes;
      try {
        placeRes = await fetchFn(`${VIETMAP_BASE}/place/v4?${placeParams.toString()}`, {
          method: "GET",
          headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
          signal: AbortSignal.timeout(8000),
        });
      } catch (err) {
        throw makeVietmapError(`Vietmap place error: ${err?.message || "timeout"}`, {
          code: "vietmap_unavailable",
          cooldownMs: 60_000,
          apiKey,
        });
      }
      if (!placeRes.ok) {
        throwForHttpStatus(placeRes, apiKey, "place");
      }
      estimatedTransactions += 1; // place/v4
      let detail;
      try {
        detail = await placeRes.json();
      } catch {
        continue;
      }
      if (typeof detail?.lat === "number" && typeof detail?.lng === "number") {
        place = {
          name: detail.name || item.name || item.display || "Địa điểm Vietmap",
          label: detail.display || item.display || item.address || detail.name || "Địa điểm Vietmap",
          lat: detail.lat,
          lon: detail.lng,
        };
        if (placeCache) await placeCache.set(cacheKey, place, DEFAULT_PLACE_TTL_SEC);
      }
    }
    if (place) results.push(place);
  }

  return { results, estimatedTransactions };
}

export function createRoutingEngine({
  env = process.env,
  store = null,
  fetchValhalla,
  fetchVietmap = fetchVietmapRoute,
  fetchFn = fetch,
} = {}) {
  const memCache = new Map();
  const dailyRouteUsage = new Map(); // utcDay -> tx count (best-effort per instance)
  let cooldownUntilMs = 0;
  let lastErrorCode = "";

  const getApiKey = () => String(env.VIETMAP_API_KEY || "").trim();
  const getDailyCap = () => {
    const raw = Number(env.VIETMAP_DAILY_ROUTE_CAP);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_DAILY_ROUTE_CAP;
  };
  const todayUtc = () => new Date().toISOString().slice(0, 10);

  async function cacheGet(key) {
    const hit = lruGet(memCache, key);
    if (hit) return hit;
    if (store && typeof store.getCache === "function") {
      try {
        const stored = await store.getCache(key);
        if (stored) {
          lruSet(memCache, key, stored, DEFAULT_ROUTE_TTL_SEC);
          return stored;
        }
      } catch {
        // Ignore cache read failures; proceed to compute route
      }
    }
    return null;
  }

  async function cacheSet(key, value, ttlSec) {
    lruSet(memCache, key, value, ttlSec);
    if (store && typeof store.setCache === "function") {
      try {
        await store.setCache(key, value, ttlSec);
      } catch {
        // Ignore cache write failures
      }
    }
  }

  const placeCache = {
    get: (k) => cacheGet(k),
    set: (k, v, ttl) => cacheSet(k, v, ttl),
  };

  function getStatus() {
    const keySet = Boolean(getApiKey());
    if (!keySet) return "unconfigured";
    if (Date.now() < cooldownUntilMs) return lastErrorCode || "cooldown";
    const used = dailyRouteUsage.get(todayUtc()) || 0;
    if (used >= getDailyCap()) return "daily_cap_reached";
    return "ready";
  }

  function tripCooldown(err) {
    if (err?.cooldownMs > 0) {
      cooldownUntilMs = Math.max(cooldownUntilMs, Date.now() + err.cooldownMs);
      lastErrorCode = err.code || "vietmap_unavailable";
    }
  }

  return {
    getDiagnostics() {
      const configured = Boolean(getApiKey());
      const day = todayUtc();
      return {
        configuredProvider: configured ? "vietmap-route-v4" : "valhalla-fossgis-demo",
        vietmapConfigured: configured,
        vietmapDailyCap: getDailyCap(),
        vietmapUsedToday: dailyRouteUsage.get(day) || 0,
        vietmapStatus: getStatus(),
        fallbackProvider: "valhalla-fossgis-demo",
      };
    },

    async route(start, end, waypoints = [], { vehicleMode = "motorcycle" } = {}) {
      const cacheKey = buildRouteCacheKey(start, end, waypoints, vehicleMode);
      const cached = await cacheGet(cacheKey);
      if (cached) {
        return {
          ...cached,
          routingDiagnostics: {
            provider: cached.source,
            fallbackUsed: Boolean(cached.routingDiagnostics?.fallbackUsed),
            fallbackReason: cached.routingDiagnostics?.fallbackReason || null,
            cacheHit: true,
            estimatedTransactions: 0,
          },
        };
      }

      const apiKey = getApiKey();
      const day = todayUtc();
      const used = dailyRouteUsage.get(day) || 0;
      const estTx = estimateVietmapRouteTransactions(2 + (Array.isArray(waypoints) ? waypoints.length : 0));
      let fallbackReason = null;

      if (apiKey) {
        if (vehicleMode === "pedestrian") {
          fallbackReason = "vietmap_unsupported_vehicle";
        } else if (Date.now() < cooldownUntilMs) {
          fallbackReason = lastErrorCode || "vietmap_cooldown";
        } else if (used + estTx > getDailyCap()) {
          fallbackReason = "vietmap_daily_cap";
        } else {
          try {
            const vmRoute = await fetchVietmap(start, end, waypoints, { apiKey, fetchFn, vehicleMode });
            dailyRouteUsage.set(day, used + (vmRoute.estimatedTransactions || estTx));
            lastErrorCode = "";
            const out = {
              ...vmRoute,
              routingDiagnostics: {
                provider: vmRoute.source,
                fallbackUsed: false,
                fallbackReason: null,
                cacheHit: false,
                estimatedTransactions: vmRoute.estimatedTransactions || estTx,
              },
            };
            await cacheSet(cacheKey, out, DEFAULT_ROUTE_TTL_SEC);
            return out;
          } catch (err) {
            if (err?.fallbackEligible === false) throw err;
            tripCooldown(err);
            fallbackReason = err?.code || "vietmap_unavailable";
          }
        }
      }

      const valhallaRoute = await fetchValhalla(start, end, waypoints, { fetchFn, vehicleMode });
      const out = {
        ...valhallaRoute,
        routingDiagnostics: {
          provider: valhallaRoute.source,
          fallbackUsed: Boolean(fallbackReason),
          fallbackReason,
          cacheHit: false,
          estimatedTransactions: 0,
        },
      };
      // Cache Valhalla result briefly too (avoids double-hitting FOSSGIS on Preview -> Send).
      await cacheSet(cacheKey, out, fallbackReason ? 180 : DEFAULT_ROUTE_TTL_SEC);
      return out;
    },

    async geocode(query, { focusLat = 21.0285, focusLon = 105.8542, limit = 5 } = {}) {
      const q = String(query || "").trim();
      if (q.length < 2) return { results: [], provider: "none", fallbackReason: null, cacheHit: false };

      const key = "gc:" + crypto.createHash("sha256").update(q.toLowerCase()).digest("hex").slice(0, 24);
      const cached = await cacheGet(key);
      if (cached) return { ...cached, cacheHit: true };

      const apiKey = getApiKey();
      let fallbackReason = null;
      if (apiKey && Date.now() >= cooldownUntilMs) {
        try {
          const vm = await searchVietmapPlaces(q, {
            apiKey,
            fetchFn,
            focusLat,
            focusLon,
            limit: Math.min(3, limit),
            placeCache,
          });
          if (vm.results.length > 0) {
            const payload = {
              results: vm.results,
              provider: "vietmap-v4",
              fallbackReason: null,
              estimatedTransactions: vm.estimatedTransactions,
            };
            await cacheSet(key, payload, DEFAULT_GEOCODE_TTL_SEC);
            return { ...payload, cacheHit: false };
          }
          fallbackReason = "vietmap_empty";
        } catch (err) {
          tripCooldown(err);
          fallbackReason = err?.code || "vietmap_unavailable";
        }
      } else if (apiKey) {
        fallbackReason = lastErrorCode || "vietmap_cooldown";
      }

      const pUrl = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=${limit}&lat=${focusLat}&lon=${focusLon}`;
      const gRes = await fetchFn(pUrl, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(8000),
      });
      if (!gRes.ok) {
        const err = new Error("geocode_failed");
        err.status = 502;
        throw err;
      }
      const data = await gRes.json();
      const results = (data.features || []).map((f) => {
        const p = f.properties || {};
        const label = [p.name, p.street, p.district, p.city].filter(Boolean).join(", ");
        return {
          name: p.name || label,
          label: label || "Địa điểm OSM",
          lat: f.geometry?.coordinates?.[1],
          lon: f.geometry?.coordinates?.[0],
        };
      });
      const payload = { results, provider: "photon-osm", fallbackReason, estimatedTransactions: 0 };
      await cacheSet(key, payload, DEFAULT_GEOCODE_TTL_SEC);
      return { ...payload, cacheHit: false };
    },
  };
}
