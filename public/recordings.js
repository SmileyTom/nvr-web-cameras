// Archive: loads one day from both sources once – the NVR (cameras-archive, /archive) and UniFi Protect
// via Home Assistant (cameras-unifi, /unifi-live) – filters in the browser and plays clips.
// All times are real Unix seconds. NVR clips start at the keyframe before the requested second;
// /archive/api/clip tells where exactly.
import {Timeline} from './timeline.js';
import {setStream, clearStream} from './stream.js';

const cfg = window.CAMERAS_CONFIG;
const NVR_API = '/archive';
const UNIFI_API = '/unifi-live';
const PART_SECONDS = {nvr: 900, unifi: 60};   // longer recordings play in parts
const REFRESH_MS = 60_000;
const SPEEDS = [0.25, 0.5, 1, 2, 4];
const DOWNLOAD_SECONDS = {nvr: 900, unifi: 120};   // the longest clip each service hands out at once
// several cameras at once: each service plays at most two clips at a time (a third one would replace the oldest)
const SYNC_LIMIT = {nvr: 2, unifi: 2};
const SYNC_HOLD_MS = 30_000;   // the picture waits at most this long for a camera that is not loaded yet
const JOIN_AHEAD = 10;         // s; a camera joining later starts a little ahead, so it does not have to catch up
// A paused video stops loading (and the browser may request it again later, which restarts the clip on the
// server), so waiting pictures keep running at the slowest rate instead of pausing.
const CRAWL = 0.0625;
// filter chips; an item matches when one of its kinds is switched on
const KINDS = [
  {id: 'motion', name: 'Bewegung'},
  {id: 'person', name: 'Person'},
  {id: 'vehicle', name: 'Fahrzeug'},
  {id: 'animal', name: 'Tier'},
  {id: 'alarm', name: 'Alarm', long: 'Alarm, Klingel, Geräusch'},
  {id: 'continuous', name: 'Dauer', long: 'Daueraufnahme'},
];
const KIND_NAMES = {motion: 'Bewegung', person: 'Person', vehicle: 'Fahrzeug', animal: 'Tier', alarm: 'Alarm', continuous: 'Daueraufnahme'};
const KIND_ORDER = ['person', 'vehicle', 'animal', 'alarm', 'motion', 'continuous'];   // the first one found colours the dot
const NVR_KINDS = {1: 'continuous', 2: 'motion', 4: 'alarm', 8: 'alarm'};
// KI-Nachtanalyse (archive/analysis.mjs): Einordnung je NVR-Clip -> Filterart
const AI_KINDS = {Vogel: 'animal', Tier: 'animal', Person: 'person', Fahrzeug: 'vehicle'};
const UNIFI_KINDS = {person: 'person', face: 'person', vehicle: 'vehicle', licensePlate: 'vehicle', animal: 'animal',
  package: 'alarm', ring: 'alarm', audio: 'alarm', motion: 'motion'};

// cameras in the order of the live switches
const allCameras = new Map();
for (const cam of cfg.nvr?.cameras || []) allCameras.set(`nvr:${cam.channel}`, cam);
for (const cam of cfg.unifi || []) allCameras.set(`unifi:${cam.key}`, cam);
const cameraRefs = [...new Set([...(cfg.order || []), ...allCameras.keys()])].filter(ref => allCameras.has(ref));
const hasUnifi = cameraRefs.some(ref => ref.startsWith('unifi:'));

const $ = selector => document.querySelector(selector);
const dayInput = $('#day');
const stage = $('#stage');
const video = $('#record-video');
const list = $('#archive-items');
const listStatus = $('#archive-status');
const stageStatus = $('#stage-status');
const progress = $('#stage-progress');
const archive = $('#archive');
const gallery = $('#gallery');
const tip = $('#timeline-tip');

const prefs = loadPrefs();
const state = {
  day: '',
  items: [],            // whole day, newest first
  filtered: [],
  current: null,
  loadedDay: '',
  problems: [],
  serial: 0,
  cameras: new Set(prefs.cameraRefs ?? cameraRefs),
  kinds: new Set(prefs.kinds ?? ['motion', 'person', 'vehicle', 'animal', 'alarm']),
  auto: prefs.auto ?? true,
  speed: SPEEDS.includes(prefs.speed) ? prefs.speed : 1,
  view: prefs.view === 'gallery' ? 'gallery' : 'timeline',
  sync: prefs.sync === true && !('tablet' in document.documentElement.dataset),   // all selected cameras at once
  syncHold: false,      // the shared clock waits for a camera
  group: {clock: null, last: 0},   // shared clock (real seconds) while several cameras play
  bars: [],             // what the timeline shows
  bands: [],            // nest box occupancy from the night analysis: [{lane, start, end}]
  clip: null,           // {id, from, end, first (real start in s once known), fresh, retries}
  range: [0, 1],        // real seconds covered by the progress bar
};
let idleTimer;
let statusTimer;

// ---------- helpers ----------
function loadPrefs() {
  try { return JSON.parse(localStorage.getItem('cameras.archive.v2') || '{}'); } catch { return {}; }
}
function savePrefs() {
  try {
    localStorage.setItem('cameras.archive.v2', JSON.stringify({
      cameraRefs: [...state.cameras], kinds: [...state.kinds], auto: state.auto, speed: state.speed, view: state.view, sync: state.sync,
    }));
  } catch { /* private mode – preferences are optional */ }
}
function isoDay(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function today() { return isoDay(new Date()); }
function dayBounds(day) {
  const [y, m, d] = day.split('-').map(Number);
  return [new Date(y, m - 1, d).getTime() / 1000, new Date(y, m - 1, d + 1).getTime() / 1000];
}
function shiftDay(day, delta) {
  const [y, m, d] = day.split('-').map(Number);
  return isoDay(new Date(y, m - 1, d + delta));
}
function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}
function timeOf(seconds) {
  return new Date(seconds * 1000).toLocaleTimeString('de-DE', {hour: '2-digit', minute: '2-digit', second: '2-digit'});
}
function dateOf(seconds) {
  return new Date(seconds * 1000).toLocaleDateString('de-DE', {weekday: 'short', day: '2-digit', month: '2-digit'});
}
function camera(item) { return allCameras.get(item.camera); }
function cameraName(item) { return camera(item)?.name || item.camera; }
function kindLabel(item) { return item.label || item.kinds.map(kind => KIND_NAMES[kind]).join(', '); }
function flash(message, ms = 2500) {
  stageStatus.textContent = message; stageStatus.hidden = false;
  clearTimeout(statusTimer);
  if (ms) statusTimer = setTimeout(() => { stageStatus.hidden = true; }, ms);
}

