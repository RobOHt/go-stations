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

import { daysBefore, eraOf, predictPlatforms, standingPredictions, timetableAt, timetableOf } from "../src/platforms.js";

const seen = (time, platform, service = "Kitchener") => ({ time, service, platform, first: 0, last: 0 });

test("tells which timetable a day runs", () => {
  assert.equal(timetableOf("20270105"), "weekday");
  assert.equal(timetableOf("20270109"), "saturday");
  assert.equal(timetableOf("20270110"), "sunday");
  assert.equal(timetableOf("20261225"), "saturday"); // Christmas runs Saturday's
  assert.equal(timetableAt("20270109", "00:20"), "weekday"); // Friday night's last trains
  assert.deepEqual(daysBefore("20270101", 2), ["20261231", "20261230"]);
  assert.equal(eraOf("20261218"), "");
  assert.equal(eraOf("20261221"), "20261219");
  assert.equal(eraOf("20270104"), "20270104");
});

test("predicts only what the train's own history plainly says", () => {
  const history = {
    20270105: { 3877: seen("17:51", "9 & 10"), 3779: seen("18:21", "4"), 1977: seen("16:59", "7 & 8") },
    20270106: { 3877: seen("17:51", "9 & 10"), 3779: seen("18:21", "13"), 1977: seen("16:59", "7 & 8") },
    20270107: { 3877: seen("17:51", "9 & 10"), 3779: seen("18:21", "13"), 1977: seen("17:07", "7 & 8") },
    20270109: { 3877: seen("17:51", "5 & 6") }, // a Saturday: another timetable
  };
  const predicted = predictPlatforms(history, "20270111");
  assert.deepEqual(predicted["3877"], { time: "17:51", platform: "9 & 10", seen: 3, agreed: 3 });
  // 13, 13, 4: the last two agree but only 2 of 3 (under 80%).
  assert.equal(predicted["3779"], undefined);
  // Moved to 17:07: seen once at that time.
  assert.equal(predicted["1977"], undefined);
  // On a Saturday, the Saturday seen once isn't enough.
  assert.equal(predictPlatforms(history, "20270116")["3877"], undefined);
});

test("doesn't carry history across a timetable change", () => {
  const history = {
    20261216: { 3207: seen("07:34", "5 & 6") },
    20261217: { 3207: seen("07:34", "5 & 6") },
    20261218: { 3207: seen("07:34", "5 & 6") },
  };
  assert.ok(predictPlatforms(history, "20261218")["3207"]);
  assert.equal(predictPlatforms(history, "20261221")["3207"], undefined);
});

test("stops predicting a day that's strayed from its pattern", () => {
  const predicted = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`9${i}`, { time: `0${i % 10}:00`, platform: "13" }]));
  const today = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`9${i}`, seen(`0${i % 10}:00`, i < 6 ? "13" : "4")]));
  const strayed = standingPredictions(predicted, today);
  assert.equal(strayed.paused, true);
  assert.deepEqual(strayed.trips, {});
  // A late switch counts by where GO first sent it.
  today["96"].changes = [["13", 0]];
  today["97"].changes = [["13", 0]];
  const fine = standingPredictions(predicted, today);
  assert.equal(fine.paused, false);
  assert.deepEqual(Object.keys(fine.trips).sort(), ["98", "99", "910", "911"].sort());
});
