import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normTitle, normArtist, trackKey } from '../js/core/normalize.js';
import { buildGraphData, edgeKey } from '../js/core/similarity.js';
import { components, louvain, clusterTracks } from '../js/core/graph.js';
import { orderPiles, declump, sequence, sameArtist, ARCS } from '../js/core/sequence.js';
import { analyze, prepareTracks } from '../js/core/pipeline.js';
import { tagVector, namePile, vectorEnergy } from '../js/core/tags.js';
import { demoPlaylist, demoSimilarity } from '../js/demo/fixture.js';

const T = (id, artist, name, extra = {}) => ({ id, uri: `spotify:track:${id}`, name, artists: [artist], durationMs: 200000, releaseDate: '2000', ...extra });

// ---------------------------------------------------------------- normalize
test('normTitle strips version suffixes and feat credits', () => {
  assert.equal(normTitle('A Forest - 2005 Remaster'), 'a forest');
  assert.equal(normTitle('Where Is My Mind? - Remastered'), 'where is my mind');
  assert.equal(normTitle('Take Me Out (feat. Somebody)'), 'take me out');
  assert.equal(normTitle('Song 2 - Live at Glastonbury'), 'song 2');
  assert.equal(normTitle('Teardrop [Mad Professor Remix]'), 'teardrop');
  assert.equal(normTitle("Week-end à Rome"), 'week end a rome');
  // Non-version brackets are kept so different songs stay different.
  assert.notEqual(normTitle('Part (I)'), normTitle('Part (II)'));
  // Non-version " - " suffixes are kept.
  assert.equal(normTitle('Love - Hate'), 'love hate');
});

test('normArtist handles "The", accents and ampersands', () => {
  assert.equal(normArtist('The Cure'), 'cure');
  assert.equal(normArtist('Echo & the Bunnymen'), normArtist('Echo and the Bunnymen'));
  assert.equal(normArtist('Étienne Daho'), 'etienne daho');
  assert.equal(trackKey('The Clash', 'London Calling - Remastered'), trackKey('Clash', 'London Calling'));
});

// ---------------------------------------------------------------- edges
test('edges only between playlist tracks, weight = max of both directions', () => {
  const tracks = [T('a', 'Joy Division', 'Disorder'), T('b', 'The Cure', 'A Forest - Remastered'), T('c', 'Dua Lipa', 'Levitating')];
  const data = {
    trackSimilar: new Map([
      ['a', [{ artist: 'The Cure', name: 'A Forest', match: 0.4 }, { artist: 'Not', name: 'In Playlist', match: 1 }]],
      ['b', [{ artist: 'Joy Division', name: 'Disorder', match: 0.7 }]],
      ['c', []],
    ]),
  };
  const { edges, noData } = buildGraphData(tracks, data);
  assert.equal(edges.size, 1);
  const e = edges.get(edgeKey('a', 'b'));
  assert.ok(Math.abs(e.w - 0.7) < 1e-9);
  assert.deepEqual(e.sources, { track: 0.7 });
  assert.ok(noData.has('c'));
});

test('artist similarity and same-artist edges combine with noisy-OR', () => {
  const tracks = [T('a', 'Portishead', 'Roads'), T('b', 'Portishead', 'Glory Box'), T('c', 'Massive Attack', 'Teardrop')];
  const data = { artistSimilar: new Map([['portishead', [{ name: 'Massive Attack', match: 0.8 }]]]) };
  const { edges } = buildGraphData(tracks, data);
  assert.ok(Math.abs(edges.get(edgeKey('a', 'b')).w - 0.55) < 1e-9); // same artist
  assert.ok(Math.abs(edges.get(edgeKey('a', 'c')).w - 0.4) < 1e-9); // 0.8 × 0.5
});

// ---------------------------------------------------------------- clustering
test('threshold components drop weak edges', () => {
  const edges = [{ a: 'a', b: 'b', w: 0.9 }, { a: 'b', b: 'c', w: 0.05 }, { a: 'c', b: 'd', w: 0.5 }];
  assert.deepEqual(components(['a', 'b', 'c', 'd'], edges, 0.15), [['a', 'b'], ['c', 'd']]);
  assert.deepEqual(components(['a', 'b', 'c', 'd'], edges, 0), [['a', 'b', 'c', 'd']]);
});

