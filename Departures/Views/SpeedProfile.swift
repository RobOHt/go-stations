import Foundation

/// The speed profile: how GO's trains normally move, learned from the watcher's
/// archive (tools/profile_train.mjs builds its tables, speed-profile.json), and a
/// train rolled on from its newest report by it. This is how the app draws a
/// train while it has a live position (see `TrainReplay.position(on:of:line:cars:at:drawing:)`).
/// worker/src/profile.js is the same code for the watcher, which scores it against
/// the other ways of drawing a train (docs/WATCHER.md): the two are kept the same,
/// line for line, and checked against each other (DeparturesTests/SpeedProfileTests).
///
/// The tables:
/// - where trains really stand at each station, each way through it: metres from
///   the station's own spot along the track (negative is short of it), the median
///   over trains, and by train length where enough were seen;
/// - how fast trains go along each stretch between two stops, every 25 m: the
///   median over trips of their speed while moving, leaning on a simple shape
///   (speed up, run, brake) where few trips were seen;
/// - each line's usual speeding up and braking (m/s²), top speed (m/s) and
///   stopping point (for a station never seen).
///
/// From GO's newest report, a moving train is rolled on half a second at a time
/// at the lowest of: the usual speed there times the share of it the train is
/// doing (by its newest reports, drifting to its pace over a couple of minutes),
/// at 97% of that so it leans a little behind the train; what it can speed up to
/// from its speed; and what it can still stop from before the real stopping point.
/// It never passes that point, never goes back, and goes at most 40 s past the
/// report. A train that isn't measurably moving stays where it is: never started
/// early, so a train held at a platform is never drawn leaving without it.
struct SpeedProfile: Sendable {
    /// Seconds between steps of a roll, and how far past its report a train is rolled on.
    static let step = 0.5
    static let horizon = 40.0
    /// GPS wobble: a train within this many metres of a stopping point is at it.
    static let wobble = 15.0
    /// A stand at a station counts as the train having stood there within this of its stopping point (m).
    static let stoodWithin = 60.0
    /// A train that moved less than `wobble` over this long stood (s).
    static let stand = 20.0
    /// A train's pace drifts back to 1 with this time constant (s)...
    static let paceFade = 60.0
    /// ...is measured over the moving stretches of the last this many seconds...
    static let paceSpan = 180.0
    /// ...and trusted in proportion to the distance it's measured over: half at this many metres.
    static let paceTrust = 400.0
    static let paceMin = 0.7
    static let paceMax = 1.4
    /// A train is rolled on no slower than this (m/s) while it's short of its stop: no stalling mid-stretch.
    static let creep = 1.5
    /// A train's measured speed is believed up to this much under the usual speed (without `instant`).
    static let measured = 1.15
    /// A train just set off from a stop is going the usual speed there within this many metres of it.
    static let setOff = 500.0
    /// Its share of the usual speed now is told by its speed now only where the usual is at least this (m/s)...
    static let nowFrom = 3.0
    /// ...and taken to be between these.
    static let nowMin = 0.3
    static let nowMax = 1.5

    /// How a train is drawn with it, as the watcher's `PROFILE` (worker/src/watch.js): from the
    /// share of the usual speed it's doing now, drifting to its pace over 2 minutes, at 97% of
    /// that; just set off from a station, at its pace since, half trusted at 100 m of it.
    /// (Chosen on days held out of its learning: the closest of the settings tried that was
    /// ahead of the train no more often than carrying it on at its last speed.)
    struct Options: Sendable {
        var pace = true
        var lean = 0.97
        var instant = 120.0
        /// Just set off: at its pace since, trusted half at this many metres of it (0: the usual speeds).
        var setPace = 100.0
    }

    struct LineRates: Sendable, Equatable {
        var accel: Double
        var brake: Double
        var top: Double
        var stop: Double
    }

    static let defaultLine = LineRates(accel: 0.45, brake: 0.6, top: 26, stop: -50)

    /// Metres between a stretch's speeds, and how far short of its first stop's spot they start.
    let bin: Double
    let before: Double
    private let lines: [String: LineRates]
    private let stops: [String: (all: Double?, byCars: [Int: Double])]
    /// In m/s.
    private let stretches: [String: [Double]]

    /// The app's own tables.
    static let shared = SpeedProfile(
        data: Bundle.main.url(forResource: "speed-profile", withExtension: "json").flatMap { try? Data(contentsOf: $0) })

