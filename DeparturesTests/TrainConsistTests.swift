import Foundation
import Testing
@testable import Departures

/// How a train is laid out to scale on the map: its locomotive where GO's GPS has
/// it, at the train's east end as at Union, and its coaches stretching on from it.
@Suite("A train to scale")
struct TrainConsistTests {
    typealias Point = TrackGeometry.Point

    /// Union at the origin; Exhibition 2 km west of it and Port Credit 18 km west;
    /// Danforth 6 km east and Pickering 34 km east; Oriole 15 km north.
    static let places: [String: Point] = [
        "UN": Point(x: 0, y: 0), "EX": Point(x: -2_000, y: 0), "PO": Point(x: -18_000, y: 0),
        "DA": Point(x: 6_000, y: 500), "PI": Point(x: 34_000, y: 4_000), "OR": Point(x: 800, y: 15_000),
    ]

    static func leads(_ line: String, _ codes: [String]) -> Bool {
        TrainConsist.locomotiveLeads(line: line, codes: codes) { Self.places[$0] }
    }

    @Test("on a line that leaves Union westward, the locomotive leads in and pushes out")
    func westOfUnion() {
        #expect(Self.leads("LW", ["PO", "EX", "UN"]))
        #expect(!Self.leads("LW", ["UN", "EX", "PO"]))
        // A run that doesn't reach Union: by which end is nearer it.
        #expect(Self.leads("LW", ["PO", "EX"]))
        #expect(!Self.leads("LW", ["EX", "PO"]))
        for line in ["MI", "KI", "BR"] {
            #expect(Self.leads(line, ["PO", "EX", "UN"]), "\(line) in")
            #expect(!Self.leads(line, ["UN", "EX", "PO"]), "\(line) out")
        }
    }

    @Test("on a line that leaves Union eastward, the locomotive leads out and pushes in")
    func eastOfUnion() {
        #expect(Self.leads("LE", ["UN", "DA", "PI"]))
        #expect(!Self.leads("LE", ["PI", "DA", "UN"]))
        #expect(!Self.leads("LE", ["PI", "DA"]))
        #expect(Self.leads("LE", ["DA", "PI"]))
        // Richmond Hill and Stouffville trains leave Union east before they turn north.
        #expect(Self.leads("RH", ["UN", "OR"]))
        #expect(!Self.leads("RH", ["OR", "UN"]))
        #expect(Self.leads("ST", ["UN", "DA"]))
        #expect(!Self.leads("ST", ["DA", "UN"]))
    }

    @Test("a train running through Union has its locomotive in front going east")
    func throughUnion() {
        #expect(Self.leads("LW", ["EX", "UN", "DA"]))
        #expect(Self.leads("LE", ["EX", "UN", "DA"]))
        #expect(!Self.leads("LW", ["DA", "UN", "EX"]))
        #expect(!Self.leads("LE", ["DA", "UN", "EX"]))
    }