function twoCliques(n, bridgeW = 0.2) {
  const ids = [];
  const edges = [];
  for (const g of ['x', 'y']) {
    for (let i = 0; i < n; i++) ids.push(`${g}${i}`);
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) edges.push({ a: `${g}${i}`, b: `${g}${j}`, w: 0.9 });
  }
  edges.push({ a: 'x0', b: 'y0', w: bridgeW });
  return { ids, edges };
}

test('louvain separates two cliques joined by one edge, deterministically', () => {
  const { ids, edges } = twoCliques(6);
  const parts = louvain(ids, edges, { seed: 1 });
  assert.equal(parts.length, 2);
  assert.ok(parts.every((p) => new Set(p.map((x) => x[0])).size === 1));
  assert.deepEqual(louvain(ids, edges, { seed: 1 }), parts);
});

test('mega-cluster (> maxPileFrac) is split into style sub-piles', () => {
  const { ids, edges } = twoCliques(10);
  const { piles } = clusterTracks(ids, edges, { minWeight: 0.15, maxPileFrac: 0.25, maxPileMinutes: 0 });
  assert.equal(piles.length, 2);
  // Without the size rule it stays one connected component.
  const { piles: one } = clusterTracks(ids, edges, { minWeight: 0.15, maxPileFrac: 1, maxPileMinutes: 0 });
  assert.equal(one.length, 1);
});

test('tiny piles are merged into their closest pile; no-data tracks become orphans', () => {
  const ids = ['a', 'b', 'c', 'd', 'lonely', 'nodata'];
  const edges = [
    { a: 'a', b: 'b', w: 0.9 }, { a: 'b', b: 'c', w: 0.9 }, { a: 'a', b: 'c', w: 0.9 },
    { a: 'd', b: 'a', w: 0.1 }, // below threshold → d is a singleton, attached via weak edge
  ];
  const { piles, orphans } = clusterTracks(ids, edges, { noData: new Set(['nodata']), maxPileMinutes: 0 });
  assert.deepEqual(piles, [['a', 'b', 'c', 'd']]);
  assert.deepEqual(orphans, ['lonely', 'nodata']);
});

// ---------------------------------------------------------------- tags
test('tag vectors drop junk and artist-name tags; pile names are distinctive', () => {
  const v = tagVector([{ name: 'seen live', count: 100 }, { name: 'Post Punk', count: 90 }, { name: 'Joy Division', count: 50 }, { name: '1980', count: 40 }], new Set(['joy division']));
  assert.deepEqual([...v.keys()], ['post-punk']);
  const df = new Map([['rock', 10], ['post-punk', 3]]);
  const vecs = [new Map([['rock', 1], ['post-punk', 0.9]]), new Map([['rock', 1], ['post-punk', 1]])];
  assert.match(namePile(vecs, df, 10).name, /^post-punk/);
  assert.ok(vectorEnergy(new Map([['punk', 1]])) > vectorEnergy(new Map([['trip-hop', 1]])));
});

// ---------------------------------------------------------------- arc ordering
test('party arc: high-energy pile in the middle-late, downtempo pile last', () => {
  const piles = [['calm'], ['peak'], ['mid'], ['warm']];
  const features = [{ energy: 0.1 }, { energy: 0.95 }, { energy: 0.7 }, { energy: 0.5 }];
  const ord = orderPiles(piles, features, () => 0, { arc: 'party' });
  assert.equal(ord[ord.length - 1], 0); // calm last
  const peakSlot = ord.indexOf(1);
  assert.ok(peakSlot >= 1 && peakSlot <= 2, `peak at slot ${peakSlot}`);
  // ramp: strictly increasing energy
  const ramp = orderPiles(piles, features, () => 0, { arc: 'ramp' });
  assert.deepEqual(ramp, [0, 3, 2, 1]);
  assert.ok(ARCS.party(0) > ARCS.party(1));
});

