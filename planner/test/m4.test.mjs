import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  extractGoogleMapsPoints,
  parseAndGeocodeGoogleMapsUrl,
  resolveGoogleMapsRedirects,
  validateGoogleMapsUrl,
} from "../src/googleMaps.mjs";
import { fetchValhallaMotorcycleRoute } from "../src/valhalla.mjs";
import { FileRouteStore, RedisRouteStore } from "../src/store.mjs";
import { createApiHandler } from "../src/apiHandler.mjs";
import {
  RerouteController,
  adler31,
  decodeRouteChunks,
  filterRemainingWaypoints,
  updateVisitedWaypoints,
} from "../src/protocol.mjs";

function encodePolyline6(coords) {
  let out = "";
  let prevLat = 0;
  let prevLon = 0;
  const encodeNum = (v) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    let chunk = "";
    while (n >= 0x20) {
      chunk += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    chunk += String.fromCharCode(n + 63);
    return chunk;
  };
  for (const [lat, lon] of coords) {
    const ilat = Math.round(lat * 1e6);
    const ilon = Math.round(lon * 1e6);
    out += encodeNum(ilat - prevLat) + encodeNum(ilon - prevLon);
    prevLat = ilat;
    prevLon = ilon;
  }
  return out;
}

class MockRedisClient {
  constructor() {
    this.map = new Map();
  }
  async get(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  }
  async set(k, v) {
    this.map.set(k, v);
    return "OK";
  }
  async del(k) {
    return this.map.delete(k) ? 1 : 0;
  }
  async exists(k) {
    return this.map.has(k) ? 1 : 0;
  }
  async incr(k) {
    const n = Number(this.map.get(k) || 0) + 1;
    this.map.set(k, n);
    return n;
  }
  async expire() {
    return 1;
  }
}

function makeFakeRoute(start, end, waypoints = []) {
  const shape = [
    [start.lat, start.lon],
    ...waypoints.map((w) => [w.lat, w.lon]),
    [(start.lat + end.lat) / 2, end.lon],
    [end.lat, end.lon],
  ];
  return {
    source: "mock-valhalla",
    totalDistM: 2150,
    durationSec: 420,
    shape,
    maneuvers: [
      {
        vertexIdx: 1,
        turnType: 2,
        valhallaType: 15,
        instruction: "Rẽ phải",
        streetName: "Phố Lý Thường Kiệt",
        lat: shape[1][0],
        lon: shape[1][1],
        cumDistM: 900,
        nextDistM: 1250,
        exitBearingDeg: 90,
      },
      {
        vertexIdx: shape.length - 1,
        turnType: 4,
        valhallaType: 4,
        instruction: "Đến nơi",
        streetName: "Văn Miếu",
        lat: end.lat,
        lon: end.lon,
        cumDistM: 2150,
        nextDistM: 0,
        exitBearingDeg: 0,
      },
    ],
  };
}

function makeFakeStreets() {
  return {
    source: "mock-osm",
    tileCount: 1,
    segments: [
      [0, 0, 100, 0, 3],
      [100, 0, 100, 120, 2],
      [100, 120, 0, 120, 1],
    ],
  };
}

// =============================================================================
// 1. Google Maps URL validation, SSRF blocks, redirect resolution & parsing
// =============================================================================

test("validateGoogleMapsUrl blocks SSRF targets, non-Google hosts, creds, and non-default ports", () => {
  const blocked = [
    "http://127.0.0.1:8787/api/health",
    "http://localhost/admin",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1/",
    "http://192.168.1.1/router",
    "http://[::1]/",
    "https://2130706433/",
    "https://example.com/maps/dir/21.02,105.85/21.03,105.83",
    "https://user:pass@www.google.com/maps/dir/a/b",
    "https://www.google.com:8443/maps/dir/a/b",
    "ftp://www.google.com/maps/dir/a/b",
    "https://goo.gl/notmaps123",
    "https://evil-google.com/maps/dir/a/b",
  ];
  for (const url of blocked) {
    assert.throws(() => validateGoogleMapsUrl(url), `expected blocked: ${url}`);
  }
});

test("extractGoogleMapsPoints parses long /maps/dir/, embedded data coords, and travelmode", () => {
  const urlCoords = "https://www.google.com/maps/dir/21.0242,105.8576/21.0260,105.8450/21.0277,105.8355";
  const p1 = extractGoogleMapsPoints(urlCoords);
  assert.equal(p1.missingOrigin, false);
  assert.equal(p1.origin.lat, 21.0242);
  assert.equal(p1.waypoints.length, 1);
  assert.equal(p1.waypoints[0].lon, 105.845);
  assert.equal(p1.destination.lat, 21.0277);
  assert.ok(p1.warnings.some((w) => w.includes("OpenStreetMap")));

  const urlData =
    "https://www.google.com/maps/dir/Nh%C3%A0+H%C3%A1t+L%E1%BB%9Bn/V%C4%83n+Mi%E1%BA%BFu/@21.026,105.846,15z/data=!4m14!4m13!1m5!1m1!1s0x0!2m2!1d105.8576!2d21.0242!1m5!1m1!1s0x0!2m2!1d105.8355!2d21.0277!3e0";
  const p2 = extractGoogleMapsPoints(urlData);
  assert.equal(p2.origin.lat, 21.0242);
  assert.equal(p2.origin.lon, 105.8576);
  assert.equal(p2.destination.lat, 21.0277);
  assert.equal(p2.originalTravelMode, "driving");
  assert.equal(p2.modeNormalizedToMotorcycle, false);
  assert.ok(p2.warnings.some((w) => w.includes("ô tô")));
});

test("extractGoogleMapsPoints parses api=1 with waypoints and rejects >3 waypoints", () => {
  const apiUrl =
    "https://www.google.com/maps/dir/?api=1&origin=21.0242,105.8576&destination=21.0277,105.8355&waypoints=21.025,105.850|21.026,105.842&travelmode=walking";
  const p = extractGoogleMapsPoints(apiUrl);
  assert.equal(p.waypoints.length, 2);
  assert.equal(p.originalTravelMode, "walking");
  assert.equal(p.modeNormalizedToMotorcycle, false);

  const tooMany =
    "https://www.google.com/maps/dir/?api=1&origin=21.02,105.85&destination=21.03,105.83&waypoints=21.021,105.84|21.022,105.84|21.023,105.84|21.024,105.84";
  assert.throws(() => extractGoogleMapsPoints(tooMany), (err) => err.code === "too_many_waypoints");
});

test("resolveGoogleMapsRedirects follows allowlisted short links and blocks SSRF/external/loop redirects", async () => {
  const validFetch = async (url, opts) => {
    assert.equal(opts.redirect, "manual");
    assert.equal(opts.method, "HEAD");
    if (url.startsWith("https://maps.app.goo.gl/")) {
      return new Response(null, {
        status: 302,
        headers: { Location: "https://www.google.com/maps/dir/21.0242,105.8576/21.0277,105.8355" },
      });
    }
    return new Response(null, { status: 200 });
  };
  const resolved = await resolveGoogleMapsRedirects("https://maps.app.goo.gl/TestShort1", { fetchFn: validFetch });
  assert.equal(resolved, "https://www.google.com/maps/dir/21.0242,105.8576/21.0277,105.8355");

  const externalFetch = async () =>
    new Response(null, { status: 302, headers: { Location: "https://evil.example.com/steal" } });
  await assert.rejects(
    () => resolveGoogleMapsRedirects("https://maps.app.goo.gl/Evil1", { fetchFn: externalFetch }),
    (err) => err.code === "not_google_maps"
  );

  const metadataFetch = async () =>
    new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/latest/meta-data/" } });
  await assert.rejects(
    () => resolveGoogleMapsRedirects("https://maps.app.goo.gl/Meta1", { fetchFn: metadataFetch }),
    (err) => err.code === "ssrf_blocked"
  );

  const loopFetch = async (url) => {
    const target = url.includes("LoopA") ? "https://maps.app.goo.gl/LoopB" : "https://maps.app.goo.gl/LoopA";
    return new Response(null, { status: 302, headers: { Location: target } });
  };
  await assert.rejects(
    () => resolveGoogleMapsRedirects("https://maps.app.goo.gl/LoopA", { fetchFn: loopFetch }),
    (err) => err.code === "redirect_loop"
  );
});

