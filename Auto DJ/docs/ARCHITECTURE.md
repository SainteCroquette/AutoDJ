# Architecture

## Shape of the app

A small Node server (zero npm dependencies: `node:http` and `node:sqlite`) plus a framework-free page.

```
index.html, css/, js/      the page (served by the server; plain ES modules, no build)
  js/app.js                UI glue: state, rendering (textContent only), event wiring
  js/api/spotify.js        PKCE auth + playlist read/write (2026 /items endpoints), in the browser
  js/api/flowserver.js     client for our server's job API + conversion to pipeline data
  js/core/                 pure logic: no network, no DOM, fully unit-tested
    normalize.js           artist/title normalisation for matching
    tags.js                tag cleaning, energy dictionary, pile naming (TF-IDF)
    similarity.js          evidence → weighted edges between playlist tracks
    graph.js               components, Louvain, modularity, clusterTracks()
    sequence.js            arc ordering, flow paths, bridges, artist declumping
    pipeline.js            analyze(items, data, options) → result
    apply.js               copy / sets / in-place (move planning), CSV/text export
    serialize.js           snapshot (items + similarity data) for offline replays
  js/demo/fixture.js       deterministic demo playlist + synthetic similarity data
server/
  index.js                 entry: env config, wiring
  start.js                 startServer({lb, cache, deezer, config}): also used by e2e with fakes
  app.js                   HTTP: static whitelist + JSON API, validation, per-IP limit, CSP
  jobs.js                  in-memory job queue (concurrency 2, results kept 1 h)
  enrich.js                tracks → MBIDs → metadata/tags → similar recordings/artists (→ BPM)
  resolve.js               pure: pick the canonical recording among search candidates
  listenbrainz.js          ListenBrainz/MusicBrainz client, per-host rate limiting, retries
  deezer.js                optional BPM lookup
  db.js                    SQLite KV cache with TTLs (shared by all users)
  ratelimit.js             serialised per-host limiter
scripts/                   inspect (offline replay), live-check (real data), e2e-mock, screenshot
tests/                     node:test: core, api clients, server/HTTP; live tests opt-in
```

Data flow:

```
browser: Spotify /items ─► tracks ─► POST /api/jobs ─► poll ─► result ─► toPipelineData ─► analyze() ─► render/save
server:  job ─► cache? ─► (miss) ListenBrainz/MusicBrainz ─► cache ─► result
```

`analyze()` is pure and runs in the browser in milliseconds. Every tuning control re-runs it with no network calls. The **server never sees Spotify tokens**: it receives only `{id, name, artists}` per track.

## Similarity data (`server/enrich.js`)

Per job, every step is served from the SQLite cache when possible:

1. **Match** each Spotify track to a MusicBrainz *recording*:
   - with `LISTENBRAINZ_TOKEN`: the batched MBID mapper (`POST /1/metadata/lookup/`);
   - otherwise: Labs `recording-search` (MusicBrainz structured search as a second chance). `resolve.js` keeps candidates whose artist credit and normalised title match, and drops covers, live, karaoke, remix and demo versions unless the Spotify title has the same marker. The most-listened candidate wins (`POST /1/popularity/recording`), because search ranking often puts covers first.
2. **Metadata** (batched): artist MBIDs, plus tags for recording, release group and artist (MusicBrainz genres and folksonomy tags).
3. **Similar recordings** (Labs `similar-recordings`, batched 10 per call). This is listening-session co-occurrence, the open equivalent of "song radio".
4. **Similar artists** (Labs `similar-artists`, one call per artist).
5. Optional **BPM** (Deezer search → track).

Scores are normalised per list (best = 1) and lists are de-duplicated by MBID. TTLs: matches 180 d, metadata 60 d, similarity 30 d, misses 14 d. Transient upstream failures are recorded in `failures` and **not cached**, so the next run retries them.

## Similarity graph (`js/core/similarity.js`)

Nodes are the unique playlist tracks. Edge evidence comes from several sources, each keeping the max over both directions:

| source | value | why |
|---|---|---|
| `track` | similar-recording match (0..1) × 1.0 | Primary signal. Matched by recording MBID, falling back to the normalised `artist\|title` key, because different releases of a song can have different MBIDs. |
| `artist` | similar-artist match × 0.5 | Much denser than recording similarity; rescues the long tail. |
| `sameArtist` | 0.55 | Two songs by one artist belong in the same set. Declumping keeps them apart in the order. |
| `tags` | (cosine − 0.5) / 0.5 × 0.35, if cosine ≥ 0.5 | Weakest. Mostly attaches otherwise isolated tracks. |

