# Playlist Flow

**Turn a messy collaborative Spotify playlist into DJ sets that flow.**

Everyone at the party dumped songs into a single collaborative playlist: post-punk, pop, punk, alt-rock, trip-hop, all mixed up. Playlist Flow groups the songs into **sets of similar-sounding music** (one post-punk set, one trip-hop set, and so on). It then **plans the night**: sets follow an energy arc (warm-up → peak → late night), songs within a set are chained by similarity, a "bridge" song eases each change of set, and the same artist never plays twice in a row.

It's a small **Node server, with zero npm dependencies**. It serves the page and keeps a **shared cache** of open music-similarity data from [ListenBrainz](https://listenbrainz.org) and [MusicBrainz](https://musicbrainz.org). Once one person has analysed a song, it's instant for everyone after. Your Spotify login stays in your browser; the server only ever sees song titles.

> Try it without any setup: run the server, open the page and click **"Try the demo playlist"**.

---

## What you get

- **Sets**: named groups of songs ("new wave · post-punk", "trip-hop · downtempo"), each with a start time, length, energy and genre tags.
- **Night plan**: the running order with clock times, an energy chart with the target arc, and a similarity indicator for each transition.
- **Live tuning**: night shape (party / ramp / plateau / wind-down / pure similarity), maximum set length, similarity threshold, duplicates, and ordering within a set (smoothest / release date / tempo).
- **Output**, written to Spotify only when you click:
  - **Save as a new playlist** `"<name> — Flow (YYYY-MM-DD)"`. This is the recommended choice.
  - **Save each set as its own playlist**. Handy when several DJs share the night.
  - **Reorder the original**, after a confirmation. It uses *move* operations, so Spotify keeps who added each song.
  - **CSV / text export**, plus an analysis-data JSON you can replay offline.

## How it works

Spotify no longer gives apps audio features, recommendations or radio (removed Nov 2024). Since 1 Dec 2026, **Last.fm's API requires a paid Pro subscription**. So the "sound" comes from **ListenBrainz**, the open-data alternative (free, no key):

1. The browser reads the playlist from Spotify and sends titles and artists to the server.
2. The server **matches** each song to its MusicBrainz recording. It searches, drops covers, live versions and karaoke, then keeps the most-listened version. It then fetches **similar recordings** ("people who listen to this also listen to…"), **similar artists** and **genre tags**. Everything is cached in SQLite and shared by all users.
3. The browser builds a similarity graph *between the playlist's own songs*, clusters it into sets, and plans the night.

Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Run it

Requires **Node ≥ 22.13** (for built-in SQLite). There's nothing to install.

```bash
cp .env.example .env      # set SPOTIFY_CLIENT_ID (see below)
npm start                 # → http://127.0.0.1:8000/
```

Or with Docker:

```bash
docker compose up -d      # → http://127.0.0.1:8000/, cache in a volume
```

It's meant to run **locally** when you need it (the cache in `./data` grows over time, so later parties are faster). If you ever want it online with HTTPS, see **[docs/DEPLOY.md](docs/DEPLOY.md)**.

### Configuration (`.env`)

