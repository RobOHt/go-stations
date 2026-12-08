# Trains still on their way to their first stop were held at their furthest fix (the scoring truth, and the app's track)
labels: bug,live data
issue: 30

## What was wrong

A standing train is the easiest case there is: network-wide, both ways of drawing it are under 8 m off while trains stand. At a handful of places and trips, though, **both** were suddenly off by tens to hundreds of metres, by the same amount and in the same direction:

| Where | Train-hours | Speed profile off | Profile signed | Dead reckoning off | Dead reckoning signed | Profile 100 m+ off |
|---|---:|---:|---:|---:|---:|---:|
| Standing at Lisgar (`LS`) | 1.56 | **212.0 m** | −194.6 m | **204.9 m** | −203.0 m | 9.4% |
| Standing at Guelph Central (`GL`) | 8.56 | 37.6 m | −37.4 m | 38.1 m | −37.1 m | 1.3% |
| Standing at St. Catharines (`SCTH`) | 5.16 | 28.1 m | −26.1 m | 29.5 m | −28.9 m | 6.5% |
| Trip 3776, Tue 8 Dec (Kitchener line, Kitchener → Union) | 1.37 | **242.6 m** | −236.1 m | **246.5 m** | −240.0 m | 9.6% |
| Trip 2710, Mon 7 Dec (Milton line, Milton → Union; the slowdown in #28) | 2.56 | **144.2 m** | −111.7 m | **132.9 m** | −129.8 m | 9.4% |
| *All standing, network-wide* | *423.0* | *7.7 m* | *−4.9 m* | *8.0 m* | *−5.4 m* | *1.4%* |

The two models share nothing but the train's fixes and how they're placed along its run, so a wrong truth was the likely culprit.

## What it was (traced)

Not stray GPS. Traced fix by fix with `tools/trip_trace.mjs` (branch `trace/stray-fix`, run https://github.com/RobOHt/go-stations/actions/runs/48187159436, output in `worker/data/trip-trace.txt` there), every case was the same thing:

**GO gives a train its next trip while it's still on its way to that trip's first stop**, from a layover yard past the station or the end of its last trip, so for minutes its fixes go *back* along the new trip's run. The truth's "never further back" rule held it at the furthest of them, for up to 15 minutes (as long as the watcher keeps a fix for the truth), while the train stood at the platform:

- **Trip 2710, Mon 7 Dec**: given the trip at 05:30 standing 2.9 km out of Milton (GO saying "to ML"), it backed towards Milton at 06:09 and was at the platform by 06:16:43. The truth held it at 2,889 m until 06:23:45 while both models drew it at 139 m, where it was, and were scored 2.75 km "behind". Those seconds counted as standing near Lisgar, because that's where the truth had it.
- **Trip 3776, Tue 8 Dec**: given the trip 3.3 km out heading into Kitchener (15:31), at the platform by 15:39; held 3.3 km out until 15:46.
- **Trip 1960, Tue 8 Dec**: given its trip (Niagara Falls → Union) still about 15 km out, running to Niagara Falls; held at its furthest fix as it ran back.
- **Trips 9330 and 9324 (Sun 6 Dec, Lakeshore East) and 3517 and 3521 (Kitchener line)**: the same at Union, the train held 190–530 m off for 9 to 13 minutes before it left.

The app's own track (`TrainReplay.track`, ported as `track()` in `worker/src/replay.js`) had the same rule over its last 12 reports, and measured speed without its direction: a train going back counted as moving, so the speed profile could even roll it *forward* (trip 1960 was drawn 180 m past the furthest it had been while it backed away).

## The fix (branch `fix/going-back`)

`onward()`, the same in `worker/src/replay.js` and `Departures/Views/TrainReplay.swift`:

- GPS wobble still never takes a train back, and nor does one report on its own.
- Two reports running more than 50 m behind the furthest it had been, and it's where they have it; never further forward while it goes back or stands, until a report has it more than 15 m on again. (A report that strays far ahead now holds it for two reports at most.)
- Going back isn't on its way: it isn't carried on, and between two reports it goes from one down to the other.

The scoring truth (`truth()` in `worker/src/watch.js`) builds its path the same way; the scoring version is now `w2`. Tests: three for both the app and the Worker (a train going back to its first stop; wobble and one report back; a stray far ahead), and the scoreboard's truth for a train going back. The speed profile's golden values are unchanged.

## Results: the same review window, scored again

Run https://github.com/RobOHt/go-stations/actions/runs/48188802504 (branch `review/going-back`), against the first review:

| | Before | After |
|---|---:|---:|
| Speed profile, everything | 15.2 m off, signed −8.3 m | **13.8 m**, −6.8 m |
| Speed profile, 25 m+ ahead | 3.9% | 3.9% |
| Dead reckoning, everything | 21.7 m | 20.4 m |
| Standing, network-wide (profile) | 7.7 m, 1.4% 100 m+ off | **3.4 m**, 0.4% |
| Standing at Union | 14.3 m | 7.1 m |
| Standing at Lisgar / Guelph Central / St. Catharines | 212.0 / 37.6 / 28.1 m | **6.4 / 3.9 / 1.7 m** |
| Trip 2710 (7 Dec) / 3776 (8 Dec) | 144.2 / 242.6 m | 18.5 / 32.9 m |
| Trip 1960 / 9330 / 3521 | 53.3 / 58.0 / 63.0 m | 9.5 / 11.9 / 30.2 m |
| Coming in / leaving / running (profile) | 19.9 / 18.5 / 19.0 m | 20.0 / 18.5 / 19.0 m |

So the speed profile was doing better than the first review said: most of the gap was this, and the moving phases didn't change at all. The other three layer 1 issues (#27, #28, #29) are about moving trains, and their figures are unchanged.

## Still to look at

- `tools/profile_train.mjs` pools each trip's fixes with isotonic regression before learning from them, so a trip's going-back minutes are averaged into its first stretch. Worth checking whether that skews the stopping points and speeds near trips' first stops.
- What the app shows for a train still on its way to its first stop: it's drawn on its new trip's line, going back towards the station. That's where it is, but a rider might read it as late.

## Method and data

- **Source:** the Layer 1 review. The watcher's R2 archive from 2026-12-05 06:00 to 2026-12-08 21:00 UTC (88 hours; 1,237 train-hours and 885 trips scored) replayed second by second through the watcher's own code (`worker/src/watch.js`, via `tools/archive_scores.mjs`) with the tables the app ships (`Departures/Resources/speed-profile.json`: trained 2026-11-28 17:06 to 2026-12-05 04:59 UTC, 1,990 trips, so none of the scored hours were trained on).
- **Truth:** where the train really was each second, read off a monotone cubic through all its GPS fixes once the next ones are in (`truth()` above).
- **Models:** `profile` is what the app draws now; `from_fix` is dead reckoning (carried on from each fix at its last speed).
- **Numbers:** *off* is the mean distance along the track from the real train; *signed* is drawn minus real (+ means ahead); *100 m+ off* is the share of train-seconds 100 m or more from it. *Standing* is the review's `stand` phase: seconds when the truth's speed is under its standing threshold.
- **Runs:** first review https://github.com/RobOHt/go-stations/actions/runs/48177921391 (`worker/data/layer-1-review.json` on `review/layer-1`); with the fix, the run above (the same file on `review/going-back`). Keys are `model|breakdown|group`, e.g. `profile|stationphase|LS|stand`, `profile|trip|20261207|2710|MI|ML>UN`, `profile|phase|stand`.

Related: the four layer 1 fixes from the same review are #27, #28, #29 and #30.
