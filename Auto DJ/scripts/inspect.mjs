#!/usr/bin/env node
// Offline inspection of the pipeline — for tuning thresholds and checking
// similarity edges by hand.
//   node scripts/inspect.mjs                       # demo playlist
//   node scripts/inspect.mjs snapshot.json         # "Download analysis data" from the app
//   node scripts/inspect.mjs snapshot.json --edges # also list the strongest edges
//   node scripts/inspect.mjs snapshot.json --minWeight 0.2 --arc ramp --maxPileMinutes 60
import { readFileSync } from 'node:fs';
import { analyze } from '../js/core/pipeline.js';
import { fromSnapshot } from '../js/core/serialize.js';
import { demoPlaylist, demoSimilarity } from '../js/demo/fixture.js';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--') && !/^[\d.]+$/.test(a) && !['party', 'ramp', 'plateau', 'descend', 'similarity', 'flow', 'era', 'bpm', 'song', 'uri', 'none'].includes(a));
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const options = {};
for (const k of ['minWeight', 'maxPileFrac', 'maxPileMinutes', 'minPileSize', 'resolution']) if (opt(k)) options[k] = Number(opt(k));
for (const k of ['arc', 'intra', 'dedupe']) if (opt(k)) options[k] = opt(k);

let name; let items; let data;
if (file) ({ playlist: { name } = {}, items, data } = fromSnapshot(JSON.parse(readFileSync(file, 'utf8'))));
else { const d = demoPlaylist(); name = d.name; items = d.items; data = demoSimilarity(items); }

const r = analyze(items, data, options);
const label = (id) => { const t = r.trackById.get(id); return `${t.artists[0]} — ${t.name}`; };
const min = (ms) => `${Math.round(ms / 60000)}m`;

console.log(`\n${name ?? 'playlist'}: ${r.stats.items} items, ${r.stats.unique} unique, ${r.stats.artists} artists`);
console.log(`edges: ${r.stats.edges} (≥ threshold: ${r.stats.strongEdges}), getSimilar hits: ${r.stats.withTrackSimilar}/${r.stats.unique}`);
console.log(`orphans: ${r.orphans.length}, duplicates: ${r.duplicates.length}, local: ${r.local.length}, back-to-back artists: ${r.backToBack.length}\n`);
for (const pi of r.pileOrder) {
  const p = r.piles[pi];
  console.log(`Set ${p.slot + 1}  ${p.name.padEnd(32)} ${String(p.trackIds.length).padStart(3)} songs ${min(p.durationMs).padStart(5)}  energy ${p.energy.toFixed(2)}  [${p.topTags.slice(0, 4).join(', ')}]`);
}
console.log('\nRunning order (flow = similarity to previous, B = bridge):');
let last = null;
r.steps.forEach((s, i) => {
  if (s.pile !== last) { const p = r.piles[s.pile]; console.log(`  -- ${p ? `Set ${p.slot + 1}: ${p.name}` : 'unsorted'}`); last = s.pile; }
  console.log(`  ${String(i + 1).padStart(3)}. ${s.transition == null ? '    ' : s.transition.toFixed(2)} ${s.bridge ? 'B' : ' '} ${label(s.id)}`);
});
if (args.includes('--edges')) {
  console.log('\nStrongest edges:');
  [...r.edges.values()].sort((a, b) => b.w - a.w).slice(0, 60).forEach((e) => {
    const src = Object.entries(e.sources).map(([k, v]) => `${k}=${v.toFixed(2)}`).join(' ');
    console.log(`  ${e.w.toFixed(2)}  ${label(e.a)}  <->  ${label(e.b)}   (${src})`);
  });
}
