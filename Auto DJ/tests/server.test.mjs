import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { Cache } from '../server/db.js';
import { Limiter } from '../server/ratelimit.js';
import { filterCandidates, pickBest, artistMatches } from '../server/resolve.js';
import { ListenBrainz } from '../server/listenbrainz.js';
import { enrich } from '../server/enrich.js';
import { Jobs } from '../server/jobs.js';
import { createHandler, validateTracks } from '../server/app.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const noSleep = async () => {};
const res = (body, status = 200, headers = {}) => ({ status, ok: status < 300, json: async () => body, headers: { get: (k) => headers[k] ?? null } });

// ------------------------------------------------------------------ resolve
test('filterCandidates drops covers, live versions and other artists; pickBest uses popularity', () => {
  const track = { name: 'The Killing Moon', artists: ['Echo & the Bunnymen'] };
  const cands = [
    { recording_mbid: 'c1', recording_name: 'Killing Moon (Echo and the Bunnymen)', artist_credit_name: 'The Sleepyheads' },
    { recording_mbid: 'c2', recording_name: 'The Killing Moon (Echo and the Bunnymen cover)', artist_credit_name: 'The Brooke' },
    { recording_mbid: 'live', recording_name: 'The Killing Moon (live)', artist_credit_name: 'Echo & the Bunnymen' },
    { recording_mbid: 'a', recording_name: 'The Killing Moon', artist_credit_name: 'Echo & the Bunnymen' },
    { recording_mbid: 'b', recording_name: 'The Killing Moon', artist_credit_name: 'Echo and the Bunnymen' },
  ];
  const f = filterCandidates(track, cands);
  assert.deepEqual(f.map((c) => c.recording_mbid), ['a', 'b']);
  assert.equal(pickBest(f, new Map([['a', 10], ['b', 5000]])).recording_mbid, 'b');
  assert.equal(pickBest(f).recording_mbid, 'a'); // no popularity: exact credit, then search order
  assert.equal(pickBest([]), null);
});

test('filterCandidates keeps a live version when the Spotify title is live too; featured credits match', () => {
  const live = filterCandidates({ name: 'Song 2 - Live', artists: ['Blur'] }, [{ recording_mbid: 'x', recording_name: 'Song 2 (live)', artist_credit_name: 'Blur' }]);
  assert.equal(live.length, 1);
  assert.ok(artistMatches('Massive Attack & Elizabeth Fraser', ['Massive Attack']));
  assert.ok(!artistMatches('Massive Attackers', ['Massive Attack']));
  assert.equal(filterCandidates({ name: 'Teardrop', artists: ['Massive Attack'] }, [{ recording_mbid: 'k', recording_name: 'Teardrop', artist_credit_name: 'Karaoke Hits Band' }]).length, 0);
});

// ------------------------------------------------------------------ cache + limiter
test('Cache: get/set/expiry/stats/purge', () => {
  let now = 1000;
  const c = new Cache(':memory:', { now: () => now });
  c.set('map', 'k', { mbid: 'x' }, 1);
  c.set('map', 'miss', null, 1);
  assert.deepEqual(c.get('map', 'k'), { mbid: 'x' });
  assert.equal(c.get('map', 'miss'), null); // cached miss ≠ absent
  assert.equal(c.get('map', 'nope'), undefined);
  assert.deepEqual(c.stats(), { map: 2 });
  now += 2 * 86400000;
  assert.equal(c.get('map', 'k'), undefined);
  assert.equal(c.purgeExpired(), 2);
});

test('Limiter serialises calls with a minimum interval and honours pause()', async () => {
  let t = 0;
  const waits = [];
  const l = new Limiter({ rps: 2, now: () => t, sleep: async (ms) => { waits.push(ms); t += ms; } });
  const out = await Promise.all([1, 2, 3].map((n) => l.schedule(async () => n)));
  assert.deepEqual(out, [1, 2, 3]);
  assert.deepEqual(waits, [500, 500]);
  l.pause(5000);
  await l.schedule(async () => 0);
  assert.equal(waits.at(-1), 5000);
});

