import Foundation
import Testing
@testable import Departures

/// The speed profile (SpeedProfile.swift) the app draws trains by, against the
/// watcher's own JavaScript (worker/src/profile.js), which scores it: the numbers
/// below are what the JavaScript gives for the same made-up trains (worked out by
/// tools/profile_golden.mjs), so the two stay the same, line for line.
@Suite("The speed profile")
struct SpeedProfileTests {
    typealias Point = TrackGeometry.Point

    /// A made-up line: due east from AA through BB to CC, 0.05° of longitude apart.
    static let codes = ["AA", "BB", "CC"]
    static let west = -79.6
    static let apart = 0.05
    static let latitude = 43.6
    static let run = TrainRun(codes: codes) { a, b in
        guard let i = codes.firstIndex(of: a), let j = codes.firstIndex(of: b) else { return nil }
        return CommutePlanner.Path([Point(latitude: latitude, longitude: west + apart * Double(i)),
                                    Point(latitude: latitude, longitude: west + apart * Double(j))])
    }
    /// Trains stand 80 m short of BB going east (150 m for 6 coaches), 60 m short of AA, and at CC
    /// (never seen) at the line's 40 m short; AA to BB has its own speeds, with a slow stretch.
    static let tables = #"{"bin":25,"before":300,"lines":{"LW":{"accel":0.5,"brake":0.6,"top":25,"stop":-40}},"stops":{"LW|BB|+":[-80,40,{"6":-150}],"LW|AA|+":[-60,40]},"stretches":{"LW|AA|BB":[30,[0,0,0,0,0,0,0,0,0,0,45,65,81,94,105,115,125,133,142,149,157,164,170,177,183,189,195,201,206,212,217,222,227,232,237,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,150,150,150,150,150,150,150,150,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,240,235,229,223,217,210,204,197,190,182,175,166,158,149,140,129,118,106,92,76,55,15,0,0,0,0,0,0,0]]}}"#
    static let profile = SpeedProfile(data: Data(tables.utf8))
    static let plan = SpeedProfile.Plan(profile: profile, run: run, line: "LW", cars: 12)
    static let options = SpeedProfile.Options()

    static func samples(_ points: [(time: Double, distance: Double)]) -> [TrainReplay.Sample] {
        points.map { TrainReplay.Sample(time: $0.time, distance: $0.distance, off: 0, stop: 1, isAt: false) }
    }

    static func close(_ a: Double, _ b: Double, _ within: Double = 1e-6) -> Bool { abs(a - b) <= within }

    @Test("stops where the tables say, by train length; a station never seen at the line's own")
    func stops() {
        #expect(Self.close(Self.run.starts[1], 4019.513937790878, 1e-3))
        #expect(SpeedProfile.way(on: Self.run, at: 1) == "+")
        #expect(Self.close(Self.plan.stops[0], -60.0, 1e-3))
        #expect(Self.close(Self.plan.stops[1], 3939.513937790878, 1e-3))
        #expect(Self.close(Self.plan.stops[2], 7999.027875582688, 1e-3))
        let six = SpeedProfile.Plan(profile: Self.profile, run: Self.run, line: "LW", cars: 6)
        #expect(Self.close(six.stops[1], Self.run.starts[1] - 150, 1e-6))
        // A line the tables don't have: the defaults.
        #expect(Self.profile.line("XX") == SpeedProfile.defaultLine)
    }

    @Test("the usual speed along a stretch: its own speeds, and the simple shape beyond them")
    func usual() {
        for (s, expected) in [
            (100.0, 12.0),
            (1000.0, 24.0),
            (1600.0, 15.0),
            (2500.0, 24.0),
            (-100.0, 0.0),
            (3719.513937790878, 15.54749823952839),
        ] {
            #expect(Self.close(Self.plan.usual(0, s), expected, 1e-6), "at \(s) m")
        }
    }

    @Test("rolled on mid-stretch from the share of the usual speed it's doing, at 97% of it")
    func cruising() {
        let samples = Self.samples(([0, 10, 20, 30, 40, 50] as [Double]).map { (time: $0, distance: 400 + 22 * $0) })
        let start = Self.plan.start(samples, TrainReplay.slopes(samples), moving: true, options: Self.options)
        #expect(start.moving && start.next == 1 && !start.setOff)
        #expect(Self.close(start.v, 21.34))
        #expect(Self.close(start.pace, 0.9483576647497439))
        #expect(Self.close(start.now, 1.1282051282051282))
        let path = Self.plan.roll(start)
        #expect(path.count == 81)
        for (index, expected) in zip([0, 10, 20, 40, 80], [1500.0, 1585.8606371181222, 1667.145753510436, 1846.9931550190827, 2328.2969815019787]) {
            #expect(Self.close(path[index], expected, 1e-6), "\(index) steps on")
        }
        #expect(zip(path, path.dropFirst()).allSatisfy { $0 <= $1 }, "never back")
        #expect(path.allSatisfy { $0 <= Self.plan.stops[1] }, "never past where trains stand")
    }

