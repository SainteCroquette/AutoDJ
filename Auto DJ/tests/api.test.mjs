import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LastfmClient, fetchLastfmData, LastfmError } from '../js/api/lastfm.js';
import { SpotifyClient, normaliseItem, parsePlaylistId } from '../js/api/spotify.js';
import { MemoryCache } from '../js/api/cache.js';
import { cleanQueryTitle } from '../js/core/normalize.js';

const res = (body, status = 200, headers = {}) => ({ status, ok: status < 300, json: async () => body, headers: { get: (k) => headers[k] ?? null } });
const noSleep = async () => {};

test('cleanQueryTitle keeps case but drops version noise', () => {
  assert.equal(cleanQueryTitle('A Forest - 2005 Remaster'), 'A Forest');
  assert.equal(cleanQueryTitle('Take Me Out (feat. X)'), 'Take Me Out');
  assert.equal(cleanQueryTitle('Love - Hate'), 'Love - Hate');
});

test('lastfm: parses getSimilar, caches, sends cleaned title', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return res({ similartracks: { track: [{ name: 'Glory Box', match: '0.8', artist: { name: 'Portishead' } }] } });
  };
  const c = new LastfmClient({ apiKey: 'k', fetchImpl, sleep: noSleep, rps: 1000 });
  const r1 = await c.trackSimilar('Massive Attack', 'Teardrop - 2006 Remaster');
  const r2 = await c.trackSimilar('Massive Attack', 'Teardrop - 2006 Remaster');
  assert.deepEqual(r1, [{ artist: 'Portishead', name: 'Glory Box', match: 0.8 }]);
  assert.deepEqual(r2, r1);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /track=Teardrop&/);
  assert.match(urls[0], /method=track.getSimilar/);
});

test('lastfm: single-object responses are wrapped in arrays', async () => {
  const c = new LastfmClient({ apiKey: 'k', fetchImpl: async () => res({ toptags: { tag: { name: 'trip-hop', count: 100 } } }), sleep: noSleep, rps: 1000 });
  assert.deepEqual(await c.artistTags('Tricky'), [{ name: 'trip-hop', count: 100 }]);
});

test('lastfm: retries rate limit (29) then succeeds; "not found" (6) is cached as empty', async () => {
  let n = 0;
  const fetchImpl = async (url) => {
    if (url.includes('Unknown')) return res({ error: 6, message: 'Track not found' });
    return ++n < 3 ? res({ error: 29, message: 'Rate limit' }, 429) : res({ similarartists: { artist: [{ name: 'B', match: '1' }] } });
  };
  const c = new LastfmClient({ apiKey: 'k', fetchImpl, sleep: noSleep, rps: 1000 });
  assert.deepEqual(await c.artistSimilar('A'), [{ name: 'B', match: 1 }]);
  assert.equal(n, 3);
  assert.deepEqual(await c.artistSimilar('Unknown'), []);
  assert.equal(c.stats.requests, 4);
  await c.artistSimilar('Unknown');
  assert.equal(c.stats.requests, 4); // cached miss
});

test('lastfm: persistent failure → undefined (no crash, not cached); invalid key is fatal', async () => {
  const cache = new MemoryCache();
  const c = new LastfmClient({ apiKey: 'k', cache, fetchImpl: async () => { throw new TypeError('network'); }, sleep: noSleep, rps: 1000, maxRetries: 2 });
  assert.equal(await c.trackSimilar('A', 'B'), undefined);
  assert.equal(await cache.size(), 0);
  const bad = new LastfmClient({ apiKey: 'k', fetchImpl: async () => res({ error: 10, message: 'Invalid API key' }, 403), sleep: noSleep, rps: 1000 });
  await assert.rejects(bad.artistTags('A'), LastfmError);
});

test('fetchLastfmData: partial failures become empty data + failure list', async () => {
  const fetchImpl = async (url) => (url.includes('Broken') ? res({ error: 16, message: 'temp' }, 500) : res({ similartracks: { track: [] }, toptags: { tag: [] }, similarartists: { artist: [] } }));
  const c = new LastfmClient({ apiKey: 'k', fetchImpl, sleep: noSleep, rps: 1000, maxRetries: 1 });
  const tracks = [{ id: 'p0', name: 'Ok', artists: ['Fine'] }, { id: 'p1', name: 'Broken', artists: ['Band'] }];
  const progress = [];
  const data = await fetchLastfmData(c, tracks, { onProgress: (d, t) => progress.push([d, t]) });
  assert.deepEqual(data.trackSimilar.get('p1'), []);
  assert.deepEqual(data.failures, [{ id: 'p1', what: 'track.getSimilar' }]);
  assert.deepEqual(progress.at(-1), [8, 8]);
});