// ------------------------------------------------------------------ ListenBrainz client
test('ListenBrainz client: user agent, retry on 429 with Reset-In, parsing', async () => {
  const calls = [];
  let n = 0;
  const fetchImpl = async (url, opts) => {
    calls.push([url, opts.headers['User-Agent'], opts.body]);
    if (url.includes('similar-recordings')) {
      if (++n === 1) return res({}, 429, { 'X-RateLimit-Reset-In': '1' });
      return res([{ reference_mbid: 'r1', recording_mbid: 'r2', recording_name: 'Roads', artist_credit_name: 'Portishead', score: 800 }, { reference_mbid: 'zz', recording_mbid: 'r9', score: 1 }]);
    }
    if (url.includes('similar-artists')) return res([{ artist_mbid: 'a1', name: 'Self', score: 0 }, { artist_mbid: 'a2', name: 'Portishead', score: 70 }]);
    return res(null, 404);
  };
  const lb = new ListenBrainz({ fetchImpl, sleep: noSleep, userAgent: 'Test/1 ( x )', rps: 1000 });
  assert.deepEqual(await lb.similarRecordings(['r1']), { r1: [{ mbid: 'r2', artist: 'Portishead', name: 'Roads', score: 800 }] });
  assert.equal(lb.stats.retries, 1);
  assert.ok(calls.every((c) => c[1] === 'Test/1 ( x )'));
  assert.deepEqual(JSON.parse(calls[0][2])[0].recording_mbids, ['r1']);
  assert.deepEqual(await lb.similarArtists('a1'), [{ mbid: 'a2', name: 'Portishead', score: 70 }]);
  assert.deepEqual(await lb.searchRecording('x', 'y'), []); // 404 → empty
});

// ------------------------------------------------------------------ enrich
function fakeLb({ failSearchFor = null } = {}) {
  const db = {
    'massive attack|teardrop': [{ recording_mbid: 'R-tear', recording_name: 'Teardrop', artist_credit_name: 'Massive Attack' }, { recording_mbid: 'R-cover', recording_name: 'Teardrop (Massive Attack cover)', artist_credit_name: 'Someone' }],
    'portishead|roads': [{ recording_mbid: 'R-roads', recording_name: 'Roads', artist_credit_name: 'Portishead' }],
  };
  const lb = {
    token: '',
    stats: { requests: 0 },
    calls: [],
    async searchRecording(artist, title) {
      this.stats.requests++; this.calls.push('search');
      if (failSearchFor && artist === failSearchFor) throw new Error('boom');
      return db[`${artist.toLowerCase()}|${title.toLowerCase()}`] ?? [];
    },
    async searchMusicBrainz() { this.stats.requests++; this.calls.push('mb'); return []; },
    async popularity(mbids) { this.stats.requests++; this.calls.push('pop'); return new Map(mbids.map((m) => [m, m === 'R-tear' ? 3e6 : 10])); },
    async recordingMetadata(mbids) {
      this.stats.requests++; this.calls.push('meta');
      return Object.fromEntries(mbids.map((m) => [m, {
        artist: { artists: [{ artist_mbid: m === 'R-tear' ? 'A-ma' : 'A-po', name: m === 'R-tear' ? 'Massive Attack' : 'Portishead' }] },
        tag: { recording: [{ tag: 'trip hop', count: 5 }], artist: [{ tag: 'electronic', count: 3 }], release_group: [{ tag: 'downtempo', count: 2 }] },
      }]));
    },
    async similarRecordings(mbids) {
      this.stats.requests++; this.calls.push('simrec');
      return Object.fromEntries(mbids.map((m) => [m, m === 'R-tear' ? [{ mbid: 'R-roads', artist: 'Portishead', name: 'Roads', score: 500 }, { mbid: 'R-x', artist: 'X', name: 'Y', score: 250 }, { mbid: 'R-roads', artist: 'Portishead', name: 'Roads', score: 500 }] : []]));
    },
    async similarArtists(m) { this.stats.requests++; this.calls.push('simart'); return m === 'A-ma' ? [{ mbid: 'A-po', name: 'Portishead', score: 90 }] : []; },
  };
  return lb;
}

const TRACKS = [
  { id: 'p0', name: 'Teardrop', artists: ['Massive Attack'] },
  { id: 'p1', name: 'Roads', artists: ['Portishead'] },
  { id: 'p2', name: 'Unknown Song', artists: ['Nobody'] },
];

test('enrich: maps tracks (skipping covers), normalises scores, attaches tags; second run fully cached', async () => {
  const cache = new Cache(':memory:');
  const lb = fakeLb();
  const progress = [];
  const r = await enrich(TRACKS, { lb, cache, onProgress: (p) => progress.push(p.overall) });
  assert.equal(r.tracks.p0.mbid, 'R-tear');
  assert.equal(r.tracks.p0.artistMbid, 'A-ma');
  assert.deepEqual(r.tracks.p0.similar.map((s) => [s.mbid, s.match]), [['R-roads', 1], ['R-x', 0.5]]);
  assert.deepEqual(r.tracks.p0.tags.map((t) => t.name), ['trip hop', 'downtempo']);
  assert.equal(r.tracks.p2.mbid, null);
  assert.deepEqual(r.artists['massive attack'].similar, [{ mbid: 'A-po', name: 'Portishead', match: 1 }]);
  assert.deepEqual(r.artists['massive attack'].tags, [{ name: 'electronic', count: 3 }]);
  assert.equal(r.stats.matched, 2);
  assert.ok(progress.every((v, i) => i === 0 || v >= progress[i - 1] - 1e-9), 'progress is monotonic');
  assert.ok(Math.abs(progress.at(-1) - 1) < 1e-9);

  const lb2 = fakeLb();
  const r2 = await enrich(TRACKS, { lb: lb2, cache });
  assert.deepEqual(lb2.calls, [], 'everything served from cache');
  assert.deepEqual(r2.tracks, r.tracks);
});