// ---------- filter chips ----------
function chip(label, pressed, onClick, extra = {}) {
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'chip';
  button.setAttribute('aria-pressed', String(pressed));
  if (extra.kind) button.dataset.kind = extra.kind;
  if (extra.icon) { const icon = document.createElement('span'); icon.className = 'chip-icon'; icon.textContent = extra.icon; button.append(icon); }
  if (extra.dot) { const dot = document.createElement('span'); dot.className = 'type-dot'; button.append(dot); }
  const text = document.createElement('span'); text.textContent = label; button.append(text);
  if (extra.title) button.title = extra.title;
  button.addEventListener('click', () => { onClick(); button.setAttribute('aria-pressed', String(extra.isOn())); });
  return button;
}
function toggleIn(set, value) {
  set.has(value) ? set.delete(value) : set.add(value);
  savePrefs(); applyFilter();
}
function buildChips() {
  const camerasBox = $('#archive-cameras');
  for (const ref of cameraRefs) {
    const cam = allCameras.get(ref);
    const button = chip(cam.name, state.cameras.has(ref), () => toggleIn(state.cameras, ref),
      {icon: cam.icon, title: cam.archiveName || cam.name, isOn: () => state.cameras.has(ref)});
    button.dataset.camera = ref;
    camerasBox.append(button);
  }
  const kindsBox = $('#archive-types');
  for (const kind of KINDS) {
    if (!hasUnifi && ['person', 'vehicle', 'animal'].includes(kind.id)) continue;
    kindsBox.append(chip(kind.name, state.kinds.has(kind.id), () => toggleIn(state.kinds, kind.id),
      {dot: true, kind: kind.id, title: kind.long || kind.name, isOn: () => state.kinds.has(kind.id)}));
  }
}

// ---------- loading ----------
function primaryKind(kinds) { return KIND_ORDER.find(kind => kinds.includes(kind)) || 'motion'; }

async function fetchJson(url) {
  const response = await fetch(url, {cache: 'no-store'});
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Error(data.error || `HTTP ${response.status}`);
  return data;
}
// The night analysis of the nights that touch this day: the one ending this morning and the one starting
// this evening. Optional – without it the archive works as before.
async function loadAnalysis(day) {
  const clips = new Map(), bands = [];
  const results = await Promise.allSettled([day, shiftDay(day, 1)].map(date =>
    fetchJson(`${NVR_API}/api/analysis?${new URLSearchParams({date})}`)));
  for (const result of results) {
    if (result.status !== 'fulfilled') continue;
    for (const clip of result.value.clips || []) clips.set(`${clip.ch}-${clip.s}`, clip);
    const windowEnd = result.value.fenster_vogelhaus?.[1] ?? null;
    for (const box of Object.values(result.value.kameras || {})) {
      if (box.typ === 'vogelhaus' && box.kanal != null) bands.push(...nestBands(box, windowEnd));
    }
  }
  return {clips, bands};
}
// Nest box occupancy only from checked states: solid up to the last confirmation; if the departure was not
// determined, hatched from there to the end of the observation window (or now). Findings (e.g. a marten) as markers.
function nestBands(box, windowEnd) {
  const lane = `nvr:${box.kanal}`, title = box.art || 'Vogel', now = Date.now() / 1000;
  const periods = box.perioden   // older results: one period from einflug/ausflug
    || (box.belegt && box.einflug ? [{von: box.einflug, bis: box.ausflug, letzte: box.ausflug || box.einflug}] : []);
  const bands = [];
  for (const p of periods) {
    const solidEnd = p.bis ?? p.letzte ?? p.von;
    const notes = [p.von_unsicher ? `Einflug spätestens ${timeOf(p.von)}` : '', p.bis_unsicher ? `Ausflug spätestens ${timeOf(p.bis)}` : ''].filter(Boolean);
    bands.push({lane, start: p.von, end: Math.max(solidEnd, p.von + 60), title: [title, ...notes].join(', ')});
    if (p.bis == null) {
      const end = Math.min(now, windowEnd ?? now);
      if (end > solidEnd) bands.push({lane, start: solidEnd, end, unsicher: true, title: `${title}, zuletzt bestätigt ${timeOf(solidEnd)}`});
    }
  }
  for (const b of box.befunde || []) {
    bands.push({lane, start: b.zeit, end: b.zeit, befund: true,
      title: b.typ !== 'fremdes_tier' ? '⚠️ Kasten nachts leer' : (b.bestaetigt === false || b.bestaetigt === null)
        ? `⚠️ unbestätigt: ${b.objekt || 'fremdes Tier'}? am Kasten (Gegenprüfung: ${b.gegenpruefung || 'nicht möglich'})`
        : `⚠️ ${b.objekt || 'fremdes Tier'} am Kasten`});
  }
  return bands;
}
async function loadNvr(day) {
  if (!cfg.nvr?.cameras?.length) return {items: [], bands: []};
  const [data, analysis] = await Promise.all([
    fetchJson(`${NVR_API}/api/day?${new URLSearchParams({date: day})}`),
    loadAnalysis(day).catch(() => ({clips: new Map(), bands: []})),
  ]);
  const items = data.items.map(item => {
    const ai = item.type !== 1 ? analysis.clips.get(`${item.channel}-${item.start}`) : null;
    const base = NVR_KINDS[item.type] || 'motion';
    const kinds = [ai && AI_KINDS[ai.k] && base === 'motion' ? AI_KINDS[ai.k] : base];
    return {
      ...item, source: 'nvr', id: `nvr-${item.channel}-${item.start}-${item.type}`, kinds, kind: kinds[0], ai,
      label: ai ? `${KIND_NAMES[kinds[0]]} · KI: ${ai.t || ai.k}${ai.lang ? ' · ⚠️ auffällig lang' : ai.besonders ? ' · ⚠️' : ''}` : undefined,
      thumbUrl: item.thumb ? `${NVR_API}/thumb?${new URLSearchParams({channel: item.channel, start: item.start, end: item.end, type: item.type})}` : '',
    };
  });
  return {items, bands: analysis.bands};
}
async function loadUnifi(day) {
  if (!hasUnifi) return [];
  const data = await fetchJson(`${UNIFI_API}/api/day?${new URLSearchParams({date: day})}`);
  return data.items.map(item => {
    const kinds = [...new Set(item.kinds.map(kind => UNIFI_KINDS[kind] || 'motion'))];
    return {
      ...item, source: 'unifi', id: `unifi-${item.event}`, key: item.camera.slice(6), kinds, kind: primaryKind(kinds),
      label: kinds.map(kind => KIND_NAMES[kind]).join(', '),
      thumbUrl: `${UNIFI_API}/thumb?${new URLSearchParams({event: item.event})}`,
    };
  });
}