| Variable | Default | |
|---|---|---|
| `SPOTIFY_CLIENT_ID` | — | Your Spotify app's Client ID (public; there's **no secret**). Without it, users paste their own in Settings. |
| `LISTENBRAINZ_TOKEN` | — | Optional, free ([listenbrainz.org/settings](https://listenbrainz.org/settings/)). Enables ListenBrainz's batched song matcher, which is faster and more accurate. |
| `PORT` / `HOST` | `8000` / `127.0.0.1` | Docker sets `HOST=0.0.0.0`. |
| `DB_PATH` | `./data/cache.sqlite` | The shared cache. |
| `LB_RPS` | `1` | Requests per second to ListenBrainz Labs. Please stay polite. |
| `ENABLE_TEMPO` | `1` | Optional BPM lookup from Deezer (best effort). |
| `CONTACT_URL` | repo URL | Sent in the User-Agent, as MetaBrainz asks. |
| `TRUST_PROXY` | `0` | Set to `1` behind Caddy/nginx (per-IP limits use `X-Forwarded-For`). |
| `JOBS_PER_HOUR` | `60` | Per-IP analysis limit. |

### Spotify app (once, about 3 minutes)

1. Go to <https://developer.spotify.com/dashboard> → **Create app**, and tick **Web API**.
2. **Redirect URIs**: add the exact URL of your page, trailing slash included:
   - production: `https://your-domain/`
   - local: `http://127.0.0.1:8000/` (Spotify refuses `localhost`).
3. Put the **Client ID** in `.env`. You don't need the client secret: login uses PKCE in the browser.
4. **Personal-tier limits:** the app owner needs Spotify **Premium**, and the app works for the owner plus **5 users** you add under *User Management* (their Spotify e-mail addresses). Friends who aren't on that list can paste their own Client ID in the page's Settings.

Scopes requested: `playlist-read-private playlist-read-collaborative playlist-modify-private playlist-modify-public`. Collaborative playlists are always private.

---

## Usage

1. **Connect Spotify**, then paste a playlist link or pick one of your playlists.
2. Wait for the analysis. Songs already in the cache are instant. New songs take about 1–2 s each (ListenBrainz asks for 1 request per second), so a fresh 200-song playlist takes about 5–7 minutes the first time. Adding `LISTENBRAINZ_TOKEN` makes it faster.
3. Tune the sets with the controls. Changes are instant and make no new requests.
4. Save: **new playlist** first, and "reorder the original" only when you're happy.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `INVALID_CLIENT: Invalid redirect URI` | The page URL must match a Redirect URI of the Spotify app **exactly** (scheme, host, port, trailing slash). Use `127.0.0.1`, not `localhost`. |
| `Spotify 403` | Your account isn't on the app's *User Management* list, or you can't edit that playlist. 403s on `audio-features` or `recommendations` mean someone used a deprecated endpoint. Those are gone and are **not** used here. Don't work around them. |
| `Spotify 404` on a playlist | It's private and not yours, or it's a Spotify editorial playlist (not readable by apps). |
| Songs "not found in MusicBrainz" | Very new, obscure, or local songs. They're still grouped by artist and tags when possible; otherwise they go to the final "unsorted" block. MusicBrainz is open: you can add missing songs there. |
| Analysis is slow | First run on new songs is rate-limited by design. Set `LISTENBRAINZ_TOKEN`. Later runs are cached. |
| "Too many analyses" | Per-IP limit (`JOBS_PER_HOUR`). |
| One giant set / tiny sets | Use the "Split piles above", "Max set length" and similarity threshold controls. |
| "Reorder the original" refuses | The playlist changed after the analysis. Analyse again. |

## Privacy

- The **browser** talks to Spotify directly (PKCE). The token never reaches the server.
- The **server** receives song titles and artist names only. It forwards them to ListenBrainz/MusicBrainz (and Deezer if tempo is enabled), caches the answers, and keeps finished jobs in memory for 1 hour. No accounts and no tracking.

## Development

```bash
npm test                     # offline tests (node:test): core, API clients, server, HTTP
npm run dev                  # server with auto-reload
npm run live-check           # demo songs through the REAL ListenBrainz + clustering (uses ./data cache)
LIVE=1 npm test              # + live ListenBrainz integration test
node scripts/inspect.mjs [snapshot.json] --edges    # replay the pipeline in the terminal
node scripts/e2e-mock.mjs    # real server + fake ListenBrainz + mocked Spotify, in a headless browser
```

No framework, no bundler, no npm dependencies. See [CLAUDE.md](CLAUDE.md) for conventions.

## Roadmap / ideas

- Tuning the clustering on real playlists (French pop vs new wave, for instance).
- Optional Last.fm provider for those who pay for Pro (server-side key).
- Cache pre-warming: crawl the similar songs of popular songs during idle time.
- Drag-and-drop edits, assigning sets to DJs, custom arc curves, key-aware (Camelot) mixing.

## Credits

Similarity and metadata: [ListenBrainz](https://listenbrainz.org) and [MusicBrainz](https://musicbrainz.org) (MetaBrainz Foundation, open data). Tempo: Deezer API. Ideas from IntelliDJ, spotify-playlist-sorter, spotgen, spotify-similar-tracks, playlist-builder and ISMIR 2017 "Automatic Playlist Sequencing and Transitions". Not affiliated with Spotify.

License: MIT.
