import { computeCumDistances, projectOntoRoute } from "./protocol.mjs";
import vietnam from "../osm/vietnam-traffic.json" with { type: "json" };

export const MAX_ALERTS = 40;
export const ALL_ALERT_TYPES = 127;
const CELL = 2000; // 0.02 degrees in E5
const SOURCE = "OpenStreetMap";
const SPEED_LIMIT = 3;

export function normalizeAlertMask(mask) {
  return Number.isInteger(mask) && mask >= 0 && mask <= ALL_ALERT_TYPES ? mask : ALL_ALERT_TYPES;
}

function cellKey(y, x) {
  return y * 20000 + x;
}

function visitCells(a, b, padding, visit) {
  const south = Math.floor((Math.min(a[0], b[0]) - padding) / CELL);
  const north = Math.floor((Math.max(a[0], b[0]) + padding) / CELL);
  const west = Math.floor((Math.min(a[1], b[1]) - padding) / CELL);
  const east = Math.floor((Math.max(a[1], b[1]) + padding) / CELL);
  for (let y = south; y <= north; y++) {
    for (let x = west; x <= east; x++) visit(cellKey(y, x));
  }
}

export function indexTrafficSnapshot(snapshot) {
  const points = new Map();
  const roads = new Map();
  const add = (index, key, entry) => {
    const items = index.get(key);
    if (items) items.push(entry);
    else index.set(key, [entry]);
  };
  for (const point of snapshot.points ?? []) {
    const coords = point.slice(2, 4);
    visitCells(coords, coords, 0, (key) => add(points, key, point));
  }
  for (const [forward, backward, id, coords] of snapshot.ways ?? []) {
    for (let i = 2; i < coords.length; i += 2) {
      const a = coords.slice(i - 2, i);
      const b = coords.slice(i, i + 2);
      if (a[0] === b[0] && a[1] === b[1]) continue;
      const segment = { a, b, forward, backward, id };
      visitCells(a, b, 9, (key) => add(roads, key, segment));
    }
  }
  return { updatedAt: snapshot.updatedAt ?? null, points, roads };
}

let indexedVietnam;
function deg(x, y) {
  return (Math.atan2(x, y) * 180 / Math.PI + 360) % 360;
}

function angleBetween(a, b) {
  return Math.abs((a - b + 540) % 360 - 180);
}

function toMeters(proj, [lat, lon]) {
  return proj.toMeters(lat / 1e5, lon / 1e5);
}

function nearestSpeed(proj, roads, x, y, bearing, cache) {
  const [lat, lon] = proj.toLatLon(x, y);
  const key = cellKey(Math.floor(lat * 1e5 / CELL), Math.floor(lon * 1e5 / CELL));
  let best = null;
  let conflicting = false;
  for (const road of roads.get(key) || []) {
    let line = cache.get(road);
    if (!line) {
      const [ax, ay] = toMeters(proj, road.a);
      const [bx, by] = toMeters(proj, road.b);
      const dx = bx - ax, dy = by - ay;
      line = { ax, ay, dx, dy, lenSq: dx * dx + dy * dy, bearing: deg(dx, dy) };
      cache.set(road, line);
    }
    const { ax, ay, dx, dy, lenSq } = line;
    if (lenSq <= 0) continue;
    const angle = angleBetween(bearing, line.bearing);
    if (angle > 25 && angle < 155) continue;
    const limit = angle <= 25 ? road.forward : road.backward;
    const fraction = ((x - ax) * dx + (y - ay) * dy) / lenSq;
    if (!limit || fraction < 0 || fraction > 1) continue;
    const distance = Math.hypot(x - ax - fraction * dx, y - ay - fraction * dy);
    if (distance > 6) continue;
    if (!best || distance < best.distance - 2) {
      best = { distance, limit, id: road.id };
      conflicting = false;
    } else if (Math.abs(best.distance - distance) <= 2 && best.limit !== limit) {
      conflicting = true;
    }
  }
  return conflicting ? null : best;
}

