import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SpotifyClient, normaliseItem, parsePlaylistId } from '../js/api/spotify.js';
import { enrichOnServer, toPipelineData, FlowServerError } from '../js/api/flowserver.js';
import { cleanQueryTitle } from '../js/core/normalize.js';

const res = (body, status = 200, headers = {}) => ({ status, ok: status < 300, json: async () => body, headers: { get: (k) => headers[k] ?? null } });
const noSleep = async () => {};

test('cleanQueryTitle keeps case but drops version noise', () => {
  assert.equal(cleanQueryTitle('A Forest - 2005 Remaster'), 'A Forest');
  assert.equal(cleanQueryTitle('Take Me Out (feat. X)'), 'Take Me Out');
  assert.equal(cleanQueryTitle('Love - Hate'), 'Love - Hate');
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

test('flowserver: posts tracks, polls the job, returns the result; reports progress', async () => {
  const calls = [];
  let polls = 0;
  const fetchImpl = async (url, opts = {}) => {
    calls.push([opts.method ?? 'GET', url, opts.body ? JSON.parse(opts.body) : null]);
    if (url === 'api/jobs') return res({ id: 'j1' }, 202);
    polls++;
    return polls < 3 ? res({ status: 'running', progress: { phase: 'match', done: polls, total: 2, overall: polls / 4 } }) : res({ status: 'done', result: { tracks: {}, artists: {} } });
  };
  const progress = [];
  const out = await enrichOnServer([{ id: 'p0', name: 'Roads', artists: ['Portishead'], durationMs: 1 }], { fetchImpl, sleep: noSleep, onProgress: (j) => progress.push(j.status) });
  assert.deepEqual(out, { tracks: {}, artists: {} });
  assert.deepEqual(calls[0][2], { tracks: [{ id: 'p0', name: 'Roads', artists: ['Portishead'] }], options: { bpm: false } });
  assert.deepEqual(progress, ['running', 'running', 'done']);
});

test('flowserver: server errors surface as FlowServerError; abort cancels the job', async () => {
  await assert.rejects(enrichOnServer([{ id: 'a', name: 'x', artists: [] }], { fetchImpl: async () => res({ error: 'Too many analyses' }, 429), sleep: noSleep }), /Too many analyses/);
  const ac = new AbortController();
  const deleted = [];
  const fetchImpl = async (url, opts = {}) => {
    if (opts.method === 'DELETE') { deleted.push(url); return res({}, 204); }
    if (url === 'api/jobs') return res({ id: 'j2' }, 202);
    ac.abort();
    return res({ status: 'running', progress: {} });
  };
  await assert.rejects(enrichOnServer([{ id: 'a', name: 'x', artists: [] }], { fetchImpl, sleep: noSleep, signal: ac.signal }), FlowServerError);
  assert.deepEqual(deleted, ['api/jobs/j2']);
});

test('flowserver: toPipelineData builds the Maps the pipeline expects', () => {
  const tracks = [{ id: 'p0', name: 'Teardrop', artists: ['Massive Attack'] }, { id: 'p1', name: 'x', artists: ['Nobody'] }];
  const data = toPipelineData({
    tracks: { p0: { mbid: 'r1', artistMbid: 'a1', similar: [{ mbid: 'r2', artist: 'Portishead', name: 'Roads', match: 1 }], tags: [{ name: 'trip hop', count: 3 }], bpm: 77 }, p1: { mbid: null, similar: [], tags: [] } },
    artists: { 'massive attack': { mbid: 'a1', similar: [{ mbid: 'a2', name: 'Portishead', match: 1 }], tags: [] } },
    failures: [{ what: 'search' }],
  }, tracks);
  assert.equal(data.trackMbid.get('p0'), 'r1');
  assert.equal(data.trackMbid.has('p1'), false);
  assert.equal(data.artistMbid.get('massive attack'), 'a1');
  assert.equal(data.trackSimilar.get('p0')[0].name, 'Roads');
  assert.equal(data.bpm.get('p0'), 77);
  assert.equal(data.failures.length, 1);
});
