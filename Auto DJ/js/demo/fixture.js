// Demo playlist + synthetic similarity data (same shape as the server result). Used by the "Try the demo"
// button (no credentials needed) and by the unit tests. The similarity data is
// generated deterministically to look like real ListenBrainz output: sparse track
// similarity, denser artist similarity, noisy tags, one track with no data.

import { mulberry32 } from '../core/graph.js';
import { normArtist } from '../core/normalize.js';

const STYLES = {
  'post-punk': { tags: ['post-punk', 'new wave', 'cold wave', '80s', 'seen live'], bpm: 132, year: 1981, songs: [
    ['Joy Division', 'Disorder'], ['Joy Division', 'Transmission'], ['The Cure', 'A Forest - 2005 Remaster'],
    ['Siouxsie and the Banshees', 'Spellbound'], ['Bauhaus', 'Dark Entries'], ['Echo & the Bunnymen', 'The Killing Moon'],
    ['The Cure', 'Boys Don\'t Cry'], ['Gang of Four', 'Damaged Goods'], ['Interpol', 'Obstacle 1'],
  ] },
  punk: { tags: ['punk', 'punk rock', '70s', 'british'], bpm: 170, year: 1978, songs: [
    ['The Clash', 'London Calling - Remastered'], ['Ramones', 'Blitzkrieg Bop'], ['Buzzcocks', 'Ever Fallen in Love (With Someone You Shouldn\'t\'ve)'],
    ['Sex Pistols', 'Pretty Vacant'], ['The Clash', 'Should I Stay or Should I Go'], ['Dead Kennedys', 'Holiday in Cambodia'],
    ['Wire', '12XU'],
  ] },
  pop: { tags: ['pop', 'dance pop', 'female vocalists', 'electropop'], bpm: 120, year: 2018, songs: [
    ['Dua Lipa', 'Levitating'], ['Robyn', 'Dancing On My Own'], ['Carly Rae Jepsen', 'Run Away With Me'],
    ['Charli xcx', '360'], ['Dua Lipa', 'Don\'t Start Now'], ['Lorde', 'Green Light'], ['Christine and the Queens', 'Tilted'],
  ] },
  'trip-hop': { tags: ['trip-hop', 'downtempo', 'electronic', 'chillout'], bpm: 88, year: 1996, songs: [
    ['Massive Attack', 'Teardrop'], ['Portishead', 'Glory Box'], ['Tricky', 'Overcome'], ['Massive Attack', 'Unfinished Sympathy'],
    ['Morcheeba', 'The Sea'], ['Portishead', 'Roads'], ['Lamb', 'Gorecki'],
  ] },
  'alt-rock': { tags: ['alternative rock', 'indie rock', 'rock', '90s', 'grunge'], bpm: 125, year: 1995, songs: [
    ['Pixies', 'Where Is My Mind? - Remastered'], ['Radiohead', 'Paranoid Android'], ['Blur', 'Song 2'], ['Nirvana', 'Smells Like Teen Spirit'],
    ['Pixies', 'Debaser'], ['The Strokes', 'Last Nite'], ['Arctic Monkeys', 'I Bet You Look Good on the Dancefloor'],
    ['Radiohead', 'Karma Police'], ['Franz Ferdinand', 'Take Me Out (feat. Nobody)'],
  ] },
  'french pop': { tags: ['french pop', 'chanson', 'french', 'variete francaise'], bpm: 105, year: 1985, songs: [
    ['Étienne Daho', 'Week-end à Rome'], ['Lio', 'Banana Split'], ['Taxi Girl', 'Cherchez le garçon'], ['Indochine', "L'aventurier"],
  ] },
};

const ARTIST_LINKS = [ // cross-style artist similarity (bridges)
  ['Interpol', 'The Strokes', 0.6], ['Gang of Four', 'Franz Ferdinand', 0.7], ['Wire', 'Gang of Four', 0.5],
  ['Robyn', 'Christine and the Queens', 0.5], ['Taxi Girl', 'Indochine', 0.8], ['Indochine', 'The Cure', 0.35],
  ['Radiohead', 'Portishead', 0.3], ['Lorde', 'Robyn', 0.4],
];

