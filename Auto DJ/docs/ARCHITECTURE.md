# Architecture

## Shape of the app

A static single-page app with no build step and no npm runtime dependencies.

```
index.html            UI skeleton + strict CSP
css/style.css         light/dark theme (validated categorical palette for set colours)
js/config.js          deploy-time defaults (public Client ID / Last.fm key, repo URL)
js/app.js             UI glue: state, rendering (textContent only), event wiring
js/api/               network — the only modules that touch fetch/DOM-scripts
  spotify.js          PKCE auth, playlist read/write (2026 /items endpoints)
  lastfm.js           throttled, cached, retrying Last.fm client + bulk fetcher
  deezer.js           OPTIONAL BPM via JSONP (opt-in)
  cache.js            IndexedDB KV cache with TTL (memory fallback)
js/core/              pure logic — no network, no DOM, fully unit-tested
  normalize.js        artist/title normalisation for matching
  tags.js             tag cleaning, energy dictionary, pile naming (TF-IDF)
  similarity.js       evidence → weighted edges between playlist tracks
  graph.js            components, Louvain, modularity, clusterTracks()
  sequence.js         arc ordering, flow paths, bridges, artist declumping
  pipeline.js         analyze(items, data, options) → result
  apply.js            copy / sets / in-place (move planning), CSV/text export
  serialize.js        snapshot (items + Last.fm data) for offline replays
js/demo/fixture.js    deterministic demo playlist + synthetic Last.fm data
scripts/inspect.mjs   CLI: replay the pipeline on the demo or on a snapshot
tests/*.test.mjs      node:test (offline mocks + skipped-by-default live tests)
```

Data flow: `Spotify items` + `Last.fm data` → `analyze()` → `result` → render / apply.
`analyze()` is pure and fast (milliseconds for hundreds of tracks). Every tuning control re-runs it with no network calls.

## Similarity graph (`similarity.js`)

Nodes are the unique playlist tracks. Edge evidence comes from several sources, and each source keeps the max over both directions:

| source | value | why |
|---|---|---|
| `track` | Last.fm `track.getSimilar` match (0..1) × 1.0 | Primary signal: the closest public equivalent of "song radio". |
| `artist` | `artist.getSimilar` match × 0.5 | Track similarity is empty for most non-hit tracks. Artist similarity is far denser and rescues the long tail. |
| `sameArtist` | 0.55 | Two songs by one artist belong to the same set. Declumping later keeps them apart in the order. |
| `tags` | (cosine − 0.5) / 0.5 × 0.35, if cosine ≥ 0.5 | Weakest signal. Mainly attaches otherwise isolated tracks. |

Sources combine with a **noisy-OR** (`1 − Π(1 − wᵢ)`): independent evidence adds up but never exceeds 1.
Edges are only created between tracks that are *in the playlist*. A Last.fm result is matched back on the normalised `artist|title` key (accents, "The", `&`, "- Remastered 2011", "(feat. X)", "(Live)" and "[… Remix]" are stripped). There's never a free-text search, so remixes and edits can't attach to the wrong version.

Tag vectors are the track's top tags, topped up with the artist's tags at 0.4–0.8 weight because track tags are sparse. Junk tags ("seen live", "favorites", nationalities, years, artist names) are dropped.

## Clustering (`graph.js`)

1. **Tier 1**: connected components over edges with `w ≥ minWeight` (default 0.15).
2. **Tier 2**: a pile is "too big" if it has more than `maxPileFrac` (default 25%) of the playlist, or lasts longer than `maxPileMinutes` (default 75, about one DJ set). Too-big piles are split with **Louvain** (our own deterministic implementation, seeded visiting order). Resolution is raised ×1.6 until the pile splits. A split is accepted only if its **modularity ≥ 0.1** and no shard is smaller than `minPileSize`. A homogeneous blob (all songs genuinely similar) therefore stays one set instead of being shattered.
3. **Tiny piles** (< 3 songs) merge into the pile they're most connected to, counting *all* edges, even those below the threshold. A connected pair with no tie to anything else stays a mini-set. Songs with no connection at all, or no Last.fm data, become **orphans**: listed in the report and appended at the end in their original order.

Piles are named from their tags with a TF-IDF score, so they get *distinctive* names ("post-punk · new wave") instead of "rock" everywhere.

## Sequencing (`sequence.js`)

**Energy** (0..1) per track: a weighted mean of a curated tag→energy dictionary (punk 0.9, dance 0.85, rock 0.7, post-punk 0.66, pop 0.66, trip-hop 0.3, ambient 0.1, plus regex fallbacks). It's blended 65/35 with BPM when known. Very long songs get a small penalty, which nudges them later. Pile energy is the median.

**Pile order** minimises