test("parseAndGeocodeGoogleMapsUrl handles Vietnamese names, ambiguity, and missing origin", async () => {
  const mockGeocodeAmbiguous = async () => [
    { name: "Chợ", label: "Chợ Đồng Xuân, Hoàn Kiếm", lat: 21.0381, lon: 105.8495 },
    { name: "Chợ", label: "Chợ Hà Đông, Hà Đông", lat: 20.9718, lon: 105.7788 },
  ];

  // Shortcut mode refuses ambiguous geocode
  await assert.rejects(
    () =>
      parseAndGeocodeGoogleMapsUrl("https://www.google.com/maps/dir/?api=1&origin=21.0242,105.8576&destination=Chợ", {
        mode: "shortcut",
        geocodeFn: mockGeocodeAmbiguous,
      }),
    (err) => err.code === "geocode_ambiguous"
  );

  // Preview mode returns candidates for user confirmation
  const prev = await parseAndGeocodeGoogleMapsUrl(
    "https://www.google.com/maps/dir/?api=1&origin=21.0242,105.8576&destination=Chợ",
    { mode: "preview", geocodeFn: mockGeocodeAmbiguous }
  );
  assert.equal(prev.destination.ambiguous, true);
  assert.equal(prev.destination.candidates.length, 2);

  // Destination-only link without currentLocation fails in shortcut mode, succeeds with currentLocation
  const placeUrl = "https://www.google.com/maps/place/V%C4%83n+Mi%E1%BA%BFu/@21.0277,105.8355,17z";
  await assert.rejects(
    () => parseAndGeocodeGoogleMapsUrl(placeUrl, { mode: "shortcut" }),
    (err) => err.code === "missing_origin"
  );
  const withLoc = await parseAndGeocodeGoogleMapsUrl(placeUrl, {
    mode: "shortcut",
    currentLocation: { lat: 21.0242, lon: 105.8576 },
  });
  assert.equal(withLoc.missingOrigin, false);
  assert.equal(withLoc.origin.source, "current_location");
  assert.equal(withLoc.destination.lat, 21.0277);
});

// =============================================================================
// 2. Multi-waypoint Valhalla leg merging
// =============================================================================

