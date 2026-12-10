#!/usr/bin/env node
// Plays a stretch of the watcher's hourly R2 files back through the watcher's own
// code, as tools/replay_archive.mjs does, but keeps only running totals, so a day
// or a week of them fits in memory. Writes JSON: for each model, overall, by
// phase, by line and by Toronto hour, the seconds scored, the sums of the error
// and its size, the seconds ahead and over 100 m off, a 1 m histogram of the
// size (for medians), and moves back.
//
// Usage: node tools/archive_scores.mjs --out day.json 00.ndjson.gz 01.ndjson.gz ...
//        (oldest first; give consecutive hours to play them as one stretch)
//        --profile tables.json: the speed profile's tables (else the Worker's own,
//        Departures/Resources/speed-profile.json); --models a,b,c: the models to score (else
//        the watcher's; any of ALL_MODELS in worker/src/watch.js)
//        node tools/archive_scores.mjs --merge --out all.json day1.json day2.json ...

import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string", default: "scores.json" },
    merge: { type: "boolean", default: false },
    profile: { type: "string" },
    models: { type: "string" },
  },
});

const BINS = 3001; // 0 to 2999 m, then everything further
const groups = {};
const FIELDS = ["n", "abs", "signed", "ahead", "ahead25", "behind25", "over50", "over100", "age", "back", "lurch", "pointSeconds"];
/** A running total; `light` ones (stations, stretches, trips: there are many) keep no histogram, so no median. */
function group(key, light = false) {
  return (groups[key] ??= { ...Object.fromEntries(FIELDS.map((field) => [field, 0])), ...(light ? {} : { hist: new Array(BINS).fill(0) }) });
}
function add(into, from) {
  for (const field of FIELDS) into[field] += from[field] ?? 0;
  if (from.hist && into.hist) from.hist.forEach((count, i) => (into.hist[i] += count));
}
// The same totals trip by trip, for the breakdowns of the models looked into: a
// train's seconds are alike, so the trips, not the seconds, are what's resampled
// for confidence intervals (tools/archive_report.mjs). Each: seconds, metres off,
// metres signed, seconds 25 m+ ahead, seconds 25 m+ behind, seconds 100 m+ off.
const clusters = {};
const TRIPWISE = 6;
function addTrip(key, trip, values) {
  const into = ((clusters[key] ??= {})[trip] ??= new Array(TRIPWISE).fill(0));
  for (let i = 0; i < TRIPWISE; i++) into[i] += values[i];
}
const rounded = () => Object.fromEntries(Object.entries(clusters).map(([key, trips]) =>
  [key, Object.fromEntries(Object.entries(trips).map(([trip, v]) => [trip, v.map((x) => Math.round(x * 10) / 10)]))]));

if (values.merge) {
  for (const path of positionals) {
    const day = JSON.parse(readFileSync(path, "utf8"));
    for (const [key, g] of Object.entries(day.groups)) add(group(key, !g.hist), g);
    for (const [key, trips] of Object.entries(day.clusters ?? {})) for (const [trip, v] of Object.entries(trips)) addTrip(key, trip, v);
  }
  writeFileSync(values.out, JSON.stringify({ groups, clusters: rounded() }));
  process.exit(0);
}

const { watcher, watch, record } = await import("./watch_code.mjs");
const { SpeedProfile } = await import("../worker/src/profile.js");
const profile = new SpeedProfile(JSON.parse(readFileSync(values.profile ?? new URL("../Departures/Resources/speed-profile.json", import.meta.url), "utf8")));
const models = values.models ? values.models.split(",").map((model) => model.trim()).filter(Boolean) : watch.MODELS;
for (const model of models) if (!watch.ALL_MODELS.includes(model) && !watch.profileOptions(model)) throw new Error(`no model ${model}`);

// Toronto is five hours behind UTC from November to March.
const torontoHour = (t) => (Math.floor(t / 3600) - 5 + 24 * 1e6) % 24;
// Weekday rush hours (6 to 10 and 3 to 7, Toronto), the rest of the week's days, or the weekend.
function when(t) {
  const day = new Date((t - 5 * 3600) * 1000).getUTCDay();
  if (day === 0 || day === 6) return "weekend";
  const hour = torontoHour(t);
  return (hour >= 6 && hour < 10) || (hour >= 15 && hour < 19) ? "weekday peak" : "weekday off-peak";
}

