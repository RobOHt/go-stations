#!/usr/bin/env node
// Learns the speed profile's tables (worker/src/profile.js) from the watcher's
// hourly R2 files, in two steps:
//
//   trips  plays the hours back through the Worker's own code (GO's two feeds
//          merged as the app gets them, each trip's run from its stops) and
//          writes each trip's GPS fixes placed along its run, as JSON lines.
//   build  learns the tables from those trips:
//            - each trip's distances made never to go back (isotonic regression,
//              pooling any that go back into their average), and a monotone
//              cubic curve through them for its speed;
//            - where it stood (moved under 15 m over 20 s or more) near each
//              station: the stopping points, the median by station and way
//              through it, and by train length where enough were seen;
//            - its speed while moving in each 25 m of each stretch between two
//              stops: the median over trips, smoothed a little, and leaning on a
//              simple shape (speed up, run, brake) where few trips were seen;
//            - each line's speeding up, braking and top speed, from those medians.
//
// Usage: node tools/profile_train.mjs trips --out trips.ndjson.gz HOUR.ndjson.gz ...   (oldest first)
//        node tools/profile_train.mjs build --out speed-profile.json [--before 2026-12-02T00] trips.ndjson.gz ...

import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string" },
    before: { type: "string" },
    since: { type: "string" },
  },
});
const [command, ...files] = positionals;

const { watcher, watch, record } = await import("./watch_code.mjs");
const { mergeTrains, torontoDay } = await import("../worker/src/live.js");
const { Run } = await import("../worker/src/track.js");
const { slopes } = await import("../worker/src/replay.js");
const { wayAt, WOBBLE } = await import("../worker/src/profile.js");
const { network } = watcher;

const read = (path) => {
  const bytes = readFileSync(path);
  return (bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes).toString("utf8").split("\n");
};
const hourOf = (text) => (text ? Date.parse(`${text.length <= 13 ? `${text}:00` : text}Z`) / 1000 : null);

// --- trips --------------------------------------------------------------------

function trips() {
  const player = new record.Player();
  const codesOf = new Map();
  const seen = new Map();
  let looks = 0;
  const look = (group) => {
    for (const line of group) {
      player.apply(line);
      if (line.k === "trip" && Array.isArray(line.codes)) codesOf.set(`${line.day}|${line.trip}`, line.codes);
    }
    const now = group[0].t;
    const feeds = player.feeds();
    const merged = mergeTrains(feeds.vehicles, feeds.glance, now);
    // Each train's service day, as the watcher has it (src/watcher.js).
    const days = new Map();
    for (const entity of Array.isArray(feeds.vehicles?.entity) ? feeds.vehicles.entity : []) {
      const parts = record.tripParts(record.vehicleId(entity));
      if (parts) days.set(parts.trip, parts.day);
    }
    const today = torontoDay(now - 4 * 3600);
    for (const train of merged.trains) {
      const key = `${days.get(train.trip) ?? today}|${train.trip}`;
      let entry = seen.get(key);
      if (!entry) {
        entry = { line: network.line(train.line) ?? train.line, cars: new Map(), fixes: new Map() };
        seen.set(key, entry);
      }
      if (Number.isInteger(train.cars)) entry.cars.set(train.cars, (entry.cars.get(train.cars) ?? 0) + 1);
      for (const report of watch.reportsOf(train)) {
        if (!Number.isFinite(report.time) || !Number.isFinite(report.lat) || !Number.isFinite(report.lon)) continue;
        if (!entry.fixes.has(report.time)) entry.fixes.set(report.time, [report.lat, report.lon]);
      }
    }
    looks++;
  };
  let pending = [];
  for (const path of files) {
    for (const row of read(path)) {
      if (!row.trim()) continue;
      let line;
      try {
        line = JSON.parse(row);
      } catch {
        continue; // a torn last line: the rest stands
      }
      if (line.k === "tick") {
        if (pending.length) look(pending);
        pending = [line];
      } else if (pending.length) {
        pending.push(line);
      }
    }
  }
  if (pending.length) look(pending);

  // Each trip's fixes along its run, oldest first.
  const out = [];
  let placed = 0;
  for (const [key, entry] of seen) {
    const codes = codesOf.get(key);
    if (!codes || codes.length < 2) continue;
    const run = Run.on(network, entry.line, codes);
    const t = [];
    const s = [];
    let hint = 0;
    for (const time of [...entry.fixes.keys()].sort((a, b) => a - b)) {
      const [lat, lon] = entry.fixes.get(time);
      const sample = run.place({ time, lat, lon }, hint);
      if (!sample) continue;
      hint = sample.stop;
      if (sample.off > Run.ON_TRACK) continue;
      t.push(time);
      s.push(Math.round(sample.distance * 10) / 10);
    }
    if (t.length < 5) continue;
    const cars = [...entry.cars].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    out.push(JSON.stringify({ key, line: entry.line, codes, cars, t, s }));
    placed += t.length;
  }
  writeFileSync(values.out ?? "trips.ndjson.gz", gzipSync(out.join("\n") + "\n"));
  console.log(`${files.length} files, ${looks} looks: ${out.length} trips, ${placed} fixes placed -> ${values.out}`);
}

