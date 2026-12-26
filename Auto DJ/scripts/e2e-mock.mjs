#!/usr/bin/env node
// End-to-end run of the real (non-demo) path: a REAL Playlist Flow server
// (HTTP + jobs + SQLite cache + enrich) with a FAKE ListenBrainz built from the
// demo fixture, and Spotify mocked at the browser network layer.
// Flow: analyse a playlist → "Save as a new playlist" → check the URIs written.
//   PW_CORE=/path/to/playwright-core/index.mjs CHROME=/path/to/chrome node scripts/e2e-mock.mjs
const load = async () => {
  for (const m of [process.env.PW_CORE, 'playwright-core', 'playwright'].filter(Boolean)) {
    try { return await import(m); } catch { /* next */ }
  }
  throw new Error('Playwright not found: set PW_CORE');
};
const { chromium } = await load();
const { demoPlaylist, demoSimilarity } = await import('../js/demo/fixture.js');
const { normArtist, trackKey } = await import('../js/core/normalize.js');
const { Cache } = await import('../server/db.js');
const { startServer } = await import('../server/start.js');

const { items } = demoPlaylist();
const lf = demoSimilarity(items);
// ---- fake ListenBrainz: recording MBID = "R:" + track key, artist MBID = "A:" + norm artist
const byKey = new Map(items.map((t) => [trackKey(t.artists[0], t.name), t]));
const rec = (artist, name) => `R:${trackKey(artist, name)}`;
const art = (name) => `A:${normArtist(name)}`;
const fakeLb = {
  token: '', stats: { requests: 0 }, deprecatedCalls: [],
  async searchRecording(artist, title) { this.stats.requests++; const t = byKey.get(trackKey(artist, title)); return t ? [{ recording_mbid: rec(t.artists[0], t.name), recording_name: title, artist_credit_name: t.artists[0] }] : []; },
  async searchMusicBrainz() { return []; },
  async popularity(mbids) { return new Map(mbids.map((m) => [m, 100])); },
  async recordingMetadata(mbids) {
    const out = {};
    for (const m of mbids) {
      const t = byKey.get(m.slice(2));
      out[m] = { artist: { artists: [{ artist_mbid: art(t.artists[0]), name: t.artists[0] }] }, tag: { recording: (lf.trackTags.get(t.id) ?? []).map((x) => ({ tag: x.name, count: x.count })), artist: (lf.artistTags.get(normArtist(t.artists[0])) ?? []).map((x) => ({ tag: x.name, count: x.count })), release_group: [] } };
    }
    return out;
  },
  async similarRecordings(mbids) {
    return Object.fromEntries(mbids.map((m) => { const t = byKey.get(m.slice(2)); return [m, (lf.trackSimilar.get(t.id) ?? []).map((s) => ({ mbid: rec(s.artist, s.name), artist: s.artist, name: s.name, score: Math.round(s.match * 1000) }))]; }));
  },
  async similarArtists(m) { return (lf.artistSimilar.get(m.slice(2)) ?? []).map((a) => ({ mbid: art(a.name), name: a.name, score: Math.round(a.match * 100) })); },
};
const { server, port } = await startServer({ lb: fakeLb, cache: new Cache(':memory:'), config: { spotifyClientId: 'testclient', deezer: false, jobsPerHour: 100 } });
const url = `http://127.0.0.1:${port}/`;

const spotifyItems = items.map((t) => ({ added_by: { id: 'friend' }, is_local: false, item: { type: 'track', uri: t.uri, name: t.name, duration_ms: t.durationMs, artists: t.artists.map((name) => ({ name })), album: { name: t.album, release_date: t.releaseDate, images: [] } } }));
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
const writes = [];
await page.route('https://api.spotify.com/**', async (route) => {
  const req = route.request();
  const u = new URL(req.url());
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  if (u.pathname === '/v1/me') return json({ id: 'me', display_name: 'Test User' });
  if (u.pathname === '/v1/me/playlists' && req.method() === 'GET') return json({ items: [{ id: 'PL1234567890', name: 'NYE collab', collaborative: true, owner: { display_name: 'Friend' }, images: [], items: { total: items.length } }], next: null });
  if (u.pathname === '/v1/me/playlists' && req.method() === 'POST') { writes.push(['create', req.postDataJSON()]); return json({ id: 'NEW123', name: req.postDataJSON().name }, 201); }
  if (u.pathname === '/v1/playlists/PL1234567890') return json({ id: 'PL1234567890', name: 'NYE collab', collaborative: true, owner: { id: 'friend', display_name: 'Friend' }, snapshot_id: 's0' });
  if (u.pathname === '/v1/playlists/PL1234567890/items') {
    const offset = Number(u.searchParams.get('offset') ?? 0);
    return json({ items: spotifyItems.slice(offset, offset + 50), next: offset + 50 < spotifyItems.length ? `https://api.spotify.com/v1/playlists/PL1234567890/items?offset=${offset + 50}&limit=50` : null });
  }
  if (u.pathname === '/v1/playlists/NEW123/items') { writes.push([req.method(), req.postDataJSON().uris]); return json({ snapshot_id: 'x' }); }
  if (/\/tracks|\/users\/|audio-features|recommendations|related-artists/.test(u.pathname)) errors.push(`DEPRECATED ENDPOINT CALLED: ${u.pathname}`);
  return json({ error: { message: 'not mocked' } }, 404);
});
await page.addInitScript(() => {
  localStorage.setItem('pf.spotify.token', JSON.stringify({ access_token: 'tok', expires_at: Date.now() + 3e6 }));
});
await page.goto(url);
await page.waitForSelector('#step-pick:not([hidden])');
await page.fill('#in-playlist', 'https://open.spotify.com/playlist/PL1234567890?si=x');
await page.click('#form-playlist button[type=submit]');
await page.waitForSelector('#results:not([hidden])', { timeout: 60000 });
const sets = await page.locator('.set h4').allTextContents();
const order = await page.locator('#seq tbody tr:not(.setrow) td:nth-child(3)').allTextContents();
await page.click('#btn-copy');
await page.waitForFunction(() => document.querySelector('#save-result').textContent.includes('Created'));
await browser.close();
server.close();

const written = writes.filter((w) => w[0] === 'PUT' || w[0] === 'POST').flatMap((w) => w[1]);
const ok = writes[0]?.[0] === 'create' && /— Flow \(\d{4}-\d{2}-\d{2}\)$/.test(writes[0][1].name) && written.length === order.length && sets.length >= 4 && !errors.length;
console.log({ sets, tracksInOrder: order.length, created: writes[0]?.[1]?.name, urisWritten: written.length, errors });
if (!ok) { console.error('E2E FAILED'); process.exit(1); }
console.log('E2E OK');
