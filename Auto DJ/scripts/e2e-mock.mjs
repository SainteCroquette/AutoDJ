#!/usr/bin/env node
// End-to-end run of the *real* (non-demo) path with Spotify + Last.fm mocked at
// the network layer: playlist analysis → "Save as a new playlist" → checks the
// exact URIs written. Same env vars as scripts/screenshot.mjs.
const url = process.env.URL ?? 'http://127.0.0.1:8000/';
const load = async () => {
  for (const m of [process.env.PW_CORE, 'playwright-core', 'playwright'].filter(Boolean)) {
    try { return await import(m); } catch { /* next */ }
  }
  throw new Error('Playwright not found: set PW_CORE');
};
const { chromium } = await load();
const { demoPlaylist, demoLastfm } = await import('../js/demo/fixture.js');
const { normArtist } = await import('../js/core/normalize.js');

const { items } = demoPlaylist();
const lf = demoLastfm(items);
const spotifyItems = items.map((t) => ({ added_by: { id: 'friend' }, is_local: false, item: { type: 'track', uri: t.uri, name: t.name, duration_ms: t.durationMs, artists: t.artists.map((name) => ({ name })), album: { name: t.album, release_date: t.releaseDate, images: [] } } }));
const byQuery = new Map(items.map((t) => [`${normArtist(t.artists[0])}|${t.name.toLowerCase()}`, t]));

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
  if (u.pathname === '/v1/me/playlists' && req.method() === 'POST') { writes.push(['create', req.postDataJSON()]); return json({ id: 'NEW123', name: req.postDataJSON().name, external_urls: { spotify: 'https://open.spotify.com/playlist/NEW123' } }, 201); }
  if (u.pathname === '/v1/playlists/PL1234567890') return json({ id: 'PL1234567890', name: 'NYE collab', collaborative: true, owner: { id: 'friend', display_name: 'Friend' }, snapshot_id: 's0' });
  if (u.pathname === '/v1/playlists/PL1234567890/items') {
    const offset = Number(u.searchParams.get('offset') ?? 0);
    const page = spotifyItems.slice(offset, offset + 50);
    return json({ items: page, next: offset + 50 < spotifyItems.length ? `https://api.spotify.com/v1/playlists/PL1234567890/items?offset=${offset + 50}&limit=50` : null });
  }
  if (u.pathname === '/v1/playlists/NEW123/items') { writes.push([req.method(), req.postDataJSON().uris]); return json({ snapshot_id: 'x' }); }
  if (u.pathname.includes('/tracks') || u.pathname.includes('/users/') || u.pathname.includes('audio-features') || u.pathname.includes('recommendations')) errors.push(`DEPRECATED ENDPOINT CALLED: ${u.pathname}`);
  return json({ error: { message: 'not mocked' } }, 404);
});
await page.route('https://ws.audioscrobbler.com/**', async (route) => {
  const p = new URL(route.request().url()).searchParams;
  const artist = normArtist(p.get('artist'));
  const t = byQuery.get(`${artist}|${(p.get('track') ?? '').toLowerCase()}`) ?? [...byQuery.values()].find((x) => normArtist(x.artists[0]) === artist && x.name.toLowerCase().startsWith((p.get('track') ?? '').toLowerCase()));
  const body = (() => {
    switch (p.get('method')) {
      case 'track.getSimilar': return t ? { similartracks: { track: (lf.trackSimilar.get(t.id) ?? []).map((s) => ({ name: s.name, match: String(s.match), artist: { name: s.artist } })) } } : { error: 6, message: 'Track not found' };
      case 'track.getTopTags': return { toptags: { tag: t ? lf.trackTags.get(t.id) ?? [] : [] } };
      case 'artist.getSimilar': return { similarartists: { artist: (lf.artistSimilar.get(artist) ?? []).map((a) => ({ name: a.name, match: String(a.match) })) } };
      case 'artist.getTopTags': return { toptags: { tag: lf.artistTags.get(artist) ?? [] } };
      default: return { error: 3, message: 'bad method' };
    }
  })();
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
});
await page.addInitScript(() => {
  localStorage.setItem('pf.settings', JSON.stringify({ clientId: 'testclient', lastfmKey: 'testkey' }));
  localStorage.setItem('pf.spotify.token', JSON.stringify({ access_token: 'tok', expires_at: Date.now() + 3e6 }));
});
await page.goto(url);
await page.waitForSelector('#step-pick:not([hidden])');
await page.fill('#in-playlist', 'https://open.spotify.com/playlist/PL1234567890?si=x');
await page.click('#form-playlist button[type=submit]');
await page.waitForSelector('#results:not([hidden])', { timeout: 120000 });
const sets = await page.locator('.set h4').allTextContents();
const order = await page.locator('#seq tbody tr:not(.setrow) td:nth-child(3)').allTextContents();
await page.click('#btn-copy');
await page.waitForFunction(() => document.querySelector('#save-result').textContent.includes('Created'));
await browser.close();

const written = writes.filter((w) => w[0] === 'PUT' || w[0] === 'POST').flatMap((w) => w[1]);
const ok = writes[0]?.[0] === 'create' && /— Flow \(\d{4}-\d{2}-\d{2}\)$/.test(writes[0][1].name) && written.length === order.length && !errors.length;
console.log({ sets, tracksInOrder: order.length, created: writes[0]?.[1]?.name, urisWritten: written.length, errors });
if (!ok) { console.error('E2E FAILED'); process.exit(1); }
console.log('E2E OK');
