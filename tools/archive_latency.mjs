#!/usr/bin/env node
// How late GO's GPS reports reach us, and whether that can be predicted. Reads the
// watcher's hourly R2 files (oldest first) and, for every new fix of a train in
// GO's vehicle positions, notes:
//   delay  how old the fix was when the watcher first had it: the `t` of its line
//          less the fix's own timestamp. The watcher looks every 5 seconds, so up
//          to 5 s of this is the watcher's own wait; split at the feed's header
//          timestamp into GO's part (fix to feed) and the rest (feed to watcher);
//   gap    the time since the same train's fix before it;
//   age    how old the newest fix the watcher had was, second by second (what
//          the drawing has to bridge), weighted by time.
// Leaves out each train's first fix in view (how long it sat before is unknown),
// fixes after a gap of more than 10 minutes, and fixes first seen right after the
// watcher itself missed looks (their delay would be the watcher's, not GO's).
//
// Then: the spread (mean, standard deviation, quantiles, 95% intervals for the
// mean and the standard deviation, both plain and by resampling whole hours and
// whole days, since nearby fixes are alike, and the range 95% of single fixes
// fall in); how much of the variance each grouping explains; correlations with
// the train's earlier fixes and the feed's state a look before; and how well
// simple predictors learned on the earlier days do on the last ones.
//
// Usage: node tools/archive_latency.mjs [--test-days 2] --out latency.json hours/*.ndjson.gz

import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { out: { type: "string", default: "latency.json" }, "test-days": { type: "string", default: "2" } },
});

const TRIP = /^(\d{8})-([A-Z]{2})-([A-Za-z0-9]{1,12})$/;
const UNION = [43.6453, -79.3806];
const metres = (a, b) => {
  const p = Math.PI / 180, dlat = (b[0] - a[0]) * p, dlon = (b[1] - a[1]) * p;
  const x = Math.sin(dlat / 2) ** 2 + Math.cos(a[0] * p) * Math.cos(b[0] * p) * Math.sin(dlon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(x));
};
// Toronto is five hours behind UTC from November to March.
const local = (t) => new Date((t - 5 * 3600) * 1000);
const EWMA = 0.3; // weight of the newest fix in a train's running averages

// One entry per fix, in columns.
const CAP = 4_000_000;
const f32 = () => new Float32Array(CAP).fill(NaN);
const i32 = () => new Int32Array(CAP);
const C = {
  delay: f32(), proc: f32(), hdr: f32(), gap: f32(), prev: f32(), prevGap: f32(),
  ewma: f32(), gapEwma: f32(), lookPrev: f32(), speed: f32(),
};
const K = { line: i32(), veh: i32(), run: i32(), tno: i32(), hour: i32(), hourKey: i32(), day: i32(), flags: new Uint8Array(CAP) };
const dict = { line: new Map(), veh: new Map(), run: new Map(), tno: new Map(), day: new Map() };
const code = (name, value) => {
  const d = dict[name];
  let c = d.get(value);
  if (c === undefined) d.set(value, (c = d.size));
  return c;
};
let n = 0;
const left = { first: 0, longGap: 0, watcherAway: 0, full: 0 };

// The newest fix's age, second by second, for every train (1-second bins).
const AGE_BINS = 1200;
const ageTime = new Float64Array(AGE_BINS + 1);
// And by day and by hour of the day: [seconds, of them 15+ s old, 20+, 30+, the integral of age].
const ageBy = { day: new Map(), hour: new Map(), clock: new Map() };
function addAge(a0, a1, keys) {
  if (!(a1 > a0)) return;
  for (const [kind, key] of keys) {
    let e = ageBy[kind].get(key);
    if (!e) ageBy[kind].set(key, (e = [0, 0, 0, 0, 0]));
    e[0] += a1 - a0;
    [15, 20, 30].forEach((over, j) => { e[j + 1] += Math.max(0, a1 - Math.max(a0, over)); });
    e[4] += (a1 * a1 - a0 * a0) / 2;
  }
  for (let b = Math.max(0, Math.floor(a0)); b <= Math.min(AGE_BINS, Math.floor(a1)); b++) {
    const lo = Math.max(a0, b), hi = b === AGE_BINS ? a1 : Math.min(a1, b + 1);
    if (hi > lo) ageTime[b] += hi - lo;
  }
}

