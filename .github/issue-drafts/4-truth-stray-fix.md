# Watcher: a stray GPS fix can hold the scoring truth ahead for a whole stand (Lisgar, Guelph Central, St. Catharines; trips 2710 and 3776)
labels: bug,live data

## What's wrong

A standing train is the easiest case there is: network-wide, both ways of drawing it are under 8 m off while trains stand. At a handful of places and trips, though, **both** are suddenly off by tens to hundreds of metres, by the same amount and in the same direction:

| Where | Train-hours | Speed profile off | Profile signed | Dead reckoning off | Dead reckoning signed | Profile 100 m+ off |
|---|---:|---:|---:|---:|---:|---:|
| Standing at Lisgar (`LS`) | 1.56 | **212.0 m** | −194.6 m | **204.9 m** | −203.0 m | 9.4% |
| Standing at Guelph Central (`GL`) | 8.56 | 37.6 m | −37.4 m | 38.1 m | −37.1 m | 1.3% |
| Standing at St. Catharines (`SCTH`) | 5.16 | 28.1 m | −26.1 m | 29.5 m | −28.9 m | 6.5% |
| Trip 3776, Tue 8 Dec (Kitchener line, Kitchener → Union) | 1.37 | **242.6 m** | −236.1 m | **246.5 m** | −240.0 m | 9.6% |
| Trip 2710, Mon 7 Dec (Milton line, Milton → Union; the slowdown in #28) | 2.56 | **144.2 m** | −111.7 m | **132.9 m** | −129.8 m | 9.4% |
| *All standing, network-wide* | *423.0* | *7.7 m* | *−4.9 m* | *8.0 m* | *−5.4 m* | *1.4%* |

The same trips on the other day were ordinary: 3776 on Mon 7 Dec was 15.2 m off, 2710 on Tue 8 Dec 11.8 m. At Guelph Central the mean comes from rare but huge misses: for 1.3% of the standing time to make a 37.6 m mean, those seconds must average around 2.5 km.

The two models share nothing but the train's fixes and how they're placed along its run. A drawing mistake wouldn't come out the same in both; **a wrong truth would**. So these numbers say little about the models and a lot about the scoring, and it inflates the review's figures wherever it happens (the network-wide 1.4% of standing time 100 m+ off is suspicious in itself).

## Why (likely)

Two candidates, to be told apart by the replay below.

**1. The truth's "never further back" rule lets one stray fix lift everything after it.** `truth()` in `worker/src/watch.js` places every fix the watcher has kept for the train and lifts each sample to at least the one before:

```js
if (samples.length) next.distance = Math.max(next.distance, samples[samples.length - 1].distance);
```

A single fix placed too far along (GPS multipath at a station, or a placement on the wrong part of the run) lifts every later sample to that point until the train really gets there. For a train that then stands for a long time (a layover, a hold), that's the whole stand. The models see only what the app would have, the last 12 reports of the last 5 minutes, so they recover once the stray fix drops out of that window, and from then on look "behind" a truth that's wrong. That's the pattern above: behind by about the same in both models, while standing.

**2. Placement.** `run.place(fix, hint)` (`worker/src/track.js`) places each fix near the stop the previous fix was placed at. The truth places each fix hinted by every fix before it (`this.placed`), the models by the app's window (`track()`, `worker/src/replay.js`), so the same fix can be placed differently by the two. At stations where the run passes close to itself, a siding or a yard, they could lock onto different places.

**The app may have the same problem, unseen.** The app's own `track()` (`worker/src/replay.js`, and `TrainReplay.track(of:on:)` in `Departures/Views/TrainReplay.swift`) applies the same running max to its last 12 reports. If cause 1 is right, then while the stray fix is among them, the app draws the train at the stray place, ahead of the real one, for up to 2–3 minutes and then drops back. The review can't see that, because the truth is wrong in the same way at the same time and the two agree.

## How to find out

Replay the hours with trip 2710 on Mon 7 Dec (Milton line, around Lisgar) and trip 3776 on Tue 8 Dec, and for every fix of each print: its time and position, its placement on the truth's path and on `track()`'s (distance, `off`, `stop`), the truth's sample after the max, and what each model drew. (`tools/archive_fetch.mjs --day …` gets the hours, `tools/watch_code.mjs` loads the watcher's code; a small `--trip` option on `tools/replay_archive.mjs` would do.)

- One fix far ahead and the truth flat at its place from then on: cause 1.
- The same fix placed differently by the two paths: cause 2.

## What to do

1. **Truth: fit, don't clamp.** Replace the running max in `truth()` with an isotonic fit (pool-adjacent-violators; `tools/profile_train.mjs` already has `isotonic()` for its training), which averages a lone stray fix with the ones after it instead of lifting them all to it. Before that, drop spikes: a fix that implies more than 45 m/s (about 160 km/h) to both the fix before and the fix after it.
2. **App: drop the same spikes** in `track()` (JS and Swift), so the app doesn't draw a train at a stray fix's place either.
3. **If it's placement**, fix it in `Run.place` and its Swift twin: e.g. don't let a standing train's fix be placed more than ~300 m from where the previous one was.
4. **Count it from now on.** Have the scorer count truth samples lifted more than 100 m above their own fix's placement and report them with the review figures, so this can't come back unnoticed.

Fix this before layer 2 learns from the review's errors: otherwise it would learn to "correct" errors that aren't there.

## How to test

- A unit test in `worker/test/` with a standing train and one fix 500 m ahead: the truth stays at the train, and `track()` doesn't hold the train at the stray place. The same case in `DeparturesTests` for `TrainReplay.track(of:on:)`.
- Re-run the Layer 1 review (push to a `review/**` branch) on the same window and compare.

## Done when

- Standing at Lisgar, Guelph Central and St. Catharines, both models within twice the network's standing average; trips 2710 (7 Dec) and 3776 (8 Dec) under 30 m off.
- Network-wide, the share of standing time 100 m+ off falls well below 1.4%, and the new lifted-sample count is about zero.
- Everything else in the review unchanged or a little better: until now it has slightly over-reported errors.

## Method and data

- **Source:** the Layer 1 review. The watcher's R2 archive from 2026-12-05 06:00 to 2026-12-08 21:00 UTC (88 hours; 1,237 train-hours and 885 trips scored) replayed second by second through the watcher's own code (`worker/src/watch.js`, via `tools/archive_scores.mjs`) with the tables the app ships (`Departures/Resources/speed-profile.json`: trained 2026-11-28 17:06 to 2026-12-05 04:59 UTC, 1,990 trips, so none of the scored hours were trained on).
- **Truth:** where the train really was each second, read off a monotone cubic through all its GPS fixes once the next ones are in (`truth()` above).
- **Models:** `profile` is what the app draws now; `from_fix` is dead reckoning (carried on from each fix at its last speed).
- **Numbers:** *off* is the mean distance along the track from the real train; *signed* is drawn minus real (+ means ahead); *100 m+ off* is the share of train-seconds 100 m or more from it. *Standing* is the review's `stand` phase: seconds when the truth's speed is under its standing threshold.
- **Run:** https://github.com/RobOHt/go-stations/actions/runs/48177921391. Figures: `worker/data/layer-1-review.json` on branch `review/layer-1`, keyed `model|breakdown|group`, e.g. `profile|stationphase|LS|stand`, `profile|trip|20261207|2710|MI|ML>UN`, `profile|phase|stand`.

Related: the four layer 1 fixes from the same review are #27, #28, #29 and #30.