async function loadDay(day, {force = false, quiet = false} = {}) {
  state.day = day;
  dayInput.value = day;
  $('#day-next').disabled = day >= today();
  if (!force && state.loadedDay === day) return;
  const serial = ++state.serial;
  if (!quiet) { listStatus.textContent = 'Lade Aufzeichnungen …'; list.classList.add('loading'); }
  const results = await Promise.allSettled([loadNvr(day), loadUnifi(day)]);
  if (serial !== state.serial) return;
  list.classList.remove('loading');
  const [nvr, unifi] = results;
  if (nvr.status === 'rejected' && unifi.status === 'rejected') {
    if (quiet) return;
    state.items = []; state.loadedDay = ''; state.problems = [];
    list.replaceChildren();
    listStatus.textContent = `Archiv nicht erreichbar: ${nvr.reason?.message || ''}`;
    return;
  }
  state.problems = [
    nvr.status === 'rejected' ? `NVR: ${nvr.reason?.message}` : '',
    unifi.status === 'rejected' ? `UniFi: ${unifi.reason?.message}` : '',
  ].filter(Boolean);
  state.items = [...(nvr.value?.items || []), ...(unifi.value || [])].sort((a, b) => b.start - a.start);
  state.bands = nvr.value?.bands || [];
  state.loadedDay = day;
  if (state.current) state.current = state.items.find(item => item.id === state.current.id) || state.current;
  applyFilter();
}
// Today keeps growing and preview images appear over time.
setInterval(() => {
  if (document.documentElement.dataset.mode === 'archive' && !document.hidden && state.day === today()) {
    loadDay(state.day, {force: true, quiet: true});
  }
}, REFRESH_MS);

// ---------- list ----------
function applyFilter() {
  state.filtered = state.items.filter(item => state.cameras.has(item.camera) && item.kinds.some(kind => state.kinds.has(kind)));
  renderList();
  updateTimeline();
  if (state.view === 'gallery') renderGallery();
  if (state.sync && state.current) manageCompanions(false);
}

// ---------- timeline ----------
const timeline = new Timeline($('#timeline'), {onPick: pickMoment, onHover: hoverMoment});

function updateTimeline() {
  const [start, end] = dayBounds(state.day);
  timeline.setDay(start, end, state.day === today() ? Date.now() / 1000 : null);
  const lanes = cameraRefs.filter(ref => state.cameras.has(ref)).map(ref => ({ref, icon: allCameras.get(ref).icon, name: allCameras.get(ref).name}));
  // continuous recordings are always shown (grey): they tell where there is something to watch
  state.bars = state.items
    .filter(item => state.cameras.has(item.camera) && (item.kind === 'continuous' || item.kinds.some(kind => state.kinds.has(kind))))
    .map(item => ({lane: item.camera, start: item.start, end: item.end, kind: item.kind, coverage: item.kind === 'continuous', mark: !!(item.ai?.lang || item.ai?.besonders), item}));
  timeline.setData(lanes, state.bars, state.bands.filter(band => state.cameras.has(band.lane)));
}
setInterval(() => { if (state.day === today()) timeline.setDay(...dayBounds(state.day), Date.now() / 1000); }, 30_000);

// the recording at a moment in one lane: an event if there is one, else a continuous recording
function barAt(time, lane) {
  const covering = state.bars.filter(bar => bar.lane === lane && bar.start <= time && bar.end >= time);
  return covering.find(bar => !bar.coverage) || covering[0] || null;
}

function pickMoment({time, lane}) {
  if (!lane) return;
  const hit = barAt(time, lane);
  if (hit) { play(hit.item, time); return; }
  // nothing recorded there: take the next recording of that camera (or the last one before)
  const own = state.bars.filter(bar => bar.lane === lane);
  const next = own.filter(bar => bar.start > time).sort((a, b) => a.start - b.start)[0]
    || own.filter(bar => bar.end < time).sort((a, b) => b.end - a.end)[0];
  if (next) play(next.item);
  else flash(`Keine Aufnahme von ${allCameras.get(lane)?.name || lane} an diesem Tag`);
}

function hoverMoment(point) {
  if (!point || !point.lane) { tip.hidden = true; return; }
  const hit = barAt(point.time, point.lane);
  const cam = allCameras.get(point.lane);
  const parts = [`${cam?.icon ?? ''} ${cam?.name ?? ''}`.trim(), timeOf(point.time)];
  if (hit) parts.push(kindLabel(hit.item));
  const own = state.bands.filter(b => b.lane === point.lane);
  const finding = own.find(b => b.befund && Math.abs(b.start - point.time) <= timeline.secondsPerPixel() * 6);
  const band = own.find(b => !b.befund && b.start <= point.time && b.end >= point.time);
  if (finding) parts.push(`${finding.title} ${timeOf(finding.start)}`);
  if (band && !hit) parts.push(band.unsicher ? `🐦 ${band.title}` : `🐦 belegt (${band.title})`);
  tip.replaceChildren();
  if (hit?.item.thumbUrl) { const image = document.createElement('img'); image.src = hit.item.thumbUrl; image.alt = ''; tip.append(image); }
  const text = document.createElement('span'); text.textContent = parts.join(' · '); tip.append(text);
  const width = $('#timeline').clientWidth;
  tip.style.left = `${Math.max(95, Math.min(width - 95, point.x))}px`;
  tip.hidden = false;
}

