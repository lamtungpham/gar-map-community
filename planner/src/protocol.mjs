// Shared GarMap M2 wire protocol, checksum, projection, chunking, and navigation math.
// Mirrored exactly in Monkey C (source/RouteSync.mc, RouteDecoder.mc, NavSimulator.mc).

export const PROTOCOL_VERSION = 1;
export const MAX_STREET_BYTES = 32768;   // 32 KB encoded corridor streets budget
export const TARGET_CHUNK_BYTES = 2800;  // 2–4 KB per HTTP/Storage chunk
export const MAX_ROUTE_VERTS = 400;
export const MAX_STREET_SEGS = 900;

export const TURN_LEFT = 1;
export const TURN_RIGHT = 2;
export const TURN_STRAIGHT = 3;
export const TURN_ARRIVE = 4;
export const TURN_UTURN = 5;

const EARTH_R_M = 6371000.0;
const DEG2RAD = Math.PI / 180.0;

/**
 * 31-bit non-negative Adler checksum over UTF-8 bytes.
 * Matches Monkey C String.toUtf8Array() exactly (safe inside signed 32-bit Number).
 */
export function adler31(str) {
  const bytes = Buffer.from(str, "utf8");
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + (bytes[i] & 0xff)) % 65521;
    b = (b + a) % 65521;
  }
  return (((b & 0x7fff) << 16) | (a & 0xffff)) >>> 0;
}

/**
 * Create local equirectangular planar projection around (originLat, originLon).
 * Integer scaled params match Watch App 1:1.
 */
export function makeProjection(originLat, originLon) {
  const originLatE5 = Math.round(originLat * 1e5);
  const originLonE5 = Math.round(originLon * 1e5);
  const lat0 = originLatE5 / 1e5;
  const lon0 = originLonE5 / 1e5;
  const cosLatE4 = Math.round(Math.cos(lat0 * DEG2RAD) * 10000);
  const cosLat = cosLatE4 / 10000;
  return {
    originLatE5,
    originLonE5,
    cosLatE4,
    toMeters(lat, lon) {
      const x = Math.round((lon - lon0) * DEG2RAD * EARTH_R_M * cosLat);
      const y = Math.round((lat - lat0) * DEG2RAD * EARTH_R_M);
      return [x, y];
    },
    toLatLon(x, y) {
      const lat = lat0 + (y / EARTH_R_M) / DEG2RAD;
      const lon = lon0 + (x / (EARTH_R_M * cosLat)) / DEG2RAD;
      return [lat, lon];
    },
  };
}

/**
 * Sanitize street label for line-delimited wire protocol (never invents missing names).
 */
