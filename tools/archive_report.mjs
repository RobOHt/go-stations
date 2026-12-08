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
const { groups } = JSON.parse(readFileSync(mergedPath, "utf8"));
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
  writeFileSync(jsonPath, JSON.stringify({ names: MODELS, days: inventories.flatMap((day) => day.present).sort(), figures }, null, 1));
}

function round(value) {
  return Math.round(value * 10) / 10;
}
