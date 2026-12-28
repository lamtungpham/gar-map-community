// Fetch and clip OpenStreetMap corridor streets & distributed labels from OpenFreeMap vector tiles.
// Source & License: © OpenMapTiles © OpenStreetMap contributors (ODbL).
// Fair-use limits enforced: hard cap <= 16 tiles, max 2 concurrent, clear User-Agent.
// Does NOT download from tile.openstreetmap.org.

import { VectorTile } from "@mapbox/vector-tile";
import Pbf from "pbf";

const TILEJSON_URL = "https://tiles.openfreemap.org/planet";
const USER_AGENT = "GarMap-Planner/0.5.2 (+https://github.com/lamtungpham/gar-map-community)";
const ZOOM = 14;
const MAX_TILES = 16;
const MAX_CONCURRENT = 2;
const CORRIDOR_M = 220;

const ROAD_LABEL_RADIUS_M = 160;
const POI_LABEL_RADIUS_M = 130;
const WATER_LABEL_RADIUS_M = 200;
const BUCKET_M = 250;
const MAX_ROADS_PER_BUCKET = 3;
const MAX_NEARBY_LABELS = 36;

const POI_CLASSES = new Set([
  "hospital",
  "school",
  "college",
  "university",
  "fuel",
  "park",
  "stadium",
  "bus_station",
  "railway",
  "marketplace",
  "supermarket",
  "mall",
  "place_of_worship",
  "town_hall",
  "bank",
  "cafe",
  "pharmacy",
]);

let cachedTileUrl = null;
let cachedAt = 0;

function lonToTileX(lon, z) {
  return Math.floor(((lon + 180) / 360) * 2 ** z);
}

function latToTileY(lat, z) {
  const rad = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 2 ** z);
}

function tileXYToLatLon(x, y, z, px, py, extent) {
  const n = 2 ** z;
  const lon = ((x + px / extent) / n) * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + py / extent)) / n)));
  const lat = (latRad * 180) / Math.PI;
  return [lat, lon];
}

function classifyRoad(cls) {
  switch (cls) {
    case "motorway":
    case "trunk":
    case "primary":
      return 3;
    case "secondary":
    case "tertiary":
      return 2;
    case "minor":
    case "service":
    case "unclassified":
    case "living_street":
    case "residential":
      return 1;
    default:
      return 0; // drop paths, rails, ferries, transit, etc.
  }
}

function pointToSegDistSq(px, py, x0, y0, x1, y1) {
  const vx = x1 - x0;
  const vy = y1 - y0;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-6) return (px - x0) ** 2 + (py - y0) ** 2;
  const t = Math.max(0, Math.min(1, ((px - x0) * vx + (py - y0) * vy) / lenSq));
  return (px - (x0 + vx * t)) ** 2 + (py - (y0 + vy * t)) ** 2;
}

function distToPolylineM(px, py, pts) {
  let minSq = Infinity;
  const n = Math.floor(pts.length / 2) - 1;
  for (let i = 0; i < n; i++) {
    const dSq = pointToSegDistSq(px, py, pts[i * 2], pts[i * 2 + 1], pts[(i + 1) * 2], pts[(i + 1) * 2 + 1]);
    if (dSq < minSq) minSq = dSq;
  }
  return Math.sqrt(minSq);
}

function projectToPolylineM(px, py, pts, cumDist) {
  let minSq = Infinity;
  let bestAlong = 0;
  const n = Math.floor(pts.length / 2) - 1;
  for (let i = 0; i < n; i++) {
    const x0 = pts[i * 2];
    const y0 = pts[i * 2 + 1];
    const x1 = pts[(i + 1) * 2];
    const y1 = pts[(i + 1) * 2 + 1];
    const vx = x1 - x0;
    const vy = y1 - y0;
    const lenSq = vx * vx + vy * vy;
    const t = lenSq < 1e-6 ? 0 : Math.max(0, Math.min(1, ((px - x0) * vx + (py - y0) * vy) / lenSq));
    const dSq = (px - (x0 + vx * t)) ** 2 + (py - (y0 + vy * t)) ** 2;
    if (dSq < minSq) {
      minSq = dSq;
      bestAlong = (cumDist[i] ?? 0) + Math.sqrt(lenSq) * t;
    }
  }
  return { distance: Math.sqrt(minSq), alongM: bestAlong };
}