function cleanLabel(s) {
  if (!s || typeof s !== "string") return "";
  return s.replace(/[\r\n;|]/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Encode route vertices + maneuvers into compact chunk payloads (<= targetChunkBytes each).
 * Line format:
 *   V:x0,y0,x1,y1,...
 *   M:vertexIdx;turnType;cumDistM;nextDistM;exitBearingDeg;streetName
 */
export function encodeRouteChunks(routePts, maneuvers, targetChunkBytes = TARGET_CHUNK_BYTES, alerts = []) {
  const lines = [];
  // Emit vertex lines in groups of up to 24 vertices
  const vertCount = Math.floor(routePts.length / 2);
  let i = 0;
  while (i < vertCount) {
    const coords = [];
    let count = 0;
    while (i < vertCount && count < 24) {
      coords.push(`${routePts[i * 2]},${routePts[i * 2 + 1]}`);
      i++;
      count++;
    }
    lines.push("V:" + coords.join(","));
  }
  for (const m of maneuvers) {
    const name = cleanLabel(m.streetName);
    lines.push(
      `M:${Math.round(m.vertexIdx)};${Math.round(m.turnType)};${Math.round(m.cumDistM)};${Math.round(m.nextDistM)};${Math.round(m.exitBearingDeg)};${name}`
    );
  }

  for (const a of alerts) {
    // Older v1 decoders skip unknown line prefixes. Source 1 is OpenStreetMap.
    lines.push(`A:${a.type};${a.distanceM};${a.endM};${a.x};${a.y};${a.limit};${a.direction};${a.confidence};1`);
  }

  const chunks = [];
  let cur = "";
  let curBytes = 0;
  for (const line of lines) {
    const addStr = cur.length > 0 ? "\n" + line : line;
    const addBytes = Buffer.byteLength(addStr, "utf8");
    if (cur.length > 0 && curBytes + addBytes > targetChunkBytes) {
      chunks.push(cur);
      cur = line;
      curBytes = Buffer.byteLength(line, "utf8");
    } else {
      cur += addStr;
      curBytes += addBytes;
    }
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

/**
 * Encode corridor street segments into semicolon-delimited chunk payloads.
 * Each segment: x0,y0,x1,y1,cls
 * Enforces maxStreetBytes and maxStreetSegs budgets.
 */
export function encodeStreetChunks(
  segments,
  maxStreetBytes = MAX_STREET_BYTES,
  targetChunkBytes = TARGET_CHUNK_BYTES,
  maxStreetSegs = MAX_STREET_SEGS
) {
  const chunks = [];
  let cur = "";
  let curBytes = 0;
  let totalBytes = 0;
  let includedSegs = 0;

  for (const seg of segments) {
    if (includedSegs >= maxStreetSegs) break;
    const tok = `${Math.round(seg[0])},${Math.round(seg[1])},${Math.round(seg[2])},${Math.round(seg[3])},${Math.round(seg[4])}`;
    const tokBytes = Buffer.byteLength(tok, "utf8");
    const sepBytes = cur.length > 0 ? 1 : 0;
    if (totalBytes + sepBytes + tokBytes > maxStreetBytes) break;

    if (cur.length > 0 && curBytes + sepBytes + tokBytes > targetChunkBytes) {
      chunks.push(cur);
      cur = tok;
      curBytes = tokBytes;
      totalBytes += tokBytes;
    } else {
      cur = cur.length > 0 ? cur + ";" + tok : tok;
      curBytes += sepBytes + tokBytes;
      totalBytes += sepBytes + tokBytes;
    }
    includedSegs++;
  }
  if (cur.length > 0) chunks.push(cur);

  return { chunks, totalBytes, includedSegs };
}

/**
 * Decode route chunks back to vertices + maneuvers (for tests & verification).
 */
export function decodeRouteChunks(chunks) {
  const routePts = [];
  const maneuvers = [];
  const alerts = [];
  for (const payload of chunks) {
    if (!payload) continue;
    for (const line of payload.split("\n")) {
      if (line.startsWith("V:")) {
        const nums = line.slice(2).split(",").filter(Boolean).map(Number);
        for (const n of nums) routePts.push(n);
      } else if (line.startsWith("M:")) {
        const parts = line.slice(2).split(";");
        maneuvers.push({
          vertexIdx: Number(parts[0]),
          turnType: Number(parts[1]),
          cumDistM: Number(parts[2]),
          nextDistM: Number(parts[3]),
          exitBearingDeg: Number(parts[4]),
          streetName: parts.slice(5).join(";"),
        });
      } else if (line.startsWith("A:")) {
        const [type, distanceM, endM, x, y, limit, direction, confidence, source] =
          line.slice(2).split(";").map(Number);
        alerts.push({ type, distanceM, endM, x, y, limit, direction, confidence, source });
      }
    }
  }
  return { routePts, maneuvers, alerts };
}

/**
 * Decode street chunks back to flat segment tuples [x0, y0, x1, y1, cls].
 */
export function decodeStreetChunks(chunks) {
  const segs = [];
  for (const payload of chunks) {
    if (!payload) continue;
    for (const tok of payload.split(";")) {
      if (!tok) continue;
      const p = tok.split(",").map(Number);
      if (p.length === 5 && p.every(Number.isFinite)) {
        segs.push(p);
      }
    }
  }
  return segs;
}

/**
 * Build cumulative vertex distances from flat [x0, y0, x1, y1, ...].
 */
export function computeCumDistances(routePts) {
  const n = Math.floor(routePts.length / 2);
  const cum = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const dx = routePts[i * 2] - routePts[(i - 1) * 2];
    const dy = routePts[i * 2 + 1] - routePts[(i - 1) * 2 + 1];
    cum[i] = cum[i - 1] + Math.hypot(dx, dy);
  }
  return cum;
}

/**
 * Project point (px, py) onto route polyline.
 * Returns { segIdx, progressM, distFromRouteM, closestX, closestY, returnBearingDeg }.
 */
export function projectOntoRoute(routePts, cumDist, px, py) {
  const segCount = Math.floor(routePts.length / 2) - 1;
  let bestDistSq = Infinity;
  let bestSegIdx = 0;
  let bestProgress = 0;
  let bestX = routePts[0];
  let bestY = routePts[1];

  for (let i = 0; i < segCount; i++) {
    const x0 = routePts[i * 2];
    const y0 = routePts[i * 2 + 1];
    const x1 = routePts[(i + 1) * 2];
    const y1 = routePts[(i + 1) * 2 + 1];
    const vx = x1 - x0;
    const vy = y1 - y0;
    const lenSq = vx * vx + vy * vy;
    let t = 0;
    if (lenSq > 1e-6) {
      t = ((px - x0) * vx + (py - y0) * vy) / lenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
    }
    const cx = x0 + vx * t;
    const cy = y0 + vy * t;
    const dx = px - cx;
    const dy = py - cy;
    const dSq = dx * dx + dy * dy;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestSegIdx = i;
      bestProgress = cumDist[i] + Math.sqrt(lenSq) * t;
      bestX = cx;
      bestY = cy;
    }
  }

  let returnBearingDeg = (Math.atan2(bestX - px, bestY - py) * 180) / Math.PI;
  while (returnBearingDeg < 0) returnBearingDeg += 360;
  while (returnBearingDeg >= 360) returnBearingDeg -= 360;

  return {
    segIdx: bestSegIdx,
    progressM: bestProgress,
    distFromRouteM: Math.sqrt(bestDistSq),
    closestX: bestX,
    closestY: bestY,
    returnBearingDeg: Math.round(returnBearingDeg),
  };
}

/**
 * Compute next maneuver index and remaining distance given current route progress.
 */
export function computeRemainingToManeuver(maneuvers, cumDist, progressM) {
  let mIdx = maneuvers.length - 1;
  for (let i = 0; i < maneuvers.length; i++) {
    const mDist = cumDist[maneuvers[i].vertexIdx];
    if (mDist > progressM + 1.0) {
      mIdx = i;
      break;
    }
  }
  const distToTurnM = Math.max(0, cumDist[maneuvers[mIdx].vertexIdx] - progressM);
  return { nextManeuverIdx: mIdx, distToTurnM };
}

/**
 * 3-stage turn alert anti-repeat state machine (mirrors NavSimulator.mc).
 */
export class TurnAlertTracker {
  constructor() {
    this.lastManeuverIdx = -1;
    this.s1 = false;
    this.s2 = false;
    this.s3 = false;
    this.stage = 0;
  }

  reset() {
    this.s1 = false;
    this.s2 = false;
    this.s3 = false;
    this.stage = 0;
  }

  update({ maneuverIdx, turnType, distToTurnM, speedMps, isPaused = false, suppressed = false }) {
    if (maneuverIdx !== this.lastManeuverIdx) {
      this.lastManeuverIdx = maneuverIdx;
      this.reset();
    }
    if (isPaused || suppressed || turnType === TURN_ARRIVE || distToTurnM <= 0) {
      return 0;
    }
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const useSpeed = speedMps >= 1.5;
    const thr1 = useSpeed ? clamp(speedMps * 20.0, 150.0, 220.0) : 200.0;
    const thr2 = useSpeed ? clamp(speedMps * 8.0, 75.0, 105.0) : 80.0;
    const thr3 = useSpeed ? clamp(speedMps * 3.0, 28.0, 45.0) : 30.0;

    if (!this.s3 && distToTurnM <= thr3) {
      this.s1 = this.s2 = this.s3 = true;
      this.stage = 3;
      return 3;
    }
    if (!this.s2 && distToTurnM <= thr2) {
      this.s1 = this.s2 = true;
      this.stage = 2;
      return 2;
    }
    if (!this.s1 && distToTurnM <= thr1) {
      this.s1 = true;
      this.stage = 1;
      return 1;
    }
    return 0;
  }
}

export function buildEnvelope({ code, kind, idx, total, payload }) {
  return {
    v: PROTOCOL_VERSION,
    code,
    kind,
    idx,
    total,
    cs: adler31(payload),
    d: payload,
  };
}

// =============================================================================
// Waypoint visit tracking & anti-jitter Auto-Reroute state machine (0.4.1)
// Mirrored 1:1 in Monkey C (source/RouteData.mc & source/NavSimulator.mc).
// =============================================================================

export const WP_VISIT_RADIUS_M = 35;
export const WP_PASS_ON_ROUTE_M = 30;
export const WP_PASS_AHEAD_M = 25;

/**
 * Mark intermediate waypoints as visited when the rider passes within 35 m
 * or stays near the route past the stop's cumulative distance + 25 m.
 * Each waypoint entry: { x, y, cumDistM }.
 */
export function updateVisitedWaypoints({ waypoints, visitedFlags, px, py, progressM, distFromRouteM }) {
  const next = visitedFlags.slice();
  for (let i = 0; i < waypoints.length; i++) {
    if (next[i]) continue;
    const wp = waypoints[i];
    const distM = Math.hypot(px - wp.x, py - wp.y);
    if (distM <= WP_VISIT_RADIUS_M) {
      next[i] = true;
    } else if (distFromRouteM <= WP_PASS_ON_ROUTE_M && wp.cumDistM > 0 && progressM >= wp.cumDistM + WP_PASS_AHEAD_M) {
      next[i] = true;
    }
  }
  return next;
}

export function filterRemainingWaypoints(waypoints, visitedFlags) {
  const out = [];
  for (let i = 0; i < waypoints.length; i++) {
    if (!visitedFlags[i]) out.push(waypoints[i]);
  }
  return out;
}

export class RerouteController {
  static THRESHOLD_GOOD_M = 25;
  static THRESHOLD_USABLE_M = 40;
  static SUSTAINED_SAMPLES = 3;
  static SUSTAINED_MS = 2500;
  static MIN_SPEED_MPS = 1.5;
  static MIN_DISP_M = 12;
  static NEAR_DEST_M = 50;
  static POST_TURN_GRACE_MS = 2000;
  static COOLDOWN_MS = 12000;
  static BACKOFF_MS = [12000, 20000, 45000, 90000];
  static MAX_ERR_STREAK = 3;

  constructor() {
    this.resetOnRoute(0);
  }

  resetOnRoute(nowMs = 0) {
    this.offRouteCount = 0;
    this.offRouteFirstMs = 0;
    this.offRouteFirstX = 0;
    this.offRouteFirstY = 0;
    this.lastManeuverChangeMs = nowMs;
    this.lastRerouteMs = nowMs - RerouteController.COOLDOWN_MS - 1;
    this.errStreak = 0;
    this.blockedUntilNextMove = false;
    this.blockedX = 0;
    this.blockedY = 0;
  }

  onManeuverChanged(nowMs) {
    this.lastManeuverChangeMs = nowMs;
    this.offRouteCount = 0;
  }

  onRerouteSuccess(nowMs) {
    this.offRouteCount = 0;
    this.errStreak = 0;
    this.blockedUntilNextMove = false;
    this.lastRerouteMs = nowMs;
    this.lastManeuverChangeMs = nowMs;
  }

  onRerouteFailure(nowMs, px = 0, py = 0) {
    this.offRouteCount = 0;
    this.errStreak += 1;
    this.lastRerouteMs = nowMs;
    if (this.errStreak >= RerouteController.MAX_ERR_STREAK) {
      this.blockedUntilNextMove = true;
      this.blockedX = px;
      this.blockedY = py;
    }
  }

  /**
   * gpsQuality: "GOOD" (4), "USABLE" (3), "POOR" (2), "LAST_KNOWN" (1), "NONE" (0)
   */
  evaluate({
    nowMs,
    enabled = true,
    isRealRoute = true,
    isPaused = false,
    isRerouting = false,
    hasFix = false,
    gpsQuality = 4,
    distFromRouteM = 0,
    distToDestM = 1000,
    courseErrorDeg = 0,
    progressM = 0,
    walking = false,
    manual = false,
    speedMps = 0,
    px = 0,
    py = 0,
  }) {
    const thresholdM = gpsQuality >= 4 ? RerouteController.THRESHOLD_GOOD_M : RerouteController.THRESHOLD_USABLE_M;

    if (manual && isRealRoute && !isRerouting && hasFix && gpsQuality >= 3) {
      return {shouldReroute:true, reason:"manual"};
    }
    if (!enabled || !isRealRoute || isPaused || isRerouting || !hasFix) {
      this.offRouteCount = 0;
      return { shouldReroute: false, reason: "precondition_off", offRouteCount: 0, thresholdM };
    }
    // Require at least QUALITY_USABLE (3)
    if (gpsQuality < 3) {
      this.offRouteCount = 0;
      return { shouldReroute: false, reason: "low_gps_quality", offRouteCount: 0, thresholdM };
    }
    // Never loop reroutes near destination
    if (distToDestM <= RerouteController.NEAR_DEST_M && distFromRouteM <= 50) {
      this.offRouteCount = 0;
      return { shouldReroute: false, reason: "near_destination", offRouteCount: 0, thresholdM };
    }
    // Unlock consecutive-error pause if rider moved >= 40 m
    if (this.blockedUntilNextMove) {
      if (Math.hypot(px - this.blockedX, py - this.blockedY) >= 40) {
        this.blockedUntilNextMove = false;
        this.errStreak = 0;
      } else {
        return { shouldReroute: false, reason: "max_err_streak", offRouteCount: this.offRouteCount, thresholdM };
      }
    }
    // Post-turn grace period
    if (distFromRouteM < 80 && nowMs - this.lastManeuverChangeMs < RerouteController.POST_TURN_GRACE_MS) {
      this.offRouteCount = 0;
      return { shouldReroute: false, reason: "post_turn_grace", offRouteCount: 0, thresholdM };
    }
    // Cooldown / error backoff
    const backoffIdx = Math.min(this.errStreak, RerouteController.BACKOFF_MS.length - 1);
    const minWaitMs = this.errStreak > 0 ? RerouteController.BACKOFF_MS[backoffIdx] : RerouteController.COOLDOWN_MS;
    if (nowMs - this.lastRerouteMs < minWaitMs) {
      return { shouldReroute: false, reason: "cooldown", offRouteCount: this.offRouteCount, thresholdM };
    }

    // Back on route -> reset sustained counter immediately
    const reverse = distFromRouteM <= thresholdM && gpsQuality >= 4 && speedMps >= 3 && Math.cos(courseErrorDeg * Math.PI / 180) < -0.707;
    if (nowMs - this.lastSample > 3000 || reverse !== this.reverse) this.offRouteCount = 0;
    this.lastSample = nowMs;
    this.reverse = reverse;
    if (!reverse && distFromRouteM <= thresholdM) {
      this.offRouteCount = 0;
      return { shouldReroute: false, reason: "on_route", offRouteCount: 0, thresholdM };
    }

    // Record sustained off-route sample
    if (this.offRouteCount === 0) {
      this.firstProgress = progressM;
      this.firstOffset = distFromRouteM;
      this.offRouteFirstMs = nowMs;
      this.offRouteFirstX = px;
      this.offRouteFirstY = py;
      this.offRouteCount = 1;
      return { shouldReroute: false, reason: "off_route_pending", offRouteCount: 1, thresholdM };
    }

    this.offRouteCount += 1;
    const sustainedMs = nowMs - this.offRouteFirstMs;
    const dispM = Math.hypot(px - this.offRouteFirstX, py - this.offRouteFirstY);
    const moving = speedMps >= (walking ? 0.8 : RerouteController.MIN_SPEED_MPS) &&
      dispM >= (walking ? 8 : RerouteController.MIN_DISP_M) &&
      (reverse ? this.firstProgress - progressM >= 12 : distFromRouteM >= this.firstOffset + 6 || distFromRouteM >= 55);

    if (!moving) {
      return { shouldReroute: false, reason: "stationary", offRouteCount: this.offRouteCount, thresholdM };
    }
    if (this.offRouteCount < RerouteController.SUSTAINED_SAMPLES || sustainedMs < RerouteController.SUSTAINED_MS) {
      return { shouldReroute: false, reason: "off_route_confirming", offRouteCount: this.offRouteCount, thresholdM };
    }

    return { shouldReroute: true, reason: "reroute_confirmed", offRouteCount: this.offRouteCount, thresholdM };
  }
}
