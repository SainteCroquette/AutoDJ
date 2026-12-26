# Playlist Flow: notes for agents and contributors

Static single-page web app (GitHub Pages) that re-sequences a collaborative Spotify playlist into coherent DJ sets using Last.fm similarity. Read `docs/ARCHITECTURE.md` for the algorithm and `README.md` for user-facing setup.

## Commands
- `npm test`: offline unit tests (node:test, Node ≥ 20, zero dependencies). Must stay green.
- `npm run serve`: serves http://127.0.0.1:8000/. Use 127.0.0.1, never `localhost`: Spotify rejects localhost redirect URIs.
- `node scripts/inspect.mjs [snapshot.json] [--edges] [--minWeight 0.2 --arc ramp …]`: replays the pipeline in the terminal (demo by default, or an "analysis data" export from the app).
- `node scripts/screenshot.mjs`: headless smoke test plus light/dark screenshots (needs Playwright, see the file header).
- `node scripts/e2e-mock.mjs`: full non-demo flow in a headless browser with Spotify + Last.fm mocked at the network layer (analyse → save copy). It also fails if a deprecated endpoint is hit.

## Invariants: don't break these
- **No build step, no runtime deps.** Plain ES modules loaded directly by the browser. Don't add a bundler or framework.
- **`js/core/` is pure**: no fetch, no DOM, no `Date.now()`-dependent output, no unseeded randomness. Same input gives the same order (tests assert it).
- **Network only in `js/api/`.** Clients take `fetchImpl`, `sleep`, `storage` and `cache` as injectables, so tests mock them.
- **Never use deprecated Spotify endpoints**: audio-features, audio-analysis, recommendations, related-artists, `/playlists/{id}/tracks`, `/users/{id}/playlists`. Use `/playlists/{id}/items` and `POST /me/playlists`. Treat `popularity` and `external_ids` as absent.
- **Never scrape** Spotify web clients or use undocumented endpoints.
- **Untrusted text** (track, artist and playlist names) goes into the DOM only via `textContent`, through the `h()` helper in `app.js`. Never use `innerHTML` with data. The CSP in `index.html` forbids inline scripts and styles. Set styles via `el.style`, not `style=""` attributes.
- **Nothing writes to Spotify** unless the user clicks a save button. In-place reorders use *move* operations (they preserve added_by) and abort if the playlist changed since the analysis.
- Edges only between playlist tracks. Match Last.fm results on normalised `artist|title` keys only.
- Partial Last.fm failure never crashes a run: the track becomes an orphan and is listed in the warnings.

## Where to change what
- Matching problems ("remaster", "feat.", accents): `js/core/normalize.js` plus tests in `tests/core.test.mjs`.
- Genre energy / pile names: `TAG_ENERGY`, `JUNK` and `namePile` in `js/core/tags.js`.
- Edge weights: `DEFAULT_WEIGHTS` in `js/core/similarity.js`.
- Cluster sizes and thresholds: `DEFAULT_CLUSTER_OPTS` in `js/core/graph.js`.
- Arc shapes and ordering cost: `ARCS` and `DEFAULT_SEQ_OPTS` in `js/core/sequence.js`. A new arc also needs an `<option>` in `index.html`.
- UI: `index.html`, `css/style.css`, `js/app.js`. Set colours use the validated categorical palette (`--s1..--s8`) in fixed slot order. Sets 9+ fall back to muted grey; set identity is always also given as text ("S3").

## Skills
- `.claude/skills/tune-sequencer`: how to evaluate a change to clustering or sequencing.
- `.claude/skills/verify-ui`: how to check the page in a real browser.

## Repo layout
This folder is part of the `SainteCroquette/AutoDJ` monorepo (git root = parent directory; `brain/` next to it is a separate project). The Pages workflow lives at the repo root, `.github/workflows/pages.yml`, and deploys only `Auto DJ/{index.html,css,js}`. Live: https://saintecroquette.github.io/AutoDJ/

## Docs to keep in sync
When behaviour changes, update `README.md` (user-facing), `docs/ARCHITECTURE.md` (algorithm and API constraints, plus the "Deviations" table) and this file.
