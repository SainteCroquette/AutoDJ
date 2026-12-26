import { test } from 'node:test';
import assert from 'node:assert/strict';

import { planMoves, applyMovesLocally, inPlaceTarget, applyCopy, applySets, applyInPlace, flowName, toCSV, toText, clockAt } from '../js/core/apply.js';
import { analyze } from '../js/core/pipeline.js';
import { demoPlaylist, demoSimilarity } from '../js/demo/fixture.js';

function fakeSpotify(items) {
  const calls = [];
  let list = items.map((i) => i.uri);
  let n = 0;
  return {
    calls,
    get list() { return list; },
    async createPlaylist(name, opts) { calls.push(['create', name, opts]); return { id: `new${++n}`, name }; },
    async replaceItems(id, uris) { calls.push(['replace', id, uris]); return 'snap'; },
    async playlistItems() { return list.map((uri, position) => ({ uri, position })); },
    async playlist() { return { snapshot_id: 's0' }; },
    async moveItems(id, m) {
      calls.push(['move', id, m]);
      list = applyMovesLocally(list, [m]);
      return `s${calls.length}`;
    },
  };
}

function setup() {
  const { items } = demoPlaylist();
  const result = analyze(items, demoSimilarity(items));
  return { items, result };
}

test('planMoves produces the target permutation, with block moves', () => {
  for (const target of [[2, 0, 1], [0, 1, 2], [3, 2, 1, 0], [1, 2, 3, 0], [4, 0, 1, 2, 3, 5]]) {
    const moves = planMoves(target);
    assert.deepEqual(applyMovesLocally([...target.keys()], moves), target);
  }
  assert.equal(planMoves([0, 1, 2, 3]).length, 0);
  assert.equal(planMoves([3, 4, 5, 0, 1, 2]).length, 1); // one block move
});

test('planMoves random permutations (property)', () => {
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let k = 0; k < 50; k++) {
    const n = 1 + Math.floor(rnd() * 40);
    const t = [...Array(n).keys()].sort(() => rnd() - 0.5);
    assert.deepEqual(applyMovesLocally([...Array(n).keys()], planMoves(t)), t);
  }
});

test('copy mode: new playlist named "<original> — Flow (date)" with the exact proposed order', async () => {
  const { items, result } = setup();
  const sp = fakeSpotify(items);
  await applyCopy(sp, result, 'NYE', { date: new Date('2026-12-31T12:00:00Z') });
  assert.equal(sp.calls[0][1], 'NYE — Flow (2026-12-31)');
  const uris = sp.calls[1][2];
  assert.deepEqual(uris, result.steps.map((s) => result.trackById.get(s.id).uri));
  assert.equal(flowName('X', new Date('2027-01-01')), 'X — Flow (2027-01-01)');
});

test('sets mode: one playlist per pile in arc order', async () => {
  const { items, result } = setup();
  const sp = fakeSpotify(items);
  await applySets(sp, result, 'NYE');
  const creates = sp.calls.filter((c) => c[0] === 'create');
  assert.equal(creates.length, result.piles.length);
  assert.match(creates[0][1], /^NYE — Set 1: /);
  const total = sp.calls.filter((c) => c[0] === 'replace').reduce((s, c) => s + c[2].length, 0);
  assert.equal(total, result.steps.filter((s) => s.pile >= 0).length);
});

test('in-place mode: only move operations, final order = proposal + leftovers at the end', async () => {
  const { items, result } = setup();
  const sp = fakeSpotify(items);
  await applyInPlace(sp, 'pl', items, result);
  assert.ok(sp.calls.every((c) => c[0] === 'move'));
  const expected = inPlaceTarget(result, items).map((p) => items[p].uri);
  assert.deepEqual(sp.list, expected);
  // The duplicate is kept (not deleted), at the end.
  assert.equal(sp.list.length, items.length);
  assert.equal(sp.list.at(-1), 'spotify:track:demodup');
});

test('in-place mode refuses when the playlist changed since analysis', async () => {
  const { items, result } = setup();
  const sp = fakeSpotify(items);
  sp.list.push('spotify:track:newsong');
  await assert.rejects(applyInPlace(sp, 'pl', items, result), /changed since/);
  assert.equal(sp.calls.length, 0);
});

test('preview exports: CSV and text never call Spotify', () => {
  const { result } = setup();
  const csv = toCSV(result).split('\n');
  assert.equal(csv.length, result.steps.length + 1);
  assert.match(csv[0], /^#,start,set/);
  const txt = toText(result, '22:00');
  assert.match(txt, /== Set 1: /);
  assert.match(txt, /Unsorted/);
  assert.equal(clockAt('23:30', 45 * 60000), '00:15');
});
