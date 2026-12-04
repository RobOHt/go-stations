#!/usr/bin/env node
// Fetches the watcher's hourly R2 files (positions/YYYY/MM/DD/HH.ndjson.gz)
// through Cloudflare's REST API, for GitHub Actions jobs: CLOUDFLARE_API_TOKEN
// and CLOUDFLARE_ACCOUNT_ID come from the environment. Writes them to OUT as
// YYYY-MM-DDTHH.ndjson.gz (so a sorted listing is oldest first), with
// OUT/inventory.json: { bytes, raw, present, missing }.
//
// Usage: node tools/archive_fetch.mjs --from 2026-11-28T17 [--to 2026-12-04T00] [--day 2026-12-02] --out hours
//        (UTC hours; --to is the first hour not fetched, by default the current
//        one, which isn't finished; --day: that day's hours only)

import { mkdirSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    from: { type: "string" },
    to: { type: "string" },
    day: { type: "string" },
    out: { type: "string", default: "hours" },
    bucket: { type: "string", default: "go-stations-positions" },
  },
});
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!token || !account) {
  console.error("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are needed");
  process.exit(1);
}

const hourOf = (text) => Date.parse(`${text}:00:00Z`) / 3600000;
let first = values.from ? hourOf(values.from) : -Infinity;
let end = values.to ? hourOf(values.to) : Math.floor(Date.now() / 3600000);
if (values.day) {
  first = Math.max(first, hourOf(`${values.day}T00`));
  end = Math.min(end, hourOf(`${values.day}T00`) + 24);
}
if (!Number.isFinite(first)) {
  console.error("--from or --day is needed");
  process.exit(1);
}

mkdirSync(values.out, { recursive: true });
const hours = [];
for (let hour = first; hour < end; hour++) hours.push(hour);
const inventory = { bytes: 0, raw: 0, present: [], missing: [] };

async function fetchHour(hour) {
  const stamp = new Date(hour * 3600000).toISOString().slice(0, 13);
  const key = `positions/${stamp.slice(0, 4)}/${stamp.slice(5, 7)}/${stamp.slice(8, 10)}/${stamp.slice(11, 13)}.ndjson.gz`;
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${values.bucket}/objects/${encodeURIComponent(key)}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (response.status === 404) break;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const raw = gunzipSync(bytes).length; // (throws if it isn't whole)
      writeFileSync(`${values.out}/${stamp}.ndjson.gz`, bytes);
      inventory.bytes += bytes.length;
      inventory.raw += raw;
      inventory.present.push(stamp);
      return;
    } catch (failure) {
      if (attempt === 2) console.error(`${stamp}: ${failure}`);
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
  inventory.missing.push(stamp);
}

const queue = [...hours];
await Promise.all(Array.from({ length: 8 }, async () => {
  while (queue.length) await fetchHour(queue.shift());
}));
inventory.present.sort();
inventory.missing.sort();
writeFileSync(`${values.out}/inventory.json`, JSON.stringify(inventory));
console.log(`${inventory.present.length} hours (${(inventory.bytes / 1e6).toFixed(1)} MB), ${inventory.missing.length} missing` +
  (inventory.missing.length ? `: ${inventory.missing.join(" ")}` : ""));