    @Test("just set off from a stand: the usual speed that far out, not a crawl")
    func settingOff() {
        let stand = Self.plan.stops[1]
        let at = { (t: Double) in t <= 60 ? stand : stand + 0.25 * (t - 60) * (t - 60) }
        let samples = Self.samples(([0, 10, 20, 30, 40, 50, 60, 66, 76] as [Double]).map { (time: $0, distance: at($0)) })
        let start = Self.plan.start(samples, TrainReplay.slopes(samples), moving: true, options: Self.options)
        #expect(start.moving && start.setOff && start.next == 2)
        #expect(Self.close(start.v, 7.76))
        let path = Self.plan.roll(start)
        for (index, expected) in zip([0, 10, 20, 40, 80], [4003.513937790878, 4046.962037851488, 4101.839452348676, 4246.238645434361, 4670.808392019909]) {
            #expect(Self.close(path[index], expected, 1e-6), "\(index) steps on")
        }
    }

    @Test("just set off slower than usual: rolled on at its pace since, not the usual speed")
    func settingOffSlowly() {
        let stand = Self.plan.stops[1]
        // Off at 0.35 m/s² where the line's usual is 0.5.
        let at = { (t: Double) in t <= 60 ? stand : stand + 0.175 * (t - 60) * (t - 60) }
        let samples = Self.samples(([0, 10, 20, 30, 40, 50, 60, 70, 80, 90] as [Double]).map { (time: $0, distance: at($0)) })
        let start = Self.plan.start(samples, TrainReplay.slopes(samples), moving: true, options: Self.options)
        #expect(start.moving && start.setOff && start.next == 2)
        #expect(Self.close(start.pace, 0.9005050501181913))
        #expect(Self.close(start.now, 0.9005050501181913))
        #expect(Self.close(start.v, 10.962211226282644))
        let path = Self.plan.roll(start)
        for (index, expected) in zip([0, 10, 20, 40, 80], [4097.013937790878, 4155.9110754755275, 4224.849991462105, 4393.7868453441315, 4833.925667857643]) {
            #expect(Self.close(path[index], expected, 1e-6), "\(index) steps on")
        }
        // Without its pace since it set off: the usual speed there, faster than this train.
        var usual = Self.options
        usual.setPace = 0
        let atUsual = Self.plan.start(samples, TrainReplay.slopes(samples), moving: true, options: usual)
        #expect(atUsual.pace == 1 && atUsual.v > start.v)
    }

    @Test("a standing train stays where it is")
    func standing() {
        let samples = Self.samples(([0, 10, 20, 30] as [Double]).map { (time: $0, distance: 1000.0) })
        let start = Self.plan.start(samples, TrainReplay.slopes(samples), moving: false, options: Self.options)
        #expect(!start.moving)
        #expect(Self.plan.roll(start).allSatisfy { $0 == 1000 })
    }