function speedRanges(routePts, cumDist, proj, roads) {
  const ranges = [];
  const cache = new Map();
  let active = null;
  for (let i = 0; i < cumDist.length - 1; i++) {
    const x0 = routePts[i * 2], y0 = routePts[i * 2 + 1];
    const dx = routePts[i * 2 + 2] - x0, dy = routePts[i * 2 + 3] - y0;
    const length = cumDist[i + 1] - cumDist[i];
    const pieces = Math.ceil(length / 16);
    const direction = deg(dx, dy);
    for (let j = 0; j < pieces; j++) {
      const f = (j + 0.5) / pieces;
      const found = nearestSpeed(proj, roads, x0 + f * dx, y0 + f * dy, direction, cache);
      if (!found || found.limit !== active?.limit) {
        if (active && active.endM - active.distanceM >= 35) ranges.push(active);
        active = found ? {
          type: SPEED_LIMIT, osmId: found.id, osmType: "way", limit: found.limit, confidence: 1,
          direction: Math.round(direction) % 360, distanceM: Math.round(cumDist[i] + length * j / pieces),
          x: Math.round(x0 + dx * j / pieces), y: Math.round(y0 + dy * j / pieces),
        } : null;
      }
      if (active) active.endM = Math.round(cumDist[i] + length * (j + 1) / pieces);
    }
  }
  if (active && active.endM - active.distanceM >= 35) ranges.push(active);
  return ranges;
}

export function collectRouteAlerts(shape, proj, routePts, mask, index) {
  if (!mask) return { items: [], source: SOURCE, updatedAt: vietnam.updatedAt ?? null, truncated: false };
  index ??= indexedVietnam ??= indexTrafficSnapshot(vietnam);
  const enabled = (type) => Boolean(mask & (1 << (type - 1)));
  const cells = new Set();
  for (let i = 1; i < shape.length; i++) {
    visitCells(shape[i - 1].map((n) => n * 1e5), shape[i].map((n) => n * 1e5), 26, (key) => cells.add(key));
  }
  const cumDist = computeCumDistances(routePts);
  const items = [];
  const onRoute = (position) => projectOntoRoute(routePts, cumDist, ...toMeters(proj, position));
  for (const cell of cells) {
    for (const [type, id, lat, lon, limit, direction, confidence, from, to] of index.points.get(cell) || []) {
      if (!enabled(type)) continue;
      const position = [lat, lon];
      const at = onRoute(position);
      const along = at.segIdx * 2;
      const bearing = deg(routePts[along + 2] - routePts[along], routePts[along + 3] - routePts[along + 1]);
      const related = from.length > 0;
      const maxDistance = related ? 22 : direction >= 0 ? 12 : 7;
      if (at.distFromRouteM > maxDistance || (direction >= 0 && angleBetween(bearing, direction) > 40)) continue;
      if (related) {
        const approach = onRoute(from);
        const deltaM = at.progressM - approach.progressM;
        if (approach.distFromRouteM > 8 || deltaM < 3 || deltaM > 450) continue;
        if (to.length) {
          const departure = onRoute(to);
          if (departure.distFromRouteM > 8 || departure.progressM < at.progressM + 3) continue;
        }
      }
      const distanceM = Math.round(at.progressM);
      const [x, y] = toMeters(proj, position);
      items.push({
        type, osmId: Math.abs(id), osmType: related ? "relation" : "node",
        x, y, distanceM, endM: distanceM, limit, confidence,
        direction: related ? Math.round(bearing) % 360 : direction,
      });
    }
  }
  items.sort((a, b) => b.confidence - a.confidence || a.distanceM - b.distanceM);
  const points = [];
  for (const item of items) {
    if (!points.some((p) => p.type === item.type && Math.abs(p.distanceM - item.distanceM) < 25)) {
      points.push(item);
    }
  }
  points.sort((a, b) => (a.type > 2) - (b.type > 2) || a.distanceM - b.distanceM);
  const speed = enabled(SPEED_LIMIT) ? speedRanges(routePts, cumDist, proj, index.roads) : [];
  const all = [...points, ...speed];
  const selected = all.slice(0, MAX_ALERTS).sort((a, b) => a.distanceM - b.distanceM || a.type - b.type);
  return {
    source: SOURCE,
    updatedAt: index.updatedAt,
    truncated: all.length > MAX_ALERTS,
    items: selected.map((item) => {
      const [lat, lon] = proj.toLatLon(item.x, item.y);
      return { ...item, lat: Number(lat.toFixed(5)), lon: Number(lon.toFixed(5)) };
    }),
  };
}