// ---------- gallery ----------
function renderGallery() {
  const fragment = document.createDocumentFragment();
  let hour = -1;
  for (const [index, item] of state.filtered.entries()) {
    const date = new Date(item.start * 1000);
    if (date.getHours() !== hour) {
      hour = date.getHours();
      const head = document.createElement('h3'); head.className = 'hour';
      head.textContent = `${String(hour).padStart(2, '0')}:00`;
      fragment.append(head);
    }
    const card = document.createElement('button');
    card.type = 'button'; card.className = 'card'; card.dataset.index = index; card.dataset.kind = item.kind;
    card.title = `${kindLabel(item)} · ${camera(item)?.archiveName || cameraName(item)}`;
    const picture = document.createElement('span'); picture.className = 'card-picture';
    picture.textContent = camera(item)?.icon || '▶';
    if (item.thumbUrl) {
      const image = document.createElement('img');
      image.loading = 'lazy'; image.decoding = 'async'; image.alt = ''; image.src = item.thumbUrl;
      image.addEventListener('error', () => image.remove());
      picture.append(image);
    }
    const length = document.createElement('span'); length.className = 'card-length';
    length.textContent = `${item.ai?.lang ? '⚠️ ' : ''}${clock(item.end - item.start)}`;
    picture.append(length);
    const info = document.createElement('span'); info.className = 'card-info';
    const dot = document.createElement('span'); dot.className = 'type-dot';
    const name = document.createElement('span'); name.className = 'card-camera'; name.textContent = cameraName(item);
    const time = document.createElement('time'); time.textContent = timeOf(item.start);
    info.append(dot, name, time);
    card.append(picture, info);
    fragment.append(card);
  }
  if (!state.filtered.length) {
    const empty = document.createElement('p'); empty.className = 'archive-status'; empty.textContent = listStatus.textContent;
    fragment.append(empty);
  }
  gallery.replaceChildren(fragment);
}
gallery.addEventListener('click', event => {
  const card = event.target.closest('.card');
  if (!card) return;
  setView('timeline');
  play(state.filtered[Number(card.dataset.index)]);
});

function setView(view) {
  state.view = view;
  archive.dataset.view = view;
  for (const button of document.querySelectorAll('[data-view]')) {
    if (button.tagName === 'BUTTON') button.setAttribute('aria-pressed', String(button.dataset.view === view));
  }
  if (view === 'gallery') { if (!video.paused) video.pause(); renderGallery(); }
  savePrefs();
}
for (const button of document.querySelectorAll('button[data-view]')) button.addEventListener('click', () => setView(button.dataset.view));

function renderList() {
  const fragment = document.createDocumentFragment();
  let hour = -1;
  for (const [index, item] of state.filtered.entries()) {
    const date = new Date(item.start * 1000);
    if (date.getHours() !== hour) {
      hour = date.getHours();
      const head = document.createElement('h3'); head.className = 'hour';
      head.textContent = `${String(hour).padStart(2, '0')}:00`;
      fragment.append(head);
    }
    const row = document.createElement('button');
    row.type = 'button'; row.className = 'clip'; row.dataset.index = index; row.dataset.kind = item.kind;
    if (state.current?.id === item.id) row.setAttribute('aria-current', 'true');
    const thumb = document.createElement('span'); thumb.className = 'clip-thumb';
    if (item.thumbUrl) {
      const image = document.createElement('img');
      image.loading = 'lazy'; image.decoding = 'async'; image.alt = ''; image.src = item.thumbUrl;
      image.addEventListener('error', () => image.remove());
      thumb.append(image);
    }
    const name = document.createElement('span'); name.className = 'clip-camera';
    const dot = document.createElement('span'); dot.className = 'type-dot';
    name.append(dot, `${camera(item)?.icon ?? ''} ${cameraName(item)}`.trim());
    if (item.ai) {
      const ai = document.createElement('span'); ai.className = 'clip-ai';
      ai.textContent = `${item.ai.lang ? '⚠️ ' : ''}${item.ai.t || item.ai.k}`;
      name.append(ai);
    }
    const time = document.createElement('span'); time.className = 'clip-time'; time.textContent = timeOf(item.start);
    const length = document.createElement('span'); length.className = 'clip-length'; length.textContent = clock(item.end - item.start);
    row.title = `${kindLabel(item)} · ${camera(item)?.archiveName || cameraName(item)}`;
    row.append(thumb, name, time, length);
    fragment.append(row);
  }
  list.replaceChildren(fragment);
  const count = state.filtered.length;
  listStatus.textContent = (!state.items.length ? 'Keine Aufzeichnungen an diesem Tag'
    : count === state.items.length ? `${count} Aufzeichnungen`
    : `${count} von ${state.items.length} Aufzeichnungen`)
    + (state.problems.length ? ` · nicht erreichbar: ${state.problems.join('; ')}` : '');
  updateNavButtons();
}

list.addEventListener('click', event => {
  const row = event.target.closest('.clip');
  if (row) play(state.filtered[Number(row.dataset.index)]);
});

// ---------- player ----------
function currentIndex() { return state.current ? state.filtered.findIndex(item => item.id === state.current.id) : -1; }
function neighbour(direction) {          // direction +1 = later, -1 = earlier
  if (!state.current) return null;
  const index = currentIndex();
  if (index >= 0) return state.filtered[index - direction] || null;
  // current clip is filtered out: pick the closest one in that direction
  const later = state.filtered.filter(item => item.start > state.current.start);
  const earlier = state.filtered.filter(item => item.start < state.current.start);
  return direction > 0 ? later.at(-1) || null : earlier[0] || null;
}
function updateNavButtons() {
  $('#clip-prev').disabled = !neighbour(-1);
  $('#clip-next').disabled = !neighbour(+1);
}
function markCurrent() {
  for (const row of list.querySelectorAll('[aria-current]')) row.removeAttribute('aria-current');
  const index = currentIndex();
  const row = index >= 0 && list.querySelector(`.clip[data-index="${index}"]`);
  if (row) { row.setAttribute('aria-current', 'true'); row.scrollIntoView({block: 'nearest'}); }
}

function clipId() { return Math.random().toString(36).slice(2, 12).padEnd(8, '0'); }
function realNow() {
  if (state.sync && state.group.clock !== null) return state.group.clock;
  return state.clip ? (state.clip.first ?? state.clip.from) + video.currentTime : 0;
}
function rangeLength() { return Math.max(1, state.range[1] - state.range[0]); }

