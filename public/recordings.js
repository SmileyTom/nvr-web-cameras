// Archive: loads a whole day from the archive service once, filters it in the browser and plays
// clips through /archive/play. Times shown are real recording times: the NVR starts every clip at
// the keyframe before the requested second, /archive/api/clip tells where exactly.
const cfg = window.CAMERAS_CONFIG;
const API = '/archive';
const MAX_CLIP_SECONDS = 900;               // limit of the archive service
const REFRESH_MS = 60_000;
const SPEEDS = [1, 2, 4];
const TYPES = [
  {id: 2, name: 'Bewegung'},
  {id: 4, name: 'Alarm'},
  {id: 1, name: 'Dauer', long: 'Daueraufnahme'},
];
const TYPE_NAMES = {1: 'Daueraufnahme', 2: 'Bewegung', 4: 'Alarm', 8: 'Manuell'};
const cameras = cfg.nvr?.cameras || [];
const cameraByChannel = new Map(cameras.map(c => [c.channel, c]));

const $ = selector => document.querySelector(selector);
const dayInput = $('#day');
const stage = $('#stage');
const video = $('#record-video');
const list = $('#archive-items');
const listStatus = $('#archive-status');
const stageStatus = $('#stage-status');
const progress = $('#stage-progress');

const prefs = loadPrefs();
const state = {
  day: '',
  items: [],            // whole day, newest first
  filtered: [],
  current: null,
  loadedDay: '',
  serial: 0,
  cameras: new Set(prefs.cameras ?? cameras.map(c => c.channel)),
  types: new Set(prefs.types ?? [2, 4]),
  auto: prefs.auto ?? true,
  speed: SPEEDS.includes(prefs.speed) ? prefs.speed : 1,
  clip: null,           // {id, from, end, first (real start in s once known), fresh, retries}
  range: [0, 1],        // real seconds covered by the progress bar
};
let idleTimer;
let statusTimer;

// ---------- helpers ----------
function loadPrefs() {
  try { return JSON.parse(localStorage.getItem('cameras.archive') || '{}'); } catch { return {}; }
}
function savePrefs() {
  try {
    localStorage.setItem('cameras.archive', JSON.stringify({
      cameras: [...state.cameras], types: [...state.types], auto: state.auto, speed: state.speed,
    }));
  } catch { /* private mode – preferences are optional */ }
}
function isoDay(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function today() { return isoDay(new Date()); }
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
function cameraName(channel) { return cameraByChannel.get(channel)?.name || `Kamera ${channel + 1}`; }
function thumbUrl(item) {
  return `${API}/thumb?${new URLSearchParams({channel: item.channel, start: item.start, end: item.end, type: item.type})}`;
}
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
  if (extra.type) button.dataset.type = extra.type;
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
  for (const cam of cameras) {
    camerasBox.append(chip(cam.name, state.cameras.has(cam.channel), () => toggleIn(state.cameras, cam.channel),
      {icon: cam.icon, title: cam.archiveName || cam.name, isOn: () => state.cameras.has(cam.channel)}));
  }
  const typesBox = $('#archive-types');
  for (const type of TYPES) {
    typesBox.append(chip(type.name, state.types.has(type.id), () => toggleIn(state.types, type.id),
      {dot: true, type: type.id, title: type.long || type.name, isOn: () => state.types.has(type.id)}));
  }
}

// ---------- loading ----------
async function loadDay(day, {force = false, quiet = false} = {}) {
  state.day = day;
  dayInput.value = day;
  $('#day-next').disabled = day >= today();
  if (!force && state.loadedDay === day) return;
  const serial = ++state.serial;
  if (!quiet) { listStatus.textContent = 'Lade Aufzeichnungen …'; list.classList.add('loading'); }
  try {
    const response = await fetch(`${API}/api/day?${new URLSearchParams({date: day})}`, {cache: 'no-store'});
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(data.error || `Archiv: HTTP ${response.status}`);
    if (serial !== state.serial) return;
    state.items = data.items.map(item => ({...item, id: `${item.channel}-${item.start}-${item.type}`}));
    state.loadedDay = day;
    if (state.current) state.current = state.items.find(item => item.id === state.current.id) || state.current;
    applyFilter();
  } catch (error) {
    if (serial !== state.serial || quiet) return;
    state.items = []; state.loadedDay = '';
    list.replaceChildren();
    listStatus.textContent = error.message || 'Suche fehlgeschlagen';
  } finally {
    if (serial === state.serial) list.classList.remove('loading');
  }
}
// Today keeps growing and preview images appear over time.
setInterval(() => {
  if (document.documentElement.dataset.mode === 'archive' && !document.hidden && state.day === today()) {
    loadDay(state.day, {force: true, quiet: true});
  }
}, REFRESH_MS);

