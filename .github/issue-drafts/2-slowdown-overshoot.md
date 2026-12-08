# Speed profile runs far ahead of trains crawling through a slowdown (Milton line, Cooksville → Dixie, Mon 7 Dec)
labels: live data,enhancement

## What's wrong

On the Milton line's Cooksville → Dixie stretch the speed profile was the worst of any stretch since it went live: drawn ahead more than half the time, and three times as far off as plain dead reckoning.

| Cooksville → Dixie (`MI\|CO>DI`), 3.0 train-hours | Off | Signed | 25 m+ ahead | 25 m+ behind | 100 m+ off |
|---|---:|---:|---:|---:|---:|
| Speed profile | **56.0 m** | **+43.0 m** | **57.6%** | 8.2% | 15.3% |
| Dead reckoning | 18.3 m | −12.7 m | 2.3% | 22.1% | 1.7% |

The stretches on either side were fine (Erindale → Cooksville 21.0 m, Dixie → Kipling 17.3 m), and so was the other direction (Dixie → Cooksville 15.4 m).

**It's one morning, not stale tables.** The tables saw 49 trips on this stretch, and the same inbound trips were drawn well on Tuesday:

| Inbound trip (Milton → Union) | Mon 7 Dec: signed | Mon: 25 m+ ahead | Tue 8 Dec: signed | Tue: 25 m+ ahead |
|---|---:|---:|---:|---:|
| 2706 | −4.8 m | 2.3% | −3.6 m | 7.1% |
| 2710 | −111.7 m | 15.0% | −8.5 m | 1.6% |
| 2712 | **+11.4 m** | **20.3%** | −3.0 m | 4.3% |
| 2714 | **+4.4 m** | **19.1%** | −5.1 m | 4.1% |
| 2716 | **+13.4 m** | **23.2%** | −7.5 m | 1.1% |
| 2718 | **+20.0 m** | **31.2%** | −9.4 m | 3.9% |
| 2720 | **+4.1 m** | **14.6%** | −7.8 m | 2.1% |
| 2722 | −3.4 m | 7.1% | −8.3 m | 3.0% |
| 2724 | +1.0 m | 11.9% | −8.3 m | 1.2% |
| 2726 | −3.5 m | 8.6% | −7.2 m | 4.0% |

(Whole trips; dead reckoning was behind on every one of them, signed −8 to −16 m, apart from 2710.) Trip 2710 was in view for 2.6 hours on Monday against 1.2 on Tuesday, and its huge error is a scoring glitch, covered in #30. The five trips after it were drawn 25 m+ ahead for 15–31% of their whole trip; trip 2712 was in view for 1.8 hours on Monday against 1.25 on Tuesday.

