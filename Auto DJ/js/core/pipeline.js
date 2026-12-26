// Pure end-to-end pipeline: playlist items + similarity data + options → result.
// No network, no DOM: everything here is unit-testable and re-runs instantly
// when the user moves a slider.

import { trackKey, normArtist } from './normalize.js';
import { buildGraphData, DEFAULT_WEIGHTS } from './similarity.js';
import { clusterTracks, DEFAULT_CLUSTER_OPTS } from './graph.js';
import { sequence, DEFAULT_SEQ_OPTS } from './sequence.js';
import { namePile } from './tags.js';

export const DEFAULT_OPTIONS = {
  dedupe: 'song', // 'song' (same artist+title, any version) | 'uri' | 'none'
  ...DEFAULT_CLUSTER_OPTS,
  ...DEFAULT_SEQ_OPTS,
  weights: DEFAULT_WEIGHTS,
};

/**
 * Split playlist items into the unique, sortable tracks and the rest.
 * Items: {id (unique per playlist position), uri, name, artists[], durationMs,
 *         releaseDate, isLocal, position}
 */
export function prepareTracks(items, dedupe = 'song') {
  const seen = new Map();
  const tracks = [];
  const duplicates = [];
  const local = [];
  for (const it of items) {
    if (it.isLocal || !it.uri?.startsWith('spotify:track:')) { local.push(it); continue; }
    const key = dedupe === 'song' ? trackKey(it.artists[0] ?? '', it.name) : dedupe === 'uri' ? it.uri : it.id;
    if (seen.has(key)) { duplicates.push({ item: it, of: seen.get(key) }); continue; }
    seen.set(key, it);
    tracks.push(it);
  }
  return { tracks, duplicates, local };
}

export function analyze(items, data, options = {}) {
  const o = { ...DEFAULT_OPTIONS, ...options };
  const { tracks, duplicates, local } = prepareTracks(items, o.dedupe);
  const trackById = new Map(tracks.map((t) => [t.id, t]));

  const { edges, vectors, noData } = buildGraphData(tracks, data, o.weights);
  const edgeList = [...edges.values()];
  const durations = new Map(tracks.map((t) => [t.id, t.durationMs]));
  const { piles, orphans } = clusterTracks(tracks.map((t) => t.id), edgeList, { ...o, durations, noData });

  // Name piles with distinctive tags.
  const df = new Map();
  for (const vec of vectors.values()) for (const tag of vec.keys()) df.set(tag, (df.get(tag) ?? 0) + 1);
  const names = piles.map((p) => namePile(p.map((id) => vectors.get(id)), df, tracks.length));

  const seq = sequence(piles, orphans, { trackById, edges, vectors, bpm: data.bpm }, o);

  const pileInfo = piles.map((p, i) => ({
    index: i,
    trackIds: p,
    name: names[i].name,
    topTags: names[i].topTags,
    ...seq.features[i],
    slot: seq.order.indexOf(i),
    artists: [...new Set(p.map((id) => trackById.get(id).artists[0]))],
  }));

  const strong = edgeList.filter((e) => e.w >= o.minWeight).length;
  return {
    tracks,
    trackById,
    piles: pileInfo,
    pileOrder: seq.order,
    steps: seq.steps,
    totalMs: seq.totalMs,
    orphans,
    noData: [...noData],
    duplicates,
    local,
    backToBack: seq.backToBack,
    stats: {
      items: items.length,
      unique: tracks.length,
      edges: edgeList.length,
      strongEdges: strong,
      piles: piles.length,
      withTrackSimilar: tracks.filter((t) => data.trackSimilar?.get(t.id)?.length).length,
      artists: new Set(tracks.map((t) => normArtist(t.artists[0] ?? ''))).size,
    },
    edges,
    vectors,
    options: o,
  };
}

/** Final URI list for writing to Spotify: sequence, then local/duplicates excluded. */
export function orderedUris(result) {
  return result.steps.map((s) => result.trackById.get(s.id).uri);
}
