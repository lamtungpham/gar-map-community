import test from "node:test";
import assert from "node:assert/strict";
import { RerouteController, TURN_LEFT, TURN_RIGHT, TURN_STRAIGHT } from "../src/protocol.mjs";
import { mapValhallaManeuverType } from "../src/valhalla.mjs";

test("Valhalla direction codes agree with turn arrows", () => {
  for (const type of [9,10,11,18,20,23,37]) assert.equal(mapValhallaManeuverType(type), TURN_RIGHT);
  for (const type of [14,15,16,19,21,24,38]) assert.equal(mapValhallaManeuverType(type), TURN_LEFT);
  for (const type of [17,22,27,28]) assert.equal(mapValhallaManeuverType(type), TURN_STRAIGHT);
});

// One sample per second. Report first trigger, never include network time.
function first(sample) {
  const rc = new RerouteController();
  for (let t = 0; t <= 20; t++) {
    if (rc.evaluate({nowMs:10000+t*1000,hasFix:true,px:8*t,speedMps:8,...sample(t)}).shouldReroute) return t;
  }
  return null;
}
test("wrong fork, reverse, far first fix, walking and manual", () => {
  assert.equal(first(t=>({distFromRouteM:t*8})),7);
  assert.equal(first(t=>({distFromRouteM:t*8,gpsQuality:3})),9);
  assert.equal(first(t=>({courseErrorDeg:175,progressM:300-t*8})),3);
  assert.equal(first(t=>({distFromRouteM:100+t*8,distToDestM:0})),3);
  assert.equal(first(t=>({walking:true,speedMps:1,px:t,distFromRouteM:40+t})),8);
  assert.equal(first(()=>({manual:true,isPaused:true,enabled:false})),0);
});
test("ignore noise, adjacent roads, near miss, poor quality and stationary fixes", () => {
  for (const sample of [
    ()=>({}), t=>({distFromRouteM:t===6?90:3}), t=>({distFromRouteM:t<3?30:6}),
    ()=>({distFromRouteM:32}), ()=>({distFromRouteM:100,speedMps:0,px:0}),
    ()=>({courseErrorDeg:180,progressM:100}), ()=>({distFromRouteM:120,gpsQuality:2,manual:true}),
    ()=>({distFromRouteM:120,isRerouting:true,manual:true}), ()=>({manual:true,hasFix:false})
  ]) assert.equal(first(sample),null);
});