Sources combine with a **noisy-OR** (`1 − Π(1 − wᵢ)`). Edges are only created between tracks that are *in the playlist*. Tag vectors are the recording and release-group tags, topped up with the artist's tags. Junk tags (nationalities, years, "seen live", artist names) are dropped.

## Clustering (`graph.js`)

1. **Tier 1**: connected components over edges with `w ≥ minWeight` (default 0.15).
2. **Tier 2**: a pile is "too big" if it has more than `maxPileFrac` (default 25%) of the playlist, or lasts longer than `maxPileMinutes` (default 75, about one DJ set). Too-big piles are split with **Louvain** (our own deterministic implementation, seeded visiting order). Resolution is raised ×1.6 until the pile splits. A split is accepted only if its **modularity ≥ 0.1** and no shard is smaller than `minPileSize`. A homogeneous blob (all songs genuinely similar) therefore stays one set instead of being shattered.
3. **Tiny piles** (< 3 songs) merge into the pile they're most connected to, counting *all* edges, even those below the threshold. A connected pair with no tie to anything else stays a mini-set. Songs with no connection at all, or no similarity data, become **orphans**: listed in the report and appended at the end in their original order.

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

- **Spotify**:
  - Gone for new apps since Nov 2024: `audio-features`, `audio-analysis`, recommendations, related artists, radio. **Never** call or scrape around them.
  - Feb 2026: `/playlists/{id}/tracks` became `/playlists/{id}/items`, and `/users/{id}/playlists` became `/me/playlists`. `popularity` and `linked_from` were removed for Personal apps; `external_ids` is treated as optional; items can come as `item` or `track`.
  - Personal tier: the owner needs Premium, and at most the owner plus 5 allow-listed users per Client ID. That's why a per-browser Client ID override exists.
  - Redirect URIs: https, or `http://127.0.0.1:<port>` (no `localhost`).
- **Last.fm**: since 1 Dec 2026, holding an API key requires a **Pro subscription**, so it's no longer used (possible optional provider later).
- **ListenBrainz/MusicBrainz**:
  - Free and open data; no key for everything we use. The `/1/metadata/lookup` mapper needs a free user token.
  - Rules: about 1 req/s per client, a meaningful `User-Agent` with contact info, honour `X-RateLimit-*` headers (the api host advertises 30 req / 10 s). Some Labs endpoints were removed in 2026 after AI-scraper abuse, so be a good citizen: global limiter, long cache TTLs.
  - Labs endpoints are "labs": algorithm names are configurable in `server/listenbrainz.js` (`ALGORITHMS`).
- **Deezer**: public API, 50 req / 5 s, BPM often 0. Server side only.

## Deviations from the original brief (and why)

| Brief | What we did | Why |
|---|---|---|
| Python CLI | Node server + framework-free page | The owner wants a web app anyone can use, with a shared cache (first version was a GitHub Pages static app). A CLI would duplicate the core logic. `scripts/inspect.mjs` covers the "terminal report" need. |
| Last.fm `track.getSimilar` | ListenBrainz similar recordings + similar artists, MusicBrainz tags | Last.fm requires a Pro subscription since Dec 2026. ListenBrainz is open data and free. |
| Track similarity only | + similar artists, same artist, tag cosine (noisy-OR) | Track similarity is sparse outside hits. Without these, most of a party playlist ends up isolated. |
| Popularity heuristic | Dropped | `popularity` was removed from the API for Personal apps (Feb 2026). |
| `PUT …/tracks` replace for in-place | Move operations on `/items` | Preserves who added what. `/tracks` no longer exists. |
| Apple MusicKit tempo layer | Deezer, server side (best effort) | MusicKit needs a signed developer token and an Apple developer account. Deezer is free; BPM coverage is partial. |
| JSON/SQLite cache of API responses | Shared server-side SQLite cache with TTLs, per-host rate limiting | One cache for everyone, so popular songs are instant and upstream load stays flat. |
| Louvain from networkx | Own deterministic Louvain + modularity guard | No Python. The guard prevents splitting homogeneous piles into noise. |
| "Bridge = best track in B vs A" | Joint (exit of A, entry of B) choice | Gives better transitions, because the exit track is chosen too. |
| Release-date ordering within a pile | Default is a similarity path; era and bpm modes are available | Smoother transitions for DJs. Era is still one click away. |
