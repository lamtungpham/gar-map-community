import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createApiHandler } from "../src/apiHandler.mjs";
import { adler31 } from "../src/protocol.mjs";
import { FileRouteStore } from "../src/store.mjs";
import {
  estimateVietmapRouteTransactions,
  mapVietmapSign,
  redactSecret,
} from "../src/vietmap.mjs";

const START = { lat: 21.0245, lon: 105.8572 };
const END = { lat: 21.0285, lon: 105.8355 };
const MOCK_KEY = "vm_test_secret_key_DO_NOT_LEAK_9988";

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "garmap-vm-test-"));
  return new FileRouteStore(dir, { prefix: "testvm" });
}

function makeMockValhallaResult(vehicleMode = "motorcycle") {
  return {
    source: "valhalla-fossgis-demo",
    totalDistM: 2510,
    durationSec: vehicleMode === "pedestrian" ? 1820 : 480,
    shape: [
      [START.lat, START.lon],
      [21.026, 105.847],
      [END.lat, END.lon],
    ],
    maneuvers: [
      {
        vertexIdx: 1,
        turnType: 1,
        valhallaType: 15,
        instruction: "Rẽ trái vào Phố Hai Bà Trưng (Valhalla)",
        streetName: "Phố Hai Bà Trưng",
        lat: 21.026,
        lon: 105.847,
        cumDistM: 1200,
        nextDistM: 1310,
        exitBearingDeg: 270,
      },
      {
        vertexIdx: 2,
        turnType: 4,
        valhallaType: 4,
        instruction: "Đến nơi",
        streetName: "",
        lat: END.lat,
        lon: END.lon,
        cumDistM: 2510,
        nextDistM: 0,
        exitBearingDeg: 270,
      },
    ],
    stopCumDistM: [],
  };
}

function makeMockVietmapRouteJson() {
  return {
    paths: [
      {
        distance: 2630,
        time: 420000,
        points_encoded: false,
        points: {
          type: "LineString",
          coordinates: [
            [START.lon, START.lat],
            [105.849, 21.0258],
            [105.842, 21.0272],
            [END.lon, END.lat],
          ],
        },
        instructions: [
          { distance: 500, sign: 0, interval: [0, 1], text: "Đi thẳng trên Tràng Tiền", street_name: "Tràng Tiền", time: 80000 },
          { distance: 1200, sign: -2, interval: [1, 2], text: "Rẽ trái vào Phố Huế", street_name: "Phố Huế", time: 190000 },
          { distance: 930, sign: 2, interval: [2, 3], text: "Rẽ phải vào Quốc Tử Giám", street_name: "Quốc Tử Giám", time: 150000 },
          { distance: 0, sign: 4, interval: [3, 3], text: "Đã tới điểm đến", street_name: "", time: 0 },
        ],
        tolls: [],
      },
    ],
  };
}

const mockStreets = async () => ({
  segments: [[0, 0, 100, 0, 2]],
  nearby: [],
  polys: [[1, 60, 40, 120, 40, 120, 90, 60, 90]],
  tileCount: 1,
  source: "mock-osm",
});

test("estimateVietmapRouteTransactions matches official Vietmap formula", () => {
  assert.equal(estimateVietmapRouteTransactions(2), 1);
  assert.equal(estimateVietmapRouteTransactions(4), 1);
  assert.equal(estimateVietmapRouteTransactions(5), 2);
  assert.equal(estimateVietmapRouteTransactions(9), 2);
  assert.equal(estimateVietmapRouteTransactions(10), 3);
});

test("redactSecret removes apikey query param and raw secret values", () => {
  const dirty = `GET https://maps.vietmap.vn/api/route/v4?apikey=${MOCK_KEY}&point=21,105 failed (${MOCK_KEY})`;
  const clean = redactSecret(dirty, MOCK_KEY);
  assert.equal(clean.includes(MOCK_KEY), false);
  assert.equal(clean.includes("apikey=[REDACTED]"), true);
});

