// FOSSGIS public Valhalla routing client (fair-use: single-flight, >= 1.1s spacing).
// Endpoint: https://valhalla1.openstreetmap.de/route (non-SLA demo/dev server, ODbL OSM data).

import {
  TURN_ARRIVE,
  TURN_LEFT,
  TURN_RIGHT,
  TURN_STRAIGHT,
  TURN_UTURN,
  MAX_ROUTE_VERTS,
} from "./protocol.mjs";

const VALHALLA_URL = "https://valhalla1.openstreetmap.de/route";
const USER_AGENT = "GarMap-Planner/0.4 (+https://garmap.example.com)";
const MIN_GAP_MS = 1100;
export const MAX_WAYPOINTS = 3;

let queueTail = Promise.resolve();
let lastCallAt = 0;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function runSingleFlight(fn) {
  const run = async () => {
    const wait = lastCallAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();
    return fn();
  };
  const next = queueTail.then(run, run);
  queueTail = next.catch(() => {});
  return next;
}

/**
 * Decode Valhalla precision-6 polyline string into [[lat, lon], ...].
 */
export function decodePolyline6(encoded) {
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
    } while (b >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lon += result & 1 ? ~(result >> 1) : result >> 1;

    coords.push([lat / 1e6, lon / 1e6]);
  }
  return coords;
}

/**
 * Map Valhalla numeric maneuver type to GarMap compact turn enum.
 * https://valhalla.github.io/valhalla/api/route/api-reference/#trip-legs-and-maneuvers
 */
export function mapValhallaManeuverType(vType) {
  switch (vType) {
    case 4: // destination
    case 5: // destination right
    case 6: // destination left
      return TURN_ARRIVE;
    case 12: // uturn right
    case 13: // uturn left
      return TURN_UTURN;
    // Valhalla DirectionsLeg.Maneuver.Type (proto/descriptors/directions.proto).
    case 9: case 10: case 11:
    case 18: case 20: case 23: case 37:
      return TURN_RIGHT;
    case 14: case 15: case 16:
    case 19: case 21: case 24: case 38:
      return TURN_LEFT;
    default:
      return TURN_STRAIGHT;
  }
}

export function bearingDeg(p0, p1) {
  const lat1 = (p0[0] * Math.PI) / 180;
  const lat2 = (p1[0] * Math.PI) / 180;
  const dLon = ((p1[1] - p0[1]) * Math.PI) / 180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  let deg = (Math.atan2(y, x) * 180) / Math.PI;
  while (deg < 0) deg += 360;
  while (deg >= 360) deg -= 360;
  return Math.round(deg);
}

/**
 * Perpendicular distance from point p to segment a-b in approximate meters.
 */
function pointSegDistM(p, a, b, cosLat) {
  const kx = 111320 * cosLat;
  const ky = 110540;
  const ax = (a[1] - p[1]) * kx;
  const ay = (a[0] - p[0]) * ky;
  const bx = (b[1] - p[1]) * kx;
  const by = (b[0] - p[0]) * ky;
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-6) return Math.hypot(ax, ay);
  const t = Math.max(0, Math.min(1, (-ax * vx - ay * vy) / lenSq));
  return Math.hypot(ax + vx * t, ay + vy * t);
}

/**
 * Simplify shape while strictly preserving every maneuver vertex index.
 */
export function simplifyPreservingVertices(shape, keepSet, tolM) {
  const cosLat = Math.cos((shape[0][0] * Math.PI) / 180);
  const out = [];
  const oldToNew = new Map();

  let i = 0;
  while (i < shape.length) {
    let j = i + 1;
    while (j < shape.length - 1 && !keepSet.has(j)) j++;

    // Keep start of span
    oldToNew.set(i, out.length);
    out.push(shape[i]);

    // Iterative RDP on interior points (i+1 .. j-1)
    if (j - i > 1) {
      const keep = new Set([i, j]);
      const stack = [[i, j]];
      while (stack.length > 0) {
        const [s, e] = stack.pop();
        let maxD = 0;
        let maxIdx = -1;
        for (let k = s + 1; k < e; k++) {
          const d = pointSegDistM(shape[k], shape[s], shape[e], cosLat);
          if (d > maxD) {
            maxD = d;
            maxIdx = k;
          }
        }
        if (maxD > tolM && maxIdx > s) {
          keep.add(maxIdx);
          stack.push([s, maxIdx], [maxIdx, e]);
        }
      }
      for (let k = i + 1; k < j; k++) {
        if (keep.has(k)) {
          oldToNew.set(k, out.length);
          out.push(shape[k]);
        }
      }
    }
    i = j;
  }
  return { shape: out, oldToNew };
}

