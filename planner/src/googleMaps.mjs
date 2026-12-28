// Safe Google Maps link parser & SSRF-hardened redirect resolver for GarMap 0.4.1.
// NEVER scrapes Google Maps HTML, NEVER emulates a browser, NEVER bypasses anti-bot checks.
// Only follows HTTP redirects across an explicit allowlist of Google Maps hosts.
// Always prioritizes embedded coordinates in URLs and guards house-number alley addresses
// from being silently replaced by nearby OSM POIs (e.g. schools, hospitals, offices).

import net from "node:net";

export const MAX_WAYPOINTS = 3;
export const MAX_REDIRECTS = 5;
const MAX_URL_LEN = 2048;
const USER_AGENT = "GarMap-Planner/0.4.1 (+https://garmap.example.com)";
const DEFAULT_BIAS_LAT = 21.0285;
const DEFAULT_BIAS_LON = 105.8542;
const AMBIGUITY_DIST_M = 1500;

export const ALLOWED_GMAPS_HOSTS = new Set([
  "maps.app.goo.gl",
  "goo.gl",
  "google.com",
  "www.google.com",
  "maps.google.com",
  "google.com.vn",
  "www.google.com.vn",
  "m.google.com",
]);

const SHORT_LINK_HOSTS = new Set(["maps.app.goo.gl", "goo.gl"]);

const CURRENT_LOCATION_TOKENS = new Set([
  "my location",
  "current location",
  "your location",
  "vị trí của bạn",
  "vi tri cua ban",
  "vị trí hiện tại",
  "vi tri hien tai",
]);

const PRIVATE_ORIGIN_LABELS = new Set([
  "nhà riêng", "nha rieng", "nhà", "nha", "cơ quan", "co quan",
  "nhà của bạn", "nha cua ban", "địa chỉ đã lưu", "dia chi da luu",
  "địa điểm đã lưu", "dia diem da luu", "home", "work", "saved address", "saved place",
]);
const MISSING_ORIGIN_MESSAGE =
  "Chưa xác định được điểm đi. Hãy chọn điểm đi trên bản đồ GarMap hoặc chia sẻ lại từ Google Maps với điểm đi là Vị trí hiện tại và cấp quyền Vị trí cho phím tắt.";

const DATA_MODE_MAP = {
  0: "driving",
  1: "bicycling",
  2: "walking",
  3: "transit",
  9: "motorcycle",
};

const MODE_LABEL_VI = {
  driving: "ô tô (driving)",
  bicycling: "xe đạp (bicycling)",
  walking: "đi bộ (walking)",
  transit: "phương tiện công cộng (transit)",
  motorcycle: "xe máy (motorcycle)",
  "two-wheeler": "xe hai bánh (two-wheeler)",
};

const POI_OSM_KEYS = new Set([
  "amenity",
  "tourism",
  "leisure",
  "shop",
  "office",
  "historic",
  "healthcare",
  "craft",
  "sport",
]);

const POI_KEYWORDS_FOLDED = [
  "truong",
  "tieu hoc",
  "thcs",
  "thpt",
  "dai hoc",
  "hoc vien",
  "mam non",
  "benh vien",
  "phong kham",
  "nha thuoc",
  "nha tho",
  "giao xu",
  "chua",
  "dinh",
  "den",
  "mieu",
  "cho ",
  "cong vien",
  "ben xe",
  "ga ",
  "nha hat",
  "van mieu",
  "quang truong",
  "ubnd",
  "uy ban",
  "hanh chinh",
  "chung cu",
  "toa nha",
  "khach san",
  "nha nghi",
  "nha hang",
  "quan ",
  "sieu thi",
  "ngan hang",
  "school",
  "hospital",
  "church",
  "temple",
  "market",
  "hotel",
  "station",
  "museum",
  "university",
];

const STREET_PREFIXES_FOLDED = [
  "ngach",
  "hem",
  "ngo",
  "pho",
  "duong",
  "dai lo",
  "quoc lo",
  "tinh lo",
  "cau",
  "khu tap the",
  "ktt",
  "kdt",
];

function makeError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function isValidLatLon(lat, lon) {
  return (
    typeof lat === "number" &&
    typeof lon === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -85 &&
    lat <= 85 &&
    lon >= -180 &&
    lon <= 180
  );
}

function haversineM(lat1, lon1, lat2, lon2) {
  const r = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(a)));
}

function foldVi(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}/,.\s-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normText(s) {
  return String(s || "").normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");
}

function isPrivateOrBlockedHost(rawHost) {
  const host = String(rawHost || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4 || ipVer === 6) {
    return true;
  }
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return true;
  }
  return false;
}

/**
 * Strictly validate that a URL points to an allowlisted Google Maps host without SSRF risk.
 */
