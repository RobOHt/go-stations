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
function group(key) {
  return (groups[key] ??= { n: 0, abs: 0, signed: 0, ahead: 0, ahead25: 0, over100: 0, age: 0, back: 0, lurch: 0, pointSeconds: 0, hist: new Array(BINS).fill(0) });
}
function add(into, from) {
  for (const field of ["n", "abs", "signed", "ahead", "ahead25", "over100", "age", "back", "lurch", "pointSeconds"]) into[field] += from[field] ?? 0;
  from.hist.forEach((count, i) => (into.hist[i] += count));
}

if (values.merge) {
  for (const path of positionals) {
    const day = JSON.parse(readFileSync(path, "utf8"));
    for (const [key, g] of Object.entries(day.groups)) add(group(key), g);
  }
  writeFileSync(values.out, JSON.stringify({ groups }));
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
const observer = ({ model, error, phase, line, time, age, sincePrevious }) => {
  const size = Math.abs(error);
  const keys = [`${model}|all`, `${model}|phase|${phase}`, `${model}|line|${line}`, `${model}|hour|${torontoHour(time)}`, `${model}|when|${when(time)}`];
  if (phase === "out" && Number.isFinite(sincePrevious)) keys.push(`${model}|out|${outBand(sincePrevious)}`);
  for (const key of keys) {
    const g = group(key);
    g.n++;
    g.abs += size;
    g.signed += error;
    if (error > 1) g.ahead++;
    if (error > 25) g.ahead25++;
    if (size > 100) g.over100++;
    g.age += Number.isFinite(age) ? age : 0;
    g.hist[Math.min(Math.floor(size), BINS - 1)]++;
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
writeFileSync(values.out, JSON.stringify({ files: positionals.length, lines: lineCount, looks, first, last, groups }));
console.log(`${positionals.length} files, ${looks} looks, ${lineCount} lines -> ${values.out}`);
