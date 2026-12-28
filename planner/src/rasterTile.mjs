// Server-side 256x256 raster basemap tile renderer for GarMap Watch App (FR255).
// Primary (optional): VIETMAP Static Map API when VIETMAP_TILE_KEY is set and within daily cap / not in cooldown.
// Fallback (default): OpenStreetMap France (osmfr) stitched 256x256 — crisp Vietnamese labels, buildings, parks, water.
// Privacy: accepts ONLY quantized quarter-tile integer coordinates (qx, qy) at z in {15, 16, 17}; NEVER logs keys or coords.

import { PNG } from "pngjs";
import { redactSecret } from "./vietmap.mjs";

const TILE_SIZE = 256;
const QUARTER_PX = 64;
const ALLOWED_ZOOMS = new Set([15, 16, 17]);
const SUBDOMAINS = ["a", "b", "c"];
const USER_AGENT = "GarMap-Planner/0.5.2 (+https://garmap.example.com; non-profit beta watch nav)";
const FETCH_TIMEOUT_MS = 6000;
const VIETMAP_TIMEOUT_MS = 5500;
const VIETMAP_STATIC_URL = "https://maps.vietmap.vn/api/maps/statics/tm";
const MAX_CONCURRENT = 2;

const DEFAULT_VIETMAP_TILE_CAP = 400;
const COOLDOWN_AUTH_MS = 15 * 60_000;
const COOLDOWN_QUOTA_MS = 6 * 3600_000;
const COOLDOWN_RATE_MS = 10 * 60_000;

const MAX_RAW_TILES = 96;
const RAW_TTL_MS = 6 * 3600_000;
const MAX_OUT_PNGS = 64;
const OUT_TTL_MS = 3600_000;

class LruCache {
  constructor(maxSize, ttlMs) {
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
    this.map = new Map();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > this.ttlMs) {
      this.map.delete(key);
      return null;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.val;
  }

  set(key, val) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { at: Date.now(), val });
    while (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
}

const sharedRawCache = new LruCache(MAX_RAW_TILES, RAW_TTL_MS);
const sharedOutCache = new LruCache(MAX_OUT_PNGS, OUT_TTL_MS);

function rgbToHsl(r, g, b) {
  const rf = r / 255;
  const gf = g / 255;
  const bf = b / 255;
  const max = Math.max(rf, gf, bf);
  const min = Math.min(rf, gf, bf);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case rf:
        h = (gf - bf) / d + (gf < bf ? 6 : 0);
        break;
      case gf:
        h = (bf - rf) / d + 2;
        break;
      default:
        h = (rf - gf) / d + 4;
        break;
    }
    h *= 60;
  }
  return [h, s, l];
}

// Minimalist flat ARGB2222 quantization (every RGB channel in {0, 85, 170, 255}):
// Drops noisy peach/pink residential landuse and dense building clutter so FR255 stays airy and razor sharp.
export function quantizeLightMip(r, g, b) {
  const [h, s, l] = rgbToHsl(r, g, b);
  // Crisp black street labels (keep Vietnamese diacritics sharp)
  if (l < 0.38 && s < 0.30) return [0, 0, 0];
  // Water (clean soft cyan)
  if (h >= 165 && h <= 215 && s >= 0.16 && l >= 0.55) return [170, 255, 255];
  // Parks / green spaces
  if (h >= 80 && h <= 160 && s >= 0.20 && l >= 0.50 && l < 0.90) return [170, 255, 170];
  // True saturated trunk/primary roads only (do NOT turn pale pink/peach landuse orange)
  if ((h <= 32 || h >= 342) && s >= 0.52 && l >= 0.52 && l <= 0.78) return [255, 170, 85];
  // Secondary / tertiary yellow roads
  if (h > 32 && h < 72 && s >= 0.45 && l >= 0.68 && l <= 0.92) return [255, 255, 170];
  // Subtle road outlines
  if (l >= 0.38 && l < 0.54 && s < 0.18) return [170, 170, 170];
  // Calm clean white background
  return [255, 255, 255];
}

export function quantizeDarkMip(r, g, b) {
  const [h, s, l] = rgbToHsl(r, g, b);
  if (l < 0.38 && s < 0.30) return [255, 255, 255];
  if (h >= 165 && h <= 215 && s >= 0.16 && l >= 0.55) return [0, 85, 170];
  if (h >= 80 && h <= 160 && s >= 0.20 && l >= 0.50 && l < 0.90) return [0, 85, 0];
  if ((h <= 32 || h >= 342) && s >= 0.52 && l >= 0.52 && l <= 0.78) return [170, 85, 0];
  if (h > 32 && h < 72 && s >= 0.45 && l >= 0.68 && l <= 0.92) return [85, 85, 170];
  if (l >= 0.38 && l < 0.54 && s < 0.18) return [85, 85, 170];
  return [0, 0, 85];
}