export function validateGoogleMapsUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    throw makeError(400, "invalid_url", "Liên kết Google Maps không hợp lệ.");
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LEN) {
    throw makeError(400, "invalid_url", "Liên kết Google Maps rỗng hoặc quá dài.");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw makeError(400, "invalid_url", "Không đọc được định dạng liên kết URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw makeError(400, "invalid_scheme", "Chỉ chấp nhận liên kết http/https của Google Maps.");
  }
  if (parsed.username || parsed.password) {
    throw makeError(400, "invalid_url", "Liên kết không được chứa thông tin xác thực.");
  }
  if (parsed.port && parsed.port !== "80" && parsed.port !== "443") {
    throw makeError(400, "invalid_port", "Cổng kết nối không được phép.");
  }
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrBlockedHost(host)) {
    throw makeError(400, "ssrf_blocked", "Địa chỉ máy chủ bị chặn vì lý do bảo mật.");
  }
  if (!ALLOWED_GMAPS_HOSTS.has(host)) {
    throw makeError(400, "not_google_maps", "Liên kết không thuộc danh sách tên miền Google Maps được hỗ trợ.");
  }
  if (host === "goo.gl" && !parsed.pathname.startsWith("/maps")) {
    throw makeError(400, "not_google_maps", "Liên kết rút gọn goo.gl phải là liên kết Google Maps (/maps/...).");
  }
  return parsed;
}

function hasEmbeddedDataCoords(parsed) {
  const full = parsed.pathname + parsed.search;
  return /!1d-?\d+(?:\.\d+)?!2d-?\d+(?:\.\d+)?/.test(full) || /!3d-?\d+(?:\.\d+)?!4d-?\d+(?:\.\d+)?/.test(full);
}

function isLongGoogleMapsUrl(parsed) {
  const host = parsed.hostname.toLowerCase();
  if (SHORT_LINK_HOSTS.has(host)) return false;
  return (
    parsed.pathname.startsWith("/maps") ||
    parsed.searchParams.has("origin") ||
    parsed.searchParams.has("destination") ||
    parsed.searchParams.has("daddr") ||
    parsed.searchParams.has("saddr")
  );
}

/**
 * Safely resolve Google Maps short links (maps.app.goo.gl, goo.gl/maps) without downloading HTML.
 * Follows redirects up to maxRedirects even across multiple allowlisted Google Maps hops so
 * embedded data coordinates on the final URL are preserved.
 */
export async function resolveGoogleMapsRedirects(
  rawUrl,
  { fetchFn = fetch, maxRedirects = MAX_REDIRECTS } = {}
) {
  let cur = validateGoogleMapsUrl(rawUrl);
  if (!SHORT_LINK_HOSTS.has(cur.hostname.toLowerCase())) {
    return cur.toString();
  }

  const visited = new Set([cur.toString()]);
  for (let hop = 0; hop < maxRedirects; hop++) {
    let res = await fetchFn(cur.toString(), {
      method: "HEAD",
      redirect: "manual",
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(5000),
    });

    if ((res.status === 405 || res.status === 400) && !res.headers.get("location")) {
      await res.body?.cancel?.().catch(() => {});
      res = await fetchFn(cur.toString(), {
        method: "GET",
        redirect: "manual",
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(5000),
      });
    }

    const location = res.headers.get("location");
    await res.body?.cancel?.().catch(() => {});

    if (res.status >= 300 && res.status < 400 && location) {
      let nextRaw;
      try {
        nextRaw = new URL(location, cur.toString()).toString();
      } catch {
        throw makeError(400, "blocked_redirect_host", "Địa chỉ chuyển hướng không hợp lệ.");
      }
      if (visited.has(nextRaw)) {
        throw makeError(400, "redirect_loop", "Phát hiện vòng lặp chuyển hướng trong liên kết.");
      }
      const nextParsed = validateGoogleMapsUrl(nextRaw);
      visited.add(nextParsed.toString());
      cur = nextParsed;
      // Only stop early if this long URL already carries embedded coordinates inside data=
      if (isLongGoogleMapsUrl(cur) && hasEmbeddedDataCoords(cur)) {
        return cur.toString();
      }
      continue;
    }

    if (isLongGoogleMapsUrl(cur)) {
      return cur.toString();
    }
    throw makeError(
      400,
      "short_link_unresolved",
      "Không giải được liên kết rút gọn Google Maps. Hãy dán liên kết đầy đủ trên Web Planner."
    );
  }

  // If we hit maxRedirects but ended on a valid long maps URL, still return it
  if (isLongGoogleMapsUrl(cur)) {
    return cur.toString();
  }
  throw makeError(400, "too_many_redirects", "Liên kết chuyển hướng quá nhiều lần.");
}

function parseCoordString(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (!isValidLatLon(lat, lon)) return null;
  return { lat, lon };
}

function decodeSegmentText(seg) {
  const plusAsSpace = String(seg || "").replace(/\+/g, " ");
  try {
    return decodeURIComponent(plusAsSpace).trim();
  } catch {
    return plusAsSpace.trim();
  }
}

function isCurrentLocationToken(text) {
  const norm = normText(text);
  return !norm || CURRENT_LOCATION_TOKENS.has(norm);
}

// Free-form saved labels can look like POIs. Only address-shaped text goes to Photon.
function isOriginAddress(label) {
  const value = normText(label);
  if (PRIVATE_ORIGIN_LABELS.has(value) || isCurrentLocationToken(value)) return false;
  return parseVietnameseAddressQuery(value).hasHouseNumber ||
    /^(?:đường|phố|ngõ|ngách|hẻm|duong|pho|ngo|ngach|hem)\s+\S.{1,}$/u.test(value);
}

