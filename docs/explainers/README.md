# Explainers

Animated pages explaining how the app places trains between GO's position
reports, and how a better way is being learned from the
[watcher's](../WATCHER.md) archive. Each is one self-contained HTML file;
the trains and numbers in the animations come from a made-up stretch of
track, built to show the method.

| Page | What it shows |
| --- | --- |
| [Where trains are drawn](where-trains-are-drawn.html) | The four ways of drawing a train between reports (today's replay, Option A, the newest report alone, a trained model), racing a simulated train, and how today's app and Option A scored over the watcher's first week. |
| [Layer 1: how trains normally move](layer-1.html) | The first, plain-statistics layer of the model: cleaning each trip, where trains really stop, speed by position along each stretch, standing times, the roll-forward from GO's newest report, and how each step is checked against Option A. |

GitHub shows these files as source. To see them as pages, open them with
GitHub Pages (Settings → Pages → deploy from `main`, folder `/docs`; they're
then at `https://roboht.github.io/go-stations/explainers/`), or download one
and open it in a browser.
