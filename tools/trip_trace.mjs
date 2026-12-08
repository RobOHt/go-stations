#!/usr/bin/env node
// Traces trips through the watcher's replay, fix by fix: every GPS fix of each
// (from GO's vehicle positions, "vp", or Service at a Glance, "sg") as placed
// along its run, the scoring truth's "never further back" running maximum over
// the fixes it keeps, and, at each fix's second, where the truth had the train
// and where the speed profile and dead reckoning drew it. Then the stretches of
// seconds the scoring was furthest off, with the fixes just before them. For
// telling a stray fix from a misplacement (#30).
//
// Only the traced trips are replayed (the feeds are cut down to them), so a few
// hours take seconds.
//
// Usage: node tools/trip_trace.mjs --trip 20261207/2710 [--trip ...] HOUR.ndjson.gz ...   (oldest first;
//        one day's hours at a time)

import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { parseArgs } from "node:util";
import { watcher, record } from "./watch_code.mjs";

const { mergeTrains } = await import("../worker/src/live.js");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { trip: { type: "string", multiple: true, default: [] } },
});
const targets = new Set(values.trip.map((text) => text.replace("/", "|")));
const numbers = new Set([...targets].map((key) => key.split("|")[1]));
if (!targets.size || !positionals.length) {
  console.error("usage: node tools/trip_trace.mjs --trip DAY/NUMBER [...] HOUR.ndjson.gz ...");
  process.exit(1);
}

const TRIP_ID = /^(\d{8})-([A-Z]{2})-([A-Za-z0-9]{1,12})$/;
const KEEP_FIXES = 900; // as worker/src/watch.js keeps them for the truth
const keepVehicle = (entity) => {
  const match = TRIP_ID.exec(String(entity?.vehicle?.trip?.trip_id ?? ""));
  return Boolean(match && targets.has(`${match[1]}|${match[3]}`));
};

// Only the looks themselves and the traced trips' lines are kept (a day of the
// whole network wouldn't fit in memory as objects).
const mention = new RegExp(`[-"](?:${[...numbers].map((n) => n.replace(/\W/g, "")).join("|")})"`);
const lines = [];
for (const path of positionals) {
  const bytes = readFileSync(path);
  const text = (bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes).toString("utf8");
  for (const row of text.split("\n")) {
    if (!row.trim()) continue;
    if (!row.startsWith('{"k":"tick"') && !mention.test(row)) continue;
    try { lines.push(JSON.parse(row)); } catch { /* a torn last line */ }
  }
}
const stops = new Map();
for (const line of lines) {
  if (line.k === "trip" && Array.isArray(line.codes)) {
    const before = stops.get(`${line.day}|${line.trip}`);
    stops.set(`${line.day}|${line.trip}`, { codes: line.codes, stops: line.stops ?? before?.stops ?? null });
  }
}
const looks = [];
for (const line of lines) {
  if (line.k === "tick") looks.push([line]);
  else if (looks.length) looks[looks.length - 1].push(line);
}

const player = new record.Player();
let clock = 0;
const feeds = () => {
  const all = player.feeds();
  if (all.vehicles) all.vehicles = { ...all.vehicles, entity: all.vehicles.entity.filter(keepVehicle) };
  if (all.glance) {
    const trips = all.glance.Trips.Trip.filter((trip) => numbers.has(String(trip?.TripNumber ?? "").trim()));
    all.glance = { ...all.glance, Trips: { Trip: trips } };
  }
  return all;
};
const upstream = async (path) => {
  const now = feeds();
  if (path === "/Gtfs/Feed/VehiclePosition") return now.vehicles;
  if (path === "/ServiceataGlance/Trains/All") return now.glance;
  const match = /^\/Schedule\/Trip\/(\d{8})\/(\w+)$/.exec(path);
  const trip = match && stops.get(`${match[1]}|${match[2]}`);
  if (!trip) return null;
  return { Metadata: { ErrorCode: "200" }, Trips: [{ Number: match[2], Stops: trip.stops ?? trip.codes.map((code) => ({ Code: code })) }] };
};