// from: real second to start at (default: start of the recording); keepRange: jump inside the same recording
// continuing: the next part of the same recording (other cameras keep running)
function play(item, from = item?.start, keepRange = false, continuing = false) {
  if (!item) return;
  state.syncHold = false;
  const fresh = !keepRange || state.current?.id !== item.id;
  state.current = item;
  if (fresh) state.range = [item.start, item.end];
  from = Math.max(item.start, Math.min(Math.floor(from), item.end - 1));
  const end = Math.min(item.end, from + PART_SECONDS[item.source]);
  // UniFi clips start exactly where asked, NVR clips at the keyframe before (learned later)
  state.clip = {id: clipId(), from, end, first: item.source === 'unifi' ? from : null, fresh, retries: 0};
  stage.dataset.state = 'loading';
  stage.dataset.kind = item.kind;
  $('#stage-title').textContent = cameraName(item);
  $('#main-label').textContent = `${camera(item)?.icon ?? ''} ${cameraName(item)}`.trim();
  $('#stage-buffer').style.width = '0%';
  flash('Lade Aufzeichnung …', 0);
  // UniFi preview images are crops of the detected object, so they only make sense in the list
  video.poster = fresh && item.source === 'nvr' && item.thumbUrl ? item.thumbUrl : '';
  if (!continuing) { dropAllCompanions(); state.group = {clock: null, last: 0}; }
  startStream();
  if (state.sync) manageCompanions(!continuing);
  updateClock();
  if (fresh) timeline.reveal(from);
  markCurrent();
  updateNavButtons();
  wake();
}

function streamUrl(item, from, end, id) {
  return item.source === 'unifi'
    ? `${UNIFI_API}/play?${new URLSearchParams({camera: item.key, start: from, end})}`
    : `${NVR_API}/play?${new URLSearchParams({channel: item.channel, start: from, end, type: item.type, id})}`;
}
function startStream() {
  const {id, from, end} = state.clip;
  setStream(video, streamUrl(state.current, from, end, id));
  video.defaultPlaybackRate = video.playbackRate = state.speed;
  video.play().catch(() => { if (video.paused && stage.dataset.state === 'loading') flash('Zum Starten auf ▶ tippen', 0); });
}

// real second at which an NVR clip really starts (the keyframe before the requested one)
async function clipStart(id) {
  try {
    const response = await fetch(`${NVR_API}/api/clip?id=${id}`, {cache: 'no-store'});
    if (!response.ok) return null;
    return (await response.json()).first / 1000;
  } catch { return null; }
}
async function learnClipStart() {
  const clip = state.clip;
  if (!clip || clip.first !== null) return;
  {
    const first = await clipStart(clip.id);
    if (first === null || state.clip !== clip) return;
    clip.first = first;
    // when a recording is opened, its lead-in (up to the previous keyframe) belongs to the bar
    if (clip.fresh) state.range[0] = Math.min(state.range[0], clip.first);
    updateClock();
  }
}

function updateClock() {
  const item = state.current;
  if (!item || !state.clip) return;
  const now = realNow();
  $('#stage-time').textContent = `${dateOf(now)} · ${timeOf(now)} · ${kindLabel(item)}`;
  $('#stage-played').style.width = `${Math.max(0, Math.min(100, (now - state.range[0]) / rangeLength() * 100))}%`;
  $('#stage-clock').textContent = `${clock(now - state.range[0])} / ${clock(rangeLength())}`;
  timeline.setPlayhead(now, !video.paused);
}

function stopVideo() {
  dropAllCompanions();
  state.syncHold = false;
  clearStream(video);
  if (state.current) stage.dataset.state = 'stopped';
}

function togglePlay() {
  if (!state.current) { play(state.filtered[0]); return; }
  if (!video.getAttribute('src')) { play(state.current, realNow() || state.current.start, true); return; }
  if (state.syncHold) {
    state.syncHold = false; video.pause();
    stage.dataset.state = 'paused'; stageStatus.hidden = true; return;
  }
  video.paused ? video.play().catch(() => {}) : video.pause();
}

video.addEventListener('loadeddata', learnClipStart);
video.addEventListener('playing', () => { stage.dataset.state = 'playing'; stageStatus.hidden = true; learnClipStart(); wake(); });
video.addEventListener('pause', () => { if (stage.dataset.state === 'playing') stage.dataset.state = 'paused'; wake(); });
video.addEventListener('waiting', () => flash('Lade Videodaten …', 0));
video.addEventListener('error', () => {
  if (!video.getAttribute('src')) return;
  // a replaced playback may not be released yet on the server: try again a few times
  if (state.clip && state.clip.retries < 3 && video.currentTime === 0) {
    const clip = state.clip;
    clip.retries++;
    setTimeout(() => { if (state.clip === clip) startStream(); }, 1000 * clip.retries);
    return;
  }
  stage.dataset.state = 'stopped';
  flash('Wiedergabe fehlgeschlagen. Nochmal mit ▶ versuchen.', 0);
});
video.addEventListener('ended', () => {
  stage.dataset.state = 'stopped';
  const {current, clip} = state;
  if (current && clip && clip.end < current.end - 1) { play(current, clip.end, true, true); return; }   // next part of a long recording
  const next = state.auto && neighbour(+1);
  if (next) play(next); else flash('Ende der Aufzeichnung', 0);
});
video.addEventListener('timeupdate', updateClock);
video.addEventListener('progress', () => {
  if (!state.clip || !video.buffered.length) return;
  const loaded = (state.clip.first ?? state.clip.from) + video.buffered.end(video.buffered.length - 1);
  $('#stage-buffer').style.width = `${Math.max(0, Math.min(100, (loaded - state.range[0]) / rangeLength() * 100))}%`;
});
const videos = $('#stage-videos');
videos.addEventListener('click', () => { if (stage.hasAttribute('data-idle')) wake(); else togglePlay(); });
videos.addEventListener('dblclick', () => toggleFullscreen());

// Jump anywhere: inside the loaded part directly, otherwise the clip starts again near that second.
function seekTo(target) {
  if (!state.current) return;
  target = Math.max(state.range[0], Math.min(target, state.current.end - 1));
  const clip = state.clip;
  if (clip?.first != null && video.getAttribute('src')) {
    const local = target - clip.first;
    for (let i = 0; i < video.buffered.length; i++) {
      if (local >= video.buffered.start(i) && local <= video.buffered.end(i)) {
        if (state.sync && state.group.clock !== null) state.group.clock = target;
        video.currentTime = local; return;
      }
    }
  }
  play(state.current, target, true);
}
progress.addEventListener('click', event => {
  const rect = progress.getBoundingClientRect();
  seekTo(state.range[0] + Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) * rangeLength());
});

