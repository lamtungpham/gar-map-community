import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";

import { createApiHandler, makeTileToken, verifyTileToken } from "../src/apiHandler.mjs";
import { selectDistributedLabels } from "../src/osmStreets.mjs";
import { createRasterTileRenderer, validateTileParams } from "../src/rasterTile.mjs";
import { FileRouteStore } from "../src/store.mjs";

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "garmap-tile-test-"));
  return new FileRouteStore(dir, { prefix: "testtile" });
}

function makeSolidTilePng(r, g, b) {
  const png = new PNG({ width: 256, height: 256 });
  for (let i = 0; i < 256 * 256 * 4; i += 4) {
    png.data[i] = r;
    png.data[i + 1] = g;
    png.data[i + 2] = b;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png, { colorType: 6 });
}

function makeDistinctQuadMock() {
  const colors = {
    "52037/28849": [240, 240, 240], // TL light land
    "52038/28849": [20, 20, 20],    // TR dark text pixel
    "52037/28850": [150, 205, 225], // BL water blue
    "52038/28850": [175, 225, 165], // BR park green
  };
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const m = url.match(/\/(\d+)\/(\d+)\/(\d+)\.png$/);
    assert.ok(m, `unexpected URL: ${url}`);
    const key = `${m[2]}/${m[3]}`;
    const [r, g, b] = colors[key] || [200, 200, 200];
    return new Response(makeSolidTilePng(r, g, b), {
      status: 200,
      headers: { "Content-Type": "image/png" },
    });
  };
  return { fetchFn, calls };
}

test("validateTileParams accepts z 15-17 and rejects invalid zooms/coords", () => {
  assert.deepEqual(validateTileParams({ z: 16, qx: 208152, qy: 115400, theme: "dark" }), {
    z: 16,
    qx: 208152,
    qy: 115400,
    theme: "dark",
  });
  assert.throws(() => validateTileParams({ z: 14, qx: 1, qy: 1 }), { status: 400 });
  assert.throws(() => validateTileParams({ z: 18, qx: 1, qy: 1 }), { status: 400 });
  assert.throws(() => validateTileParams({ z: 16, qx: -1, qy: 1 }), { status: 400 });
});

function makeTestCache() {
  const m = new Map();
  return { get: (k) => m.get(k) || null, set: (k, v) => m.set(k, v) };
}

