# Playlist Flow

**Turn a messy collaborative Spotify playlist into DJ sets that flow.**

Everyone at the party dumped songs into a single collaborative playlist: post-punk, pop, punk, alt-rock, trip-hop, all mixed up. Playlist Flow groups the songs into **sets of similar-sounding music** (one post-punk set, one trip-hop set, and so on). It then **plans the night**: sets follow an energy arc (warm-up → peak → late night), songs within a set are chained by similarity, a "bridge" song eases each change of set, and the same artist never plays twice in a row.

It's a **single static web page**. Everything runs in your browser: no server, no account, no tracking. Host it on GitHub Pages (or any static host) and share the link.

> **Live:** <https://saintecroquette.github.io/AutoDJ/>. Try it without any setup: open the page and click **"Try the demo playlist"**.

---

## What you get

- **Sets**: named piles of songs ("post-punk · new wave", "trip-hop · downtempo"), each with a start time, length, energy and top tags. Ready for a DJ to pick up, or for automatic mixing between songs of the same style.
- **Night plan**: the running order with clock times (from "Party starts at"), an energy chart with the target arc, and a similarity indicator for each transition.
- **Tuning, live**: night shape (party / ramp / plateau / wind-down / pure similarity), maximum set length, similarity threshold, duplicate handling, and ordering within a set (smoothest transitions / release date / tempo).
- **Output**, written to Spotify only when you click:
  - **Save as a new playlist** `"<name> — Flow (YYYY-MM-DD)"`. This is the recommended choice.
  - **Save each set as its own playlist** `"<name> — Set 3: post-punk · new wave"`. Handy when several DJs each take a set.
  - **Reorder the original**, after a confirmation. It uses *move* operations, so Spotify keeps who added each song and when.
  - **CSV / text export** of the running order, plus an **analysis-data JSON** you can re-run offline.

## How it works (short version)

Spotify no longer gives third-party apps audio features, recommendations, related artists or radio (all removed in Nov 2024). So the "sound" of a song comes from **Last.fm listening data**:

1. Read the playlist from Spotify.
2. For each song and artist, ask Last.fm for `track.getSimilar`, `artist.getSimilar` and the top tags.
3. Link two songs **of the playlist** when Last.fm says they're similar, when they share an artist, or when their tags overlap strongly.
4. Cluster the graph: connected components above a threshold, then Louvain community detection to split piles that are too big or too long.
5. Order the sets along the energy arc, chain the songs within each set by similarity, choose bridge songs, and keep the same artist from playing twice in a row.

Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Setup (about 3 minutes, once)

You need two free keys. Paste them into **Settings** on the page. They are stored only in your browser.

### 1. Spotify Client ID

1. Go to <https://developer.spotify.com/dashboard> → **Create app**.
2. **APIs used**: tick **Web API**.
3. **Redirect URIs**: add the exact address of the page, with the trailing slash:
   - GitHub Pages: `https://<you>.github.io/<repo>/`
   - Local dev: `http://127.0.0.1:8000/`. Spotify does **not** accept `localhost`; use the loopback IP.

   Settings shows the exact URI to copy.
4. Copy the **Client ID** into Settings. There's **no client secret**: the page uses the PKCE flow, made for browser apps.
5. Scopes requested at login: `playlist-read-private playlist-read-collaborative playlist-modify-private playlist-modify-public`. Collaborative playlists are always private, hence the "private" scopes.

**Spotify's Personal-tier limits (2026):** the app owner needs Spotify **Premium**, and an app works for the owner plus **up to 5 other users** you add under *User Management* in the dashboard. For a public site, each visitor should create their own Client ID (same 3 steps). The Settings dialog is built for that.

### 2. Last.fm API key

1. Go to <https://www.last.fm/api/account/create>. Any name is fine; the callback URL can stay empty.
2. Copy the **API key** into Settings. You don't need the shared secret: the page only uses read-only methods.

Last.fm responses are cached in your browser (IndexedDB, 30 days). Re-analysing a playlist, or analysing one that overlaps with it, is nearly instant.

---

## Usage

1. **Connect Spotify**, then paste a playlist link or pick one of your playlists.
2. Wait while Last.fm is queried. It's polite: about 4 requests/second, so roughly 2 minutes for 200 songs the first time and seconds afterwards.
3. Look at the sets and the running order, and tune with the controls. Changes apply instantly; there are no new API calls.
4. Save: **new playlist** first. Use "reorder the original" only once you're happy.