/**
 * Request a route from FOSSGIS Valhalla demo server.
 * Supports up to MAX_WAYPOINTS (3) intermediate break stops (max 5 total points).
 */
export async function fetchValhallaMotorcycleRoute(start, end, waypoints = [], { fetchFn = fetch, vehicleMode = "motorcycle" } = {}) {
  const stops = Array.isArray(waypoints) ? waypoints : [];
  if (stops.length > MAX_WAYPOINTS) {
    const err = new Error(`Quá nhiều điểm dừng (tối đa ${MAX_WAYPOINTS} điểm dừng trung gian).`);
    err.status = 400;
    throw err;
  }

  const locations = [
    { lat: start.lat, lon: start.lon, type: "break" },
    ...stops.map((w) => ({ lat: w.lat, lon: w.lon, type: "break" })),
    { lat: end.lat, lon: end.lon, type: "break" },
  ];

  const body = {
    locations,
    costing: vehicleMode,
    costing_options: vehicleMode === "motorcycle" ? {
      motorcycle: {
        use_highways: 0.4,
        use_tolls: 0.5,
      },
    } : undefined,
    directions_options: {
      units: "kilometers",
      language: "vi-VN",
    },
  };

  return runSingleFlight(async () => {
    const res = await fetchFn(VALHALLA_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
        "X-Client-Id": "gar-map-beta-0.4",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      const err = new Error(`Valhalla không tính được tuyến ${vehicleMode}. Hãy kiểm tra điểm đi và thử lại.`);
      err.status = res.status >= 500 ? 502 : 422;
      err.code = "routing_unavailable";
      throw err;
    }

    const json = await res.json();
    const legs = json?.trip?.legs;
    if (!Array.isArray(legs) || legs.length === 0) {
      throw new Error("Valhalla response missing trip leg geometry or maneuvers");
    }

    // Merge all legs into one continuous polyline and maneuver stream without duplicate junction vertices.
    const rawShape = [];
    const rawManeuvers = [];
    const stopRawIndices = [];
    for (let legIdx = 0; legIdx < legs.length; legIdx++) {
      const leg = legs[legIdx];
      if (!leg || !leg.shape || !Array.isArray(leg.maneuvers)) {
        throw new Error(`Valhalla response missing leg[${legIdx}] geometry or maneuvers`);
      }
      const legShape = decodePolyline6(leg.shape);
      if (legShape.length === 0) continue;

      let dropFirst = false;
      if (rawShape.length > 0) {
        const prev = rawShape[rawShape.length - 1];
        const first = legShape[0];
        if (Math.abs(prev[0] - first[0]) < 1e-5 && Math.abs(prev[1] - first[1]) < 1e-5) {
          dropFirst = true;
        }
      }
      const offset = dropFirst ? rawShape.length - 1 : rawShape.length;
      for (let k = dropFirst ? 1 : 0; k < legShape.length; k++) {
        rawShape.push(legShape[k]);
      }

      if (legIdx < legs.length - 1) {
        stopRawIndices.push(Math.max(0, rawShape.length - 1));
      }

      for (let mIdx = 0; mIdx < leg.maneuvers.length; mIdx++) {
        const rm = leg.maneuvers[mIdx];
        // Skip depart maneuver of leg 0 (always) and redundant depart at subsequent leg junctions
        if (mIdx === 0 && (legIdx === 0 ? leg.maneuvers.length > 1 : true)) {
          continue;
        }
        // For intermediate leg arrival, keep as straight/continue or turn marker; only final leg keeps destination.
        const isIntermediateArrive = legIdx < legs.length - 1 && (rm.type === 4 || rm.type === 5 || rm.type === 6);
        const mappedBegin = Math.max(0, (rm.begin_shape_index || 0) + offset);
        rawManeuvers.push({
          ...rm,
          type: isIntermediateArrive ? 1 : rm.type,
          begin_shape_index: mappedBegin,
        });
      }
    }

    if (rawShape.length < 2) {
      throw new Error("Valhalla returned degenerate route shape");
    }

    // Build maneuver & intermediate stop vertex set so simplification never shifts them
    const keepSet = new Set([0, rawShape.length - 1, ...stopRawIndices]);
    for (const m of rawManeuvers) {
      if (typeof m.begin_shape_index === "number") keepSet.add(m.begin_shape_index);
    }

    // Simplify lightly if needed so vertex count stays <= MAX_ROUTE_VERTS
    let tol = 3.0;
    let simplified = simplifyPreservingVertices(rawShape, keepSet, tol);
    while (simplified.shape.length > MAX_ROUTE_VERTS && tol < 30.0) {
      tol += 3.0;
      simplified = simplifyPreservingVertices(rawShape, keepSet, tol);
    }

    const shape = simplified.shape;
    const oldToNew = simplified.oldToNew;

    // Cumulative distances in meters on final shape
    const cumM = new Array(shape.length).fill(0);
    for (let i = 1; i < shape.length; i++) {
      const p0 = shape[i - 1];
      const p1 = shape[i];
      const dLat = ((p1[0] - p0[0]) * Math.PI) / 180;
      const dLon = ((p1[1] - p0[1]) * Math.PI) / 180;
      const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos((p0[0] * Math.PI) / 180) *
          Math.cos((p1[0] * Math.PI) / 180) *
          Math.sin(dLon / 2) ** 2;
      cumM[i] = cumM[i - 1] + 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(a)));
    }

    const maneuvers = [];
    for (let i = 0; i < rawManeuvers.length; i++) {
      const rm = rawManeuvers[i];
      const rawIdx = Math.min(rawShape.length - 1, Math.max(0, rm.begin_shape_index || 0));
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

      // Verbatim street name from Valhalla source (never invented when missing!)
      const streetNames =
        Array.isArray(rm.street_names) && rm.street_names.length > 0
          ? rm.street_names.join(" / ")
          : "";

      maneuvers.push({
        vertexIdx: vIdx,
        turnType: mapValhallaManeuverType(rm.type),
        valhallaType: rm.type,
        instruction: rm.instruction || "",
        streetName: streetNames,
        lat: shape[vIdx][0],
        lon: shape[vIdx][1],
        cumDistM: Math.round(cumM[vIdx]),
        nextDistM: 0,
        exitBearingDeg,
      });
    }

    // Fill nextDistM (distance from this maneuver to the next maneuver)
    for (let i = 0; i < maneuvers.length; i++) {
      if (i + 1 < maneuvers.length) {
        maneuvers[i].nextDistM = Math.max(0, maneuvers[i + 1].cumDistM - maneuvers[i].cumDistM);
      } else {
        maneuvers[i].nextDistM = 0;
      }
    }

    const stopCumDistM = stopRawIndices.map((rawIdx) => {
      const vIdx = oldToNew.get(rawIdx) ?? Math.min(shape.length - 1, Math.round((rawIdx / (rawShape.length - 1)) * (shape.length - 1)));
      return Math.round(cumM[vIdx] || 0);
    });

    return {
      source: "valhalla-fossgis-demo",
      valhallaSummary: {
        distanceKm: json.trip.summary?.length ?? cumM[cumM.length - 1] / 1000,
        durationSec: Math.round(json.trip.summary?.time ?? 0),
      },
      totalDistM: Math.round(cumM[cumM.length - 1]),
      durationSec: Math.round(json.trip.summary?.time ?? 0),
      shape, // [[lat, lon], ...]
      maneuvers,
      stopCumDistM,
      rawVertCount: rawShape.length,
    };
  });
}