test('transition affinity can override a small arc preference', () => {
  const piles = [['a'], ['b'], ['c']];
  const features = [{ energy: 0.5 }, { energy: 0.52 }, { energy: 0.51 }];
  const sim = (x, y) => ((x === 'a' && y === 'c') || (x === 'c' && y === 'a') ? 1 : 0);
  const ord = orderPiles(piles, features, sim, { arc: 'ramp', transitionWeight: 1 });
  assert.equal(Math.abs(ord.indexOf(0) - ord.indexOf(2)), 1);
});

// ---------------------------------------------------------------- interleaving
test('declump: same artist never back-to-back when avoidable', () => {
  const tracks = [T('1', 'A', 'a1'), T('2', 'A', 'a2'), T('3', 'A', 'a3'), T('4', 'B', 'b1'), T('5', 'C', 'c1')];
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const out = declump(['1', '2', '3', '4', '5'], byId);
  for (let i = 1; i < out.length; i++) assert.ok(!sameArtist(byId.get(out[i - 1]), byId.get(out[i])), out.join());
  // Respects previous track from the pile before.
  const out2 = declump(['4', '5'], byId, T('x', 'B', 'zz'));
  assert.equal(out2[0], '5');
});

test('declump: featured artists count as the same artist', () => {
  const tracks = [T('1', 'A', 'x'), { ...T('2', 'B', 'y'), artists: ['B', 'A'] }, T('3', 'C', 'z')];
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const out = declump(['1', '2', '3'], byId);
  assert.deepEqual(out, ['1', '3', '2']);
});

// ---------------------------------------------------------------- pipeline
test('prepareTracks drops local files and duplicate versions', () => {
  const items = [T('1', 'Massive Attack', 'Teardrop'), T('2', 'Massive Attack', 'Teardrop - 2006 Remaster'), { ...T('3', 'X', 'local'), uri: 'spotify:local:x', isLocal: true }];
  const r = prepareTracks(items, 'song');
  assert.deepEqual(r.tracks.map((t) => t.id), ['1']);
  assert.equal(r.duplicates.length, 1);
  assert.equal(r.local.length, 1);
  assert.equal(prepareTracks(items, 'uri').tracks.length, 2);
});

test('demo playlist: one style per pile, trip-hop last, no back-to-back artists, deterministic', () => {
  const { items, style } = demoPlaylist();
  const data = demoSimilarity(items);
  const r = analyze(items, data);
  assert.equal(r.backToBack.length, 0);
  assert.deepEqual(r.orphans, ['unknown-1']);
  for (const p of r.piles) assert.equal(new Set(p.trackIds.map((id) => style.get(id))).size, 1, p.name);
  const lastPile = r.piles[r.pileOrder[r.pileOrder.length - 1]];
  assert.match(lastPile.name, /trip-hop/);
  // Every unique track appears exactly once.
  assert.equal(new Set(r.steps.map((s) => s.id)).size, r.tracks.length);
  assert.equal(r.steps.length, r.tracks.length);
  // Same inputs → same output.
  const r2 = analyze(items, demoSimilarity(items));
  assert.deepEqual(r2.steps.map((s) => s.id), r.steps.map((s) => s.id));
});

test('sequence handles empty playlist and single pile', () => {
  const empty = sequence([], [], { trackById: new Map(), edges: new Map(), vectors: new Map() });
  assert.equal(empty.steps.length, 0);
  const tracks = [T('1', 'A', 'x'), T('2', 'B', 'y')];
  const r = sequence([['1', '2']], [], { trackById: new Map(tracks.map((t) => [t.id, t])), edges: new Map(), vectors: new Map() });
  assert.equal(r.steps.length, 2);
});

test('snapshot round-trip reproduces the same analysis', async () => {
  const { toSnapshot, fromSnapshot } = await import('../js/core/serialize.js');
  const { items } = demoPlaylist();
  const lfData = demoSimilarity(items);
  const snap = JSON.parse(JSON.stringify(toSnapshot({ playlist: { name: 'x' }, items, lfData, bpm: lfData.bpm })));
  const back = fromSnapshot(snap);
  assert.deepEqual(analyze(back.items, back.data).steps.map((s) => s.id), analyze(items, lfData).steps.map((s) => s.id));
});
