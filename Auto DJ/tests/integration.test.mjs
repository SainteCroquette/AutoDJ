// Live tests against the real ListenBrainz / MusicBrainz APIs — opt-in:
//   LIVE=1 npm test
//   SPOTIFY_TOKEN=... SPOTIFY_PLAYLIST_ID=... npm test   (read-only, never writes)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ListenBrainz } from '../server/listenbrainz.js';
import { Cache } from '../server/db.js';
import { enrich } from '../server/enrich.js';
import { SpotifyClient } from '../js/api/spotify.js';

const LIVE = process.env.LIVE === '1';
const SP_TOKEN = process.env.SPOTIFY_TOKEN;
const SP_PLAYLIST = process.env.SPOTIFY_PLAYLIST_ID;

test('live ListenBrainz: Teardrop resolves to the canonical recording with Portishead among similar songs', { skip: !LIVE && 'set LIVE=1', timeout: 120000 }, async () => {
  const lb = new ListenBrainz({ token: process.env.LISTENBRAINZ_TOKEN ?? '' });
  const cache = new Cache(':memory:');
  const tracks = [
    { id: 'p0', name: 'Teardrop - 2006 Remaster', artists: ['Massive Attack'] },
    { id: 'p1', name: 'The Killing Moon', artists: ['Echo & the Bunnymen'] },
  ];
  const r = await enrich(tracks, { lb, cache });
  assert.ok(r.tracks.p0.mbid, 'Teardrop matched');
  assert.ok(r.tracks.p0.similar.some((s) => /portishead/i.test(s.artist)), 'Portishead in similar songs');
  assert.ok(r.tracks.p1.similar.length > 0, 'Killing Moon matched to a recording with similarity data (not a cover/live)');
  assert.ok(r.tracks.p0.tags.some((t) => /trip.?hop/i.test(t.name)), 'trip-hop tag');
  const again = await enrich(tracks, { lb, cache });
  assert.equal(again.stats.upstreamRequests, 0, 'second run fully cached');
});

test('live Spotify: read a playlist via /items (read-only)', { skip: !(SP_TOKEN && SP_PLAYLIST) && 'SPOTIFY_TOKEN / SPOTIFY_PLAYLIST_ID not set' }, async () => {
  const mem = new Map([['pf.spotify.token', JSON.stringify({ access_token: SP_TOKEN, expires_at: Date.now() + 3e6 })]]);
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const sp = new SpotifyClient({ storage });
  const items = await sp.playlistItems(SP_PLAYLIST);
  assert.ok(items.length > 0);
});