test('spotify: parsePlaylistId accepts URLs, URIs and ids', () => {
  assert.equal(parsePlaylistId('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc'), '37i9dQZF1DXcBWIGoYBM5M');
  assert.equal(parsePlaylistId('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M'), '37i9dQZF1DXcBWIGoYBM5M');
  assert.equal(parsePlaylistId('37i9dQZF1DXcBWIGoYBM5M'), '37i9dQZF1DXcBWIGoYBM5M');
  assert.equal(parsePlaylistId('not a playlist'), null);
});

test('spotify: normaliseItem supports 2026 `item` and legacy `track` shapes, local files, episodes', () => {
  const tr = { type: 'track', uri: 'spotify:track:1', name: 'X', artists: [{ name: 'A' }], album: { name: 'Al', release_date: '1999-01-01' }, duration_ms: 1000 };
  assert.equal(normaliseItem({ item: tr }, 0).uri, 'spotify:track:1');
  assert.equal(normaliseItem({ track: tr }, 3).id, 'p3');
  assert.equal(normaliseItem({ is_local: true, track: { ...tr, uri: 'spotify:local:a' } }, 1).isLocal, true);
  assert.equal(normaliseItem({ item: { type: 'episode' } }, 2), null);
  assert.equal(normaliseItem({ track: null }, 2), null);
});

function memStorage() {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

test('spotify: paginates /items, retries 429, uses /me/playlists to create', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push([opts.method, url]);
    if (url.includes('/items?limit=50')) return res({ items: [{ track: { type: 'track', uri: 'spotify:track:a', name: 'a', artists: [] } }], next: 'https://api.spotify.com/v1/playlists/x/items?offset=1' });
    if (url.includes('offset=1')) return calls.filter((c) => c[1].includes('offset=1')).length === 1 ? res({}, 429, { 'Retry-After': '0' }) : res({ items: [{ item: { type: 'track', uri: 'spotify:track:b', name: 'b', artists: [] } }], next: null });
    if (url.endsWith('/me/playlists')) return res({ id: 'new' }, 201);
    return res({}, 404);
  };
  const storage = memStorage();
  storage.setItem('pf.spotify.token', JSON.stringify({ access_token: 't', expires_at: Date.now() + 1e6 }));
  const sp = new SpotifyClient({ clientId: 'c', redirectUri: 'https://x/', storage, fetchImpl, sleep: noSleep });
  const items = await sp.playlistItems('x');
  assert.deepEqual(items.map((i) => i.uri), ['spotify:track:a', 'spotify:track:b']);
  assert.deepEqual(items.map((i) => i.position), [0, 1]);
  await sp.createPlaylist('N');
  assert.ok(calls.some(([m, u]) => m === 'POST' && u.endsWith('/me/playlists')));
  assert.ok(!calls.some(([, u]) => u.includes('/tracks') || u.includes('/users/')));
});

test('spotify: 403 error carries an actionable hint', async () => {
  const storage = memStorage();
  storage.setItem('pf.spotify.token', JSON.stringify({ access_token: 't', expires_at: Date.now() + 1e6 }));
  const sp = new SpotifyClient({ clientId: 'c', storage, fetchImpl: async () => res({ error: { message: 'Forbidden' } }, 403), sleep: noSleep });
  await assert.rejects(sp.me(), /User Management/);
});

test('spotify: replaceItems chunks by 100 (PUT then POST)', async () => {
  const calls = [];
  const storage = memStorage();
  storage.setItem('pf.spotify.token', JSON.stringify({ access_token: 't', expires_at: Date.now() + 1e6 }));
  const sp = new SpotifyClient({ clientId: 'c', storage, fetchImpl: async (url, o) => { calls.push([o.method, JSON.parse(o.body).uris.length]); return res({ snapshot_id: 's' }); }, sleep: noSleep });
  await sp.replaceItems('x', Array.from({ length: 250 }, (_, i) => `spotify:track:${i}`));
  assert.deepEqual(calls, [['PUT', 100], ['POST', 100], ['POST', 50]]);
});