export function quarterTileToLatLon(z, qx, qy) {
  const n = 2 ** z;
  const lon = ((qx / 4) / n) * 360 - 180;
  const mercN = Math.PI * (1 - (2 * (qy / 4)) / n);
  const lat = (Math.atan(Math.sinh(mercN)) * 180) / Math.PI;
  return [lat, lon];
}

export function validateTileParams({ z, qx, qy, theme = "light" }) {
  const zi = Number(z);
  const qxi = Number(qx);
  const qyi = Number(qy);
  if (!Number.isInteger(zi) || !ALLOWED_ZOOMS.has(zi)) {
    const err = new Error("Unsupported tile zoom (allowed: 15, 16, 17).");
    err.status = 400;
    err.code = "invalid_zoom";
    throw err;
  }
  const maxQ = 4 * 2 ** zi;
  if (
    !Number.isInteger(qxi) ||
    !Number.isInteger(qyi) ||
    qxi < 0 ||
    qyi < 0 ||
    qxi > maxQ ||
    qyi > maxQ
  ) {
    const err = new Error("Tile quarter coordinates out of range.");
    err.status = 400;
    err.code = "invalid_coords";
    throw err;
  }
  const cleanTheme = theme === "dark" ? "dark" : "light";
  return { z: zi, qx: qxi, qy: qyi, theme: cleanTheme };
}

export function buildUpstreamTileUrl(z, x, y) {
  const maxTile = 2 ** z;
  const wrappedX = ((x % maxTile) + maxTile) % maxTile;
  const sub = SUBDOMAINS[Math.abs(wrappedX + y) % SUBDOMAINS.length];
  return `https://${sub}.tile.openstreetmap.fr/osmfr/${z}/${wrappedX}/${y}.png`;
}

function todayKeyUtc() {
  return new Date().toISOString().slice(0, 10);
}