test("mapVietmapSign maps basic directional sign codes cleanly", () => {
  assert.equal(mapVietmapSign(-2), 1); // left
  assert.equal(mapVietmapSign(2), 2); // right
  assert.equal(mapVietmapSign(0), 3); // straight
  assert.equal(mapVietmapSign(4), 4); // arrive
  assert.equal(mapVietmapSign(-98), 5); // u-turn
});

test("API defaults to Valhalla when VIETMAP_API_KEY is unset", async () => {
  const store = tmpStore();
  let valhallaCalls = 0;
  let vmCalls = 0;
  const handle = createApiHandler({
    store,
    env: {},
    fetchValhalla: async (_s, _e, _w, { vehicleMode }) => {
      valhallaCalls++;
      return makeMockValhallaResult(vehicleMode);
    },
    fetchFn: async () => {
      vmCalls++;
      throw new Error("Should not call network when key unset");
    },
    fetchStreets: mockStreets,
  });

  const healthRes = await handle(new Request("http://127.0.0.1/api/health"));
  const health = await healthRes.json();
  assert.equal(healthRes.status, 200);
  assert.equal(health.routing.vietmapConfigured, false);
  assert.equal(health.routing.vietmapStatus, "unconfigured");

  const pvRes = await handle(
    new Request("http://127.0.0.1/api/routes/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ start: START, end: END, vehicleMode: "motorcycle" }),
    })
  );
  const pv = await pvRes.json();
  assert.equal(pvRes.status, 200);
  assert.equal(pv.routingSource, "valhalla-fossgis-demo");
  assert.equal(pv.routingDiagnostics.fallbackUsed, false);
  assert.equal(valhallaCalls, 1);
  assert.equal(vmCalls, 0);
});

