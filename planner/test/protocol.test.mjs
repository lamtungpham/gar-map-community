import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  MAX_STREET_BYTES,
  TURN_ARRIVE,
  TURN_LEFT,
  TURN_RIGHT,
  TURN_STRAIGHT,
  TurnAlertTracker,
  adler31,
  buildEnvelope,
  computeCumDistances,
  computeRemainingToManeuver,
  decodeRouteChunks,
  decodeStreetChunks,
  encodeRouteChunks,
  encodeStreetChunks,
  makeProjection,
  projectOntoRoute,
} from "../src/protocol.mjs";
import { FileRouteStore, RedisRouteStore, StoreConfigError, createStoreFromEnv } from "../src/store.mjs";
import { createApiHandler } from "../src/apiHandler.mjs";

test("adler31 is deterministic, non-negative 31-bit, and detects 1-byte corruption", () => {
  const sample = "M:3;1;240;280;270;Ngã tư Hai Bà Trưng - Phố Lý Thường Kiệt";
  const c1 = adler31(sample);
  const c2 = adler31(sample);
  assert.equal(c1, c2);
  assert.ok(c1 > 0 && c1 <= 0x7fffffff);

  const tampered = sample.replace("240", "241");
  assert.notEqual(adler31(tampered), c1);

  const env = buildEnvelope({ code: "ABC234", kind: "route", idx: 0, total: 1, payload: sample });
  assert.equal(env.v, 1);
  assert.equal(env.cs, c1);
});

test("route and maneuver chunk encode/decode roundtrip preserves Vietnamese UTF-8 and empty names", () => {
  const routePts = [0, 0, 0, 120, 0, 240, -100, 240, -250, 240, -250, 380];
  const maneuvers = [
    { vertexIdx: 2, turnType: TURN_LEFT, cumDistM: 240, nextDistM: 250, exitBearingDeg: 270, streetName: "Phố Hàng Bài" },
    { vertexIdx: 4, turnType: TURN_RIGHT, cumDistM: 490, nextDistM: 140, exitBearingDeg: 0, streetName: "" },
    { vertexIdx: 5, turnType: TURN_ARRIVE, cumDistM: 630, nextDistM: 0, exitBearingDeg: 0, streetName: "Văn Miếu – Quốc Tử Giám" },
  ];
  const chunks = encodeRouteChunks(routePts, maneuvers, 90);
  assert.ok(chunks.length >= 2, "expected multiple route chunks when target is small");
  const decoded = decodeRouteChunks(chunks);
  assert.deepEqual(decoded.routePts, routePts);
  assert.equal(decoded.maneuvers.length, 3);
  assert.equal(decoded.maneuvers[0].streetName, "Phố Hàng Bài");
  assert.equal(decoded.maneuvers[1].streetName, ""); // never invented
  assert.equal(decoded.maneuvers[2].streetName, "Văn Miếu – Quốc Tử Giám");
});

test("street chunk encoder enforces 32 KB total budget and 2–4 KB chunk bounds", () => {
  const segs = [];
  for (let i = 0; i < 2000; i++) {
    segs.push([i * 10, -200, i * 10 + 50, 200, (i % 3) + 1]);
  }
  const packed = encodeStreetChunks(segs, MAX_STREET_BYTES, 2800, 900);
  assert.ok(packed.totalBytes <= MAX_STREET_BYTES);
  assert.ok(packed.includedSegs <= 900);
  for (const ch of packed.chunks) {
    assert.ok(Buffer.byteLength(ch, "utf8") <= 2800);
  }
  const decoded = decodeStreetChunks(packed.chunks);
  assert.equal(decoded.length, packed.includedSegs);
  assert.deepEqual(decoded[0], segs[0]);
});

test("projection roundtrip stays within 1 meter over central Hanoi", () => {
  const proj = makeProjection(21.0242, 105.8576);
  const [x, y] = proj.toMeters(21.0279, 105.8355);
  const [lat2, lon2] = proj.toLatLon(x, y);
  assert.ok(Math.abs(lat2 - 21.0279) < 0.00002);
  assert.ok(Math.abs(lon2 - 105.8355) < 0.00002);
});

test("projectOntoRoute computes progress, off-route distance, and return bearing", () => {
  const routePts = [0, 0, 0, 200, 200, 200];
  const cum = computeCumDistances(routePts);
  // Point 30m East of the first Northbound segment
  const p = projectOntoRoute(routePts, cum, 30, 100);
  assert.equal(p.segIdx, 0);
  assert.ok(Math.abs(p.progressM - 100) < 0.01);
  assert.ok(Math.abs(p.distFromRouteM - 30) < 0.01);
  assert.equal(p.returnBearingDeg, 270); // return West back onto route
});