function makeRawPoint(text, fallbackCoord = null) {
  const cleaned = decodeSegmentText(text);
  if (isCurrentLocationToken(cleaned) && !fallbackCoord) {
    return { isCurrentLocation: true, originalLabel: cleaned };
  }
  const direct = parseCoordString(cleaned);
  if (direct) {
    const lbl = `${direct.lat.toFixed(5)}, ${direct.lon.toFixed(5)}`;
    return {
      lat: direct.lat,
      lon: direct.lon,
      label: lbl,
      originalLabel: lbl,
      query: null,
      source: "url_coord",
    };
  }
  if (fallbackCoord && isValidLatLon(fallbackCoord.lat, fallbackCoord.lon)) {
    return {
      lat: fallbackCoord.lat,
      lon: fallbackCoord.lon,
      label: cleaned,
      originalLabel: cleaned,
      query: cleaned,
      source: "data_coord",
    };
  }
  return {
    lat: null,
    lon: null,
    label: cleaned,
    originalLabel: cleaned,
    query: cleaned,
    source: "text_query",
  };
}

/**
 * Parse Google Maps `data=` blob for embedded stop coordinates and travel mode.
 * Supports:
 *  - Structured stop blocks `!1m<n>!1m1!1s...!2m2!1d<lon>!2d<lat>` (even if some stops lack coords!)
 *  - Flat `!1d<lon>!2d<lat>` pairs
 *  - Place/pin `!3d<lat>!4d<lon>` pairs
 *  - Travel mode `!3e<n>`
 */
export function parseDataParamCoords(dataStr) {
  const s = String(dataStr || "");
  const coords = [];
  const stopBlocks = s.split(/!1m(?=\d+!)/).slice(1);
  const blockCoords = [];
  let sawStopBlock = false;

  for (const blk of stopBlocks) {
    // Only treat blocks that look like waypoint/place descriptors (!2m2!1d...!2d... or !3d...!4d...)
    const m12 = blk.match(/!1d(-?\d+(?:\.\d+)?)!2d(-?\d+(?:\.\d+)?)/);
    const m34 = blk.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
    const isPlaceBlock = /^([456789]|\d{2,})!/.test(blk) && (blk.includes("!1m1!") || blk.includes("!2m2!") || blk.includes("!1s"));
    if (isPlaceBlock) {
      sawStopBlock = true;
      if (m12) {
        const lon = Number(m12[1]);
        const lat = Number(m12[2]);
        blockCoords.push(isValidLatLon(lat, lon) ? { lat, lon } : null);
      } else if (m34) {
        const lat = Number(m34[1]);
        const lon = Number(m34[2]);
        blockCoords.push(isValidLatLon(lat, lon) ? { lat, lon } : null);
      } else {
        blockCoords.push(null);
      }
    }
  }

  // Fallback flat scan for !1d<lon>!2d<lat> and !3d<lat>!4d<lon>
  const re12 = /!1d(-?\d+(?:\.\d+)?)!2d(-?\d+(?:\.\d+)?)/g;
  let m;
  while ((m = re12.exec(s)) !== null) {
    const lon = Number(m[1]);
    const lat = Number(m[2]);
    if (isValidLatLon(lat, lon)) {
      coords.push({ lat, lon });
    }
  }
  const re34 = /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/g;
  while ((m = re34.exec(s)) !== null) {
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    if (isValidLatLon(lat, lon)) {
      coords.push({ lat, lon });
    }
  }

  let travelMode = null;
  const modeMatch = s.match(/!3e(\d+)/);
  if (modeMatch && DATA_MODE_MAP[Number(modeMatch[1])]) {
    travelMode = DATA_MODE_MAP[Number(modeMatch[1])];
  }

  return {
    coords,
    blockCoords: sawStopBlock ? blockCoords : [],
    travelMode,
  };
}

function parseAtCoord(str) {
  const m = String(str || "").match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  return isValidLatLon(lat, lon) ? { lat, lon } : null;
}

function alignStopCoords(pointSegs, { coords, blockCoords }) {
  const n = pointSegs.length;
  if (blockCoords && blockCoords.length === n) {
    return blockCoords;
  }
  if (!blockCoords.length && coords.length === n) {
    return coords;
  }
  // A partial set of stop blocks cannot safely identify which endpoint owns a coordinate.
  if (blockCoords.length) return new Array(n).fill(null);
  // If fewer coords than segments, assign only if unambiguous (e.g. 1 coord for 2 segs where first is "My Location")
  if (coords && coords.length === n - 1 && isCurrentLocationToken(decodeSegmentText(pointSegs[0]))) {
    return [null, ...coords];
  }
  if (coords && coords.length === 1 && n === 1) {
    return [coords[0]];
  }
  // Partial match: if only 1 coordinate is embedded for 2+ segments, attach only when origin/dest is explicit
  return new Array(n).fill(null);
}

function extractDataTravelModes(dataStr) {
  const modes = [];
  const tokens = String(dataStr || "").split("!").slice(1);
  // Google Maps protobuf URL counts total descendant tokens after !<field>m<count>.
  const stack = [];
  for (const rawTok of tokens) {
    const m = rawTok.match(/^(\d+)([a-zA-Z])(.*)$/);
    if (!m) continue;
    const field = Number(m[1]);
    const type = m[2];
    const val = m[3];
    for (const frame of stack) frame.remaining -= 1;
    // Only read !3e<id> at top-level or directly inside DirectionsOptions (!4m / !4m...!4m).
    // Ignore nested !3e<id> buried inside !1m (stops), !2m (route options), !3m (map layers), etc.
    if (field === 3 && type === "e" && /^\d+$/.test(val) && stack.every((f) => f.field === 4)) {
      const id = Number(val);
      modes.push(DATA_MODE_MAP[id] ?? `unsupported:${id}`);
    }
    if (type === "m" && /^\d+$/.test(val)) {
      const count = Number(val);
      if (count > 0) stack.push({ field, remaining: count });
    }
    while (stack.length > 0 && stack[stack.length - 1].remaining <= 0) {
      stack.pop();
    }
  }
  return modes;
}