// ---------- list ----------
function applyFilter() {
  state.filtered = state.items.filter(item => state.cameras.has(item.channel) && state.types.has(item.type));
  renderList();
}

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
    row.type = 'button'; row.className = 'clip'; row.dataset.index = index; row.dataset.type = item.type;
    if (state.current?.id === item.id) row.setAttribute('aria-current', 'true');
    const thumb = document.createElement('span'); thumb.className = 'clip-thumb';
    if (item.thumb) {
      const image = document.createElement('img');
      image.loading = 'lazy'; image.decoding = 'async'; image.alt = ''; image.src = thumbUrl(item);
      image.addEventListener('error', () => image.remove());
      thumb.append(image);
    }
    const name = document.createElement('span'); name.className = 'clip-camera';
    const dot = document.createElement('span'); dot.className = 'type-dot';
    name.append(dot, `${cameraByChannel.get(item.channel)?.icon ?? ''} ${cameraName(item.channel)}`.trim());
    const time = document.createElement('span'); time.className = 'clip-time'; time.textContent = timeOf(item.start);
    const length = document.createElement('span'); length.className = 'clip-length'; length.textContent = clock(item.end - item.start);
    row.title = `${TYPE_NAMES[item.type] || 'Aufzeichnung'} · ${cameraByChannel.get(item.channel)?.archiveName || cameraName(item.channel)}`;
    row.append(thumb, name, time, length);
    fragment.append(row);
  }
  list.replaceChildren(fragment);
  const count = state.filtered.length;
  listStatus.textContent = !state.items.length ? 'Keine Aufzeichnungen an diesem Tag'
    : count === state.items.length ? `${count} Aufzeichnungen`
    : `${count} von ${state.items.length} Aufzeichnungen`;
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
function realNow() { return state.clip ? (state.clip.first ?? state.clip.from) + video.currentTime : 0; }
function rangeLength() { return Math.max(1, state.range[1] - state.range[0]); }

// from: real second to start at (default: start of the recording); keepRange: jump inside the same recording
function play(item, from = item?.start, keepRange = false) {
  if (!item) return;
  const fresh = !keepRange || state.current?.id !== item.id;
  state.current = item;
  if (fresh) state.range = [item.start, item.end];
  from = Math.max(item.start, Math.min(Math.floor(from), item.end - 1));
  const end = Math.min(item.end, from + MAX_CLIP_SECONDS);
  state.clip = {id: clipId(), from, end, first: null, fresh, retries: 0};
  stage.dataset.state = 'loading';
  stage.dataset.type = item.type;
  $('#stage-title').textContent = cameraName(item.channel);
  $('#stage-buffer').style.width = '0%';
  flash('Lade Aufzeichnung …', 0);
  video.poster = fresh && item.thumb ? thumbUrl(item) : '';
  startStream();
  updateClock();
  markCurrent();
  updateNavButtons();
  wake();
}

function startStream() {
  const {id, from, end} = state.clip, item = state.current;
  video.src = `${API}/play?${new URLSearchParams({channel: item.channel, start: from, end, type: item.type, id})}`;
  video.defaultPlaybackRate = video.playbackRate = state.speed;
  video.play().catch(() => { if (video.paused && stage.dataset.state === 'loading') flash('Zum Starten auf ▶ tippen', 0); });
}

async function learnClipStart() {
  const clip = state.clip;
  if (!clip || clip.first !== null) return;
  try {
    const response = await fetch(`${API}/api/clip?id=${clip.id}`, {cache: 'no-store'});
    if (!response.ok) return;
    const {first} = await response.json();
    if (state.clip !== clip) return;
    clip.first = first / 1000;
    // when a recording is opened, its lead-in (up to the previous keyframe) belongs to the bar
    if (clip.fresh) state.range[0] = Math.min(state.range[0], clip.first);
    updateClock();
  } catch { /* the clip still plays, only the clock is less exact */ }
}

function updateClock() {
  const item = state.current;
  if (!item || !state.clip) return;
  const now = realNow();
  $('#stage-time').textContent = `${dateOf(now)} · ${timeOf(now)} · ${TYPE_NAMES[item.type] || 'Aufzeichnung'}`;
  $('#stage-played').style.width = `${Math.max(0, Math.min(100, (now - state.range[0]) / rangeLength() * 100))}%`;
  $('#stage-clock').textContent = `${clock(now - state.range[0])} / ${clock(rangeLength())}`;
}

