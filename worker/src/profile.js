// The speed profile: how GO's trains normally move, learned from the watcher's
// archive (tools/profile_train.mjs builds the tables), and a train rolled on
// from its newest report by it. Times are seconds; distances are metres along
// a trip's run (see track.js).
//
// The tables (Departures/Resources/speed-profile.json, the app's too: the app
// draws trains by the same code, Departures/Views/SpeedProfile.swift):
//   stops      where trains really stand at each station, each way through it:
//              metres from the station's own spot along the track (negative is
//              short of it), the median over trains, and by train length where
//              enough were seen;
//   stretches  how fast trains go along each stretch between two stops, every
//              25 m: the median over trips of their speed while moving, leaning
//              on a simple shape (speed up, run, brake) where few trips were seen;
//   lines      each line's usual speeding up and braking (m/s²), top speed (m/s)
//              and stopping point (for a station never seen).
//
// From GO's newest report, a moving train is rolled on half a second at a time
// at the lowest of: the usual speed there times its pace, what it can speed up
// to from its speed, and what it can still stop from before the real stopping
// point. It never passes that point, never goes back, and goes at most 40 s
// past the report. A train that isn't measurably moving stays where it is:
// never started early, so a train held at a platform is never drawn leaving.

/** Seconds between steps of a roll, and how far past its report a train is rolled on. */
export const STEP = 0.5;
export const HORIZON = 40;
/** GPS wobble: a train within this many metres of a stopping point is at it. */
export const WOBBLE = 15;
/** A stand at a station counts as the train having stood there within this of its stopping point (m). */
const STOOD = 60;
/** A train that moved less than WOBBLE over this long stood (s). */
const STAND = 20;
/** A train's pace drifts back to 1 with this time constant (s). */
const PACE_FADE = 60;
/** Pace is measured over the moving stretches of the last this many seconds... */
const PACE_SPAN = 180;
/** ...and trusted in proportion to the distance it's measured over: half at this many metres. */
const PACE_TRUST = 400;
const PACE_MIN = 0.7;
const PACE_MAX = 1.4;
/** A train is rolled on no slower than this (m/s) while it's short of its stop: no stalling mid-stretch. */
const CREEP = 1.5;
/** A train's measured speed (the end of its curve) is believed up to this much under the usual speed. */
const MEASURED = 1.15;
/** A train just set off from a stop is going the usual speed there within this many metres of it. */
const SET_OFF = 500;
/** Its share of the usual speed now is told by its speed now only where the usual is at least this (m/s)... */
const NOW_FROM = 3;
/** ...and taken to be between these. */
const NOW_MIN = 0.3;
const NOW_MAX = 1.5;

const DEFAULT_LINE = { accel: 0.45, brake: 0.6, top: 26, stop: -50 };

function clamp(value, low, high) {
  return Math.min(Math.max(value, low), high);
}

/** Which way a run goes through its stop `k`: "+" or "-" along that track (the same for every train going that way). */
export function wayAt(run, k) {
  const leaving = k < run.paths.length ? run.paths[k] : null;
  const arriving = k > 0 ? run.paths[k - 1] : null;
  let from;
  let to;
  if (leaving && leaving.length > 1) {
    from = leaving.pointAt(0);
    to = leaving.pointAt(Math.min(100, leaving.length));
  } else if (arriving && arriving.length > 1) {
    from = arriving.pointAt(Math.max(arriving.length - 100, 0));
    to = arriving.pointAt(arriving.length);
  } else {
    return "+";
  }
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  return (Math.abs(dx) >= Math.abs(dy) ? dx < 0 : dy < 0) ? "-" : "+";
}

/** The learned tables, and plans for runs from them. */
/**
 * The share of the usual speed `u` (m/s) a train is rolled on at: `lean`, or, with
 * `leanTo` above `leanFrom` (both m/s), `lean` up to `leanFrom`, easing in a
 * straight line to `leanHigh` at `leanTo` and over. A function of the usual speed
 * at the point, not the measured one, so the roll stays a function of place and pace.
 */
export function leanAt(u, { lean = 1, leanFrom = 0, leanTo = 0, leanHigh = 1 } = {}) {
  if (!(leanTo > leanFrom) || u <= leanFrom) return lean;
  if (u >= leanTo) return leanHigh;
  return lean + ((u - leanFrom) / (leanTo - leanFrom)) * (leanHigh - lean);
}

