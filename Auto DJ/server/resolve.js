// Pick the canonical MusicBrainz recording for a Spotify track among search
// candidates. Search ranking is unreliable (covers and live versions often
// come first), so: keep candidates whose artist + normalised title match and
// that aren't covers/live/karaoke (unless the Spotify title says so too), then
// take the most-listened one (ListenBrainz popularity). Pure — unit tested.

import { normArtist, normTitle } from '../js/core/normalize.js';

const VERSION_WORDS = ['cover', 'karaoke', 'tribute', 'instrumental', 'live', 'remix', 'demo', 'acoustic', 'edit', 'version', 'rehearsal', 'session', 'mix'];
const versionWords = (s) => new Set(VERSION_WORDS.filter((w) => new RegExp(`\\b${w}\\b`, 'i').test(s ?? '')));

export function artistMatches(credit, artists) {
  const c = ` ${normArtist(credit)} `;
  return artists.some((a) => {
    const n = normArtist(a);
    return n && (c.trim() === n || c.includes(` ${n} `));
  });
}

/**
 * @param {{name: string, artists: string[]}} track
 * @param {Array<{recording_mbid, recording_name, artist_credit_name}>} candidates
 * @returns filtered candidates, best first (before popularity)
 */
export function filterCandidates(track, candidates) {
  const wantTitle = normTitle(track.name);
  const allowed = versionWords(track.name);
  const out = [];
  for (const c of candidates ?? []) {
    if (!c?.recording_mbid) continue;
    if (!artistMatches(c.artist_credit_name, track.artists)) continue;
    if (normTitle(c.recording_name) !== wantTitle) continue;
    const extra = [...versionWords(c.recording_name)].filter((w) => !allowed.has(w));
    if (extra.length) continue;
    if (/\b(karaoke|tribute)\b/i.test(c.artist_credit_name)) continue;
    const exact = normArtist(c.artist_credit_name) === normArtist(track.artists[0] ?? '');
    out.push({ ...c, exact });
  }
  return out;
}

/** Highest listen count wins; exact artist credit breaks ties; then search order. */
export function pickBest(filtered, popularity = new Map()) {
  if (!filtered.length) return null;
  return filtered
    .map((c, i) => ({ c, i, pop: popularity.get(c.recording_mbid) ?? -1 }))
    .sort((a, b) => b.pop - a.pop || Number(b.c.exact) - Number(a.c.exact) || a.i - b.i)[0].c;
}
