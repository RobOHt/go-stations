// Tests for the speed profile (src/profile.js), its place in the scoreboard
// (src/watch.js), and the learning of its tables (tools/profile_train.mjs).
// Made-up trains throughout. Run with: node --test worker/test/*.test.js
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

// "cloudflare:workers" is only there on Cloudflare: a stand-in DurableObject.
const stub = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
register("data:text/javascript," + encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") {
      return { url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(stub)}), shortCircuit: true };
    }
    return next(specifier, context);
  }`));
const { Run, Path, point } = await import("../src/track.js");
const { slopes } = await import("../src/replay.js");
const { SpeedProfile, wayAt, rolledAt, leanAt, HORIZON, STEP } = await import("../src/profile.js");
const { Scoreboard, PROFILE, profileOptions } = await import("../src/watch.js");
const { network } = await import("../src/watcher.js");

// --- A made-up line: due east from AA through BB to CC, 0.05° of longitude apart ---

const codes = ["AA", "BB", "CC"];
const west = -79.60;
const apart = 0.05;
const latitude = 43.60;
const line = new Run(codes, (a, b) => new Path([
  point(latitude, west + apart * codes.indexOf(a)),
  point(latitude, west + apart * codes.indexOf(b)),
]));
const hop = line.starts[1];
const perDegree = point(latitude, west + 1).x - point(latitude, west).x;

/** Tables: trains stand 80 m short of BB going east (150 m for 6 coaches), and run at most 25 m/s. */
const tables = {
  bin: 25,
  before: 300,
  lines: { LW: { accel: 0.5, brake: 0.6, top: 25, stop: -40 } },
  stops: { "LW|BB|+": [-80, 40, { 6: -150 }], "LW|AA|+": [-60, 40] },
  stretches: {},
};
const profile = new SpeedProfile(tables);

/** A train's reports along the line as samples: `at(t)` metres at each of `times`. */
const samplesOf = (at, times) => {
  const samples = times.map((time) => ({ time, distance: at(time) }));
  for (let i = 1; i < samples.length; i++) samples[i].distance = Math.max(samples[i].distance, samples[i - 1].distance);
  return samples;
};
const range = (from, to, step) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step);

test("the speed profile: stops where the tables say, going that way, by train length", () => {
  assert.equal(wayAt(line, 1), "+", "east along the made-up line");
  const plan = profile.plan(line, "LW", 12);
  assert.equal(plan.stops[1], hop - 80);
  assert.equal(profile.plan(line, "LW", 6).stops[1], hop - 150);
  // CC was never seen: the line's own stopping point.
  assert.equal(plan.stops[2], line.starts[2] - 40);
  assert.equal(profile.plan(line, "LW", 12), plan, "cached per run and train length");
});

test("the speed profile: rolled on, a train never passes the stop, never goes back, and stops after 40 s", () => {
  const plan = profile.plan(line, "LW", 12);
  // 20 m/s, its last report 420 m short of where trains stand at BB.
  const at = (t) => plan.stops[1] - 420 - 20 * (40 - t);
  const samples = samplesOf(at, range(0, 40, 10));
  const start = plan.start(samples, slopes(samples), true);
  assert.equal(start.next, 1);
  // Slower than the usual 25 m/s, so its pace is under 1; and no faster than it can still stop from.
  assert.ok(start.pace < 1, `pace ${start.pace}`);
  assert.ok(start.moving && Math.abs(start.v - start.pace * Math.sqrt(2 * 0.6 * 420)) < 0.5, `speed at the report ${start.v}`);
  const path = plan.roll(start);
  assert.equal(path.length, Math.round(HORIZON / STEP) + 1);
  for (let i = 1; i < path.length; i++) assert.ok(path[i] >= path[i - 1], "never back");
  assert.ok(Math.max(...path) <= plan.stops[1] + 1e-9, "never past where trains stand");
  assert.ok(plan.stops[1] - path[path.length - 1] < 5, "stopped at it");
  assert.equal(rolledAt(path, 1000), path[path.length - 1], "held past 40 s");
});

test("the speed profile: a standing train stays where it is", () => {
  const plan = profile.plan(line, "LW", 12);
  const samples = samplesOf(() => hop - 80, range(0, 60, 10));
  const start = plan.start(samples, slopes(samples), false);
  assert.equal(start.moving, false);
  assert.ok(plan.roll(start).every((s) => s === hop - 80));
});

test("the speed profile: just set off, it goes the usual speed that far out, not a crawl", () => {
  const plan = profile.plan(line, "LW", 12);
  const stand = hop - 80;
  // Stood at BB for a minute, then off at 0.5 m/s²: 64 m out 16 s later.
  const at = (t) => (t <= 60 ? stand : stand + 0.25 * (t - 60) ** 2);
  const samples = samplesOf(at, [0, 10, 20, 30, 40, 50, 60, 66, 76]);
  const start = plan.start(samples, slopes(samples), true);
  assert.equal(start.next, 2, "heading for CC");
  assert.ok(start.setOff);
  // The simple shape 64 m out at 0.5 m/s²: 8 m/s; between its last two reports it averaged 5.
  assert.ok(Math.abs(start.v - Math.sqrt(2 * 0.5 * 64)) < 0.5, `speed ${start.v}`);
  // Its only moving stretch is the one it set off in: nothing yet to tell its pace by.
  assert.equal(plan.start(samples, slopes(samples), true, { setPace: 100 }).pace, 1);
});

test("the speed profile: just set off slower or faster than usual, it's rolled on at its pace since", () => {
  const plan = profile.plan(line, "LW", 12);
  const stand = hop - 80;
  const departing = (rate) => {
    // Stood at BB for a minute, then off at `rate` (the usual: the line's 0.5 m/s²); reports every 10 s.
    const at = (t) => (t <= 60 ? stand : stand + (rate / 2) * (t - 60) ** 2);
    const samples = samplesOf(at, [0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
    const usual = plan.start(samples, slopes(samples), true);
    const start = plan.start(samples, slopes(samples), true, { setPace: 100 });
    assert.ok(start.setOff && usual.setOff);
    const path = plan.roll(start);
    // How far off it is 15 s on, and how far off at the usual speeds.
    return { pace: start.pace, off: rolledAt(path, 15) - at(105), usualOff: rolledAt(plan.roll(usual), 15) - at(105) };
  };
  const slow = departing(0.35);
  assert.ok(slow.pace < 0.95, `pace ${slow.pace}`);
  assert.ok(slow.usualOff > 25, `ahead at the usual speeds: ${slow.usualOff}`);
  assert.ok(slow.off > 0 && slow.off < slow.usualOff - 10, `ahead by ${slow.off} at its pace`);
  const fast = departing(0.65);
  assert.ok(fast.pace > 1.05, `pace ${fast.pace}`);
  assert.ok(fast.off > fast.usualOff, `behind by ${-fast.off} at its pace, ${-fast.usualOff} at the usual`);
  assert.ok(Math.abs(departing(0.5).pace - 1) < 0.05, "at the usual rate, about the usual pace");
});

test("the speed profile: a train running 10% fast is rolled on faster", () => {
  const plan = profile.plan(line, "LW", 12);
  // Mid-stretch between AA and BB, where the usual speed is the top: 25 m/s, and this one does 27.5.
  const at = (t) => 600 + 27.5 * t;
  const samples = samplesOf(at, range(0, 60, 10));
  const pace = plan.pace(samples);
  assert.ok(pace > 1.04 && pace < 1.1, `pace ${pace}`);
  const slow = plan.pace(samplesOf((t) => 600 + 20 * t, range(0, 60, 10)));
  assert.ok(slow < 0.95, `pace ${slow}`);
});

test("the speed profile: a lean that depends on speed leans where trains are slow, not where they're fast", () => {
  // Without a range it's flat, as the app's PROFILE is.
  assert.equal(leanAt(5, PROFILE), 0.97);
  assert.equal(leanAt(30, PROFILE), 0.97);
  const shape = profileOptions("profile:leanfrom=40+leanto=80+leanhigh=1");
  assert.ok(Math.abs(shape.leanFrom - 40 / 3.6) < 1e-9 && Math.abs(shape.leanTo - 80 / 3.6) < 1e-9 && shape.leanHigh === 1);
  assert.equal(profileOptions("profile:leanfrom=x"), null, "a bad number is no model");
  assert.equal(leanAt(30 / 3.6, shape), 0.97);
  assert.ok(Math.abs(leanAt(60 / 3.6, shape) - 0.985) < 1e-9, "halfway, half the lean");
  assert.equal(leanAt(100 / 3.6, shape), 1);
  // Mid-stretch at the usual top speed, 25 m/s (90 km/h): rolled on further without the lean there, as far
  // as with no lean at all; and the same as the flat lean where the usual speed is slow, setting off.
  const plan = profile.plan(line, "LW", 12);
  const samples = samplesOf((t) => 600 + 25 * t, range(0, 60, 10));
  const roll = (options) => plan.roll(plan.start(samples, slopes(samples), true, options));
  const flat = roll(PROFILE);
  const shaped = roll(shape);
  const none = roll({ ...PROFILE, lean: 1 });
  const end = flat.length - 1;
  assert.ok(shaped[end] > flat[end] + 10, `shaped ${shaped[end]} against flat ${flat[end]}`);
  assert.ok(Math.abs(shaped[end] - none[end]) < 1e-6, "no lean at all at speed");
  for (let i = 1; i < shaped.length; i++) assert.ok(shaped[i] >= shaped[i - 1], "never back");
  assert.ok(Math.max(...shaped) <= plan.stops[1] + 1e-9, "never past where trains stand");
});

// --- In the scoreboard ---------------------------------------------------------------

/** A made-up train `at(t)` metres along the line, its reports every 10 s, seen 5 s later. */
function scoreRun({ at, seconds, models = ["from_fix", "dr_stops", "profile"], start = 1_800_000_000 }) {
  const scored = [];
  const board = new Scoreboard({ startedAt: start, warmUp: 0, observer: (row) => scored.push(row), models, profile });
  const runOf = (train) => ({ key: `20270115|${train.trip}`, day: "20270115", line: "LW", run: line, codes });
  for (let now = start; now <= start + seconds; now += 5) {
    const time = Math.floor((now - 5 - start) / 10) * 10 + start;
    if (time < start) continue;
    const metres = at(time - start);
    const train = { trip: "42", line: "LW", lat: latitude, lon: west + metres / perDegree, time, status: "to", stop: "BB", cars: 12 };
    board.look({ trains: [train] }, now, runOf);
  }
  for (const train of board.trains.values()) {
    train.score(Infinity, true);
    board.collect(train, true, start + seconds);
  }
  return { scored, points: board.points() };
}

test("the scoreboard: braking to stand 80 m short of BB's spot, dead reckoning runs on and the speed profile doesn't", () => {
  const v = 25;
  const a = 0.6;
  const stopAt = hop - 80;
  const brakeFrom = stopAt - (v * v) / (2 * a);
  const at = (t) => {
    const d = 1000 + v * t;
    if (d <= brakeFrom) return d;
    const u = t - (brakeFrom - 1000) / v;
    return u < v / a ? brakeFrom + v * u - (a * u * u) / 2 : stopAt;
  };
  const { scored, points } = scoreRun({ at, seconds: Math.ceil((brakeFrom - 1000) / v + v / a + 120) });
  const most = (model) => Math.max(...scored.filter((row) => row.model === model).map((row) => row.error));
  assert.ok(most("from_fix") > 50, `dead reckoning runs on toward the dot: ${most("from_fix")}`);
  assert.ok(most("dr_stops") < 30, `stopping where trains stop: ${most("dr_stops")}`);
  assert.ok(most("profile") < 20, `the speed profile: ${most("profile")}`);
  assert.ok(points.some((p) => p.blobs[0] === "profile"), "its own data points");
  const back = points.filter((p) => p.blobs[0] === "profile").reduce((sum, p) => sum + p.doubles[8], 0);
  assert.ok(back <= 2, `hardly ever moved back: ${back}`);
});

test("the scoreboard: a standing train isn't drawn leaving until a report shows it moving, then catches up", () => {
  const stand = hop - 80;
  // Standing at BB for 2 minutes, then off at 0.5 m/s² to 25 m/s.
  const at = (t) => (t <= 120 ? stand : t <= 170 ? stand + 0.25 * (t - 120) ** 2 : stand + 625 + 25 * (t - 170));
  const { scored } = scoreRun({ at, seconds: 240 });
  const profiled = scored.filter((row) => row.model === "profile");
  // Never ahead of the train while it stands, and never far ahead once it's off.
  const standing = profiled.filter((row) => row.time <= 1_800_000_000 + 120);
  assert.ok(standing.length > 50 && standing.every((row) => row.error < 1), `ahead while it stood: ${Math.max(...standing.map((row) => row.error))}`);
  assert.ok(profiled.every((row) => row.error < 15), `most ahead ${Math.max(...profiled.map((row) => row.error))}`);
  // Behind by the first moving report's lag at most, then caught up: within 25 m from 45 s after it left.
  const late = profiled.filter((row) => row.time >= 1_800_000_000 + 165);
  assert.ok(late.length && late.every((row) => Math.abs(row.error) < 25), `after the catch-up ${Math.max(...late.map((row) => Math.abs(row.error)))}`);
});

// --- Learning the tables ---------------------------------------------------------------

test("learning: stopping points and top speed from made-up trips, through the training tool", () => {
  // Oakville to Port Credit on Lakeshore West, by the app's own track; trains stand 80 m short of each spot.
  const tripCodes = ["OA", "CL", "PO"];
  const run = Run.on(network, "LW", tripCodes);
  const stops = run.starts.map((s) => s - 80);
  let seed = 3;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const lines = [];
  for (let n = 0; n < 12; n++) {
    // Each second: standing 45 s at each stop, then 0.5 m/s² up to 25 m/s and braking at 0.6.
    const motion = [];
    let s = stops[0];
    for (let k = 0; k < stops.length; k++) {
      for (let i = 0; i < 45; i++) motion.push(s);
      if (k === stops.length - 1) break;
      let v = 0;
      while (stops[k + 1] - s > 0.2) {
        v = Math.min(25, v + 0.5, Math.sqrt(2 * 0.6 * (stops[k + 1] - s)));
        s = Math.min(stops[k + 1], s + v);
        motion.push(s);
        if (v < 0.05) break;
      }
      s = stops[k + 1];
    }
    const t0 = 1_800_000_000 + n * 3600;
    const phase = Math.floor(random() * 10);
    const t = [];
    const placed = [];
    for (let i = phase; i < motion.length; i += 10) {
      t.push(t0 + i);
      placed.push(Math.round((motion[i] + (random() - 0.5) * 6) * 10) / 10);
    }
    lines.push(JSON.stringify({ key: `20270115|${100 + n}`, line: "LW", codes: tripCodes, cars: 12, t, s: placed }));
  }
  const dir = mkdtempSync(join(tmpdir(), "profile-"));
  writeFileSync(join(dir, "trips.ndjson.gz"), gzipSync(lines.join("\n") + "\n"));
  const tool = fileURLToPath(new URL("../../tools/profile_train.mjs", import.meta.url));
  execFileSync(process.execPath, [tool, "build", "--out", join(dir, "tables.json"), join(dir, "trips.ndjson.gz")], { stdio: "pipe" });
  const learned = JSON.parse(readFileSync(join(dir, "tables.json"), "utf8"));
  const middle = learned.stops[`LW|CL|${wayAt(run, 1)}`];
  assert.ok(middle && Math.abs(middle[0] + 80) <= 4, `Clarkson's stopping point ${middle?.[0]}`);
  assert.equal(middle[1], 12);
  assert.ok(Math.abs(learned.lines.LW.top - 25) < 1.5, `top speed ${learned.lines.LW.top}`);
  const stretch = learned.stretches["LW|OA|CL"];
  assert.ok(stretch && stretch[0] === 12, "a stretch from every trip");
  // Mid-stretch, the learned speed is the top speed; at the stopping point, near nothing.
  const plan = new SpeedProfile(learned).plan(run, "LW", 12);
  const mid = (run.starts[0] + run.starts[1]) / 2;
  assert.ok(Math.abs(plan.usual(0, mid) - 25) < 1.5, `mid-stretch ${plan.usual(0, mid)}`);
  assert.ok(plan.usual(0, plan.stops[1] - 5) < 5, `at the stop ${plan.usual(0, plan.stops[1] - 5)}`);
});