function stopVideo() {
  video.pause(); video.removeAttribute('src'); video.load();
  if (state.current) stage.dataset.state = 'stopped';
}

function togglePlay() {
  if (!state.current) { play(state.filtered[0]); return; }
  if (!video.getAttribute('src')) { play(state.current, realNow() || state.current.start, true); return; }
  video.paused ? video.play().catch(() => {}) : video.pause();
}

video.addEventListener('loadeddata', learnClipStart);
video.addEventListener('playing', () => { stage.dataset.state = 'playing'; stageStatus.hidden = true; learnClipStart(); wake(); });
video.addEventListener('pause', () => { if (stage.dataset.state === 'playing') stage.dataset.state = 'paused'; wake(); });
video.addEventListener('waiting', () => flash('Lade Videodaten …', 0));
video.addEventListener('error', () => {
  if (!video.getAttribute('src')) return;
  // the service allows two playbacks; the one just closed may not be released yet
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
  if (current && clip && clip.end < current.end - 1) { play(current, clip.end, true); return; }   // next part of a long recording
  const next = state.auto && neighbour(+1);
  if (next) play(next); else flash('Ende der Aufzeichnung', 0);
});
video.addEventListener('timeupdate', updateClock);
video.addEventListener('progress', () => {
  if (!state.clip || !video.buffered.length) return;
  const loaded = (state.clip.first ?? state.clip.from) + video.buffered.end(video.buffered.length - 1);
  $('#stage-buffer').style.width = `${Math.max(0, Math.min(100, (loaded - state.range[0]) / rangeLength() * 100))}%`;
});
video.addEventListener('click', () => { if (stage.hasAttribute('data-idle')) wake(); else togglePlay(); });

// Jump anywhere: inside the loaded part directly, otherwise the NVR starts again near that second.
progress.addEventListener('click', event => {
  if (!state.current) return;
  const rect = progress.getBoundingClientRect();
  const target = state.range[0] + Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) * rangeLength();
  const clip = state.clip;
  if (clip?.first != null && video.getAttribute('src')) {
    const local = target - clip.first;
    for (let i = 0; i < video.buffered.length; i++) {
      if (local >= video.buffered.start(i) && local <= video.buffered.end(i)) { video.currentTime = local; return; }
    }
  }
  play(state.current, target, true);
});

$('#clip-play').addEventListener('click', togglePlay);
$('#clip-prev').addEventListener('click', () => play(neighbour(-1)));
$('#clip-next').addEventListener('click', () => play(neighbour(+1)));
const speedButton = $('#clip-speed');
const autoButton = $('#clip-auto');
function syncButtons() {
  speedButton.textContent = `${state.speed}×`;
  autoButton.setAttribute('aria-pressed', String(state.auto));
}
speedButton.addEventListener('click', () => {
  state.speed = SPEEDS[(SPEEDS.indexOf(state.speed) + 1) % SPEEDS.length];
  video.defaultPlaybackRate = video.playbackRate = state.speed;
  savePrefs(); syncButtons();
});
autoButton.addEventListener('click', () => { state.auto = !state.auto; savePrefs(); syncButtons(); });
$('#clip-full').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else if (stage.requestFullscreen) stage.requestFullscreen().catch(() => {});
  else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();   // iPhone
});

// Controls fade out while a clip plays and nobody touches the picture.
function wake() {
  stage.removeAttribute('data-idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (stage.dataset.state === 'playing') stage.setAttribute('data-idle', ''); }, 3000);
}
stage.addEventListener('pointermove', wake);
stage.addEventListener('focusin', wake);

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
  if (event.key === ' ' && !event.target.closest('button')) { event.preventDefault(); togglePlay(); }
  else if (event.key === 'ArrowLeft') { event.preventDefault(); play(neighbour(-1)); }
  else if (event.key === 'ArrowRight') { event.preventDefault(); play(neighbour(+1)); }
  else if (event.key === 'f' || event.key === 'F') $('#clip-full').click();
});

// ---------- mode / visibility ----------
function onMode() {
  if (document.documentElement.dataset.mode === 'archive') {
    // today keeps growing, so refresh it whenever the archive is opened
    loadDay(state.day || today(), {force: !state.day || state.day === today()});
  } else stopVideo();
}
document.addEventListener('camerasmodechange', onMode);
document.addEventListener('visibilitychange', () => { if (document.hidden && !video.paused) video.pause(); });
window.addEventListener('pagehide', stopVideo);

buildChips();
syncButtons();
state.day = today();
dayInput.value = state.day;
$('#day-next').disabled = true;
if (document.documentElement.dataset.mode === 'archive') onMode();