const keyOf = (day, trip) => `${day}|${trip}`;
const scored = new Map(); // trip key -> Map(second -> { real, phase, profile, from_fix, age })
const replay = new watcher.Watch({
  upstream,
  clock: () => clock,
  startedAt: looks[0]?.[0]?.t ?? 0,
  board: {
    warmUp: 0,
    observer: (row) => {
      // (The observer doesn't say which day: trace one day's hours at a time.)
      const key = [...targets].find((target) => target.endsWith(`|${row.trip}`));
      if (!key) return;
      if (!scored.has(key)) scored.set(key, new Map());
      const at = scored.get(key);
      const entry = at.get(row.time) ?? { real: row.real, phase: row.phase, age: row.age, speed: row.speed };
      entry[row.model] = row.value;
      at.set(row.time, entry);
    },
  },
});

// Every fix of each traced trip, by source, as first seen.
const fixes = new Map(); // trip key -> Map(`${source}|${time}` -> { source, time, lat, lon, status, stop, seen })
const runs = new Map(); // trip key -> { run, codes, line }
for (const group of looks) {
  for (const line of group) player.apply(line);
  clock = group[0].t;
  const now = feeds();
  const merged = mergeTrains(now.vehicles, now.glance, clock);
  for (const train of merged?.trains ?? merged ?? []) {
    for (const [day] of [...targets].map((key) => key.split("|")).filter(([, number]) => number === String(train.trip))) {
      const key = keyOf(day, train.trip);
      if (!fixes.has(key)) fixes.set(key, new Map());
      const known = fixes.get(key);
      const add = (source, fix, status, stop) => {
        const id = `${source}|${fix.time}`;
        if (!known.has(id)) known.set(id, { source, time: fix.time, lat: fix.lat, lon: fix.lon, status, stop, seen: clock });
      };
      add("vp", train, train.status ?? null, train.stop ?? null);
      for (const fix of Array.isArray(train.fixes) ? train.fixes : []) add("sg", fix, null, null);
    }
  }
  await replay.look({ full: false });
  for (const watched of replay.board.trains.values()) {
    const key = keyOf(watched.day, watched.trip);
    if (targets.has(key) && watched.run) runs.set(key, { run: watched.run, codes: watched.codes, line: watched.line });
  }
}
for (const watched of replay.board.trains.values()) {
  watched.score(Infinity, true);
  replay.board.collect(watched, true, clock);
}

const local = (t) => new Date((t - 5 * 3600) * 1000).toISOString().slice(11, 19);
const pad = (value, width) => String(value).padStart(width);
const fmt = (x, places = 0) => (Number.isFinite(x) ? x.toFixed(places) : "-");