$('#clip-play').addEventListener('click', togglePlay);
$('#clip-prev').addEventListener('click', () => play(neighbour(-1)));
$('#clip-next').addEventListener('click', () => play(neighbour(+1)));
const speedButton = $('#clip-speed');
const autoButton = $('#clip-auto');
const syncButton = $('#clip-sync');
function syncButtons() {
  speedButton.textContent = speedText(state.speed);
  autoButton.setAttribute('aria-pressed', String(state.auto));
  syncButton.setAttribute('aria-pressed', String(state.sync));
}
const speedMenu = $('#speed-menu');
const speedText = speed => `${String(speed).replace('.', ',')}×`;
function setSpeed(speed) {
  state.speed = speed;
  video.defaultPlaybackRate = video.playbackRate = speed;
  savePrefs(); syncButtons();
  flash(`Geschwindigkeit ${speedText(speed)}`, 1200);
}
function stepSpeed(direction) {
  const next = SPEEDS[SPEEDS.indexOf(state.speed) + direction];
  if (next) setSpeed(next);
}
function showSpeedMenu(open) {
  speedMenu.hidden = !open;
  speedButton.setAttribute('aria-expanded', String(open));
  if (!open) return;
  speedMenu.replaceChildren(...[...SPEEDS].reverse().map(speed => {
    const option = document.createElement('button');
    option.type = 'button'; option.setAttribute('role', 'menuitemradio');
    option.setAttribute('aria-checked', String(speed === state.speed));
    option.textContent = speedText(speed);
    option.addEventListener('click', event => { event.stopPropagation(); setSpeed(speed); showSpeedMenu(false); });
    return option;
  }));
}
speedButton.addEventListener('click', event => { event.stopPropagation(); showSpeedMenu(speedMenu.hidden); });
document.addEventListener('click', () => { if (!speedMenu.hidden) showSpeedMenu(false); });

// Download: the recording (or, for long ones, the current part of up to 15 min / 2 min) as MP4.
function downloadCurrent() {
  const item = state.current;
  if (!item) return;
  const limit = DOWNLOAD_SECONDS[item.source];
  const start = item.end - item.start <= limit ? item.start
    : Math.max(item.start, Math.min(state.clip?.from ?? item.start, item.end - limit));
  const end = Math.min(item.end, start + limit);
  const name = `${cameraName(item)} ${isoDay(new Date(start * 1000))} ${timeOf(start).replaceAll(':', '-')}`;
  // each service plays two clips at a time: in the multi view, make room so the main picture keeps running
  for (const [ref, c] of companions) if (c.item.source === item.source) dropCompanion(ref);
  const link = document.createElement('a');
  link.href = `${streamUrl(item, start, end, clipId())}&${new URLSearchParams({download: name})}`;
  link.download = `${name}.mp4`;
  document.body.append(link); link.click(); link.remove();
  flash(item.source === 'nvr'
    ? `Download gestartet (${clock(end - start)}) – der NVR liefert etwa in Echtzeit, das dauert also ungefähr so lange.`
    : `Download gestartet (${clock(end - start)})`, 5000);
}
$('#clip-download').addEventListener('click', downloadCurrent);
function toggleSync() {
  state.sync = !state.sync;
  savePrefs(); syncButtons();
  if (!state.sync) {
    dropAllCompanions();
    if (state.syncHold) { state.syncHold = false; stageStatus.hidden = true; }
    state.group = {clock: null, last: 0};
    video.playbackRate = state.speed;
    $('#main-label').parentElement.removeAttribute('data-wait');
  } else if (state.current && video.getAttribute('src')) { state.group = {clock: null, last: 0}; manageCompanions(true); }
  flash(state.sync ? 'Alle gewählten Kameras gleichzeitig' : 'Nur eine Kamera', 1800);
}
syncButton.addEventListener('click', toggleSync);
autoButton.addEventListener('click', () => { state.auto = !state.auto; savePrefs(); syncButtons(); });
// Full screen: the Fullscreen API where there is one (iPad only with the webkit prefix); the iPhone has none
// for page elements, so there the picture is spread over the whole window instead (with all controls).
function setWindowFill(on) {
  stage.toggleAttribute('data-full', on);
  document.documentElement.classList.toggle('stage-full', on);
}
function toggleFullscreen() {
  if (document.fullscreenElement || document.webkitFullscreenElement) {
    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    return;
  }
  if (stage.hasAttribute('data-full')) { setWindowFill(false); return; }
  const request = stage.requestFullscreen || stage.webkitRequestFullscreen;
  if (!request) { setWindowFill(true); return; }
  try {
    const result = request.call(stage);
    if (result?.catch) result.catch(() => setWindowFill(true));
  } catch { setWindowFill(true); }
}
document.addEventListener('keydown', event => { if (event.key === 'Escape' && stage.hasAttribute('data-full')) setWindowFill(false); });
$('#clip-full').addEventListener('click', toggleFullscreen);

