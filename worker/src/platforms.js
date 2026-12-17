// Union's platforms, written down as GO posts them, so that the platform a train
// is likely to leave from can later be predicted from what it really used.
//
// GO posts a Union platform only about 10 minutes before a train leaves, and
// forgets it once the train has gone (Schedule/Trip has no tracks for trains that
// have run, Stop/NextService none for trains more than ~10 minutes out), so the
// only history there will ever be is what we keep. Every minute (the cron in
// wrangler.toml) the Worker reads ServiceUpdate/UnionDepartures/All and, where a
// platform is up, notes it in R2 under platforms/UN/YYYYMMDD.json (the service
// day of the train's departure time, Toronto):
//
//   { "<trip>": { "time": "HH:MM", "service": "Kitchener", "platform": "7 & 8",
//                 "first": <unix s first seen>, "last": <unix s last seen>,
//                 "changes": [["<earlier platform>", <unix s>], ...] } }
//
// `changes` keeps every platform that was posted and then replaced, so that a
// late switch is never mistaken for where the train was first sent.
// GET /v1/platforms/UN/YYYYMMDD returns a day's file.

const TRIP = /^[A-Za-z0-9]{1,12}$/;
const WHEN = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/;

function list(value) {
  return Array.isArray(value) ? value : value && typeof value === "object" ? [value] : [];
}

function text(value) {
  return typeof value === "string" ? value.trim() : Number.isFinite(value) ? String(value) : "";
}

/** A posted platform ("9", "7 & 8"), or null for "-", "" and junk. */
export function postedPlatform(value) {
  const platform = text(value);
  if (!platform || /^-+$/.test(platform) || platform.length > 16) return null;
  return platform;
}

/**
 * Folds one Union board (UnionDepartures/All) seen at `now` into `days`
 * ({ "YYYYMMDD": { trip: entry } }), in place. Returns the days that changed.
 */
export function notePlatforms(days, board, now) {
  const changed = new Set();
  for (const trip of list(board?.AllDepartures?.Trip)) {
    const number = text(trip?.TripNumber);
    const platform = postedPlatform(trip?.Platform);
    const when = WHEN.exec(text(trip?.Time));
    if (!TRIP.test(number) || !platform || !when) continue;
    const day = `${when[1]}${when[2]}${when[3]}`;
    const entries = (days[day] ??= {});
    const known = entries[number];
    if (!known) {
      entries[number] = { time: `${when[4]}:${when[5]}`, service: text(trip?.Service), platform, first: now, last: now };
      changed.add(day);
      continue;
    }
    if (known.platform !== platform) {
      (known.changes ??= []).push([known.platform, known.last]);
      known.platform = platform;
      changed.add(day);
    }
    // "last" is only rewritten once a minute's gone by, to keep writes down.
    if (now - known.last >= 60) {
      known.last = now;
      changed.add(day);
    }
  }
  return [...changed];
}

/** The R2 key of a day's platforms at Union. */
export function platformsKey(day) {
  return `platforms/UN/${day}.json`;
}

/** One look at Union's board, noted in R2. `board(path)` fetches from Metrolinx. */
export async function recordPlatforms(bucket, upstream, now = Date.now() / 1000) {
  if (!bucket) return [];
  const board = await upstream("/ServiceUpdate/UnionDepartures/All");
  if (!board) return [];
  const days = {};
  const candidates = new Set();
  for (const trip of list(board?.AllDepartures?.Trip)) {
    const when = WHEN.exec(text(trip?.Time));
    if (when && postedPlatform(trip?.Platform)) candidates.add(`${when[1]}${when[2]}${when[3]}`);
  }
  for (const day of candidates) {
    const object = await bucket.get(platformsKey(day));
    days[day] = object ? await object.json().catch(() => ({})) : {};
  }
  const changed = notePlatforms(days, board, Math.round(now));
  for (const day of changed) {
    await bucket.put(platformsKey(day), JSON.stringify(days[day]), {
      httpMetadata: { contentType: "application/json" },
    });
  }
  return changed;
}
