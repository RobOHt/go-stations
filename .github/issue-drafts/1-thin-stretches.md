# Speed profile: thin stretches lean on the line's top speed and run ahead (Kitchener ↔ Stratford, St. Catharines ↔ Niagara Falls)
labels: live data,enhancement

## What's wrong

Where the speed profile's tables saw only a few trips, it draws trains ahead of the real train far more often than anywhere else, and does worse than plain dead reckoning. Since it went live, by how many trips the tables saw on each stretch:

| Trips the tables saw on the stretch | Train-hours since | Speed profile, off | Dead reckoning, off | Speed profile, 25 m+ ahead |
|---|---:|---:|---:|---:|
| fewer than 10 | 13.3 | **22.1 m** | 19.6 m | **16.2%** |
| 10–19 | 20.5 | 18.1 m | 22.2 m | 7.8% |
| 20–39 | 36.4 | 19.1 m | 24.5 m | 6.2% |
| 40 or more | 733.5 | 19.1 m | 29.4 m | 4.8% |

Everywhere else the profile beats dead reckoning by 4–10 m; on the thinnest stretches it loses by 2.5 m and is 25 m or more ahead three times as often. The worst of them are all on slower track at the far ends of two lines:

| Stretch | Trips in the tables | Hours | Profile off | Profile signed | Profile 25 m+ ahead | Dead reckoning off | Dead reckoning 25 m+ ahead |
|---|---:|---:|---:|---:|---:|---:|---:|
| Kitchener → Stratford (`KI\|KI>SF`) | 6 | 3.0 | 29.0 m | +10.9 m | 34.9% | 19.9 m | 6.1% |
| Stratford → Kitchener (`KI\|SF>KI`) | 7 | 3.8 | 15.5 m | +5.0 m | 14.6% | 11.1 m | 2.5% |
| St. Catharines → Niagara Falls (`LW\|SCTH>NI`) | 12 | 4.0 | 17.4 m | +4.4 m | 9.4% | 15.9 m | 6.0% |
| Niagara Falls → St. Catharines (`LW\|NI>SCTH`) | 12 | 4.6 | 15.7 m | +1.8 m | 10.2% | 15.3 m | 4.1% |

