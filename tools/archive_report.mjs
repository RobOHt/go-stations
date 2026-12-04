#!/usr/bin/env node
// Sums up tools/archive_scores.mjs's merged totals and the days' inventories as
// GitHub Actions notices (and plain text): how much is archived, and how each way
// of drawing a train did, overall, by time of the week, by phase and by line.
//
// Usage: node tools/archive_report.mjs merged.json inventory-*.json

import { readFileSync } from "node:fs";

const [mergedPath, ...inventoryPaths] = process.argv.slice(2);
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

const MODELS = { today: "Today", from_fix: "Option A", newest: "Newest fix" };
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
  const back = g.pointSeconds ? ((g.back / g.pointSeconds) * 3600).toFixed(0) : "?";
  return `${(g.abs / g.n).toFixed(0)} m off (median ${quantile(g.hist, g.n, 0.5)}, 90% ${quantile(g.hist, g.n, 0.9)}), ` +
    `${(g.signed / g.n).toFixed(0)} m signed, ahead ${((100 * g.ahead) / g.n).toFixed(1)}%, >100 m ${((100 * g.over100) / g.n).toFixed(1)}%, ` +
    `${back} moves back/h, ${(g.n / 3600).toFixed(0)} train-hours`;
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
    for (const model of ["today", "from_fix"]) {
      const g = groups[`${model}|${kind}|${key}`];
      if (g?.n) lines.push(`${key} / ${MODELS[model]}: ${describe(g)}`);
    }
  }
  notice(title, lines);
}

const hours = [];
for (let hour = 0; hour < 24; hour++) {
  const t = groups[`today|hour|${hour}`];
  const a = groups[`from_fix|hour|${hour}`];
  if (t?.n && a?.n) hours.push(`${String(hour).padStart(2, "0")}h: Today ${(t.abs / t.n).toFixed(0)} m, A ${(a.abs / a.n).toFixed(0)} m (ahead ${((100 * a.ahead) / a.n).toFixed(0)}%), ${(t.n / 3600).toFixed(0)} train-h`);
}
notice("By hour (Toronto)", hours);