```
cost = arcWeight · Σ (energyₙₒᵣₘ(pile at slot s) − arc(s))² + transitionWeight · Σ (1 − affinity(adjacent piles))
```

where `arc` is a curve (party: 0.45 → 1.0 at 65% → 0; also ramp, plateau and descend). `affinity` is the best cross-pile transition similarity. The search starts from rank-matching (piles sorted by energy assigned to slots sorted by target), then runs a deterministic local search over swaps and moves. With `arc: 'similarity'` it chains piles greedily by affinity instead. The party curve ends lower than it starts on purpose: otherwise the warm-up and late-night slots compete for the same calm piles, and trip-hop could open the night.

**Bridges**: for each pair of adjacent piles, the (exit, entry) pair with the highest *transition similarity* is pinned last in the first pile and first in the next. Transition similarity is the graph edge, or half the raw tag cosine when the two tracks share no edge.

**Within a pile** ("flow" mode): a Hamiltonian path that maximises adjacent similarity. It's greedy nearest-neighbour from the entry track, then 2-opt with fixed endpoints. Small penalties apply for BPM jumps and era jumps, and a large one for the same artist. Alternative modes: release date ("era") or tempo ("bpm"), with bridges still pinned.

**Declumping**: a final greedy pass per pile reorders as little as possible so no two adjacent songs share any credited artist, featured artists included. It respects the last song of the previous pile. A pigeonhole guard places a dominant artist early so it stays placeable. Unavoidable cases (a set that is 80% one artist) are reported.

## Writing to Spotify (`apply.js`)

- **copy**: `POST /me/playlists`, then `PUT /playlists/{id}/items` (100 URIs) plus `POST …/items` per further 100.
- **sets**: the same, once per pile, in arc order.
- **in-place**: re-reads the playlist and aborts if it changed since the analysis. It then applies `planMoves()`: a minimal-ish sequence of `{range_start, insert_before, range_length}` moves, with consecutive runs moved as blocks, passing `snapshot_id`. Moves preserve `added_by` / `added_at`. A full replace would make every song look like the current user added it, which is bad in a collaborative playlist. Duplicates, local files and episodes go to the end; nothing is ever deleted.

## API constraints we design around (as of Dec 2026)

- Gone for new apps since Nov 2024: `audio-features`, `audio-analysis`, recommendations, related artists, algorithmic/radio playlists. **Never** call them or scrape around them.
- Feb 2026: `/playlists/{id}/tracks` → `/playlists/{id}/items`, and `/users/{id}/playlists` → `/me/playlists`. Track `popularity` and `linked_from` were removed for Personal-tier apps, so popularity is **not** used. `external_ids` (ISRC) is treated as optional. Playlist items can come as `item` (2026 schema) or `track` (legacy); both are accepted.
- Personal tier: the owner needs Premium; at most the owner plus 5 allow-listed users per Client ID. That's why the Client ID is user-configurable in the UI.
- Redirect URIs: https, or `http://127.0.0.1:<port>` loopback (no `localhost`).
- Last.fm: about 5 req/s allowed, and we use about 4 with jitter. Error 29 (rate limit), 11, 16 and 8 are retried with exponential backoff. Error 6 (not found) is cached as empty. 10, 26 and 4 (bad key) are fatal. Network errors are retried, then treated as "no data" (not cached).
- Deezer: no CORS, so JSONP only. It's opt-in because it executes a third-party script. BPM is often 0, so it's best effort.

## Deviations from the original brief (and why)

| Brief | What we did | Why |
|---|---|---|
| Python CLI | Static web app (plain ES modules) | The owner wants a page anyone can use from GitHub Pages. A CLI would duplicate the core logic. `scripts/inspect.mjs` covers the "terminal report" need. |
| `track.getSimilar` only | + `artist.getSimilar`, same artist, tag cosine (noisy-OR) | Track similarity is very sparse outside hits. Without these, most of a party playlist ends up isolated. |
| Popularity heuristic | Dropped | `popularity` was removed from the API for Personal apps (Feb 2026). |
| `PUT …/tracks` replace for in-place | Move operations on `/items` | Preserves who added what. `/tracks` no longer exists. |
| Apple MusicKit tempo layer | Deezer JSONP (opt-in) | MusicKit needs a developer token signed with a private key. That's impossible to keep secret in a static page. |
| `LASTFM_SHARED_SECRET`, env vars | API key only, entered in Settings / `config.js` | Read-only Last.fm methods don't need the secret, and a static page has no environment. |
| Louvain from networkx | Own deterministic Louvain + modularity guard | No Python. The guard prevents splitting homogeneous piles into noise. |
| "Bridge = best track in B vs A" | Joint (exit of A, entry of B) choice | Gives better transitions, because the exit track is chosen too. |
| Release-date ordering within a pile | Default is a similarity path; era and bpm modes are available | Smoother transitions for DJs. Era is still one click away. |
