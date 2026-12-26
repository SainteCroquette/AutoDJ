// Build a weighted similarity graph between *playlist* tracks from
// ListenBrainz data (fetched and cached by our server).
//
// Signals (combined with a noisy-OR so independent evidence adds up but never
// exceeds 1):
//   1. similar recordings — B is in A's similar list (or vice versa). Primary.
//      Matched by MusicBrainz recording MBID, falling back to normalised
//      artist|title (different releases of a song can have different MBIDs).
//   2. similar artists    — A's artist is similar to B's artist. Much denser
//      than track similarity, so it rescues the long tail. Down-weighted.
//   3. same artist       — two songs by the same artist belong in the same pile.
//   4. tag cosine        — community tags overlap strongly. Weakest, only used
//      above a cosine floor, mostly to attach otherwise isolated tracks.
// Edges are only ever created between tracks that are in the playlist.

import { normArtist, trackKey } from './normalize.js';
import { tagVector, cosine } from './tags.js';

export const DEFAULT_WEIGHTS = {
  track: 1.0, // multiplier on similar-recording match (0..1, relative to the best match)
  artist: 0.5, // multiplier on similar-artist match (0..1)
  sameArtist: 0.55,
  tags: 0.35, // multiplier on tag cosine
  tagMinCos: 0.5, // ignore tag similarity below this cosine
};

export function edgeKey(a, b) {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function noisyOr(values) {
  let p = 1;
  for (const v of values) p *= 1 - Math.min(1, Math.max(0, v));
  return 1 - p;
}

/**
 * Build the per-track tag vector: track tags, topped up with artist tags when
 * the track has few (recording-level tags are sparse).
 */
export function buildTagVectors(tracks, data, artistNames) {
  const vectors = new Map();
  for (const t of tracks) {
    const tv = tagVector(data.trackTags?.get(t.id), artistNames);
    const av = tagVector(data.artistTags?.get(normArtist(t.artists[0] ?? '')), artistNames);
    const vec = new Map(tv);
    const artistFactor = tv.size >= 4 ? 0.4 : 0.8;
    for (const [tag, w] of av) vec.set(tag, Math.max(vec.get(tag) ?? 0, w * artistFactor));
    vectors.set(t.id, vec);
  }
  return vectors;
}

/**
 * @param {Array} tracks   unique playlist tracks ({id, name, artists[]})
 * @param {object} data    { trackSimilar, artistSimilar, trackTags, artistTags,
 *                         trackMbid?, artistMbid? }: Maps; track* keyed by track
 *                         id, artist* keyed by normArtist(name). Similar entries:
 *                         {artist, name, match, mbid?}. Missing value = no data.
 * @returns {{edges: Map, vectors: Map, noData: Set}}
 */
export function buildGraphData(tracks, data, weights = DEFAULT_WEIGHTS) {
  const W = { ...DEFAULT_WEIGHTS, ...weights };
  const byKey = new Map(); // normalised artist|title → [trackId]
  const byArtist = new Map(); // normArtist → [trackId]
  const artistNames = new Set();
  const push = (m, k, v) => { if (!m.has(k)) m.set(k, []); if (!m.get(k).includes(v)) m.get(k).push(v); };

  const byMbid = new Map(); // recording MBID → [trackId]
  const byArtistMbid = new Map(); // artist MBID → [trackId]
  for (const t of tracks) {
    const rm = data.trackMbid?.get(t.id);
    if (rm) push(byMbid, rm, t.id);
    const am = data.artistMbid?.get(normArtist(t.artists[0] ?? ''));
    if (am) push(byArtistMbid, am, t.id);
    for (const a of t.artists) {
      const na = normArtist(a);
      artistNames.add(na);
      push(byArtist, na, t.id);
      push(byKey, trackKey(a, t.name), t.id);
    }
  }

  // Evidence per edge, per source. Keep max per source (both directions).
  const evidence = new Map();
  const add = (a, b, source, value) => {
    if (a === b || !(value > 0)) return;
    const k = edgeKey(a, b);
    if (!evidence.has(k)) evidence.set(k, { a: a < b ? a : b, b: a < b ? b : a, src: {} });
    const e = evidence.get(k);
    e.src[source] = Math.max(e.src[source] ?? 0, value);
  };

  const noData = new Set();
  for (const t of tracks) {
    const sims = data.trackSimilar?.get(t.id);
    const asims = data.artistSimilar?.get(normArtist(t.artists[0] ?? ''));
    const hasTags = (data.trackTags?.get(t.id)?.length ?? 0) + (data.artistTags?.get(normArtist(t.artists[0] ?? ''))?.length ?? 0) > 0;
    if (!sims?.length && !asims?.length && !hasTags) noData.add(t.id);

    for (const s of sims ?? []) {
      const others = new Set([...(s.mbid ? byMbid.get(s.mbid) ?? [] : []), ...(byKey.get(trackKey(s.artist, s.name)) ?? [])]);
      for (const other of others) add(t.id, other, 'track', Number(s.match) * W.track);
    }
    for (const s of asims ?? []) {
      const others = new Set([...(s.mbid ? byArtistMbid.get(s.mbid) ?? [] : []), ...(byArtist.get(normArtist(s.name)) ?? [])]);
      for (const other of others) add(t.id, other, 'artist', Number(s.match) * W.artist);
    }
  }

  // Same artist (any credited artist in common).
  for (const ids of byArtist.values()) {
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) add(ids[i], ids[j], 'sameArtist', W.sameArtist);
    }
  }

  // Tag cosine — O(n²) but n is a playlist (hundreds), fine.
  const vectors = buildTagVectors(tracks, data, artistNames);
  for (let i = 0; i < tracks.length; i++) {
    const va = vectors.get(tracks[i].id);
    if (!va.size) continue;
    for (let j = i + 1; j < tracks.length; j++) {
      const c = cosine(va, vectors.get(tracks[j].id));
      if (c >= W.tagMinCos) add(tracks[i].id, tracks[j].id, 'tags', ((c - W.tagMinCos) / (1 - W.tagMinCos)) * W.tags);
    }
  }

  const edges = new Map();
  for (const [k, e] of evidence) {
    edges.set(k, { a: e.a, b: e.b, w: noisyOr(Object.values(e.src)), sources: e.src });
  }
  return { edges, vectors, noData, artistNames };
}
