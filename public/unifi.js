import {setStream, clearStream} from './stream.js';

const cameras = Object.fromEntries((window.CAMERAS_CONFIG.unifi || []).map(c => [c.key, c.name]));
const grid = document.querySelector('#grid');
// PTZ positions per camera (config.js: presets) and the one last chosen on this page
const presets = Object.fromEntries((window.CAMERAS_CONFIG.unifi || [])
  .map(c => [c.key, (Array.isArray(c.presets) ? c.presets : []).filter(p => Number.isInteger(p?.slot) && p.label)]));
const lastPreset = new Map();
const PTZ_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="6.5"/><circle cx="12" cy="12" r="1.6" class="dot"/><path d="M12 2v3.5M12 18.5V22M2 12h3.5M18.5 12H22"/></svg>';
const buttons = [...document.querySelectorAll('[data-unifi]')];
// Same default view for every visitor (CAMERAS_CONFIG.defaultUnifi, 'all' or left out: every camera);
// manual changes last until the page reloads.
const defaultUnifi = window.CAMERAS_CONFIG.defaultUnifi;
const selected = new Set((Array.isArray(defaultUnifi) ? defaultUnifi : Object.keys(cameras)).filter(id => id in cameras));
const cards = new Map();
let renderTimer;
const paused = () => document.hidden || document.documentElement.dataset.mode === 'archive';

function updateCount() { grid.dataset.count = grid.children.length; }

function cardFor(id) {
  const card = document.createElement('article');
  card.className = 'camera-card';
  card.dataset.unifi = id;
  card.dataset.state = 'waiting';
  const header = document.createElement('header');
  const title = document.createElement('span'); title.className = 'camera-name'; title.textContent = cameras[id];
  const status = document.createElement('span'); status.className = 'status'; status.textContent = 'Bereit';
  header.append(status, title);
  const picture = document.createElement('div'); picture.className = 'picture-wrap';
  const video = document.createElement('video'); video.muted = true; video.autoplay = true; video.playsInline = true;
  video.setAttribute('aria-label', `Livebild ${cameras[id]}`);
  const overlay = document.createElement('div'); overlay.className = 'overlay'; overlay.textContent = 'Warte auf Verbindung …';
  picture.append(video, overlay); card.append(header, picture);
  if (presets[id]?.length) card.append(ptzFor(id, card));
  video.addEventListener('playing', () => { card.dataset.state = 'live'; status.textContent = 'Live'; picture.classList.add('has-image'); card.retries = 0; });
  video.addEventListener('waiting', () => { card.dataset.state = 'waiting'; status.textContent = 'Lade …'; });
  video.addEventListener('error', () => {
    if (!video.hasAttribute('src')) return;
    card.dataset.state = 'waiting'; status.textContent = 'Fehler'; overlay.textContent = 'Stream nicht verfügbar';
    // a stream that was just switched off may still count on the server for a moment: try again
    card.retries = (card.retries || 0) + 1;
    if (card.retries > 5) return;
    status.textContent = 'Neuer Versuch …';
    clearTimeout(card.retryTimer);
    card.retryTimer = setTimeout(() => {
      if (!selected.has(id) || paused() || cards.get(id) !== card) return;
      const quality = card.dataset.quality || 'compact';
      stop(card); start(card, id, quality);
    }, 1500 * card.retries);
  });
  picture.addEventListener('click', event => {
    // a tap that only (re)starts this stream does not also switch to this camera alone (all.js)
    if (video.paused && video.hasAttribute('src')) { event.stopPropagation(); video.play().catch(() => {}); }
    else if (!video.hasAttribute('src') && selected.has(id) && !paused()) { event.stopPropagation(); card.retries = 0; start(card, id, card.dataset.quality || 'compact'); }
  });
  return card;
}

// Preset positions of a PTZ camera. A single large tile shows them as a row along the bottom edge;
// in a grid of several tiles they sit behind one small button so the pictures stay clear.
function ptzFor(id, card) {
  const box = document.createElement('div'); box.className = 'ptz';
  const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'ptz-toggle';
  toggle.innerHTML = PTZ_ICON; toggle.title = 'Kameraposition wählen';
  toggle.setAttribute('aria-label', `Kameraposition ${cameras[id]} wählen`); toggle.setAttribute('aria-expanded', 'false');
  const list = document.createElement('div'); list.className = 'ptz-list';
  list.setAttribute('role', 'group'); list.setAttribute('aria-label', `Positionen ${cameras[id]}`);
  for (const preset of presets[id]) {
    const chip = document.createElement('button'); chip.type = 'button'; chip.className = 'ptz-chip';
    chip.textContent = preset.label; chip.dataset.slot = preset.slot;
    chip.setAttribute('aria-pressed', String(lastPreset.get(id) === preset.slot));
    chip.addEventListener('click', () => gotoPreset(id, preset.slot, chip, list));
    list.append(chip);
  }
  toggle.addEventListener('click', () => {
    const open = !('ptzOpen' in card.dataset);
    closePtz();
    if (open) { card.dataset.ptzOpen = ''; toggle.setAttribute('aria-expanded', 'true'); }
  });
  // a tap on the controls must not also show this camera alone (all.js)
  box.addEventListener('click', event => event.stopPropagation());
  box.append(list, toggle);
  return box;
}

