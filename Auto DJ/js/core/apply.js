// Writing results back to Spotify + exports. Three modes:
//   preview  — nothing is written (default)
//   copy     — new playlist "<name> — Flow (YYYY-MM-DD)" (recommended)
//   sets     — one new playlist per pile ("<name> — Set 3: post-punk")
//   in-place — reorder the original with *move* operations, which keeps each
//              item's added_by / added_at (a full replace would make every
//              song look like you added it — bad manners in a collab playlist)

import { orderedUris } from './pipeline.js';

export function flowName(original, date = new Date()) {
  return `${original} — Flow (${date.toISOString().slice(0, 10)})`;
}

/**
 * Target permutation for in-place reordering: positions of the sequenced
 * tracks, then everything not sequenced (duplicates, local files, episodes) in
 * its original relative order at the end.
 * @param {Array} items  playlist items as fetched (with .position)
 */
export function inPlaceTarget(result, items) {
  const used = new Set();
  const target = [];
  for (const s of result.steps) {
    const pos = result.trackById.get(s.id).position;
    target.push(pos);
    used.add(pos);
  }
  for (const it of items) if (!used.has(it.position)) target.push(it.position);
  return target;
}

/**
 * Plan Spotify "move" operations turning [0..n-1] into `target` (a
 * permutation). Consecutive runs are moved as one block (range_length).
 * @returns {Array<{rangeStart, insertBefore, rangeLength}>}
 */
export function planMoves(target) {
  const arr = [...Array(target.length).keys()];
  const moves = [];
  let i = 0;
  while (i < target.length) {
    if (arr[i] === target[i]) { i++; continue; }
    const pos = arr.indexOf(target[i], i);
    let len = 1;
    while (i + len < target.length && pos + len < arr.length && arr[pos + len] === target[i + len]) len++;
    moves.push({ rangeStart: pos, insertBefore: i, rangeLength: len });
    const block = arr.splice(pos, len);
    arr.splice(i, 0, ...block);
    i += len;
  }
  return moves;
}

export function applyMovesLocally(list, moves) {
  const arr = list.slice();
  for (const m of moves) {
    const block = arr.splice(m.rangeStart, m.rangeLength);
    const at = m.insertBefore > m.rangeStart ? m.insertBefore - m.rangeLength : m.insertBefore;
    arr.splice(at, 0, ...block);
  }
  return arr;
}

const sameUris = (a, b) => a.length === b.length && a.every((u, i) => u === b[i]);

export async function applyCopy(spotify, result, originalName, { date = new Date(), isPublic = false } = {}) {
  const uris = orderedUris(result);
  const pl = await spotify.createPlaylist(flowName(originalName, date), {
    description: `Re-sequenced by Playlist Flow: ${result.piles.length} sets, ${uris.length} tracks.`,
    isPublic,
  });
  await spotify.replaceItems(pl.id, uris);
  return pl;
}

export async function applySets(spotify, result, originalName, { isPublic = false, onProgress } = {}) {
  const created = [];
  const bySlot = result.pileOrder.map((pi) => result.piles[pi]);
  for (const [i, pile] of bySlot.entries()) {
    const uris = result.steps.filter((s) => s.pile === pile.index).map((s) => result.trackById.get(s.id).uri);
    const pl = await spotify.createPlaylist(`${originalName} — Set ${i + 1}: ${pile.name}`, {
      description: `Playlist Flow set ${i + 1}/${bySlot.length} · ${pile.topTags.slice(0, 4).join(', ')}`,
      isPublic,
    });
    await spotify.replaceItems(pl.id, uris);
    created.push(pl);
    onProgress?.(i + 1, bySlot.length);
  }
  return created;
}

/**
 * Reorder the original playlist. Re-reads it first and refuses if it changed
 * since the analysis (someone added a song meanwhile) — re-analyse instead.
 */
export async function applyInPlace(spotify, playlistId, analysedItems, result, { onProgress } = {}) {
  const current = await spotify.playlistItems(playlistId);
  if (!sameUris(current.map((i) => i.uri), analysedItems.map((i) => i.uri))) {
    throw new Error('The playlist changed since it was analysed (songs added, removed or moved). Re-run the analysis first.');
  }
  const playlist = await spotify.playlist(playlistId);
  let snapshotId = playlist?.snapshot_id;
  const moves = planMoves(inPlaceTarget(result, analysedItems));
  for (const [i, m] of moves.entries()) {
    snapshotId = (await spotify.moveItems(playlistId, { ...m, snapshotId })) ?? snapshotId;
    onProgress?.(i + 1, moves.length);
  }
  return { moves: moves.length };
}

// ------------------------------------------------------------------ exports

const fmtTime = (ms) => {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCSV(result) {
  const rows = [['#', 'start', 'set', 'set_name', 'artist', 'title', 'album', 'year', 'bpm', 'energy', 'transition', 'bridge', 'spotify_uri']];
  result.steps.forEach((s, i) => {
    const t = result.trackById.get(s.id);
    const pile = result.piles[s.pile];
    rows.push([
      i + 1, fmtTime(s.startMs), pile ? pile.slot + 1 : '', pile?.name ?? 'unsorted', t.artists.join(', '), t.name, t.album,
      String(t.releaseDate ?? '').slice(0, 4), result.bpm?.get(s.id) ?? '', s.energy.toFixed(2),
      s.transition == null ? '' : s.transition.toFixed(2), s.bridge ? 'yes' : '', t.uri,
    ]);
  });
  return rows.map((r) => r.map(csvCell).join(',')).join('\n');
}

export function toText(result, startTime = null) {
  const lines = [];
  let lastPile = null;
  result.steps.forEach((s, i) => {
    const t = result.trackById.get(s.id);
    if (s.pile !== lastPile) {
      const p = result.piles[s.pile];
      lines.push('', p ? `== Set ${p.slot + 1}: ${p.name} ==` : '== Unsorted (no similarity data) ==');
      lastPile = s.pile;
    }
    const clock = startTime ? clockAt(startTime, s.startMs) : fmtTime(s.startMs);
    lines.push(`${String(i + 1).padStart(3)}. ${clock}  ${t.artists.join(', ')} — ${t.name}${s.bridge ? '  ↔ bridge' : ''}`);
  });
  return lines.join('\n').trim();
}

/** "21:30" + offset ms → "23:12" */
export function clockAt(startHHMM, offsetMs) {
  const [h, m] = String(startHHMM).split(':').map(Number);
  const total = (h * 60 + m + Math.floor(offsetMs / 60000)) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
