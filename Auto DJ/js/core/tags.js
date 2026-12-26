// Community/genre tags (MusicBrainz): cleaning, energy heuristics, pile naming.

import { normArtist } from './normalize.js';

// Tags that say nothing about style.
const JUNK = new Set([
  'seen live', 'favorites', 'favourites', 'favorite', 'favourite', 'my favorite',
  'love', 'loved', 'awesome', 'beautiful', 'cool', 'good', 'great', 'amazing',
  'best', 'albums i own', 'spotify', 'under 2000 listeners', 'all', 'music',
  'male vocalists', 'female vocalists', 'female vocalist', 'male vocalist',
  'singer', 'vocal', 'cover', 'covers', 'american', 'british', 'uk', 'usa',
  'english', 'canadian', 'australian', 'german', 'swedish', 'irish', 'scottish',
  'french', 'sexy', 'fun', 'catchy', 'favorite songs', 'favourite songs',
  'check out', 'love at first listen', 'heard on pandora', 'soundtrack',
  'my music', 'songs', 'song', 'good music', 'classic', 'oldies', 'epic',
]);

export function cleanTag(name) {
  return String(name ?? '').toLowerCase().replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^post punk$/, 'post-punk').replace(/^trip hop$/, 'trip-hop')
    .replace(/^hip hop$/, 'hip-hop').replace(/^synth pop$/, 'synthpop')
    .replace(/^alternative rock$/, 'alt-rock').replace(/^alternative$/, 'alt-rock');
}

export function isUsefulTag(tag, artistNames = new Set()) {
  if (!tag || tag.length < 2 || tag.length > 30) return false;
  if (JUNK.has(tag)) return false;
  if (/^\d+$/.test(tag)) return false; // "2007"
  if (artistNames.has(normArtist(tag))) return false; // artist names used as tags
  return true;
}

/**
 * Normalise a raw tag list ([{name, count}]) to a weight map
 * {tag: weight in 0..1}, keeping the top `limit` useful tags.
 */
export function tagVector(rawTags, artistNames, limit = 12) {
  const out = new Map();
  if (!Array.isArray(rawTags)) return out;
  const items = rawTags
    .map((t) => ({ tag: cleanTag(t.name), count: Number(t.count) || 0 }))
    .filter((t) => isUsefulTag(t.tag, artistNames));
  const max = Math.max(1, ...items.map((t) => t.count));
  for (const { tag, count } of items) {
    if (out.size >= limit) break;
    if (!out.has(tag)) out.set(tag, Math.max(0.05, count / max));
  }
  return out;
}

export function cosine(a, b) {
  if (!a.size || !b.size) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [k, v] of a) {
    na += v * v;
    const w = b.get(k);
    if (w) dot += v * w;
  }
  for (const v of b.values()) nb += v * v;
  return dot / Math.sqrt(na * nb);
}

/**
 * Energy of a style tag, 0 (sleep) .. 1 (mosh pit). Curated, deliberately
 * small; substring rules below catch variants ("garage punk", "dance-punk").
 */