for (const key of targets) {
  const info = runs.get(key);
  const list = [...(fixes.get(key)?.values() ?? [])].sort((a, b) => a.time - b.time || (a.source < b.source ? -1 : 1));
  const seconds = scored.get(key) ?? new Map();
  console.log(`\n=== Trip ${key.replace("|", "/")}: ${info ? `${info.line}, ${info.codes.join(" ")}` : "no run"}; ${list.length} fixes, ${seconds.size} seconds scored`);
  if (!info || !list.length) continue;
  const { run, codes } = info;
  // Each fix placed (its distance along the run doesn't depend on the hint), and the
  // truth's running maximum over the fixes it would still keep.
  let hint = 0;
  const placed = [];
  for (const fix of list) {
    const sample = run.place(fix, hint);
    if (sample) hint = sample.stop;
    placed.push({ ...fix, sample });
  }
  const kept = [];
  // Running max as truth() builds it: over fixes on the track, later than the one before, within KEEP_FIXES.
  for (const entry of placed) {
    const s = entry.sample;
    if (!s || s.off > 250) continue;
    while (kept.length && kept[0].time < entry.time - KEEP_FIXES) kept.shift();
    kept.push({ time: entry.time, distance: s.distance });
    entry.truthMax = Math.max(...kept.map((k) => k.distance));
  }
  const stopAt = (distance) => {
    let best = 0;
    for (let i = 0; i < run.starts.length; i++) if (Math.abs(run.starts[i] - distance) < Math.abs(run.starts[best] - distance)) best = i;
    return `${codes[best]}${distance >= run.starts[best] ? "+" : ""}${Math.round(distance - run.starts[best])}`;
  };
  console.log("time (Toronto)  src  since  lat        lon         GO says      along (m)  off  near        jump (m)  m/s     truth max  lifted  | scored: real  profile  from_fix  phase");
  let before = null;
  for (const entry of placed) {
    const s = entry.sample;
    const jump = before?.sample && s ? s.distance - before.sample.distance : NaN;
    const dt = before ? entry.time - before.time : NaN;
    const speed = dt > 0 ? jump / dt : NaN;
    const lifted = Number.isFinite(entry.truthMax) && s ? entry.truthMax - s.distance : NaN;
    const at = seconds.get(Math.round(entry.time)) ?? seconds.get(Math.round(entry.time) + 1);
    const flags = [Math.abs(speed) > 45 ? "SPEED" : "", lifted > 50 ? "LIFTED" : "", s && s.off > 50 ? "OFF" : ""].filter(Boolean).join(",");
    console.log(`${local(entry.time)}        ${entry.source}  ${pad(fmt(dt), 5)}  ${entry.lat.toFixed(5)}  ${entry.lon.toFixed(5)}  ${pad(`${entry.status ?? ""} ${entry.stop ?? ""}`.trim(), 11)}  ${pad(fmt(s?.distance), 9)}  ${pad(fmt(s?.off), 4)}  ${pad(s ? stopAt(s.distance) : "-", 10)}  ${pad(fmt(jump), 8)}  ${pad(fmt(speed, 1), 6)}  ${pad(fmt(entry.truthMax), 9)}  ${pad(fmt(lifted), 6)}  | ${pad(fmt(at?.real), 9)}  ${pad(fmt(at?.profile), 7)}  ${pad(fmt(at?.from_fix), 8)}  ${at?.phase ?? ""}  ${flags}`);
    before = entry;
  }

  // The seconds furthest off: runs where both models were 100+ m from the truth.
  const times = [...seconds.keys()].sort((a, b) => a - b);
  const episodes = [];
  let open = null;
  for (const time of times) {
    const at = seconds.get(time);
    const bad = Math.abs((at.profile ?? NaN) - at.real) > 100 && Math.abs((at.from_fix ?? NaN) - at.real) > 100;
    if (bad && open && time - open.end <= 5) { open.end = time; open.n++; open.realSum += at.real; open.profileSum += at.profile; open.fixSum += at.from_fix; }
    else if (bad) { open = { start: time, end: time, n: 1, realSum: at.real, profileSum: at.profile, fixSum: at.from_fix }; episodes.push(open); }
  }
  console.log(`\n${episodes.length} stretch(es) with both models 100+ m from the truth:`);
  for (const e of episodes) {
    console.log(`  ${local(e.start)} to ${local(e.end)} (${e.n} s): truth ${fmt(e.realSum / e.n)} m, profile ${fmt(e.profileSum / e.n)} m, dead reckoning ${fmt(e.fixSum / e.n)} m along`);
    const lead = placed.filter((entry) => entry.time <= e.start).slice(-6);
    for (const entry of lead) console.log(`      fix ${local(entry.time)} ${entry.source} at ${fmt(entry.sample?.distance)} m (off ${fmt(entry.sample?.off)} m), truth max ${fmt(entry.truthMax)} m`);
  }
}