test('enrich: upstream failure on one track does not abort the job and is not cached', async () => {
  const cache = new Cache(':memory:');
  const r = await enrich(TRACKS, { lb: fakeLb({ failSearchFor: 'Portishead' }), cache });
  assert.equal(r.tracks.p0.mbid, 'R-tear');
  assert.equal(r.tracks.p1.mbid, null);
  assert.ok(r.failures.some((f) => f.what === 'search'));
  const lb = fakeLb();
  const again = await enrich(TRACKS, { lb, cache });
  assert.equal(again.tracks.p1.mbid, 'R-roads', 'retried next time');
});

test('enrich: cancellation stops the job', async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(enrich(TRACKS, { lb: fakeLb(), cache: new Cache(':memory:'), signal: ac.signal }), /cancelled/);
});

// ------------------------------------------------------------------ HTTP
async function withServer(fn, { run } = {}) {
  const cache = new Cache(':memory:');
  const jobs = new Jobs(run ?? ((input, opts) => enrich(input.tracks, { lb: fakeLb(), cache, ...opts })));
  const srv = createServer(createHandler({ jobs, cache, config: { spotifyClientId: 'abc123', deezer: false, jobsPerHour: 3 }, staticRoot: root }));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try { await fn(base, jobs); } finally { srv.close(); }
}

test('validateTracks rejects bad payloads', () => {
  assert.match(validateTracks([]), /non-empty/);
  assert.match(validateTracks([{ id: 1, name: 'x', artists: [] }]), /string id/);
  assert.match(validateTracks([{ id: 'a', name: 'x'.repeat(301), artists: [] }]), /name/);
  assert.equal(validateTracks([{ id: 'a', name: 'x', artists: ['y'] }]), null);
});

test('HTTP: config, static whitelist, security headers', async () => {
  await withServer(async (base) => {
    const cfg = await (await fetch(`${base}/api/config`)).json();
    assert.equal(cfg.spotifyClientId, 'abc123');
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
    assert.match(await page.text(), /Playlist Flow/);
    assert.equal((await fetch(`${base}/js/core/graph.js`)).status, 200);
    for (const p of ['/server/db.js', '/package.json', '/js/../server/db.js', '/%2e%2e/server/db.js', '/data/cache.sqlite', '/.env']) {
      assert.equal((await fetch(`${base}${p}`)).status, 404, p);
    }
  });
});

test('HTTP: job lifecycle → result; bad input → 400; per-IP limit → 429', async () => {
  await withServer(async (base) => {
    const bad = await fetch(`${base}/api/jobs`, { method: 'POST', body: '{"tracks":[]}' });
    assert.equal(bad.status, 400);
    const created = await fetch(`${base}/api/jobs`, { method: 'POST', body: JSON.stringify({ tracks: TRACKS }) });
    assert.equal(created.status, 202);
    const { id } = await created.json();
    let job;
    for (let i = 0; i < 100; i++) {
      job = await (await fetch(`${base}/api/jobs/${id}`)).json();
      if (job.status === 'done') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(job.status, 'done');
    assert.equal(job.result.tracks.p0.mbid, 'R-tear');
    assert.equal((await fetch(`${base}/api/jobs/00000000-0000-0000-0000-000000000000`)).status, 404);
    await fetch(`${base}/api/jobs`, { method: 'POST', body: JSON.stringify({ tracks: TRACKS }) });
    const limited = await fetch(`${base}/api/jobs`, { method: 'POST', body: JSON.stringify({ tracks: TRACKS }) });
    assert.equal(limited.status, 429);
  });
});

test('Jobs: queue respects concurrency, cancel works, results expire', async () => {
  let now = 0;
  const release = [];
  const jobs = new Jobs((input, { signal }) => new Promise((resolve, reject) => {
    release.push(() => resolve(input));
    signal.addEventListener('abort', () => reject(new Error('cancelled')));
  }), { concurrency: 1, keepMs: 1000, now: () => now });
  const a = jobs.create('A');
  const b = jobs.create('B');
  assert.equal(jobs.get(a).status, 'running');
  assert.equal(jobs.get(b).status, 'queued');
  assert.equal(jobs.get(b).position, 1);
  jobs.cancel(b);
  assert.equal(jobs.get(b).status, 'cancelled');
  release[0]();
  await jobs.whenIdle();
  assert.equal(jobs.get(a).result, 'A');
  now += 5000;
  jobs.create('C');
  assert.equal(jobs.get(a), null, 'expired');
});
