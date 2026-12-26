# Playlist Flow: notes for agents and contributors

A small Node server plus a framework-free page. It re-sequences a collaborative Spotify playlist into coherent DJ sets using open ListenBrainz/MusicBrainz similarity data, cached server-side in SQLite and shared by all users. Read `docs/ARCHITECTURE.md` for the design and algorithm, `docs/DEPLOY.md` for hosting, and `README.md` for user-facing setup.

## Commands
- `npm test`: offline tests (node:test, Node ≥ 22.13, zero dependencies) covering core, browser API clients, server and HTTP. Must stay green.
- `npm start` / `npm run dev`: server on http://127.0.0.1:8000/. Config lives in `.env` (see `.env.example`). Use 127.0.0.1, never `localhost`: Spotify rejects localhost redirect URIs.
- `npm run live-check [snapshot.json]`: runs real songs through the **real** ListenBrainz plus clustering. Uses `./data/cache.sqlite`, so re-runs are instant.
- `LIVE=1 npm test`: adds the live ListenBrainz integration test.
- `node scripts/inspect.mjs [snapshot.json] [--edges] [--minWeight 0.2 --arc ramp …]`: offline replay of the pipeline.
- `node scripts/e2e-mock.mjs`: real server (fake ListenBrainz from the demo fixture) plus mocked Spotify in a headless browser: analyse → save copy. Fails on deprecated Spotify endpoints.
- `node scripts/screenshot.mjs`: smoke test plus light/dark screenshots against a running server.
- `docker compose up -d`: same thing in a container, with the cache in a volume.

## Invariants: don't break these
- **No build step, no npm dependencies.** Server: `node:http` and `node:sqlite`. Page: plain ES modules. Don't add frameworks or bundlers.
- **`js/core/` is pure**: no fetch, no DOM, no time-dependent output, no unseeded randomness. Same input gives the same order. It's shared by browser and server.
- **Spotify stays in the browser.** The server never receives tokens, only `{id, name, artists}`. No client secret anywhere.
- **Network**: browser code in `js/api/`; server upstream calls in `server/listenbrainz.js` and `server/deezer.js`. Clients take `fetchImpl` and `sleep` as injectables, so tests mock them.
- **Be polite to MetaBrainz**: every upstream call goes through the per-host `Limiter`, with a real User-Agent and contact URL. Honour `X-RateLimit-*`. Cache aggressively. Never parallelise around the limiter.
- **Never use deprecated Spotify endpoints** (audio-features, audio-analysis, recommendations, related-artists, `/playlists/{id}/tracks`, `/users/{id}/playlists`), never scrape, and don't use Last.fm (paid since Dec 2026) unless as an optional, explicitly configured provider.
- **Untrusted text** goes into the DOM only via `textContent` (the `h()` helper). The CSP (sent by `server/app.js`, mirrored in `index.html`) forbids inline scripts and styles.
- **The static server is a whitelist**: only `index.html`, `css/` and `js/` are served. Never expose `server/`, `data/` or `.env`.
- **Nothing writes to Spotify** unless the user clicks save. In-place reorders use *move* operations and abort if the playlist changed.
- Edges only between playlist tracks: match by MBID, else by normalised `artist|title`. Upstream failures never crash a job: they're listed in `failures` and **not cached**, so they're retried next time.

## Where to change what
- Song matching (covers, live versions, remasters): `server/resolve.js` and `js/core/normalize.js`, with tests in `tests/server.test.mjs` and `tests/core.test.mjs`.
- Upstream endpoints and algorithms: `server/listenbrainz.js` (`ALGORITHMS`). Cache TTLs: `TTL` in `server/enrich.js`.
- Genre energy and set names: `TAG_ENERGY`, `JUNK` and `namePile` in `js/core/tags.js`.
- Edge weights: `DEFAULT_WEIGHTS` in `js/core/similarity.js`. Cluster sizes: `DEFAULT_CLUSTER_OPTS` in `js/core/graph.js`. Arcs: `ARCS` in `js/core/sequence.js`, plus an `<option>` in `index.html`.
- API surface: `server/app.js`, mirrored by `js/api/flowserver.js`.
- UI: `index.html`, `css/style.css`, `js/app.js`. Set colours use the validated palette `--s1..--s8` in fixed order; sets 9+ are grey, and identity is always also given as text.

## Skills
- `.claude/skills/tune-sequencer`: evaluate clustering/sequencing changes (inspect, live-check).
- `.claude/skills/verify-ui`: check the page in a real browser (screenshot, e2e-mock).

## Repo layout
Monorepo `SainteCroquette/AutoDJ` (git root = parent directory). This folder is the app; `brain/` next to it is a separate project. CI (`.github/workflows/ci.yml` at the repo root) runs the offline tests. The owner runs the app locally (`npm start`); hosting is optional (docs/DEPLOY.md).

## Docs to keep in sync
When behaviour changes, update `README.md`, `docs/ARCHITECTURE.md` (including the "Deviations" table), `docs/DEPLOY.md` if ops change, and this file.