test("renderRasterTile stitches 1, 2, and 4 tiles cleanly and caches outputs", async () => {
  // Exact single-tile center: qx = 52038 * 4 + 2 = 208154, qy = 28850 * 4 + 2 = 115402
  const m1 = makeDistinctQuadMock();
  const renderer = createRasterTileRenderer({ fetchFn: m1.fetchFn, rawCache: makeTestCache(), outCache: makeTestCache() });
  const single = await renderer.renderRasterTile({ z: 16, qx: 52038 * 4 + 2, qy: 28850 * 4 + 2, theme: "light" });
  assert.equal(single.upstreamFetches, 1);
  assert.equal(single.cacheHit, false);

  // Cache hit
  const singleHit = await renderer.renderRasterTile({ z: 16, qx: 52038 * 4 + 2, qy: 28850 * 4 + 2, theme: "light" });
  assert.equal(singleHit.cacheHit, true);
  assert.equal(singleHit.upstreamFetches, 0);

  // 2-tile vertical seam: qx = 52038 * 4 + 2, qy = 28850 * 4
  const m2 = makeDistinctQuadMock();
  const renderer2 = createRasterTileRenderer({ fetchFn: m2.fetchFn, rawCache: makeTestCache(), outCache: makeTestCache() });
  const pair = await renderer2.renderRasterTile({ z: 16, qx: 52038 * 4 + 2, qy: 28850 * 4, theme: "light" });
  assert.equal(pair.upstreamFetches, 2);

  // 4-tile corner seam: qx = 52038 * 4, qy = 28850 * 4
  const m4 = makeDistinctQuadMock();
  const renderer4 = createRasterTileRenderer({ fetchFn: m4.fetchFn, rawCache: makeTestCache(), outCache: makeTestCache() });
  const quadLight = await renderer4.renderRasterTile({ z: 16, qx: 52038 * 4, qy: 28850 * 4, theme: "light" });
  assert.equal(quadLight.upstreamFetches, 4);
  const decodedLight = PNG.sync.read(quadLight.png);
  assert.equal(decodedLight.width, 256);
  assert.equal(decodedLight.height, 256);
  const allowedLevels = new Set([0, 85, 170, 255]);
  for (let i = 0; i < decodedLight.data.length; i += 4 * 37) {
    assert.ok(allowedLevels.has(decodedLight.data[i]));
    assert.ok(allowedLevels.has(decodedLight.data[i + 1]));
    assert.ok(allowedLevels.has(decodedLight.data[i + 2]));
  }
  // Top-left corner (0,0) = tile 52037/28849 = [240,240,240] -> flat white [255,255,255]
  assert.equal(decodedLight.data[0], 255);
  // Top-right corner (255,0) = tile 52038/28849 = [20,20,20] -> flat black [0,0,0]
  const tr = 255 * 4;
  assert.equal(decodedLight.data[tr], 0);

  // Dark theme reuses raw cached upstream tiles (0 extra fetches) and quantizes flat ARGB2222
  const quadDark = await renderer4.renderRasterTile({ z: 16, qx: 52038 * 4, qy: 28850 * 4, theme: "dark" });
  assert.equal(quadDark.upstreamFetches, 0);
  const decodedDark = PNG.sync.read(quadDark.png);
  for (let i = 0; i < decodedDark.data.length; i += 4 * 37) {
    assert.ok(allowedLevels.has(decodedDark.data[i]));
    assert.ok(allowedLevels.has(decodedDark.data[i + 1]));
    assert.ok(allowedLevels.has(decodedDark.data[i + 2]));
  }
  // Light land becomes flat navy [0,0,85]
  assert.deepEqual([decodedDark.data[0], decodedDark.data[1], decodedDark.data[2]], [0, 0, 85]);
  // Dark text becomes flat white [255,255,255]
  assert.deepEqual([decodedDark.data[tr], decodedDark.data[tr + 1], decodedDark.data[tr + 2]], [255, 255, 255]);
  // Water (BL: x=0, y=255) becomes flat blue [0,85,170]
  const bl = 255 * 256 * 4;
  assert.deepEqual([decodedDark.data[bl], decodedDark.data[bl + 1], decodedDark.data[bl + 2]], [0, 85, 170]);
  // Park (BR: x=255, y=255) becomes flat green [0,85,0]
  const br = (255 * 256 + 255) * 4;
  assert.deepEqual([decodedDark.data[br], decodedDark.data[br + 1], decodedDark.data[br + 2]], [0, 85, 0]);
});