// Every trip's stops in the stretch, whenever it was looked up (read first, so a
// lookup never misses).
const stops = new Map();
const read = (path) => {
  const bytes = readFileSync(path);
  return (bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes).toString("utf8").split("\n");
};
let lineCount = 0;
for (const path of positionals) {
  for (const row of read(path)) {
    if (!row.includes('"k":"trip"')) continue;
    try {
      const line = JSON.parse(row);
      const before = stops.get(`${line.day}|${line.trip}`);
      stops.set(`${line.day}|${line.trip}`, { codes: line.codes, stops: line.stops ?? before?.stops ?? null });
    } catch {}
  }
}

const player = new record.Player();
let clock = 0;
const upstream = async (path) => {
  const feeds = player.feeds();
  if (path === "/Gtfs/Feed/VehiclePosition") return feeds.vehicles;
  if (path === "/ServiceataGlance/Trains/All") return feeds.glance;
  const match = /^\/Schedule\/Trip\/(\d{8})\/(\w+)$/.exec(path);
  const trip = match && stops.get(`${match[1]}|${match[2]}`);
  if (!trip) return null;
  return { Metadata: { ErrorCode: "200" }, Trips: [{ Number: match[2], Stops: trip.stops ?? trip.codes.map((code) => ({ Code: code })) }] };
};
/** How far past the station before a train leaving one is: the bands its errors are also totalled by. */
const outBand = (metres) => (metres < 250 ? "0-250" : metres < 500 ? "250-500" : metres < 1000 ? "500-1000" : "1000-1500");
// The breakdowns of the models whose errors are looked into (the speed profile, dead reckoning to compare, and
// the speed profile tried other ways).
const DETAIL = { has: (model) => model === "profile" || model === "from_fix" || model.startsWith("profile:") };
const local = (t) => new Date((t - 5 * 3600) * 1000);
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** The label of the band `value` falls in: `edges` ascending, `labels` one more than them. */
const band = (value, edges, labels) => {
  if (!Number.isFinite(value)) return "unknown";
  const i = edges.findIndex((edge) => value < edge);
  return labels[i < 0 ? edges.length : i];
};
const METRES = [[100, 250, 500, 1000, 2000, 4000], ["0-100", "100-250", "250-500", "500-1000", "1000-2000", "2000-4000", "4000+"]];
const tally = (key, light, error, size, age) => {
  const g = group(key, light);
  g.n++;
  g.abs += size;
  g.signed += error;
  if (error > 1) g.ahead++;
  if (error > 25) g.ahead25++;
  if (error < -25) g.behind25++;
  if (size > 50) g.over50++;
  if (size > 100) g.over100++;
  g.age += Number.isFinite(age) ? age : 0;
  if (g.hist) g.hist[Math.min(Math.floor(size), BINS - 1)]++;
};
const observer = ({ model, error, phase, line, time, age, sincePrevious, toNext, speed, next, codes, cars, delay, trip, day, stretch }) => {
  const size = Math.abs(error);
  const keys = [`${model}|all`, `${model}|phase|${phase}`, `${model}|line|${line}`, `${model}|hour|${torontoHour(time)}`, `${model}|when|${when(time)}`];
  if (phase === "out" && Number.isFinite(sincePrevious)) keys.push(`${model}|out|${outBand(sincePrevious)}`);
  const light = [];
  if (DETAIL.has(model) && codes) {
    const date = local(time), weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6;
    const count = codes.length;
    keys.push(
      `${model}|date|${date.toISOString().slice(0, 10)} ${WEEKDAYS[date.getUTCDay()]}`,
      `${model}|dayhour|${weekend ? "weekend" : "weekday"}|${String(torontoHour(time)).padStart(2, "0")}`,
      `${model}|linephase|${line}|${phase}`,
      `${model}|part|${next <= 0 ? "at the origin" : next === 1 ? "1 first stretch" : next >= count - 1 ? "5 last stretch" : next === 2 ? "2 second stretch" : next === count - 2 ? "4 second-last stretch" : "3 middle"}`,
      `${model}|dir|${codes[count - 1] === "UN" ? "to Union" : codes[0] === "UN" ? "from Union" : "not via Union"}`,
      `${model}|speed|${band(speed * 3.6, [5, 20, 40, 60, 80, 100, 120], ["0-5", "5-20", "20-40", "40-60", "60-80", "80-100", "100-120", "120+"])}`,
      `${model}|age|${band(age, [5, 10, 15, 20, 30, 60], ["0-5", "5-10", "10-15", "15-20", "20-30", "30-60", "60+"])}`,
      `${model}|cars|${Number.isInteger(cars) ? cars : "unknown"}`,
      `${model}|delay|${band(delay == null ? NaN : delay / 60, [-1, 1, 3, 5, 10], ["early", "on time", "1-3 min late", "3-5 min late", "5-10 min late", "10+ min late"])}`,
    );
    if (next > 0 && Number.isFinite(sincePrevious) && phase !== "stand") {
      keys.push(
        `${model}|since|${band(sincePrevious, ...METRES)}`,
        `${model}|to|${band(toNext, ...METRES)}`,
        `${model}|frac|${band(sincePrevious / (sincePrevious + Math.max(toNext, 0)), [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9], ["00-10%", "10-20%", "20-30%", "30-40%", "40-50%", "50-60%", "60-70%", "70-80%", "80-90%", "90-100%"])}`,
        `${model}|stretchlen|${band(stretch, [1500, 3000, 5000, 8000, 12000], ["0-1.5 km", "1.5-3 km", "3-5 km", "5-8 km", "8-12 km", "12+ km"])}`,
      );
      light.push(`${model}|stretch|${line}|${codes[next - 1]}>${codes[next]}`);
    }
    const station = phase === "out" ? codes[next - 1] : phase === "in" || phase === "stand" ? codes[Math.max(next, 0)] : null;
    if (station) light.push(`${model}|station|${station}`, `${model}|stationphase|${station}|${phase}`);
    light.push(`${model}|trip|${day}|${trip}|${line}|${codes[0]}>${codes[count - 1]}`);
  }
  for (const key of keys) tally(key, false, error, size, age);
  for (const key of light) tally(key, true, error, size, age);
  if (DETAIL.has(model) && codes) {
    const each = [1, size, error, error > 25 ? 1 : 0, error < -25 ? 1 : 0, size > 100 ? 1 : 0];
    const tripKey = `${day}|${trip}`;
    for (const key of keys) addTrip(key, tripKey, each);
    for (const key of light) if (!key.includes("|trip|")) addTrip(key, tripKey, each);
  }
};
const takePoints = (points) => {
  for (const point of points) {
    const [model, line, phase] = point.blobs;
    for (const key of [`${model}|all`, `${model}|phase|${phase}`, `${model}|line|${line}`, `${model}|when|${when(point.doubles[15])}`]) {
      const g = group(key);
      g.back += point.doubles[8];
      g.lurch += point.doubles[10];
      g.pointSeconds += point.doubles[0];
    }
  }
};