export function createRasterTileRenderer({
  fetchFn = fetch,
  env = process.env,
  store = null,
  rawCache = sharedRawCache,
  outCache = sharedOutCache,
} = {}) {
  const vmKey = String(env?.VIETMAP_TILE_KEY || "").trim();
  const vmDailyCap = Math.max(1, Number(env?.VIETMAP_TILE_DAILY_CAP || DEFAULT_VIETMAP_TILE_CAP) || DEFAULT_VIETMAP_TILE_CAP);
  let vmCooldownUntil = 0;
  let vmStatus = vmKey ? "ready" : "unconfigured";
  let vmDay = todayKeyUtc();
  let vmUsedToday = 0;

  function syncDayCounter() {
    const today = todayKeyUtc();
    if (today !== vmDay) {
      vmDay = today;
      vmUsedToday = 0;
    }
    if (vmKey && vmCooldownUntil > 0 && Date.now() >= vmCooldownUntil) {
      vmCooldownUntil = 0;
      vmStatus = "ready";
    }
  }

  function isVietmapTileReady() {
    syncDayCounter();
    if (!vmKey) return false;
    if (vmCooldownUntil > Date.now()) return false;
    if (vmUsedToday >= vmDailyCap) {
      vmStatus = "daily_cap_reached";
      return false;
    }
    return true;
  }

  function setVmCooldown(status, durationMs) {
    vmStatus = status;
    vmCooldownUntil = Date.now() + durationMs;
  }

  async function readDailyUsage() {
    syncDayCounter();
    if (!vmKey) return 0;
    if (store && typeof store.getCache === "function") {
      try {
        const stored = await store.getCache(`vm_tile_used:${vmDay}`);
        const n = Number(stored?.count ?? 0);
        if (Number.isFinite(n) && n > vmUsedToday) {
          vmUsedToday = n;
        }
      } catch {
        // Ignore store cache read failure; fall back to local counter.
      }
    }
    return vmUsedToday;
  }

  async function bumpDailyUsage() {
    syncDayCounter();
    vmUsedToday++;
    if (store && typeof store.setCache === "function") {
      try {
        await store.setCache(`vm_tile_used:${vmDay}`, { count: vmUsedToday }, 86_400);
      } catch {
        // Non-fatal.
      }
    }
  }

  function encodePngMaybeDark(decoded, theme) {
    const out = new PNG({ width: TILE_SIZE, height: TILE_SIZE });
    for (let i = 0; i < TILE_SIZE * TILE_SIZE * 4; i += 4) {
      let r = decoded.data[i];
      let g = decoded.data[i + 1];
      let b = decoded.data[i + 2];
      const a = decoded.data[i + 3];
      if (a < 250) {
        const af = a / 255;
        r = Math.round(r * af + 242 * (1 - af));
        g = Math.round(g * af + 239 * (1 - af));
        b = Math.round(b * af + 233 * (1 - af));
      }
      [r, g, b] = theme === "dark" ? quantizeDarkMip(r, g, b) : quantizeLightMip(r, g, b);
      out.data[i] = r;
      out.data[i + 1] = g;
      out.data[i + 2] = b;
      out.data[i + 3] = 255;
    }
    return PNG.sync.write(out, { colorType: 2 });
  }

  async function fetchVietmapStaticTile({ z, qx, qy, theme }) {
    const used = await readDailyUsage();
    if (used >= vmDailyCap) {
      vmStatus = "daily_cap_reached";
      return null;
    }
    if (!isVietmapTileReady()) {
      return null;
    }

    const [lat, lng] = quarterTileToLatLon(z, qx, qy);
    const form = new FormData();
    form.set("apikey", vmKey);
    form.set("lat", lat.toFixed(6));
    form.set("lng", lng.toFixed(6));
    form.set("zoom", String(z));
    form.set("size", `${TILE_SIZE}x${TILE_SIZE}`);

    try {
      const res = await fetchFn(VIETMAP_STATIC_URL, {
        method: "POST",
        body: form,
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(VIETMAP_TIMEOUT_MS),
      });
      if (res.status === 401 || res.status === 403) {
        setVmCooldown("vietmap_tile_auth_failed", COOLDOWN_AUTH_MS);
        return null;
      }
      if (res.status === 423) {
        setVmCooldown("vietmap_tile_quota_423", COOLDOWN_QUOTA_MS);
        return null;
      }
      if (res.status === 429) {
        setVmCooldown("vietmap_tile_rate_limited", COOLDOWN_RATE_MS);
        return null;
      }
      if (!res.ok) {
        return null;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const decoded = PNG.sync.read(buf);
      if (decoded.width !== TILE_SIZE || decoded.height !== TILE_SIZE) {
        return null;
      }
      await bumpDailyUsage();
      vmStatus = "ready";
      // Cache light & dark variants derived from the same Vietmap PNG? Keep raw RGB? Just output requested theme cleanly.
      const outPng = encodePngMaybeDark(decoded, theme);
      return outPng;
    } catch (err) {
      const safeMsg = redactSecret(err?.message || "vietmap_tile_error", vmKey);
      console.warn(`[GarMap-Tile] vietmap static fallback: ${safeMsg}`);
      return null;
    }
  }

  async function loadUpstreamOsmTile(z, x, y) {
    const maxTile = 2 ** z;
    if (y < 0 || y >= maxTile) return null;
    const wrappedX = ((x % maxTile) + maxTile) % maxTile;
    const key = `${z}/${wrappedX}/${y}`;
    const cached = rawCache.get(key);
    if (cached) return { data: cached, fromCache: true };

    const url = buildUpstreamTileUrl(z, wrappedX, y);
    const res = await fetchFn(url, {
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      const err = new Error(`Upstream tile HTTP ${res.status}`);
      err.status = 502;
      err.code = "tile_upstream_failed";
      throw err;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const decoded = PNG.sync.read(buf);
    if (decoded.width !== TILE_SIZE || decoded.height !== TILE_SIZE) {
      const err = new Error("Unexpected upstream tile dimensions");
      err.status = 502;
      err.code = "tile_upstream_failed";
      throw err;
    }
    rawCache.set(key, decoded.data);
    return { data: decoded.data, fromCache: false };
  }

  async function renderOsmfrTile({ z, qx, qy, theme }) {
    const pxC = qx * QUARTER_PX;
    const pyC = qy * QUARTER_PX;
    const px0 = pxC - TILE_SIZE / 2;
    const py0 = pyC - TILE_SIZE / 2;

    const txMin = Math.floor(px0 / TILE_SIZE);
    const txMax = Math.floor((px0 + TILE_SIZE - 1) / TILE_SIZE);
    const tyMin = Math.floor(py0 / TILE_SIZE);
    const tyMax = Math.floor((py0 + TILE_SIZE - 1) / TILE_SIZE);

    const needed = [];
    for (let ty = tyMin; ty <= tyMax; ty++) {
      for (let tx = txMin; tx <= txMax; tx++) {
        needed.push([tx, ty]);
      }
    }

    const loaded = new Map();
    let upstreamFetches = 0;
    let cursor = 0;
    async function worker() {
      while (cursor < needed.length) {
        const [tx, ty] = needed[cursor++];
        const item = await loadUpstreamOsmTile(z, tx, ty);
        if (item) {
          if (!item.fromCache) upstreamFetches++;
          loaded.set(`${tx},${ty}`, item.data);
        }
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(MAX_CONCURRENT, needed.length) }, worker)
    );

    const out = new PNG({ width: TILE_SIZE, height: TILE_SIZE });
    const bgR = theme === "dark" ? 0 : 255;
    const bgG = theme === "dark" ? 0 : 255;
    const bgB = theme === "dark" ? 85 : 255;

    for (let dy = 0; dy < TILE_SIZE; dy++) {
      const gy = py0 + dy;
      const ty = Math.floor(gy / TILE_SIZE);
      const sy = gy - ty * TILE_SIZE;
      for (let dx = 0; dx < TILE_SIZE; dx++) {
        const gx = px0 + dx;
        const tx = Math.floor(gx / TILE_SIZE);
        const sx = gx - tx * TILE_SIZE;
        const src = loaded.get(`${tx},${ty}`);
        const dstIdx = (dy * TILE_SIZE + dx) * 4;

        let r = bgR;
        let g = bgG;
        let b = bgB;
        if (src) {
          const srcIdx = (sy * TILE_SIZE + sx) * 4;
          const a = src[srcIdx + 3];
          if (a >= 250) {
            r = src[srcIdx];
            g = src[srcIdx + 1];
            b = src[srcIdx + 2];
          } else if (a > 0) {
            const af = a / 255;
            r = Math.round(src[srcIdx] * af + 242 * (1 - af));
            g = Math.round(src[srcIdx + 1] * af + 239 * (1 - af));
            b = Math.round(src[srcIdx + 2] * af + 233 * (1 - af));
          }
          [r, g, b] = theme === "dark" ? quantizeDarkMip(r, g, b) : quantizeLightMip(r, g, b);
        }
        out.data[dstIdx] = r;
        out.data[dstIdx + 1] = g;
        out.data[dstIdx + 2] = b;
        out.data[dstIdx + 3] = 255;
      }
    }

    const png = PNG.sync.write(out, { colorType: 2 });
    return { png, upstreamFetches };
  }

  async function renderRasterTile(params) {
    const validated = validateTileParams(params);
    const { z, qx, qy, theme } = validated;
    const outKey = `${z}/${qx}/${qy}/${theme}`;
    const hit = outCache.get(outKey);
    if (hit) {
      if (hit && typeof hit === "object" && Buffer.isBuffer(hit.png)) {
        return { png: hit.png, provider: hit.provider, cacheHit: true, upstreamFetches: 0 };
      }
      return { png: hit, provider: "osmfr-stitched-256", cacheHit: true, upstreamFetches: 0 };
    }

    if (isVietmapTileReady()) {
      const vmPng = await fetchVietmapStaticTile(validated);
      if (vmPng) {
        outCache.set(outKey, { png: vmPng, provider: "vietmap-static-256" });
        return { png: vmPng, provider: "vietmap-static-256", cacheHit: false, upstreamFetches: 1 };
      }
    }

    const { png, upstreamFetches } = await renderOsmfrTile(validated);
    outCache.set(outKey, { png, provider: "osmfr-stitched-256" });
    return { png, provider: "osmfr-stitched-256", cacheHit: false, upstreamFetches };
  }

  function getDiagnostics() {
    syncDayCounter();
    return {
      rasterProvider: isVietmapTileReady() ? "vietmap-static-256" : "osmfr-stitched-256",
      fallbackProvider: "osmfr-stitched-256",
      vietmapTileConfigured: Boolean(vmKey),
      vietmapTileStatus: vmStatus,
      vietmapTileDailyCap: vmDailyCap,
      vietmapTileUsedToday: vmUsedToday,
      tileZooms: [15, 16, 17],
    };
  }

  function getWebStyleConfig(theme = "light") {
    const fallbackStyleUrl = "https://tiles.openfreemap.org/styles/liberty";
    if (!isVietmapTileReady()) {
      return {
        provider: "openfreemap",
        styleUrl: fallbackStyleUrl,
        fallbackStyleUrl,
        vietmapTileStatus: vmStatus,
      };
    }
    const styleId = theme === "dark" ? "dm" : "lm";
    return {
      provider: "vietmap-tilemap",
      styleUrl: `https://maps.vietmap.vn/maps/styles/${styleId}/style.json?apikey=${encodeURIComponent(vmKey)}`,
      fallbackStyleUrl,
      vietmapTileStatus: vmStatus,
    };
  }

  return { renderRasterTile, getDiagnostics, getWebStyleConfig };
}