    /// From the tables' JSON (none, or unreadable: the simple shape and each line's defaults).
    init(data: Data?) {
        let tables = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any] ?? [:]
        let number = { (value: Any?) -> Double? in (value as? NSNumber)?.doubleValue }
        bin = number(tables["bin"]).flatMap { $0 > 0 ? $0 : nil } ?? 25
        before = number(tables["before"]).flatMap { $0 >= 0 ? $0 : nil } ?? 300
        var lines: [String: LineRates] = [:]
        for (code, value) in tables["lines"] as? [String: Any] ?? [:] {
            guard let seen = value as? [String: Any] else { continue }
            // (As in JavaScript, a missing or zero rate is the default's.)
            func rate(_ key: String, _ fallback: Double) -> Double {
                guard let value = number(seen[key]), value != 0, value.isFinite else { return fallback }
                return value
            }
            lines[code] = LineRates(accel: rate("accel", Self.defaultLine.accel), brake: rate("brake", Self.defaultLine.brake),
                                    top: rate("top", Self.defaultLine.top),
                                    stop: number(seen["stop"]).flatMap { $0.isFinite ? $0 : nil } ?? .nan)
        }
        self.lines = lines
        var stops: [String: (all: Double?, byCars: [Int: Double])] = [:]
        for (key, value) in tables["stops"] as? [String: Any] ?? [:] {
            guard let entry = value as? [Any] else { continue }
            var byCars: [Int: Double] = [:]
            if entry.count > 2, let cars = entry[2] as? [String: Any] {
                for (count, rel) in cars {
                    if let count = Int(count), let rel = number(rel), rel.isFinite { byCars[count] = rel }
                }
            }
            let all = entry.first.flatMap { number($0) }
            stops[key] = (all.flatMap { $0.isFinite ? $0 : nil }, byCars)
        }
        self.stops = stops
        var stretches: [String: [Double]] = [:]
        for (key, value) in tables["stretches"] as? [String: Any] ?? [:] {
            guard let entry = value as? [Any], entry.count > 1, let speeds = entry[1] as? [Any], !speeds.isEmpty else { continue }
            stretches[key] = speeds.map { max(number($0) ?? 0, 0) / 10 }
        }
        self.stretches = stretches
    }

    /// A line's rates and top speed (the defaults where it wasn't seen).
    func line(_ code: String) -> LineRates {
        let seen = lines[code]
        return LineRates(accel: Self.clamp(seen?.accel ?? Self.defaultLine.accel, 0.2, 1.0),
                         brake: Self.clamp(seen?.brake ?? Self.defaultLine.brake, 0.25, 1.2),
                         top: Self.clamp(seen?.top ?? Self.defaultLine.top, 12, 45),
                         stop: seen.flatMap { $0.stop.isFinite ? Self.clamp($0.stop, -300, 100) : nil } ?? Self.defaultLine.stop)
    }

    /// Where trains stand at a station going one way, from its own spot (m): by train length where known.
    func stopOffset(line: String, code: String, way: String, cars: Int?) -> Double {
        if let entry = stops["\(line)|\(code)|\(way)"] {
            if let cars, let rel = entry.byCars[cars] { return rel }
            if let all = entry.all { return all }
        }
        return self.line(line).stop
    }

    /// A stretch's usual speeds (m/s, one per `bin` metres from `before` short of its first stop's spot), or nil.
    func curve(line: String, from: String, to: String) -> [Double]? {
        stretches["\(line)|\(from)|\(to)"]
    }

    /// Which way a run goes through its stop `k`: "+" or "-" along that track (the same for every
    /// train going that way): by the track's line leaving the stop (arriving, at the run's end).
    static func way(on run: TrainRun, at k: Int) -> String {
        let leaving = k < run.paths.count ? run.paths[k] : nil
        let arriving = k > 0 && k - 1 < run.paths.count ? run.paths[k - 1] : nil
        let from: TrainRun.Point
        let to: TrainRun.Point
        if let leaving, let length = leaving.cumulative.last, length > 1 {
            from = leaving.point(at: 0)
            to = leaving.point(at: min(100, length))
        } else if let arriving, let length = arriving.cumulative.last, length > 1 {
            from = arriving.point(at: max(length - 100, 0))
            to = arriving.point(at: length)
        } else {
            return "+"
        }
        let dx = to.x - from.x, dy = to.y - from.y
        return (abs(dx) >= abs(dy) ? dx < 0 : dy < 0) ? "-" : "+"
    }

    static func clamp(_ value: Double, _ low: Double, _ high: Double) -> Double {
        min(max(value, low), high)
    }

    /// Whether the train stood (moved under `wobble` over `stand` seconds or more) within `stoodWithin` metres of `spot`.
    static func stood(_ samples: [TrainReplay.Sample], at spot: Double) -> Bool {
        var j = 0
        for i in samples.indices {
            let a = samples[i]
            if abs(a.distance - spot) > stoodWithin { continue }
            if j < i { j = i }
            while j < samples.count - 1, samples[j].time - a.time < stand { j += 1 }
            let b = samples[j]
            if b.time - a.time >= stand, b.distance - a.distance < wobble { return true }
        }
        return false
    }

    /// Where a roll has the train `tau` seconds after its report (held past `horizon`).
    static func rolled(_ path: [Double], at tau: Double) -> Double {
        let x = clamp(tau, 0, horizon) / step
        let i = min(Int(x.rounded(.down)), path.count - 2)
        let f = x - Double(i)
        return path[i] * (1 - f) + path[i + 1] * f
    }

    /// How long a catch-up to a new place takes, in seconds: a bigger gap is closed
    /// faster, but over 2 s at least and 6 s at most.
    static func catchUp(_ gap: Double) -> Double {
        clamp(abs(gap) / 20, 2, 6)
    }

    /// One run as the speed profile sees it: where each stop really is, and how fast trains go between them.
    struct Plan: Sendable {
        let starts: [Double]
        let bin: Double
        let before: Double
        let accel: Double
        let brake: Double
        let top: Double
        /// Where trains really stand at each stop, in metres along the run.
        let stops: [Double]
        let curves: [[Double]?]

        init(profile: SpeedProfile, run: TrainRun, line: String, cars: Int?) {
            starts = run.starts
            bin = profile.bin
            before = profile.before
            let rates = profile.line(line)
            accel = rates.accel
            brake = rates.brake
            top = rates.top
            var stops: [Double] = []
            for k in run.codes.indices where k < run.starts.count {
                let spot = run.starts[k] + profile.stopOffset(line: line, code: run.codes[k], way: SpeedProfile.way(on: run, at: k),
                                                              cars: cars)
                // Never before the stop before it.
                stops.append(k > 0 ? max(spot, stops[k - 1] + 1) : spot)
            }
            self.stops = stops
            var curves: [[Double]?] = []
            for k in 0..<max(stops.count - 1, 0) {
                curves.append(profile.curve(line: line, from: run.codes[k], to: run.codes[k + 1]))
            }
            self.curves = curves
        }

        /// The simple shape of stretch `k`: speeding up from stop k, running, braking for stop k + 1.
        func shape(_ k: Int, _ s: Double) -> Double {
            let from = stops[k], to = stops[k + 1]
            return min(top, (2 * accel * max(s - from, 0)).squareRoot(), (2 * brake * max(to - s, 0)).squareRoot())
        }

        /// The usual speed at `s` on stretch `k` (from stop k to stop k + 1).
        func usual(_ k: Int, _ s: Double) -> Double {
            guard k >= 0, k < curves.count else { return top }
            guard let curve = curves[k], curve.count >= 2 else { return shape(k, s) }
            let x = (s - starts[k] + before) / bin - 0.5
            if x < 0 || x > Double(curve.count - 1) { return shape(k, s) }
            let i = min(Int(x.rounded(.down)), curve.count - 2)
            let f = x - Double(i)
            return curve[i] * (1 - f) + curve[i + 1] * f
        }

        /// How long the usual speeds take from `a` to `b` on stretch `k`, in seconds.
        func usualTime(_ k: Int, _ a: Double, _ b: Double) -> Double {
            var time = 0.0
            var s = a
            while s < b {
                let ds = min(bin, b - s)
                time += ds / max(usual(k, s + ds / 2), SpeedProfile.creep)
                s += bin
            }
            return time
        }

        /// The index of the stop a train at `s` is heading for (`samples`: its reports along the run, oldest first).
        func heading(_ s: Double, _ samples: [TrainReplay.Sample]) -> Int {
            var next = 0
            while next < stops.count, stops[next] <= s - SpeedProfile.wobble { next += 1 }
            // Stood at that stop already and moving again: it's heading for the one after.
            if next < stops.count, SpeedProfile.stood(samples, at: stops[next]) { next += 1 }
            return next
        }

        /// How a train is going, from where a roll starts.
        struct Start: Sendable {
            var s: Double
            var v: Double
            var next: Int
            var pace = 1.0
            var lean = 1.0
            /// Its share of the usual speed now, and how long that drifts to its pace over (0: it doesn't).
            var now = 1.0
            var instant = 0.0
            var moving: Bool
            var setOff = false
        }

        /// How a train is going by its reports placed along the run (`samples`, oldest first, never
        /// further back; `slopes`: its speed at each, by the curve through them), with `moving`
        /// false when it isn't measurably moving (it's then held where it is).
        func start(_ samples: [TrainReplay.Sample], _ slopes: [Double], moving: Bool, options: Options) -> Start {
            let last = samples[samples.count - 1]
            let s = last.distance
            let next = heading(s, samples)
            guard moving, next > 0, next < stops.count else {
                return Start(s: s, v: 0, next: next, lean: options.lean, moving: false)
            }
            let k = next - 1
            let usual = self.usual(k, s)
            // Just set off from the stop before: going the speed trains have this far out (its
            // reports, from a standstill, would make it a crawl), at its pace since it set off.
            if s - stops[k] < SpeedProfile.setOff, SpeedProfile.stood(samples, at: stops[k]) {
                let r = options.setPace > 0 ? setOffPace(samples, k, trust: options.setPace) : 1
                return Start(s: s, v: options.lean * r * usual, next: next, pace: r, lean: options.lean, now: r,
                             moving: true, setOff: true)
            }
            let pace = options.pace ? self.pace(samples) : 1
            let before = samples.count >= 2 ? samples[samples.count - 2] : nil
            var lastStretch = 0.0
            if let before, last.time > before.time { lastStretch = (last.distance - before.distance) / (last.time - before.time) }
            if options.instant > 0 {
                // Its speed now, by the curve through its newest reports where they show it moving,
                // and that as a share of the usual.
                let earlier = samples.count >= 3 ? samples[samples.count - 3] : nil
                var steady = false
                if let earlier, let before {
                    steady = before.distance - earlier.distance >= SpeedProfile.wobble
                        && last.distance - before.distance >= SpeedProfile.wobble
                }
                let measured = steady ? max(slopes.last ?? 0, 0) : lastStretch
                let now = usual >= SpeedProfile.nowFrom
                    ? SpeedProfile.clamp(measured / usual, SpeedProfile.nowMin, SpeedProfile.nowMax) : pace
                return Start(s: s, v: max(options.lean * now * usual, 0), next: next, pace: pace, lean: options.lean,
                             now: now, instant: options.instant, moving: true)
            }
            let measured = max(slopes.last ?? 0, lastStretch)
            let v = options.lean * min(pace * usual, SpeedProfile.measured * measured)
            return Start(s: s, v: max(v, 0), next: next, pace: pace, lean: options.lean, now: pace, moving: true)
        }

        /// How fast the train has been going against the usual speeds: the usual time over its
        /// moving stretches between reports in the last few minutes, over the time they really
        /// took (above 1: faster than usual). Stretches it stood in, or that take in a stop, don't
        /// count; a short distance counts for less.
        func pace(_ samples: [TrainReplay.Sample]) -> Double {
            guard let last = samples.last else { return 1 }
            var usual = 0.0, real = 0.0, metres = 0.0
            var i = samples.count - 1
            while i > 0 {
                defer { i -= 1 }
                let b = samples[i], a = samples[i - 1]
                if last.time - a.time > SpeedProfile.paceSpan { break }
                let ds = b.distance - a.distance, dt = b.time - a.time
                if ds < SpeedProfile.wobble || !(dt > 0) || dt > 45 { continue }
                // The stretch it's on, and no stop taken in (getting going, or slowing to stand, isn't pace).
                var next = 0
                while next < stops.count, stops[next] <= a.distance - SpeedProfile.wobble { next += 1 }
                if next <= 0 || next >= stops.count { continue }
                if b.distance > stops[next] - SpeedProfile.wobble || a.distance - stops[next - 1] < 2 * SpeedProfile.wobble {
                    continue
                }
                usual += usualTime(next - 1, a.distance, b.distance)
                real += dt
                metres += ds
            }
            guard real > 0, usual > 0 else { return 1 }
            let measured = SpeedProfile.clamp(usual / real, SpeedProfile.paceMin, SpeedProfile.paceMax)
            let trust = metres / (metres + SpeedProfile.paceTrust)
            return 1 + (measured - 1) * trust
        }

        /// How fast a train that's just set off from stop `k` has gone against the usual speeds
        /// since: as `pace`, over its stretches between reports after its last report standing
        /// (not the stretch it set off in, which takes in some of the stand), trusted half at
        /// `trust` metres of them. 1 before it has one.
        func setOffPace(_ samples: [TrainReplay.Sample], _ k: Int, trust: Double) -> Double {
            guard !samples.isEmpty else { return 1 }
            var i = samples.count - 1
            while i > 0, samples[i].distance - samples[i - 1].distance >= SpeedProfile.wobble { i -= 1 }
            var usual = 0.0, real = 0.0, metres = 0.0
            var j = i + 1
            while j < samples.count - 1 {
                defer { j += 1 }
                let a = samples[j], b = samples[j + 1]
                let ds = b.distance - a.distance, dt = b.time - a.time
                if ds < SpeedProfile.wobble || !(dt > 0) || dt > 45 { continue }
                usual += usualTime(k, a.distance, b.distance)
                real += dt
                metres += ds
            }
            guard real > 0, usual > 0 else { return 1 }
            let measured = SpeedProfile.clamp(usual / real, SpeedProfile.paceMin, SpeedProfile.paceMax)
            return 1 + (measured - 1) * (metres / (metres + trust))
        }

        /// The train rolled on from `from`: where it is every `step` seconds from its report's
        /// time to `horizon` seconds past it.
        func roll(_ from: Start) -> [Double] {
            let count = Int((SpeedProfile.horizon / SpeedProfile.step).rounded()) + 1
            var out = [Double](repeating: from.s, count: count)
            guard from.moving, from.next > 0, from.next < stops.count else { return out }
            var s = from.s, v = from.v
            let k = from.next - 1
            let stop = stops[from.next]
            let r0 = from.pace
            for i in 1..<count {
                let room = stop - s
                if room <= 0.05 {
                    for j in i..<count { out[j] = s }
                    break
                }
                let t = Double(i) * SpeedProfile.step
                // Its share of the usual speed: from what it's doing now, drifting to its pace; that drifting back to 1.
                let r = from.instant > 0
                    ? r0 + (from.now - r0) * exp(-t / from.instant)
                    : 1 + (r0 - 1) * exp(-t / SpeedProfile.paceFade)
                let usual = max(from.lean * r * self.usual(k, s), SpeedProfile.creep)
                let next = max(0, min(usual, v + accel * SpeedProfile.step, (2 * brake * room).squareRoot()))
                s = min(stop, s + (v + next) / 2 * SpeedProfile.step)
                v = next
                out[i] = s
            }
            return out
        }
    }
}

