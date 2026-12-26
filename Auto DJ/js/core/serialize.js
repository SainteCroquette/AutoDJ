// (De)serialise an analysis snapshot (playlist items + similarity data) so a real
// playlist can be re-run offline: `node scripts/inspect.mjs snapshot.json`.

const MAP_KEYS = ['trackSimilar', 'trackTags', 'trackMbid', 'artistSimilar', 'artistTags', 'artistMbid', 'bpm'];

export function toSnapshot({ playlist, items, lfData, bpm }) {
  const data = {};
  for (const k of MAP_KEYS) {
    const m = k === 'bpm' ? bpm : lfData?.[k];
    if (m) data[k] = [...m.entries()];
  }
  return { version: 1, createdAt: new Date().toISOString(), playlist, items, data };
}

export function fromSnapshot(snap) {
  const data = {};
  for (const k of MAP_KEYS) if (snap.data?.[k]) data[k] = new Map(snap.data[k]);
  return { playlist: snap.playlist, items: snap.items, data };
}
