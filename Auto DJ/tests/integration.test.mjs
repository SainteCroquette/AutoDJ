// Live tests — skipped unless credentials are in the environment.
//   LASTFM_API_KEY=... npm test
//   SPOTIFY_TOKEN=... SPOTIFY_PLAYLIST_ID=... npm test   (read-only, never writes)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LastfmClient } from '../js/api/lastfm.js';
import { SpotifyClient } from '../js/api/spotify.js';

const LASTFM = process.env.LASTFM_API_KEY;
const SP_TOKEN = process.env.SPOTIFY_TOKEN;
const SP_PLAYLIST = process.env.SPOTIFY_PLAYLIST_ID;

test('live Last.fm: track.getSimilar returns matches for a well-known track', { skip: !LASTFM && 'LASTFM_API_KEY not set' }, async () => {
  const c = new LastfmClient({ apiKey: LASTFM });
  const sims = await c.trackSimilar('Massive Attack', 'Teardrop - 2006 Remaster');
  assert.ok(sims.length > 10, `got ${sims.length}`);
  assert.ok(sims.every((s) => s.match >= 0 && s.match <= 1));
});

test('live Spotify: read a playlist via /items (read-only)', { skip: !(SP_TOKEN && SP_PLAYLIST) && 'SPOTIFY_TOKEN / SPOTIFY_PLAYLIST_ID not set' }, async () => {
  const mem = new Map([['pf.spotify.token', JSON.stringify({ access_token: SP_TOKEN, expires_at: Date.now() + 3e6 })]]);
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const sp = new SpotifyClient({ storage });
  const items = await sp.playlistItems(SP_PLAYLIST);
  assert.ok(items.length > 0);
});