function parseDirflg(raw, aliases) {
  const v = String(raw || "").trim().toLowerCase();
  if (!v) return [];
  if (v.length > 1 && aliases.has(v)) return [aliases.get(v)];
  // Strip legacy Google Maps avoid modifiers: h=highways, t=tolls, f=ferries.
  const stripped = v.replace(/[htf]/g, "");
  if (!stripped) return [];
  const flagMap = { d: "driving", w: "walking", b: "bicycling", r: "transit", l: "motorcycle", m: "motorcycle" };
  return [...new Set([...stripped].map((ch) => flagMap[ch] ?? ch))];
}

/**
 * Extract origin, waypoints, destination, travelmode and warnings from a validated Google Maps URL.
 */
export function extractGoogleMapsPoints(resolvedUrl) {
  const parsed = validateGoogleMapsUrl(resolvedUrl);
  const sp = parsed.searchParams;
  const pathname = parsed.pathname || "/";
  const warnings = [];
  // Query flags also occur alongside /maps/dir/ paths. Never infer from a street name.
  const modes = new Set();
  const aliases = new Map([
    ["w","walking"], ["walk","walking"], ["pedestrian","walking"],
    ["d","driving"], ["drive","driving"], ["car","driving"], ["auto","driving"],
    ["b","bicycling"], ["bicycle","bicycling"], ["r","transit"],
    ["two-wheeler","motorcycle"], ["two_wheeler","motorcycle"], ["twowheeler","motorcycle"],
    ["motorcycle","motorcycle"], ["motorbike","motorcycle"], ["motorcycling","motorcycle"],
    ["2w","motorcycle"], ["l","motorcycle"], ["m","motorcycle"]
  ]);
  for (const [key, value] of sp) {
    const k = key.toLowerCase();
    if (k === "dirflg") {
      for (const m of parseDirflg(value, aliases)) modes.add(m);
    } else if (k === "travelmode" || k === "mode") {
      const mode = value.trim().toLowerCase();
      if (mode) modes.add(aliases.get(mode) ?? mode);
    }
  }
  const data = [pathname.split("/data=")[1] || "", ...sp.getAll("data")].join(" ").replace(/%21/gi, "!");
  for (const m of extractDataTravelModes(data)) {
    modes.add(m);
  }
  const originalTravelMode = modes.size > 1 ? "ambiguous" : [...modes][0] ?? null;
  let origin = null;
  let destination = null;
  let waypoints = [];
  let missingOrigin = false;
  let originLabel = "";

  // 1) Official api=1 or explicit origin/destination query parameters
  if (sp.has("destination") || sp.has("origin") || sp.has("daddr") || sp.has("saddr")) {
    const rawOrigin = sp.get("origin") ?? sp.get("saddr") ?? "";
    const rawDest = sp.get("destination") ?? sp.get("daddr") ?? "";
    const rawWps = sp.get("waypoints") || "";

    if (!rawDest.trim()) {
      throw makeError(400, "missing_destination", "Liên kết Google Maps thiếu điểm đến.");
    }
    const origPt = makeRawPoint(rawOrigin);
    originLabel = origPt.originalLabel;
    if (origPt.isCurrentLocation) {
      missingOrigin = true;
    } else {
      origin = origPt;
    }

    if (rawWps.trim()) {
      const parts = rawWps.split("|").map((p) => p.trim()).filter(Boolean);
      if (parts.length > MAX_WAYPOINTS) {
        throw makeError(
          400,
          "too_many_waypoints",
          `Quá nhiều điểm dừng (tối đa ${MAX_WAYPOINTS} điểm dừng trung gian).`
        );
      }
      waypoints = parts.map((p) => makeRawPoint(p));
    }
    const destPt = makeRawPoint(rawDest);
    if (destPt.isCurrentLocation) {
      throw makeError(400, "missing_destination", "Liên kết Google Maps không có điểm đến hợp lệ.");
    }
    destination = destPt;
  } else if (pathname.includes("/maps/dir/")) {
    // 2) Long path format: /maps/dir/<p1>/<p2>/.../@lat,lon,z/data=...
    const afterDir = pathname.split("/maps/dir/")[1] || "";
    const rawSegs = afterDir.split("/");
    const pointSegs = [];
    let dataBlob = "";
    for (const seg of rawSegs) {
      if (seg.startsWith("@")) continue;
      if (seg.startsWith("data=")) {
        dataBlob = seg.slice(5);
        continue;
      }
      pointSegs.push(seg);
    }
    while (pointSegs.length > 0 && pointSegs[pointSegs.length - 1] === "") {
      pointSegs.pop();
    }
    const dataInfo = parseDataParamCoords(dataBlob + (parsed.search || ""));

    if (pointSegs.length === 0) {
      const list = dataInfo.blockCoords.filter(Boolean).length >= 2
        ? dataInfo.blockCoords.filter(Boolean)
        : dataInfo.coords;
      if (list.length >= 2) {
        origin = makeRawPoint(`${list[0].lat},${list[0].lon}`);
        destination = makeRawPoint(`${list[list.length - 1].lat},${list[list.length - 1].lon}`);
        waypoints = list.slice(1, -1).map((c) => makeRawPoint(`${c.lat},${c.lon}`));
      } else {
        throw makeError(400, "no_route_points", "Không tìm thấy điểm đi/đến trong liên kết Google Maps.");
      }
    } else if (pointSegs.length === 1) {
      missingOrigin = true;
      const fallback = dataInfo.coords.length >= 1 ? dataInfo.coords[dataInfo.coords.length - 1] : parseAtCoord(resolvedUrl);
      destination = makeRawPoint(pointSegs[0], fallback);
    } else {
      const aligned = alignStopCoords(pointSegs, dataInfo);
      const parsedPts = pointSegs.map((seg, i) => makeRawPoint(seg, aligned[i]));
      if (parsedPts.length - 2 > MAX_WAYPOINTS) {
        throw makeError(
          400,
          "too_many_waypoints",
          `Quá nhiều điểm dừng (tối đa ${MAX_WAYPOINTS} điểm dừng trung gian).`
        );
      }
      const first = parsedPts[0];
      originLabel = first.originalLabel;
      if (first.isCurrentLocation) {
        missingOrigin = true;
      } else {
        origin = first;
      }
      destination = parsedPts[parsedPts.length - 1];
      if (destination.isCurrentLocation) {
        throw makeError(400, "missing_destination", "Liên kết Google Maps không có điểm đến hợp lệ.");
      }
      waypoints = parsedPts.slice(1, -1).filter((p) => !p.isCurrentLocation);
    }
  } else if (pathname.includes("/maps/place/")) {
    // 3) Single-place link -> treat as destination only
    missingOrigin = true;
    const afterPlace = (pathname.split("/maps/place/")[1] || "").split("/")[0] || "";
    const dataBlob = pathname.includes("data=") ? pathname.split("data=")[1] : "";
    const { coords } = parseDataParamCoords(dataBlob + (parsed.search || ""));
    const coord = coords[coords.length - 1] || parseAtCoord(resolvedUrl);
    destination = makeRawPoint(afterPlace || (coord ? `${coord.lat},${coord.lon}` : ""), coord);
  } else if (sp.has("query") || sp.has("q")) {
    // 4) Search/pin link (?q=lat,lon or ?api=1&query=...)
    missingOrigin = true;
    const rawQ = sp.get("query") || sp.get("q") || "";
    if (!rawQ.trim()) {
      throw makeError(400, "missing_destination", "Liên kết Google Maps thiếu điểm đến.");
    }
    destination = makeRawPoint(rawQ);
  } else {
    throw makeError(400, "unsupported_gmaps_url", "Liên kết Google Maps không phải dạng chỉ đường hoặc địa điểm.");
  }

  if (waypoints.length > MAX_WAYPOINTS) {
    throw makeError(
      400,
      "too_many_waypoints",
      `Quá nhiều điểm dừng (tối đa ${MAX_WAYPOINTS} điểm dừng trung gian).`
    );
  }

  const normalizedMode = Boolean(
    originalTravelMode && originalTravelMode !== "motorcycle" && originalTravelMode !== "two-wheeler"
  );
  if (normalizedMode) {
    const modeVi = Object.hasOwn(MODE_LABEL_VI, originalTravelMode) ? MODE_LABEL_VI[originalTravelMode] : "không rõ";
    warnings.push(`Liên kết gốc là chế độ ${modeVi}, hãy kiểm tra phương tiện đã chọn trong GarMap.`);
  }
  warnings.push(
    "Tuyến GarMap được tính lại bằng OpenStreetMap & Valhalla từ các điểm trong liên kết và có thể khác tuyến Google Maps ở một số đoạn."
  );

  return {
    resolvedUrl,
    origin,
    originLabel,
    waypoints,
    destination,
    missingOrigin,
    originalTravelMode,
    modeNormalizedToMotorcycle: false,
    warnings,
  };
}