test("computeRemainingToManeuver advances correctly past turns", () => {
  const routePts = [0, 0, 0, 200, -200, 200];
  const cum = computeCumDistances(routePts);
  const maneuvers = [
    { vertexIdx: 1, turnType: TURN_LEFT },
    { vertexIdx: 2, turnType: TURN_ARRIVE },
  ];
  const before = computeRemainingToManeuver(maneuvers, cum, 120);
  assert.equal(before.nextManeuverIdx, 0);
  assert.equal(before.distToTurnM, 80);

  const after = computeRemainingToManeuver(maneuvers, cum, 205);
  assert.equal(after.nextManeuverIdx, 1);
  assert.equal(after.distToTurnM, 195);
});

test("TurnAlertTracker fires 3 stages once each, resists jitter, suppresses on pause, resets on new maneuver", () => {
  const tracker = new TurnAlertTracker();
  const v = 8.0; // ~28.8 km/h -> thr1=160, thr2=75 (clamped), thr3=28 (clamped)

  // Stage 1 fires once even with jitter around 160m
  assert.equal(tracker.update({ maneuverIdx: 0, turnType: TURN_LEFT, distToTurnM: 180, speedMps: v }), 0);
  assert.equal(tracker.update({ maneuverIdx: 0, turnType: TURN_LEFT, distToTurnM: 158, speedMps: v }), 1);
  assert.equal(tracker.update({ maneuverIdx: 0, turnType: TURN_LEFT, distToTurnM: 162, speedMps: v }), 0);
  assert.equal(tracker.update({ maneuverIdx: 0, turnType: TURN_LEFT, distToTurnM: 155, speedMps: v }), 0);

  // Suppressed while paused
  assert.equal(tracker.update({ maneuverIdx: 0, turnType: TURN_LEFT, distToTurnM: 70, speedMps: v, isPaused: true }), 0);

  // Stage 2 fires once when resumed
  assert.equal(tracker.update({ maneuverIdx: 0, turnType: TURN_LEFT, distToTurnM: 70, speedMps: v }), 2);
  assert.equal(tracker.update({ maneuverIdx: 0, turnType: TURN_LEFT, distToTurnM: 76, speedMps: v }), 0);
  assert.equal(tracker.update({ maneuverIdx: 0, turnType: TURN_LEFT, distToTurnM: 68, speedMps: v }), 0);

  // Stage 3 fires once
  assert.equal(tracker.update({ maneuverIdx: 0, turnType: TURN_LEFT, distToTurnM: 27, speedMps: v }), 3);
  assert.equal(tracker.update({ maneuverIdx: 0, turnType: TURN_LEFT, distToTurnM: 25, speedMps: v }), 0);

  // Next maneuver resets cleanly
  assert.equal(tracker.update({ maneuverIdx: 1, turnType: TURN_STRAIGHT, distToTurnM: 150, speedMps: v }), 1);
  assert.equal(tracker.update({ maneuverIdx: 2, turnType: TURN_ARRIVE, distToTurnM: 50, speedMps: v }), 0);
});

function makeMockRedis() {
  const kv = new Map();
  const ttls = new Map();
  return {
    _kv: kv,
    _ttls: ttls,
    async exists(k) {
      return kv.has(k) ? 1 : 0;
    },
    async get(k) {
      return kv.has(k) ? kv.get(k) : null;
    },
    async set(k, v, opts) {
      kv.set(k, v);
      if (opts?.ex) ttls.set(k, opts.ex);
      return "OK";
    },
    async del(k) {
      const existed = kv.delete(k);
      ttls.delete(k);
      return existed ? 1 : 0;
    },
    async incr(k) {
      const n = Number(kv.get(k) || 0) + 1;
      kv.set(k, n);
      return n;
    },
    async expire(k, s) {
      ttls.set(k, s);
      return 1;
    },
  };
}

test("RedisRouteStore supports TTL grace (410), immediate delete (404), and env prefix isolation", async () => {
  const shared = makeMockRedis();
  const prod = new RedisRouteStore({ redisClient: shared, prefix: "prod" });
  const prev = new RedisRouteStore({ redisClient: shared, prefix: "preview" });

  await prod.create({ code: "ABC234", v: 1, routeChunks: [], streetChunks: [] }, 60);
  // Preview cannot see Production route under same code
  assert.equal((await prod.get("abc234")).status, "ok");
  assert.equal((await prev.get("abc234")).status, "not_found");

  // Redis key TTL includes 24h grace period so expired codes remain detectable for 410
  assert.ok(shared._ttls.get("garmap:prod:route:ABC234") >= 24 * 3600);

  // Expired entry returns expired status (410)
  await prev.create({ code: "EXP123", v: 1, expiresAt: Math.floor(Date.now() / 1000) - 10 });
  assert.equal((await prev.get("EXP123")).status, "expired");

  // Deleting removes immediately -> not_found (404)
  assert.equal(await prod.delete("ABC234"), true);
  assert.equal((await prod.get("ABC234")).status, "not_found");
  assert.equal(await prod.delete("ABC234"), false);
});

test("createStoreFromEnv refuses ephemeral disk on Vercel without Redis env vars", () => {
  assert.throws(
    () => createStoreFromEnv({ dataDir: os.tmpdir(), env: { VERCEL: "1", VERCEL_ENV: "production" } }),
    StoreConfigError
  );
});

