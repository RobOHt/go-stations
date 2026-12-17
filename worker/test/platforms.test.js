// Tests for src/platforms.js. Run with: node --test worker/test
import assert from "node:assert/strict";
import { test } from "node:test";
import { notePlatforms, postedPlatform, recordPlatforms } from "../src/platforms.js";

const board = (trips) => ({ Metadata: { ErrorCode: "200" }, AllDepartures: { Trip: trips } });

test("only posted platforms count", () => {
  assert.equal(postedPlatform("-"), null);
  assert.equal(postedPlatform(""), null);
  assert.equal(postedPlatform(" 7 & 8 "), "7 & 8");
  assert.equal(postedPlatform(13), "13");
});

test("notes a platform once, and keeps the one it replaced", () => {
  const days = {};
  const first = board([
    { TripNumber: "3777", Time: "2026-12-17 17:22:00", Service: "Kitchener", Platform: "13" },
    { TripNumber: "3227", Time: "2026-12-17 17:34:00", Service: "Kitchener", Platform: "-" },
  ]);
  assert.deepEqual(notePlatforms(days, first, 1000), ["20261217"]);
  assert.deepEqual(days["20261217"]["3777"], { time: "17:22", service: "Kitchener", platform: "13", first: 1000, last: 1000 });
  assert.equal(days["20261217"]["3227"], undefined);
  assert.deepEqual(notePlatforms(days, first, 1030), []);
  const moved = board([{ TripNumber: "3777", Time: "2026-12-17 17:22:00", Service: "Kitchener", Platform: "11 & 12" }]);
  assert.deepEqual(notePlatforms(days, moved, 1090), ["20261217"]);
  assert.equal(days["20261217"]["3777"].platform, "11 & 12");
  assert.deepEqual(days["20261217"]["3777"].changes, [["13", 1000]]);
  assert.equal(days["20261217"]["3777"].last, 1090);
});

test("writes each changed day to R2, merged with what's there", async () => {
  const store = new Map([["platforms/UN/20261217.json", JSON.stringify({ "9626": { time: "17:13", service: "Lakeshore East", platform: "7 & 8", first: 1, last: 2 } })]]);
  const bucket = {
    get: async (key) => (store.has(key) ? { json: async () => JSON.parse(store.get(key)) } : null),
    put: async (key, body) => store.set(key, body),
  };
  const upstream = async () => board([{ TripNumber: "3777", Time: "2026-12-17 17:22:00", Service: "Kitchener", Platform: "13" }]);
  assert.deepEqual(await recordPlatforms(bucket, upstream, 500), ["20261217"]);
  const saved = JSON.parse(store.get("platforms/UN/20261217.json"));
  assert.deepEqual(Object.keys(saved).sort(), ["3777", "9626"]);
  assert.deepEqual(await recordPlatforms(null, upstream), []);
});
