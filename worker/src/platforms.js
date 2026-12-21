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

// --- Predicted platforms ------------------------------------------------------
//
// GO plans Union's platforms by the timetable, so a train tends to use the same
// platform on days that run the same timetable: weekdays with weekdays, Saturdays
// with Saturdays. A train is given a predicted platform only when its own
// history says so plainly: seen at least MIN_SEEN times on the same kind of day,
// leaving at the same time (a new timetable can keep a train's number but move
// it, and its platform with it), the last two times on the same platform, and at
// least AGREE of its last WINDOW times too. Otherwise it gets none: a wrong
// platform sends people up the wrong stairs, which is worse than no answer.
// One-off switches aren't predicted.

export const MIN_SEEN = 2;
export const WINDOW = 6;
export const AGREE = 0.8;
// Days that history goes back.
export const HISTORY_DAYS = 28;

// The days GO starts a new timetable (or reshuffles Union's platforms): history
// from before the latest one isn't used, as a train's number and time can stay
// while its platform moves. From Dec 19, 2026 GO ran a reduced holiday
// timetable, with Union's platforms moved for construction, until Jan 4, 2027
// (gotransit.com service updates). Add each new one here.
export const TIMETABLE_CHANGES = ["20261219", "20270104"];

/** The first day of the timetable `day` runs (or "" before any listed). */
export function eraOf(day) {
  return TIMETABLE_CHANGES.filter((change) => change <= day).pop() ?? "";
}

// Today's trains so far are checked against what was predicted for them: when
// fewer than TRUST of at least CHECK_AFTER were right, today's platforms aren't
// following the pattern (a change GO hasn't announced, a disruption), and no
// more are predicted today.
export const CHECK_AFTER = 8;
export const TRUST = 0.85;

// Holidays GO runs its Saturday timetable on (gotransit.com, Holiday Schedules).
const SATURDAY_TIMETABLE = new Set([
  "20261225", "20261226", "20261228", "20270101",
  "20270215", "20270326", "20270329", "20270524", "20270701", "20270802", "20270906",
  "20271011", "20271225", "20271226", "20271227", "20271228",
]);

/** Which timetable a service day runs: "weekday", "saturday" or "sunday". */
export function timetableOf(day) {
  if (SATURDAY_TIMETABLE.has(day)) return "saturday";
  const date = new Date(Date.UTC(+day.slice(0, 4), +day.slice(4, 6) - 1, +day.slice(6, 8)));
  const weekday = date.getUTCDay();
  return weekday === 0 ? "sunday" : weekday === 6 ? "saturday" : "weekday";
}

/** The service days before `day` (YYYYMMDD), newest first. */
export function daysBefore(day, count = HISTORY_DAYS) {
  const start = Date.UTC(+day.slice(0, 4), +day.slice(4, 6) - 1, +day.slice(6, 8));
  return Array.from({ length: count }, (_, i) =>
    new Date(start - (i + 1) * 86_400_000).toISOString().slice(0, 10).replaceAll("-", ""));
}

/** The timetable a train seen on calendar day `day` at `time` ran: before 4 am, the day before's. */
export function timetableAt(day, time) {
  return timetableOf(time < "04:00" ? daysBefore(day, 1)[0] : day);
}

/**
 * Each train's predicted platform on calendar day `day`, from `history`
 * ({ "YYYYMMDD": day file }, days before it): { trip: { time, platform, seen,
 * agreed } }, only for trains whose history backs one (see above). `time` is the
 * departure it was seen at: a train leaving at another time isn't the one
 * predicted. Trains after midnight run the day before's timetable.
 */
export function predictPlatforms(history, day) {
  const seen = new Map();
  const era = eraOf(day);
  for (const past of Object.keys(history).filter((d) => d < day && eraOf(d) === era).sort().reverse()) {
    for (const [trip, entry] of Object.entries(history[past] ?? {})) {
      const platform = postedPlatform(entry?.platform);
      if (!TRIP.test(trip) || !platform || !/^\d\d:\d\d$/.test(entry?.time ?? "")) continue;
      if (!seen.has(trip)) seen.set(trip, []);
      seen.get(trip).push({ time: entry.time, platform, timetable: timetableAt(past, entry.time) });
    }
  }
  const predicted = {};
  for (const [trip, all] of seen) {
    const same = all.filter((run) => run.timetable === timetableAt(day, run.time));
    if (!same.length) continue;
    const time = same[0].time;
    const runs = same.filter((run) => run.time === time).slice(0, WINDOW);
    if (runs.length < MIN_SEEN) continue;
    const platform = runs[0].platform;
    const agreed = runs.filter((run) => run.platform === platform).length;
    if (runs[1].platform !== platform || agreed < AGREE * runs.length) continue;
    predicted[trip] = { time, platform, seen: runs.length, agreed };
  }
  return predicted;
}

/** Toronto's calendar day now (YYYYMMDD). */
export function torontoDay(now = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(now)).replaceAll("-", "");
}

/**
 * The predictions for `day` that still stand, given `today` (its day file so
 * far): only trains GO hasn't posted a platform for yet, and none at all once
 * today's trains have strayed from their pattern (see TRUST).
 */
export function standingPredictions(predicted, today) {
  let checked = 0, right = 0;
  for (const [trip, entry] of Object.entries(today ?? {})) {
    const guess = predicted[trip];
    if (!guess || guess.time !== entry?.time) continue;
    // The platform GO first sent it to: a late switch is a one-off.
    const first = entry.changes?.[0]?.[0] ?? entry.platform;
    checked++;
    if (guess.platform === first) right++;
  }
  if (checked >= CHECK_AFTER && right < TRUST * checked) return { trips: {}, checked, right, paused: true };
  const trips = Object.fromEntries(Object.entries(predicted).filter(([trip]) => !today?.[trip]));
  return { trips, checked, right, paused: false };
}

/** Predicted platforms for `day`, from R2's history. */
export async function predictedFromBucket(bucket, day) {
  const history = {};
  if (bucket) {
    await Promise.all([day, ...daysBefore(day)].map(async (past) => {
      if (eraOf(past) !== eraOf(day)) return;
      const object = await bucket.get(platformsKey(past));
      if (object) history[past] = await object.json().catch(() => ({}));
    }));
  }
  const standing = standingPredictions(predictPlatforms(history, day), history[day]);
  return { day, ...standing };
}