// =============================================================================
// Vietnamese house-number / alley-aware Photon geocoding & POI mismatch guard
// =============================================================================

export function parseVietnameseAddressQuery(rawQuery) {
  const raw = String(rawQuery || "").trim();
  const folded = foldVi(raw);
  const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
  const firstPartFolded = foldVi(parts[0] || raw);

  // Detect leading house number like "41 Ngõ Văn Chương", "Số 41 Ngõ Văn Chương", "12A Phố Huế", "25/4 Ngõ ..."
  const numMatch = firstPartFolded.match(/^(?:so\s+)?(\d+[a-z]?(?:\/\d+[a-z]?)*)\s+(.*)$/);
  let hasHouseNumber = false;
  let houseNumber = null;
  let streetPhraseFolded = firstPartFolded;

  if (numMatch) {
    const rest = numMatch[2].trim();
    const startsWithStreetOrName = rest.length >= 3 && !/^(thang|nam|gio|phut)\b/.test(rest);
    if (startsWithStreetOrName) {
      hasHouseNumber = true;
      houseNumber = numMatch[1].toLowerCase();
      streetPhraseFolded = rest;
    }
  }

  // Extract alley/street phrase (first clause without ward/city suffix)
  let baseStreetFolded = streetPhraseFolded.replace(/\s+\d+$/, "").trim();
  let hasAlleyPrefix = false;
  for (const pref of STREET_PREFIXES_FOLDED) {
    if (streetPhraseFolded.startsWith(pref + " ")) {
      hasAlleyPrefix = true;
      break;
    }
  }

  // Extract locality/ward/district hints from trailing comma-separated segments
  const areaTokens = parts.slice(1).map((p) => foldVi(p)).filter((p) => p && p !== "viet nam" && p !== "vietnam");

  // Detect whether the user query itself explicitly refers to a POI
  const isPoiQuery = POI_KEYWORDS_FOLDED.some((kw) => folded.includes(kw));

  return {
    raw,
    folded,
    hasHouseNumber,
    houseNumber,
    streetPhraseFolded,
    baseStreetFolded,
    hasAlleyPrefix,
    areaTokens,
    isPoiQuery,
  };
}