test("GET /api/map/tile enforces auth in production, validates params, rate-limits, and handles upstream failure", async () => {
  const env = { VERCEL_ENV: "production", GARMAP_TILE_SECRET: "tile-test-secret-123" };
  const store = tmpStore();
  const mock = makeDistinctQuadMock();
  const renderer = createRasterTileRenderer({ fetchFn: mock.fetchFn, rawCache: makeTestCache(), outCache: makeTestCache() });
  const handle = createApiHandler({ store, env, tileRenderer: renderer });

  // Verify token helper accepts today & rejects bogus
  const tok = makeTileToken(env);
  assert.equal(verifyTileToken(tok, env), true);
  assert.equal(verifyTileToken("deadbeefdeadbeefdeadbeef", env), false);

  // Missing token/code in production -> 401
  const r401 = await handle(new Request("http://127.0.0.1/api/map/tile?z=16&qx=208152&qy=115400"));
  assert.equal(r401.status, 401);

  // Invalid zoom with valid token -> 400
  const r400 = await handle(new Request(`http://127.0.0.1/api/map/tile?z=14&qx=10&qy=10&t=${tok}`));
  assert.equal(r400.status, 400);

  // Valid token -> 200 image/png
  const r200 = await handle(new Request(`http://127.0.0.1/api/map/tile?z=16&qx=208152&qy=115400&t=${tok}`));
  assert.equal(r200.status, 200);
  assert.equal(r200.headers.get("Content-Type"), "image/png");
  assert.ok(r200.headers.get("Cache-Control").includes("s-maxage=86400"));

  // Valid active route code -> 200 image/png
  await store.create({
    code: "TILE01",
    v: 1,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    routeChunks: [],
    streetChunks: [],
  });
  const rCode = await handle(new Request("http://127.0.0.1/api/map/tile?z=16&qx=208152&qy=115400&code=TILE01"));
  assert.equal(rCode.status, 200);

  // Upstream failure -> 502 JSON so watch falls back to vector
  const failRenderer = createRasterTileRenderer({
    fetchFn: async () => new Response("blocked", { status: 503 }),
    rawCache: { get: () => null, set: () => {} },
    outCache: { get: () => null, set: () => {} },
  });
  const failHandle = createApiHandler({ store: tmpStore(), env, tileRenderer: failRenderer });
  const r502 = await failHandle(new Request(`http://127.0.0.1/api/map/tile?z=16&qx=208152&qy=115400&t=${tok}`));
  assert.equal(r502.status, 502);
  const j502 = await r502.json();
  assert.equal(j502.error, "tile_upstream_failed");

  // Rate limit -> 429
  const rlStore = tmpStore();
  const rlHandle = createApiHandler({ store: rlStore, env, tileRenderer: renderer });
  let got429 = false;
  for (let i = 0; i < 65; i++) {
    const resp = await rlHandle(new Request(`http://127.0.0.1/api/map/tile?z=16&qx=208152&qy=115400&t=${tok}`));
    if (resp.status === 429) {
      got429 = true;
      break;
    }
  }
  assert.equal(got429, true);

  // /api/health reports basemap capability
  const h = await (await handle(new Request("http://127.0.0.1/api/health"))).json();
  assert.equal(h.basemap.rasterProvider, "osmfr-stitched-256");
  assert.deepEqual(h.basemap.tileZooms, [15, 16, 17]);
});

test("selectDistributedLabels spreads road names along route buckets and includes POI + water kinds", () => {
  const roadCandidates = [
    { mx: 10, my: 10, name: "Phố A", distance: 12, alongM: 50, bearingDeg: 0 },
    { mx: 15, my: 12, name: "Phố B", distance: 18, alongM: 80, bearingDeg: 90 },
    { mx: 20, my: 14, name: "Phố C", distance: 22, alongM: 120, bearingDeg: 45 },
    { mx: 25, my: 16, name: "Phố D", distance: 40, alongM: 160, bearingDeg: 135 },
    { mx: 10, my: 600, name: "Phố E", distance: 15, alongM: 600, bearingDeg: 10 },
    { mx: 10, my: 1200, name: "Phố F", distance: 10, alongM: 1200, bearingDeg: 85 },
  ];
  const poiCandidates = [
    { mx: 30, my: 20, name: "Bệnh viện K", distance: 25 },
    { mx: 35, my: 25, name: "Bệnh viện K", distance: 50 }, // dup
  ];
  const waterCandidates = [
    { mx: 100, my: 100, name: "Hồ Hoàn Kiếm", distance: 45 },
  ];
  const out = selectDistributedLabels({ roadCandidates, poiCandidates, waterCandidates });
  assert.ok(out.length <= 36);
  // Contains kind=2 water (bearing=-1), kind=1 deduplicated POI (bearing=-1), and bucket-spread kind=0 roads with bearingDeg
  assert.deepEqual(out.filter((x) => x[3] === 2).map((x) => [x[2], x[4]]), [["Hồ Hoàn Kiếm", -1]]);
  assert.deepEqual(out.filter((x) => x[3] === 1).map((x) => [x[2], x[4]]), [["Bệnh viện K", -1]]);
  // Road names come FIRST so Vector fallback prioritizes rotated street names before POIs
  assert.equal(out[0][3], 0);
  const roadRows = out.filter((x) => x[3] === 0);
  const roadNames = roadRows.map((x) => x[2]);
  assert.ok(roadNames.includes("Phố A"));
  assert.equal(roadRows.find((x) => x[2] === "Phố B")[4], 90);
  assert.ok(roadNames.includes("Phố E"));
  assert.ok(roadNames.includes("Phố F"));
  assert.equal(roadNames.includes("Phố D"), false);
});

