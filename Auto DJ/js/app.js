// UI glue. All heavy lifting is in js/core (pure) and js/api (network).
// Untrusted strings (track names, playlist names) are only ever inserted with
// textContent — never innerHTML.

import { SpotifyClient, parsePlaylistId, defaultRedirectUri } from './api/spotify.js';
import { getConfig, enrichOnServer, toPipelineData } from './api/flowserver.js';
import { analyze, DEFAULT_OPTIONS } from './core/pipeline.js';
import { ARCS } from './core/sequence.js';
import { applyCopy, applySets, applyInPlace, toCSV, toText, clockAt } from './core/apply.js';
import { demoPlaylist, demoSimilarity } from './demo/fixture.js';
import { toSnapshot } from './core/serialize.js';

const $ = (sel) => document.querySelector(sel);
const SETTINGS_KEY = 'pf.settings';

// ------------------------------------------------------------------ helpers
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const SVG = 'http://www.w3.org/2000/svg';
function s(tag, attrs = {}, text) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (text != null) el.textContent = text;
  return el;
}
const fmtDur = (ms) => {
  const m = Math.round(ms / 60000);
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}` : `${m} min`;
};
const setColor = (slot) => (slot != null && slot >= 0 && slot < 8 ? `var(--s${slot + 1})` : 'var(--muted)');
let toastTimer;
function toast(msg, { error = false, ms = 5000 } = {}) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = error ? 'error' : '';
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}
function busy(btn, on) { if (btn) btn.disabled = on; }

// ------------------------------------------------------------------ state
// settings.clientId is an optional per-browser override of the server's
// SPOTIFY_CLIENT_ID (Spotify Personal apps allow only owner + 5 users).
const settings = { clientId: '', ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') };
let serverConfig = {};
const clientId = () => settings.clientId || serverConfig.spotifyClientId || '';
let spotify = makeSpotify();
const state = { playlist: null, items: null, lfData: null, bpm: null, result: null, demo: false, abort: null, me: null };
const tune = { ...DEFAULT_OPTIONS, start: '21:00', useBpm: false };

function makeSpotify() {
  return new SpotifyClient({ clientId: clientId(), redirectUri: defaultRedirectUri() });
}

// ------------------------------------------------------------------ connect
async function renderConnect() {
  const status = $('#spotify-status');
  const hint = $('#setup-hint');
  $('#btn-login').hidden = spotify.loggedIn;
  $('#btn-logout').hidden = !spotify.loggedIn;
  hint.hidden = !!clientId();
  hint.textContent = clientId() ? '' : 'To use your own playlists, open Settings and add a Spotify Client ID (free, ~3 minutes — see the README). The demo works without anything.';
  if (!spotify.loggedIn) { status.textContent = 'Not connected.'; $('#step-pick').hidden = true; return; }
  try {
    state.me = state.me ?? await spotify.me();
    status.replaceChildren('Connected as ', h('strong', {}, state.me.display_name ?? state.me.id), '.');
    $('#step-pick').hidden = false;
    loadMyPlaylists();
  } catch (e) {
    status.textContent = 'Spotify session expired.';
    spotify.logout();
    $('#btn-login').hidden = false;
    $('#btn-logout').hidden = true;
    toast(e.message, { error: true, ms: 9000 });
  }
}

let playlistsLoaded = false;
async function loadMyPlaylists() {
  if (playlistsLoaded) return;
  playlistsLoaded = true;
  try {
    const lists = await spotify.myPlaylists();
    const ul = $('#playlist-list');
    ul.replaceChildren(...lists.filter(Boolean).map((pl) => h('li', {},
      h('button', { type: 'button', onclick: () => startAnalysis(pl.id) },
        pl.images?.at(-1)?.url ? h('img', { src: pl.images.at(-1).url, alt: '' }) : null,
        h('span', {}, pl.name, h('span', { class: 'meta' }, `${pl.collaborative ? 'collaborative · ' : ''}${pl.owner?.display_name ?? ''}${(pl.items ?? pl.tracks)?.total != null ? ` · ${(pl.items ?? pl.tracks).total} songs` : ''}`)),
      ))));
  } catch (e) {
    playlistsLoaded = false;
    toast(e.message, { error: true });
  }
}

// ------------------------------------------------------------------ analysis
function showProgress(text, value) {
  $('#step-progress').hidden = false;
  $('#progress-text').textContent = text;
  if (value != null) $('#progress').value = value;
}

async function startAnalysis(playlistId) {
  state.demo = false;
  state.abort?.abort();
  const abort = new AbortController();
  state.abort = abort;
  $('#results').hidden = true;
  try {
    showProgress('Reading the playlist from Spotify…', 0);
    const [pl, items] = await Promise.all([spotify.playlist(playlistId), spotify.playlistItems(playlistId)]);
    state.playlist = { id: playlistId, name: pl.name, owner: pl.owner?.display_name ?? pl.owner?.id, ownerId: pl.owner?.id, collaborative: pl.collaborative };
    state.items = items;
    state.bpm = null;
    const tracks = items.filter((i) => !i.isLocal && i.uri?.startsWith('spotify:track:'));
    state.tracks = tracks;
    state.lfData = await fetchSimilarity(tracks, { bpm: false, signal: abort.signal });
    if (abort.signal.aborted) return;
    tune.useBpm = false;
    recompute();
  } catch (e) {
    if (!abort.signal.aborted) toast(e.message, { error: true, ms: 10000 });
  } finally {
    $('#step-progress').hidden = true;
  }
}

const PHASE_TEXT = {
  queued: 'Waiting for the server…',
  match: 'Finding the songs in MusicBrainz',
  meta: 'Reading genres and artists',
  'similar-songs': 'Asking ListenBrainz which songs sound alike',
  'similar-artists': 'Asking ListenBrainz which artists sound alike',
  tempo: 'Looking up tempos',
  done: 'Done',
};

/** Server job → pipeline data. Shows progress; songs already cached by anyone are instant. */
async function fetchSimilarity(tracks, { bpm, signal }) {
  showProgress(`Sending ${tracks.length} songs to the server…`, 0);
  const result = await enrichOnServer(tracks, {
    bpm,
    signal,
    onProgress: (job) => {
      const p = job.progress ?? {};
      const step = p.total ? ` ${Math.round(p.done)}/${p.total}` : '';
      const queue = job.status === 'queued' && job.position > 1 ? ` (position ${job.position} in queue)` : '';
      showProgress(`${PHASE_TEXT[p.phase] ?? p.phase ?? '…'}${step}${queue}`, p.overall ?? 0);
    },
  });
  state.serverStats = result.stats;
  return toPipelineData(result, tracks);
}

function startDemo() {
  const demo = demoPlaylist();
  state.demo = true;
  state.playlist = { id: null, name: demo.name, owner: 'demo', collaborative: true };
  state.items = demo.items;
  state.lfData = demoSimilarity(demo.items);
  state.bpm = state.lfData.bpm;
  recompute();
  $('#results').scrollIntoView({ behavior: 'smooth' });
}

function recompute() {
  const data = { ...state.lfData, bpm: tune.useBpm ? state.bpm ?? undefined : undefined };
  if (!data.bpm) delete data.bpm;
  const { start, useBpm, ...opts } = tune;
  void start; void useBpm;
  state.result = analyze(state.items, data, opts);
  state.result.bpm = data.bpm;
  renderResults();
}

// ------------------------------------------------------------------ results
function renderResults() {
  const r = state.result;
  $('#results').hidden = false;
  $('#res-title').textContent = state.playlist.name;
  $('#res-sub').textContent = `${state.playlist.collaborative ? 'Collaborative playlist' : 'Playlist'} by ${state.playlist.owner ?? '?'}${state.demo ? ' — demo data, nothing is sent anywhere' : ''}`;
  const stat = (v, label) => h('div', { class: 'stat' }, h('b', {}, v), h('span', {}, label));
  $('#stats').replaceChildren(
    stat(r.tracks.length, 'songs'),
    stat(r.piles.length, 'sets'),
    stat(fmtDur(r.totalMs), 'of music'),
    stat(r.stats.artists, 'artists'),
    stat(`${Math.round((100 * r.stats.withTrackSimilar) / Math.max(1, r.tracks.length))}%`, 'with similarity data'),
  );
  renderChart(r);
  renderSets(r);
  renderWarnings(r);
  renderTable(r);
  for (const b of ['#btn-copy', '#btn-sets', '#btn-inplace']) $(b).disabled = state.demo;
  $('#save-result').textContent = state.demo ? 'Demo mode: connect Spotify and analyse a real playlist to save.' : '';
}

function renderChart(r) {
  const root = $('#chart');
  root.replaceChildren();
  if (!r.steps.length) return;
  const W = 1000;
  const H = 260;
  const m = { l: 36, r: 12, t: 24, b: 28 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  const total = Math.max(1, r.totalMs);
  const x = (ms) => m.l + (ms / total) * iw;
  const y = (e) => m.t + (1 - e) * ih;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Estimated energy of each song across the night, with the target arc' });

  for (const v of [0, 0.25, 0.5, 0.75, 1]) {
    svg.append(s('line', { class: v === 0 ? 'axis' : 'grid', x1: m.l, x2: W - m.r, y1: y(v), y2: y(v) }));
  }
  svg.append(s('text', { class: 'tick', x: m.l - 6, y: y(1) + 4, 'text-anchor': 'end' }, 'high'));
  svg.append(s('text', { class: 'tick', x: m.l - 6, y: y(0) + 4, 'text-anchor': 'end' }, 'low'));
  // time ticks (clock)
  const hourMs = 3600000;
  for (let t = 0; t <= total; t += hourMs) {
    svg.append(s('text', { class: 'tick', x: x(t), y: H - 8, 'text-anchor': t === 0 ? 'start' : 'middle' }, clockAt(tune.start, t)));
  }
  // set separators + labels
  r.steps.forEach((st) => {
    if (!st.newPile) return;
    const p = r.piles[st.pile];
    svg.append(s('line', { class: 'sep', x1: x(st.startMs), x2: x(st.startMs), y1: m.t - 6, y2: m.t + ih }));
    svg.append(s('text', { class: 'setlabel', x: x(st.startMs) + 4, y: m.t - 10 }, p ? `S${p.slot + 1}` : 'unsorted'));
  });
  // target arc (scaled to the pile energy range)
  const arc = ARCS[tune.arc];
  if (arc) {
    const es = r.piles.map((p) => p.energy);
    const lo = Math.min(...es);
    const hi = Math.max(...es);
    const sortedEnd = r.steps.filter((st) => st.pile >= 0).at(-1);
    const end = sortedEnd ? sortedEnd.startMs + (r.trackById.get(sortedEnd.id).durationMs ?? 0) : total;
    let d = '';
    for (let i = 0; i <= 60; i++) {
      const t = i / 60;
      d += `${i ? 'L' : 'M'}${x(t * end).toFixed(1)},${y(lo + arc(t) * (hi - lo)).toFixed(1)}`;
    }
    svg.append(s('path', { class: 'target', d }));
  }
  // energy line (track midpoints)
  const pts = r.steps.map((st) => [x(st.startMs + (r.trackById.get(st.id).durationMs ?? 0) / 2), y(st.energy)]);
  const line = pts.map(([px, py], i) => `${i ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`).join('');
  svg.append(s('path', { class: 'area', d: `${line}L${pts.at(-1)[0]},${y(0)}L${pts[0][0]},${y(0)}Z` }));
  svg.append(s('path', { class: 'line', d: line }));

  // hover layer
  const cross = s('line', { class: 'cross', y1: m.t, y2: m.t + ih, visibility: 'hidden' });
  const dot = s('circle', { class: 'dot', r: 5, visibility: 'hidden' });
  const hit = s('rect', { x: m.l, y: 0, width: iw, height: H, fill: 'transparent' });
  svg.append(cross, dot, hit);
  const tip = h('div', { class: 'tooltip', hidden: true });
  const legend = h('div', { class: 'legend' }, h('span', {}, h('i'), 'Estimated energy per song'), arc ? h('span', {}, h('i', { class: 'dash' }), 'Target arc') : null);
  root.append(legend, svg, tip);
  const onMove = (ev) => {
    const rect = svg.getBoundingClientRect();
    const px = ((ev.clientX - rect.left) / rect.width) * W;
    let best = 0;
    for (let i = 1; i < pts.length; i++) if (Math.abs(pts[i][0] - px) < Math.abs(pts[best][0] - px)) best = i;
    const [bx, by] = pts[best];
    cross.setAttribute('x1', bx); cross.setAttribute('x2', bx); cross.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', bx); dot.setAttribute('cy', by); dot.setAttribute('visibility', 'visible');
    const st = r.steps[best];
    const t = r.trackById.get(st.id);
    const p = r.piles[st.pile];
    tip.replaceChildren(h('b', {}, `${t.artists[0]} — ${t.name}`), h('span', {}, `${clockAt(tune.start, st.startMs)} · ${p ? `Set ${p.slot + 1}: ${p.name}` : 'unsorted'} · energy ${st.energy.toFixed(2)}`));
    tip.hidden = false;
    tip.style.left = `${(bx / W) * rect.width}px`;
    tip.style.top = `${(by / H) * rect.height}px`;
  };
  hit.addEventListener('pointermove', onMove);
  hit.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); });
}

function renderSets(r) {
  const cards = r.pileOrder.map((pi) => {
    const p = r.piles[pi];
    const first = r.steps.find((st) => st.pile === pi);
    const sw = h('span', { class: 'swatch' });
    sw.style.background = setColor(p.slot);
    const meter = h('div', { class: 'meter', title: `energy ${p.energy.toFixed(2)}` }, h('div'));
    meter.firstChild.style.width = `${Math.round(p.energy * 100)}%`;
    return h('div', { class: 'set' },
      h('h4', {}, sw, `Set ${p.slot + 1} · ${p.name}`),
      h('div', { class: 'when' }, `${first ? clockAt(tune.start, first.startMs) : ''} · ${p.trackIds.length} songs · ${fmtDur(p.durationMs)}${p.bpm ? ` · ~${Math.round(p.bpm)} BPM` : ''}`),
      meter,
      h('div', {}, p.topTags.slice(0, 5).map((t) => h('span', { class: 'chip' }, t))),
      h('div', { class: 'artists' }, p.artists.slice(0, 6).join(', ') + (p.artists.length > 6 ? ` +${p.artists.length - 6}` : '')),
    );
  });
  $('#sets').replaceChildren(...cards);
}

function renderWarnings(r) {
  const items = [];
  const names = (ids) => ids.map((id) => { const t = r.trackById.get(id) ?? state.items.find((i) => i.id === id); return `${t.artists[0] ?? '?'} — ${t.name}`; });
  const listItem = (summary, list) => h('li', {}, h('details', {}, h('summary', {}, summary), h('ul', {}, list.map((n) => h('li', {}, n)))));
  if (r.orphans.length) items.push(listItem(`${r.orphans.length} song(s) couldn't be connected to anything (unknown to ListenBrainz/MusicBrainz) — placed at the end, in their original order.`, names(r.orphans)));
  if (r.duplicates.length) items.push(listItem(`${r.duplicates.length} duplicate(s) skipped (kept the first version).`, r.duplicates.map((d) => `${d.item.artists[0]} — ${d.item.name}`)));
  if (r.local.length) items.push(listItem(`${r.local.length} local file(s) / unsupported item(s) can't be placed by apps — left out of copies, moved to the end in place.`, r.local.map((t) => `${t.artists[0] ?? ''} — ${t.name}`)));
  if (r.backToBack.length) items.push(h('li', {}, `${r.backToBack.length} unavoidable back-to-back artist(s) (a set is dominated by one artist).`));
  const failed = state.lfData?.failures?.length ?? 0;
  if (failed) items.push(h('li', {}, `${failed} upstream request(s) failed (network/rate limit). Re-analysing later will retry them; everything else is cached on the server.`));
  const unmatched = state.lfData?.trackMbid ? r.tracks.filter((t) => !state.lfData.trackMbid.has(t.id)) : [];
  if (unmatched.length) items.push(listItem(`${unmatched.length} song(s) not found in MusicBrainz — grouped by tags/artist only.`, unmatched.map((t) => `${t.artists[0] ?? ''} — ${t.name}`)));
  $('#warnings').replaceChildren(...items);
  $('#warnings-card').hidden = !items.length;
}

