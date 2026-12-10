#!/usr/bin/env node
// Sums up tools/archive_scores.mjs's merged totals and the days' inventories as
// GitHub Actions notices (and plain text): how much is archived, and how each way
// of drawing a train did, overall, by time of the week, by phase and by line.
//
// Usage: node tools/archive_report.mjs [--json summary.json] merged.json inventory-*.json
//        (--json: every total's figures, without the histograms, as JSON too)

import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const jsonAt = args.indexOf("--json");
const jsonPath = jsonAt >= 0 ? args.splice(jsonAt, 2)[1] : null;
const [mergedPath, ...inventoryPaths] = args;
const { groups, clusters = {} } = JSON.parse(readFileSync(mergedPath, "utf8"));
const inventories = inventoryPaths.map((path) => JSON.parse(readFileSync(path, "utf8")));

const notice = (title, lines) => {
  console.log(`\n== ${title}\n${lines.join("\n")}`);
  console.log(`::notice title=${title}::${lines.join("%0A")}`);
};

// The archive.
const present = inventories.flatMap((day) => day.present);
const missing = inventories.flatMap((day) => day.missing).sort();
const bytes = inventories.reduce((sum, day) => sum + day.bytes, 0);
const raw = inventories.reduce((sum, day) => sum + day.raw, 0);
const looks = inventories.reduce((sum, day) => sum + (day.looks ?? 0), 0);
notice("Archive", [
  `${present.length} hourly files, ${present.sort()[0]} to ${present.sort().at(-1)}`,
  `${(bytes / 1e6).toFixed(1)} MB gzipped, ${(raw / 1e6).toFixed(0)} MB of JSON lines`,
  `${looks} looks played back`,
  missing.length ? `missing hours: ${missing.join(", ")}` : "no hours missing",
]);

const NAMES = {
  today: "Delayed replay",
  from_fix: "Dead reckoning",
  newest: "Last report",
  dr_stops: "Dead reckoning + real stops",
  profile_nopace: "Speed profile, no pace",
  profile: "Speed profile",
};
// The models in these totals, in that order (the speed profile tried other ways after it, by their own names).
const tried = [...new Set(Object.keys(groups).map((key) => key.split("|")[0]))].filter((model) => model.startsWith("profile:")).sort();
const MODELS = Object.fromEntries([...Object.entries(NAMES), ...tried.map((model) => [model, model.replace("profile:", "Speed profile, ")])]
  .filter(([model]) => groups[`${model}|all`]?.n));
// Compared by time of week, phase and line: all but the last report.
const COMPARED = Object.keys(MODELS).filter((model) => model !== "newest");
const ROUNDS = 1000;
const quantile = (hist, n, p) => {
  let seen = 0;
  for (let i = 0; i < hist.length; i++) {
    seen += hist[i];
    if (seen >= p * n) return i;
  }
  return hist.length - 1;
};
const describe = (g) => {
  if (!g || !g.n) return "no data";
  const perHour = (count) => (g.pointSeconds ? ((count / g.pointSeconds) * 3600).toFixed(0) : "?");
  return `${(g.abs / g.n).toFixed(0)} m off (median ${quantile(g.hist, g.n, 0.5)}, 90% ${quantile(g.hist, g.n, 0.9)}), ` +
    `${(g.signed / g.n).toFixed(0)} m signed, ahead ${((100 * g.ahead) / g.n).toFixed(1)}% (by 25 m+ ${((100 * (g.ahead25 ?? 0)) / g.n).toFixed(1)}%), ` +
    `>100 m ${((100 * g.over100) / g.n).toFixed(1)}%, ${perHour(g.back)} moves back/h, ${perHour(g.lurch ?? 0)} lurches/h, ${(g.n / 3600).toFixed(0)} train-hours`;
};

notice("Overall", Object.entries(MODELS).map(([model, name]) => `${name}: ${describe(groups[`${model}|all`])}`));
const age = groups["newest|all"];
if (age?.n) notice("Fix age", [`The newest report was ${(age.age / age.n).toFixed(1)} s old on average when the app had it`]);

for (const [title, kind, keys] of [
  ["By time of week", "when", ["weekday peak", "weekday off-peak", "weekend"]],
  ["By phase", "phase", ["stand", "in", "out", "run"]],
  ["By line", "line", [...new Set(Object.keys(groups).filter((k) => k.includes("|line|")).map((k) => k.split("|")[2]))].sort()],
]) {
  const lines = [];
  for (const key of keys) {
    for (const model of COMPARED) {
      const g = groups[`${model}|${kind}|${key}`];
      if (g?.n) lines.push(`${key} / ${MODELS[model]}: ${describe(g)}`);
    }
  }
  notice(title, lines);
}

const hours = [];
for (let hour = 0; hour < 24; hour++) {
  const parts = COMPARED.map((model) => [model, groups[`${model}|hour|${hour}`]]).filter(([, g]) => g?.n);
  if (!parts.length) continue;
  hours.push(`${String(hour).padStart(2, "0")}h: ` + parts.map(([model, g]) => `${MODELS[model]} ${(g.abs / g.n).toFixed(0)} m (ahead ${((100 * g.ahead) / g.n).toFixed(0)}%)`).join(", ") +
    `, ${(parts[0][1].n / 3600).toFixed(0)} train-h`);
}
notice("By hour (Toronto)", hours);

