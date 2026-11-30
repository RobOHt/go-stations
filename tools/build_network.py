#!/usr/bin/env python3
"""Build Departures/Resources/network.json from the official GO Transit GTFS feed.

The app bundles this file so the map (track shapes, stations, official line
colours) works instantly and offline. Re-run it whenever Metrolinx publishes a
new feed (roughly every 6 weeks) or when lines/stations change.

Usage:
    python3 tools/build_network.py                    # downloads the official feed
    python3 tools/build_network.py --input GO-GTFS.zip
    python3 tools/build_network.py --output Departures/Resources/network.json

Data: Metrolinx GTFS, Open Government Licence – Ontario.
"""
import argparse
import csv
import io
import json
import math
import sys
import zipfile
from collections import defaultdict
from datetime import datetime, timezone
from urllib.request import urlopen

OFFICIAL_URL = "https://assets.metrolinx.com/raw/upload/Documents/Metrolinx/Open%20Data/GO-GTFS.zip"

# GTFS route_short_name -> code the Metrolinx Open Data API uses for that line.
API_LINE_CODE = {"KI": "GT"}

SIMPLIFY_METERS = 6.0     # Douglas-Peucker tolerance
COVERED_METERS = 25.0     # a shape fully within this distance of another is redundant


def parse_args():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", default=OFFICIAL_URL, help="GTFS zip path or URL")
    ap.add_argument("--output", default="Departures/Resources/network.json")
    ap.add_argument("--refine", action="store_true",
                    help="only end the lines at their stations in an existing --output file")
    return ap.parse_args()


def open_zip(src):
    if src.startswith("http"):
        print("Downloading", src, file=sys.stderr)
        return zipfile.ZipFile(io.BytesIO(urlopen(src, timeout=300).read()))
    return zipfile.ZipFile(src)


def rows(z, name):
    with z.open(name) as f:
        yield from csv.DictReader(io.TextIOWrapper(f, encoding="utf-8-sig", newline=""))


# --- geometry ---------------------------------------------------------------

def to_xy(lat, lon, lat0):
    k = 111_320.0
    return (lon * k * math.cos(math.radians(lat0)), lat * 110_540.0)


def seg_dist(p, a, b):
    ax, ay = a
    bx, by = b
    px, py = p
    dx, dy = bx - ax, by - ay
    if dx == 0 and dy == 0:
        return math.hypot(px - ax, py - ay)
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def simplify(points, tol, lat0):
    """Iterative Douglas-Peucker on (lat, lon) points, tolerance in metres."""
    if len(points) < 3:
        return points
    xy = [to_xy(la, lo, lat0) for la, lo in points]
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        i, j = stack.pop()
        best, idx = 0.0, -1
        for k in range(i + 1, j):
            d = seg_dist(xy[k], xy[i], xy[j])
            if d > best:
                best, idx = d, k
        if best > tol and idx > 0:
            keep[idx] = True
            stack.append((i, idx))
            stack.append((idx, j))
    return [p for p, k in zip(points, keep) if k]