function closePtz() {
  for (const open of grid.querySelectorAll('[data-ptz-open]')) {
    delete open.dataset.ptzOpen;
    open.querySelector('.ptz-toggle')?.setAttribute('aria-expanded', 'false');
  }
}
document.addEventListener('click', event => { if (!event.target.closest?.('.ptz')) closePtz(); }, true);
// A single tile can be taller than the window: keep its row of positions on screen instead of below the fold.
function placePtz() {
  for (const card of cards.values()) {
    if (!card.querySelector('.ptz')) continue;
    const box = card.getBoundingClientRect();
    const lift = grid.dataset.count === '1' ? Math.max(0, Math.min(box.bottom - window.innerHeight, box.height - 90)) : 0;
    card.style.setProperty('--ptz-lift', `${Math.round(lift)}px`);
  }
}
window.addEventListener('scroll', placePtz, {passive: true});
window.addEventListener('resize', placePtz);
new ResizeObserver(placePtz).observe(grid);
document.addEventListener('keydown', event => { if (event.key === 'Escape') closePtz(); });

async function gotoPreset(id, slot, chip, list) {
  if (chip.dataset.state === 'pending') return;
  chip.dataset.state = 'pending';
  let ok = false;
  try {
    const response = await fetch(`/unifi-live/ptz?camera=${encodeURIComponent(id)}&slot=${slot}`, {method: 'POST', signal: AbortSignal.timeout(10000)});
    ok = response.ok;
  } catch { /* shown as an error below */ }
  if (ok) {
    lastPreset.set(id, slot);
    for (const other of list.children) other.setAttribute('aria-pressed', String(other === chip));
    delete chip.dataset.state;
  } else {
    chip.dataset.state = 'error';
    setTimeout(() => { if (chip.dataset.state === 'error') delete chip.dataset.state; }, 2500);
  }
}

function start(card, id, quality) {
  const video = card.querySelector('video');
  const overlay = card.querySelector('.overlay');
  const status = card.querySelector('.status');
  card.dataset.state = 'waiting'; status.textContent = 'Verbinde …'; overlay.textContent = 'Verbinde mit UniFi Protect …';
  card.dataset.quality = quality;
  setStream(video, `/unifi-live/live?camera=${encodeURIComponent(id)}&quality=${quality}`, {live: true});
  video.play().catch(() => { status.textContent = 'Starten'; overlay.textContent = 'Zum Starten auf das Bild tippen'; });
}

function stop(card) {
  clearTimeout(card.retryTimer);
  const video = card.querySelector('video');
  clearStream(video);
  delete card.dataset.quality;
  card.dataset.state = 'waiting'; card.querySelector('.status').textContent = 'Pausiert';
}

function render() {
  const totalSelected = selected.size + document.querySelectorAll('[data-camera][aria-pressed="true"]').length;
  const quality = totalSelected >= 4 ? 'compact' : totalSelected >= 2 ? 'balanced' : 'original';
  for (const button of buttons) {
    const id = button.dataset.unifi;
    if (button.getAttribute('aria-pressed') !== String(selected.has(id))) button.setAttribute('aria-pressed', String(selected.has(id)));
    let card = cards.get(id);
    if (selected.has(id)) {
      if (!card) { card = cardFor(id); cards.set(id, card); grid.append(card); }
      if (!paused() && card.dataset.quality !== quality) {
        if (card.querySelector('video').hasAttribute('src')) stop(card);
        start(card, id, quality);
      }
    } else if (card) { stop(card); card.remove(); cards.delete(id); }
  }
  updateCount();
  placePtz();
}

function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(render, 100);
}

buttons.forEach(button => button.addEventListener('click', () => {
  const id = button.dataset.unifi;
  selected.has(id) ? selected.delete(id) : selected.add(id);
  scheduleRender();
}));
new MutationObserver(records => {
  if (records.some(record => record.target.hasAttribute('data-camera'))) scheduleRender();
}).observe(document.querySelector('.camera-switches'), {
  subtree: true, attributes: true, attributeFilter: ['aria-pressed'],
});
function pauseOrResume() {
  if (paused()) for (const card of cards.values()) stop(card);
  else scheduleRender();
}
document.addEventListener('visibilitychange', pauseOrResume);
document.addEventListener('camerasmodechange', pauseOrResume);
window.addEventListener('pagehide', () => { for (const card of cards.values()) stop(card); });
window.addEventListener('pageshow', scheduleRender);
scheduleRender();