// Every total's figures, for keeping beside the tables.
if (jsonPath) {
  const figures = {};
  for (const [key, g] of Object.entries(groups)) {
    if (!g.n) continue;
    const perHour = (count) => (g.pointSeconds ? round((count / g.pointSeconds) * 3600) : null);
    figures[key] = {
      seconds: g.n, mean: round(g.abs / g.n), median: g.hist ? quantile(g.hist, g.n, 0.5) : null, p90: g.hist ? quantile(g.hist, g.n, 0.9) : null,
      signed: round(g.signed / g.n), ahead: round((100 * g.ahead) / g.n), ahead25: round((100 * (g.ahead25 ?? 0)) / g.n),
      behind25: round((100 * (g.behind25 ?? 0)) / g.n), over50: round((100 * (g.over50 ?? 0)) / g.n), age: round((g.age ?? 0) / g.n),
      over100: round((100 * g.over100) / g.n), backPerHour: perHour(g.back), lurchesPerHour: perHour(g.lurch ?? 0),
    };
  }
  // 95% confidence intervals. A train's seconds are alike, so whole trips are
  // resampled (a cluster bootstrap, ROUNDS rounds), and each interval is the 2.5th
  // to 97.5th percentile of that figure over the rounds. For the speed profile,
  // also its difference from dead reckoning, trip for trip (both resampled
  // together), and the share of rounds in which it was the better of the two.
  for (const [key, figure] of Object.entries(figures)) {
    if (!clusters[key] || key.includes("|trip|")) continue;
    figure.ci = intervals(key);
    if (key.startsWith("profile|")) {
      const versus = paired(key, key.replace(/^profile\|/, "from_fix|"));
      if (versus) figure.vsDeadReckoning = versus;
    }
  }
  writeFileSync(jsonPath, JSON.stringify({ names: MODELS, days: inventories.flatMap((day) => day.present).sort(), rounds: ROUNDS, figures }, null, 1));
}

function seeded(key) {
  let seed = 7;
  for (const c of key) seed = (seed * 31 + c.charCodeAt(0)) % 2147483647;
  seed = seed || 1;
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}
function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))];
}
/** The figures' 95% intervals over trips resampled: seconds, metres off, signed, 25 m+ ahead, behind, 100 m+ off. */
function intervals(key) {
  const rows = Object.values(clusters[key]);
  const k = rows.length;
  if (k < 2) return { trips: k };
  const flat = Float64Array.from(rows.flat());
  const random = seeded(key);
  const out = { mean: [], signed: [], ahead25: [], behind25: [], over100: [] };
  for (let round = 0; round < ROUNDS; round++) {
    let n = 0, abs = 0, signed = 0, ahead = 0, behind = 0, far = 0;
    for (let j = 0; j < k; j++) {
      const i = Math.floor(random() * k) * 6;
      n += flat[i]; abs += flat[i + 1]; signed += flat[i + 2]; ahead += flat[i + 3]; behind += flat[i + 4]; far += flat[i + 5];
    }
    if (!n) continue;
    out.mean.push(abs / n); out.signed.push(signed / n);
    out.ahead25.push((100 * ahead) / n); out.behind25.push((100 * behind) / n); out.over100.push((100 * far) / n);
  }
  const result = { trips: k };
  for (const [name, xs] of Object.entries(out)) {
    xs.sort((x, y) => x - y);
    result[name] = [round(percentile(xs, 0.025)), round(percentile(xs, 0.975))];
  }
  return result;
}
/** The speed profile's metres off less dead reckoning's, over the trips both were scored on, with its interval. */
function paired(key, other) {
  const a = clusters[key], b = clusters[other];
  if (!a || !b) return null;
  const trips = Object.keys(a).filter((trip) => b[trip]);
  const k = trips.length;
  if (k < 2) return null;
  const A = trips.map((trip) => a[trip]), B = trips.map((trip) => b[trip]);
  const difference = (pick) => {
    let na = 0, sa = 0, nb = 0, sb = 0;
    for (const j of pick) { na += A[j][0]; sa += A[j][1]; nb += B[j][0]; sb += B[j][1]; }
    return sa / na - sb / nb;
  };
  const random = seeded(`${key}|paired`);
  const rounds = [];
  const pick = new Int32Array(k);
  for (let round = 0; round < ROUNDS; round++) {
    for (let j = 0; j < k; j++) pick[j] = Math.floor(random() * k);
    rounds.push(difference(pick));
  }
  rounds.sort((x, y) => x - y);
  return {
    trips: k, diff: round(difference([...Array(k).keys()])),
    ci: [round(percentile(rounds, 0.025)), round(percentile(rounds, 0.975))],
    profileBetter: round((100 * rounds.filter((d) => d < 0).length) / rounds.length),
  };
}

function round(value) {
  return Math.round(value * 10) / 10;
}
