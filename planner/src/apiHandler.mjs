import { collectRouteAlerts, normalizeAlertMask } from "./trafficAlerts.mjs";
// Shared Web-Standard API handler for GarMap (used by Vercel Functions and local dev server).
// Privacy rule: NEVER logs full user lat/lon coordinates or raw IP addresses.
// Security rule: /api/dev/fault and ?corrupt=1 are strictly disabled in production.

import crypto from "node:crypto";

import {
  PROTOCOL_VERSION,
  MAX_STREET_BYTES,
  TARGET_CHUNK_BYTES,
  buildEnvelope,
  encodeRouteChunks,
  encodeStreetChunks,
  makeProjection,
} from "./protocol.mjs";
import { fetchValhallaMotorcycleRoute, MAX_WAYPOINTS } from "./valhalla.mjs";
import { createRoutingEngine, fetchVietmapRoute, redactSecret } from "./vietmap.mjs";
import { fetchOsmCorridorStreets } from "./osmStreets.mjs";
import { createRasterTileRenderer } from "./rasterTile.mjs";
import { parseAndGeocodeGoogleMapsUrl } from "./googleMaps.mjs";
import { DEFAULT_TTL_SEC, INBOX_TTL_SEC, defaultWatchLabel, resolveEnvPrefix } from "./store.mjs";

const USER_AGENT = "GarMap-Planner/0.5.2 (+https://garmap.example.com)";
const MAX_JSON_BYTES = 64 * 1024;
const REROUTE_TTL_SEC = 6 * 3600;
const REROUTE_MIN_DIST_M = 25;
const REROUTE_MAX_DIST_M = 120_000;

function resolveTileSecret(env) {
  return env?.GARMAP_TILE_SECRET || env?.UPSTASH_REDIS_REST_TOKEN || "garmap-local-tile-dev";
}

function currentDayBucket(nowMs = Date.now()) {
  return Math.floor(nowMs / 86_400_000);
}

export function makeTileToken(env, dayBucket = currentDayBucket()) {
  return crypto
    .createHmac("sha256", resolveTileSecret(env))
    .update(`garmap-tile-v1:${dayBucket}`)
    .digest("hex")
    .slice(0, 24);
}

export function verifyTileToken(token, env, nowMs = Date.now()) {
  if (typeof token !== "string" || token.length !== 24) return false;
  const today = currentDayBucket(nowMs);
  for (let d = 0; d <= 2; d++) {
    if (tokensEqual(token, makeTileToken(env, today - d))) {
      return true;
    }
  }
  return false;
}

function haversineDistM(a, b) {
  const r = 6371000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) *
      Math.cos((b.lat * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(s)));
}

