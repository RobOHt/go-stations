import Foundation
import Testing
@testable import Departures

/// How a train's reports become the path the app draws it along (`TrainReplay.track`),
/// against the watcher's own JavaScript (worker/src/replay.js, `track` and `onward`),
/// which has the same tests (worker/test/watch.test.js) on the same made-up line.
@Suite("A train's reports as its path")
struct TrainReplayTests {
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
    static var hop: Double { run.starts[1] }
    static let perDegree = Point(latitude: latitude, longitude: west + 1).x - Point(latitude: latitude, longitude: west).x

    /// A report `along` of the way from AA to BB (1 is at BB), `time` seconds after 2001.
    static func report(_ along: Double, at time: Double, status: String = "to", stop: String = "BB") -> LiveTrain {
        LiveTrain(trip: "LW42", line: "LW", lat: latitude, lon: west + apart * along,
                  time: Date(timeIntervalSinceReferenceDate: time), status: status, stop: stop, delay: 0,
                  moving: nil, course: nil)
    }

    /// A report `metres` east of AA.
    static func report(metres: Double, at time: Double) -> LiveTrain {
        LiveTrain(trip: "LW42", line: "LW", lat: latitude, lon: west + metres / perDegree,
                  time: Date(timeIntervalSinceReferenceDate: time), status: "to", stop: "BB", delay: 0,
                  moving: nil, course: nil)
    }

    @Test("a train still on its way to its first stop is followed back, not held where GO first had it")
    func goingBack() throws {
        // GO gives a train its trip 0.7 of the way from AA to BB, on its way back to AA (from a yard
        // past it, or the end of its last trip): about 80 m back every 10 s, then standing just past AA.
        let reports = (0..<45).map { i in Self.report(max(0.7 - 0.02 * Double(i), 0.04), at: Double(i) * 10, stop: "AA") }
        let back = try #require(TrainReplay.track(of: Array(reports[10..<22]), on: Self.run))
        let newest = try #require(back.samples.last).distance
        #expect(abs(newest - (0.7 - 0.02 * 21) * Self.hop) < 1, "where its newest report has it")
        #expect(!back.isMoving, "going back: nothing to carry it on by")
        let held = try #require(TrainReplay.along(back.samples, back.slopes, moving: back.isMoving, on: Self.run, at: 210 + 30))
        #expect(abs(held - newest) < 1, "held at its newest report")
        for i in 1..<back.samples.count {
            #expect(back.samples[i].distance <= back.samples[i - 1].distance + 0.5, "back as it went, never further back")
        }
        let standing = try #require(TrainReplay.track(of: Array(reports.suffix(12)), on: Self.run))
        let stands = try #require(standing.samples.last).distance
        #expect(abs(stands - 0.04 * Self.hop) < 1, "standing where it stands")
    }

    @Test("GPS wobble, and one report that strays back, still never take a train back")
    func wobble() throws {
        // Standing at BB with a few metres of wobble; one report 80 m back on its own.
        let at = [1, 1.002, 0.998, 1.001, 0.98, 1, 0.999]
        let reports = at.enumerated().map { Self.report($1, at: Double($0) * 10, status: "at") }
        let track = try #require(TrainReplay.track(of: reports, on: Self.run))
        for i in 1..<track.samples.count {
            #expect(track.samples[i].distance >= track.samples[i - 1].distance, "never back")
        }
        let last = try #require(track.samples.last).distance
        #expect(abs(last - 1.002 * Self.hop) < 1, "at the furthest it was")
    }

    @Test("a report that strays far ahead holds a train there for two reports at most")
    func strayAhead() throws {
        // At 20 m/s, reports 10 s apart: the fourth 600 m ahead of the train.
        func x(_ i: Int) -> Double { 500 + 200 * Double(i) + (i == 3 ? 600 : 0) }
        let reports = (0..<8).map { Self.report(metres: x($0), at: Double($0) * 10) }
        func last(_ count: Int) throws -> Double {
            try #require(TrainReplay.track(of: Array(reports.prefix(count)), on: Self.run)?.samples.last).distance
        }
        let one = try last(5), two = try last(6), on = try last(8)
        #expect(abs(one - x(3)) < 1, "one report behind it: held there for now")
        #expect(abs(two - x(5)) < 1, "two: where the train is")
        #expect(abs(on - x(7)) < 1, "and on from there")
    }
}
