// Search the NVR locally; play archive clips through the internal H.264 helper.
const SEARCH_URL = '/record-search';
const PAGE_SIZE = 20;
const kindNames = {1: 'Daueraufnahme', 2: 'Bewegung', 4: 'Alarm', 8: 'Manuell'};
const cameraNames = Object.fromEntries((window.CAMERAS_CONFIG.nvr?.cameras || []).map(c => [c.channel, c.archiveName || c.name]));
const form = document.querySelector('#record-search-form');
const results = document.querySelector('#record-results');
const searchStatus = document.querySelector('#record-search-status');
const pageLabel = document.querySelector('#record-page');
const prev = document.querySelector('#record-prev');
const next = document.querySelector('#record-next');
const player = document.querySelector('#record-player');
const playerTitle = document.querySelector('#record-player-title');
const playerStatus = document.querySelector('#record-player-status');
const video = document.querySelector('#record-video');
let currentPage = 1;
let pageCount = 0;
let searchSerial = 0;

function formatTime(seconds) { return new Date(Number(seconds) * 1000).toLocaleString('de-DE', {dateStyle: 'short', timeStyle: 'medium'}); }
function duration(start, end) { const n = Math.max(0, Number(end) - Number(start)); return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')} Min.`; }
function stop() { video.pause(); video.removeAttribute('src'); video.load(); player.hidden = true; }

async function search(page = 1) {
  const serial = ++searchSerial;
  const data = new FormData(form);
  const camera = data.get('camera');
  const type = data.get('type');
  if (!data.get('date')) return;
  currentPage = page;
  searchStatus.textContent = 'Suche läuft …';
  results.replaceChildren();
  prev.disabled = next.disabled = true;
  const body = {
    DEV: 'XVR', VER: '1.0', API: 'R.SearchRecord',
    Parameter: {
      Channel: Array.from({length: 8}, (_, index) => camera === 'all' || String(index) === camera ? 'True' : 'False'),
      Type: [1, 2, 4].map(value => type === 'all' || Number(type) === value ? 'True' : 'False'),
      Date: data.get('date'), BeginTime: '00:00:00', EndTime: '23:59:59',
      PageSize: PAGE_SIZE, CurrentPage: page, Reload: 'True'
    }
  };
  try {
    const response = await fetch(SEARCH_URL, {
      method: 'POST', headers: {'Content-Type': 'application/json', Authorization: `Basic ${btoa(`${window.CAMERAS_CONFIG.nvr?.user ?? 'admin'}:${window.CAMERAS_CONFIG.nvr?.password ?? ''}`)}`},
      body: JSON.stringify(body), cache: 'no-store'
    });
    if (!response.ok) throw Error(`NVR-Suche: HTTP ${response.status}`);
    const data = await response.json();
    if (serial !== searchSerial) return;
    if (data.RetCode !== '0' || data.RetDetail !== 'Search Success!') throw Error(data.RetDetail || 'Suche fehlgeschlagen');
    const items = Array.isArray(data.Item) ? data.Item : [];
    pageCount = Math.ceil(Number(data.SearchCnt || items.length) / PAGE_SIZE);
    searchStatus.textContent = `${data.SearchCnt || 0} Aufzeichnungen gefunden`;
    for (const item of items) {
      const row = document.createElement('div'); row.className = 'record-result';
      const info = document.createElement('div'); info.className = 'record-result-text';
      const title = document.createElement('strong'); title.textContent = `${cameraNames[Number(item.Channel)] || `Kamera ${Number(item.Channel) + 1}`} · ${kindNames[item.Type] || 'Aufzeichnung'}`;
      const times = document.createElement('small'); times.textContent = `${formatTime(item.TimeStart)} – ${formatTime(item.TimeEnd)} · ${duration(item.TimeStart, item.TimeEnd)}`;
      const button = document.createElement('button'); button.type = 'button'; button.textContent = 'Ansehen';
      button.addEventListener('click', () => play(item));
      info.append(title, times); row.append(info, button); results.append(row);
    }
    pageLabel.textContent = pageCount ? `Seite ${page} von ${pageCount}` : '';
    prev.disabled = page <= 1; next.disabled = page >= pageCount;
  } catch (error) {
    if (serial !== searchSerial) return;
    searchStatus.textContent = error.message;
    pageLabel.textContent = '';
  }
}

function play(item) {
  stop();
  const channel = Number(item.Channel), start = Number(item.TimeStart), end = Number(item.TimeEnd), type = Number(item.Type);
  playerTitle.textContent = `${cameraNames[channel] || `Kamera ${channel + 1}`} · ${formatTime(start)} · ${kindNames[type] || 'Aufzeichnung'}`;
  playerStatus.textContent = 'Lade Aufzeichnung …';
  playerStatus.hidden = false;
  player.hidden = false;
  video.src = `/archive/play?${new URLSearchParams({channel, start, end, type})}`;
  video.play().catch(() => { playerStatus.textContent = 'Zum Starten auf ▶ im Player tippen'; playerStatus.hidden = false; });
  player.scrollIntoView({block: 'nearest', behavior: 'smooth'});
}

video.addEventListener('playing', () => { playerStatus.hidden = true; });
video.addEventListener('waiting', () => { playerStatus.textContent = 'Lade Videodaten …'; playerStatus.hidden = false; });
video.addEventListener('error', () => { playerStatus.textContent = 'Archiv-Wiedergabe fehlgeschlagen'; playerStatus.hidden = false; });
video.addEventListener('ended', () => { playerStatus.textContent = 'Aufzeichnung beendet'; playerStatus.hidden = false; });
const today = new Date();
form.elements.date.value = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
form.addEventListener('submit', event => { event.preventDefault(); search(1); });
prev.addEventListener('click', () => { if (currentPage > 1) search(currentPage - 1); });
next.addEventListener('click', () => { if (currentPage < pageCount) search(currentPage + 1); });
document.querySelector('#record-stop').addEventListener('click', stop);
document.querySelector('#recordings').addEventListener('toggle', event => { if (!event.target.open) stop(); });
document.addEventListener('visibilitychange', () => { if (document.hidden && !video.paused) video.pause(); });
window.addEventListener('pagehide', stop);
