#!/usr/bin/env node
// Run the demo playlist's real songs (or a snapshot's tracks) through the REAL
// ListenBrainz enrichment + the clustering pipeline, and print the sets.
//   node scripts/live-check.mjs [snapshot.json]     (uses ./data/cache.sqlite, so re-runs are instant)
import { readFileSync } from 'node:fs';
import { Cache } from '../server/db.js';
import { ListenBrainz } from '../server/listenbrainz.js';
import { enrich } from '../server/enrich.js';
import { analyze } from '../js/core/pipeline.js';
import { prepareTracks } from '../js/core/pipeline.js';
import { toPipelineData } from '../js/api/flowserver.js';
import { demoPlaylist } from '../js/demo/fixture.js';

const file = process.argv[2];
const items = file ? JSON.parse(readFileSync(file, 'utf8')).items : demoPlaylist().items;
const cache = new Cache(process.env.DB_PATH ?? 'data/cache.sqlite');
const lb = new ListenBrainz({ token: process.env.LISTENBRAINZ_TOKEN ?? '' });
const { tracks } = prepareTracks(items, 'song');
let last = '';
const result = await enrich(tracks, {
  lb, cache,
  onProgress: (p) => { const s = `${p.phase} ${Math.round(p.overall * 100)}%`; if (s !== last) { process.stderr.write(`\r${s.padEnd(30)}`); last = s; } },
});
process.stderr.write('\n');
const data = toPipelineData(result, tracks);
const r = analyze(items, data);
console.log(`matched ${result.stats.matched}/${tracks.length}, upstream requests ${result.stats.upstreamRequests}, cache hits ${result.stats.cacheHits}, ${Math.round(result.stats.ms / 1000)}s, failures ${result.failures.length}`);
console.log(`edges ${r.stats.edges}, sets ${r.piles.length}, orphans ${r.orphans.length}, back-to-back ${r.backToBack.length}\n`);
for (const pi of r.pileOrder) {
  const p = r.piles[pi];
  console.log(`Set ${p.slot + 1}  ${p.name.padEnd(30)} ${String(p.trackIds.length).padStart(3)} songs  energy ${p.energy.toFixed(2)}  ${p.artists.join(', ')}`);
}
if (r.orphans.length) console.log(`\nunsorted: ${r.orphans.map((id) => `${r.trackById.get(id).artists[0]} — ${r.trackById.get(id).name}`).join(' | ')}`);
const unmatched = tracks.filter((t) => !result.tracks[t.id]?.mbid).map((t) => `${t.artists[0]} — ${t.name}`);
if (unmatched.length) console.log(`not in MusicBrainz: ${unmatched.join(' | ')}`);
