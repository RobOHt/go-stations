# Speed profile: the flat 3% lean costs most at speed, where trains are rarely ahead; make it depend on speed
labels: live data,enhancement

## What's wrong

The speed profile rolls trains on at 97% of the speeds it expects (`lean: 0.97` in `PROFILE`, `worker/src/watch.js`; `Options.lean = 0.97` in `Departures/Views/SpeedProfile.swift`), so that it leans a little behind the real train rather than ahead. Being a share of the speed, that lean is tiny where trains are slow, which is where they're drawn ahead, and big where they're fast, which is where they're almost never ahead and mostly behind:

| Real speed (km/h) | Train-hours | Profile off | Profile signed | 25 m+ ahead | 25 m+ behind | The lean's part of *signed* (est.) | Dead reckoning off |
|---|---:|---:|---:|---:|---:|---:|---:|
| 0–5 | 440.6 | 7.8 m | −4.7 m | 1.5% | 4.0% | −0.3 m | 8.5 m |
| 5–20 | 101.4 | 20.2 m | −2.8 m | **10.1%** | 16.9% | −1.5 m | 24.5 m |
| 20–40 | 140.6 | 22.3 m | −8.8 m | **7.8%** | 18.2% | −3.7 m | 32.5 m |
| 40–60 | 182.9 | 15.9 m | −8.2 m | 4.4% | 11.0% | −6.1 m | 28.7 m |
| 60–80 | 178.2 | 17.3 m | −10.7 m | 3.8% | 11.5% | −8.6 m | 29.2 m |
| 80–100 | 126.5 | 20.2 m | **−15.2 m** | 2.7% | 14.2% | **−11.3 m** | 28.4 m |
| 100–120 | 60.9 | 24.0 m | **−19.3 m** | 2.5% | 18.2% | **−13.8 m** | 28.3 m |
| 120+ | 5.8 | 40.6 m | −23.5 m | 7.0% | 29.3% | −15.9 m | 47.8 m |

With #30 fixed, the 0–5 km/h row is 3.7 m off, signed −0.6 m, 25 m+ behind 1.4% (standing trains held at a far fix had inflated it); the rest don't change.

*The lean's part* is a back-of-the-envelope estimate: 3% of the distance rolled since the fix, i.e. 0.03 × the band's middle speed × the fix's age there (14.3–15.3 s on average).

- **At 80–120 km/h** (187 train-hours, 15% of the time), the profile is 25 m+ ahead only 2.5–2.7% of the time but 14–18% of the time 25 m+ behind, and the lean accounts for roughly three quarters of its −15 to −19 m bias. (The few hours above 120 km/h are noisier: 7% ahead, 29% behind.)
- **At 5–40 km/h**, the profile is 25 m+ ahead 8–10% of the time (44% of all its time ahead happens at these speeds), and the lean is worth only 1.5–3.7 m there. What puts it ahead at low speed is trains slowing for stops and signals that the roll didn't foresee, not the speed it cruises at.

So the lean protects least where protection is needed, and costs most where it isn't.

## What to do

Make the lean depend on speed. In the roll, `profile.js` already takes the usual speed at each point (`usual = max(lean * r * this.usual(k, s), CREEP)`), so the lean can be a function of it instead of a constant:

```
lean(u) = 0.97                          where the usual speed u ≤ 40 km/h
          rising linearly to 1.00       at u ≥ 80 km/h
```

(The thresholds and end values are placeholders: pick them by the replay, below.) Using the usual speed at the point (not the measured speed) keeps the roll a pure function of place and pace, as now.

Two things to try alongside it:

- **No lean at all at speed, more at the slow end** (e.g. 0.95 below 40 km/h). Probably not much help, since the low-speed misses aren't about cruising speed, but cheap to score once the option exists.
- **A lean in metres rather than a share**, e.g. hold the roll back by up to 10 m: constant cost at every speed, so worth comparing.

## How to test

1. **Bracket it with what's there.** `profileOptions` already parses `profile:lean=…`. Score `profile,profile:lean=0.985,profile:lean=1` over the review window with `tools/archive_scores.mjs` (add the variants to its `DETAIL` list to get the speed bands; e.g. through the Layer 1 review workflow on a `review/**` branch). This shows how much the bias at speed falls and how much time ahead it adds, band by band, before writing anything new.
2. **Add the speed-dependent lean** as an option (e.g. `profile:leanfrom=40+leanto=80+leanmax=1`) in `profile.js` and `profileOptions`, score it the same way, and pick the thresholds that cut the error most without adding time ahead.
3. **Port it**: `SpeedProfile.Options` in `Departures/Views/SpeedProfile.swift`, new golden values from `tools/profile_golden.mjs` into `DeparturesTests/SpeedProfileTests.swift`, `worker/test/profile.test.js`, and the docs that describe the lean (`docs/WATCHER.md`, `docs/ARCHITECTURE.md`).

## Done when

- At 80 km/h and up, the signed bias is within about ±6 m (from −15 to −24 m) and the mean error is lower.
- Time drawn 25 m+ ahead doesn't rise by more than 0.5 points in any speed band, nor overall (3.9% now).
- The mean error over everything is lower than now (15.2 m; 13.8 m with #30 fixed).

## Method and data

- **Source:** the Layer 1 review. The watcher's R2 archive from 2026-12-05 06:00 to 2026-12-08 21:00 UTC (88 hours; 1,237 train-hours and 885 trips scored) replayed second by second through the watcher's own code (`worker/src/watch.js`, via `tools/archive_scores.mjs`) with the tables the app ships (`Departures/Resources/speed-profile.json`: trained 2026-11-28 17:06 to 2026-12-05 04:59 UTC, 1,990 trips, so none of the scored hours were trained on).
- **Truth:** where the train really was each second, read off a monotone cubic through all its GPS fixes once the next ones are in. *Real speed* in the table is the truth's speed at that second.
- **Models:** `profile` is what the app draws now; `from_fix` is dead reckoning (carried on from each fix at its last speed).
- **Numbers:** *off* is the mean distance along the track from the real train; *signed* is drawn minus real (+ means ahead); *25 m+ ahead/behind* is the share of train-seconds drawn 25 m or more ahead/behind.
- **Run:** https://github.com/RobOHt/go-stations/actions/runs/48177921391. Figures: `worker/data/layer-1-review.json` on branch `review/layer-1`, keyed `model|breakdown|group`, e.g. `profile|speed|80-100`.

Related: the four layer 1 fixes from the same review are #27, #28, #29 and #30.
