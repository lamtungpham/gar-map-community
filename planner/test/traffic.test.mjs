import assert from "node:assert/strict";
import test from "node:test";
import { collectRouteAlerts, indexTrafficSnapshot } from "../src/trafficAlerts.mjs";
import { buildEnvelope, decodeRouteChunks, encodeRouteChunks, makeProjection, adler31 } from "../src/protocol.mjs";

const proj = makeProjection(0, 0);
const forward = [[0, 0], [0, 0.006]];
const fixtures = {
  updatedAt: "2026-12-01T00:00:00Z",
  points: [
    [1, 20, 0, 200, 60, 90, 1, [], []],
    [1, 21, 0, 270, 60, 270, 1, [], []],
    [1, 22, 20, 300, 60, 90, 1, [], []],
    [2, -24, 0, 400, 0, -1, 2, [0, 350], [0, 450]],
    [4, 80, 0, 500, 0, -1, 1, [], []],
  ],
  ways: [[60, 40, 123, [0, 100, 0, 470]]],
};
const index = indexTrafficSnapshot(fixtures);
const alertsFor = (shape, mask) =>
  collectRouteAlerts(shape, proj, shape.flatMap(([lat, lon]) => proj.toMeters(lat, lon)), mask, index);

test("traffic matches the corridor and travel direction, with directional speed ranges", () => {
  const east = alertsFor(forward, 127);
  assert.equal(east.updatedAt, fixtures.updatedAt);
  assert.deepEqual(east.items.map(a => [a.type, a.osmId, a.limit]), [
    [3, 123, 60], [1, 20, 60], [2, 24, 0], [4, 80, 0],
  ]);
  assert.ok(east.items[0].endM > east.items[0].distanceM + 300);
  assert.equal(east.items[2].confidence, 2);

  const west = alertsFor([...forward].reverse(), 127);
  assert.deepEqual(west.items.map(a => [a.type, a.osmId, a.limit]), [
    [4, 80, 0], [3, 123, 40], [1, 21, 60],
  ]);
  assert.deepEqual(alertsFor(forward, 1).items.map(a => a.osmId), [20]);
  assert.deepEqual(alertsFor(forward, 0).items, []);
  assert.deepEqual(alertsFor([[0.001, 0], [0.001, 0.006]], 127).items, []);
});

test("alerts use existing v1 route chunks, preserve V and M records, and are covered by checksum", () => {
  const verts = forward.flatMap(([lat, lon]) => proj.toMeters(lat, lon));
  const maneuvers = [{ vertexIdx: 1, turnType: 4, cumDistM: 667, nextDistM: 0, exitBearingDeg: 90, streetName: "Đích" }];
  const base = encodeRouteChunks(verts, maneuvers, 90);
  const traffic = alertsFor(forward, 127).items;
  const chunks = encodeRouteChunks(verts, maneuvers, 90, traffic);
  const decoded = decodeRouteChunks(chunks);
  assert.deepEqual(decoded.routePts, verts);
  assert.deepEqual(decoded.maneuvers, decodeRouteChunks(base).maneuvers);
  assert.equal(decoded.alerts.length, traffic.length);
  assert.ok(decoded.alerts.every((item) => item.source === 1));
  assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk) <= 90));
  const envelopes = chunks.map((payload, idx) =>
    buildEnvelope({ code: "TST001", kind: "route", idx, total: chunks.length, payload }));
  assert.ok(envelopes.every((chunk) => chunk.cs === adler31(chunk.d)));
});

test("empty traffic placeholder snapshot yields no alerts and does not crash", () => {
  const empty = indexTrafficSnapshot({ updatedAt: null, points: [], ways: [] });
  const result = collectRouteAlerts(forward, proj, forward.flatMap(([lat, lon]) => proj.toMeters(lat, lon)), 127, empty);
  assert.deepEqual(result.items, []);
  assert.equal(result.updatedAt, null);
});