function renderTable(r) {
  const rows = [];
  let last = null;
  r.steps.forEach((st, i) => {
    const t = r.trackById.get(st.id);
    const p = r.piles[st.pile];
    if (st.pile !== last) {
      rows.push(h('tr', { class: 'setrow' }, h('td', { colspan: 5 }, p ? `Set ${p.slot + 1} — ${p.name} · ${clockAt(tune.start, st.startMs)}` : 'Unsorted — no similarity data')));
      last = st.pile;
    }
    const bars = st.transition == null ? '' : h('span', { class: 'flow', title: `similarity to previous: ${st.transition.toFixed(2)}` },
      [0.15, 0.4, 0.7].map((th) => h('i', { class: st.transition >= th ? 'on' : '' })));
    const sw = h('span', { class: 'swatch' });
    sw.style.background = setColor(p?.slot);
    rows.push(h('tr', {},
      h('td', { class: 'n' }, i + 1),
      h('td', { class: 't' }, clockAt(tune.start, st.startMs)),
      h('td', {}, t.name, st.bridge ? h('span', { class: 'badge', title: 'Chosen to ease the transition from the previous set' }, 'bridge') : null, h('span', { class: 'artist' }, t.artists.join(', '))),
      h('td', {}, h('span', { class: 'row' }, sw, p ? `S${p.slot + 1}` : '—')),
      h('td', {}, bars),
    ));
  });
  $('#seq tbody').replaceChildren(...rows);
}