// --- build --------------------------------------------------------------------

/** The step of the tables' speeds along a stretch (m), and how far short of its first stop's spot they start. */
const BIN = 25;
const BEFORE = 300;
/** A stand within this of a station's spot is at that station (m). */
const NEAR = 400;
/** A trip's speeds come from the curve between fixes no further apart than this (s). */
const GAP = 45;
/** How many trips' worth the simple shape counts for, where a stretch's medians lean on it. */
const LEAN = 8;
/** Stopping points by train length need this many stands. */
const BY_CARS = 5;

function median(list) {
  if (!list.length) return NaN;
  const sorted = Float64Array.from(list).sort();
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** The nearest sequence that never goes down (pool adjacent violators). */
export function isotonic(values) {
  const level = [];
  const weight = [];
  for (const value of values) {
    level.push(value);
    weight.push(1);
    while (level.length > 1 && level[level.length - 2] > level[level.length - 1]) {
      const w = weight[weight.length - 2] + weight[weight.length - 1];
      const v = (level[level.length - 2] * weight[weight.length - 2] + level[level.length - 1] * weight[weight.length - 1]) / w;
      level.splice(-2, 2, v);
      weight.splice(-2, 2, w);
    }
  }
  const out = [];
  level.forEach((v, i) => {
    for (let k = 0; k < weight[i]; k++) out.push(v);
  });
  return out;
}

/** Where the trip stood: runs of fixes moving under WOBBLE over 20 s or more, at the median of their raw places. */
function stands(t, iso, raw) {
  const out = [];
  let i = 0;
  while (i < t.length) {
    let j = i;
    while (j + 1 < t.length && iso[j + 1] - iso[i] < WOBBLE) j++;
    if (t[j] - t[i] >= 20) {
      out.push({ at: median(raw.slice(i, j + 1)), from: i, to: j });
      i = j + 1;
    } else {
      i++;
    }
  }
  return out;
}

function build() {
  const before = hourOf(values.before) ?? Infinity;
  const since = hourOf(values.since) ?? -Infinity;
  const runs = new Map();
  const stopsSeen = new Map(); // `${line}|${code}|${way}` → [{ rel, cars }]
  const stretchSeen = new Map(); // `${line}|${from}|${to}` → { length, line, ways, bins: [[speed, ...], ...], trips }
  let tripCount = 0;
  let standCount = 0;
  let first = Infinity;
  let last = -Infinity;
  for (const path of files) {
    for (const row of read(path)) {
      if (!row.trim()) continue;
      const trip = JSON.parse(row);
      const keep = trip.t.map((time) => time >= since && time < before);
      const t = trip.t.filter((_, i) => keep[i]);
      const raw = trip.s.filter((_, i) => keep[i]);
      if (t.length < 5) continue;
      first = Math.min(first, t[0]);
      last = Math.max(last, t[t.length - 1]);
      const runKey = `${trip.line}|${trip.codes.join(",")}`;
      let run = runs.get(runKey);
      if (!run) {
        run = Run.on(network, trip.line, trip.codes);
        runs.set(runKey, run);
      }
      tripCount++;
      const iso = isotonic(raw);
      const found = stands(t, iso, raw);
      standCount += found.length;
      // The last stand near each stop (a hold at a signal before the platform comes first).
      const stoodAt = new Map();
      for (const stand of found) {
        let best = -1;
        for (let k = 0; k < run.starts.length; k++) {
          if (Math.abs(stand.at - run.starts[k]) <= NEAR && (best < 0 || Math.abs(stand.at - run.starts[k]) < Math.abs(stand.at - run.starts[best]))) best = k;
        }
        if (best >= 0) stoodAt.set(best, stand);
      }
      for (const [k, stand] of stoodAt) {
        const key = `${trip.line}|${trip.codes[k]}|${wayAt(run, k)}`;
        if (!stopsSeen.has(key)) stopsSeen.set(key, []);
        stopsSeen.get(key).push({ rel: stand.at - run.starts[k], cars: trip.cars });
      }

      // Its speed while moving, every 25 m of each stretch it ran.
      const samples = t.map((time, i) => ({ time, distance: iso[i] }));
      const m = slopes(samples);
      for (let k = 0; k < run.codes.length - 1; k++) {
        const length = run.starts[k + 1] - run.starts[k];
        if (!(length > 0)) continue;
        const startAt = stoodAt.get(k)?.at ?? run.starts[k];
        const endAt = stoodAt.get(k + 1)?.at ?? run.starts[k + 1];
        // From the last fix at its stop to the first at the next.
        let a = -1;
        for (let i = 0; i < iso.length && iso[i] <= startAt + WOBBLE; i++) a = i;
        if (a < 0) continue;
        let b = iso.findIndex((s, i) => i > a && s >= endAt - WOBBLE);
        if (b < 0) b = iso.length - 1;
        if (b <= a) continue;
        const count = Math.ceil((length + 100 + BEFORE) / BIN);
        const metres = new Float64Array(count);
        const seconds = new Float64Array(count);
        for (let i = a; i < b; i++) {
          const h = t[i + 1] - t[i];
          if (!(h > 0) || h > GAP) continue;
          const steps = Math.max(1, Math.ceil(h / 0.5));
          let previous = iso[i];
          for (let step = 1; step <= steps; step++) {
            const u = step / steps;
            const u2 = u * u;
            const u3 = u2 * u;
            let s = (2 * u3 - 3 * u2 + 1) * iso[i] + (u3 - 2 * u2 + u) * h * m[i] + (-2 * u3 + 3 * u2) * iso[i + 1] + (u3 - u2) * h * m[i + 1];
            s = Math.min(Math.max(s, iso[i]), iso[i + 1]);
            const ds = s - previous;
            const dt = h / steps;
            const middle = (s + previous) / 2;
            previous = s;
            if (ds / dt < 0.5) continue; // standing: not speed
            const index = Math.floor((middle - run.starts[k] + BEFORE) / BIN);
            if (index < 0 || index >= count) continue;
            metres[index] += ds;
            seconds[index] += dt;
          }
        }
        const key = `${trip.line}|${trip.codes[k]}|${trip.codes[k + 1]}`;
        let stretch = stretchSeen.get(key);
        if (!stretch) {
          stretch = { line: trip.line, length, from: `${trip.line}|${trip.codes[k]}|${wayAt(run, k)}`,
            to: `${trip.line}|${trip.codes[k + 1]}|${wayAt(run, k + 1)}`, bins: Array.from({ length: count }, () => []), trips: 0 };
          stretchSeen.set(key, stretch);
        }
        let any = false;
        for (let index = 0; index < Math.min(count, stretch.bins.length); index++) {
          if (metres[index] >= 0.6 * BIN && seconds[index] > 0) {
            stretch.bins[index].push(metres[index] / seconds[index]);
            any = true;
          }
        }
        if (any) stretch.trips++;
      }
    }
  }

  // Stopping points.
  const stops = {};
  const lineStops = new Map();
  for (const [key, list] of stopsSeen) {
    if (list.length < 3) continue;
    const all = median(list.map((each) => each.rel));
    const byCars = {};
    const groups = new Map();
    for (const each of list) if (Number.isInteger(each.cars)) groups.set(each.cars, [...(groups.get(each.cars) ?? []), each.rel]);
    for (const [cars, rels] of groups) if (rels.length >= BY_CARS) byCars[cars] = round(median(rels), 0);
    stops[key] = [round(all, 0), list.length, ...(Object.keys(byCars).length ? [byCars] : [])];
    const line = key.split("|")[0];
    if (!lineStops.has(line)) lineStops.set(line, []);
    lineStops.get(line).push(all);
  }
  const stopOf = (key, line) => (Array.isArray(stops[key]) ? stops[key][0] : lineDefaults.get(line) ?? -50);
  const lineDefaults = new Map([...lineStops].map(([line, rels]) => [line, median(rels)]));

  // Each stretch's medians, and from them each line's top speed and rates.
  const medians = new Map();
  for (const [key, stretch] of stretchSeen) {
    const med = stretch.bins.map((list) => (list.length ? median(list) : NaN));
    medians.set(key, med);
  }
  const lines = {};
  const byLine = new Map();
  for (const [key, stretch] of stretchSeen) {
    if (!byLine.has(stretch.line)) byLine.set(stretch.line, []);
    byLine.get(stretch.line).push(key);
  }
  for (const [line, keys] of byLine) {
    const tops = [];
    for (const key of keys) {
      if (stretchSeen.get(key).trips < 10) continue;
      const med = smooth(medians.get(key));
      const top = Math.max(...med.filter(Number.isFinite));
      if (Number.isFinite(top)) tops.push(top);
    }
    const top = tops.length ? median(tops) : 26;
    const accel = [];
    const brake = [];
    for (const key of keys) {
      const stretch = stretchSeen.get(key);
      if (stretch.trips < 10) continue;
      const med = smooth(medians.get(key));
      const from = stopOf(stretch.from, line);
      const to = stretch.length + stopOf(stretch.to, line);
      med.forEach((v, index) => {
        if (!Number.isFinite(v) || v > 0.85 * top || v < 1) return;
        const u = -BEFORE + (index + 0.5) * BIN;
        const out = u - from;
        const left = to - u;
        if (out >= 40 && out <= 600 && out < left) accel.push((v * v) / (2 * out));
        if (left >= 40 && left <= 600 && left < out) brake.push((v * v) / (2 * left));
      });
    }
    lines[line] = {
      accel: round(accel.length >= 20 ? median(accel) : 0.45, 3),
      brake: round(brake.length >= 20 ? median(brake) : 0.6, 3),
      top: round(top, 1),
      stop: round(lineDefaults.get(line) ?? -50, 0),
      stretches: keys.length,
    };
  }

  // The speeds, leaning on the simple shape where few trips were seen (empirical Bayes: n / (n + LEAN) on the data).
  const stretches = {};
  for (const [key, stretch] of stretchSeen) {
    if (stretch.trips < 3) continue;
    const rates = lines[stretch.line];
    const from = stopOf(stretch.from, stretch.line);
    const to = stretch.length + stopOf(stretch.to, stretch.line);
    const med = smooth(medians.get(key));
    const v = med.map((value, index) => {
      const u = -BEFORE + (index + 0.5) * BIN;
      const shape = Math.min(rates.top, Math.sqrt(2 * rates.accel * Math.max(u - from, 0)), Math.sqrt(2 * rates.brake * Math.max(to - u, 0)));
      const n = stretch.bins[index].length;
      const speed = Number.isFinite(value) ? (n * value + LEAN * shape) / (n + LEAN) : shape;
      return Math.round(speed * 10);
    });
    stretches[key] = [stretch.trips, v];
  }

  const tables = {
    version: 1,
    trained: {
      from: Number.isFinite(first) ? new Date(first * 1000).toISOString().slice(0, 16) : null,
      to: Number.isFinite(last) ? new Date(last * 1000).toISOString().slice(0, 16) : null,
      trips: tripCount,
      stands: standCount,
    },
    bin: BIN,
    before: BEFORE,
    lines,
    stops,
    stretches,
  };
  const text = JSON.stringify(tables);
  writeFileSync(values.out ?? "speed-profile.json", text);
  console.log(`${tripCount} trips, ${standCount} stands: ${Object.keys(stops).length} stopping points, ` +
    `${Object.keys(stretches).length} stretches, ${(text.length / 1024).toFixed(0)} KB -> ${values.out}`);
  for (const [line, rates] of Object.entries(lines)) console.log(`${line}: ${JSON.stringify(rates)}`);
}

/** Smoothed a little: each value with its neighbours, 1-2-1 (gaps left as they are). */
function smooth(values) {
  return values.map((v, i) => {
    if (!Number.isFinite(v)) return v;
    let sum = 2 * v;
    let weight = 2;
    for (const j of [i - 1, i + 1]) {
      if (Number.isFinite(values[j])) {
        sum += values[j];
        weight++;
      }
    }
    return sum / weight;
  });
}

function round(value, places = 1) {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

if (command === "trips") trips();
else if (command === "build") build();
else {
  console.error("usage: node tools/profile_train.mjs trips|build --out FILE INPUT ...");
  process.exit(1);
}