// Controls fade out while a clip plays and nobody touches the picture.
function wake() {
  stage.removeAttribute('data-idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (stage.dataset.state === 'playing') stage.setAttribute('data-idle', ''); }, 3000);
}
stage.addEventListener('pointermove', wake);
stage.addEventListener('focusin', wake);

// ---------- several cameras at once ----------
// The main clip sets the time; the others follow it. While another camera has not loaded that far yet,
// the main clip waits (at most SYNC_HOLD_MS), so all pictures show the same second.
const companions = new Map();      // lane ref -> {ref, item, from, end, id, first, video, tile, done, blocking, holdSince, retries}
const failed = new Map();          // lane ref -> id of a recording that would not play
let syncTicks = 0;

function bufferedEnd(media) { return media.buffered.length ? media.buffered.end(media.buffered.length - 1) : 0; }

function layoutTiles() {
  for (const ref of cameraRefs) if (companions.has(ref)) videos.append(companions.get(ref).tile);
  videos.dataset.count = String(1 + companions.size);
}

function dropCompanion(ref) {
  const c = companions.get(ref);
  if (!c) return;
  companions.delete(ref);
  clearStream(c.video);
  c.tile.remove();
  layoutTiles();
}
function dropAllCompanions() { for (const ref of [...companions.keys()]) dropCompanion(ref); }

function startCompanion(ref, item, from, blocking) {
  from = Math.max(item.start, Math.min(Math.floor(from), item.end - 1));
  const c = {ref, item, from, end: Math.min(item.end, from + PART_SECONDS[item.source]), id: clipId(),
    first: item.source === 'unifi' ? from : null, done: false, blocking, holdSince: 0, retries: 0};
  c.tile = document.createElement('div'); c.tile.className = 'tile'; c.tile.dataset.wait = '';
  c.media = c.video = document.createElement('video');
  c.video.muted = true; c.video.playsInline = true; c.video.preload = 'auto';
  c.video.setAttribute('aria-label', `Wiedergabe ${allCameras.get(ref)?.name ?? ref}`);
  const label = document.createElement('span'); label.className = 'tile-label';
  label.textContent = `${allCameras.get(ref)?.icon ?? ''} ${allCameras.get(ref)?.name ?? ref}`.trim();
  c.tile.append(c.video, label);
  c.video.addEventListener('loadeddata', async () => {
    if (c.first !== null) return;
    const first = await clipStart(c.id);
    if (first !== null && companions.get(ref) === c) c.first = first;
  });
  c.video.addEventListener('ended', () => { c.done = true; });
  c.video.addEventListener('error', () => {
    if (companions.get(ref) !== c || !c.video.getAttribute('src')) return;
    if (c.retries < 2 && c.video.currentTime === 0) {
      c.retries++;
      setTimeout(() => { if (companions.get(ref) === c) setStream(c.video, streamUrl(item, c.from, c.end, c.id)); }, 1000 * c.retries);
      return;
    }
    failed.set(ref, item.id);
    dropCompanion(ref);
  });
  setStream(c.video, streamUrl(item, c.from, c.end, c.id));
  companions.set(ref, c);
  layoutTiles();
}

// which other cameras to show: selected lanes with a recording now (or within half a minute), within the limits
function wantedCompanions(now) {
  const budget = {...SYNC_LIMIT};
  budget[state.current.source]--;
  const wanted = new Map();
  for (const ref of cameraRefs) {
    if (wanted.size >= 3) break;
    if (!state.cameras.has(ref) || ref === state.current.camera) continue;
    const source = ref.slice(0, ref.indexOf(':'));
    if (!(budget[source] > 0)) continue;
    const running = companions.get(ref);
    const bar = running && !running.done && now < running.end ? {item: running.item}
      : barAt(now, ref) || state.bars.filter(b => b.lane === ref && b.start > now && b.start <= now + 30).sort((a, b) => a.start - b.start)[0];
    if (!bar || failed.get(ref) === bar.item.id) continue;
    budget[source]--;
    wanted.set(ref, bar.item);
  }
  return wanted;
}

// initial: the main clip starts now, so the others start at the same second and it waits for them
function manageCompanions(initial) {
  if (!state.sync || !state.current || !state.clip) { dropAllCompanions(); return; }
  const now = realNow();
  const wanted = wantedCompanions(now);
  for (const [ref, c] of [...companions]) {
    if (wanted.get(ref)?.id !== c.item.id || c.done || now >= c.end) dropCompanion(ref);
  }
  for (const [ref, item] of wanted) {
    if (companions.has(ref)) continue;
    const from = initial ? now : item.start > now ? item.start : now + JOIN_AHEAD;
    if (from < item.end - 2) startCompanion(ref, item, from, initial);
  }
}

// One shared clock for all pictures. It starts at the earliest first frame of all clips (NVR clips begin at a
// keyframe up to 20 s before the asked second), so nobody has to catch up: a picture whose clip starts later
// waits dimmed. The clock stops while a picture has not loaded its second yet.
function syncTick() {
  if (!state.sync || !state.clip || !video.getAttribute('src')) return;
  if (++syncTicks % 4 === 0) manageCompanions(false);
  const group = state.group;
  const running = !video.paused;
  const main = {media: video, tile: video.parentElement, first: state.clip.first, done: video.ended, main: true};
  const members = [main, ...companions.values()];
  let holder = null;

  if (group.clock === null) {
    // wait until every picture that should start together knows where its clip begins
    for (const c of companions.values()) if (c.first === null && c.blocking) holder ??= holdFor(c);
    if (main.first === null) holder ??= main;
    if (!holder) {
      group.clock = Math.min(...members.filter(m => m.first !== null).map(m => m.first));
      group.last = performance.now();
    }
  } else {
    const nowMs = performance.now();
    if (running && !state.syncHold) group.clock += (nowMs - group.last) / 1000 * state.speed;
    group.last = nowMs;
  }

  for (const m of members) {
    const media = m.media;
    if (!running) { if (!m.main && !media.paused) media.pause(); continue; }
    if (media.paused && !m.done) media.play().catch(() => {});
    if (group.clock === null || m.first === null) { media.playbackRate = CRAWL; if (group.clock !== null && (m.main || m.blocking)) holder ??= m.main ? m : holdFor(m); continue; }
    const t = group.clock - m.first;
    if (t < 0) {                       // its clip starts later
      m.tile.dataset.wait = '';
      if (media.currentTime > 0.5) media.currentTime = 0;
      media.playbackRate = CRAWL;
      if (!m.main) m.holdSince = 0;
      continue;
    }
    m.tile.removeAttribute('data-wait');
    if (m.done) continue;
    if (bufferedEnd(media) - t < 0.3) {  // not loaded that far yet: run on (only a running video keeps loading)
      if (media.currentTime < bufferedEnd(media) - 2) media.currentTime = Math.max(0, bufferedEnd(media) - 2);
      media.playbackRate = 2;
      if (m.main || m.blocking) holder ??= m.main ? m : holdFor(m);
      continue;
    }
    if (!m.main) m.holdSince = 0;
    const diff = media.currentTime - t;
    if (Math.abs(diff) > 1) media.currentTime = t;
    media.playbackRate = state.syncHold ? CRAWL
      : state.speed * (Math.abs(diff) > 0.15 ? Math.max(0.75, Math.min(1.25, 1 - diff / 2)) : 1);
  }

  if (holder && running) {
    state.syncHold = true;
    stage.dataset.state = 'loading';
    const name = holder.main ? cameraName(state.current) : allCameras.get(holder.ref)?.name;
    flash(group.clock === null ? 'Starte Kameras …' : `Warte auf ${name ?? 'Kamera'} …`, 0);
  } else if (state.syncHold) {
    state.syncHold = false;
    stageStatus.hidden = true;
    if (running) stage.dataset.state = 'playing';
  }
  updateClock();
}
// a camera that keeps the others waiting too long is left to catch up on its own
function holdFor(c) {
  c.holdSince ||= Date.now();
  if (Date.now() - c.holdSince <= SYNC_HOLD_MS) return c;
  c.blocking = false;
  flash(`${allCameras.get(c.ref)?.name} kommt nicht hinterher`);
  return null;
}
setInterval(syncTick, 250);

// ---------- day navigation ----------
$('#day-prev').addEventListener('click', () => loadDay(shiftDay(state.day, -1)));
$('#day-next').addEventListener('click', () => { if (state.day < today()) loadDay(shiftDay(state.day, +1)); });
$('#day-today').addEventListener('click', () => loadDay(today(), {force: true}));
dayInput.max = today();
dayInput.addEventListener('change', () => { if (dayInput.value) loadDay(dayInput.value > today() ? today() : dayInput.value); });

// ---------- keyboard ----------
document.addEventListener('keydown', event => {
  if (document.documentElement.dataset.mode !== 'archive' || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.target.closest('input, select, textarea')) return;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const actions = {
    ' ': () => togglePlay(),
    ArrowLeft: () => event.shiftKey ? seekTo(realNow() - 10) : play(neighbour(-1)),
    ArrowRight: () => event.shiftKey ? seekTo(realNow() + 10) : play(neighbour(+1)),
    j: () => seekTo(realNow() - 10),
    l: () => seekTo(realNow() + 10),
    k: () => togglePlay(),
    f: () => toggleFullscreen(),
    m: () => toggleSync(),
    '<': () => stepSpeed(-1), ',': () => stepSpeed(-1),
    '>': () => stepSpeed(+1), '.': () => stepSpeed(+1),
    d: () => downloadCurrent(),
    g: () => setView(state.view === 'gallery' ? 'timeline' : 'gallery'),
    '+': () => timeline.zoomBy(0.5), '=': () => timeline.zoomBy(0.5), '-': () => timeline.zoomBy(2),
    PageUp: () => $('#day-prev').click(),
    PageDown: () => $('#day-next').click(),
    t: () => $('#day-today').click(),
  };
  if (key === ' ' && event.target.closest('button')) return;   // the button handles it
  const action = actions[key];
  if (!action || (event.shiftKey && !key.startsWith('Arrow') && !['+', '<', '>'].includes(key))) return;
  event.preventDefault();
  if (!state.current && ['ArrowLeft', 'ArrowRight', 'j', 'l'].includes(key)) return;
  action();
});

// ---------- links into the archive ----------
// #archiv&date=YYYY-MM-DD&t=<Unix-Sekunden>&cam=nvr:3 opens that day and plays the recording at that moment
// (used by the night report in Home Assistant). cam= adds that camera to the current selection.
// &cams=unifi:einfahrt,nvr:0,… instead shows exactly these cameras, plays the first one's recording at t and
// zooms the timeline to ±15 minutes around it (used by the motion notifications). The hash is reset to #archiv afterwards.
function linkFromHash() {
  if (!location.hash.startsWith('#archiv&')) return null;
  const params = new URLSearchParams(location.hash.slice('#archiv&'.length));
  const date = params.get('date') || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const t = Number(params.get('t'));
  const cams = (params.get('cams') || '').split(',').filter(ref => allCameras.has(ref));
  const cam = cams[0] || params.get('cam');
  return {date: date > today() ? today() : date, t: Number.isFinite(t) && t > 0 ? t : null,
    cam: allCameras.has(cam) ? cam : null, only: cams.length ? cams : null};
}
async function openLink(link) {
  history.replaceState(null, '', '#archiv');
  if (link.only) {
    state.cameras = new Set(link.only);
    for (const button of document.querySelectorAll('#archive-cameras [data-camera]')) {
      button.setAttribute('aria-pressed', String(state.cameras.has(button.dataset.camera)));
    }
    savePrefs();
  } else if (link.cam && !state.cameras.has(link.cam)) {
    state.cameras.add(link.cam);
    document.querySelector(`#archive-cameras [data-camera="${link.cam}"]`)?.setAttribute('aria-pressed', 'true');
    savePrefs();
  }
  await loadDay(link.date, {force: true});
  if (link.t === null) return;
  const own = state.items.filter(item => item.kind !== 'continuous' && (!link.cam || item.camera === link.cam));
  const hit = own.find(item => item.start <= link.t && item.end >= link.t)
    || own.filter(item => item.start >= link.t).sort((a, b) => a.start - b.start)[0]
    || own.sort((a, b) => Math.abs(a.start - link.t) - Math.abs(b.start - link.t))[0];
  if (!hit) { flash('Diese Aufnahme gibt es nicht mehr', 4000); return; }
  setView('timeline');
  play(hit, Math.max(hit.start, Math.min(link.t, hit.end - 1)));
  if (link.only) timeline.setView(link.t - 15 * 60, link.t + 15 * 60);
}
window.addEventListener('hashchange', () => {
  const link = linkFromHash();
  if (link && document.documentElement.dataset.mode === 'archive') openLink(link);
});

// ---------- mode / visibility ----------
function onMode() {
  if (document.documentElement.dataset.mode === 'archive') {
    const link = linkFromHash();
    if (link) { openLink(link); return; }
    // today keeps growing, so refresh it whenever the archive is opened
    loadDay(state.day || today(), {force: !state.day || state.day === today()});
  } else { stopVideo(); setWindowFill(false); }
}
document.addEventListener('camerasmodechange', onMode);
document.addEventListener('visibilitychange', () => { if (document.hidden && !video.paused) video.pause(); });
window.addEventListener('pagehide', stopVideo);

buildChips();
syncButtons();
setView(state.view);
state.day = today();
dayInput.value = state.day;
$('#day-next').disabled = true;
if (document.documentElement.dataset.mode === 'archive') onMode();