function jsonResponse(status, obj, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function vehicleFor(value, googleMode) {
  const mode = value ?? (googleMode === "walking" ? "pedestrian" : googleMode === "driving" ? "auto" : "motorcycle");
  if (!["motorcycle", "auto", "pedestrian"].includes(mode) ||
      (value == null && googleMode && !["walking", "driving", "motorcycle", "two-wheeler"].includes(googleMode))) {
    const detail = String(googleMode || value || "").slice(0, 24);
    throw Object.assign(new Error("Hãy chọn xe máy, ô tô hoặc đi bộ."), {status: 422, code: "invalid_vehicle", detail});
  }
  return mode;
}

function plannerSource(body) {
  if (body.vehicleMode == null) return "fallback";
  return ["saved", "google_maps", "fallback"].includes(body.vehicleSource) ? body.vehicleSource : "web";
}

function resolveVehicle(body, googleMode, preview = false) {
  // The planner used to pass its remembered value as vehicleMode on parse.
  const explicit = preview ? undefined : body.vehicleMode;
  const saved = body.savedVehicleMode ?? (preview ? body.vehicleMode : undefined);
  const source = explicit != null ? "shortcut" : googleMode ? "google_maps" : saved != null ? "saved" : "fallback";
  const mode = vehicleFor(explicit ?? (googleMode ? undefined : saved), googleMode);
  const name = {motorcycle:"Xe máy",auto:"Ô tô",pedestrian:"Đi bộ"}[mode];
  const label = {shortcut:"phím tắt", google_maps:"Google Maps", saved:"đã lưu", fallback:"mặc định cuối"}[source];
  return {vehicleMode:mode, vehicleSource:source, vehicleNotice:`${name} (${label})`};
}

function originSource(point) {
  if (point?.source === "current_location") return "shortcut_current_location";
  if (!isValidCoord(point)) return "missing";
  return point.source?.startsWith("photon") ? "geocoded_confirmed" : "embedded";
}

function isValidCoord(pt) {
  return (
    pt &&
    typeof pt.lat === "number" &&
    typeof pt.lon === "number" &&
    Number.isFinite(pt.lat) &&
    Number.isFinite(pt.lon) &&
    pt.lat >= -85 &&
    pt.lat <= 85 &&
    pt.lon >= -180 &&
    pt.lon <= 180
  );
}

function isLoopbackIp(ip) {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

function tokensEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function resolveClientIp(request, clientIp) {
  if (clientIp) return clientIp;
  const realIp = request.headers.get("x-real-ip");
  if (realIp) return realIp.trim();
  const fwd = request.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return "unknown";
}

function resolveApiPath(url) {
  const rewritten = url.searchParams.get("__path");
  if (rewritten !== null) {
    return "/api/" + rewritten.replace(/^\/+/, "");
  }
  return url.pathname;
}

async function readJson(request) {
  const raw = await request.text();
  if (raw.length > MAX_JSON_BYTES) {
    const err = new Error("Payload too large");
    err.status = 413;
    throw err;
  }
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    const err = new Error("Invalid JSON");
    err.status = 400;
    throw err;
  }
}

function extractBearerToken(request) {
  const raw = (
    request.headers.get("authorization") ||
    request.headers.get("x-garmap-token") ||
    ""
  ).trim();
  if (!raw) return null;
  // Accept "Bearer <token>", bare "<token>" (raw paste from Web Planner), or accidental duplicate "Bearer Bearer <token>".
  const cleaned = raw.replace(/^(?:bearer\s+)+/i, "").trim();
  return cleaned || null;
}

function normalizeWaypoints(rawWaypoints) {
  if (!Array.isArray(rawWaypoints)) return [];
  if (rawWaypoints.length > MAX_WAYPOINTS) {
    const err = new Error(`Quá nhiều điểm dừng (tối đa ${MAX_WAYPOINTS} điểm dừng trung gian).`);
    err.status = 400;
    throw err;
  }
  const out = [];
  for (const w of rawWaypoints) {
    if (!isValidCoord(w)) {
      const err = new Error("Tọa độ điểm dừng không hợp lệ.");
      err.status = 400;
      throw err;
    }
    out.push({ lat: w.lat, lon: w.lon });
  }
  return out;
}

function buildManifestFromPkg(p, extra = {}) {
  return {
    v: p.v,
    code: p.code,
    expiresAt: p.expiresAt,
    destinationHint: typeof p.endLabel === "string" && !/\d/.test(p.endLabel)
      ? p.endLabel.split(",")[0].slice(0,14) : "",
    limitsUntil: p.limitsUntil ?? 0,
    nearby: p.nearby ?? [],
    polys: Array.isArray(p.polys) ? p.polys : [],
    source: p.source ?? "legacy",
    createdAt: p.createdAt,
    originSource: p.originSource ?? "user_selected",
    originLatE5: p.originLatE5,
    originLonE5: p.originLonE5,
    cosLatE4: p.cosLatE4,
    destLatE5: p.destLatE5 ?? 0,
    destLonE5: p.destLonE5 ?? 0,
    waypoints: Array.isArray(p.waypointsFlat) ? p.waypointsFlat : [],
    vehicleSource: p.vehicleSource ?? "legacy",
    requestedAlertMask: normalizeAlertMask(p.requestedAlertMask ?? p.alertMask),
    vehicleMode: p.vehicleMode ?? "motorcycle",
    alertMask: normalizeAlertMask(p.alertMask),
    totalDistM: p.totalDistM,
    durationSec: p.durationSec,
    routeVerts: p.routeVerts,
    maneuverCount: p.maneuverCount,
    streetSegs: p.streetSegs,
    routeBytes: p.routeBytes,
    streetBytes: p.streetBytes,
    routeChunks: p.routeChunks.length,
    streetChunks: p.streetChunks.length,
    routingSource: p.routingSource,
    streetsSource: p.streetsSource,
    ...extra,
  };
}

function logEvent(msg) {
  console.log(`[GarMap-API ${new Date().toISOString()}] ${msg}`);
}

export function createApiHandler({
  store,
  env = process.env,
  fetchRoute = null,
  fetchValhalla = fetchValhallaMotorcycleRoute,
  fetchVietmap = fetchVietmapRoute,
  fetchStreets = fetchOsmCorridorStreets,
  fetchFn = fetch,
  tileFetchFn = null,
  tileRenderer = null,
  geocodeFn = null,
  getAlerts = collectRouteAlerts,
} = {}) {
  const envName = resolveEnvPrefix(env);
  const isVercel = env.VERCEL === "1";
  const isProduction = env.VERCEL_ENV === "production";
  const activeTileRenderer =
    tileRenderer || createRasterTileRenderer({ fetchFn: tileFetchFn || fetchFn, env, store });
  const manifestWithTileToken = (p, extra = {}) =>
    buildManifestFromPkg(p, { tileToken: makeTileToken(env), ...extra });
  const routingEngine = createRoutingEngine({
    env,
    store,
    fetchValhalla: fetchRoute || fetchValhalla,
    fetchVietmap,
    fetchFn,
  });
  const activeFetchRoute = fetchRoute
    ? async (start, end, waypoints, opts) => {
        const route = await fetchRoute(start, end, waypoints, opts);
        return {
          ...route,
          routingDiagnostics: route.routingDiagnostics || {
            provider: route.source || "custom",
            fallbackUsed: false,
            fallbackReason: null,
            cacheHit: false,
            estimatedTransactions: 0,
          },
        };
      }
    : (start, end, waypoints, opts) => routingEngine.route(start, end, waypoints, opts);
  const rerouteGuard = new Map(); // callerKey -> { atMs, cur, dest, code, manifest }

  async function prepareRoute(start, end, waypoints, mask, vehicleMode) {
    vehicleMode = vehicleFor(vehicleMode);
    const route = await activeFetchRoute(start, end, waypoints, { vehicleMode });
    const proj = makeProjection(route.shape[0][0], route.shape[0][1]);
    const routePts = route.shape.flatMap(([lat, lon]) => proj.toMeters(lat, lon));
    const alertMask = normalizeAlertMask(mask) & (vehicleMode === "pedestrian" ? 8 : 127);
    const alerts = getAlerts(route.shape, proj, routePts, alertMask);
    const geojson = {
      type: "Feature",
      properties: { totalDistM: route.totalDistM, durationSec: route.durationSec },
      geometry: { type: "LineString", coordinates: route.shape.map(([lat, lon]) => [lon, lat]) },
    };
    return { route, proj, routePts, geojson, alerts, alertMask };
  }

  async function previewRoute(start, end, waypoints, mask, vehicleMode) {
    const { route, geojson, alerts } = await prepareRoute(start, end, waypoints, mask, vehicleMode);
    return {
      vehicleMode: vehicleFor(vehicleMode),
      routingSource: route.source,
      routingDiagnostics: route.routingDiagnostics,
      totalDistM: route.totalDistM,
      durationSec: route.durationSec,
      maneuverCount: route.maneuvers.length,
      maneuvers: route.maneuvers,
      geojson,
      alerts,
    };
  }

  async function buildPackagedRoute({ start, end, waypoints = [], startLabel = "", endLabel = "", code, mask, vehicleSource = "web", originSource = "user_selected", vehicleMode = "motorcycle" }) {
    const { route, proj, routePts, geojson, alerts, alertMask } = await prepareRoute(start, end, waypoints, mask, vehicleMode);
    const maneuverPts = route.maneuvers.map((m) => [
      routePts[m.vertexIdx * 2],
      routePts[m.vertexIdx * 2 + 1],
    ]);

    const osm = await fetchStreets(route.shape, proj, routePts, maneuverPts);
    const routeChunks = encodeRouteChunks(routePts, route.maneuvers, TARGET_CHUNK_BYTES, alerts.items);
    const routeBytes = routeChunks.reduce((sum, c) => sum + Buffer.byteLength(c, "utf8"), 0);
    const streetPacked = encodeStreetChunks(osm.segments, MAX_STREET_BYTES, TARGET_CHUNK_BYTES);

    const routeEnvelopes = routeChunks.map((payload, idx) =>
      buildEnvelope({ code, kind: "route", idx, total: routeChunks.length, payload })
    );
    const streetEnvelopes = streetPacked.chunks.map((payload, idx) =>
      buildEnvelope({ code, kind: "streets", idx, total: streetPacked.chunks.length, payload })
    );

    const stopCum = Array.isArray(route.stopCumDistM) ? route.stopCumDistM : [];
    const waypointsFlat = [];
    for (let wi = 0; wi < waypoints.length; wi++) {
      waypointsFlat.push(
        Math.round(waypoints[wi].lat * 1e5),
        Math.round(waypoints[wi].lon * 1e5),
        Math.round(stopCum[wi] ?? 0)
      );
    }

    const pkg = {
      code,
      v: PROTOCOL_VERSION,
      startLabel: String(startLabel || "").slice(0, 60),
      endLabel: String(endLabel || "").slice(0, 60),
      routingSource: route.source,
      limitsUntil: Math.floor(Date.parse(alerts.updatedAt)/1000) + 90*86400 || 0,
      nearby: osm.nearby ?? [],
      polys: Array.isArray(osm.polys) ? osm.polys.slice(0, 18) : [],
      streetsSource: osm.source,
      tileCount: osm.tileCount,
      originLatE5: proj.originLatE5,
      originLonE5: proj.originLonE5,
      cosLatE4: proj.cosLatE4,
      destLatE5: Math.round(end.lat * 1e5),
      destLonE5: Math.round(end.lon * 1e5),
      waypointsFlat,
      requestedAlertMask: normalizeAlertMask(mask),
      vehicleSource,
      originSource,
      vehicleMode,
      alertMask,
      totalDistM: route.totalDistM,
      durationSec: route.durationSec,
      routeVerts: Math.floor(routePts.length / 2),
      maneuverCount: route.maneuvers.length,
      streetSegs: streetPacked.includedSegs,
      routeBytes,
      streetBytes: streetPacked.totalBytes,
      routeChunks: routeEnvelopes,
      streetChunks: streetEnvelopes,
      maneuvers: route.maneuvers.map((m) => ({
        vertexIdx: m.vertexIdx,
        turnType: m.turnType,
        valhallaType: m.valhallaType,
        cumDistM: m.cumDistM,
        nextDistM: m.nextDistM,
        exitBearingDeg: m.exitBearingDeg,
        streetName: m.streetName,
        instruction: m.instruction,
        lat: m.lat,
        lon: m.lon,
      })),
    };

    const corridorGeojson = {
      type: "FeatureCollection",
      features: osm.segments.slice(0, pkg.streetSegs).map(([x0, y0, x1, y1, cls]) => {
        const [lat0, lon0] = proj.toLatLon(x0, y0);
        const [lat1, lon1] = proj.toLatLon(x1, y1);
        return {
          type: "Feature",
          properties: { cls },
          geometry: {
            type: "LineString",
            coordinates: [
              [lon0, lat0],
              [lon1, lat1],
            ],
          },
        };
      }),
    };

    geojson.properties.code = code;
    return { pkg, osm, geojson, corridorGeojson, alerts, routingDiagnostics: route.routingDiagnostics };
  }

  function canAccessDevFault(request, ip) {
    if (isProduction) return { allowed: false, status: 404, error: "not_found" };
    if (isVercel) {
      const expected = env.DEV_FAULT_TOKEN || "";
      const provided = request.headers.get("x-garmap-dev-token") || "";
      if (!tokensEqual(expected, provided)) {
        return { allowed: false, status: 404, error: "not_found" };
      }
      return { allowed: true };
    }
    if (!isLoopbackIp(ip)) {
      return { allowed: false, status: 403, error: "loopback_only" };
    }
    return { allowed: true };
  }

  return async function handleApiRequest(request, { clientIp } = {}) {
    const method = (request.method || "GET").toUpperCase();
    const url = new URL(request.url, "http://127.0.0.1");
    const pathname = resolveApiPath(url);
    const ip = resolveClientIp(request, clientIp);

    try {
      const withinGlobalIpLimit = await store.allowRate(ip, "all", 120);
      if (!withinGlobalIpLimit) {
        return jsonResponse(
          429,
          { error: "rate_limited", message: "Quá nhiều yêu cầu, thử lại sau." },
          { "Retry-After": "60" }
        );
      }

      // Health check
      if (method === "GET" && pathname === "/api/health") {
        return jsonResponse(200, {
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          maxStreetBytes: MAX_STREET_BYTES,
          targetChunkBytes: TARGET_CHUNK_BYTES,
          storage: store.kind,
          env: envName,
          routing: routingEngine.getDiagnostics(),
          basemap: activeTileRenderer.getDiagnostics(),
        });
      }

      // Dynamic Web Planner map style config (uses VIETMAP_TILE_KEY when configured + same-origin; auto-fallback OpenFreeMap).
      if (method === "GET" && pathname === "/api/map/web-style") {
        const theme = url.searchParams.get("theme") === "dark" ? "dark" : "light";
        const fetchSite = (request.headers.get("sec-fetch-site") || "").toLowerCase();
        const reqHost = (request.headers.get("host") || url.host || "").toLowerCase();
        const originHdr = request.headers.get("origin") || request.headers.get("referer") || "";
        let sameOrigin = fetchSite === "same-origin" || !isProduction;
        if (!sameOrigin && originHdr && reqHost) {
          try {
            sameOrigin = new URL(originHdr).host.toLowerCase() === reqHost;
          } catch {
            sameOrigin = false;
          }
        }
        const cfg = sameOrigin
          ? activeTileRenderer.getWebStyleConfig(theme)
          : {
              provider: "openfreemap",
              styleUrl: "https://tiles.openfreemap.org/styles/liberty",
              fallbackStyleUrl: "https://tiles.openfreemap.org/styles/liberty",
              vietmapTileStatus: "cross_origin_blocked",
            };
        return jsonResponse(200, cfg, { "Cache-Control": "no-store" });
      }

      // Stitched 256x256 raster basemap tile for Watch App (FR255 hybrid renderer).
      // Privacy: accepts quantized quarter-tile (qx, qy) only; NEVER logs coordinates or tokens.
      if (method === "GET" && pathname === "/api/map/tile") {
        const tParam = url.searchParams.get("t") || "";
        const codeParam = (url.searchParams.get("code") || "").trim().toUpperCase();
        let authorized = !isProduction;
        if (!authorized && tParam && verifyTileToken(tParam, env)) {
          authorized = true;
        }
        if (!authorized && codeParam.length >= 3) {
          const lookup = await store.get(codeParam);
          if (lookup.status === "ok") {
            authorized = true;
          }
        }
        if (!authorized) {
          return jsonResponse(401, { error: "tile_unauthorized", message: "Thiếu quyền tải bản đồ nền." });
        }

        const ipOk = await store.allowRate(ip, "map_tile_ip", 60);
        const globalOk = ipOk ? await store.allowRate("__global__", "map_tile_global", 240) : false;
        if (!ipOk || !globalOk) {
          return jsonResponse(
            429,
            { error: "rate_limited", message: "Tải bản đồ nền quá nhanh." },
            { "Retry-After": "15" }
          );
        }

        const z = url.searchParams.get("z");
        const qx = url.searchParams.get("qx");
        const qy = url.searchParams.get("qy");
        const theme = url.searchParams.get("theme") === "dark" ? "dark" : "light";
        const t0 = Date.now();
        const result = await activeTileRenderer.renderRasterTile({ z, qx, qy, theme });
        logEvent(
          `MAP_TILE env=${envName} prov=${result.provider} z=${z} theme=${theme} cache=${result.cacheHit ? "HIT" : "MISS"} ` +
          `up=${result.upstreamFetches} bytes=${result.png.length} ms=${Date.now() - t0}`
        );
        return new Response(result.png, {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "X-GarMap-Tile-Provider": result.provider,
            "Cache-Control": "public, max-age=3600, s-maxage=86400",
          },
        });
      }

      // Geocoding proxy (Vietmap v4 when configured -> auto-fallback Photon OSM)
      if (method === "GET" && pathname === "/api/geocode") {
        // Rate limit before short-query shortcut so 429 can be tested safely without hitting upstream.
        const allowed = await store.allowRate(ip, "geocode", 25);
        if (!allowed) {
          return jsonResponse(
            429,
            { error: "rate_limited", message: "Tìm kiếm quá nhanh." },
            { "Retry-After": "60" }
          );
        }
        const q = (url.searchParams.get("q") || "").trim();
        if (q.length < 2) return jsonResponse(200, { results: [] });

        const geo = await routingEngine.geocode(q, { focusLat: 21.0285, focusLon: 105.8542, limit: 5 });
        return jsonResponse(200, {
          results: geo.results,
          provider: geo.provider,
          fallbackReason: geo.fallbackReason || null,
          cacheHit: Boolean(geo.cacheHit),
        });
      }

      // Create real motorcycle route package
      if (method === "POST" && ["/api/routes", "/api/routes/preview"].includes(pathname)) {
        const ipAllowed = await store.allowRate(ip, "create_route", 10);
        const globalAllowed = ipAllowed ? await store.allowRate("__global__", "global_create_route", 30) : false;
        if (!ipAllowed || !globalAllowed) {
          return jsonResponse(
            429,
            { error: "rate_limited", message: "Giới hạn tạo tuyến (fair-use)." },
            { "Retry-After": "60" }
          );
        }

        const body = await readJson(request);
        if (!isValidCoord(body.start) || !isValidCoord(body.end)) {
          return jsonResponse(400, {
            error: "invalid_coords",
            message: "Tọa độ bắt đầu/kết thúc không hợp lệ.",
          });
        }

        const t0 = Date.now();
        const waypoints = normalizeWaypoints(body.waypoints);
        if (pathname === "/api/routes/preview") {
          return jsonResponse(200, await previewRoute(body.start, body.end, waypoints, body.alertMask, body.vehicleMode));
        }
        const code = await store.generateCode();
        const built = await buildPackagedRoute({
          start: body.start,
          end: body.end,
          waypoints,
          vehicleMode: vehicleFor(body.vehicleMode),
          vehicleSource: plannerSource(body),
          mask: body.alertMask,
          startLabel: typeof body.startLabel === "string" ? body.startLabel : "",
          endLabel: typeof body.endLabel === "string" ? body.endLabel : "",
          code,
        });

        const ttlSec =
          typeof body.ttlSec === "number" && Number.isFinite(body.ttlSec)
            ? Math.max(2, Math.min(DEFAULT_TTL_SEC, Math.floor(body.ttlSec)))
            : DEFAULT_TTL_SEC;

        const saved = await store.create(built.pkg, ttlSec);
        const manifest = manifestWithTileToken(saved);
        const { corridorGeojson, geojson, osm } = built;

        // Privacy-safe log: NO coordinates or raw IP logged
        logEvent(
          `CREATE env=${envName} code=${saved.code} dist=${saved.totalDistM}m dur=${saved.durationSec}s ` +
          `verts=${saved.routeVerts} mans=${saved.maneuverCount} segs=${saved.streetSegs} ` +
          `rBytes=${saved.routeBytes} sBytes=${saved.streetBytes} ` +
          `rChunks=${manifest.routeChunks} sChunks=${manifest.streetChunks} tiles=${osm.tileCount} ms=${Date.now() - t0}`
        );

        return jsonResponse(201, {
          code: saved.code,
          manifest,
          routingSource: built.pkg.routingSource,
          routingDiagnostics: built.routingDiagnostics,
          geojson,
          corridorGeojson,
          maneuvers: saved.maneuvers,
          alerts: built.alerts,
        });
      }

      // =========================================================================
      // Mốc 4: One-time pairing, safe Google Maps link parser & Watch route inbox
      // =========================================================================

      // Watch creates a short-lived pairing session (returns watchToken once)
      if (method === "POST" && pathname === "/api/pair/start") {
        const allowed = await store.allowRate(ip, "pair_start", 10);
        if (!allowed) {
          return jsonResponse(
            429,
            { error: "rate_limited", message: "Tạo mã ghép nối quá nhanh." },
            { "Retry-After": "60" }
          );
        }
        const session = await store.startPairing();
        logEvent(`PAIR_START env=${envName} watch=${session.watchId.slice(0, 8)} -> 201`);
        return jsonResponse(201, session);
      }

      // Web Planner claims a one-time pairing code (returns senderToken once)
      if (method === "POST" && pathname === "/api/pair/claim") {
        const allowed = await store.allowRate(ip, "pair_claim", 15);
        if (!allowed) {
          return jsonResponse(
            429,
            { error: "rate_limited", message: "Thử ghép nối quá nhanh." },
            { "Retry-After": "60" }
          );
        }
        const body = await readJson(request);
        const claimed = await store.claimPairing(body.pairCode);
        if (!claimed) {
          logEvent(`PAIR_CLAIM env=${envName} -> 404`);
          return jsonResponse(404, {
            error: "invalid_pair_code",
            message:
              "Mã ghép nối sai hoặc đã hết hạn. Hãy kiểm tra đồng hồ đã cập nhật GarMap Community 0.4.1+ (khuyến nghị 0.4.2; bản 0.3.0 chưa có ghép nối), vào Giữ UP → Ghép nối và bấm START tạo mã mới (mã chỉ dùng 1 lần, hiệu lực 10 phút, khác với mã tuyến 6 ký tự).",
          });
        }
        logEvent(`PAIR_CLAIM env=${envName} watch=${claimed.watchId.slice(0, 8)} -> 200`);
        return jsonResponse(200, claimed);
      }

      // Rename display-only watch label (zero auth authority)
      if (method === "POST" && pathname === "/api/pair/label") {
        const tok = extractBearerToken(request);
        const watch = await store.authenticateSender(tok);
        if (!watch) {
          return jsonResponse(401, { error: "sender_unauthorized", message: "Khóa gửi không còn hiệu lực. Cập nhật phím tắt từ web đã ghép." });
        }
        const allowed = await store.allowRate(ip, "pair_label", 20);
        if (!allowed) {
          return jsonResponse(
            429,
            { error: "rate_limited", message: "Đổi tên quá nhanh." },
            { "Retry-After": "60" }
          );
        }
        const body = await readJson(request);
        const updated = await store.setWatchLabel(watch.watchId, body.label);
        if (!updated) {
          return jsonResponse(400, {
            error: "invalid_label",
            message: "Tên hiển thị phải từ 1 đến 32 ký tự.",
          });
        }
        logEvent(`PAIR_LABEL env=${envName} watch=${watch.watchId.slice(0, 8)} -> 200`);
        return jsonResponse(200, { ok: true, watchLabel: updated.watchLabel });
      }

      // Web Planner previews a Google Maps link WITHOUT sending to inbox
      if (method === "POST" && pathname === "/api/gmaps/parse") {
        const allowed = await store.allowRate(ip, "gmaps_parse", 15);
        if (!allowed) {
          return jsonResponse(
            429,
            { error: "rate_limited", message: "Phân tích liên kết quá nhanh." },
            { "Retry-After": "60" }
          );
        }
        const body = await readJson(request);
        const parsed = await parseAndGeocodeGoogleMapsUrl(body.url, {
          mode: "preview",
          currentLocation: isValidCoord(body.currentLocation) ? body.currentLocation : null,
          fetchFn,
          geocodeFn,
        });

        const selection = resolveVehicle(body, parsed.originalTravelMode, true);
        const {vehicleMode} = selection;
        if (!parsed.originalTravelMode) parsed.warnings.push("Liên kết thiếu phương tiện. Dự kiến " + selection.vehicleNotice);
        parsed.modeNormalizedToMotorcycle = vehicleMode === "motorcycle" && ["walking", "driving"].includes(parsed.originalTravelMode);
        let routePreview = null;
        const allResolved =
          !parsed.needsConfirmation &&
          isValidCoord(parsed.origin) &&
          isValidCoord(parsed.destination) &&
          parsed.waypoints.every((w) => isValidCoord(w));

        if (allResolved && body.previewRoute !== false) {
          routePreview = await previewRoute(parsed.origin, parsed.destination, parsed.waypoints, body.alertMask, vehicleMode);
        }

        // Privacy-safe log: NEVER log the URL or coordinates
        logEvent(
          `GMAPS_PARSE env=${envName} origin=${originSource(parsed.origin)} wps=${parsed.waypoints.length} preview=${Boolean(routePreview)} -> 200`
        );
        return jsonResponse(200, { ...parsed, ...selection, routePreview });
      }

      // Sender status check — standardized contract: `paired` is always a top-level JSON boolean
      if (method === "GET" && pathname === "/api/inbox/status") {
        const tok = extractBearerToken(request);
        const watch = await store.authenticateSender(tok);
        if (!watch) {
          return jsonResponse(401, {
            paired: false,
            watchLabel: "",
            pending: false,
            state: "unpaired",
            inbox: null,
            error: "sender_unauthorized",
            message: "Khóa gửi không còn hiệu lực hoặc chưa ghép nối. Cập nhật phím tắt từ web đã ghép.",
          });
        }
        const summary = await store.getInboxSummary(watch.watchId);
        const state = !summary || summary.expired ? "empty" : summary.acked ? "received" : "pending";
        const inboxState = !summary ? null : summary.expired ? "expired" : summary.acked ? "received" : "pending";
        return jsonResponse(200, {
          paired: true,
          watchId: watch.watchId,
          watchLabel: watch.watchLabel || defaultWatchLabel(watch.watchId),
          pending: state === "pending",
          state,
          inbox: summary
            ? {
                ...summary,
                state: inboxState,
                destinationLabel: /\d/.test(summary.destinationLabel)
                  ? ""
                  : summary.destinationLabel.split(",")[0].slice(0, 14),
              }
            : null,
        });
      }

      // Sender puts a new route into watch inbox (either confirmed points OR Google Maps link from iPhone Shortcut)
      if (method === "POST" && pathname === "/api/inbox/send") {
        const tok = extractBearerToken(request);
        const watch = await store.authenticateSender(tok);
        if (!watch) {
          return jsonResponse(401, { error: "sender_unauthorized", message: "Khóa gửi không còn hiệu lực. Cập nhật phím tắt từ web đã ghép." });
        }
        const ipAllowed = await store.allowRate(ip, "inbox_send", 10);
        const globalAllowed = ipAllowed ? await store.allowRate("__global__", "global_create_route", 30) : false;
        if (!ipAllowed || !globalAllowed) {
          return jsonResponse(
            429,
            { error: "rate_limited", message: "Gửi tuyến quá nhanh (fair-use)." },
            { "Retry-After": "60" }
          );
        }

        const t0 = Date.now();
        const body = await readJson(request);
        if (body.expectedWatchLabel && body.expectedWatchLabel !== (watch.watchLabel || defaultWatchLabel(watch.watchId))) {
          return jsonResponse(409,{ok:false,error:"wrong_watch",message:"Sai đồng hồ. Kiểm tra tên và khóa gửi trên web."});
        }
        let start = null;
        let end = null;
        let waypoints = [];
        let startLabel = "";
        let endLabel = "";
        let warnings = [];
        let selection = {vehicleMode:vehicleFor(body.vehicleMode), vehicleSource:plannerSource(body)};
        let source = "user_selected";

        if (typeof body.googleMapsUrl === "string" && body.googleMapsUrl.trim()) {
          const parsed = await parseAndGeocodeGoogleMapsUrl(body.googleMapsUrl, {
            mode: "shortcut",
            currentLocation: isValidCoord(body.currentLocation) ? body.currentLocation : null,
            fetchFn,
            geocodeFn,
          });
          source = originSource(parsed.origin);
          selection = resolveVehicle(body, parsed.originalTravelMode);
          start = { lat: parsed.origin.lat, lon: parsed.origin.lon };
          end = { lat: parsed.destination.lat, lon: parsed.destination.lon };
          waypoints = parsed.waypoints.map((w) => ({ lat: w.lat, lon: w.lon }));
          startLabel = parsed.origin.label || "";
          endLabel = parsed.destination.label || "";
          warnings = parsed.warnings || [];
          if (!parsed.originalTravelMode && body.vehicleMode == null) warnings.push("Thiếu phương tiện. Dự kiến " + selection.vehicleNotice);
        } else {
          if (!isValidCoord(body.start) || !isValidCoord(body.end)) {
            return jsonResponse(400, {
              error: "invalid_coords",
              message: "Cần truyền googleMapsUrl hoặc đủ tọa độ start/end hợp lệ.",
            });
          }
          start = { lat: body.start.lat, lon: body.start.lon };
          end = { lat: body.end.lat, lon: body.end.lon };
          waypoints = normalizeWaypoints(body.waypoints);
          startLabel = typeof body.startLabel === "string" ? body.startLabel : "";
          endLabel = typeof body.endLabel === "string" ? body.endLabel : "";
          warnings = Array.isArray(body.warnings) ? body.warnings.slice(0, 4).map(String) : [];
        }

        const nextVer = (Number(watch.version) || 0) + 1;
        const inboxCode = `IBX${String(nextVer).padStart(3, "0")}`;
        const built = await buildPackagedRoute({ start, end, waypoints, startLabel, endLabel, code: inboxCode, originSource: source, ...selection, mask: body.alertMask });
        const ttlSec =
          typeof body.ttlSec === "number" && Number.isFinite(body.ttlSec)
            ? Math.max(2, Math.min(INBOX_TTL_SEC, Math.floor(body.ttlSec)))
            : INBOX_TTL_SEC;

        built.pkg.source = body.googleMapsUrl ? "shortcut" : "web";
        const summary = await store.putInboxRoute(
          watch.watchId,
          built.pkg,
          { destinationLabel: endLabel || "Điểm đến" },
          ttlSec
        );

        if (!summary) return jsonResponse(409, {ok:false,error:"inbox_changed",message:"Hộp thư vừa thay đổi. Hãy gửi lại."});
        // Privacy-safe log: NEVER log URLs, coordinates, labels, or tokens
        logEvent(
          `INBOX_SEND origin=${source} env=${envName} watch=${watch.watchId.slice(0, 8)} ver=${summary.version} ` +
          `dist=${summary.totalDistM}m dur=${summary.durationSec}s ` +
          `rChunks=${summary.routeChunks} sChunks=${summary.streetChunks} ms=${Date.now() - t0}`
        );

        const resBody = {
          ok: true,
          watchLabel: watch.watchLabel || defaultWatchLabel(watch.watchId),
          version: summary.version,
          createdAt: summary.createdAt,
          source: summary.source,
          state: "pending",
          ...selection,
          originSource: source,
          destinationLabel: summary.destinationLabel,
          totalDistM: summary.totalDistM,
          durationSec: summary.durationSec,
          routeChunks: summary.routeChunks,
          streetChunks: summary.streetChunks,
          expiresAt: summary.expiresAt,
          warnings,
          routingSource: built.pkg.routingSource,
          routingDiagnostics: built.routingDiagnostics,
          message: "Đã vào hộp thư " + (watch.watchLabel || defaultWatchLabel(watch.watchId)) + " · " +
            (selection.vehicleNotice || selection.vehicleMode) + ". Mở GarMap trên đồng hồ để nhận.",
        };
        if (body.includePreview === true) {
          resBody.manifest = manifestWithTileToken(built.pkg, { version: summary.version });
          resBody.geojson = built.geojson;
          resBody.corridorGeojson = built.corridorGeojson;
          resBody.maneuvers = built.pkg.maneuvers;
          resBody.alerts = built.alerts;
        }
        return jsonResponse(201, resBody);
      }

      // Delete pending route in inbox
      if (method === "DELETE" && pathname === "/api/inbox/pending") {
        const tok = extractBearerToken(request);
        const watch = await store.authenticateSender(tok);
        if (!watch) {
          return jsonResponse(401, { error: "sender_unauthorized" });
        }
        const deleted = await store.deleteInboxPending(watch.watchId);
        logEvent(`INBOX_DELETE env=${envName} watch=${watch.watchId.slice(0, 8)} deleted=${deleted}`);
        return jsonResponse(200, { deleted });
      }

      // Rotate/revoke sender token (watch stays paired)
      if (method === "POST" && pathname === "/api/pair/rotate-sender") {
        const tok = extractBearerToken(request);
        const watch = await store.authenticateSender(tok);
        if (!watch) {
          return jsonResponse(401, { error: "sender_unauthorized" });
        }
        const rotated = await store.rotateSenderToken(watch.watchId);
        if (!rotated) return jsonResponse(404, { error: "not_found" });
        logEvent(`PAIR_ROTATE_SENDER env=${envName} watch=${watch.watchId.slice(0, 8)} -> 200`);
        return jsonResponse(200, rotated);
      }

      // Full unpair (invalidates both watch and sender tokens and deletes inbox)
      if (method === "POST" && pathname === "/api/pair/unpair") {
        const tok = extractBearerToken(request);
        const watch = await store.authenticateSender(tok);
        if (!watch) {
          return jsonResponse(401, { error: "sender_unauthorized" });
        }
        await store.unpairWatch(watch.watchId);
        logEvent(`PAIR_UNPAIR env=${envName} watch=${watch.watchId.slice(0, 8)} -> 200`);
        return jsonResponse(200, { unpaired: true });
      }

      // Watch polls inbox once on launch / manual retry
      if ((method === "GET" || method === "POST") && pathname === "/api/watch/inbox") {
        const tok = extractBearerToken(request);
        const watch = await store.authenticateWatch(tok);
        if (!watch) {
          return jsonResponse(401, { error: "watch_unauthorized" });
        }
        const wLabel = watch.watchLabel || defaultWatchLabel(watch.watchId);
        if (!watch.paired) {
          return jsonResponse(200, { paired: false, watchLabel: wLabel, hasUpdate: false, version: 0, acked: true });
        }
        const lookup = await store.getInboxPackage(watch.watchId);
        if (lookup.status !== "ok") {
          return jsonResponse(200, {
            paired: true,
            watchLabel: wLabel,
            hasUpdate: false,
            version: Number(watch.version) || 0,
            acked: true,
          });
        }
        const { summary, pkg } = lookup;
        if (summary.acked) {
          return jsonResponse(200, {
            paired: true,
            watchLabel: wLabel,
            hasUpdate: false,
            version: summary.version,
            acked: true,
          });
        }
        // A watch choice can change geometry. Keep the original package for GET/old clients.
        let selected = pkg, pendingVehicleMode = pkg.vehicleMode, variantMode = "";
        if (method === "POST") {
          const prefs = await readJson(request);
          const override = prefs.nextVehicleMode;
          const saved = pkg.vehicleSource === "fallback" ? prefs.savedVehicleMode : null;
          const mode = vehicleFor(override ?? saved ?? pkg.vehicleMode);
          const source = override ? "watch" : saved ? "saved" : pkg.vehicleSource;
          if (mode !== (pkg.vehicleMode ?? "motorcycle") && !prefs.defer) {
            if (pkg.variant?.vehicleMode !== mode) {
              if (!await store.allowRate(watch.watchId, "watch_vehicle", 6) ||
                  !await store.allowRate("__global__", "global_create_route", 30)) {
                return jsonResponse(429, {error:"rate_limited"});
              }
              const stops = [];
              const flat = pkg.waypointsFlat ?? [];
              for (let i = 0; i + 2 < flat.length; i += 3) stops.push({lat:flat[i]/1e5, lon:flat[i+1]/1e5});
              const built = await buildPackagedRoute({
                start: {lat:pkg.originLatE5/1e5, lon:pkg.originLonE5/1e5},
                end: {lat:pkg.destLatE5/1e5, lon:pkg.destLonE5/1e5},
                waypoints:stops, mask:pkg.requestedAlertMask ?? pkg.alertMask, code:pkg.code,
                vehicleMode:mode, vehicleSource:source, originSource:pkg.originSource
              });
              pkg.variant = {...built.pkg, endLabel:pkg.endLabel, source:pkg.source, createdAt:pkg.createdAt, expiresAt:pkg.expiresAt};
              if (!await store.saveInboxVariant(watch.watchId, summary.version, pkg)) {
                return jsonResponse(409, {error:"inbox_changed"});
              }
            }
            selected = pkg.variant;
            variantMode = mode;
          }
          pendingVehicleMode = mode;
          if (!prefs.defer) selected = {...selected, vehicleSource:source};
        }
        logEvent(`WATCH_INBOX env=${envName} watch=${watch.watchId.slice(0, 8)} ver=${summary.version} -> update`);
        return jsonResponse(200, {
          paired: true,
          watchLabel: wLabel,
          hasUpdate: true,
          version: summary.version,
          acked: false,
          pendingVehicleMode,
          manifest: manifestWithTileToken(selected, { version: summary.version, variantMode }),
        });
      }

      // Watch downloads chunk from its latest inbox route package
      const inboxChkMatch = pathname.match(/^\/api\/watch\/inbox\/chunks\/(route|streets)\/(\d+)$/);
      if (method === "GET" && inboxChkMatch) {
        const tok = extractBearerToken(request);
        const watch = await store.authenticateWatch(tok);
        if (!watch) {
          return jsonResponse(401, { error: "watch_unauthorized" });
        }
        const kind = inboxChkMatch[1];
        const idx = Number(inboxChkMatch[2]);
        const verParam = url.searchParams.get("ver");
        const ver = verParam !== null ? Number(verParam) : null;
        const lookup = await store.getInboxPackage(watch.watchId, ver);
        if (lookup.status === "not_found") return jsonResponse(404, { error: "not_found" });
        if (lookup.status === "expired") return jsonResponse(410, { error: "expired" });

        const variant = url.searchParams.get("variant");
        const packet = variant ? lookup.pkg.variant : lookup.pkg;
        if (!packet || (variant && variant !== packet.vehicleMode)) return jsonResponse(409, {error:"inbox_changed"});
        const arr = kind === "route" ? packet.routeChunks : packet.streetChunks;
        if (!Number.isInteger(idx) || idx < 0 || idx >= arr.length) {
          return jsonResponse(404, { error: "chunk_out_of_range" });
        }
        const envelope = { ...arr[idx] };
        logEvent(
          `WATCH_CHUNK env=${envName} watch=${watch.watchId.slice(0, 8)} ver=${lookup.version} ${kind}[${idx}] -> 200`
        );
        return jsonResponse(200, envelope);
      }

      // Watch acknowledges successful download + decode of inbox version
      if (method === "POST" && pathname === "/api/watch/inbox/ack") {
        const tok = extractBearerToken(request);
        const watch = await store.authenticateWatch(tok);
        if (!watch) {
          return jsonResponse(401, { error: "watch_unauthorized" });
        }
        const body = await readJson(request);
        const ver = Number(body.version);
        if (!Number.isInteger(ver) || ver <= 0) {
          return jsonResponse(400, { error: "invalid_version" });
        }
        const updated = await store.ackInboxVersion(watch.watchId, ver, body.vehicleMode);
        if (!updated) {
          return jsonResponse(404, { error: "version_not_found" });
        }
        logEvent(`WATCH_ACK env=${envName} watch=${watch.watchId.slice(0, 8)} ver=${ver} -> 200`);
        return jsonResponse(200, { ok: true, version: ver, acked: true });
      }

      // =========================================================================
      // GarMap 0.4.1: Auto-Reroute (reuses exact v1 route/streets chunk pipeline)
      // Privacy: NEVER logs current, destination, or waypoint coordinates!
      // =========================================================================
      if (method === "POST" && pathname === "/api/reroute") {
        const body = await readJson(request);
        const tok = extractBearerToken(request);
        let callerKey = null;

        if (tok) {
          const watch = await store.authenticateWatch(tok);
          if (watch) {
            callerKey = `w:${watch.watchId.slice(0, 8)}`;
          }
        }
        if (!callerKey && typeof body.routeCode === "string" && body.routeCode.trim().length >= 3) {
          const lookup = await store.get(body.routeCode.trim().toUpperCase());
          if (lookup.status === "ok") {
            callerKey = `r:${lookup.pkg.code}`;
          }
        }
        if (!callerKey) {
          return jsonResponse(401, {
            error: "reroute_unauthorized",
            message: "Cần token đồng hồ hợp lệ hoặc mã tuyến đang hiệu lực để tính lại tuyến.",
          });
        }

        const ipOk = await store.allowRate(ip, "reroute_ip", 6);
        const callerOk = ipOk ? await store.allowRate(callerKey, "reroute_caller", 6) : false;
        const globalOk = callerOk ? await store.allowRate("__global__", "global_create_route", 30) : false;
        if (!ipOk || !callerOk || !globalOk) {
          return jsonResponse(
            429,
            { error: "rate_limited", message: "Tính lại tuyến quá nhanh, thử lại sau." },
            { "Retry-After": "20" }
          );
        }

        if (!isValidCoord(body.current) || !isValidCoord(body.destination)) {
          return jsonResponse(400, {
            error: "invalid_coords",
            message: "Tọa độ hiện tại hoặc điểm đến không hợp lệ.",
          });
        }

        const waypoints = normalizeWaypoints(body.waypoints);
        const straightM = haversineDistM(body.current, body.destination);
        if (straightM < REROUTE_MIN_DIST_M && waypoints.length === 0) {
          return jsonResponse(400, {
            error: "already_near_destination",
            message: "Đã gần tới đích, không cần tính lại tuyến.",
          });
        }
        if (straightM > REROUTE_MAX_DIST_M) {
          return jsonResponse(400, {
            error: "route_too_long",
            message: "Khoảng cách tính lại quá xa (> 120 km).",
          });
        }

        const t0 = Date.now();
        const guardKey = `${callerKey}:${vehicleFor(body.vehicleMode)}`;
        const prevRr = rerouteGuard.get(guardKey);
        if (
          prevRr &&
          t0 - prevRr.atMs < 15_000 &&
          haversineDistM(body.current, prevRr.cur) < 35 &&
          haversineDistM(body.destination, prevRr.dest) < 20
        ) {
          logEvent(`REROUTE_DEDUP env=${envName} code=${prevRr.code} -> 200`);
          return jsonResponse(200, {
            code: prevRr.code,
            manifest: prevRr.manifest,
            routingSource: prevRr.manifest.routingSource,
            routingDiagnostics: {
              provider: prevRr.manifest.routingSource,
              fallbackUsed: Boolean(prevRr.routingDiagnostics?.fallbackUsed),
              fallbackReason: prevRr.routingDiagnostics?.fallbackReason || null,
              cacheHit: true,
              deduped: true,
              estimatedTransactions: 0,
            },
          });
        }

        const code = await store.generateCode();
        const built = await buildPackagedRoute({
          vehicleSource: "watch",
          originSource: "gps",
          start: { lat: body.current.lat, lon: body.current.lon },
          end: { lat: body.destination.lat, lon: body.destination.lon },
          waypoints,
          vehicleMode: vehicleFor(body.vehicleMode),
          vehicleSource: plannerSource(body),
          mask: body.alertMask,
          startLabel: "",
          endLabel: "",
          code,
        });
        const saved = await store.create(built.pkg, REROUTE_TTL_SEC);
        const manifest = manifestWithTileToken(saved);
        if (rerouteGuard.size > 200) {
          const oldest = rerouteGuard.keys().next().value;
          if (oldest !== undefined) rerouteGuard.delete(oldest);
        }
        rerouteGuard.set(guardKey, {
          atMs: t0,
          cur: { lat: body.current.lat, lon: body.current.lon },
          dest: { lat: body.destination.lat, lon: body.destination.lon },
          code: saved.code,
          manifest,
          routingDiagnostics: built.routingDiagnostics,
        });

        // Privacy-safe log: ZERO coordinates or tokens
        logEvent(
          `REROUTE env=${envName} code=${saved.code} src=${saved.routingSource} wps=${waypoints.length} ` +
          `dist=${saved.totalDistM}m dur=${saved.durationSec}s ` +
          `rChunks=${manifest.routeChunks} sChunks=${manifest.streetChunks} ms=${Date.now() - t0}`
        );

        return jsonResponse(201, {
          code: saved.code,
          manifest,
          routingSource: saved.routingSource,
          routingDiagnostics: built.routingDiagnostics,
        });
      }

      // Route manifest
      const manMatch = pathname.match(/^\/api\/routes\/([A-Za-z0-9_-]{3,16})\/manifest$/);
      if (method === "GET" && manMatch) {
        const lookup = await store.get(manMatch[1]);
        if (lookup.status === "not_found") {
          logEvent(`MANIFEST code=${manMatch[1].toUpperCase()} -> 404`);
          return jsonResponse(404, { error: "not_found", message: "Mã tuyến không tồn tại." });
        }
        if (lookup.status === "expired") {
          logEvent(`MANIFEST code=${manMatch[1].toUpperCase()} -> 410`);
          return jsonResponse(410, { error: "expired", message: "Mã tuyến đã hết hạn." });
        }
        const p = lookup.pkg;
        logEvent(`MANIFEST code=${p.code} -> 200`);
        return jsonResponse(200, manifestWithTileToken(p));
      }

      // Route chunk
      const chkMatch = pathname.match(/^\/api\/routes\/([A-Za-z0-9_-]{3,16})\/chunks\/(route|streets)\/(\d+)$/);
      if (method === "GET" && chkMatch) {
        const code = chkMatch[1].toUpperCase();
        const kind = chkMatch[2];
        const idx = Number(chkMatch[3]);
        const lookup = await store.get(code);
        if (lookup.status === "not_found") return jsonResponse(404, { error: "not_found" });
        if (lookup.status === "expired") return jsonResponse(410, { error: "expired" });

        const arr = kind === "route" ? lookup.pkg.routeChunks : lookup.pkg.streetChunks;
        if (!Number.isInteger(idx) || idx < 0 || idx >= arr.length) {
          return jsonResponse(404, { error: "chunk_out_of_range" });
        }

        const envelope = { ...arr[idx] };
        if (!isProduction) {
          const delayMs = await store.getDelayMs();
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          const faultKey = `${code}:${kind}:${idx}`;
          const shouldCorrupt = (await store.consumeCorruptFault(faultKey)) || url.searchParams.get("corrupt") === "1";
          if (shouldCorrupt) {
            envelope.cs = (envelope.cs ^ 0x1357) >>> 0;
            logEvent(`CHUNK code=${code} ${kind}[${idx}] -> 200 (CORRUPTED_FAULT)`);
            return jsonResponse(200, envelope);
          }
        }

        logEvent(`CHUNK code=${code} ${kind}[${idx}] -> 200 bytes=${Buffer.byteLength(envelope.d, "utf8")}`);
        return jsonResponse(200, envelope);
      }

      // Delete route package
      const delMatch = pathname.match(/^\/api\/routes\/([A-Za-z0-9_-]{3,16})$/);
      if (method === "DELETE" && delMatch) {
        const ok = await store.delete(delMatch[1]);
        logEvent(`DELETE code=${delMatch[1].toUpperCase()} -> ${ok ? 200 : 404}`);
        if (!ok) return jsonResponse(404, { error: "not_found" });
        return jsonResponse(200, { deleted: true });
      }

      // Protected fault injection helper (NEVER available on production)
      if (method === "POST" && pathname === "/api/dev/fault") {
        const gate = canAccessDevFault(request, ip);
        if (!gate.allowed) {
          return jsonResponse(gate.status, { error: gate.error });
        }
        const body = await readJson(request);
        if (body.action === "corrupt_chunk") {
          const key = `${String(body.code).toUpperCase()}:${body.kind}:${Number(body.idx)}`;
          const count = await store.setCorruptFault(key, body.count ?? 1);
          return jsonResponse(200, { ok: true, key, count });
        }
        if (body.action === "seed_expired") {
          const code = String(body.code || "EXPRD1").toUpperCase();
          await store.create({
            code,
            v: PROTOCOL_VERSION,
            expiresAt: Math.floor(Date.now() / 1000) - 60,
            originLatE5: 2102400,
            originLonE5: 10585700,
            cosLatE4: 9334,
            totalDistM: 100,
            durationSec: 20,
            routeVerts: 2,
            maneuverCount: 1,
            streetSegs: 0,
            routeBytes: 0,
            streetBytes: 0,
            routeChunks: [],
            streetChunks: [],
            maneuvers: [],
          });
          return jsonResponse(200, { ok: true, code });
        }
        if (body.action === "delay_chunks") {
          const chunkDelayMs = await store.setDelayMs(body.ms);
          return jsonResponse(200, { ok: true, chunkDelayMs });
        }
        if (body.action === "clear_faults") {
          await store.clearFaults();
          return jsonResponse(200, { ok: true });
        }
        return jsonResponse(400, { error: "unknown_action" });
      }

      return jsonResponse(404, { error: "not_found" });
    } catch (err) {
      const status = err.status || 500;
      const error = status === 503 ? "storage_unavailable" :
        typeof err.code === "string" && /^[a-z][a-z0-9_]+$/.test(err.code) ? err.code : "server_error";
      const detail = error === "invalid_vehicle" && typeof err.detail === "string" && /^[a-z0-9_:-]{1,24}$/i.test(err.detail)
        ? ` detail=${err.detail}` : "";
      logEvent(`ERROR ${method} status=${status} code=${error}${detail}`);
      const safeMsg = redactSecret(
        redactSecret(err.message, env.VIETMAP_API_KEY || ""),
        env.VIETMAP_TILE_KEY || ""
      );
      return jsonResponse(status, {
        error,
        message: error === "server_error" && status >= 500 ? "Không xử lý được yêu cầu." : safeMsg,
      });
    }
  };
}
