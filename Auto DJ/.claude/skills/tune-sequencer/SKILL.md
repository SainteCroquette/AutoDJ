---
name: tune-sequencer
description: Evaluate and tune Playlist Flow's clustering/sequencing (edge weights, thresholds, Louvain splitting, arc ordering, intra-set flow, artist declumping) on the demo or on a real playlist snapshot. Use when changing js/core/similarity.js, graph.js, sequence.js, tags.js or when a user reports bad grouping/order.
---

# Tune the sequencer

1. **Baseline first.** Run `npm test`, then `npm run live-check > /tmp/before.txt`: the demo's 44 real songs through real ListenBrainz data, cached in `./data` after the first run. With the user's playlist, they export "Download analysis data" from the app (`playlist-flow-snapshot.json`). Then run `node scripts/inspect.mjs playlist-flow-snapshot.json --edges > /tmp/before.txt` (offline, exact data) or `npm run live-check playlist-flow-snapshot.json` (re-fetches from the server cache or upstream).
2. **Check edges by hand** (`--edges`): the top 60 edges must be plausible pairs. Bad pairs usually come from
   - a matching bug: a cover or live version picked instead of the original (`server/resolve.js`), or name normalisation (`normalize.js`). Reproduce it with a unit test first;
   - an over-weighted weak source: lower `artist` or `tags` in `DEFAULT_WEIGHTS`;
   - junk tags: add them to `JUNK` in `tags.js`.
3. **Try parameters from the CLI** before changing defaults: `--minWeight`, `--maxPileFrac`, `--maxPileMinutes`, `--minPileSize`, `--resolution`, `--arc`, `--intra`.
4. **Acceptance criteria** (the project's definition of done):
   - each set is stylistically coherent (its top tags agree, and its name makes sense);
   - `back-to-back artists: 0` unless a set is dominated by one artist;
   - orphans are only tracks ListenBrainz/MusicBrainz really don't know;
   - the party arc puts calm piles (trip-hop, downtempo) last and high-energy piles (punk, dance) around 55–75% of the night;
   - output is deterministic: run twice and diff.
5. **Lock it in.** Add or adjust a unit test in `tests/core.test.mjs` that captures the fix. Keep the demo fixture test (`demo playlist: one style per pile…`) green. Diff the `inspect` output before and after, and summarise it for the user.
6. If defaults or the algorithm changed, update `docs/ARCHITECTURE.md` (and the README tuning or troubleshooting sections if user-visible).