You can read any playlist your account can see. You can **reorder** a playlist only if you own it or it's collaborative and you're a collaborator. Copies always work.

## Publish your own copy (GitHub Pages)

1. Fork or push this repository to GitHub. The web app lives in the `Auto DJ/` folder of the repo.
2. **Settings → Pages → Source: GitHub Actions.** The included workflow (`.github/workflows/pages.yml` at the repo root) runs the tests and deploys `Auto DJ/` on every push to `main` that touches it.
3. Add `https://<you>.github.io/<repo>/` as a Redirect URI of your Spotify app.
4. Optional: put your Client ID and Last.fm key in `js/config.js` so your friends don't have to paste them. Both are public identifiers in a browser app; **never** put a client *secret* there. Remember the 5-user limit: add your friends' Spotify e-mails under *User Management*.

Any static host works (Netlify, Cloudflare Pages, `python3 -m http.server`). There's no build step.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `INVALID_CLIENT: Invalid redirect URI` at login | The page URL must match a Redirect URI in your Spotify app **exactly**: scheme, host, port, path, trailing slash. Use `127.0.0.1`, not `localhost`. |
| `Spotify 403` | Your account isn't allow-listed on that Client ID (*User Management*), or you can't edit that playlist. 403s on `audio-features`, `recommendations` or `related-artists` mean someone tried a deprecated endpoint. Those are gone for new apps, and this project deliberately doesn't use them. **Don't work around them.** |
| `Spotify 404` on a playlist | It's private and not yours, or it's a Spotify editorial playlist (not readable by third-party apps). |
| "Last.fm: Invalid API key" | Check the key in Settings (it's the *API key*, not the shared secret). |
| Many songs end up "unsorted" | Last.fm has no data for them (very new or obscure tracks, local files). Lower the similarity threshold, or accept them as a final "anything goes" block. |
| One giant set | Lower "Split piles above" or "Max set length". If the songs are all genuinely similar, the app keeps them together on purpose. |
| Everything in tiny sets | Lower the similarity threshold (try 0.08). |
| "Reorder the original" refuses | Someone changed the playlist after you analysed it. Analyse again. |

## Privacy

The page talks directly from your browser to `api.spotify.com`, `accounts.spotify.com` and `ws.audioscrobbler.com` (plus `api.deezer.com` if you opt in to the BPM lookup). Your token, keys and cache stay in your browser's storage. A Content-Security-Policy blocks every other destination.

## Development

```bash
npm test                 # offline unit tests (node:test, no dependencies)
npm run serve            # http://127.0.0.1:8000/
node scripts/inspect.mjs                     # run the pipeline on the demo, in the terminal
node scripts/inspect.mjs snapshot.json --edges --minWeight 0.2   # on a real playlist export
node scripts/screenshot.mjs node scripts/inspect.mjs snapshot.json --edges --minWeight 0.2   # on a real playlist exportnode scripts/inspect.mjs snapshot.json --edges --minWeight 0.2   # on a real playlist export node scripts/e2e-mock.mjs   # headless browser checks (need Playwright; see file headers)
LASTFM_API_KEY=... npm test                  # also run the live Last.fm test
```

No framework, no bundler, no npm dependencies: plain ES modules. See [CLAUDE.md](CLAUDE.md) for conventions and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the algorithm.

## Roadmap / ideas

- **More similarity sources**: ListenBrainz (similar recordings/artists, LB Radio; open data, MBID-based), MusicBrainz and Discogs genres/styles to fill Last.fm gaps.
- **Key-aware mixing** (Camelot wheel) when a source for musical key is available.
- **Drag-and-drop** manual edits to the running order before saving.
- **Custom arc curves** (draw your own energy curve), plus fixed "moments" such as a midnight countdown track.
- **Split by DJ**: assign sets to DJs with time slots.

## Credits / prior art

Ideas mined from [IntelliDJ](https://github.com/OhmGeek/IntelliDJ), [spotify-playlist-sorter](https://github.com/harrisonpim/spotify-playlist-sorter), [spotgen](https://github.com/epsil/spotgen), [spotify-similar-tracks](https://github.com/SergioSkomolo/spotify-similar-tracks), [playlist-builder](https://github.com/mattwparas/playlist-builder) and "Automatic Playlist Sequencing and Transitions" (ISMIR 2017). Similarity data © Last.fm users. Not affiliated with Spotify or Last.fm.

License: MIT.