let replay = null;
let looks = 0;
let first = null;
let last = null;
let pending = [];
const step = async (group) => {
  for (const line of group) player.apply(line);
  clock = group[0].t;
  replay ??= new watcher.Watch({ upstream, clock: () => clock, startedAt: clock, board: { warmUp: 0, observer, models, profile } });
  await replay.look({ full: false });
  takePoints(replay.board.points());
  looks++;
  first ??= clock;
  last = clock;
};
for (const path of positionals) {
  for (const row of read(path)) {
    if (!row.trim()) continue;
    lineCount++;
    let line;
    try {
      line = JSON.parse(row);
    } catch {
      continue; // a torn last line: the rest stands
    }
    if (line.k === "tick") {
      if (pending.length) await step(pending);
      pending = [line];
    } else if (pending.length) {
      pending.push(line);
    }
  }
}
if (pending.length) await step(pending);
if (replay) {
  for (const train of replay.board.trains.values()) {
    train.score(Infinity, true);
    replay.board.collect(train, true, clock);
  }
  takePoints(replay.board.points());
}
writeFileSync(values.out, JSON.stringify({ files: positionals.length, lines: lineCount, looks, first, last, groups, clusters: rounded() }));
console.log(`${positionals.length} files, ${looks} looks, ${lineCount} lines -> ${values.out}`);
