const cameras = Object.fromEntries((window.CAMERAS_CONFIG.unifi || []).map(c => [c.key, c.name]));
const grid = document.querySelector('#grid');
const buttons = [...document.querySelectorAll('[data-unifi]')];
// Same default view for every visitor (CAMERAS_CONFIG.defaultUnifi); manual changes last until the page reloads.
const selected = new Set((window.CAMERAS_CONFIG.defaultUnifi || []).filter(id => id in cameras));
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
  video.addEventListener('playing', () => { card.dataset.state = 'live'; status.textContent = 'Live'; picture.classList.add('has-image'); });
  video.addEventListener('waiting', () => { card.dataset.state = 'waiting'; status.textContent = 'Lade …'; });
  video.addEventListener('error', () => { card.dataset.state = 'waiting'; status.textContent = 'Fehler'; overlay.textContent = 'Stream nicht verfügbar'; });
  picture.addEventListener('click', () => { if (video.paused && video.hasAttribute('src')) video.play().catch(() => {}); });
  return card;
}

function start(card, id, quality) {
  const video = card.querySelector('video');
  const overlay = card.querySelector('.overlay');
  const status = card.querySelector('.status');
  card.dataset.state = 'waiting'; status.textContent = 'Verbinde …'; overlay.textContent = 'Verbinde mit UniFi Protect …';
  card.dataset.quality = quality;
  video.src = `/unifi-live/live?camera=${encodeURIComponent(id)}&quality=${quality}`;
  video.play().catch(() => { status.textContent = 'Starten'; overlay.textContent = 'Zum Starten auf das Bild tippen'; });
}

function stop(card) {
  const video = card.querySelector('video');
  video.pause(); video.removeAttribute('src'); video.load();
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