// ------------------------------------------------------------------ tuning
function syncTuneForm() {
  const f = $('#form-tune');
  f.arc.value = tune.arc;
  f.intra.value = tune.intra;
  f.start.value = tune.start;
  f.maxPileMinutes.value = tune.maxPileMinutes;
  f.minWeight.value = tune.minWeight;
  f.maxPileFrac.value = tune.maxPileFrac;
  f.dedupe.value = tune.dedupe;
  f.bpm.checked = tune.useBpm;
  f.o_minutes.value = tune.maxPileMinutes ? `${tune.maxPileMinutes} min` : 'off';
  f.o_minWeight.value = Number(tune.minWeight).toFixed(2);
  f.o_frac.value = `${Math.round(tune.maxPileFrac * 100)}%`;
}

let tuneTimer;
async function onTune(ev) {
  const f = $('#form-tune');
  tune.arc = f.arc.value;
  tune.intra = f.intra.value;
  tune.start = f.start.value || '21:00';
  tune.maxPileMinutes = Number(f.maxPileMinutes.value);
  tune.minWeight = Number(f.minWeight.value);
  tune.maxPileFrac = Number(f.maxPileFrac.value);
  tune.dedupe = f.dedupe.value;
  if (ev?.target === f.bpm) {
    if (f.bpm.checked && !state.demo && !state.bpm) {
      if (!serverConfig.tempo) {
        f.bpm.checked = false;
        toast('Tempo lookup is disabled on this server.');
        return;
      }
      await fetchBpm();
    }
    tune.useBpm = f.bpm.checked && !!state.bpm;
  }
  if (tune.intra === 'bpm' && !tune.useBpm) toast('“By tempo” needs BPM data — tick “Fetch BPM”. Falling back to release date for songs without BPM.');
  syncTuneForm();
  clearTimeout(tuneTimer);
  tuneTimer = setTimeout(() => state.items && recompute(), 120);
}