For comparison, across the network the profile is 15.2 m off, signed −8.3 m (it leans behind), and 25 m+ ahead 3.9% of the time (13.8 m and −6.8 m with #30 fixed; the figures for these stretches don't change). Of the 152 stretches it ran on, these four and one other (Cooksville → Dixie, which has a different cause: a slowdown on one morning, #28) are the only ones where it's on average *ahead*.

A few express stretches on the Kitchener line also had 5–7 trips (Union → Etobicoke North, Mount Pleasant ↔ Guelph Central, and three more); the profile still beats dead reckoning on those, because trains there run close to the line's top speed. That's the clue to the cause.

## Why (likely)

`tools/profile_train.mjs build` stores each 25 m bin of a stretch as

```
speed = (n × median of the trips' speeds there + LEAN × shape) / (n + LEAN)      LEAN = 8
```

where `n` is how many trips covered the bin and `shape` is the line's simple speed-up / run / brake curve, which cruises at **the line's top speed** (the median of its well-seen stretches' peaks: 28.9 m/s ≈ 104 km/h on the Kitchener line, 28.7 m/s on Lakeshore West). With six trips the shape gets 8/14 = 57% of the weight. That's harmless where trains really run near the line's top speed, which is most of GO's own corridor. It's badly wrong on slow track, where it pulls every bin up towards 104 km/h:

- With 6 trips a bin **can't be stored below 8 × 28.9 / 14 = 16.5 m/s (59.5 km/h)**, whatever the trains did. On Kitchener → Stratford, 12% of the bins in the middle of the stretch sit at that floor (62–66 km/h).
- Long runs of it are stored at 74–80 km/h. For a bin to come out at 78 km/h with 6 trips, the trips' own median must have been about 12 m/s (43 km/h), roughly half of what's stored; with fewer trips in the bin it was lower still.
- Lakeshore West's Niagara end has the same shape with a lower floor (12 trips: 41 km/h) and stored sections of 50 km/h, which back out to trips' medians near 15 km/h.

So on these stretches the tables expect the trip to take roughly half as long as it does, and the profile rolls trains on too fast between fixes. Dead reckoning, which only carries on at the train's measured speed, doesn't have this problem, which fits it doing better exactly here.

(Worth confirming first: dump each bin's `n`, median and stored speed for `KI|KI|SF` from a `build` run, e.g. a `--dump KI|KI|SF` flag. If the medians are as low as backed out above, this is the whole story.)

## What to do

In rough order of preference:

1. **A better prior than the line's top speed** (the root cause). Shrink each bin towards the stretch's own speed nearby instead of the line-wide shape. For example `prior = min(shape, median of all this stretch's samples within ±1 km)`: the shape still sets the speed-up and braking ends, and still fills bins with no samples nearby, but a slow section pulls its bins down instead of up. A pooled ±1 km window has hundreds of samples even with 6 trips, so the prior is well measured where each bin isn't.
2. **Or a proper empirical-Bayes weight** instead of a fixed 8 trips: `n / (n + σ² / τ²)`, where σ² is how much the trips differ in that bin and τ² how much bins differ from the prior. Where the few trips agree (small σ²), they count for more than 8 phantom ones.
3. **Train on more days.** The tables the app ships stop at 2026-12-05 04:59 UTC; the archive already has about twice as many weekdays. Kitchener → Stratford only sees about one train each way per weekday, so this helps slowly and doesn't fix the prior on its own.
4. **Safety net**: where a stretch's tables saw fewer than 10 trips, roll on at the train's measured speed (as dead reckoning does) instead of the tables. Cruder, but on all four stretches above dead reckoning did better.

## How to test

- Change the prior in `tools/profile_train.mjs build` on a `model/**` branch (e.g. `model/thin-stretches`). The Speed profile workflow trains on everything before the held-out days and scores both old and new tables on them, so the comparison is like for like.
- In its scores, check `KI|KI>SF`, `KI|SF>KI`, `LW|SCTH>NI`, `LW|NI>SCTH` and the by-trips table above (fewer than 10 / 10–19 / 20–39 / 40+).
- The app reads the stored speeds as they are, so the Swift side (`Departures/Views/SpeedProfile.swift`) shouldn't need to change unless the table format does. `tools/profile_golden.mjs` and `DeparturesTests/SpeedProfileTests.swift` must still pass.
- After new tables ship, push a `review/**` branch to re-run the Layer 1 review on the days since.

## Done when

- On held-out days, on stretches whose tables saw fewer than 10 trips, the profile is no worse than dead reckoning, and 25 m+ ahead no more than 6% of the time.
- Stretches with 40+ trips don't change beyond noise (the network-wide mean error within ±0.3 m).

## Method and data

- **Source:** the Layer 1 review. The watcher's R2 archive from 2026-12-05 06:00 to 2026-12-08 21:00 UTC (88 hours; 1,237 train-hours and 885 trips scored) replayed second by second through the watcher's own code (`worker/src/watch.js`, via `tools/archive_scores.mjs`) with the tables the app ships (`Departures/Resources/speed-profile.json`: trained 2026-11-28 17:06 to 2026-12-05 04:59 UTC, 1,990 trips, so none of the scored hours were trained on).
- **Truth:** where the train really was each second, read off a monotone cubic through all its GPS fixes once the next ones are in.
- **Models:** `profile` is what the app draws now; `from_fix` is dead reckoning (carried on from each fix at its last speed).
- **Numbers:** *off* is the mean distance along the track from the real train; *signed* is drawn minus real (+ means ahead); *25 m+ ahead* is the share of train-seconds drawn 25 m or more ahead.
- **Run:** https://github.com/RobOHt/go-stations/actions/runs/48177921391. Figures: `worker/data/layer-1-review.json` on branch `review/layer-1`, keyed `model|breakdown|group` (e.g. `profile|stretch|KI|KI>SF`). The trips per stretch are the first number of each entry under `stretches` in `Departures/Resources/speed-profile.json`.

Related: the four layer 1 fixes from the same review are #27, #28, #29 and #30.