export class SpeedProfile {
  constructor(tables = null) {
    this.tables = tables && typeof tables === "object" ? tables : {};
    this.bin = Number(this.tables.bin) > 0 ? Number(this.tables.bin) : 25;
    this.before = Number(this.tables.before) >= 0 ? Number(this.tables.before) : 300;
    this.plans = new WeakMap();
  }

  /** A line's rates and top speed (the defaults where it wasn't seen). */
  line(code) {
    const seen = this.tables.lines?.[code] ?? {};
    return {
      accel: clamp(Number(seen.accel) || DEFAULT_LINE.accel, 0.2, 1.0),
      brake: clamp(Number(seen.brake) || DEFAULT_LINE.brake, 0.25, 1.2),
      top: clamp(Number(seen.top) || DEFAULT_LINE.top, 12, 45),
      stop: Number.isFinite(Number(seen.stop)) ? clamp(Number(seen.stop), -300, 100) : DEFAULT_LINE.stop,
    };
  }

  /** Where trains stand at a station going one way, from its own spot (m): by train length where known. */
  stopOffset(line, code, way, cars) {
    const entry = this.tables.stops?.[`${line}|${code}|${way}`];
    if (Array.isArray(entry)) {
      const byCars = entry[2];
      if (Number.isInteger(cars) && byCars && Number.isFinite(byCars[cars])) return byCars[cars];
      if (Number.isFinite(entry[0])) return entry[0];
    }
    return this.line(line).stop;
  }

  /** A stretch's usual speeds (m/s, one per bin from `before` metres short of its first stop's spot), or null. */
  curve(line, from, to) {
    const entry = this.tables.stretches?.[`${line}|${from}|${to}`];
    if (!Array.isArray(entry) || !Array.isArray(entry[1]) || !entry[1].length) return null;
    return Float64Array.from(entry[1], (dm) => Math.max(Number(dm) || 0, 0) / 10);
  }

  /** The plan for a run (cached per run and train length). */
  plan(run, line, cars = null) {
    let byCars = this.plans.get(run);
    if (!byCars) {
      byCars = new Map();
      this.plans.set(run, byCars);
    }
    const key = Number.isInteger(cars) ? cars : 0;
    let plan = byCars.get(key);
    if (!plan) {
      plan = new Plan(this, run, line, Number.isInteger(cars) ? cars : null);
      byCars.set(key, plan);
    }
    return plan;
  }
}

/** One run as the speed profile sees it: where each stop really is, and how fast trains go between them. */
export class Plan {
  constructor(profile, run, line, cars) {
    this.run = run;
    this.bin = profile.bin;
    this.before = profile.before;
    const rates = profile.line(line);
    this.accel = rates.accel;
    this.brake = rates.brake;
    this.top = rates.top;
    const count = run.codes.length;
    this.stops = new Float64Array(count);
    for (let k = 0; k < count; k++) {
      const spot = run.starts[k] + profile.stopOffset(line, run.codes[k], wayAt(run, k), cars);
      // Never before the stop before it (a stop that couldn't be placed stays at its own spot).
      this.stops[k] = k ? Math.max(spot, this.stops[k - 1] + 1) : spot;
    }
    this.curves = [];
    for (let k = 0; k < count - 1; k++) this.curves.push(profile.curve(line, run.codes[k], run.codes[k + 1]));
  }

  /** The simple shape of stretch `k`: speeding up from stop k, running, braking for stop k + 1. */
  shape(k, s) {
    const from = this.stops[k];
    const to = this.stops[k + 1];
    return Math.min(this.top, Math.sqrt(2 * this.accel * Math.max(s - from, 0)), Math.sqrt(2 * this.brake * Math.max(to - s, 0)));
  }

  /** The usual speed at `s` on stretch `k` (from stop k to stop k + 1). */
  usual(k, s) {
    if (k < 0 || k >= this.curves.length) return this.top;
    const curve = this.curves[k];
    if (!curve) return this.shape(k, s);
    const x = (s - this.run.starts[k] + this.before) / this.bin - 0.5;
    if (x < 0 || x > curve.length - 1) return this.shape(k, s);
    const i = Math.min(Math.floor(x), curve.length - 2);
    const f = x - i;
    return curve[i] * (1 - f) + curve[i + 1] * f;
  }

