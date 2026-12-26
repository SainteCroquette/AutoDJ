// Normalisation of artist / title strings so ListenBrainz/MusicBrainz results can be matched
// back to Spotify tracks. Matching raw text is unreliable: Spotify titles carry
// "- Remastered 2011", "(feat. X)", "- Live at ...", MusicBrainz often doesn't (or
// the other way round). We match on normalised `artist|title` keys only.

const VERSION_WORDS = [
  'remaster', 'remastered', 'live', 'remix', 'mix', 'edit', 'version', 'mono',
  'stereo', 'demo', 'radio', 'single', 'acoustic', 'instrumental', 'bonus',
  'deluxe', 'extended', 'original', 'session', 'take', 'feat', 'ft', 'featuring',
  'with', 'from', 'soundtrack', 'anniversary', 'rerecorded', 're-recorded', 'unplugged',
];
const VERSION_RE = new RegExp(`\\b(${VERSION_WORDS.join('|')})\\b`, 'i');

export function stripAccents(s) {
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '');
}

function basic(s) {
  return stripAccents(String(s ?? ''))
    .toLowerCase()
    .replace(/[’`´]/g, "'")
    .replace(/&/g, ' and ')
    .replace(/\+/g, ' and ');
}

function squash(s) {
  return s.replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

/** Normalise a track title: drop version suffixes, feat. credits, punctuation. */
export function normTitle(title) {
  let s = basic(title);
  // Bracketed parts that describe a version or a featured artist.
  s = s.replace(/[([{]([^)\]}]*)[)\]}]/g, (m, inner) => (VERSION_RE.test(inner) ? ' ' : ` ${inner} `));
  // " - Remastered 2011", " - Live", " - Radio Edit" ... Spotify style suffixes.
  s = s.replace(/\s[-–—]\s.*$/, (m) => (VERSION_RE.test(m) || /\d{4}/.test(m) ? '' : m));
  // Trailing "feat. X" without brackets.
  s = s.replace(/\s(feat\.?|ft\.?|featuring)\s.*$/, '');
  const out = squash(s);
  return out || squash(basic(title));
}

/** Normalise an artist name: accents, "the ", "&" → "and", punctuation. */
export function normArtist(artist) {
  let s = squash(basic(artist));
  s = s.replace(/^the /, '');
  return s;
}

export function trackKey(artist, title) {
  return `${normArtist(artist)}|${normTitle(title)}`;
}

/** Spotify credits several artists; similarity sources mostly key on the first. */
export function primaryArtist(track) {
  return track.artists?.[0] ?? '';
}

/**
 * Title to *send* to search APIs: same cleaning as normTitle (drop "- Remastered",
 * "(feat. X)", "(Live)") but keeps case and punctuation, which search
 * engines handle better than our lowercase keys.
 */
export function cleanQueryTitle(title) {
  let s = String(title ?? '');
  s = s.replace(/\s*[([{]([^)\]}]*)[)\]}]/g, (m, inner) => (VERSION_RE.test(inner) ? '' : m));
  s = s.replace(/\s[-–—]\s.*$/, (m) => (VERSION_RE.test(m) || /\d{4}/.test(m) ? '' : m));
  s = s.replace(/\s(feat\.?|ft\.?|featuring)\s.*$/i, '');
  return s.trim() || String(title ?? '');
}