export const TAG_ENERGY = {
  hardcore: 0.95, 'hardcore punk': 0.95, thrash: 0.95, metal: 0.9, punk: 0.9,
  'pop punk': 0.85, 'punk rock': 0.9, ska: 0.85, 'ska punk': 0.9, techno: 0.9,
  'drum and bass': 0.92, dnb: 0.92, jungle: 0.9, house: 0.85, dance: 0.85,
  electro: 0.8, edm: 0.88, disco: 0.8, 'nu disco': 0.78, funk: 0.75,
  'dance-punk': 0.88, 'garage rock': 0.82, 'hard rock': 0.85, grunge: 0.78,
  rock: 0.7, 'alt-rock': 0.62, 'indie rock': 0.62, indie: 0.55, britpop: 0.66,
  'post-punk': 0.66, 'post-punk revival': 0.72, 'new wave': 0.66, synthpop: 0.64,
  'electropop': 0.72, pop: 0.66, 'dance pop': 0.8, 'hip-hop': 0.72, rap: 0.74,
  'hip hop': 0.72, 'french pop': 0.55, 'chanson': 0.4, 'variete francaise': 0.5,
  'r and b': 0.55, rnb: 0.55, soul: 0.5, motown: 0.62, reggae: 0.5, dub: 0.4,
  blues: 0.45, 'blues rock': 0.62, 'psychedelic rock': 0.58, psychedelic: 0.5,
  'krautrock': 0.55, 'noise rock': 0.75, noise: 0.7, 'post-rock': 0.4,
  shoegaze: 0.45, 'dream pop': 0.35, 'indie pop': 0.55, 'lo-fi': 0.35,
  'new romantic': 0.6, 'gothic rock': 0.55, goth: 0.5, darkwave: 0.5,
  'cold wave': 0.5, coldwave: 0.5, 'minimal wave': 0.5, industrial: 0.72,
  ebm: 0.8, electronic: 0.62, electronica: 0.55, idm: 0.5, 'trip-hop': 0.3,
  downtempo: 0.25, chillout: 0.2, chill: 0.25, lounge: 0.25, ambient: 0.1,
  'acid jazz': 0.5, jazz: 0.35, 'nu jazz': 0.4, folk: 0.3, 'indie folk': 0.3,
  acoustic: 0.25, 'singer-songwriter': 0.3, country: 0.45, americana: 0.4,
  ballad: 0.2, slowcore: 0.15, sadcore: 0.15, classical: 0.1, piano: 0.2,
  mellow: 0.2, 'easy listening': 0.25, 'neo-soul': 0.45, 'art rock': 0.55,
  'progressive rock': 0.55, 'stoner rock': 0.7, 'surf rock': 0.75,
  'rockabilly': 0.8, emo: 0.7, 'math rock': 0.65, 'electroclash': 0.8,
  'big beat': 0.85, breakbeat: 0.8, 'uk garage': 0.78, dubstep: 0.8,
  'french touch': 0.8, 'synthwave': 0.65, 'italo disco': 0.78,
};

const ENERGY_RULES = [
  [/hardcore|thrash|grind/, 0.95], [/metal/, 0.88], [/punk/, 0.85],
  [/techno|house|dance|disco|rave/, 0.82], [/funk/, 0.72], [/rock/, 0.66],
  [/pop/, 0.6], [/hip.?hop|rap/, 0.7], [/wave/, 0.58], [/folk|acoustic/, 0.3],
  [/ambient|downtempo|chill|trip/, 0.25], [/jazz|soul/, 0.42],
];

export function tagEnergy(tag) {
  if (tag in TAG_ENERGY) return TAG_ENERGY[tag];
  for (const [re, v] of ENERGY_RULES) if (re.test(tag)) return v;
  return null; // unknown tag: no opinion
}

/** Weighted mean energy of a tag vector, or null if no tag is known. */
export function vectorEnergy(vec) {
  let sum = 0;
  let w = 0;
  for (const [tag, weight] of vec) {
    const e = tagEnergy(tag);
    if (e == null) continue;
    sum += e * weight;
    w += weight;
  }
  return w > 0 ? sum / w : null;
}

/**
 * Name a pile from its tracks' tag vectors. Uses a TF-IDF-ish score so piles
 * get *distinctive* names ("post-punk · new wave") rather than all "rock".
 * `globalDf` maps tag → number of tracks having it in the whole playlist.
 */
export function namePile(vectors, globalDf, totalTracks, maxTags = 2) {
  const score = new Map();
  for (const vec of vectors) {
    for (const [tag, w] of vec) score.set(tag, (score.get(tag) ?? 0) + w);
  }
  const ranked = [...score.entries()]
    .map(([tag, s]) => {
      const df = globalDf.get(tag) ?? 1;
      const idf = Math.log(1 + totalTracks / df);
      return { tag, s: (s / Math.max(1, vectors.length)) * idf };
    })
    .sort((a, b) => b.s - a.s || a.tag.localeCompare(b.tag));
  const picked = [];
  for (const { tag } of ranked) {
    if (picked.length >= maxTags) break;
    if (picked.some((p) => p.includes(tag) || tag.includes(p))) continue;
    picked.push(tag);
  }
  return { name: picked.join(' · ') || 'misc', topTags: ranked.slice(0, 6).map((r) => r.tag) };
}