    /// The tables learned from the watcher's archive say where trains stop at each
    /// station going each way (`stops`: the median of GO's fix less the station's
    /// spot along the run, so positive past it). With the locomotive in front, a
    /// train stopped at the platform has its fix past the spot; pushing, short of it.
    @Test("the archive agrees: on every line and pattern, trains stop with GO's fix where the locomotive is")
    @MainActor
    func archiveAgrees() throws {
        let url = try #require(Bundle.main.url(forResource: "speed-profile", withExtension: "json"))
        let tables = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        let stops = try #require(tables["stops"] as? [String: [Any]])
        let geometry = StartupStation.geometry
        var checked: Set<String> = []
        for line in RailNetwork.shared.lines {
            for pattern in line.patterns where pattern.count >= 3 {
                for codes in [pattern, Array(pattern.reversed())] {
                    let run = TrainRun(line: line.code, codes: codes, geometry: geometry)
                    var stands: [Double] = []
                    for (k, code) in codes.enumerated() {
                        let entry = stops["\(line.code)|\(code)|\(SpeedProfile.way(on: run, at: k))"] ?? []
                        if entry.count >= 2, let rel = (entry[0] as? NSNumber)?.doubleValue,
                           let count = (entry[1] as? NSNumber)?.intValue, count >= 5 {
                            stands.append(rel)
                        }
                    }
                    guard stands.count >= 3 else { continue }
                    let sorted = stands.sorted()
                    let half = sorted.count / 2
                    let median = sorted.count % 2 == 1 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2
                    let leads = TrainConsist.locomotiveLeads(line: line.code, codes: codes) { geometry.station($0) }
                    #expect((median > 0) == leads,
                            "\(line.code) \(codes.first ?? "") to \(codes.last ?? ""): stops \(Int(median)) m from the spot")
                    checked.insert(line.code)
                }
            }
        }
        #expect(checked.isSuperset(of: ["LW", "MI", "KI", "BR", "RH", "ST", "LE"]), "checked \(checked.sorted())")
    }

    @Test("the coaches trail behind a locomotive that leads, and run on ahead of one that pushes")
    func layout() {
        let anchor = 1_000.0
        let leading = TrainConsist(coaches: 12, locomotiveLeads: true).vehicles(at: anchor)
        #expect(leading.count == 13)
        #expect(leading[0].kind == .locomotive)
        #expect(abs(leading[0].middle - anchor) < 0.001)
        #expect(leading.last?.kind == .cabCar)
        #expect(leading.dropFirst().allSatisfy { $0.to <= anchor })
        let length = TrainConsist.locomotiveLength + 12 * TrainConsist.coachLength
        #expect(abs((leading.last?.from ?? 0) - (anchor + TrainConsist.locomotiveLength / 2 - length)) < 0.001)

        let pushing = TrainConsist(coaches: 10, locomotiveLeads: false).vehicles(at: anchor)
        #expect(pushing.count == 11)
        #expect(pushing.dropFirst().allSatisfy { $0.from >= anchor })
        #expect(pushing.last?.kind == .cabCar)
        // The cab car drives from the front.
        #expect(pushing.last?.leadsAhead == true)
        #expect(pushing[0].leadsAhead == false)
    }

    @Test("a train GO doesn't give the coaches of is a full-length one")
    func unknownLength() {
        #expect(TrainConsist(coaches: nil, locomotiveLeads: true).coaches == TrainConsist.usualCoaches)
        #expect(TrainConsist(coaches: 0, locomotiveLeads: true).coaches == 1)
    }

    @Test("the worker's coach count comes through with each train, and its absence doesn't cost the train")
    func coachesFromTheWorker() throws {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        let with = #"{"trip":"1041","line":"LW","lat":43.6,"lon":-79.4,"time":1764000000,"cars":10}"#
        let without = #"{"trip":"1043","line":"LW","lat":43.6,"lon":-79.4,"time":1764000000}"#
        #expect(try decoder.decode(LiveTrain.self, from: Data(with.utf8)).cars == 10)
        #expect(try decoder.decode(LiveTrain.self, from: Data(without.utf8)).cars == nil)
    }

    @Test("a track shape that zigzags back on itself doesn't fold the train's pill over")
    @MainActor
    func zigzag() {
        // East 100 m, back west 60 m, then on east again (as GO's shapes did in places).
        var points: [Point] = []
        for x in stride(from: 0.0, through: 100, by: 8) { points.append(Point(x: x, y: 0)) }
        for x in stride(from: 92.0, through: 40, by: -8) { points.append(Point(x: x, y: 2)) }
        for x in stride(from: 48.0, through: 300, by: 8) { points.append(Point(x: x, y: 4)) }
        let kept = TrainModel.forwardOnly(points)
        #expect(zip(kept, kept.dropFirst()).allSatisfy { $1.x > $0.x })
        #expect(kept.last?.x == 296)
        // A curve is kept whole.
        let curve = (0...20).map { i in Point(x: 300 * sin(Double(i) * 0.02), y: 300 * (1 - cos(Double(i) * 0.02))) }
        #expect(TrainModel.forwardOnly(curve).count == curve.count)
    }
}
