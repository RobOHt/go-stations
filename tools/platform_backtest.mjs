// How right the predicted Union platforms would have been: for each recorded
// day, predicts from the days before it (worker/src/platforms.js, the Worker's
// own code) and checks against the platform GO really posted.
//
// Usage: node tools/platform_backtest.mjs DIR
//   DIR holds day files YYYYMMDD.json, as GET /v1/platforms/UN/YYYYMMDD gives them
//   (the "Union platforms" workflow saves them).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CHECK_AFTER, TRUST, predictPlatforms, postedPlatform } from "../worker/src/platforms.js";

const dir = process.argv[2];
if (!dir) throw new Error("usage: node tools/platform_backtest.mjs DIR");
const history = {};
for (const name of readdirSync(dir).filter((n) => /^\d{8}\.json$/.test(n)).sort()) {
  history[name.slice(0, 8)] = JSON.parse(readFileSync(join(dir, name), "utf8"));
}

let total = { trains: 0, predicted: 0, right: 0 };
for (const day of Object.keys(history).sort()) {
  const predicted = predictPlatforms(history, day);
  let trains = 0, made = 0, right = 0;
  const wrong = [];
  let checked = 0, held = 0;
  // In departure order, as the day went: once today's strayed, no more (see TRUST).
  const order = Object.entries(history[day]).sort(([, a], [, b]) => (a.time < "04:00") - (b.time < "04:00") || a.time.localeCompare(b.time));
  for (const [trip, entry] of order) {
    const actual = postedPlatform(entry.platform);
    if (!actual) continue;
    trains++;
    const guess = predicted[trip];
    if (!guess || guess.time !== entry.time) continue;
    if (checked >= CHECK_AFTER && held < TRUST * checked) continue;
    checked++;
    if (guess.platform === actual) held++;
    made++;
    if (guess.platform === actual) right++;
    else wrong.push(`${entry.time} ${trip} ${entry.service}: said ${guess.platform}, was ${actual}`);
  }
  total = { trains: total.trains + trains, predicted: total.predicted + made, right: total.right + right };
  const share = made ? ` (${Math.round((100 * right) / made)}% right)` : "";
  console.log(`${day}: ${trains} trains, ${made} predicted, ${right} right${share}`);
  for (const line of wrong) console.log(`   wrong: ${line}`);
}
const share = total.predicted ? Math.round((100 * total.right) / total.predicted) : 0;
console.log(`All: ${total.trains} trains, ${total.predicted} predicted (${Math.round((100 * total.predicted) / Math.max(total.trains, 1))}%), ${total.right} right (${share}%)`);
