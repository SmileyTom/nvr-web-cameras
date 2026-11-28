// Archive: loads a whole day from the NVR once, filters it in the browser and plays clips
// through the internal H.264 helper (/archive/play).
const cfg = window.CAMERAS_CONFIG;
const SEARCH_URL = '/record-search';
const PAGE_SIZE = 500;
const MAX_PAGES = 10;
const MAX_CLIP_SECONDS = 900;               // limit of the archive service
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
function clipLength(item) { return Math.min(item.end - item.start, MAX_CLIP_SECONDS); }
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
async function searchPage(day, page) {
  const body = {
    DEV: 'XVR', VER: '1.0', API: 'R.SearchRecord',
    Parameter: {
      Channel: Array.from({length: 8}, (_, index) => cameraByChannel.has(index) ? 'True' : 'False'),
      Type: ['True', 'True', 'True'],
      Date: day, BeginTime: '00:00:00', EndTime: '23:59:59',
      PageSize: PAGE_SIZE, CurrentPage: page, Reload: page === 1 ? 'True' : 'False',
    },
  };
  const response = await fetch(SEARCH_URL, {
    method: 'POST', cache: 'no-store', body: JSON.stringify(body),
    headers: {'Content-Type': 'application/json', Authorization: `Basic ${btoa(`${cfg.nvr?.user ?? 'admin'}:${cfg.nvr?.password ?? ''}`)}`},
  });
  if (!response.ok) throw Error(`NVR-Suche: HTTP ${response.status}`);
  const data = await response.json();
  if (data.RetCode !== '0') throw Error(data.RetDetail || 'Suche fehlgeschlagen');
  return {items: Array.isArray(data.Item) ? data.Item : [], total: Number(data.SearchCnt) || 0};
}

async function loadDay(day, {force = false} = {}) {
  state.day = day;
  dayInput.value = day;
  $('#day-next').disabled = day >= today();
  if (!force && state.loadedDay === day) return;
  const serial = ++state.serial;
  listStatus.textContent = 'Lade Aufzeichnungen …';
  list.classList.add('loading');
  try {
    const all = [];
    let total = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const result = await searchPage(day, page);
      if (serial !== state.serial) return;
      if (page === 1) total = result.total;
      all.push(...result.items);
      if (result.items.length < PAGE_SIZE || all.length >= total) break;
    }
    const seen = new Set();
    state.items = all
      .map(item => ({id: item.ID, channel: Number(item.Channel), type: Number(item.Type), start: Number(item.TimeStart), end: Number(item.TimeEnd)}))
      .filter(item => item.end > item.start && !seen.has(item.id) && seen.add(item.id))
      .sort((a, b) => b.start - a.start || a.channel - b.channel);
    state.loadedDay = day;
    applyFilter();
  } catch (error) {
    if (serial !== state.serial) return;
    state.items = []; state.loadedDay = '';
    list.replaceChildren();
    listStatus.textContent = error.message || 'Suche fehlgeschlagen';
  } finally {
    if (serial === state.serial) list.classList.remove('loading');
  }
}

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
    const dot = document.createElement('span'); dot.className = 'type-dot';
    const name = document.createElement('span'); name.className = 'clip-camera';
    name.textContent = `${cameraByChannel.get(item.channel)?.icon ?? ''} ${cameraName(item.channel)}`.trim();
    const time = document.createElement('span'); time.className = 'clip-time'; time.textContent = timeOf(item.start);
    const length = document.createElement('span'); length.className = 'clip-length'; length.textContent = clock(item.end - item.start);
    row.title = `${TYPE_NAMES[item.type] || 'Aufzeichnung'} · ${cameraByChannel.get(item.channel)?.archiveName || cameraName(item.channel)}`;
    row.append(dot, name, time, length);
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

function play(item) {
  if (!item) return;
  state.current = item;
  stage.dataset.state = 'loading';
  stage.dataset.type = item.type;
  $('#stage-title').textContent = cameraName(item.channel);
  $('#stage-time').textContent = `${dateOf(item.start)} · ${timeOf(item.start)} · ${TYPE_NAMES[item.type] || 'Aufzeichnung'}`;
  $('#stage-played').style.width = '0%';
  $('#stage-buffer').style.width = '0%';
  $('#stage-clock').textContent = `0:00 / ${clock(clipLength(item))}`;
  flash('Lade Aufzeichnung …', 0);
  const end = item.start + clipLength(item);
  video.src = `/archive/play?${new URLSearchParams({channel: item.channel, start: item.start, end, type: item.type})}`;
  video.defaultPlaybackRate = video.playbackRate = state.speed;
  video.play().catch(() => flash('Zum Starten auf ▶ tippen', 0));
  markCurrent();
  updateNavButtons();
  wake();
}

function stopVideo() {
  video.pause(); video.removeAttribute('src'); video.load();
  if (state.current) stage.dataset.state = 'stopped';
}

function togglePlay() {
  if (!state.current) { play(state.filtered[0]); return; }
  if (!video.getAttribute('src')) { play(state.current); return; }
  video.paused ? video.play().catch(() => {}) : video.pause();
}

video.addEventListener('playing', () => { stage.dataset.state = 'playing'; stageStatus.hidden = true; wake(); });
video.addEventListener('pause', () => { if (stage.dataset.state === 'playing') stage.dataset.state = 'paused'; wake(); });
video.addEventListener('waiting', () => flash('Lade Videodaten …', 0));
video.addEventListener('error', () => {
  if (!video.getAttribute('src')) return;
  stage.dataset.state = 'stopped';
  flash('Wiedergabe fehlgeschlagen. Nochmal mit ▶ versuchen.', 0);
});
video.addEventListener('ended', () => {
  stage.dataset.state = 'stopped';
  const next = state.auto && neighbour(+1);
  if (next) play(next); else flash('Ende der Aufzeichnung', 0);
});
video.addEventListener('timeupdate', () => {
  if (!state.current) return;
  const length = clipLength(state.current);
  $('#stage-played').style.width = `${Math.min(100, video.currentTime / length * 100)}%`;
  $('#stage-clock').textContent = `${clock(video.currentTime)} / ${clock(length)}`;
});
video.addEventListener('progress', () => {
  if (!state.current || !video.buffered.length) return;
  const length = clipLength(state.current);
  $('#stage-buffer').style.width = `${Math.min(100, video.buffered.end(video.buffered.length - 1) / length * 100)}%`;
});
video.addEventListener('click', () => { if (stage.hasAttribute('data-idle')) wake(); else togglePlay(); });

progress.addEventListener('click', event => {
  if (!state.current || !video.getAttribute('src')) return;
  const rect = progress.getBoundingClientRect();
  const target = (event.clientX - rect.left) / rect.width * clipLength(state.current);
  for (let i = 0; i < video.buffered.length; i++) {
    if (target >= video.buffered.start(i) && target <= video.buffered.end(i)) { video.currentTime = target; return; }
  }
  flash('Diese Stelle ist noch nicht geladen');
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