function isPoiCandidate(cand) {
  const key = String(cand.osmKey || "").toLowerCase();
  if (key && POI_OSM_KEYS.has(key)) return true;
  const nameFolded = foldVi(cand.name || "");
  if (nameFolded && POI_KEYWORDS_FOLDED.some((kw) => nameFolded.includes(kw))) return true;
  return false;
}

export function scoreGeocodeCandidate(cand, parsedQ, contextCoord = null) {
  const candStreet = foldVi(cand.street || "");
  const candName = foldVi(cand.name || "");
  const candLabel = foldVi(cand.label || "");
  const candHouse = String(cand.housenumber || "").trim().toLowerCase().replace(/^số\s*/i, "");
  const candArea = foldVi([cand.locality, cand.district, cand.city].filter(Boolean).join(" "));

  let score = 0;
  let exactAddress = false;
  let isPoiMismatch = false;

  const targetStreet = parsedQ.streetPhraseFolded;
  const streetExact =
    Boolean(targetStreet) &&
    (candStreet === targetStreet || candName === targetStreet);
  const streetSub =
    Boolean(targetStreet) &&
    (candStreet.includes(targetStreet) || candName.includes(targetStreet) || candLabel.includes(targetStreet));

  // Penalize sub-alleys / different numbered alleys (e.g. "Ngõ Văn Chương 2" or "Ngách 33 Ngõ Văn Chương 2")
  let differentSubAlley = false;
  if (parsedQ.hasAlleyPrefix && targetStreet) {
    const escaped = targetStreet.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const hasDifferentSuffix = new RegExp(`${escaped}\\s+\\d+`).test(candName + " " + candStreet);
    const isNgach = /\bngach\s+\d+/.test(candName + " " + candStreet) && !targetStreet.startsWith("ngach ");
    if (hasDifferentSuffix || isNgach) {
      differentSubAlley = true;
    }
  }

  if (streetExact) {
    score += 55;
  } else if (streetSub) {
    score += differentSubAlley ? 15 : 40;
  } else if (parsedQ.folded && (candName === parsedQ.folded || candLabel.includes(parsedQ.folded))) {
    score += 45;
  } else {
    // Check partial token overlap
    const qWords = targetStreet.split(/\s+/).filter((w) => w.length >= 2);
    if (qWords.length > 0) {
      let hit = 0;
      for (const w of qWords) {
        if (candLabel.includes(w)) hit++;
      }
      score += Math.round((hit / qWords.length) * 25);
    }
  }

  // Exact house-number match check
  if (parsedQ.hasHouseNumber && parsedQ.houseNumber) {
    if (candHouse && candHouse === parsedQ.houseNumber && (streetExact || streetSub)) {
      score += 120;
      exactAddress = true;
    } else if (candHouse && candHouse !== parsedQ.houseNumber) {
      score -= 35;
    } else if (candName.startsWith(parsedQ.houseNumber + " ") && (streetExact || streetSub)) {
      score += 90;
      exactAddress = true;
    }
  }

  // Ward / district context match
  for (const tok of parsedQ.areaTokens) {
    if (tok && candArea.includes(tok)) score += 15;
  }

  // Distance bias relative to resolved origin / current location (if available)
  let distFromContextM = null;
  if (contextCoord && isValidLatLon(contextCoord.lat, contextCoord.lon)) {
    distFromContextM = Math.round(haversineM(contextCoord.lat, contextCoord.lon, cand.lat, cand.lon));
    if (distFromContextM <= 2000) score += 20;
    else if (distFromContextM <= 5000) score += 10;
    else if (distFromContextM > 15000) score -= 35;
  }

  // CRITICAL POI Guard: never let a school/hospital/office POI masquerade as a house-number alley address!
  if (parsedQ.hasHouseNumber && !parsedQ.isPoiQuery && !exactAddress && isPoiCandidate(cand)) {
    score -= 90;
    isPoiMismatch = true;
  }

  return { score, exactAddress, isPoiMismatch, differentSubAlley, distFromContextM };
}