export function demoPlaylist() {
  const items = [];
  const style = new Map();
  for (const [name, def] of Object.entries(STYLES)) {
    def.songs.forEach(([artist, title], i) => {
      const id = `${name}-${i}`;
      items.push({
        id, uri: `spotify:track:demo${items.length.toString().padStart(4, '0')}`, name: title, artists: [artist],
        album: `${artist} album`, durationMs: 150000 + ((i * 37 + name.length * 11) % 9) * 20000 + (name === 'trip-hop' ? 90000 : 0),
        releaseDate: String(def.year + ((i * 7) % 9) - 4), isLocal: false,
      });
      style.set(id, name);
    });
  }
  // Collaborative playlists are messy: interleave styles deterministically.
  const rand = mulberry32(7);
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  // A duplicate (other version of the same song) and a track nobody knows.
  items.push({ ...items.find((t) => t.name === 'Teardrop'), id: 'dup-1', uri: 'spotify:track:demodup', name: 'Teardrop - 2006 Remaster' });
  items.push({ id: 'unknown-1', uri: 'spotify:track:demounk', name: 'Bedroom Demo #3', artists: ['My Cousin\'s Band'], album: 'demo', durationMs: 201000, releaseDate: '2025', isLocal: false });
  items.forEach((t, i) => { t.position = i; });
  return { name: 'NYE 2027 — collab (demo)', items, style };
}

/** Similarity data for demoPlaylist(), shaped like toPipelineData() output. */
export function demoSimilarity(items) {
  const rand = mulberry32(99);
  const trackSimilar = new Map();
  const artistSimilar = new Map();
  const trackTags = new Map();
  const artistTags = new Map();
  const bpm = new Map();
  const styleOf = new Map();
  for (const [name, def] of Object.entries(STYLES)) for (const [a] of def.songs) styleOf.set(a, name);

  for (const t of items) {
    const st = styleOf.get(t.artists[0]);
    if (!st) { trackSimilar.set(t.id, []); continue; }
    const def = STYLES[st];
    // Sparse: each same-style song appears with prob 0.45, plus noise tracks not in the playlist.
    const sims = [];
    for (const [a, title] of def.songs) {
      if (a === t.artists[0] && title === t.name) continue;
      if (rand() < 0.45) sims.push({ artist: a, name: title.replace(/ - .*Remaster.*$/, ''), match: 0.2 + rand() * 0.8 });
    }
    sims.push({ artist: 'Some Other Band', name: 'Not In Playlist', match: 0.9 });
    trackSimilar.set(t.id, sims);
    trackTags.set(t.id, rand() < 0.4 ? def.tags.slice(0, 2).map((n, i) => ({ name: n, count: 100 - i * 30 })) : []);
    bpm.set(t.id, Math.round(def.bpm + (rand() - 0.5) * 16));
  }
  for (const [st, def] of Object.entries(STYLES)) {
    for (const [a] of def.songs) {
      const key = normArtist(a);
      if (artistSimilar.has(key)) continue;
      const sims = [...new Set(def.songs.map(([x]) => x))].filter((x) => x !== a).map((x) => ({ name: x, match: 0.3 + rand() * 0.5 }));
      for (const [x, y, m] of ARTIST_LINKS) {
        if (x === a) sims.push({ name: y, match: m });
        if (y === a) sims.push({ name: x, match: m });
      }
      artistSimilar.set(key, sims);
      artistTags.set(key, def.tags.map((n, i) => ({ name: n, count: 100 - i * 15 })).concat([{ name: a, count: 5 }]));
    }
    void st;
  }
  return { trackSimilar, artistSimilar, trackTags, artistTags, bpm };
}