  /** How long the usual speeds take from `a` to `b` on stretch `k`, in seconds. */
  usualTime(k, a, b) {
    let time = 0;
    for (let s = a; s < b; s += this.bin) {
      const ds = Math.min(this.bin, b - s);
      time += ds / Math.max(this.usual(k, s + ds / 2), CREEP);
    }
    return time;
  }

  /** The index of the stop a train at `s` is heading for (`samples`: its reports along the run, oldest first). */
  heading(s, samples) {
    let next = 0;
    while (next < this.stops.length && this.stops[next] <= s - WOBBLE) next++;
    // Stood at that stop already and moving again: it's heading for the one after.
    if (next < this.stops.length && stoodAt(samples, this.stops[next])) next++;
    return next;
  }

  /**
   * How a train is going by its reports placed along the run (`samples`, oldest
   * first, never further back; `slopes`: its speed at each, by the curve through
   * them): { s, v, next, pace, setOff }, with `moving` false when it isn't
   * measurably moving (it's then held where it is). `pace: false`: at the usual
   * speeds, whatever its pace; `lean`: at that share of them (under 1: leaning
   * behind the train); `instant` (seconds): starting from the share of the usual
   * speed it's doing now, by its newest reports, and drifting from that to its
   * pace over that long (0: from its pace alone); `setPace` (metres): just set
   * off, at its pace since (setOffPace), trusted half at that many metres of it
   * (0: at the usual speeds).
   */
  start(samples, slopes, moving, { pace: usePace = true, lean = 1, leanFrom = 0, leanTo = 0, leanHigh = 1, instant = 0, setPace = 0 } = {}) {
    const shape = { lean, leanFrom, leanTo, leanHigh };
    const last = samples[samples.length - 1];
    const s = last.distance;
    const next = this.heading(s, samples);
    if (!moving || next <= 0 || next >= this.stops.length) return { s, v: 0, next, pace: 1, ...shape, now: 1, instant: 0, moving: false };
    const k = next - 1;
    const usual = this.usual(k, s);
    const l = leanAt(usual, shape);
    // Just set off from the stop before: going the speed trains have this far out (its reports, from a
    // standstill, would make it a crawl), at its pace since it set off.
    if (s - this.stops[k] < SET_OFF && stoodAt(samples, this.stops[k])) {
      const r = setPace > 0 ? this.setOffPace(samples, k, setPace) : 1;
      return { s, v: l * r * usual, next, pace: r, ...shape, now: r, instant: 0, moving: true, setOff: true };
    }
    const pace = usePace ? this.pace(samples) : 1;
    const before = samples[samples.length - 2];
    const lastStretch = before && last.time > before.time ? (last.distance - before.distance) / (last.time - before.time) : 0;
    if (instant > 0) {
      // Its speed now, by the curve through its newest reports where they show it moving, and that as a share of the usual.
      const earlier = samples[samples.length - 3];
      const steady = earlier && before.distance - earlier.distance >= WOBBLE && last.distance - before.distance >= WOBBLE;
      const measured = steady ? Math.max(slopes[slopes.length - 1] ?? 0, 0) : lastStretch;
      const now = usual >= NOW_FROM ? clamp(measured / usual, NOW_MIN, NOW_MAX) : pace;
      return { s, v: Math.max(l * now * usual, 0), next, pace, ...shape, now, instant, moving: true };
    }
    const measured = Math.max(slopes[slopes.length - 1] ?? 0, lastStretch);
    const v = l * Math.min(pace * usual, MEASURED * measured);
    return { s, v: Math.max(v, 0), next, pace, ...shape, now: pace, instant: 0, moving: true };
  }

  /**
   * How fast the train has been going against the usual speeds: the usual time
   * over its moving stretches between reports in the last few minutes, over the
   * time they really took (above 1: faster than usual). Stretches it stood in,
   * or that take in a stop, don't count; a short distance counts for less.
   */
  pace(samples) {
    const last = samples[samples.length - 1];
    let usual = 0;
    let real = 0;
    let metres = 0;
    for (let i = samples.length - 1; i > 0; i--) {
      const b = samples[i];
      const a = samples[i - 1];
      if (last.time - a.time > PACE_SPAN) break;
      const ds = b.distance - a.distance;
      const dt = b.time - a.time;
      if (ds < WOBBLE || !(dt > 0) || dt > 45) continue;
      // The stretch it's on, and no stop taken in (getting going, or slowing to stand, isn't pace).
      let next = 0;
      while (next < this.stops.length && this.stops[next] <= a.distance - WOBBLE) next++;
      if (next <= 0 || next >= this.stops.length) continue;
      if (b.distance > this.stops[next] - WOBBLE || a.distance - this.stops[next - 1] < 2 * WOBBLE) continue;
      usual += this.usualTime(next - 1, a.distance, b.distance);
      real += dt;
      metres += ds;
    }
    if (!(real > 0) || !(usual > 0)) return 1;
    const measured = clamp(usual / real, PACE_MIN, PACE_MAX);
    const trust = metres / (metres + PACE_TRUST);
    return 1 + (measured - 1) * trust;
  }