The 20 inbound runs over the two weekdays spent 3.0 train-hours between Cooksville and Dixie, an average of 9 minutes each where the tables expect about 5.2 minutes for the 4.7 km. So on Monday morning trains crawled through here (behind 2710, perhaps, or under a slow order; the feeds don't say), and the profile kept drawing them at something like their usual speed.

Retraining wouldn't help: on Tuesday the tables were right. This is about how the profile behaves when a train is going far slower than trains usually go there.

## Why (likely)

In `worker/src/profile.js` (and its Swift port, `Departures/Views/SpeedProfile.swift`) the roll from each fix is built so that a slow train doesn't stay slow for long:

- **Pace is clamped to 0.7–1.4** of the usual speed (`PACE_MIN`, `PACE_MAX`), measured only over moving stretches of the last 3 minutes (`PACE_SPAN`; stands don't count). A train crawling at 20% of the usual speed is taken to be doing 70%.
- **The speed it's doing now is clamped to 0.3–1.5** of the usual (`NOW_MIN`, `NOW_MAX`), and drifts to the pace over 120 s (`instant: 120`).
- **The pace itself fades back to 1** with a 60 s time constant (`PACE_FADE`).
- **It never stalls mid-stretch** (`CREEP`): it has no idea a signal is red.
- **The drawing never moves back while the train moves**, so each overshoot stays on screen until the real train catches up with it.

Where the usual speed is about 90 km/h, a train doing 15 km/h between signal checks is rolled on at about 26 km/h straight after a fix (0.97 × 0.3 × 90), rising towards 61 km/h (0.97 × 0.7 × 90) and beyond as the pace fades back to 1, and the drawing only ever waits for it. Dead reckoning carries on at the measured speed and so stays behind, which is why it did three times better here.

The clamps are there for good reasons: GPS noise and short stretches make a measured pace jumpy, and most of the time the usual speed is the better guess. The problem is only that nothing tells a real slowdown apart from noise.

## What to do

Layer 1 options (they combine):

1. **Notice a slowdown and believe it.** If the train has stood away from any platform (a stand more than `STOOD` from every stopping point) in the last few minutes, or its pace over the last 3 minutes is under ~0.5 measured over at least ~400 m, treat it as held up: let the pace go below 0.7 (to ~0.2), don't fade it back to 1, and cap the roll at the measured speed (`MEASURED` × measured) instead of drifting up. Leave it like that until the train has run at a normal pace for a couple of minutes.
2. **Let an overshoot ease back.** When a new fix shows the drawing ahead of where it should be by more than ~50 m, let it slide back slowly (a few m/s, so it doesn't jump) rather than holding still until the train catches up. Trains drawn ahead are the worse failure.
3. **(Layer 2, for later)** "How the last trains ran here": the trains following 2710 all crawled the same stretch within minutes of each other. A layer that knows the last few trains took 2–3 times the usual time on a stretch would expect the next one to as well.

## How to test

- Add the new behaviour behind an option in `profileOptions` (`worker/src/watch.js`), e.g. `profile:held=1`, so the archive tools can score it next to the current `profile` without shipping it.
- Score Monday 7 Dec 11:00–16:00 UTC and the rest of the review window with `tools/archive_scores.mjs --models profile,profile:held=1,from_fix` (add the new model to its `DETAIL` list to get the per-stretch and per-trip breakdowns), e.g. through the Layer 1 review workflow on a `review/**` branch.
- Then check on every other day too: the pace clamp also stops GPS noise from making ordinary trains look slow, and those mustn't fall further behind.
- The Swift port needs the same change, with new golden values in `tools/profile_golden.mjs` and `DeparturesTests/SpeedProfileTests.swift` (a train held at a signal mid-stretch would make a good new scenario).

## Done when

- Cooksville → Dixie on Mon 7 Dec: the profile no worse than dead reckoning, and 25 m+ ahead under 10% of the time.
- Trips 2712–2720 on Monday drawn 25 m+ ahead under 8% of the time, like Tuesday's.
- Across the whole window: no worse than now overall (15.2 m; 13.8 m with #30 fixed) and no more time 25 m+ behind on stretches without a slowdown.

## Method and data

- **Source:** the Layer 1 review. The watcher's R2 archive from 2026-12-05 06:00 to 2026-12-08 21:00 UTC (88 hours; 1,237 train-hours and 885 trips scored) replayed second by second through the watcher's own code (`worker/src/watch.js`, via `tools/archive_scores.mjs`) with the tables the app ships (`Departures/Resources/speed-profile.json`: trained 2026-11-28 17:06 to 2026-12-05 04:59 UTC, 1,990 trips, so none of the scored hours were trained on).
- **Truth:** where the train really was each second, read off a monotone cubic through all its GPS fixes once the next ones are in.
- **Models:** `profile` is what the app draws now; `from_fix` is dead reckoning (carried on from each fix at its last speed).
- **Numbers:** *off* is the mean distance along the track from the real train; *signed* is drawn minus real (+ means ahead); *25 m+ ahead* is the share of train-seconds drawn 25 m or more ahead.
- **Run:** https://github.com/RobOHt/go-stations/actions/runs/48177921391. Figures: `worker/data/layer-1-review.json` on branch `review/layer-1`, keyed `model|breakdown|group`, e.g. `profile|stretch|MI|CO>DI` and `profile|trip|20261207|2712|MI|ML>UN`. The usual time on the stretch is from its stored speeds in `Departures/Resources/speed-profile.json` (`MI|CO|DI`).

Related: the four layer 1 fixes from the same review are #27, #28, #29 and #30.