test("Vietmap route v4 works for motorcycle/auto, packs valid v1 chunks, caches preview->send, and skips pedestrian", async () => {
  const store = tmpStore();
  const seenVehicles = [];
  let vmCalls = 0;
  let valhallaCalls = 0;

  const handle = createApiHandler({
    store,
    env: { VIETMAP_API_KEY: MOCK_KEY },
    fetchValhalla: async (_s, _e, _w, { vehicleMode }) => {
      valhallaCalls++;
      return makeMockValhallaResult(vehicleMode);
    },
    fetchStreets: mockStreets,
    fetchFn: async (url) => {
      const u = new URL(url);
      assert.equal(u.hostname, "maps.vietmap.vn");
      assert.equal(u.pathname, "/api/route/v4");
      assert.equal(u.searchParams.get("points_encoded"), "false");
      assert.equal(u.searchParams.get("apikey"), MOCK_KEY);
      seenVehicles.push(u.searchParams.get("vehicle"));
      vmCalls++;
      return new Response(JSON.stringify(makeMockVietmapRouteJson()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  // Preview motorcycle -> calls Vietmap once
  const pvRes = await handle(
    new Request("http://127.0.0.1/api/routes/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ start: START, end: END, vehicleMode: "motorcycle" }),
    })
  );
  const pv = await pvRes.json();
  assert.equal(pvRes.status, 200);
  assert.equal(pv.routingSource, "vietmap-route-v4");
  assert.equal(pv.routingDiagnostics.cacheHit, false);
  assert.equal(pv.routingDiagnostics.estimatedTransactions, 1);
  assert.equal(pv.maneuvers.length, 3);
  assert.equal(pv.maneuvers[0].streetName, "Phố Huế");
  assert.equal(JSON.stringify(pv).includes(MOCK_KEY), false);

  // Pair & send same route to watch inbox -> MUST HIT CACHE (0 extra Vietmap calls!)
  const pStart = await (await handle(new Request("http://127.0.0.1/api/pair/start", { method: "POST" }))).json();
  const pClaim = await (
    await handle(
      new Request("http://127.0.0.1/api/pair/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pairCode: pStart.pairCode }),
      })
    )
  ).json();

  const sendRes = await handle(
    new Request("http://127.0.0.1/api/inbox/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${pClaim.senderToken}`,
      },
      body: JSON.stringify({ start: START, end: END, vehicleMode: "motorcycle" }),
    })
  );
  const sent = await sendRes.json();
  assert.equal(sendRes.status, 201);
  assert.equal(sent.routingSource, "vietmap-route-v4");
  assert.equal(sent.routingDiagnostics.cacheHit, true);
  assert.equal(sent.routingDiagnostics.estimatedTransactions, 0);
  assert.equal(vmCalls, 1);

  // Watch chunk envelope checksum must verify cleanly
  const chkRes = await handle(
    new Request(`http://127.0.0.1/api/watch/inbox/chunks/route/0?ver=${sent.version}`, {
      headers: { Authorization: `Bearer ${pStart.watchToken}` },
    })
  );
  assert.equal(chkRes.status, 200);
  const envlp = await chkRes.json();
  assert.equal(envlp.cs, adler31(envlp.d));
  assert.equal(Array.isArray(sent.routingDiagnostics ? (await (await handle(new Request("http://127.0.0.1/api/watch/inbox", { headers: { Authorization: `Bearer ${pStart.watchToken}` } }))).json()).manifest.polys : null), true);

  // Auto maps to vehicle=car
  const carRes = await handle(
    new Request("http://127.0.0.1/api/routes/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ start: START, end: END, vehicleMode: "auto" }),
    })
  );
  assert.equal(carRes.status, 200);
  assert.deepEqual(seenVehicles, ["motorcycle", "car"]);

  // Pedestrian skips Vietmap (0 tx) and uses Valhalla fallback
  const pedRes = await handle(
    new Request("http://127.0.0.1/api/routes/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ start: START, end: END, vehicleMode: "pedestrian" }),
    })
  );
  const ped = await pedRes.json();
  assert.equal(pedRes.status, 200);
  assert.equal(ped.routingSource, "valhalla-fossgis-demo");
  assert.equal(ped.routingDiagnostics.fallbackUsed, true);
  assert.equal(ped.routingDiagnostics.fallbackReason, "vietmap_unsupported_vehicle");
  assert.equal(vmCalls, 2);
  assert.equal(valhallaCalls, 1);
});

for (const [status, bodyText, expectedReason] of [
  [401, "", "vietmap_auth_failed"],
  [423, "Your request is limited", "vietmap_quota_or_locked"],
  [429, "Too many requests", "vietmap_rate_limited"],
]) {
  test(`Vietmap HTTP ${status} safely falls back to Valhalla without leaking key`, async () => {
    const store = tmpStore();
    const handle = createApiHandler({
      store,
      env: { VIETMAP_API_KEY: MOCK_KEY },
      fetchValhalla: async (_s, _e, _w, { vehicleMode }) => makeMockValhallaResult(vehicleMode),
      fetchStreets: mockStreets,
      fetchFn: async () => new Response(bodyText, { status, headers: { "Content-Type": "text/plain" } }),
    });

    const res = await handle(
      new Request("http://127.0.0.1/api/routes/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ start: START, end: END, vehicleMode: "motorcycle" }),
      })
    );
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.routingSource, "valhalla-fossgis-demo");
    assert.equal(json.routingDiagnostics.fallbackUsed, true);
    assert.equal(json.routingDiagnostics.fallbackReason, expectedReason);
    assert.equal(JSON.stringify(json).includes(MOCK_KEY), false);

    const health = await (await handle(new Request("http://127.0.0.1/api/health"))).json();
    assert.equal(health.routing.vietmapStatus, expectedReason);
  });
}

