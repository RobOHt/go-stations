// The app's track shapes (Departures/Resources/network.json): the map draws them,
// and the app and the watcher place trains along them. tools/build_network.py
// tidies GO's shapes; these check that what it wrote is tidy.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const network = JSON.parse(readFileSync(new URL("../../Departures/Resources/network.json", import.meta.url), "utf8"));

// The app's flat projection (CommutePlanner.Point), in metres.
const METRES_PER_DEGREE = (6371000 * Math.PI) / 180;
const COS = Math.cos((43.7 * Math.PI) / 180);
const xy = ([lat, lon]) => [lon * COS * METRES_PER_DEGREE, lat * METRES_PER_DEGREE];

const length = (points) => points.slice(1).reduce((sum, p, i) => sum + Math.hypot(p[0] - points[i][0], p[1] - points[i][1]), 0);

function distanceTo(p, points) {
  let best = Infinity;
  for (let i = 0; i + 1 < points.length; i++) {
    const [a, b] = [points[i], points[i + 1]];
    const [vx, vy] = [b[0] - a[0], b[1] - a[1]];
    const vv = vx * vx + vy * vy;
    const t = vv > 0 ? Math.min(Math.max(((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / vv, 0), 1) : 0;
    best = Math.min(best, Math.hypot(p[0] - (a[0] + vx * t), p[1] - (a[1] + vy * t)));
  }
  return best;
}

test("no line's track shape doubles back on itself", () => {
  const folds = [];
  for (const line of network.lines) {
    line.paths.forEach((path, index) => {
      const points = path.map(xy);
      for (let i = 1; i + 1 < points.length; i++) {
        const [a, b, c] = [points[i - 1], points[i], points[i + 1]];
        const u = [b[0] - a[0], b[1] - a[1]];
        const v = [c[0] - b[0], c[1] - b[1]];
        const [nu, nv] = [Math.hypot(...u), Math.hypot(...v)];
        if (nu < 0.5 || nv < 0.5) continue;
        const turn = (Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / (nu * nv)))) * 180) / Math.PI;
        // A track curves; it doesn't turn back at a point (the lines' ends at Union turn 116° at most).
        if (turn > 120) folds.push(`${line.code} path ${index}, point ${i} (${path[i]}): turns ${Math.round(turn)}°`);
      }
    });
  }
  assert.deepEqual(folds, []);
});

test("where a line's shapes run on the same track, they're one line, not two side by side", () => {
  const apart = [];
  for (const line of network.lines) {
    const paths = line.paths.map((path) => path.map(xy)).sort((a, b) => length(b) - length(a));
    for (let k = 1; k < paths.length; k++) {
      const shorter = paths[k];
      // Not a second copy of a longer one...
      assert.ok(paths.slice(0, k).every((longer) => !shorter.every((p) => distanceTo(p, longer) <= 25)),
        `${line.code}: a shape lies on top of a longer one`);
      // ...and laid exactly on it where they share track (12 m: tracks parting at a junction are further apart).
      for (const longer of paths.slice(0, k)) {
        for (const p of shorter) {
          const d = distanceTo(p, longer);
          if (d > 1 && d <= 12) apart.push(`${line.code}: ${d.toFixed(1)} m apart`);
        }
      }
    }
  }
  assert.deepEqual(apart, []);
});