function buildCumDist(pts) {
  const count = Math.floor(pts.length / 2);
  const cum = new Array(count).fill(0);
  for (let i = 1; i < count; i++) {
    const dx = pts[i * 2] - pts[(i - 1) * 2];
    const dy = pts[i * 2 + 1] - pts[(i - 1) * 2 + 1];
    cum[i] = cum[i - 1] + Math.hypot(dx, dy);
  }
  return cum;
}

function rdpSimplifyLine(pts, tolM) {
  if (pts.length <= 2) return pts;
  const keep = new Set([0, pts.length - 1]);
  const stack = [[0, pts.length - 1]];
  while (stack.length > 0) {
    const [s, e] = stack.pop();
    let maxD = 0;
    let maxIdx = -1;
    for (let k = s + 1; k < e; k++) {
      const d = Math.sqrt(pointToSegDistSq(pts[k][0], pts[k][1], pts[s][0], pts[s][1], pts[e][0], pts[e][1]));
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
  return pts.filter((_, idx) => keep.has(idx));
}

async function getTileUrlTemplate() {
  if (cachedTileUrl && Date.now() - cachedAt < 3600_000) return cachedTileUrl;
  const res = await fetch(TILEJSON_URL, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`OpenFreeMap TileJSON HTTP ${res.status}`);
  const tj = await res.json();
  const tpl = tj?.tiles?.[0];
  if (!tpl) throw new Error("OpenFreeMap TileJSON missing tiles[0]");
  cachedTileUrl = tpl;
  cachedAt = Date.now();
  return tpl;
}

/**
 * Pure helper to select distributed labels from extracted candidates.
 * Each item is formatted as [mx, my, name.slice(0, 24), kind] where kind: 0=road, 1=POI, 2=water.
 */
export function selectDistributedLabels({ roadCandidates = [], poiCandidates = [], waterCandidates = [] }) {
  const buckets = new Map();
  for (const cand of roadCandidates) {
    const bucket = Math.floor(cand.alongM / BUCKET_M);
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(cand);
  }

  const chosenRoads = [];
  const usedRoadKeys = new Set();
  for (const bucket of [...buckets.keys()].sort((a, b) => a - b)) {
    const list = buckets.get(bucket).sort((a, b) => a.distance - b.distance);
    let keptInBucket = 0;
    for (const cand of list) {
      if (keptInBucket >= MAX_ROADS_PER_BUCKET) break;
      const key = `${bucket}:${cand.name.toLowerCase()}`;
      if (usedRoadKeys.has(key)) continue;
      usedRoadKeys.add(key);
      chosenRoads.push(cand);
      keptInBucket++;
    }
  }

  // Deduplicate POIs and water names globally by closest distance
  const dedupByName = (items) => {
    const best = new Map();
    for (const item of items) {
      const k = item.name.toLowerCase();
      if (!best.has(k) || item.distance < best.get(k).distance) {
        best.set(k, item);
      }
    }
    return [...best.values()].sort((a, b) => a.distance - b.distance);
  };

  const chosenWater = dedupByName(waterCandidates).slice(0, 5);
  const chosenPois = dedupByName(poiCandidates).slice(0, 6);

  const roadLimit = Math.max(0, MAX_NEARBY_LABELS - chosenWater.length - chosenPois.length);
  let trimmedRoads = chosenRoads;
  if (chosenRoads.length > roadLimit) {
    trimmedRoads = [];
    const step = chosenRoads.length / roadLimit;
    for (let i = 0; i < roadLimit; i++) {
      trimmedRoads.push(chosenRoads[Math.floor(i * step)]);
    }
  }

  // Prioritize rotated road names first so Vector fallback displays road bearings before POIs.
  const out = [];
  for (const r of trimmedRoads) {
    const bDeg = Number.isInteger(r.bearingDeg) ? r.bearingDeg : -1;
    out.push([r.mx, r.my, r.name.slice(0, 24), 0, bDeg]);
  }
  for (const w of chosenWater) {
    out.push([w.mx, w.my, w.name.slice(0, 24), 2, -1]);
  }
  for (const p of chosenPois) {
    out.push([p.mx, p.my, p.name.slice(0, 24), 1, -1]);
  }
  return out.slice(0, MAX_NEARBY_LABELS);
}

/**
 * Extract distributed road, POI, and water labels from an already-decoded VectorTile.
 */
export function extractLabelsFromVectorTile(vt, x, y, proj, routePts, cumDist) {
  const roadCandidates = [];
  const poiCandidates = [];
  const waterCandidates = [];

  const roadLayer = vt.layers.transportation_name;
  for (let i = 0; i < (roadLayer?.length ?? 0); i++) {
    const feature = roadLayer.feature(i);
    const name = String(feature.properties?.name || "").trim();
    if (feature.type !== 2 || !name || !classifyRoad(feature.properties.class)) continue;
    const ext = feature.extent || 4096;
    for (const line of feature.loadGeometry()) {
      const midIdx = Math.floor(line.length / 2);
      const pt = line[midIdx];
      if (!pt) continue;
      const [mx, my] = proj.toMeters(...tileXYToLatLon(x, y, ZOOM, pt.x, pt.y, ext));
      const { distance, alongM } = projectToPolylineM(mx, my, routePts, cumDist);
      if (distance <= ROAD_LABEL_RADIUS_M) {
        let bearingDeg = -1;
        if (line.length >= 2) {
          const i0 = Math.max(0, midIdx - 1);
          const i1 = Math.min(line.length - 1, i0 + 1);
          const p0 = line[i0];
          const p1 = line[i1];
          const [mx0, my0] = proj.toMeters(...tileXYToLatLon(x, y, ZOOM, p0.x, p0.y, ext));
          const [mx1, my1] = proj.toMeters(...tileXYToLatLon(x, y, ZOOM, p1.x, p1.y, ext));
          const dx = mx1 - mx0;
          const dy = my1 - my0;
          if (dx !== 0 || dy !== 0) {
            bearingDeg = ((Math.round((Math.atan2(dx, dy) * 180) / Math.PI) % 180) + 180) % 180;
          }
        }
        roadCandidates.push({ mx, my, name, distance, alongM, bearingDeg });
      }
    }
  }

  const poiLayer = vt.layers.poi;
  for (let i = 0; i < (poiLayer?.length ?? 0); i++) {
    const feature = poiLayer.feature(i);
    if (feature.type !== 1) continue;
    const cls = String(feature.properties?.class || "").trim();
    if (!POI_CLASSES.has(cls)) continue;
    const name = String(feature.properties?.name || "").trim();
    if (!name) continue;
    const ext = feature.extent || 4096;
    const geom = feature.loadGeometry();
    const pt = geom?.[0]?.[0];
    if (!pt) continue;
    const [mx, my] = proj.toMeters(...tileXYToLatLon(x, y, ZOOM, pt.x, pt.y, ext));
    const distance = distToPolylineM(mx, my, routePts);
    if (distance <= POI_LABEL_RADIUS_M) {
      poiCandidates.push({ mx, my, name, distance });
    }
  }

  const waterLayer = vt.layers.water_name;
  for (let i = 0; i < (waterLayer?.length ?? 0); i++) {
    const feature = waterLayer.feature(i);
    const name = String(feature.properties?.name || "").trim();
    if (!name) continue;
    const ext = feature.extent || 4096;
    const geom = feature.loadGeometry();
    const ring = geom?.[0];
    const pt = ring?.[Math.floor(ring.length / 2)];
    if (!pt) continue;
    const [mx, my] = proj.toMeters(...tileXYToLatLon(x, y, ZOOM, pt.x, pt.y, ext));
    const distance = distToPolylineM(mx, my, routePts);
    if (distance <= WATER_LABEL_RADIUS_M) {
      waterCandidates.push({ mx, my, name, distance });
    }
  }

  return { roadCandidates, poiCandidates, waterCandidates };
}

/**
 * Fetch OSM corridor street segments in local planar integer meters.
 * Returns { nearby, polys: [], segments, tileCount, tileTemplate, source }.
 */
export async function fetchOsmCorridorStreets(shape, proj, routePts, maneuverPts) {
  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  for (const [lat, lon] of shape) {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }

  const buildTiles = (padM) => {
    const pLat = padM / 110540;
    const pLon = padM / (111320 * (proj.cosLatE4 / 10000));
    const list = [];
    for (let x = lonToTileX(minLon - pLon, ZOOM); x <= lonToTileX(maxLon + pLon, ZOOM); x++) {
      for (let y = latToTileY(maxLat + pLat, ZOOM); y <= latToTileY(minLat - pLat, ZOOM); y++) {
        list.push([x, y]);
      }
    }
    return list;
  };
  let tiles = buildTiles(260);
  if (tiles.length > MAX_TILES) {
    tiles = buildTiles(160);
  }
  if (tiles.length > MAX_TILES) {
    throw new Error(`Route bbox requires ${tiles.length} z${ZOOM} tiles (limit ${MAX_TILES})`);
  }

  const tpl = await getTileUrlTemplate();
  const tileBuffers = [];

  let cursor = 0;
  async function worker() {
    while (cursor < tiles.length) {
      const [x, y] = tiles[cursor++];
      const url = tpl.replace("{z}", String(ZOOM)).replace("{x}", String(x)).replace("{y}", String(y));
      const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) continue;
      const buf = new Uint8Array(await res.arrayBuffer());
      tileBuffers.push({ x, y, buf });
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT, tiles.length) }, worker));

  const seen = new Set();
  const candidates = [];
  const roadCandidates = [];
  const poiCandidates = [];
  const waterCandidates = [];
  const cumDist = buildCumDist(routePts);

  for (const { x, y, buf } of tileBuffers) {
    const vt = new VectorTile(new Pbf(buf));
    const labels = extractLabelsFromVectorTile(vt, x, y, proj, routePts, cumDist);
    roadCandidates.push(...labels.roadCandidates);
    poiCandidates.push(...labels.poiCandidates);
    waterCandidates.push(...labels.waterCandidates);

    const layer = vt.layers.transportation;
    if (!layer) continue;

    for (let i = 0; i < layer.length; i++) {
      const feat = layer.feature(i);
      if (feat.type !== 2) continue; // LineString only
      const cls = classifyRoad(feat.properties?.class);
      if (cls === 0) continue;

      const extent = feat.extent || 4096;
      const geom = feat.loadGeometry();
      for (const line of geom) {
        if (line.length < 2) continue;
        const mPts = line.map((pt) => {
          const [lat, lon] = tileXYToLatLon(x, y, ZOOM, pt.x, pt.y, extent);
          return proj.toMeters(lat, lon);
        });
        const simp = rdpSimplifyLine(mPts, 4.0);
        for (let k = 0; k < simp.length - 1; k++) {
          const [x0, y0] = simp[k];
          const [x1, y1] = simp[k + 1];
          if (x0 === x1 && y0 === y1) continue;

          const mx = (x0 + x1) * 0.5;
          const my = (y0 + y1) * 0.5;
          const dRoute = Math.min(
            distToPolylineM(mx, my, routePts),
            distToPolylineM(x0, y0, routePts),
            distToPolylineM(x1, y1, routePts)
          );
          if (dRoute > CORRIDOR_M) continue;

          const key = x0 < x1 || (x0 === x1 && y0 < y1)
            ? `${x0},${y0},${x1},${y1}`
            : `${x1},${y1},${x0},${y0}`;
          if (seen.has(key)) continue;
          seen.add(key);

          let minManD = Infinity;
          for (const [tx, ty] of maneuverPts) {
            const d = Math.hypot(mx - tx, my - ty);
            if (d < minManD) minManD = d;
          }
          const nearTurnBonus = minManD < 65 ? 25 : minManD < 120 ? 10 : 0;
          const score = cls * 40 + nearTurnBonus - dRoute * 0.25;
          candidates.push({ seg: [x0, y0, x1, y1, cls], score });
        }
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return {
    nearby: selectDistributedLabels({ roadCandidates, poiCandidates, waterCandidates }),
    polys: [],
    segments: candidates.map((c) => c.seg),
    tileCount: tileBuffers.length,
    tileTemplate: tpl,
    source: "openfreemap-openmaptiles-odbl",
  };
}