  /**
   * How fast a train that's just set off from stop `k` has gone against the usual
   * speeds since: as pace(), over its stretches between reports after its last
   * report standing (not the stretch it set off in, which takes in some of the
   * stand), trusted half at `trust` metres of them. 1 before it has one.
   */
  setOffPace(samples, k, trust) {
    let i = samples.length - 1;
    while (i > 0 && samples[i].distance - samples[i - 1].distance >= WOBBLE) i--;
    let usual = 0;
    let real = 0;
    let metres = 0;
    for (let j = i + 1; j < samples.length - 1; j++) {
      const a = samples[j];
      const b = samples[j + 1];
      const ds = b.distance - a.distance;
      const dt = b.time - a.time;
      if (ds < WOBBLE || !(dt > 0) || dt > 45) continue;
      usual += this.usualTime(k, a.distance, b.distance);
      real += dt;
      metres += ds;
    }
    if (!(real > 0) || !(usual > 0)) return 1;
    const measured = clamp(usual / real, PACE_MIN, PACE_MAX);
    return 1 + (measured - 1) * (metres / (metres + trust));
  }

  /**
   * The train rolled on from `from` (start()'s answer): where it is every STEP
   * seconds from its report's time to HORIZON seconds past it.
   */
  roll(from) {
    const out = new Float64Array(Math.round(HORIZON / STEP) + 1);
    let s = from.s;
    let v = from.v;
    out.fill(s);
    if (!from.moving || from.next <= 0 || from.next >= this.stops.length) return out;
    const k = from.next - 1;
    const stop = this.stops[from.next];
    const r0 = from.pace ?? 1;
    const shape = { lean: from.lean ?? 1, leanFrom: from.leanFrom ?? 0, leanTo: from.leanTo ?? 0, leanHigh: from.leanHigh ?? 1 };
    for (let i = 1; i < out.length; i++) {
      const room = stop - s;
      if (room <= 0.05) {
        out.fill(s, i);
        break;
      }
      // Its share of the usual speed: from what it's doing now, drifting to its pace; that drifting back to 1.
      const r = from.instant > 0
        ? r0 + ((from.now ?? r0) - r0) * Math.exp(-(i * STEP) / from.instant)
        : 1 + (r0 - 1) * Math.exp(-(i * STEP) / PACE_FADE);
      const u = this.usual(k, s);
      const usual = Math.max(leanAt(u, shape) * r * u, CREEP);
      const next = Math.max(0, Math.min(usual, v + this.accel * STEP, Math.sqrt(2 * this.brake * room)));
      s = Math.min(stop, s + ((v + next) / 2) * STEP);
      v = next;
      out[i] = s;
    }
    return out;
  }
}

/** Whether the train stood (moved under WOBBLE over STAND seconds or more) within STOOD metres of `spot`. */
export function stoodAt(samples, spot) {
  let j = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = samples[i];
    if (Math.abs(a.distance - spot) > STOOD) continue;
    if (j < i) j = i;
    while (j < samples.length - 1 && samples[j].time - a.time < STAND) j++;
    const b = samples[j];
    if (b.time - a.time >= STAND && b.distance - a.distance < WOBBLE) return true;
  }
  return false;
}

/** Where a roll has the train `tau` seconds after its report (held past HORIZON). */
export function rolledAt(path, tau) {
  const x = clamp(tau, 0, HORIZON) / STEP;
  const i = Math.min(Math.floor(x), path.length - 2);
  const f = x - i;
  return path[i] * (1 - f) + path[i + 1] * f;
}

/**
 * How long a catch-up to a new place takes, in seconds: a bigger gap is closed
 * faster, but over 2 s at least and 6 s at most.
 */
export function catchUp(gap) {
  return clamp(Math.abs(gap) / 20, 2, 6);
}