test("POST /api/reroute deduplicates rapid identical calls to save Trial quota", async () => {
  const store = tmpStore();
  let vmCalls = 0;
  const handle = createApiHandler({
    store,
    env: { VIETMAP_API_KEY: MOCK_KEY },
    fetchValhalla: async (_s, _e, _w, { vehicleMode }) => makeMockValhallaResult(vehicleMode),
    fetchStreets: mockStreets,
    fetchFn: async () => {
      vmCalls++;
      return new Response(JSON.stringify(makeMockVietmapRouteJson()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const pStart = await (await handle(new Request("http://127.0.0.1/api/pair/start", { method: "POST" }))).json();
  const body = JSON.stringify({ current: START, destination: END, vehicleMode: "motorcycle" });
  const r1 = await handle(
    new Request("http://127.0.0.1/api/reroute", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pStart.watchToken}` },
      body,
    })
  );
  const j1 = await r1.json();
  assert.equal(r1.status, 201);
  assert.equal(vmCalls, 1);

  const r2 = await handle(
    new Request("http://127.0.0.1/api/reroute", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pStart.watchToken}` },
      body,
    })
  );
  const j2 = await r2.json();
  assert.equal(r2.status, 200);
  assert.equal(j2.code, j1.code);
  assert.equal(j2.routingDiagnostics.deduped, true);
  assert.equal(j2.routingDiagnostics.estimatedTransactions, 0);
  assert.equal(vmCalls, 1);
});

test("GET /api/geocode uses Vietmap autocomplete+place with cache and falls back to Photon on 423", async () => {
  const store = tmpStore();
  const calls = [];
  const handle = createApiHandler({
    store,
    env: { VIETMAP_API_KEY: MOCK_KEY },
    fetchStreets: mockStreets,
    fetchFn: async (url) => {
      const u = new URL(url);
      calls.push(u.pathname);
      if (u.pathname === "/api/autocomplete/v4") {
        return new Response(
          JSON.stringify([
            { ref_id: "auto:abc123", name: "Hồ Gươm", display: "Hồ Gươm, Hoàn Kiếm, Hà Nội" },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (u.pathname === "/api/place/v4") {
        return new Response(
          JSON.stringify({ name: "Hồ Gươm", display: "Hồ Gươm, Hoàn Kiếm, Hà Nội", lat: 21.0285, lng: 105.8522 }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error(`Unexpected URL: ${u.hostname}${u.pathname}`);
    },
  });

  const g1 = await (await handle(new Request("http://127.0.0.1/api/geocode?q=Ho%20Guom"))).json();
  assert.equal(g1.provider, "vietmap-v4");
  assert.equal(g1.results.length, 1);
  assert.equal(g1.results[0].lat, 21.0285);
  assert.deepEqual(calls, ["/api/autocomplete/v4", "/api/place/v4"]);

  const g2 = await (await handle(new Request("http://127.0.0.1/api/geocode?q=Ho%20Guom"))).json();
  assert.equal(g2.cacheHit, true);
  assert.equal(calls.length, 2);

  // Fallback to Photon when Vietmap returns 423 plain text
  const store2 = tmpStore();
  const handle2 = createApiHandler({
    store: store2,
    env: { VIETMAP_API_KEY: MOCK_KEY },
    fetchStreets: mockStreets,
    fetchFn: async (url) => {
      const u = new URL(url);
      if (u.hostname === "maps.vietmap.vn") {
        return new Response("Your request is limited", { status: 423 });
      }
      return new Response(
        JSON.stringify({
          features: [
            {
              properties: { name: "Văn Miếu", city: "Hà Nội" },
              geometry: { coordinates: [105.8355, 21.0285] },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
  });
  const gf = await (await handle2(new Request("http://127.0.0.1/api/geocode?q=Van%20Mieu"))).json();
  assert.equal(gf.provider, "photon-osm");
  assert.equal(gf.fallbackReason, "vietmap_quota_or_locked");
  assert.equal(gf.results[0].name, "Văn Miếu");
});