test("VIETMAP_TILE_KEY serves Vietmap Static PNG and auto-falls back to osmfr on 423/401/429 without leaking key", async () => {
  const vmTileKey = "vm_tile_secret_DO_NOT_LEAK_7766";
  const env = { VERCEL_ENV: "production", GARMAP_TILE_SECRET: "tile-sec-vm", VIETMAP_TILE_KEY: vmTileKey };
  const tok = makeTileToken(env);
  const vmPng = makeSolidTilePng(235, 225, 210);
  const osmPng = makeSolidTilePng(180, 210, 230);

  // 1) Happy path: Vietmap 200 -> X-GarMap-Tile-Provider: vietmap-static-256
  const storeOk = tmpStore();
  const hOk = createApiHandler({
    store: storeOk,
    env,
    tileFetchFn: async (url) => {
      assert.ok(url.includes("maps.vietmap.vn/api/maps/statics/tm"));
      return new Response(vmPng, { status: 200, headers: { "Content-Type": "image/png" } });
    },
  });
  const rOk = await hOk(new Request(`http://127.0.0.1/api/map/tile?z=16&qx=208152&qy=115400&t=${tok}`));
  assert.equal(rOk.status, 200);
  assert.equal(rOk.headers.get("X-GarMap-Tile-Provider"), "vietmap-static-256");

  // Same-origin /api/map/web-style exposes Vietmap lm/dm style; cross-origin falls back to OpenFreeMap
  const wsSame = await (
    await hOk(new Request("http://127.0.0.1/api/map/web-style?theme=light", { headers: { "sec-fetch-site": "same-origin" } }))
  ).json();
  assert.equal(wsSame.provider, "vietmap-tilemap");
  assert.ok(wsSame.styleUrl.includes("/lm/style.json"));

  const wsCross = await (
    await hOk(new Request("http://127.0.0.1/api/map/web-style?theme=light", { headers: { "sec-fetch-site": "cross-site" } }))
  ).json();
  assert.equal(wsCross.provider, "openfreemap");
  assert.equal(JSON.stringify(wsCross).includes(vmTileKey), false);

  // 2) Fallback cases: 423, 401, 429 -> auto-fallback to osmfr without leaking key
  for (const [status, expectedStatus] of [
    [423, "vietmap_tile_quota_423"],
    [401, "vietmap_tile_auth_failed"],
    [429, "vietmap_tile_rate_limited"],
  ]) {
    const r = createRasterTileRenderer({
      env,
      rawCache: makeTestCache(),
      outCache: makeTestCache(),
      fetchFn: async (url) => {
        if (url.includes("maps.vietmap.vn")) {
          return new Response(`limited ${vmTileKey}`, { status });
        }
        return new Response(osmPng, { status: 200, headers: { "Content-Type": "image/png" } });
      },
    });
    const h = createApiHandler({ store: tmpStore(), env, tileRenderer: r });
    const res = await h(new Request(`http://127.0.0.1/api/map/tile?z=16&qx=208152&qy=115400&t=${tok}`));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-GarMap-Tile-Provider"), "osmfr-stitched-256");

    const health = await (await h(new Request("http://127.0.0.1/api/health"))).json();
    assert.equal(health.basemap.vietmapTileConfigured, true);
    assert.equal(health.basemap.vietmapTileStatus, expectedStatus);
    assert.equal(health.basemap.rasterProvider, "osmfr-stitched-256");
    assert.equal(JSON.stringify(health).includes(vmTileKey), false);

    // After cooldown, /api/map/web-style also falls back to OpenFreeMap
    const wsAfter = await (
      await h(new Request("http://127.0.0.1/api/map/web-style", { headers: { "sec-fetch-site": "same-origin" } }))
    ).json();
    assert.equal(wsAfter.provider, "openfreemap");
    assert.equal(JSON.stringify(wsAfter).includes(vmTileKey), false);
  }
});