const median = (xs) => {
  const s = Float64Array.from(xs).sort();
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const last = new Map(); // trip id -> { f, t, delay, gap, ewma, gapEwma, lat, lon }
let look = { t: null, ts: null, delays: [], away: false };
let lookPrevMedian = NaN;
const spacing = [];
let looks = 0, failed = 0;

for (const path of positionals) {
  const bytes = readFileSync(path);
  const text = (bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes).toString("utf8");
  for (const row of text.split("\n")) {
    const tick = row.startsWith('{"k":"tick"');
    if (!tick && !row.startsWith('{"k":"v",')) continue;
    let line;
    try { line = JSON.parse(row); } catch { continue; }
    if (tick) {
      if (look.delays.length) lookPrevMedian = median(look.delays);
      const since = look.t == null ? null : line.t - look.t;
      if (since != null && since < 600) spacing.push(since);
      looks++;
      if (!line.v?.ok) failed++;
      const ts = Number(line.v?.ts);
      look = { t: line.t, ts: line.v?.ok && Number.isFinite(ts) && ts > 0 ? ts : null, delays: [], away: since == null || since > 12 };
      continue;
    }
    const v = line.e?.vehicle;
    const id = String(v?.trip?.trip_id ?? "");
    const m = TRIP.exec(id);
    const f = Number(v?.timestamp), lat = Number(v?.position?.latitude), lon = Number(v?.position?.longitude);
    if (!m || !Number.isFinite(f) || f <= 0 || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const before = last.get(id);
    if (before && f <= before.f) continue; // the same fix again (each hour starts with all of them), or an older one
    const t = line.t;
    const gap = before ? f - before.f : NaN;
    // The watcher's own absence makes the delay its own: keep the fix as the
    // train's latest, but not its delay.
    const delay = look.away ? NaN : t - f;
    const fresh = !before || gap > 600;
    const ewma = Number.isFinite(delay) ? (fresh || !Number.isFinite(before.ewma) ? delay : EWMA * delay + (1 - EWMA) * before.ewma) : fresh ? NaN : before.ewma;
    const gapEwma = fresh ? NaN : Number.isFinite(before.gapEwma) ? EWMA * gap + (1 - EWMA) * before.gapEwma : gap;
    last.set(id, { f, t, delay, gap: fresh ? NaN : gap, ewma, gapEwma, lat, lon });
    if (!before) { left.first++; continue; }
    if (gap > 600) { left.longGap++; continue; }
    if (look.away) { left.watcherAway++; continue; }
    if (n >= CAP) { left.full++; continue; }
    const date = local(t);
    const dayName = date.toISOString().slice(0, 10);
    if (Number.isFinite(before.delay)) addAge(before.delay, t - before.f, [["day", dayName], ["hour", date.getUTCHours()], ["clock", Math.floor(t / 3600)]]);
    const speed = metres([before.lat, before.lon], [lat, lon]) / gap;
    C.delay[n] = delay;
    C.proc[n] = look.ts != null ? look.ts - f : NaN;
    C.hdr[n] = look.ts != null ? t - look.ts : NaN;
    C.gap[n] = gap;
    C.prev[n] = before.delay;
    C.prevGap[n] = before.gap;
    C.ewma[n] = before.ewma;
    C.gapEwma[n] = before.gapEwma;
    C.lookPrev[n] = lookPrevMedian;
    C.speed[n] = speed;
    K.line[n] = code("line", m[2]);
    K.veh[n] = code("veh", String(v?.vehicle?.label ?? v?.vehicle?.id ?? "?"));
    K.run[n] = code("run", id);
    K.tno[n] = code("tno", `${m[2]}-${m[3]}`);
    K.hour[n] = date.getUTCHours();
    K.hourKey[n] = Math.floor(t / 3600);
    K.day[n] = code("day", dayName);
    K.flags[n] = (date.getUTCDay() === 0 || date.getUTCDay() === 6 ? 1 : 0) | (metres(UNION, [lat, lon]) < 2000 ? 2 : 0) | (speed >= 2 ? 4 : 0);
    look.delays.push(delay);
    n++;
  }
}
if (!n) {
  console.error("No fixes found");
  process.exit(1);
}

const round = (x, d = 2) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null);
const idx = Array.from({ length: n }, (_, i) => i);
const lcg = (seed) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;

/** Mean, standard deviation, quantiles and plain intervals of column `a` over the fixes `which`. */
function spread(a, which = idx) {
  const xs = [];
  for (const i of which) if (Number.isFinite(a[i])) xs.push(a[i]);
  const k = xs.length;
  if (k < 2) return null;
  let s = 0;
  for (const x of xs) s += x;
  const mean = s / k;
  let ss = 0;
  for (const x of xs) ss += (x - mean) ** 2;
  const sd = Math.sqrt(ss / (k - 1));
  const sorted = Float64Array.from(xs).sort();
  const q = (p) => sorted[Math.min(k - 1, Math.floor(p * k))];
  return {
    n: k, mean: round(mean), sd: round(sd), min: round(sorted[0]), q025: round(q(0.025)), q10: round(q(0.1)), q25: round(q(0.25)),
    median: round(q(0.5)), q75: round(q(0.75)), q90: round(q(0.9)), q95: round(q(0.95)), q975: round(q(0.975)), q99: round(q(0.99)), max: round(sorted[k - 1]),
    // As if every fix were independent (they aren't: see the resampled ones).
    meanCI95: [round(mean - (1.96 * sd) / Math.sqrt(k), 3), round(mean + (1.96 * sd) / Math.sqrt(k), 3)],
    // Where 95% of single fixes fall.
    range95: [round(q(0.025)), round(q(0.975))],
  };
}

/** The mean's and standard deviation's 95% intervals, resampling whole blocks (hours or days) of fixes. */
function blockBootstrap(a, blockOf, which = idx, rounds = 2000) {
  const blocks = new Map();
  for (const i of which) {
    const x = a[i];
    if (!Number.isFinite(x)) continue;
    const key = blockOf(i);
    let b = blocks.get(key);
    if (!b) blocks.set(key, (b = [0, 0, 0]));
    b[0] += x; b[1] += x * x; b[2]++;
  }
  const list = [...blocks.values()];
  const rnd = lcg(7);
  const means = [], sds = [];
  for (let r = 0; r < rounds; r++) {
    let s = 0, ss = 0, c = 0;
    for (let j = 0; j < list.length; j++) {
      const b = list[Math.floor(rnd() * list.length)];
      s += b[0]; ss += b[1]; c += b[2];
    }
    const mean = s / c;
    means.push(mean);
    sds.push(Math.sqrt(Math.max(0, ss - c * mean * mean) / (c - 1)));
  }
  means.sort((x, y) => x - y);
  sds.sort((x, y) => x - y);
  const ci = (xs) => [round(xs[Math.floor(0.025 * rounds)], 3), round(xs[Math.floor(0.975 * rounds)], 3)];
  return { blocks: list.length, meanCI95: ci(means), sdCI95: ci(sds) };
}

/** Share of the variance of `a` that its group means explain (eta squared), over the fixes `which`. */
function explained(a, groupOf, which = idx) {
  const groups = new Map();
  let s = 0, ss = 0, k = 0;
  for (const i of which) {
    const x = a[i], g = groupOf(i);
    if (!Number.isFinite(x)) continue;
    let e = groups.get(g);
    if (!e) groups.set(g, (e = [0, 0]));
    e[0] += x; e[1]++;
    s += x; ss += x * x; k++;
  }
  const total = ss - (s * s) / k;
  let between = -(s * s) / k;
  for (const [sum, count] of groups.values()) between += (sum * sum) / count;
  return { groups: groups.size, eta2: round(between / total, 4) };
}

/** Correlation of two columns over the fixes `which`, with its 95% interval (Fisher's z, as if independent). */
function correlation(a, b, which = idx) {
  let k = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (const i of which) {
    const x = a[i], y = b[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    k++; sa += x; sb += y; saa += x * x; sbb += y * y; sab += x * y;
  }
  const r = (sab - (sa * sb) / k) / Math.sqrt((saa - (sa * sa) / k) * (sbb - (sb * sb) / k));
  const z = Math.atanh(r), se = 1 / Math.sqrt(k - 3);
  return { n: k, r: round(r, 4), ci95: [round(Math.tanh(z - 1.96 * se), 4), round(Math.tanh(z + 1.96 * se), 4)] };
}

/** Least squares on the fixes `which`: a function predicting `a` from the features `fs`. */
function fit(a, fs, which) {
  const p = fs.length + 1;
  const A = Array.from({ length: p }, () => new Float64Array(p)), y = new Float64Array(p);
  const x = new Float64Array(p);
  for (const i of which) {
    if (!Number.isFinite(a[i])) continue;
    x[0] = 1;
    let ok = true;
    for (let j = 0; j < fs.length; j++) { x[j + 1] = fs[j](i); if (!Number.isFinite(x[j + 1])) ok = false; }
    if (!ok) continue;
    for (let r = 0; r < p; r++) { y[r] += x[r] * a[i]; for (let c = 0; c < p; c++) A[r][c] += x[r] * x[c]; }
  }
  for (let r = 0; r < p; r++) A[r][r] += 1e-6;
  for (let c = 0; c < p; c++) { // Gauss-Jordan
    let best = c;
    for (let r = c + 1; r < p; r++) if (Math.abs(A[r][c]) > Math.abs(A[best][c])) best = r;
    [A[c], A[best]] = [A[best], A[c]];
    [y[c], y[best]] = [y[best], y[c]];
    for (let r = 0; r < p; r++) {
      if (r === c) continue;
      const k = A[r][c] / A[c][c];
      for (let j = c; j < p; j++) A[r][j] -= k * A[c][j];
      y[r] -= k * y[c];
    }
  }
  const w = Array.from({ length: p }, (_, r) => y[r] / A[r][r]);
  const predict = (i) => { let s = w[0]; for (let j = 0; j < fs.length; j++) s += w[j + 1] * fs[j](i); return s; };
  predict.weights = w.map((v) => round(v, 4));
  return predict;
}

/** Group means of `a` learned on the fixes `train` (the overall mean for groups with fewer than 20). */
function groupMeans(a, groupOf, train) {
  const sums = new Map();
  let s = 0, k = 0;
  for (const i of train) {
    if (!Number.isFinite(a[i])) continue;
    const g = groupOf(i);
    let e = sums.get(g);
    if (!e) sums.set(g, (e = [0, 0]));
    e[0] += a[i]; e[1]++;
    s += a[i]; k++;
  }
  const overall = s / k;
  return (i) => { const e = sums.get(groupOf(i)); return e && e[1] >= 20 ? e[0] / e[1] : overall; };
}

/**
 * How a predictor does on the fixes `test`: root mean square error, the share of
 * the variance it removes (R²) with a 95% interval from resampling whole hours,
 * and where 95% of its errors fall.
 */
function score(a, predict, test, rounds = 1000) {
  const blocks = new Map();
  const errors = [];
  for (const i of test) {
    const x = a[i], p = predict(i);
    if (!Number.isFinite(x) || !Number.isFinite(p)) continue;
    const e = x - p;
    let b = blocks.get(K.hourKey[i]);
    if (!b) blocks.set(K.hourKey[i], (b = [0, 0, 0, 0]));
    b[0]++; b[1] += e * e; b[2] += x; b[3] += x * x;
    errors.push(e);
  }
  const list = [...blocks.values()];
  const r2 = (bs) => {
    let k = 0, se = 0, s = 0, ss = 0;
    for (const b of bs) { k += b[0]; se += b[1]; s += b[2]; ss += b[3]; }
    return { k, rmse: Math.sqrt(se / k), r2: 1 - se / k / (ss / k - (s / k) ** 2) };
  };
  const whole = r2(list);
  const rnd = lcg(11), r2s = [];
  for (let r = 0; r < rounds; r++) r2s.push(r2(Array.from(list, () => list[Math.floor(rnd() * list.length)])).r2);
  r2s.sort((x, y) => x - y);
  errors.sort((x, y) => x - y);
  return {
    n: whole.k, rmse: round(whole.rmse), r2: round(whole.r2, 4),
    r2CI95: [round(r2s[Math.floor(0.025 * rounds)], 4), round(r2s[Math.floor(0.975 * rounds)], 4)],
    errors95: [round(errors[Math.floor(0.025 * errors.length)]), round(errors[Math.floor(0.975 * errors.length)])],
  };
}

const days = [...dict.day.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
const testDays = new Set(days.slice(-Number(values["test-days"])).map(([, c]) => c));
const train = idx.filter((i) => !testDays.has(K.day[i]));
// The test fixes every predictor can be tried on (each has a delay before it and a feed state).
const test = idx.filter((i) => testDays.has(K.day[i]) && Number.isFinite(C.prev[i]) && Number.isFinite(C.ewma[i]) && Number.isFinite(C.lookPrev[i]));

const flag = (bit) => (i) => (K.flags[i] >> bit) & 1;
const by = {
  line: (i) => K.line[i], "hour of day": (i) => K.hour[i], weekend: flag(0), "near Union": flag(1), moving: flag(2),
  vehicle: (i) => K.veh[i], "trip number": (i) => K.tno[i], "one run of a trip": (i) => K.run[i],
  day: (i) => K.day[i], "clock hour": (i) => K.hourKey[i],
};
const lineName = [...dict.line.keys()], dayName = [...dict.day.keys()];
function table(a, groupOf, label) {
  const groups = new Map();
  for (const i of idx) {
    const g = groupOf(i);
    let list = groups.get(g);
    if (!list) groups.set(g, (list = []));
    list.push(i);
  }
  const out = {};
  for (const [g, which] of [...groups.entries()].sort((x, y) => (label(x[0]) < label(y[0]) ? -1 : 1))) {
    const s = which.length >= 200 ? spread(a, which) : null;
    if (s) out[label(g)] = { n: s.n, mean: s.mean, sd: s.sd, median: s.median, q90: s.q90, meanCI95ByHour: blockBootstrap(a, (i) => K.hourKey[i], which, 500).meanCI95 };
  }
  return out;
}

/** The newest fix's age by group: its mean over time, and the share of time it was 15, 20 and 30+ s old. */
function ageTable(map, label) {
  const out = {};
  for (const [key, e] of [...map.entries()].sort((x, y) => (label(x[0]) < label(y[0]) ? -1 : 1))) {
    if (e[0] < 3600) continue;
    out[label(key)] = { hours: round(e[0] / 3600, 1), mean: round(e[4] / e[0]), over15: round(e[1] / e[0], 4), over20: round(e[2] / e[0], 4), over30: round(e[3] / e[0], 4) };
  }
  return out;
}

const D = C.delay, G = C.gap;
spacing.sort((x, y) => x - y);
const totalAge = ageTime.reduce((s, x) => s + x, 0);
const ageShare = (from) => round(ageTime.slice(from).reduce((s, x) => s + x, 0) / totalAge, 4);
const ageQuantile = (p) => { let s = 0; for (let b = 0; b <= AGE_BINS; b++) { s += ageTime[b]; if (s >= p * totalAge) return b; } return AGE_BINS; };
let ageMean = 0;
for (let b = 0; b <= AGE_BINS; b++) ageMean += (b + 0.5) * ageTime[b];
ageMean /= totalAge;

const result = {
  window: { from: dayName[0], to: dayName.at(-1), days: dayName.length, testDays: [...testDays].map((c) => dayName[c]) },
  fixes: n, trains: dict.run.size, vehicles: dict.veh.size, left,
  looks: { n: looks, vehicleFeedFailed: round(failed / looks, 4), spacingMedian: round(spacing[spacing.length >> 1]), spacing90: round(spacing[Math.floor(0.9 * spacing.length)]) },
  delay: { ...spread(D), byHour: blockBootstrap(D, (i) => K.hourKey[i]), byDay: blockBootstrap(D, (i) => K.day[i]) },
  goPart: spread(C.proc),
  feedToWatcher: spread(C.hdr),
  gap: { ...spread(G), byHour: blockBootstrap(G, (i) => K.hourKey[i]), byDay: blockBootstrap(G, (i) => K.day[i]) },
  age: {
    mean: round(ageMean), median: ageQuantile(0.5), q90: ageQuantile(0.9), q99: ageQuantile(0.99),
    shareOver: { 15: ageShare(15), 20: ageShare(20), 30: ageShare(30), 60: ageShare(60) },
  },
  explained: Object.fromEntries(Object.entries(by).map(([name, g]) => [name, explained(D, g)])),
  explainedGap: Object.fromEntries(Object.entries(by).map(([name, g]) => [name, explained(G, g)])),
  correlations: {
    "delay, and the train's delay before": correlation(D, C.prev),
    "delay, and the train's running average": correlation(D, C.ewma),
    "delay, and the feed's median delay a look before": correlation(D, C.lookPrev),
    "delay, and the gap before it": correlation(D, G),
    "delay, and speed": correlation(D, C.speed),
    "gap, and the train's gap before": correlation(G, C.prevGap),
    "gap, and the train's running average gap": correlation(G, C.gapEwma),
  },
  byLine: table(D, (i) => K.line[i], (g) => lineName[g]),
  byHourOfDay: table(D, (i) => K.hour[i], (g) => `${String(g).padStart(2, "0")}:00`),
  byDay: table(D, (i) => K.day[i], (g) => dayName[g]),
  byPlace: table(D, flag(1), (g) => (g ? "within 2 km of Union" : "elsewhere")),
  byMoving: table(D, flag(2), (g) => (g ? "moving" : "standing")),
  gapByMoving: table(G, flag(2), (g) => (g ? "moving" : "standing")),
  gapByLine: table(G, (i) => K.line[i], (g) => lineName[g]),
  gapByDay: table(G, (i) => K.day[i], (g) => dayName[g]),
  gapByHourOfDay: table(G, (i) => K.hour[i], (g) => `${String(g).padStart(2, "0")}:00`),
  ageByDay: ageTable(ageBy.day, (k) => k),
  ageByHourOfDay: ageTable(ageBy.hour, (k) => `${String(k).padStart(2, "0")}:00`),
};

// Predictors, learned on the earlier days and tried on the last ones.
const usable = (i) => Number.isFinite(C.prev[i]) && Number.isFinite(C.ewma[i]) && Number.isFinite(C.lookPrev[i]);
const trainUsable = train.filter(usable);
let trainSum = 0, trainCount = 0;
for (const i of train) if (Number.isFinite(D[i])) { trainSum += D[i]; trainCount++; }
const trainMean = trainSum / trainCount;
const lineMean = groupMeans(D, (i) => K.line[i], train), hourMean = groupMeans(D, (i) => K.hour[i], train);
const vehMean = groupMeans(D, (i) => K.veh[i], train), tnoMean = groupMeans(D, (i) => K.tno[i], train);
const prevFit = fit(D, [(i) => C.prev[i]], trainUsable);
const ewmaFit = fit(D, [(i) => C.ewma[i]], trainUsable);
const lookFit = fit(D, [(i) => C.lookPrev[i]], trainUsable);
const allFit = fit(D, [(i) => C.ewma[i], (i) => C.prev[i], (i) => C.lookPrev[i], vehMean, hourMean, lineMean, tnoMean], trainUsable);
result.predictors = {
  "the earlier days' mean": score(D, () => trainMean, test),
  "by line": score(D, lineMean, test),
  "by hour of day": score(D, hourMean, test),
  "by vehicle": score(D, vehMean, test),
  "by trip number": score(D, tnoMean, test),
  "the train's delay before": { ...score(D, prevFit, test), weights: prevFit.weights },
  "the train's running average": { ...score(D, ewmaFit, test), weights: ewmaFit.weights },
  "the feed's median a look before": { ...score(D, lookFit, test), weights: lookFit.weights },
  "all of those together": { ...score(D, allFit, test), weights: allFit.weights },
};

// The gap to a train's next fix.
const testGap = idx.filter((i) => testDays.has(K.day[i]) && Number.isFinite(C.prevGap[i]) && Number.isFinite(C.gapEwma[i]));
const trainGap = train.filter((i) => Number.isFinite(C.prevGap[i]) && Number.isFinite(C.gapEwma[i]));
let gapSum = 0;
for (const i of train) gapSum += G[i];
const gapMean = gapSum / train.length;
const gapLine = groupMeans(G, (i) => K.line[i], train), gapVeh = groupMeans(G, (i) => K.veh[i], train);
const gapPrevFit = fit(G, [(i) => C.prevGap[i]], trainGap), gapEwmaFit = fit(G, [(i) => C.gapEwma[i]], trainGap);
const gapAllFit = fit(G, [(i) => C.gapEwma[i], (i) => C.prevGap[i], gapLine, gapVeh, (i) => (K.flags[i] >> 2) & 1], trainGap);
result.gapPredictors = {
  "the earlier days' mean": score(G, () => gapMean, testGap),
  "by line": score(G, gapLine, testGap),
  "by vehicle": score(G, gapVeh, testGap),
  "the gap before it": { ...score(G, gapPrevFit, testGap), weights: gapPrevFit.weights },
  "the train's running average gap": { ...score(G, gapEwmaFit, testGap), weights: gapEwmaFit.weights },
  "all of those together": { ...score(G, gapAllFit, testGap), weights: gapAllFit.weights },
};
const longAfter = (long) => {
  let k = 0, next = 0;
  for (const i of idx) {
    if (!Number.isFinite(C.prevGap[i]) || (C.prevGap[i] > 20) !== long) continue;
    k++;
    if (G[i] > 20) next++;
  }
  return { n: k, nextOver20: round(next / k, 4) };
};
result.longGaps = { "after a gap of 20 s or less": longAfter(false), "after a gap over 20 s": longAfter(true) };

// Once the newest fix is `a` seconds old, how much longer until a newer one? The
// previous fix was replaced at age delay + gap of the next one.
result.wait = {};
for (const a of [10, 15, 20, 30, 45, 60, 90]) {
  const rest = [];
  for (const i of idx) {
    const replacedAt = D[i] + G[i];
    if (Number.isFinite(C.prev[i]) && C.prev[i] <= a && replacedAt > a) rest.push(replacedAt - a);
  }
  if (rest.length < 50) continue;
  rest.sort((x, y) => x - y);
  const mean = rest.reduce((s, x) => s + x, 0) / rest.length;
  result.wait[a] = {
    n: rest.length, mean: round(mean), median: round(rest[rest.length >> 1]), q90: round(rest[Math.floor(0.9 * rest.length)]),
    within10: round(rest.filter((x) => x <= 10).length / rest.length, 4),
  };
}

// For the report's charts: distributions, means by a predictor's value, the best
// predictor's calibration and errors, how fast a train's delays forget, and the
// archive hour by hour.
function histogram(a, which, from, to, width) {
  const bins = Math.round((to - from) / width);
  const counts = new Array(bins).fill(0);
  let below = 0, above = 0;
  for (const i of which) {
    const x = a[i];
    if (!Number.isFinite(x)) continue;
    if (x < from) below++;
    else if (x >= to) above++;
    else counts[Math.floor((x - from) / width)]++;
  }
  return { from, to, width, below, above, counts };
}
/** The mean of `a` (with its standard deviation and count) in bins of `b`, `edges` ascending. */
function conditional(a, b, which, edges) {
  const bins = edges.slice(0, -1).map((from, j) => ({ from, to: edges[j + 1], n: 0, sum: 0, squares: 0, at: 0, over20: 0 }));
  for (const i of which) {
    const x = a[i], y = b[i];
    if (!Number.isFinite(x) || !Number.isFinite(y) || y < edges[0] || y >= edges[edges.length - 1]) continue;
    let j = 0;
    while (edges[j + 1] <= y) j++;
    const bin = bins[j];
    bin.n++; bin.sum += x; bin.squares += x * x; bin.at += y;
    if (x > 20) bin.over20++;
  }
  return bins.filter((bin) => bin.n >= 30).map((bin) => {
    const mean = bin.sum / bin.n;
    return { from: bin.from, to: bin.to, n: bin.n, at: round(bin.at / bin.n), mean: round(mean, 3),
      sd: round(Math.sqrt(Math.max(0, bin.squares / bin.n - mean * mean)), 3), over20: round(bin.over20 / bin.n, 4) };
  });
}
/** Correlation of a column with itself `lag` fixes earlier on the same run of a train. */
const runs = new Map();
for (const i of idx) {
  let list = runs.get(K.run[i]);
  if (!list) runs.set(K.run[i], (list = []));
  list.push(i);
}
function autocorrelation(a, lags) {
  return lags.map((lag) => {
    let k = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    for (const list of runs.values()) {
      for (let j = lag; j < list.length; j++) {
        const x = a[list[j - lag]], y = a[list[j]];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        k++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
      }
    }
    const r = (sxy - (sx * sy) / k) / Math.sqrt((sxx - (sx * sx) / k) * (syy - (sy * sy) / k));
    return { lag, n: k, r: round(r, 4) };
  });
}
const ones = (from, to, step) => Array.from({ length: Math.round((to - from) / step) + 1 }, (_, j) => round(from + j * step, 2));
const testPredicted = test.map((i) => [i, allFit(i)]).filter(([, p]) => Number.isFinite(p)).sort((x, y) => x[1] - y[1]);
const calibration = [];
for (let q = 0; q < 10; q++) {
  const part = testPredicted.slice(Math.floor((q * testPredicted.length) / 10), Math.floor(((q + 1) * testPredicted.length) / 10));
  calibration.push({ decile: q + 1, n: part.length, predicted: round(part.reduce((s, [, p]) => s + p, 0) / part.length),
    actual: round(part.reduce((s, [i]) => s + D[i], 0) / part.length) });
}
const residual = (predict) => {
  const errors = new Float32Array(test.length);
  test.forEach((i, j) => { errors[j] = D[i] - predict(i); });
  return histogram(errors, Array.from(errors.keys()), -12, 18, 0.5);
};
const clock = new Map();
for (const i of idx) {
  let e = clock.get(K.hourKey[i]);
  if (!e) clock.set(K.hourKey[i], (e = [0, 0, 0, 0]));
  if (Number.isFinite(D[i])) { e[0]++; e[1] += D[i]; }
  if (Number.isFinite(G[i])) { e[2]++; e[3] += G[i]; }
}
result.plots = {
  delayHist: histogram(D, idx, -2, 40, 0.5),
  goPartHist: histogram(C.proc, idx, -2, 20, 0.5),
  feedHist: histogram(C.hdr, idx, -2, 30, 0.5),
  gapHist: histogram(G, idx, 0, 90, 1),
  // Train-hours the newest fix spent at each age (1-second bins), up to 120 s, and what's older.
  ageHours: Array.from(ageTime.slice(0, 120), (x) => round(x / 3600, 3)),
  ageHoursOver120: round(ageTime.slice(120).reduce((s, x) => s + x, 0) / 3600, 3),
  delayGivenPrevious: conditional(D, C.prev, idx, [...ones(0, 30, 1), 40, 60, 120]),
  delayGivenFeed: conditional(D, C.lookPrev, idx, [...ones(0, 20, 0.5), 30, 60]),
  gapGivenPreviousGap: conditional(G, C.prevGap, idx, [0, 3, 6, 8, 9, 11, 13, 14, 16, 18, 21, 25, 31, 46, 61, 121, 601]),
  prediction: { weightsPrevious: prevFit.weights, weightsAll: allFit.weights, trainMean: round(trainMean, 3) },
  calibration,
  residualsMean: residual(() => trainMean),
  residualsBest: residual(allFit),
  autocorrelationDelay: autocorrelation(D, [1, 2, 3, 4, 5, 6, 8, 10, 15, 20]),
  autocorrelationGap: autocorrelation(G, [1, 2, 3, 4, 5, 6, 8, 10, 15, 20]),
  byClockHour: [...clock.entries()].sort((x, y) => x[0] - y[0]).filter(([, e]) => e[0] >= 100)
    .map(([hour, e]) => ({ hour, n: e[0], delay: round(e[1] / e[0], 3), gap: round(e[3] / Math.max(e[2], 1), 3) })),
  ageByClockHour: [...ageBy.clock.entries()].sort((x, y) => x[0] - y[0]).filter(([, e]) => e[0] >= 1800)
    .map(([hour, e]) => ({ hour, hours: round(e[0] / 3600, 2), mean: round(e[4] / e[0]), over20: round(e[2] / e[0], 4) })),
};

writeFileSync(values.out, JSON.stringify(result, null, 1));

const show = (label, s) => s && console.log(
  `${label}: n ${s.n}, mean ${s.mean} s, sd ${s.sd} s, median ${s.median}, 90% ${s.q90}, 99% ${s.q99}, ` +
  `95% of fixes in [${s.range95.join(", ")}], mean's 95% CI as if independent ${s.meanCI95.join(" to ")}`);
const w = result.window;
console.log(`${n} fixes, ${result.trains} runs of trains, ${result.vehicles} vehicles, ${w.from} to ${w.to} (Toronto); predictors tried on ${w.testDays.join(", ")}`);
console.log(`Left out: ${JSON.stringify(left)}; looks ${JSON.stringify(result.looks)}`);
show("Delay (fix to watcher)", result.delay);
console.log(`  by whole hours (${result.delay.byHour.blocks}): mean ${result.delay.byHour.meanCI95.join(" to ")}, sd ${result.delay.byHour.sdCI95.join(" to ")}`);
console.log(`  by whole days (${result.delay.byDay.blocks}): mean ${result.delay.byDay.meanCI95.join(" to ")}, sd ${result.delay.byDay.sdCI95.join(" to ")}`);
show("GO's part (fix to feed)", result.goPart);
show("Feed to watcher", result.feedToWatcher);
show("Gap between a train's fixes", result.gap);
console.log(`  by whole hours: mean ${result.gap.byHour.meanCI95.join(" to ")}, sd ${result.gap.byHour.sdCI95.join(" to ")}; by whole days: mean ${result.gap.byDay.meanCI95.join(" to ")}`);
console.log("Age of the newest fix, by time:", JSON.stringify(result.age));
console.log("Delay variance explained (eta squared):", JSON.stringify(result.explained));
console.log("Gap variance explained (eta squared):", JSON.stringify(result.explainedGap));
for (const [name, c] of Object.entries(result.correlations)) console.log(`  r(${name}) = ${c.r} [${c.ci95.join(", ")}], n ${c.n}`);
console.log("Delay predictors on the last days:");
for (const [name, s] of Object.entries(result.predictors)) console.log(`  ${name}: rmse ${s.rmse} s, R² ${s.r2} [${s.r2CI95.join(", ")}], 95% of errors in [${s.errors95.join(", ")}]${s.weights ? `, weights ${s.weights.join(" ")}` : ""}`);
console.log("Gap predictors on the last days:");
for (const [name, s] of Object.entries(result.gapPredictors)) console.log(`  ${name}: rmse ${s.rmse} s, R² ${s.r2} [${s.r2CI95.join(", ")}]${s.weights ? `, weights ${s.weights.join(" ")}` : ""}`);
console.log("Long gaps:", JSON.stringify(result.longGaps));
console.log("Wait for a newer fix, by the newest one's age:", JSON.stringify(result.wait));
console.log("By line:", JSON.stringify(result.byLine));
console.log("By hour of day:", JSON.stringify(result.byHourOfDay));
console.log("By day:", JSON.stringify(result.byDay));
console.log("By place:", JSON.stringify(result.byPlace), "By moving:", JSON.stringify(result.byMoving), "Gap by moving:", JSON.stringify(result.gapByMoving));
console.log("Gap by line:", JSON.stringify(result.gapByLine));
console.log("Gap by day:", JSON.stringify(result.gapByDay));
console.log("Gap by hour of day:", JSON.stringify(result.gapByHourOfDay));
console.log("Age by day:", JSON.stringify(result.ageByDay));
console.log("Age by hour of day:", JSON.stringify(result.ageByHourOfDay));