class SegmentIndex:
    """Grid index of a polyline's segments for fast point-to-line distance."""

    CELL = 200.0

    def __init__(self, xy):
        self.cells = defaultdict(list)
        for a, b in zip(xy, xy[1:]):
            x0, x1 = sorted((a[0], b[0]))
            y0, y1 = sorted((a[1], b[1]))
            for cx in range(int(x0 // self.CELL) - 1, int(x1 // self.CELL) + 2):
                for cy in range(int(y0 // self.CELL) - 1, int(y1 // self.CELL) + 2):
                    self.cells[(cx, cy)].append((a, b))

    def distance(self, p):
        segs = self.cells.get((int(p[0] // self.CELL), int(p[1] // self.CELL)))
        if not segs:
            return float("inf")
        return min(seg_dist(p, a, b) for a, b in segs)


def drop_covered(paths, lat0):
    """Remove paths that lie entirely on top of a longer path of the same line."""
    paths = sorted(paths, key=len, reverse=True)
    kept, kept_idx = [], []
    for path in paths:
        xy = [to_xy(la, lo, lat0) for la, lo in path]
        if any(all(ix.distance(p) <= COVERED_METERS for p in xy) for ix in kept_idx):
            continue
        kept.append(path)
        kept_idx.append(SegmentIndex(xy))
    return kept


# --- ending the lines at their stations -------------------------------------
# GTFS shapes run on past a line's last stations into yards (Union, Old Elm), and
# some stop short of Union. Each line's tracks are cut at their first and last
# stations and joined to the station's place on the line: the closest point to
# the station on its lines' tracks, where the app draws its dot. This uses the
# app's own flat projection (CommutePlanner.Point) and the same rule as
# TrackGeometry, so every line ends exactly under the dot.

APP_METRES_PER_DEGREE = 6371000 * math.pi / 180
APP_COS = math.cos(math.radians(43.7))
APP_SNAP = 600.0          # CommutePlanner.snap: a station this close to a track is on it


def app_xy(lat, lon):
    return (lon * APP_COS * APP_METRES_PER_DEGREE, lat * APP_METRES_PER_DEGREE)


def app_latlon(p):
    return (p[1] / APP_METRES_PER_DEGREE, p[0] / (APP_COS * APP_METRES_PER_DEGREE))


class Track:
    """A path in the app's projection, with the distance along it at each point."""

    def __init__(self, path):
        self.xy = [app_xy(la, lo) for la, lo in path]
        self.cum = [0.0]
        for a, b in zip(self.xy, self.xy[1:]):
            self.cum.append(self.cum[-1] + math.dist(a, b))

    def project(self, p):
        """Distance to the closest point, and how far along the path it is (as the app does)."""
        best = None
        for i in range(len(self.xy) - 1):
            a, b = self.xy[i], self.xy[i + 1]
            vx, vy = b[0] - a[0], b[1] - a[1]
            vv = vx * vx + vy * vy
            t = min(max(((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / vv, 0.0), 1.0) if vv > 0 else 0.0
            d = math.dist(p, (a[0] + vx * t, a[1] + vy * t))
            if best is None or d < best[0]:
                best = (d, self.cum[i] + (self.cum[i + 1] - self.cum[i]) * t)
        return best

    def point(self, s):
        s = min(max(s, 0.0), self.cum[-1])
        i = 0
        while i < len(self.xy) - 2 and self.cum[i + 1] < s:
            i += 1
        length = self.cum[i + 1] - self.cum[i]
        u = 0.0 if length <= 0 else (s - self.cum[i]) / length
        a, b = self.xy[i], self.xy[i + 1]
        return (a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u)

    def piece(self, s0, s1):
        inside = [p for p, c in zip(self.xy, self.cum) if s0 < c < s1]
        return [self.point(s0)] + inside + [self.point(s1)]


def end_at_stations(lines_out, stations_out):
    position = {s["code"]: app_xy(s["lat"], s["lon"]) for s in stations_out}
    serving = defaultdict(set)
    for line in lines_out:
        for pattern in line["patterns"]:
            for code in pattern:
                serving[code].add(line["code"])
    tracks = {line["code"]: [Track(path) for path in line["paths"]] for line in lines_out}

    # Where each station's dot goes: the closest point on its lines' tracks.
    dot = {}
    for code, p in position.items():
        best = None
        for line in sorted(serving[code]):
            for track in tracks.get(line, []):
                d, s = track.project(p)
                if d <= APP_SNAP and (best is None or d < best[0]):
                    best = (d, track.point(s))
        if best:
            dot[code] = best[1]

    moved = 0.0
    for line in lines_out:
        codes = {code for pattern in line["patterns"] for code in pattern if code in dot}
        paths = []
        for path, track in zip(line["paths"], tracks[line["code"]]):
            hits = sorted((s, code) for code in codes
                          for d, s in [track.project(position[code])] if d <= APP_SNAP)
            if len(hits) < 2:
                paths.append(path)
                continue
            (s0, first), (s1, last) = hits[0], hits[-1]
            moved += track.cum[-1] - (s1 - s0)
            points = [dot[first]] + track.piece(s0, s1) + [dot[last]]
            kept = [points[0]]
            for q in points[1:]:
                if math.dist(q, kept[-1]) > 0.05:
                    kept.append(q)
            out = []
            for k, q in enumerate(kept):
                la, lo = app_latlon(q)
                # The ends to the dots exactly; the rest as before.
                digits = 7 if k in (0, len(kept) - 1) else 5
                out.append([round(la, digits), round(lo, digits)])
            paths.append(out)
        line["paths"] = paths
    return moved


# --- tidying the shapes -----------------------------------------------------
# GO's shapes double back on themselves here and there: past a joint by tens of
# metres, back, then on again. The map draws that as a fold in the line, and a
# train laid along it doubles back. And a line's shapes run over the same track
# a few metres apart from each other (up to 25 m, near Union), which the map
# draws as two or three lines side by side. Both are taken out here.

FOLD_DEGREES = 120.0      # a turn sharper than this at one point is the shape doubling back,
FOLD_METERS = 300.0       # over a stretch no longer than this
# A path this close to a longer one of its line is on the same track: shapes of the
# same track differ by up to about 5 m, and where two tracks part at a junction
# they're 15 m or more apart (laying them together would move the junction).
SHARED_METERS = 12.0


def turn_degrees(a, b, c):
    """How sharply a-b-c turns at b: 0 is straight on, 180 straight back."""
    u = (b[0] - a[0], b[1] - a[1])
    v = (c[0] - b[0], c[1] - b[1])
    nu, nv = math.hypot(*u), math.hypot(*v)
    if nu < 0.5 or nv < 0.5:
        return 0.0
    cos = (u[0] * v[0] + u[1] * v[1]) / (nu * nv)
    return math.degrees(math.acos(max(-1.0, min(1.0, cos))))


def unfold(path):
    """`path` without the points where it doubles back on itself. Its ends stay."""
    xy = [app_xy(la, lo) for la, lo in path]
    keep = list(range(len(path)))
    i = 1
    while i < len(keep) - 1:
        a, b, c = xy[keep[i - 1]], xy[keep[i]], xy[keep[i + 1]]
        if turn_degrees(a, b, c) > FOLD_DEGREES and min(math.dist(a, b), math.dist(b, c)) <= FOLD_METERS:
            del keep[i]
            i = max(i - 1, 1)
        else:
            i += 1
    return [path[k] for k in keep]


def lay_on(path, track):
    """`path` with every stretch of it on `track`'s line (each point within
    SHARED_METERS, two points or more) replaced by that stretch of `track` itself."""
    xy = [app_xy(la, lo) for la, lo in path]
    hits = [track.project(p) for p in xy]
    out = []
    i = 0
    while i < len(path):
        j = i
        while j + 1 < len(path) and hits[i][0] <= SHARED_METERS and hits[j + 1][0] <= SHARED_METERS:
            j += 1
        along = [hits[k][1] for k in range(i, j + 1)]
        forward = all(b >= a - 1.0 for a, b in zip(along, along[1:]))
        backward = all(b <= a + 1.0 for a, b in zip(along, along[1:]))
        if j == i or not (forward or backward):
            out.append(path[i])
            i += 1
            continue
        s0, s1 = along[0], along[-1]
        piece = track.piece(min(s0, s1), max(s0, s1))
        if s1 < s0:
            piece.reverse()
        laid = []
        for k, q in enumerate(piece):
            if k == 0 and i == 0:
                laid.append(path[0])            # the path's own end (a station's dot) stays
            elif k == len(piece) - 1 and j == len(path) - 1:
                laid.append(path[-1])
            else:
                la, lo = app_latlon(q)
                laid.append([round(la, 5), round(lo, 5)])
        out.extend(laid)
        i = j + 1
    tidy = [out[0]]
    for point in out[1:]:
        if math.dist(app_xy(*point), app_xy(*tidy[-1])) > 0.05:
            tidy.append(point)
    return tidy


def tidy_lines(lines_out, lat0=43.7):
    """Unfolds each line's paths, drops any that now lie on a longer one, and lays
    their shared stretches on the longest's track. Returns what it did, to report."""
    folds = dropped = laid = 0
    for line in lines_out:
        paths = []
        for path in line["paths"]:
            unfolded = unfold(path)
            folds += len(path) - len(unfolded)
            paths.append(unfolded)
        kept = drop_covered(paths, lat0)
        dropped += len(paths) - len(kept)
        kept.sort(key=lambda path: Track(path).cum[-1], reverse=True)
        for k in range(1, len(kept)):
            before = kept[k]
            for main in kept[:k]:
                kept[k] = lay_on(kept[k], Track(main))
            laid += kept[k] != before
        line["paths"] = kept
    return folds, dropped, laid


# --- main -------------------------------------------------------------------

def main():
    args = parse_args()
    if args.refine:
        with open(args.output, encoding="utf-8") as f:
            out = json.load(f)
        moved = end_at_stations(out["lines"], out["stations"])
        folds, dropped, laid = tidy_lines(out["lines"])
        with open(args.output, "w", encoding="utf-8") as f:
            json.dump(out, f, separators=(",", ":"), ensure_ascii=False)
        print(f"Ended the lines at their stations ({moved / 1000:.1f} km of track past them); "
              f"{folds} points where a shape doubled back taken out, {dropped} shapes on top of another dropped, "
              f"{laid} laid on a longer one's track -> {args.output}", file=sys.stderr)
        return

    z = open_zip(args.input)

    routes = {r["route_id"]: r for r in rows(z, "routes.txt") if r["route_type"] == "2"}
    rail_trips = {t["trip_id"]: t for t in rows(z, "trips.txt") if t["route_id"] in routes}

    stop_seq = defaultdict(list)
    for st in rows(z, "stop_times.txt"):
        if st["trip_id"] in rail_trips:
            stop_seq[st["trip_id"]].append((int(st["stop_sequence"]), st["stop_id"]))

    route_short = {rid: r["route_short_name"] for rid, r in routes.items()}
    patterns = defaultdict(set)
    station_lines = defaultdict(set)
    shapes_by_line = defaultdict(set)
    for trip_id, seq in stop_seq.items():
        trip = rail_trips[trip_id]
        code = route_short[trip["route_id"]]
        codes = tuple(c for _, c in sorted(seq))
        patterns[code].add(codes)
        for c in codes:
            station_lines[c].add(code)
        if trip["shape_id"]:
            shapes_by_line[code].add(trip["shape_id"])

    stops = {s["stop_id"]: s for s in rows(z, "stops.txt") if s["stop_id"] in station_lines}

    wanted = {sid for ids in shapes_by_line.values() for sid in ids}
    raw_shapes = defaultdict(list)
    for p in rows(z, "shapes.txt"):
        if p["shape_id"] in wanted:
            raw_shapes[p["shape_id"]].append(
                (int(p["shape_pt_sequence"]), float(p["shape_pt_lat"]), float(p["shape_pt_lon"]))
            )

    lat0 = 43.7
    line_order = ["LW", "MI", "KI", "BR", "RH", "ST", "LE"]
    lines_out = []
    for rid, r in sorted(routes.items(), key=lambda kv: line_order.index(kv[1]["route_short_name"])
                         if kv[1]["route_short_name"] in line_order else 99):
        code = r["route_short_name"]
        paths = []
        for sid in sorted(shapes_by_line[code]):
            pts = [(la, lo) for _, la, lo in sorted(raw_shapes[sid])]
            if len(pts) >= 2:
                paths.append(unfold(simplify(pts, SIMPLIFY_METERS, lat0)))
        paths = drop_covered(paths, lat0)
        # Keep only maximal stop patterns (drop ones that are contiguous slices of another).
        pats = sorted({p for p in patterns[code]}, key=len, reverse=True)
        lines_out.append({
            "code": code,
            "apiCode": API_LINE_CODE.get(code, code),
            "name": r["route_long_name"],
            "color": r["route_color"].upper(),
            "paths": [[[round(la, 5), round(lo, 5)] for la, lo in path] for path in paths],
            "patterns": [list(p) for p in pats],
        })

    def clean(name):
        name = name.strip()
        if name == "Union Station GO":
            return "Union Station"
        return name[:-3] if name.endswith(" GO") else name

    stations_out = []
    for sid, s in sorted(stops.items(), key=lambda kv: kv[1]["stop_name"]):
        stations_out.append({
            "code": sid,
            "name": clean(s["stop_name"]),
            "lat": round(float(s["stop_lat"]), 6),
            "lon": round(float(s["stop_lon"]), 6),
            "lines": [c for c in line_order if c in station_lines[sid]],
            "accessible": s.get("wheelchair_boarding", "") == "1",
        })

    end_at_stations(lines_out, stations_out)
    tidy_lines(lines_out)

    feed_version = ""
    try:
        feed_version = next(rows(z, "feed_info.txt")).get("feed_version", "")
    except (KeyError, StopIteration):
        pass

    out = {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "feedVersion": feed_version,
        "lines": lines_out,
        "stations": stations_out,
    }
    with open(args.output, "w", encoding="utf-8") as f:
        json.dump(out, f, separators=(",", ":"), ensure_ascii=False)

    n_pts = sum(len(p) for l in lines_out for p in l["paths"])
    print(f"{len(lines_out)} lines, {len(stations_out)} stations, "
          f"{sum(len(l['paths']) for l in lines_out)} paths / {n_pts} points -> {args.output}",
          file=sys.stderr)


if __name__ == "__main__":
    main()