test("fetchValhallaMotorcycleRoute merges multi-leg routes without duplicate junction vertices", async () => {
  const leg1 = [
    [21.0242, 105.8576],
    [21.025, 105.85],
  ];
  const leg2 = [
    [21.025, 105.85],
    [21.0277, 105.8355],
  ];
  const mockFetch = async (_url, opts) => {
    const sent = JSON.parse(opts.body);
    assert.equal(sent.locations.length, 3);
    assert.equal(sent.costing, "motorcycle");
    return new Response(
      JSON.stringify({
        trip: {
          summary: { length: 2.5, time: 360 },
          legs: [
            {
              shape: encodePolyline6(leg1),
              maneuvers: [
                { type: 1, begin_shape_index: 0, instruction: "Depart" },
                { type: 4, begin_shape_index: 1, instruction: "Arrive stop 1", street_names: ["Phố Tràng Thi"] },
              ],
            },
            {
              shape: encodePolyline6(leg2),
              maneuvers: [
                { type: 1, begin_shape_index: 0, instruction: "Continue" },
                { type: 4, begin_shape_index: 1, instruction: "Arrive dest", street_names: ["Phố Quốc Tử Giám"] },
              ],
            },
          ],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const res = await fetchValhallaMotorcycleRoute(
    { lat: 21.0242, lon: 105.8576 },
    { lat: 21.0277, lon: 105.8355 },
    [{ lat: 21.025, lon: 105.85 }],
    { fetchFn: mockFetch }
  );
  assert.equal(res.rawVertCount, 3, "junction vertex should not be duplicated");
  assert.equal(res.shape.length, 3);
  assert.equal(res.maneuvers.length, 2);
  assert.equal(res.maneuvers[0].vertexIdx, 1);
  assert.equal(res.maneuvers[1].vertexIdx, 2);
  assert.ok(res.totalDistM > 1500);
});

// =============================================================================
// 3. Pairing & Route Inbox API lifecycle on BOTH FileRouteStore and RedisRouteStore
// =============================================================================

async function runPairingInboxLifecycleTest(store, label) {
  const api = createApiHandler({
    store,
    env: { VERCEL_ENV: "preview", GARMAP_ENV_PREFIX: "testm4" },
    fetchRoute: async (s, e, wps) => makeFakeRoute(s, e, wps),
    fetchStreets: async () => makeFakeStreets(),
  });

  const call = async (method, urlPath, { body, token } = {}) => {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = new Request(`http://127.0.0.1${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const res = await api(req, { clientIp: "127.0.0.1" });
    return { status: res.status, json: await res.json() };
  };

  // 1) Watch starts pairing
  const started = await call("POST", "/api/pair/start");
  assert.equal(started.status, 201, label);
  const { pairCode, watchToken } = started.json;
  assert.ok(pairCode.length === 6);
  assert.ok(watchToken.length >= 32);

  // Before claiming, watch sees paired=false
  const preCheck = await call("GET", "/api/watch/inbox", { token: watchToken });
  assert.equal(preCheck.status, 200);
  assert.equal(preCheck.json.paired, false);

  // 2) Web Planner claims pairing code (single-use!)
  const claimed = await call("POST", "/api/pair/claim", { body: { pairCode } });
  assert.equal(claimed.status, 200);
  const { senderToken } = claimed.json;
  assert.ok(senderToken.length >= 32);
  const reuseClaim = await call("POST", "/api/pair/claim", { body: { pairCode } });
  assert.equal(reuseClaim.status, 404, "pairing code must be single-use");

  const wrong = await call("POST","/api/inbox/send",{token:senderToken,body:{expectedWatchLabel:"other"}});
  assert.equal(wrong.status,409);
  // 3) Sender pushes route #1 and then route #2 BEFORE watch checks -> latest-wins!
  const s1 = await call("POST", "/api/inbox/send", {
    token: senderToken,
    body: { googleMapsUrl: "https://www.google.com/maps/dir/?api=1&origin=21.0242,105.8576&destination=21.0280,105.8400" },
  });
  assert.equal(s1.status, 201);
  assert.equal(s1.json.version, 1);
  assert.equal(s1.json.vehicleSource, "fallback");
  const pref = await call("POST", "/api/watch/inbox", {token:watchToken, body:{savedVehicleMode:"pedestrian",defer:true}});
  assert.equal(pref.json.pendingVehicleMode, "pedestrian");

  const s2 = await call("POST", "/api/inbox/send", {
    token: senderToken,
    body: { googleMapsUrl: "https://www.google.com/maps/dir/?api=1&origin=21.0242,105.8576&destination=21.0277,105.8355&travelmode=walking", savedVehicleMode:"motorcycle" },
  });
  assert.equal(s2.status, 201);
  assert.equal(s2.json.version, 2);

  // 4) Watch checks inbox -> gets ONLY v2
  const ibx = await call("GET", "/api/watch/inbox", { token: watchToken });
  assert.equal(ibx.status, 200);
  assert.equal(ibx.json.paired, true);
  assert.equal(ibx.json.hasUpdate, true);
  assert.equal(ibx.json.version, 2);
  assert.equal(ibx.json.manifest.v, 1);
  assert.equal(ibx.json.manifest.vehicleMode, "pedestrian");
  assert.equal(ibx.json.manifest.vehicleSource, "google_maps");
  const override = await call("POST", "/api/watch/inbox", {token:watchToken, body:{nextVehicleMode:"auto"}});
  assert.equal(override.json.manifest.variantMode, "auto");
  assert.equal(override.json.manifest.vehicleSource, "watch");
  assert.equal((await call("GET","/api/watch/inbox/chunks/route/0?ver=2&variant=auto",{token:watchToken})).status,200);
  assert.equal((await call("GET","/api/watch/inbox",{token:watchToken})).json.manifest.vehicleMode,"pedestrian");

  // Watch downloads chunks and verifies adler31 checksum
  const rChk = await call("GET", `/api/watch/inbox/chunks/route/0?ver=2`, { token: watchToken });
  assert.equal(rChk.status, 200);
  assert.equal(adler31(rChk.json.d), rChk.json.cs);
  const sChk = await call("GET", `/api/watch/inbox/chunks/streets/0?ver=2`, { token: watchToken });
  assert.equal(sChk.status, 200);
  assert.equal(adler31(sChk.json.d), sChk.json.cs);

  // Old version 1 chunk is no longer available
  const oldChk = await call("GET", `/api/watch/inbox/chunks/route/0?ver=1`, { token: watchToken });
  assert.equal(oldChk.status, 404);

  // Watch ACKs v2 -> next launch sees hasUpdate: false
  const acked = await call("POST", "/api/watch/inbox/ack", { token: watchToken, body: { version: 2, vehicleMode:"auto" } });
  assert.equal((await call("GET","/api/inbox/status",{token:senderToken})).json.inbox.vehicleMode,"auto");
  assert.equal(acked.status, 200);
  const afterAck = await call("GET", "/api/watch/inbox", { token: watchToken });
  assert.equal(afterAck.json.hasUpdate, false);

  const explicit = await call("POST", "/api/inbox/send", {
    token: senderToken,
    body: { googleMapsUrl:"https://www.google.com/maps/dir/21.0242,105.8576/21.0277,105.8355?dirflg=d",
      vehicleMode:"pedestrian", savedVehicleMode:"motorcycle", includePreview:true }
  });
  assert.equal(explicit.json.manifest.vehicleMode,"pedestrian");
  assert.equal(explicit.json.vehicleSource,"shortcut");

  const late = await call("POST","/api/watch/inbox/ack",{token:watchToken,body:{version:2}});
  assert.notEqual(late.status,200);
  const status = () => call("GET","/api/inbox/status",{token:senderToken});
  assert.equal((await status()).json.state,"pending");
  const web = await call("POST","/api/inbox/send",{token:senderToken,body:{
    start:{lat:21.0242,lon:105.8576},end:{lat:21.0277,lon:105.8355},vehicleMode:"pedestrian",includePreview:true}});
  assert.equal(web.json.source,"web");
  assert.equal(explicit.json.source,"shortcut");
  for (const key of ["totalDistM","durationSec","vehicleMode","maneuverCount","routeBytes","streetBytes"])
    assert.equal(web.json.manifest[key],explicit.json.manifest[key]);
  assert.deepEqual(web.json.maneuvers,explicit.json.maneuvers);
  assert.equal((await status()).json.inbox.version,web.json.version);

  // 5) Delete pending inbox
  const del = await call("DELETE", "/api/inbox/pending", { token: senderToken });
  assert.equal(del.status, 200);
  assert.equal(del.json.deleted, true);

  // 6) Rotate sender token: old sender fails 401, new sender works, watch token stays valid
  const rot = await call("POST", "/api/pair/rotate-sender", { token: senderToken });
  assert.equal(rot.status, 200);
  const newSender = rot.json.senderToken;
  assert.notEqual(newSender, senderToken);
  const oldSenderCheck = await call("GET", "/api/inbox/status", { token: senderToken });
  assert.equal(oldSenderCheck.status, 401);
  const newSenderCheck = await call("GET", "/api/inbox/status", { token: newSender });
  assert.equal(newSenderCheck.status, 200);
  const watchStillOk = await call("GET", "/api/watch/inbox", { token: watchToken });
  assert.equal(watchStillOk.status, 200);

  // 7) Full unpair invalidates both watch & sender tokens
  const unpair = await call("POST", "/api/pair/unpair", { token: newSender });
  assert.equal(unpair.status, 200);
  assert.equal((await call("GET", "/api/watch/inbox", { token: watchToken })).status, 401);
  assert.equal((await call("GET", "/api/inbox/status", { token: newSender })).status, 401);

  // 8) Legacy 6-char route flow still works identically
  const legacyCreate = await call("POST", "/api/routes", {
    body: { start: { lat: 21.0242, lon: 105.8576 }, end: { lat: 21.0277, lon: 105.8355 } },
  });
  assert.equal(legacyCreate.status, 201);
  const legacyCode = legacyCreate.json.code;
  assert.equal((await call("GET", `/api/routes/${legacyCode}/manifest`)).status, 200);
  assert.equal((await call("DELETE", `/api/routes/${legacyCode}`)).status, 200);
}

test("Pairing & Inbox lifecycle passes on FileRouteStore and stores only token hashes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "garmap-m4-"));
  const store = new FileRouteStore(dir, { prefix: "testm4" });
  await runPairingInboxLifecycleTest(store, "FileRouteStore");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Pairing & Inbox lifecycle passes on RedisRouteStore (mocked client)", async () => {
  const store = new RedisRouteStore({ redisClient: new MockRedisClient(), prefix: "testm4" });
  await runPairingInboxLifecycleTest(store, "RedisRouteStore");
});

test("POST /api/gmaps/parse returns routePreview without writing to inbox", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "garmap-m4-prev-"));
  const store = new FileRouteStore(dir, { prefix: "testm4" });
  const api = createApiHandler({
    store,
    env: { VERCEL_ENV: "preview", GARMAP_ENV_PREFIX: "testm4" },
    fetchRoute: async (s, e, wps) => makeFakeRoute(s, e, wps),
    fetchStreets: async () => makeFakeStreets(),
  });
  const req = new Request("http://127.0.0.1/api/gmaps/parse", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: "https://www.google.com/maps/dir/?api=1&origin=21.0242,105.8576&destination=21.0277,105.8355&travelmode=driving",
      previewRoute: true,
    }),
  });
  const res = await api(req, { clientIp: "127.0.0.1" });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.modeNormalizedToMotorcycle, false);
  assert.equal(json.vehicleMode, "auto");
  assert.ok(json.routePreview && json.routePreview.geojson.geometry.coordinates.length >= 2);
  const directions = "https://www.google.com/maps/dir/21.0242,105.8576/21.0277,105.8355";
  for (const [suffix, expected] of [["?dirflg=w","pedestrian"], ["?mode=walking","pedestrian"], ["","motorcycle"], ["?mode=bicycling",null], ["?mode=walking&dirflg=d",null]]) {
    const response = await api(new Request(req.url, {method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({url:directions+suffix, savedVehicleMode:"motorcycle", previewRoute:true})}), {clientIp:"127.0.0.1"});
    assert.equal(response.status, expected ? 200 : 422);
    if (expected) assert.equal((await response.json()).routePreview.vehicleMode, expected);
  }
  assert.equal(store.inboxes.size, 0, "preview must never write to inbox");
  fs.rmSync(dir, { recursive: true, force: true });
});

// =============================================================================
// 4. GarMap 0.4.1 Regression Tests: house-number alley vs POI, structured data=,
//    2-hop redirect, RerouteController, waypoint retention & POST /api/reroute
// =============================================================================

test("extractGoogleMapsPoints preserves structured data= stop coords and !3d!4d even with partial coords", () => {
  // Structured !1m5 blocks where origin has embedded coord and destination has embedded coord
  const urlStructured =
    "https://www.google.com/maps/dir/Nh%C3%A0+H%C3%A1t+L%E1%BB%9Bn/41+Ng%C3%B5+M%E1%BA%ABu+A/@21.025,105.845,16z/data=!4m14!4m13!1m5!1m1!1s0x1!2m2!1d105.8576!2d21.0242!1m5!1m1!1s0x2!2m2!1d105.8351!2d21.0229!3e9";
  const parsed = extractGoogleMapsPoints(urlStructured);
  assert.equal(parsed.origin.lat, 21.0242);
  assert.equal(parsed.origin.lon, 105.8576);
  assert.equal(parsed.destination.lat, 21.0229);
  assert.equal(parsed.destination.lon, 105.8351);
  assert.equal(parsed.destination.originalLabel, "41 Ngõ Mẫu A");
  assert.equal(parsed.destination.source, "data_coord");
  assert.equal(parsed.originalTravelMode, "motorcycle");
  assert.equal(parsed.modeNormalizedToMotorcycle, false);

  // Place URL with !3d<lat>!4d<lon>
  const placeUrl =
    "https://www.google.com/maps/place/41+Ng%C3%B5+M%E1%BA%ABu+A/@21.020,105.830,17z/data=!3m1!4b1!4m6!3m5!1s0x3!8m2!3d21.02291!4d105.83512!16s%2Fg%2F1";
  const pp = extractGoogleMapsPoints(placeUrl);
  assert.equal(pp.missingOrigin, true);
  assert.equal(pp.destination.lat, 21.02291);
  assert.equal(pp.destination.lon, 105.83512);
  assert.equal(pp.destination.originalLabel, "41 Ngõ Mẫu A");
});

test("resolveGoogleMapsRedirects follows 2 allowlisted hops until final URL with data= coords", async () => {
  const hops = {
    "https://maps.app.goo.gl/Hop2Test": "https://maps.google.com/maps?cid=123",
    "https://maps.google.com/maps?cid=123":
      "https://www.google.com/maps/dir/21.0242,105.8576/41+Ng%C3%B5+M%E1%BA%ABu+A/data=!1m5!1m1!1s0x1!2m2!1d105.8576!2d21.0242!1m5!1m1!1s0x2!2m2!1d105.8351!2d21.0229",
  };
  const mockFetch = async (url, opts) => {
    assert.equal(opts.redirect, "manual");
    const loc = hops[url];
    return loc ? new Response(null, { status: 302, headers: { Location: loc } }) : new Response(null, { status: 200 });
  };
  const resolved = await resolveGoogleMapsRedirects("https://maps.app.goo.gl/Hop2Test", { fetchFn: mockFetch });
  assert.ok(resolved.includes("!1d105.8351!2d21.0229"));
});

test("house-number alley address NEVER silently maps to a nearby school POI (anonymized regression)", async () => {
  const url = "https://www.google.com/maps/dir/21.0235,105.8332/41+Ng%C3%B5+V%C4%83n+Ch%C6%B0%C6%A1ng";

  // Case A: Photon only has a school POI and an alley segment (no exact house number 41)
  const photonOnlyPoiAndAlley = async () => [
    {
      name: "Trường Tiểu học Mẫu",
      label: "Trường Tiểu học Mẫu, Ngõ Văn Chương, Văn Miếu, Hà Nội",
      housenumber: "",
      street: "Ngõ Văn Chương",
      locality: "Văn Chương",
      district: "Văn Miếu - Quốc Tử Giám",
      city: "Hà Nội",
      osmKey: "amenity",
      osmValue: "school",
      type: "house",
      lat: 21.0231,
      lon: 105.8359,
    },
    {
      name: "Ngõ Văn Chương",
      label: "Ngõ Văn Chương, Văn Chương, Hà Nội",
      housenumber: "",
      street: "Ngõ Văn Chương",
      locality: "Văn Chương",
      district: "Văn Miếu - Quốc Tử Giám",
      city: "Hà Nội",
      osmKey: "highway",
      osmValue: "residential",
      type: "street",
      lat: 21.0228,
      lon: 105.8349,
    },
  ];

  // Preview mode: must NOT pick school POI silently; keeps originalLabel & asks confirmation
  const prev = await parseAndGeocodeGoogleMapsUrl(url, { mode: "preview", geocodeFn: photonOnlyPoiAndAlley });
  assert.equal(prev.destination.originalLabel, "41 Ngõ Văn Chương");
  assert.equal(prev.destination.approximate, true);
  assert.equal(prev.destination.needsConfirmation, true);
  assert.equal(prev.needsConfirmation, true);
  assert.ok(!prev.destination.resolvedLabel.includes("Trường Tiểu học"), "school POI must be penalized below alley street");
  assert.ok(prev.destination.candidates.length >= 2);
  assert.ok(prev.warnings.some((w) => w.includes("41 Ngõ Văn Chương")));

  // Shortcut mode: refuses to guess! Returns 422 geocode_needs_confirmation
  await assert.rejects(
    () => parseAndGeocodeGoogleMapsUrl(url, { mode: "shortcut", geocodeFn: photonOnlyPoiAndAlley }),
    (err) => err.code === "geocode_needs_confirmation" && err.status === 422
  );

  // Case B: Photon returns school POI first AND exact house number 41 second -> must pick exact house 41!
  const photonWithExact = async () => [
    {
      name: "Trường Tiểu học Mẫu",
      label: "Trường Tiểu học Mẫu, Ngõ Văn Chương, Hà Nội",
      housenumber: "",
      street: "Ngõ Văn Chương",
      locality: "Văn Chương",
      district: "Văn Miếu - Quốc Tử Giám",
      city: "Hà Nội",
      osmKey: "amenity",
      osmValue: "school",
      type: "house",
      lat: 21.0231,
      lon: 105.8359,
    },
    {
      name: "",
      label: "41 Ngõ Văn Chương, Văn Chương, Hà Nội",
      housenumber: "41",
      street: "Ngõ Văn Chương",
      locality: "Văn Chương",
      district: "Văn Miếu - Quốc Tử Giám",
      city: "Hà Nội",
      osmKey: "building",
      osmValue: "yes",
      type: "house",
      lat: 21.0226,
      lon: 105.8342,
    },
  ];
  const exact = await parseAndGeocodeGoogleMapsUrl(url, { mode: "shortcut", geocodeFn: photonWithExact });
  assert.equal(exact.destination.source, "photon_exact");
  assert.equal(exact.destination.needsConfirmation, false);
  assert.equal(exact.destination.lat, 21.0226);
});

test("RerouteController guards GPS spikes, stationary, poor fix, pause, near-dest, turn grace, cooldown, and backoff", () => {
  const rc = new RerouteController();
  rc.resetOnRoute(0);

  // On route -> false
  assert.equal(
    rc.evaluate({ nowMs: 10_000, hasFix: true, gpsQuality: 4, distFromRouteM: 12, speedMps: 6, px: 0, py: 0 }).shouldReroute,
    false
  );

  // Single-sample GPS jump -> never reroutes; returns on-route resets counter
  assert.equal(
    rc.evaluate({ nowMs: 12_000, hasFix: true, gpsQuality: 4, distFromRouteM: 80, speedMps: 6, px: 80, py: 0 }).shouldReroute,
    false
  );
  assert.equal(rc.offRouteCount, 1);
  assert.equal(
    rc.evaluate({ nowMs: 14_000, hasFix: true, gpsQuality: 4, distFromRouteM: 10, speedMps: 6, px: 5, py: 10 }).shouldReroute,
    false
  );
  assert.equal(rc.offRouteCount, 0);

  // Poor GPS quality -> false
  assert.equal(
    rc.evaluate({ nowMs: 16_000, hasFix: true, gpsQuality: 2, distFromRouteM: 90, speedMps: 6, px: 90, py: 20 }).shouldReroute,
    false
  );

  // Paused -> false
  assert.equal(
    rc.evaluate({ nowMs: 18_000, isPaused: true, hasFix: true, gpsQuality: 4, distFromRouteM: 90, speedMps: 6, px: 90, py: 30 }).shouldReroute,
    false
  );

  // Near destination -> false (no loop!)
  assert.equal(
    rc.evaluate({ nowMs: 20_000, hasFix: true, gpsQuality: 4, distFromRouteM: 45, distToDestM: 40, speedMps: 5, px: 60, py: 40 }).shouldReroute,
    false
  );

  // Stationary indoors (speed < 1.5 m/s and disp < 15 m) -> false
  for (let t = 22_000; t <= 32_000; t += 2_000) {
    assert.equal(
      rc.evaluate({ nowMs: t, hasFix: true, gpsQuality: 4, distFromRouteM: 70, speedMps: 0.4, px: 70, py: 50 }).shouldReroute,
      false
    );
  }

  // Post-turn grace (2s) suppresses immediately after maneuver change
  rc.onManeuverChanged(40_000);
  assert.equal(
    rc.evaluate({ nowMs: 41_000, hasFix: true, gpsQuality: 4, distFromRouteM: 75, speedMps: 7, px: 75, py: 80 }).shouldReroute,
    false
  );

  // Sustained genuine off-route (3 samples, >= 2.5s, moving, >25m GOOD) -> triggers ONCE
  const s1 = rc.evaluate({ nowMs: 50_000, hasFix: true, gpsQuality: 4, distFromRouteM: 55, speedMps: 6, px: 55, py: 100 });
  const s2 = rc.evaluate({ nowMs: 52_000, hasFix: true, gpsQuality: 4, distFromRouteM: 62, speedMps: 6, px: 62, py: 112 });
  const s3 = rc.evaluate({ nowMs: 54_000, hasFix: true, gpsQuality: 4, distFromRouteM: 70, speedMps: 6, px: 70, py: 124 });
  const s4 = rc.evaluate({ isRerouting: true, nowMs: 56_500, hasFix: true, gpsQuality: 4, distFromRouteM: 78, speedMps: 6, px: 78, py: 136 });
  assert.equal(s1.shouldReroute, false);
  assert.equal(s2.shouldReroute, false);
  assert.equal(s3.shouldReroute, true);
  assert.equal(s4.shouldReroute, false);

  // Cooldown after success (12s)
  rc.onRerouteSuccess(56_500);
  assert.equal(
    rc.evaluate({ nowMs: 65_000, hasFix: true, gpsQuality: 4, distFromRouteM: 90, speedMps: 6, px: 90, py: 180 }).reason,
    "cooldown"
  );

  // Error backoff & max consecutive errors pause
  rc.onRerouteFailure(80_000, 90, 200);
  rc.onRerouteFailure(130_000, 90, 205);
  rc.onRerouteFailure(230_000, 90, 210);
  assert.equal(
    rc.evaluate({ nowMs: 400_000, hasFix: true, gpsQuality: 4, distFromRouteM: 90, speedMps: 6, px: 95, py: 215 }).reason,
    "max_err_streak"
  );
  // Moving >= 40m unlocks error pause
  assert.notEqual(
    rc.evaluate({ nowMs: 402_000, hasFix: true, gpsQuality: 4, distFromRouteM: 90, speedMps: 6, px: 95, py: 260 }).reason,
    "max_err_streak"
  );
});

test("updateVisitedWaypoints drops passed stop and preserves remaining stops in order", () => {
  const wps = [
    { lat: 21.025, lon: 105.85, x: 0, y: 200, cumDistM: 200 },
    { lat: 21.026, lon: 105.84, x: 300, y: 200, cumDistM: 500 },
  ];
  let visited = [false, false];
  // Rider passes within 20m of stop 0
  visited = updateVisitedWaypoints({ waypoints: wps, visitedFlags: visited, px: 10, py: 215, progressM: 210, distFromRouteM: 12 });
  assert.deepEqual(visited, [true, false]);
  const rem = filterRemainingWaypoints(wps, visited);
  assert.equal(rem.length, 1);
  assert.equal(rem[0].cumDistM, 500);
});

test("POST /api/reroute requires auth, preserves remaining waypoints, returns v1 chunks, and rejects near-dest", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "garmap-rr-"));
  const store = new FileRouteStore(dir, { prefix: "testrr" });
  const alertRequests = [];
  const api = createApiHandler({
    store,
    env: { VERCEL_ENV: "preview", GARMAP_ENV_PREFIX: "testrr" },
    fetchRoute: async (s, e, wps = []) => ({ ...makeFakeRoute(s, e, wps), stopCumDistM: wps.map(() => 800) }),
    fetchStreets: async () => makeFakeStreets(),
    getAlerts: (shape, _projection, _points, mask) => {
      alertRequests.push({ shape, mask });
      return { items: (mask & 1) ? [
        { type: 1, distanceM: 100, endM: 100, x: 100, y: 0, limit: 40, direction: -1, confidence: 1 },
      ] : [] };
    },
  });

  const call = async (method, urlPath, { body, token } = {}) => {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await api(
      new Request(`http://127.0.0.1${urlPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
      { clientIp: "127.0.0.1" }
    );
    return { status: res.status, json: await res.json() };
  };

  // Unauthenticated -> 401
  assert.equal(
    (
      await call("POST", "/api/reroute", {
        body: { current: { lat: 21.024, lon: 105.857 }, destination: { lat: 21.028, lon: 105.835 } },
      })
    ).status,
    401
  );

  // Pair watch and reroute with Bearer watchToken + 1 remaining waypoint
  const ps = await call("POST", "/api/pair/start");
  const wt = ps.json.watchToken;
  const rr = await call("POST", "/api/reroute", {
    token: wt,
    body: {
      vehicleMode: "auto",
      current: { lat: 21.0245, lon: 105.856 },
      destination: { lat: 21.0277, lon: 105.8355 },
      waypoints: [{ lat: 21.026, lon: 105.845 }],
      alertMask: 1,
    },
  });
  assert.equal(rr.status, 201);
  assert.equal(rr.json.manifest.vehicleMode, "auto");
  assert.equal(rr.json.manifest.v, 1);
  assert.equal(rr.json.manifest.alertMask, 1);
  assert.deepEqual(alertRequests[0].shape[0], [21.0245, 105.856]);
  assert.equal(alertRequests[0].mask, 1);
  assert.equal(rr.json.manifest.destLatE5, 2102770);
  assert.equal(rr.json.manifest.destLonE5, 10583550);
  assert.equal(rr.json.manifest.waypoints.length, 3); // [latE5, lonE5, cumDistM]

  // Chunks downloadable via existing v1 endpoint with valid adler31
  const chk = await call("GET", `/api/routes/${rr.json.code}/chunks/route/0`);
  assert.equal(chk.status, 200);
  assert.equal(adler31(chk.json.d), chk.json.cs);
  assert.deepEqual(decodeRouteChunks([chk.json.d]).alerts.map(a => a.type), [1]);

  // Near destination (< 25m) rejected
  const near = await call("POST", "/api/reroute", {
    token: wt,
    body: { current: { lat: 21.0277, lon: 105.8355 }, destination: { lat: 21.02775, lon: 105.83555 } },
  });
  assert.equal(near.status, 400);

  // Route-code fallback auth also works
  const rrCode = await call("POST", "/api/reroute", {
    body: {
      routeCode: rr.json.code,
      current: { lat: 21.025, lon: 105.854 },
      alertMask: 0,
      destination: { lat: 21.0277, lon: 105.8355 },
    },
  });
  assert.equal(rrCode.status, 201);
  assert.equal(rrCode.json.manifest.alertMask, 0);
  assert.deepEqual(alertRequests[1].shape[0], [21.025, 105.854]);
  const filteredChunk = await call("GET", `/api/routes/${rrCode.json.code}/chunks/route/0`);
  assert.deepEqual(decodeRouteChunks([filteredChunk.json.d]).alerts, []);

  fs.rmSync(dir, { recursive: true, force: true });
});

// =============================================================================
// 5. GarMap 0.4.2 Sync Optimization Tests: display-only watchLabel, zero auth
//    authority, paired web resend w/ preview, ACK transition, pairing expiry,
//    and reroute coexistence with un-ACKed pending inbox route.
// =============================================================================

async function runSyncOptimizationTest(store, label) {
  const api = createApiHandler({
    store,
    env: { VERCEL_ENV: "preview", GARMAP_ENV_PREFIX: "testm42" },
    fetchRoute: async (s, e, wps = []) => ({ ...makeFakeRoute(s, e, wps), stopCumDistM: wps.map(() => 600) }),
    fetchStreets: async () => makeFakeStreets(),
  });

  const call = async (method, urlPath, { body, token } = {}) => {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await api(
      new Request(`http://127.0.0.1${urlPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
      { clientIp: "127.0.0.1" }
    );
    return { status: res.status, json: await res.json() };
  };

  // 1) Default watchLabel returned on start & claim
  const started = await call("POST", "/api/pair/start");
  assert.equal(started.status, 201, label);
  const { pairCode, watchId, watchToken, watchLabel: initLabel } = started.json;
  assert.match(initLabel, /^FR255-[A-F0-9]{4}$/);

  const claimed = await call("POST", "/api/pair/claim", { body: { pairCode } });
  assert.equal(claimed.status, 200);
  const { senderToken } = claimed.json;
  assert.equal(claimed.json.watchLabel, initLabel);

  // 2) Rename watchLabel via senderToken & reject invalid labels
  assert.equal((await call("POST", "/api/pair/label", { token: senderToken, body: { label: "   " } })).status, 400);
  assert.equal((await call("POST", "/api/pair/label", { token: senderToken, body: { label: "x".repeat(33) } })).status, 400);
  const renamed = await call("POST", "/api/pair/label", {
    token: senderToken,
    body: { label: "  FR255   của Tùng  " },
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.json.watchLabel, "FR255 của Tùng");

  // Status persists new watchLabel
  const st0 = await call("GET", "/api/inbox/status", { token: senderToken });
  assert.equal(st0.status, 200);
  assert.equal(st0.json.watchLabel, "FR255 của Tùng");
  assert.equal(st0.json.pending, false);

  // 3) Security proof: watchLabel and watchId have ZERO auth authority anywhere
  for (const fakeTok of ["FR255 cua Tung", initLabel, watchId, pairCode]) {
    assert.equal((await call("GET", "/api/inbox/status", { token: fakeTok })).status, 401);
    assert.equal(
      (
        await call("POST", "/api/inbox/send", {
          token: fakeTok,
          body: { start: { lat: 21.0242, lon: 105.8576 }, end: { lat: 21.0277, lon: 105.8355 } },
        })
      ).status,
      401
    );
    assert.equal((await call("GET", "/api/watch/inbox", { token: fakeTok })).status, 401);
    assert.equal((await call("POST", "/api/pair/label", { token: fakeTok, body: { label: "Hack" } })).status, 401);
    assert.equal((await call("POST", "/api/pair/unpair", { token: fakeTok })).status, 401);
    assert.equal(
      (
        await call("POST", "/api/reroute", {
          token: fakeTok,
          body: { current: { lat: 21.0245, lon: 105.856 }, destination: { lat: 21.0277, lon: 105.8355 } },
        })
      ).status,
      401
    );
  }

  // 4) Paired web resend flow with includePreview=true (no re-entering code)
  const s1 = await call("POST", "/api/inbox/send", {
    token: senderToken,
    body: {
      start: { lat: 21.0242, lon: 105.8576 },
      end: { lat: 21.0285, lon: 105.8520 },
      endLabel: "Hồ Hoàn Kiếm",
      includePreview: true,
    },
  });
  assert.equal(s1.status, 201);
  assert.equal(s1.json.version, 1);
  assert.equal(s1.json.watchLabel, "FR255 của Tùng");
  assert.ok(s1.json.geojson && s1.json.geojson.geometry.coordinates.length >= 2);
  assert.ok(Array.isArray(s1.json.maneuvers) && s1.json.maneuvers.length >= 2);
  assert.ok(s1.json.corridorGeojson);

  // Change destination and send v2 without re-entering any code
  const s2 = await call("POST", "/api/inbox/send", {
    token: senderToken,
    body: {
      start: { lat: 21.0242, lon: 105.8576 },
      end: { lat: 21.0277, lon: 105.8355 },
      endLabel: "Văn Miếu",
      includePreview: true,
    },
  });
  assert.equal(s2.status, 201);
  assert.equal(s2.json.version, 2);

  // Before watch ACKs -> pending: true, acked: false
  const stPending = await call("GET", "/api/inbox/status", { token: senderToken });
  assert.equal(stPending.json.pending, true);
  assert.equal(stPending.json.inbox.version, 2);
  assert.equal(stPending.json.inbox.acked, false);

  // Watch checks inbox -> sees v2 + watchLabel
  const wi = await call("GET", "/api/watch/inbox", { token: watchToken });
  assert.equal(wi.status, 200);
  assert.equal(wi.json.watchLabel, "FR255 của Tùng");
  assert.equal(wi.json.hasUpdate, true);
  assert.equal(wi.json.version, 2);

  // Watch ACKs v2 -> status transitions to pending: false, acked: true
  assert.equal((await call("POST", "/api/watch/inbox/ack", { token: watchToken, body: { version: 2 } })).status, 200);
  const stAcked = await call("GET", "/api/inbox/status", { token: senderToken });
  assert.equal(stAcked.json.pending, false);
  assert.equal(stAcked.json.inbox.acked, true);

  // 5) Reroute coexistence with newer un-ACKed inbox route v3
  const s3 = await call("POST", "/api/inbox/send", {
    token: senderToken,
    body: {
      start: { lat: 21.0242, lon: 105.8576 },
      end: { lat: 21.031, lon: 105.849 },
      endLabel: "Chợ Đồng Xuân",
    },
  });
  assert.equal(s3.status, 201);
  assert.equal(s3.json.version, 3);

  const rr = await call("POST", "/api/reroute", {
    token: watchToken,
    body: {
      current: { lat: 21.025, lon: 105.850 },
      destination: { lat: 21.0277, lon: 105.8355 },
      waypoints: [{ lat: 21.026, lon: 105.843 }],
    },
  });
  assert.equal(rr.status, 201);
  assert.notEqual(rr.json.code, "IBX003");

  // Inbox v3 remains pending & un-ACKed after reroute!
  const stAfterRr = await call("GET", "/api/inbox/status", { token: senderToken });
  assert.equal(stAfterRr.json.pending, true);
  assert.equal(stAfterRr.json.inbox.version, 3);
  assert.equal(stAfterRr.json.inbox.acked, false);
  const wiAfterRr = await call("GET", "/api/watch/inbox", { token: watchToken });
  assert.equal(wiAfterRr.json.hasUpdate, true);
  assert.equal(wiAfterRr.json.version, 3);
}

test("0.4.2 watchLabel, zero auth authority, web resend preview, ACK transition & reroute coexistence (FileRouteStore)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "garmap-m42-"));
  const store = new FileRouteStore(dir, { prefix: "testm42" });
  await runSyncOptimizationTest(store, "FileRouteStore");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("0.4.2 watchLabel, zero auth authority, web resend preview, ACK transition & reroute coexistence (RedisRouteStore)", async () => {
  const store = new RedisRouteStore({ redisClient: new MockRedisClient(), prefix: "testm42" });
  await runSyncOptimizationTest(store, "RedisRouteStore");
});

test("expired pairing code returns 404 and cannot be claimed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "garmap-m42-exp-"));
  const store = new FileRouteStore(dir, { prefix: "testm42" });
  const started = await store.startPairing(-10); // already expired
  const api = createApiHandler({
    store,
    env: { VERCEL_ENV: "preview", GARMAP_ENV_PREFIX: "testm42" },
    fetchRoute: async (s, e, wps) => makeFakeRoute(s, e, wps),
    fetchStreets: async () => makeFakeStreets(),
  });
  const res = await api(
    new Request("http://127.0.0.1/api/pair/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairCode: started.pairCode }),
    }),
    { clientIp: "127.0.0.1" }
  );
  assert.equal(res.status, 404);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Google Maps origin requires an address, embedded coordinates, or Shortcut location", async () => {
  const store = new RedisRouteStore({ redisClient: new MockRedisClient(), prefix: "test-origin" });
  const starts = [];
  const api = createApiHandler({
    store,
    env: { VERCEL_ENV: "preview", GARMAP_ENV_PREFIX: "test-origin" },
    geocodeFn: async (query) => assert.fail(`Unexpected geocode: ${query}`),
    fetchRoute: async (s, e, wps) => {
      starts.push([s.lat, s.lon]);
      return makeFakeRoute(s, e, wps);
    },
    fetchStreets: async () => makeFakeStreets(),
  });
  const call = async (pathname, body, token) => {
    const response = await api(new Request(`http://localhost${pathname}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }));
    return { status: response.status, json: await response.json() };
  };
  const pair = await call("/api/pair/start");
  const claim = await call("/api/pair/claim", { pairCode: pair.json.pairCode });
  const { senderToken, watchId } = claim.json;
  const link = (label) => `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(label)}&destination=21.0277,105.8355`;
  const currentLocation = { lat: 21.0242, lon: 105.8576 };

  for (const location of [undefined, {lat: 105, lon: 21}]) {
    const invalid = await call("/api/inbox/send", { googleMapsUrl: link("Your location"), currentLocation: location }, senderToken);
    assert.equal(invalid.status, 422);
    assert.equal(await store.getInboxSummary(watchId), null);
  }
  const missing = await call("/api/inbox/send", { googleMapsUrl: link("Nhà riêng") }, senderToken);
  assert.equal(missing.status, 422);
  assert.equal(missing.json.error, "missing_origin");
  assert.match(missing.json.message, /chọn điểm đi trên bản đồ/);
  assert.equal(await store.getInboxSummary(watchId), null);

  const preview = await call("/api/gmaps/parse", { url: link("Nhà riêng") });
  assert.equal(preview.json.origin.originalLabel, "Nhà riêng");
  assert.equal(preview.json.missingOrigin, true);
  assert.equal(preview.json.routePreview, null);

  const previewWithLocation = await call("/api/gmaps/parse", { url: link("Nhà riêng"), currentLocation });
  assert.equal(previewWithLocation.json.origin.originalLabel, "Nhà riêng");
  assert.equal(previewWithLocation.json.origin.source, "current_location");
  assert.ok(previewWithLocation.json.routePreview);
  assert.equal(await store.getInboxSummary(watchId), null);

  for (const label of ["Nhà riêng", "Your location", "Địa chỉ đã lưu", "Chỗ quen"]) {
    const result = await call("/api/inbox/send", { googleMapsUrl: link(label), currentLocation }, senderToken);
    assert.equal(result.status, 201);
    assert.equal(result.json.originSource, "shortcut_current_location");
    assert.equal(result.json.vehicleMode, "motorcycle");
    assert.deepEqual(starts.at(-1), [currentLocation.lat, currentLocation.lon]);
  }

  const embedded = "https://www.google.com/maps/dir/Nh%C3%A0+ri%C3%AAng/21.0277,105.8355/@21.01,105.8,12z/data=!4m14!4m13!1m5!1m1!1s0x1!2m2!1d105.85!2d21.03!1m5!1m1!1s0x2!2m2!1d105.8355!2d21.0277";
  const fromCoord = await call("/api/inbox/send", { googleMapsUrl: embedded, currentLocation }, senderToken);
  assert.equal(fromCoord.status, 201);
  assert.equal(fromCoord.json.version, 5);
  assert.deepEqual(starts.at(-1), [21.03, 105.85]);

  const destOnlyData = "https://www.google.com/maps/dir/Home/21.0277,105.8355/@21.01,105.8,12z/data=!4m13!1m2!1m1!1s0x1!1m5!1m1!1s0x2!2m2!1d105.8355!2d21.0277";
  const rejected = await call("/api/inbox/send", { googleMapsUrl: destOnlyData }, senderToken);
  assert.equal(rejected.status, 422);
  assert.equal((await store.getInboxSummary(watchId)).version, 5);
});

test("three Valhalla profiles on the same public pair, no silent fallback", async () => {
  const start = {lat:21.0242,lon:105.8576}, end = {lat:21.0277,lon:105.8355};
  for (const vehicleMode of ["motorcycle","auto","pedestrian"]) {
    let calls = 0;
    await assert.rejects(fetchValhallaMotorcycleRoute(start,end,[],{vehicleMode,fetchFn: async (_,opts)=>{
      calls++;
      const body = JSON.parse(opts.body);
      assert.equal(body.costing,vehicleMode);
      if (vehicleMode !== "motorcycle") assert.equal(body.costing_options,undefined);
      return new Response("",{status:400});
    }}), {code:"routing_unavailable"});
    assert.equal(calls,1);
  }
});

test("private origin and exact anonymous alley destination keep independent public points", async () => {
  const currentLocation = {lat:21.0242,lon:105.8576};
  for (const label of ["Nhà riêng","Vị trí của bạn","Nơi đã lưu"]) {
    const result = await parseAndGeocodeGoogleMapsUrl(
      "https://www.google.com/maps/dir/?api=1&origin="+encodeURIComponent(label)+"&destination="+encodeURIComponent("7 Ngõ Thử Nghiệm"),
      {mode:"shortcut",currentLocation, geocodeFn:async query=>{
        assert.match(query,/Thử Nghiệm/i);
        return [{lat:21.0277,lon:105.8355,housenumber:"7",street:"Ngõ Thử Nghiệm",
          name:"",type:"house",label:"7 Ngõ Thử Nghiệm",osmKey:"building",osmValue:"yes"}];
      }}
    );
    assert.equal(result.origin.source,"current_location");
    assert.equal(result.origin.lon,currentLocation.lon);
    assert.equal(result.destination.source,"photon_exact");
  }
});

test("Google directions mode aliases, conflicting flags and restricted short redirect", async () => {
  const base = "https://www.google.com/maps/dir/21.0242,105.8576/21.0277,105.8355";
  for (const [suffix, expected] of [
    ["?dirflg=w","walking"], ["?mode=walking","walking"], ["/data=!3e2","walking"],
    ["?dirflg=d","driving"], ["?dirflg=dhf","driving"],
    ["?dirflg=l","motorcycle"], ["?dirflg=lhf","motorcycle"], ["?dirflg=mhf","motorcycle"],
    ["?dirflg=hf",null],
    ["?travelmode=two-wheeler","motorcycle"], ["?travelmode=twowheeler","motorcycle"], ["?mode=motorbike","motorcycle"],
    ["?dirflg=b","bicycling"], ["?mode=walking&dirflg=d","ambiguous"]
  ]) assert.equal(extractGoogleMapsPoints(base+suffix).originalTravelMode, expected, suffix);
  // Nested !3e1 inside !2m3 or !3e5 inside !3m2 must NOT poison outer DirectionsOptions !3e9.
  const nestedUrl = `${base}/@21.025,105.845,16z/data=!4m20!4m19!1m5!1m1!1s0x1!2m2!1d105.8576!2d21.0242!1m5!1m1!1s0x2!2m2!1d105.8351!2d21.0229!2m3!1b1!2b1!3e1!3m1!3e5!3e9`;
  assert.equal(extractGoogleMapsPoints(nestedUrl).originalTravelMode, "motorcycle");
  const resolved = await resolveGoogleMapsRedirects("https://maps.app.goo.gl/TestShort1", {
    fetchFn: async url => url.startsWith("https://maps.app.goo.gl/")
      ? new Response(null,{status:302,headers:{Location:base+"/data=!3e2?g_st=ic"}}) : new Response(null)
  });
  assert.equal(extractGoogleMapsPoints(resolved).originalTravelMode,"walking");
});

// =============================================================================
// 6. GET /api/inbox/status exact JSON contract (boolean `paired`) & rotation
// =============================================================================

async function runInboxStatusContractTest(store, label) {
  const api = createApiHandler({
    store,
    env: { VERCEL_ENV: "preview", GARMAP_ENV_PREFIX: "test-contract" },
    fetchRoute: async (s, e, wps) => makeFakeRoute(s, e, wps),
    fetchStreets: async () => makeFakeStreets(),
  });
  const call = async (method, urlPath, { body, authHeader } = {}) => {
    const headers = { "Content-Type": "application/json" };
    if (authHeader) headers.Authorization = authHeader;
    const res = await api(
      new Request(`http://127.0.0.1${urlPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
      { clientIp: "127.0.0.1" }
    );
    return { status: res.status, json: await res.json() };
  };

  // 1) Missing token / wrong token / malformed token -> 401, paired === false (boolean)
  for (const authHeader of [undefined, "Bearer wrong-token", "not-bearer-prefix"]) {
    const unauth = await call("GET", "/api/inbox/status", { authHeader });
    assert.equal(unauth.status, 401, `${label} ${authHeader}`);
    assert.strictEqual(unauth.json.paired, false);
    assert.equal(typeof unauth.json.paired, "boolean");
    assert.equal(unauth.json.watchLabel, "");
    assert.strictEqual(unauth.json.pending, false);
    assert.equal(unauth.json.state, "unpaired");
    assert.strictEqual(unauth.json.inbox, null);
    assert.equal(unauth.json.error, "sender_unauthorized");
  }

  // 2) Unpaired watch (watchToken cannot auth sender endpoint)
  const started = await call("POST", "/api/pair/start");
  assert.equal(started.status, 201);
  const { pairCode, watchToken, watchLabel } = started.json;
  const usingWatchTok = await call("GET", "/api/inbox/status", { authHeader: `Bearer ${watchToken}` });
  assert.equal(usingWatchTok.status, 401);
  assert.strictEqual(usingWatchTok.json.paired, false);
  assert.equal(usingWatchTok.json.state, "unpaired");
  assert.strictEqual(usingWatchTok.json.inbox, null);

  // 3) Paired + empty inbox -> 200, paired === true (boolean), extra spaces after Bearer tolerated
  const claimed = await call("POST", "/api/pair/claim", { body: { pairCode } });
  assert.equal(claimed.status, 200);
  let senderToken = claimed.json.senderToken;

  const empty = await call("GET", "/api/inbox/status", { authHeader: `Bearer   ${senderToken}` });
  assert.equal(empty.status, 200);
  assert.strictEqual(empty.json.paired, true);
  assert.equal(typeof empty.json.paired, "boolean");
  assert.equal(empty.json.watchLabel, watchLabel);
  assert.strictEqual(empty.json.pending, false);
  assert.equal(empty.json.state, "empty");
  assert.strictEqual(empty.json.inbox, null);

  // Bare token (raw paste from Web Planner) & accidental duplicate "Bearer Bearer <tok>" also accepted
  const bare = await call("GET", "/api/inbox/status", { authHeader: senderToken });
  assert.equal(bare.status, 200);
  assert.strictEqual(bare.json.paired, true);
  assert.equal(bare.json.watchLabel, watchLabel);

  const dupBearer = await call("GET", "/api/inbox/status", { authHeader: `Bearer Bearer ${senderToken}` });
  assert.equal(dupBearer.status, 200);
  assert.strictEqual(dupBearer.json.paired, true);
  assert.equal(dupBearer.json.watchLabel, watchLabel);

  // Empty/whitespace Authorization stays 401 paired: false
  const blankAuth = await call("GET", "/api/inbox/status", { authHeader: "Bearer   " });
  assert.equal(blankAuth.status, 401);
  assert.strictEqual(blankAuth.json.paired, false);
  assert.equal(blankAuth.json.state, "unpaired");

  // 4) Send v1 -> pending contract
  const s1 = await call("POST", "/api/inbox/send", {
    authHeader: `Bearer ${senderToken}`,
    body: {
      start: { lat: 21.0242, lon: 105.8576 },
      end: { lat: 21.0285, lon: 105.8520 },
      endLabel: "Hồ Hoàn Kiếm",
    },
  });
  assert.equal(s1.status, 201);
  assert.strictEqual(s1.json.ok, true);
  assert.equal(s1.json.state, "pending");
  assert.equal(s1.json.version, 1);

  const pending = await call("GET", "/api/inbox/status", { authHeader: `Bearer ${senderToken}` });
  assert.equal(pending.status, 200);
  assert.strictEqual(pending.json.paired, true);
  assert.equal(pending.json.watchLabel, watchLabel);
  assert.strictEqual(pending.json.pending, true);
  assert.equal(pending.json.state, "pending");
  assert.equal(pending.json.inbox.version, 1);
  assert.equal(pending.json.inbox.state, "pending");
  assert.strictEqual(pending.json.inbox.acked, false);

  // 5) Rotate sender token -> keeps paired, watchLabel, pending inbox v1; old token 401; new token works immediately
  const rot = await call("POST", "/api/pair/rotate-sender", { authHeader: `Bearer ${senderToken}` });
  assert.equal(rot.status, 200);
  const oldTok = senderToken;
  senderToken = rot.json.senderToken;

  const oldStatus = await call("GET", "/api/inbox/status", { authHeader: `Bearer ${oldTok}` });
  assert.equal(oldStatus.status, 401);
  assert.strictEqual(oldStatus.json.paired, false);
  assert.equal(oldStatus.json.state, "unpaired");

  const afterRot = await call("GET", "/api/inbox/status", { authHeader: `Bearer ${senderToken}` });
  assert.equal(afterRot.status, 200);
  assert.strictEqual(afterRot.json.paired, true);
  assert.equal(afterRot.json.watchLabel, watchLabel);
  assert.strictEqual(afterRot.json.pending, true);
  assert.equal(afterRot.json.state, "pending");
  assert.equal(afterRot.json.inbox.version, 1);
  assert.equal(afterRot.json.inbox.state, "pending");

  // New token sends v2 and polls before/after ACK
  const s2 = await call("POST", "/api/inbox/send", {
    authHeader: `Bearer ${senderToken}`,
    body: {
      start: { lat: 21.0242, lon: 105.8576 },
      end: { lat: 21.0277, lon: 105.8355 },
      endLabel: "Văn Miếu",
    },
  });
  assert.equal(s2.status, 201);
  assert.equal(s2.json.version, 2);

  const v2Pending = await call("GET", "/api/inbox/status", { authHeader: `Bearer ${senderToken}` });
  assert.equal(v2Pending.json.inbox.version, 2);
  assert.equal(v2Pending.json.inbox.state, "pending");

  assert.equal(
    (await call("POST", "/api/watch/inbox/ack", { authHeader: `Bearer ${watchToken}`, body: { version: 2 } })).status,
    200
  );

  const v2Received = await call("GET", "/api/inbox/status", { authHeader: `Bearer ${senderToken}` });
  assert.equal(v2Received.status, 200);
  assert.strictEqual(v2Received.json.paired, true);
  assert.equal(v2Received.json.watchLabel, watchLabel);
  assert.strictEqual(v2Received.json.pending, false);
  assert.equal(v2Received.json.state, "received");
  assert.equal(v2Received.json.inbox.version, 2);
  assert.equal(v2Received.json.inbox.state, "received");
  assert.strictEqual(v2Received.json.inbox.acked, true);
}

test("GET /api/inbox/status JSON contract & rotate-sender preservation (FileRouteStore)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "garmap-contract-"));
  const store = new FileRouteStore(dir, { prefix: "test-contract" });
  await runInboxStatusContractTest(store, "FileRouteStore");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("GET /api/inbox/status JSON contract & rotate-sender preservation (RedisRouteStore)", async () => {
  const store = new RedisRouteStore({ redisClient: new MockRedisClient(), prefix: "test-contract" });
  await runInboxStatusContractTest(store, "RedisRouteStore");
});