async function fetchBpm() {
  const tracks = state.tracks ?? state.result.tracks;
  try {
    const data = await fetchSimilarity(tracks, { bpm: true });
    state.bpm = data.bpm ?? new Map();
    toast(`Found a BPM for ${state.bpm.size}/${tracks.length} songs.`);
  } catch (e) {
    toast(e.message, { error: true });
  } finally {
    $('#step-progress').hidden = true;
  }
}

// ------------------------------------------------------------------ saving
async function save(kind, btn) {
  const r = state.result;
  const out = $('#save-result');
  busy(btn, true);
  try {
    if (kind === 'copy') {
      const pl = await applyCopy(spotify, r, state.playlist.name);
      out.replaceChildren('Created ', h('a', { href: pl.external_urls?.spotify ?? `https://open.spotify.com/playlist/${pl.id}`, target: '_blank', rel: 'noopener' }, pl.name ?? 'the new playlist'), '.');
    } else if (kind === 'sets') {
      const created = await applySets(spotify, r, state.playlist.name, { onProgress: (d, t) => { out.textContent = `Creating set playlists… ${d}/${t}`; } });
      out.textContent = `Created ${created.length} playlists (one per set) in your library.`;
    } else if (kind === 'inplace') {
      const res = await applyInPlace(spotify, state.playlist.id, state.items, r, { onProgress: (d, t) => { out.textContent = `Moving songs… ${d}/${t}`; } });
      out.textContent = `Done: “${state.playlist.name}” reordered with ${res.moves} move(s).`;
    }
    toast('Saved to Spotify ✔');
  } catch (e) {
    out.textContent = '';
    toast(e.message, { error: true, ms: 12000 });
  } finally {
    busy(btn, false);
  }
}