async function defaultPhotonGeocode(query, biasLat, biasLon, fetchFn) {
  const pUrl =
    `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=8&lat=${biasLat}&lon=${biasLon}`;
  const res = await fetchFn(pUrl, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    throw makeError(502, "geocode_failed", "Không tra cứu được tên địa điểm qua Photon.");
  }
  const data = await res.json();
  return (data.features || [])
    .map((f) => {
      const p = f.properties || {};
      const addrHead = [p.housenumber, p.street].filter(Boolean).join(" ").trim();
      const label = [
        p.name || addrHead,
        p.name && addrHead ? addrHead : null,
        p.locality,
        p.district,
        p.city,
      ]
        .filter(Boolean)
        .join(", ");
      const lat = f.geometry?.coordinates?.[1];
      const lon = f.geometry?.coordinates?.[0];
      if (!isValidLatLon(lat, lon)) return null;
      return {
        name: p.name || addrHead || label,
        label: label || "Địa điểm OSM",
        housenumber: p.housenumber || "",
        street: p.street || "",
        locality: p.locality || "",
        district: p.district || "",
        city: p.city || "",
        osmKey: p.osm_key || "",
        osmValue: p.osm_value || "",
        type: p.type || "",
        lat,
        lon,
      };
    })
    .filter(Boolean);
}

async function resolvePoint(pt, { mode, biasLat, biasLon, contextCoord, geocode, roleLabel }) {
  if (!pt) return null;
  const originalLabel = pt.originalLabel || pt.label || "";
  if (isValidLatLon(pt.lat, pt.lon)) {
    return {
      lat: pt.lat,
      lon: pt.lon,
      label: originalLabel || `${pt.lat.toFixed(5)}, ${pt.lon.toFixed(5)}`,
      originalLabel: originalLabel || `${pt.lat.toFixed(5)}, ${pt.lon.toFixed(5)}`,
      resolvedLabel: `${pt.lat.toFixed(5)}, ${pt.lon.toFixed(5)}`,
      source: pt.source || "url_coord",
      approximate: false,
      labelMismatch: false,
      ambiguous: false,
      unresolved: false,
      needsConfirmation: false,
      candidates: [],
    };
  }

  const query = pt.query || originalLabel || "";
  const parsedQ = parseVietnameseAddressQuery(query);
  const rawResults = (await geocode(query, biasLat, biasLon)) || [];

  if (rawResults.length === 0) {
    if (mode === "shortcut") {
      throw makeError(422, "geocode_not_found", `Không tìm thấy tọa độ cho ${roleLabel}: ${originalLabel}`);
    }
    return {
      lat: null,
      lon: null,
      label: originalLabel,
      originalLabel,
      resolvedLabel: "",
      query,
      source: "text_query",
      approximate: false,
      labelMismatch: false,
      ambiguous: false,
      unresolved: true,
      needsConfirmation: true,
      candidates: [],
    };
  }

  const scored = rawResults
    .map((cand) => ({ ...cand, ...scoreGeocodeCandidate(cand, parsedQ, contextCoord) }))
    .sort((a, b) => b.score - a.score);

  const best = scored[0];
  let approximate = false;
  let labelMismatch = Boolean(best.isPoiMismatch);
  let ambiguous = false;

  if (parsedQ.hasHouseNumber && !best.exactAddress) {
    approximate = true;
    // Flag mismatch clearly if the candidate is a POI or different sub-alley
    if (best.isPoiMismatch || best.differentSubAlley) {
      labelMismatch = true;
    }
  }

  if (scored.length >= 2 && !best.exactAddress) {
    const scoreGap = best.score - scored[1].score;
    const sepM = haversineM(best.lat, best.lon, scored[1].lat, scored[1].lon);
    if ((sepM > AMBIGUITY_DIST_M && scoreGap < 25) || (parsedQ.hasHouseNumber && scoreGap <= 15)) {
      ambiguous = true;
    }
  }

  const needsConfirmation = Boolean(ambiguous || approximate || labelMismatch);

  if (mode === "shortcut" && needsConfirmation) {
    if (parsedQ.hasHouseNumber && (approximate || labelMismatch)) {
      throw makeError(
        422,
        "geocode_needs_confirmation",
        `Không xác định chính xác địa chỉ "${originalLabel}" (OSM chỉ có địa điểm gần đúng). Hãy mở https://garmap.example.com để chọn đúng vị trí rồi gửi.`
      );
    }
    throw makeError(
      422,
      "geocode_ambiguous",
      `Địa điểm "${originalLabel}" quá mơ hồ. Hãy mở https://garmap.example.com để chọn đúng vị trí.`
    );
  }

  return {
    lat: best.lat,
    lon: best.lon,
    label: originalLabel || best.label || best.name || query,
    originalLabel: originalLabel || query,
    resolvedLabel: best.label || best.name || "",
    query,
    source: best.exactAddress ? "photon_exact" : "photon_approx",
    approximate,
    labelMismatch,
    ambiguous,
    unresolved: false,
    needsConfirmation,
    candidates: needsConfirmation
      ? scored.slice(0, 5).map((c) => ({
          name: c.name,
          label: c.label,
          lat: c.lat,
          lon: c.lon,
          exactAddress: c.exactAddress,
          isPoiMismatch: c.isPoiMismatch,
          distFromContextM: c.distFromContextM,
        }))
      : [],
  };
}