    /// Fixes every 10 s, each reaching the app 5 s later (at most 12, none older than 5 minutes),
    /// drawn every second, as the watcher draws it: braking from 20 m/s to stand at BB, standing
    /// 2 minutes, then off at 0.5 m/s² to 25 m/s.
    @Test("drawn second by second as the watcher draws it: braking in, standing, setting off")
    func drawing() {
        let stand = Self.plan.stops[1]
        let v0 = 20.0, a = 0.55
        let brakeFrom = stand - v0 * v0 / (2 * a)
        let stopsAt = (brakeFrom - (stand - 2500)) / v0 + v0 / a
        func at(_ t: Double) -> Double {
            let d = stand - 2500 + v0 * t
            if d <= brakeFrom { return d }
            let u = t - (brakeFrom - (stand - 2500)) / v0
            if u < v0 / a { return brakeFrom + v0 * u - a * u * u / 2 }
            let w = t - stopsAt - 120
            return w <= 0 ? stand : stand + 0.25 * min(w, 50) * min(w, 50) + max(0, w - 50) * 25
        }
        let last = Int(stopsAt.rounded(.up))
        let fixes = stride(from: 0, through: last + 260, by: 10).map { (t: Double($0), x: at(Double($0))) }
        #expect(fixes.count == 41)
        let perDegree = Point(latitude: Self.latitude, longitude: Self.west + 1).x - Point(latitude: Self.latitude, longitude: Self.west).x
        let drawing = ProfiledTrain()
        var drawn: [Int: Double] = [:]
        for second in 6...(last + 250) {
            let t = Double(second)
            let reports = fixes.filter { $0.t + 5 <= t && t - $0.t < 300 }.suffix(12).map { fix in
                LiveTrain(trip: "LW42", line: "LW", lat: Self.latitude, lon: Self.west + fix.x / perDegree,
                          time: Date(timeIntervalSinceReferenceDate: fix.t), status: "to", stop: "BB", delay: 0,
                          moving: nil, course: nil)
            }
            guard let track = TrainReplay.track(of: Array(reports), on: Self.run), track.latest.away == nil,
                  !track.samples.isEmpty else { continue }
            let plan = drawing.plan(for: Self.run, line: "LW", cars: 12, profile: Self.profile)
            let value = drawing.distance(on: track, plan: plan, at: t)
            if second % 5 == 0 { drawn[second] = value }
        }
        let expected: [(Int, Double)] = [
            (10, 1439.513937789947),
            (15, 1439.513937789947),
            (20, 1796.6216655013843),
            (25, 1967.5084906774441),
            (30, 2035.4465339298285),
            (35, 2134.8033793956824),
            (40, 2235.06001470409),
            (45, 2333.9454910773925),
            (50, 2434.802335217037),
            (55, 2533.3735655274104),
            (60, 2634.618278440006),
            (65, 2732.965047277026),
            (70, 2834.480235860322),
            (75, 2932.6586585934524),
            (80, 3034.3728694099077),
            (85, 3132.4203562842363),
            (90, 3234.2869762441646),
            (95, 3332.229714429692),
            (100, 3434.1503169476205),
            (105, 3526.5886783309625),
            (110, 3616.798147793257),
            (115, 3691.328583720097),
            (120, 3798.6099687718774),
            (125, 3856.4459996125743),
            (130, 3894.820574463649),
            (135, 3923.8533501756674),
            (140, 3935.786951172845),
            (145, 3939.513937790878),
            (150, 3939.513937790878),
            (155, 3939.513937790878),
            (160, 3939.513937790878),
            (165, 3939.513937790878),
            (170, 3939.513937790878),
            (175, 3939.513937790878),
            (180, 3939.513937790878),
            (185, 3939.513937790878),
            (190, 3939.513937790878),
            (195, 3939.513937790878),
            (200, 3939.513937790878),
            (205, 3939.513937790878),
            (210, 3939.513937790878),
            (215, 3939.513937790878),
            (220, 3939.513937790878),
            (225, 3939.513937790878),
            (230, 3939.513937790878),
            (235, 3939.513937790878),
            (240, 3939.513937790878),
            (245, 3939.513937790878),
            (250, 3939.513937790878),
            (255, 3939.513937790878),
            (260, 3939.513937790878),
            (265, 3939.513937790878),
            (270, 3939.513937790878),
            (275, 3939.513937790878),
            (280, 3951.135838615708),
            (285, 3951.135838615708),
            (290, 4108.012942324764),
            (295, 4180.961535896701),
            (300, 4270.162039221801),
            (305, 4362.932650448965),
            (310, 4477.8228293003185),
            (315, 4594.792371554743),
            (320, 4726.657607575278),
            (325, 4847.903233484361),
            (330, 4992.968652656864),
            (335, 5121.495185665116),
            (340, 5228.6434219485545),
            (345, 5350.443049937633),
            (350, 5477.465968461545),
            (355, 5598.712901623463),
            (360, 5727.46623383411),
            (365, 5848.713490627064),
            (370, 5977.466452198718),
            (375, 6098.713975290713),
            (380, 6227.46663379163),
            (385, 6348.714378340685),
            (390, 6477.466786623364),
        ]
        #expect(drawn.count == expected.count)
        for (second, value) in expected {
            #expect(Self.close(drawn[second] ?? .nan, value, 1e-3), "at \(second) s: \(drawn[second] ?? .nan) m")
        }
    }

    @Test("the app's own tables load, and place a stop")
    func bundled() {
        let profile = SpeedProfile.shared
        let rates = profile.line("LW")
        #expect(rates != SpeedProfile.defaultLine, "learned rates for Lakeshore West")
        #expect(rates.top > 15 && rates.top < 45)
        #expect(profile.curve(line: "LW", from: "OA", to: "CL")?.isEmpty == false)
    }

    @Test("a catch-up takes 2 to 6 seconds, faster for a bigger gap")
    func catchUp() {
        #expect(SpeedProfile.catchUp(10) == 2)
        #expect(SpeedProfile.catchUp(-80) == 4)
        #expect(SpeedProfile.catchUp(500) == 6)
    }
}
