// The speed profile's numbers for made-up trains, by the watcher's own JavaScript
// (worker/src/profile.js), for the app's tests to check its Swift against
// (DeparturesTests/SpeedProfileTests.swift). Usage: node tools/profile_golden.mjs
const { Run, Path, point } = await import("../worker/src/track.js");
const { track, slopes } = await import("../worker/src/replay.js");
const { SpeedProfile, rolledAt, catchUp } = await import("../worker/src/profile.js");

const codes = ["AA", "BB", "CC"], west = -79.6, apart = 0.05, latitude = 43.6;
const run = new Run(codes, (a, b) => new Path([point(latitude, west + apart * codes.indexOf(a)), point(latitude, west + apart * codes.indexOf(b))]));
const hop = run.starts[1];
const perDegree = point(latitude, west + 1).x - point(latitude, west).x;
// A curve for AA to BB: speeding up from 60 m short of AA's spot, a slow stretch 1500-1700 m, braking for 80 m short of BB's.
const curve = [];
for (let u = -300 + 12.5; u < hop + 100; u += 25) {
  let v = Math.min(24, Math.sqrt(2 * 0.45 * Math.max(u + 60, 0)), Math.sqrt(2 * 0.55 * Math.max(hop - 80 - u, 0)));
  if (u > 1500 && u < 1700) v = Math.min(v, 15);
  curve.push(Math.round(v * 10));
}
const tables = { bin: 25, before: 300, lines: { LW: { accel: 0.5, brake: 0.6, top: 25, stop: -40 } },
  stops: { "LW|BB|+": [-80, 40, { 6: -150 }], "LW|AA|+": [-60, 40] }, stretches: { "LW|AA|BB": [30, curve] } };
const profile = new SpeedProfile(tables);
const plan = profile.plan(run, "LW", 12);
const PROFILE = { pace: true, lean: 0.97, instant: 120, setPace: 100 };
const out = { tables: JSON.stringify(tables), hop, stops: [...plan.stops], usual: {}, a: {}, b: {}, c: [] };
for (const s of [-100, 100, 1000, 1600, 2500, hop - 300]) out.usual[s] = plan.usual(0, s);

// A: cruising mid-stretch at 22 m/s, reports every 10 s.
const samplesA = [0, 10, 20, 30, 40, 50].map((t) => ({ time: t, distance: 400 + 22 * t }));
const startA = plan.start(samplesA, slopes(samplesA), true, PROFILE);
const rollA = plan.roll(startA);
out.a = { start: startA, pace: plan.pace(samplesA), roll: [0, 10, 20, 40, 80].map((i) => rollA[i]) };

// B: stood at BB for a minute, then off at 0.5 m/s².
const stand = plan.stops[1];
const atB = (t) => (t <= 60 ? stand : stand + 0.25 * (t - 60) ** 2);
const samplesB = [0, 10, 20, 30, 40, 50, 60, 66, 76].map((t) => ({ time: t, distance: atB(t) }));
const startB = plan.start(samplesB, slopes(samplesB), true, PROFILE);
const rollB = plan.roll(startB);
out.b = { start: startB, roll: [0, 10, 20, 40, 80].map((i) => rollB[i]) };

// D: stood at BB for a minute, then off at 0.35 m/s² (slower than the line's 0.5), reports every 10 s.
const atD = (t) => (t <= 60 ? stand : stand + 0.175 * (t - 60) ** 2);
const samplesD = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90].map((t) => ({ time: t, distance: atD(t) }));
const startD = plan.start(samplesD, slopes(samplesD), true, PROFILE);
const rollD = plan.roll(startD);
out.d = { start: startD, roll: [0, 10, 20, 40, 80].map((i) => rollD[i]) };

// C: a train braking to stand at BB, standing 2 minutes, then off again: fixes every 10 s,
// each reaching the app 5 s later (at most 12, none older than 5 minutes), drawn every second.
const v0 = 20, a = 0.55, stopAt = stand;
const brakeFrom = stopAt - (v0 * v0) / (2 * a);
const tStop = (brakeFrom - (stopAt - 2500)) / v0 + v0 / a;
const atC = (t) => {
  const d = stopAt - 2500 + v0 * t;
  if (d <= brakeFrom) return d;
  const u = t - (brakeFrom - (stopAt - 2500)) / v0;
  if (u < v0 / a) return brakeFrom + v0 * u - (a * u * u) / 2;
  const w = t - tStop - 120;
  return w <= 0 ? stopAt : stopAt + 0.25 * Math.min(w, 50) ** 2 + Math.max(0, w - 50) * 25;
};
const fixes = [];
for (let t = 0; t <= Math.ceil(tStop) + 260; t += 10) fixes.push({ t, x: atC(t) });
const report = (f) => ({ trip: "LW42", line: "LW", lat: latitude, lon: west + f.x / perDegree, time: f.t, status: "to", stop: "BB" });
const state = { last: null, from: null, path: null, held: 0, offset: 0, since: 0, span: 2, moving: false };
for (let t = 6; t <= Math.ceil(tStop) + 250; t++) {
  const have = fixes.filter((f) => f.t + 5 <= t && t - f.t < 300).slice(-12).map(report);
  const tr = track(have, run);
  if (!tr || tr.latest.away || !tr.samples.length) continue;
  const last = tr.samples[tr.samples.length - 1];
  const targetAt = (when) => (state.path ? rolledAt(state.path, when - state.from) : state.held);
  const drawnAt = (when) => targetAt(when) + state.offset * Math.max(0, 1 - (when - state.since) / state.span);
  if (state.from !== last.time) {
    const was = state.from == null ? null : drawnAt(t);
    const start = plan.start(tr.samples, tr.slopes, tr.moving, PROFILE);
    state.path = start.moving ? plan.roll(start) : null;
    state.held = last.distance; state.moving = start.moving; state.from = last.time;
    state.offset = was == null ? 0 : was - targetAt(t);
    state.since = t; state.span = catchUp(state.offset);
  }
  let value = drawnAt(t);
  if (state.moving && state.last != null && value < state.last) value = state.last;
  state.last = value;
  if (t % 5 === 0) out.c.push([t, value]);
}
out.cInfo = { v0, a, tStop, fixes: fixes.length };
console.log(JSON.stringify(out));