/**
 * Full safe parse + redirect resolution + geocoding pipeline for Google Maps URLs.
 * - mode: "preview" (Web Planner, returns originalLabel vs resolvedLabel + confirmation candidates)
 * - mode: "shortcut" (strict errors, refuses ambiguous / approximate house-number / POI mismatches)
 */
export async function parseAndGeocodeGoogleMapsUrl(
  rawUrl,
  { mode = "preview", currentLocation = null, fetchFn = fetch, geocodeFn = null } = {}
) {
  const resolvedUrl = await resolveGoogleMapsRedirects(rawUrl, { fetchFn });
  const extracted = extractGoogleMapsPoints(resolvedUrl);

  const hasCurrentLoc = currentLocation && isValidLatLon(currentLocation.lat, currentLocation.lon);
  let biasLat = hasCurrentLoc ? currentLocation.lat : DEFAULT_BIAS_LAT;
  let biasLon = hasCurrentLoc ? currentLocation.lon : DEFAULT_BIAS_LON;
  const geocode = geocodeFn || ((q, lat, lon) =>
    defaultPhotonGeocode(q, Math.round(lat * 10) / 10, Math.round(lon * 10) / 10, fetchFn));
  const warnings = [...extracted.warnings];

  let origin = extracted.origin;
  const originalLabel = origin?.originalLabel || extracted.originLabel || "";
  const needsOrigin = !isValidLatLon(origin?.lat, origin?.lon) && !isOriginAddress(originalLabel);
  let missingOrigin = false;
  if (needsOrigin) {
    if (hasCurrentLoc) {
      origin = {
        lat: currentLocation.lat,
        lon: currentLocation.lon,
        label: "Vị trí hiện tại",
        originalLabel,
        resolvedLabel: "Vị trí hiện tại",
        source: "current_location",
        needsConfirmation: false,
        candidates: [],
      };
      warnings.push(originalLabel
        ? "GarMap dùng vị trí hiện tại do phím tắt gửi làm điểm đi cho liên kết này."
        : "Liên kết chỉ có điểm đến. GarMap dùng vị trí hiện tại do phím tắt gửi.");
    } else {
      if (mode === "shortcut") throw makeError(422, "missing_origin", MISSING_ORIGIN_MESSAGE);
      missingOrigin = true;
      origin = {
        lat: null,
        lon: null,
        originalLabel,
        resolvedLabel: "",
        source: "missing_origin",
        unresolved: true,
        needsConfirmation: true,
        candidates: [],
      };
      warnings.push(MISSING_ORIGIN_MESSAGE);
    }
  } else {
    origin = await resolvePoint(origin, {
      mode,
      biasLat,
      biasLon,
      contextCoord: hasCurrentLoc ? currentLocation : null,
      geocode,
      roleLabel: "điểm đi",
    });
  }

  // Use resolved origin as proximity bias when geocoding destination & waypoints
  let contextCoord = hasCurrentLoc ? currentLocation : null;
  if (origin && isValidLatLon(origin.lat, origin.lon)) {
    contextCoord = { lat: origin.lat, lon: origin.lon };
    biasLat = origin.lat;
    biasLon = origin.lon;
  }

  const destination = await resolvePoint(extracted.destination, {
    mode,
    biasLat,
    biasLon,
    contextCoord,
    geocode,
    roleLabel: "điểm đến",
  });

  const waypoints = [];
  for (const wp of extracted.waypoints) {
    waypoints.push(
      await resolvePoint(wp, {
        mode,
        biasLat,
        biasLon,
        contextCoord,
        geocode,
        roleLabel: "điểm dừng",
      })
    );
  }

  // Add explicit user-facing warnings whenever any point needs confirmation
  const allPts = [
    origin ? { role: "Điểm đi", pt: origin } : null,
    ...waypoints.map((w, i) => ({ role: `Điểm dừng ${i + 1}`, pt: w })),
    destination ? { role: "Điểm đến", pt: destination } : null,
  ].filter(Boolean);

  for (const { role, pt } of allPts) {
    if (pt.source === "missing_origin") continue;
    if (pt.unresolved) {
      warnings.push(`${role} "${pt.originalLabel}" chưa tìm được tọa độ trên OSM — hãy chọn trên bản đồ trước khi gửi.`);
    } else if (pt.labelMismatch) {
      warnings.push(
        `${role} gốc "${pt.originalLabel}" KHÔNG khớp với kết quả OSM gần nhất ("${pt.resolvedLabel}"). Hãy chọn đúng điểm hoặc chạm bản đồ trước khi gửi!`
      );
    } else if (pt.approximate) {
      warnings.push(
        `${role} gốc "${pt.originalLabel}" chỉ tìm được vị trí gần đúng trên OSM ("${pt.resolvedLabel}"). Vui lòng kiểm tra trước khi gửi.`
      );
    } else if (pt.ambiguous) {
      warnings.push(`${role} "${pt.originalLabel}" có nhiều kết quả gần giống nhau — vui lòng chọn đúng điểm bên dưới.`);
    }
  }

  const needsConfirmation = allPts.some(({ pt }) => Boolean(pt.needsConfirmation));

  return {
    origin,
    waypoints,
    destination,
    missingOrigin,
    needsConfirmation,
    originalTravelMode: extracted.originalTravelMode,
    modeNormalizedToMotorcycle: extracted.modeNormalizedToMotorcycle,
    warnings,
  };
}