/// Where the speed profile draws one train, from one second to the next: rolled on
/// from its newest report, catching up to each new one smoothly (over 2 to 6
/// seconds, faster for a bigger gap), and never moving back while the train moves.
/// (The watcher's `Watched.profiled`, worker/src/watch.js.)
final class ProfiledTrain {
    private var plan: SpeedProfile.Plan?
    private var planKey = ""
    /// The time (seconds since 2001) of the report it was last rolled on from.
    private var from: Double?
    private var path: [Double]?
    private var held = 0.0
    private var moving = false
    private var offset = 0.0
    private var since = 0.0
    private var span = 2.0
    private var last: Double?

    init() {}

    /// Forgets where it was drawn (it has no live position, or is off its line).
    func reset() {
        from = nil
        path = nil
        moving = false
        offset = 0
        last = nil
    }

    /// The speed profile's plan for `run` (worked out once per run, line and train length).
    func plan(for run: TrainRun, line: String, cars: Int?, profile: SpeedProfile) -> SpeedProfile.Plan {
        let key = "\(line)|\(run.codes.joined(separator: ","))|\(cars.map { String($0) } ?? "")|\(run.length)"
        if let plan, key == planKey { return plan }
        let plan = SpeedProfile.Plan(profile: profile, run: run, line: line, cars: cars)
        self.plan = plan
        planKey = key
        return plan
    }

    private func target(at time: Double) -> Double {
        guard let path, let from else { return held }
        return SpeedProfile.rolled(path, at: time - from)
    }

    private func drawn(at time: Double) -> Double {
        target(at: time) + offset * max(0, 1 - (time - since) / span)
    }

    /// Metres along the run the train is drawn at `time` (seconds since 2001), by its reports
    /// on the run's track (`track`, with at least one sample).
    func distance(on track: TrainReplay.Track, plan: SpeedProfile.Plan, at time: Double,
                  options: SpeedProfile.Options = .init()) -> Double {
        guard let latest = track.samples.last else { return last ?? 0 }
        if from != latest.time {
            // Where it would be drawn now by what it had: the new roll takes over from there.
            let was = from == nil ? nil : drawn(at: time)
            let start = plan.start(track.samples, track.slopes, moving: track.isMoving, options: options)
            path = start.moving ? plan.roll(start) : nil
            held = latest.distance
            moving = start.moving
            from = latest.time
            offset = was.map { $0 - target(at: time) } ?? 0
            since = time
            span = SpeedProfile.catchUp(offset)
        }
        var value = drawn(at: time)
        if moving, let last, value < last { value = last }
        last = value
        return value
    }
}