test("FileRouteStore supports create, expired, delete, and rate limit", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "garmap-store-"));
  try {
    const store = new FileRouteStore(tmpDir, { prefix: "local" });
    const created = await store.create({ v: 1, routeChunks: [], streetChunks: [] }, 60);
    assert.equal(created.code.length, 6);
    assert.equal((await store.get(created.code)).status, "ok");
    assert.equal(await store.delete(created.code), true);
    assert.equal((await store.get(created.code)).status, "not_found");
    assert.equal(await store.allowRate("127.0.0.1", "t", 1), true);
    assert.equal(await store.allowRate("127.0.0.1", "t", 1), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("API handler gates /api/dev/fault, disables ?corrupt=1 in prod, and enforces 404/410/429", async () => {
  const mockRoute = async () => ({
    source: "mock",
    totalDistM: 200,
    durationSec: 30,
    shape: [
      [21.0242, 105.8576],
      [21.026, 105.8576],
    ],
    maneuvers: [
      {
        vertexIdx: 1,
        turnType: TURN_ARRIVE,
        valhallaType: 4,
        cumDistM: 200,
        nextDistM: 0,
        exitBearingDeg: 0,
        streetName: "Phố Tràng Tiền",
        instruction: "Đích",
        lat: 21.026,
        lon: 105.8576,
      },
    ],
  });
  const mockStreets = async () => ({
    source: "mock-osm",
    tileCount: 1,
    segments: [[0, 0, 10, 100, 3]],
  });

  // Production handler
  const prodRedis = makeMockRedis();
  const prodStore = new RedisRouteStore({ redisClient: prodRedis, prefix: "prod" });
  const prodApi = createApiHandler({
    store: prodStore,
    env: { VERCEL: "1", VERCEL_ENV: "production", DEV_FAULT_TOKEN: "secret123" },
    fetchRoute: mockRoute,
    fetchStreets: mockStreets,
  });

  // Health
  const hRes = await prodApi(new Request("https://garmap.example.com/api/index?__path=health"));
  assert.equal(hRes.status, 200);
  const hJson = await hRes.json();
  assert.equal(hJson.storage, "upstash-redis");
  assert.equal(hJson.env, "prod");

  // /api/dev/fault always 404 on production even with matching token
  const fProd = await prodApi(
    new Request("https://garmap.example.com/api/dev/fault", {
      method: "POST",
      headers: { "content-type": "application/json", "x-garmap-dev-token": "secret123" },
      body: JSON.stringify({ action: "seed_expired" }),
    })
  );
  assert.equal(fProd.status, 404);

  // Create route and verify ?corrupt=1 is ignored in production
  const cRes = await prodApi(
    new Request("https://garmap.example.com/api/routes", {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": "203.0.113.10" },
      body: JSON.stringify({
        start: { lat: 21.0242, lon: 105.8576 },
        end: { lat: 21.026, lon: 105.8576 },
      }),
    })
  );
  assert.equal(cRes.status, 201);
  const created = await cRes.json();
  const chRes = await prodApi(
    new Request(`https://garmap.example.com/api/routes/${created.code}/chunks/route/0?corrupt=1`)
  );
  assert.equal(chRes.status, 200);
  const ch = await chRes.json();
  assert.equal(ch.cs, adler31(ch.d));

  // Wrong code -> 404
  const nfRes = await prodApi(new Request("https://garmap.example.com/api/routes/ZZZZZZ/manifest"));
  assert.equal(nfRes.status, 404);

  // Geocode rate limit -> 429 after 25 requests without hitting Photon (q=x)
  let got429 = false;
  for (let i = 0; i < 27; i++) {
    const gRes = await prodApi(
      new Request("https://garmap.example.com/api/geocode?q=x", {
        headers: { "x-real-ip": "203.0.113.99" },
      })
    );
    if (i < 25) assert.equal(gRes.status, 200);
    if (gRes.status === 429) got429 = true;
  }
  assert.equal(got429, true);

  // Preview handler requires valid DEV_FAULT_TOKEN for /api/dev/fault
  const prevStore = new RedisRouteStore({ redisClient: makeMockRedis(), prefix: "preview" });
  const prevApi = createApiHandler({
    store: prevStore,
    env: { VERCEL: "1", VERCEL_ENV: "preview", DEV_FAULT_TOKEN: "prev-secret" },
    fetchRoute: mockRoute,
    fetchStreets: mockStreets,
  });

  const denied = await prevApi(
    new Request("https://preview.vercel.app/api/dev/fault", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "seed_expired", code: "EXPRD1" }),
    })
  );
  assert.equal(denied.status, 404);

  const allowed = await prevApi(
    new Request("https://preview.vercel.app/api/dev/fault", {
      method: "POST",
      headers: { "content-type": "application/json", "x-garmap-dev-token": "prev-secret" },
      body: JSON.stringify({ action: "seed_expired", code: "EXPRD1" }),
    })
  );
  assert.equal(allowed.status, 200);

  const expRes = await prevApi(new Request("https://preview.vercel.app/api/routes/EXPRD1/manifest"));
  assert.equal(expRes.status, 410);
});