// ------------------------------------------------------------------ settings
function openSettings() {
  const f = $('#form-settings');
  f.clientId.value = settings.clientId ?? '';
  f.clientId.placeholder = serverConfig.spotifyClientId ? `server default: ${serverConfig.spotifyClientId.slice(0, 6)}…` : '32 hex characters';
  $('#redirect-uri').textContent = defaultRedirectUri();
  $('#dlg-settings').showModal();
}

function onSettingsClose() {
  if ($('#dlg-settings').returnValue !== 'save') return;
  const f = $('#form-settings');
  const before = clientId();
  settings.clientId = f.clientId.value.trim();
  const changedClient = clientId() !== before;
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  if (changedClient) { spotify.logout(); spotify = makeSpotify(); state.me = null; }
  renderConnect();
  toast('Settings saved.');
}

// ------------------------------------------------------------------ boot
async function boot() {
  serverConfig = await getConfig();
  if (serverConfig.repoUrl) $('#repo-link').href = serverConfig.repoUrl;
  spotify = makeSpotify();
  try {
    if (await spotify.handleRedirect()) toast('Spotify connected.');
  } catch (e) {
    toast(e.message, { error: true, ms: 9000 });
  }
  $('#btn-login').addEventListener('click', async () => {
    if (!clientId()) { toast('Add your Spotify Client ID in Settings first.'); openSettings(); return; }
    try { await spotify.login(); } catch (e) { toast(e.message, { error: true }); }
  });
  $('#btn-logout').addEventListener('click', () => { spotify.logout(); state.me = null; playlistsLoaded = false; renderConnect(); });
  $('#btn-demo').addEventListener('click', startDemo);
  $('#btn-settings').addEventListener('click', openSettings);
  $('#btn-help').addEventListener('click', () => $('#dlg-help').showModal());
  $('#dlg-settings').addEventListener('close', onSettingsClose);
  $('#btn-copy-redirect').addEventListener('click', () => navigator.clipboard?.writeText(defaultRedirectUri()).then(() => toast('Redirect URI copied.')));
  $('#form-playlist').addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (!spotify.loggedIn) { toast('Connect Spotify first.'); return; }
    const id = parsePlaylistId($('#in-playlist').value);
    if (!id) { toast('That doesn’t look like a Spotify playlist link.', { error: true }); return; }
    startAnalysis(id);
  });
  $('#btn-cancel').addEventListener('click', () => { state.abort?.abort(); $('#step-progress').hidden = true; });
  $('#form-tune').addEventListener('input', onTune);
  $('#form-tune').addEventListener('submit', (ev) => ev.preventDefault());
  $('#btn-csv').addEventListener('click', () => {
    const blob = new Blob([toCSV(state.result)], { type: 'text/csv' });
    const a = h('a', { href: URL.createObjectURL(blob), download: `${state.playlist.name.replace(/[^\p{L}\p{N} _-]+/gu, '')} - flow.csv` });
    a.click();
    URL.revokeObjectURL(a.href);
  });
  $('#btn-snapshot').addEventListener('click', () => {
    const json = JSON.stringify(toSnapshot({ playlist: state.playlist, items: state.items, lfData: state.lfData, bpm: state.bpm }));
    const a = h('a', { href: URL.createObjectURL(new Blob([json], { type: 'application/json' })), download: 'playlist-flow-snapshot.json' });
    a.click();
    URL.revokeObjectURL(a.href);
  });
  $('#btn-copytext').addEventListener('click', () => navigator.clipboard?.writeText(toText(state.result, tune.start)).then(() => toast('Running order copied.')));
  $('#btn-copy').addEventListener('click', (ev) => save('copy', ev.currentTarget));
  $('#btn-sets').addEventListener('click', (ev) => save('sets', ev.currentTarget));
  $('#btn-inplace').addEventListener('click', () => {
    $('#confirm-name').textContent = state.playlist.name;
    $('#confirm-check').checked = false;
    $('#dlg-confirm').showModal();
  });
  $('#dlg-confirm').addEventListener('close', () => {
    if ($('#dlg-confirm').returnValue === 'ok' && $('#confirm-check').checked) save('inplace', $('#btn-inplace'));
  });
  syncTuneForm();
  await renderConnect();
}

boot();
