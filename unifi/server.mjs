// UniFi Protect service:
//   GET /live?camera=key&quality=…           live picture (Protect integration API → RTSPS → ffmpeg → MP4)
//   POST /ptz?camera=key&slot=n              move a PTZ camera to one of its allowed presets (UNIFI_PTZ_PRESETS)
//   GET /api/day?date=YYYY-MM-DD             archive events of one day (via Home Assistant), real Unix seconds
//   GET /thumb?event=…                       preview image of an event (via Home Assistant)
//   GET /play?camera=key&start=…&end=…       archive video, converted to H.264 MP4 (via Home Assistant)
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {Readable} from 'node:stream';
import {spawn} from 'node:child_process';

const protectBase = process.env.PROTECT_BASE_URL?.replace(/\/$/, '');
const protectKey = process.env.PROTECT_API_KEY;
const haBase = process.env.HA_BASE_URL?.replace(/\/$/, '');
const haToken = process.env.HA_TOKEN;
// UNIFI_CAMERAS="key=protectCameraId,key2=protectCameraId2" – keys are used by the web UI (config.js)
const cameras = new Map((process.env.UNIFI_CAMERAS || '')
  .split(',').map(pair => pair.trim().split('=').map(v => v.trim())).filter(([k, v]) => k && v));
if (!cameras.size) console.warn('UNIFI_CAMERAS is empty – no UniFi Protect camera can be streamed');
if (!haBase || !haToken) console.warn('HA_BASE_URL/HA_TOKEN missing – no UniFi archive');
// UNIFI_PTZ_PRESETS="key=0|1|2,key2=0|3" – the preset slots the web UI may move each PTZ camera to.
// Slots count from 0 (the Protect app shows them from 1); -1 is the camera's home position.
const ptzPresets = new Map((process.env.UNIFI_PTZ_PRESETS || '')
  .split(',').map(pair => pair.trim().split('=').map(v => v.trim())).filter(([k, v]) => cameras.has(k) && v)
  .map(([k, v]) => [k, new Set(v.split('|').map(slot => slot.trim()).filter(slot => /^(-1|\d{1,3})$/.test(slot)).map(Number))]));
let active = 0;

// ================================================================ live
// Protect offers up to three RTSPS channels per camera: high (4K here), medium (720p) and low (360p).
// Each live quality takes the matching channel, so small tiles need no 4K decoding.
const CHANNELS = {original: ['high', 'medium', 'low'], balanced: ['medium', 'high', 'low'], compact: ['low', 'medium', 'high']};
// Stream addresses and codecs rarely change; remembering them saves the API call and ffprobe on each start.
const sourceCache = new Map();   // camera id -> {at, streams}
const codecCache = new Map();    // stream address -> codec
const SOURCE_TTL = 10 * 60_000;
// Live streams across all viewers. Most channels are passed on unchanged and cost next to nothing;
// only converted ones (AV1) need real work.
const MAX_LIVE = Number(process.env.UNIFI_MAX_LIVE) || 12;

async function streamUrl(id, quality) {
  const cached = sourceCache.get(id);
  const streams = cached && Date.now() - cached.at < SOURCE_TTL ? cached.streams : await fetchStreams(id);
  sourceCache.set(id, {at: cached?.streams === streams ? cached.at : Date.now(), streams});
  const source = CHANNELS[quality].map(name => streams[name]).find(url => typeof url === 'string' && url.startsWith('rtsps://'));
  if (!source) throw new Error('Kein aktiver RTSPS-Stream');
  return source;
}

function fetchStreams(id) {
  return new Promise((resolve, reject) => {
    if (!protectBase || !protectKey) return reject(new Error('UniFi-Protect-Zugang fehlt'));
    const url = new URL(`${protectBase}/proxy/protect/integration/v1/cameras/${id}/rtsps-stream`);
    const request = https.get(url, {
      headers: {'X-API-Key': protectKey, Accept: 'application/json'},
      // The local UniFi console uses a self-signed management certificate.
      rejectUnauthorized: false,
      timeout: 8000,
    }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error(`UniFi HTTP ${response.statusCode}`)); return; }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; if (body.length > 65536) request.destroy(new Error('Antwort zu groß')); });
      response.on('end', () => {
        try {
          const streams = JSON.parse(body);
          if (!streams || typeof streams !== 'object') throw new Error('Unerwartete Antwort');
          resolve(streams);
        } catch (error) { reject(error); }
      });
    });
    request.on('timeout', () => request.destroy(new Error('UniFi-Zeitüberschreitung')));
    request.on('error', reject);
  });
}

async function codecOf(source) {
  if (codecCache.has(source)) return codecCache.get(source);
  const codec = await probeCodec(source);
  if (codec) codecCache.set(source, codec);
  return codec;
}
function probeCodec(source) {
  return new Promise(resolve => {
    const probe = spawn('ffprobe', [
      // the console's RTSPS certificate is self-signed; newer ffmpeg versions verify it unless told otherwise
      '-v', 'error', '-tls_verify', '0', '-rtsp_transport', 'tcp', '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', source,
    ], {stdio: ['ignore', 'pipe', 'ignore']});
    let output = '';
    const timeout = setTimeout(() => probe.kill('SIGTERM'), 10000);
    probe.stdout.on('data', chunk => { output += chunk; });
    probe.on('error', () => { clearTimeout(timeout); resolve(null); });
    probe.on('close', () => { clearTimeout(timeout); resolve(output.trim()); });
  });
}

async function live(url, response) {
  const id = cameras.get(url.searchParams.get('camera'));
  if (!id) { response.writeHead(404); response.end(); return; }
  const quality = ['original', 'balanced', 'compact'].includes(url.searchParams.get('quality'))
    ? url.searchParams.get('quality') : 'original';
  if (active >= MAX_LIVE) { response.writeHead(429); response.end('Zu viele Streams'); return; }
  active++;
  let source;
  try { source = await streamUrl(id, quality); }
  catch (error) { active--; console.error(`UniFi-Verbindung: ${error.message}`); response.writeHead(502); response.end('UniFi-Stream nicht verfügbar'); return; }
  if (response.destroyed) { active--; return; }
  let codec = await codecOf(source);
  // a channel that has to be converted anyway (AV1) is taken from 720p instead of 4K: far less work, same result
  if (codec !== 'h264' && quality === 'original') {
    try { source = await streamUrl(id, 'balanced'); codec = await codecOf(source); } catch { /* keep the first */ }
  }
  if (response.destroyed) { active--; return; }

  // H.264 channels go out unchanged; others (AV1 at the Einfahrt) are converted to the size of the quality
  const encode = codec === 'h264' ? ['-c:v', 'copy']
    : quality === 'compact'
    ? ['-vf', 'fps=7,scale=w=min(480\\,iw):h=-2', '-c:v', 'libx264', '-preset', 'veryfast',
      '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-b:v', '320k', '-maxrate', '400k',
      '-bufsize', '640k', '-g', '14']
    : quality === 'balanced'
      ? ['-vf', 'fps=10,scale=w=min(800\\,iw):h=-2', '-c:v', 'libx264', '-preset', 'veryfast',
        '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-b:v', '700k', '-maxrate', '850k',
        '-bufsize', '1400k', '-g', '20']
      : ['-vf', 'fps=15,scale=w=min(1280\\,iw):h=-2', '-c:v', 'libx264', '-preset', 'veryfast',
        '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-g', '30'];
  const ffmpeg = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-tls_verify', '0', '-rtsp_transport', 'tcp', '-i', source,
    '-an', ...encode,
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1',
  ], {stdio: ['ignore', 'pipe', 'pipe']});
  let done = false;
  function finish() { if (done) return; done = true; active--; }
  ffmpeg.stdout.on('data', chunk => {
    if (!response.headersSent) response.writeHead(200, {'Content-Type': 'video/mp4', 'Cache-Control': 'no-store'});
    if (!response.write(chunk)) ffmpeg.stdout.pause();
  });
  response.on('drain', () => ffmpeg.stdout.resume());
  ffmpeg.stderr.on('data', chunk => console.error(`UniFi ffmpeg: ${String(chunk).trim().replaceAll(source, '[stream]')}`));
  ffmpeg.on('error', error => { console.error(`UniFi ffmpeg: ${error.message}`); if (!response.headersSent) response.writeHead(502); response.end(); finish(); });
  ffmpeg.on('close', code => { if (code && !done) { console.error(`UniFi ffmpeg beendet mit ${code}`); sourceCache.delete(id); } if (!response.writableEnded) response.end(); finish(); });
  response.on('close', () => {
    // A paused ffmpeg can hang in a full pipe and ignore SIGTERM: close the pipe and make sure it ends.
    if (!response.writableEnded && ffmpeg.exitCode === null) {
      ffmpeg.stdout.destroy();
      ffmpeg.kill('SIGTERM');
      setTimeout(() => { if (ffmpeg.exitCode === null) ffmpeg.kill('SIGKILL'); }, 3000).unref();
    }
    finish();
  });
}

// ================================================================ archive via Home Assistant
const MAX_ARCHIVE_SECONDS = 120;    // one part; the browser chains parts
const MAX_ARCHIVE_PLAYBACKS = 2;
const archivePlaybacks = new Set(); // oldest first; a new playback replaces the oldest

// ---- Home Assistant WebSocket (one connection, reopened when needed)
let haSocket = null;
let haReady = null;
let haSerial = 0;
const haPending = new Map();

function haConnect() {
  if (haReady) return haReady;
  haReady = new Promise((resolve, reject) => {
    const ws = new WebSocket(`${haBase.replace(/^http/, 'ws')}/api/websocket`);
    const timer = setTimeout(() => { ws.close(); reject(new Error('Home Assistant antwortet nicht')); }, 10000);
    ws.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.type === 'auth_required') ws.send(JSON.stringify({type: 'auth', access_token: haToken}));
      else if (message.type === 'auth_ok') { clearTimeout(timer); haSocket = ws; resolve(ws); }
      else if (message.type === 'auth_invalid') { clearTimeout(timer); reject(new Error('Home-Assistant-Token ungültig')); }
      else if (message.id && haPending.has(message.id)) {
        const {resolve: done, reject: failed, timer: callTimer} = haPending.get(message.id);
        haPending.delete(message.id); clearTimeout(callTimer);
        message.success ? done(message.result) : failed(new Error(message.error?.message || 'Home-Assistant-Fehler'));
      }
    };
    ws.onclose = () => {
      clearTimeout(timer); haSocket = null; haReady = null;
      for (const {reject: failed, timer: callTimer} of haPending.values()) { clearTimeout(callTimer); failed(new Error('Verbindung zu Home Assistant getrennt')); }
      haPending.clear();
      reject(new Error('Verbindung zu Home Assistant getrennt'));
    };
    ws.onerror = () => {};
  });
  haReady.catch(() => { haReady = null; });
  return haReady;
}

async function haCall(message) {
  const ws = await haConnect();
  return new Promise((resolve, reject) => {
    const id = ++haSerial;
    const timer = setTimeout(() => { haPending.delete(id); reject(new Error('Home-Assistant-Zeitüberschreitung')); }, 20000);
    haPending.set(id, {resolve, reject, timer});
    ws.send(JSON.stringify({id, ...message}));
  });
}

function haFetch(path, signal) {
  return fetch(`${haBase}${path}`, {headers: {Authorization: `Bearer ${haToken}`}, signal});
}

// ---- time: HA writes event times as wall clock in its own time zone
let haZone = null;
async function zone() {
  if (!haZone) haZone = (await haCall({type: 'get_config'})).time_zone || 'UTC';
  return haZone;
}
function wallToUnix(zoneName, year, month, day, hour, minute, second) {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: zoneName, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const offsetAt = seconds => {
    const p = Object.fromEntries(format.formatToParts(new Date(seconds * 1000)).map(x => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000 - seconds;
  };
  const wall = Date.UTC(year, month - 1, day, hour, minute, second) / 1000;
  return wall - offsetAt(wall - offsetAt(wall));
}

// ---- events of one day
let nvrId = null;
async function protectNvr() {
  if (!nvrId) {
    const root = await haCall({type: 'media_source/browse_media', media_content_id: 'media-source://unifiprotect'});
    const match = /^media-source:\/\/unifiprotect\/([^:]+)/.exec(root.media_content_id || '')
      || /^media-source:\/\/unifiprotect\/([^:]+)/.exec(root.children?.[0]?.media_content_id || '');
    if (!match) throw new Error('UniFi Protect ist in Home Assistant nicht eingerichtet');
    nvrId = match[1];
  }
  return nvrId;
}

const KINDS = [
  ['person', /person/i], ['vehicle', /vehicle/i], ['animal', /animal/i], ['face', /face/i],
  ['licensePlate', /license/i], ['package', /package/i], ['audio', /audio/i], ['ring', /ring/i], ['motion', /motion/i],
];
// "11/28/26 18:54:20 1m 30s Object Detection - Face, Person"
function parseEvent(child, zoneName) {
  const id = /:event:(.+)$/.exec(child.media_content_id || '')?.[1];
  const match = /^(\d{2})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2}) ((?:\d+[hms] ?)*)(.*)$/.exec(child.title || '');
  if (!id || !match) return null;
  const [, month, day, year, hour, minute, second, length, label] = match;
  const start = wallToUnix(zoneName, 2000 + Number(year), Number(month), Number(day), Number(hour), Number(minute), Number(second));
  let seconds = 0;
  for (const [, value, unit] of length.matchAll(/(\d+)([hms])/g)) seconds += Number(value) * {h: 3600, m: 60, s: 1}[unit];
  const kinds = KINDS.filter(([, pattern]) => pattern.test(label)).map(([kind]) => kind);
  return {event: id, start, end: start + Math.max(seconds, 1) + 1, kinds: kinds.length ? kinds : ['motion'], label: label.trim()};
}

const dayCache = new Map();   // date -> {at, promise}
async function searchDay(date) {
  const [year, month, day] = date.split('-').map(Number);
  const [nvr, zoneName] = await Promise.all([protectNvr(), zone()]);
  const lists = await Promise.all([...cameras].map(async ([key, cameraId]) => {
    const folder = await haCall({type: 'media_source/browse_media', media_content_id: `media-source://unifiprotect/${nvr}:browse:${cameraId}:all:range:${year}:${month}:${day}`});
    return (folder.children || []).map(child => parseEvent(child, zoneName)).filter(Boolean)
      .map(item => ({...item, camera: `unifi:${key}`, key}));
  }));
  return lists.flat().sort((a, b) => b.start - a.start);
}
function day(date) {
  const cached = dayCache.get(date);
  const recent = Date.parse(`${date}T00:00:00Z`) >= Date.now() - 2 * 86400_000;
  if (cached && Date.now() - cached.at < (recent ? 20_000 : 10 * 60_000)) return cached.promise;
  const promise = searchDay(date);
  dayCache.set(date, {at: Date.now(), promise});
  promise.catch(() => dayCache.delete(date));
  if (dayCache.size > 40) dayCache.delete(dayCache.keys().next().value);
  return promise;
}

// ---- preview image
async function thumb(url, response) {
  const event = url.searchParams.get('event') || '';
  if (!/^[\w-]{8,64}$/.test(event)) { response.writeHead(400); response.end(); return; }
  try {
    const upstream = await haFetch(`/api/unifiprotect/thumbnail/${await protectNvr()}/${event}`, AbortSignal.timeout(15000));
    if (!upstream.ok) throw new Error(`HTTP ${upstream.status}`);
    response.writeHead(200, {'Content-Type': upstream.headers.get('content-type') || 'image/jpeg', 'Cache-Control': 'max-age=31536000, immutable'});
    response.end(Buffer.from(await upstream.arrayBuffer()));
  } catch (error) {
    console.error(`UniFi-Vorschau ${event}: ${error.message}`);
    response.writeHead(404, {'Cache-Control': 'no-store'}); response.end();
  }
}


// ?download=<file name> turns a clip into a file download
function downloadName(url) {
  const name = (url.searchParams.get('download') || '').replace(/[\x00-\x1f\x7f"\\/:*?<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!name) return '';
  const file = /\.mp4$/i.test(name) ? name : `${name}.mp4`;
  return `attachment; filename="${file.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(file)}`;
}
// ---- archive video: Protect exports 4K AV1 with the index at the end, so it is downloaded
// first (fast inside the LAN) and then converted to fragmented H.264 for the browser.
async function play(url, response) {
  const key = url.searchParams.get('camera');
  const cameraId = cameras.get(key);
  const start = Number(url.searchParams.get('start')), end = Number(url.searchParams.get('end'));
  if (!cameraId || !Number.isInteger(start) || !Number.isInteger(end) || end <= start || end - start > MAX_ARCHIVE_SECONDS) {
    response.writeHead(400); response.end('Ungültiger Clip'); return;
  }
  while (archivePlaybacks.size >= MAX_ARCHIVE_PLAYBACKS) archivePlaybacks.values().next().value.cancel();
  const disposition = downloadName(url);
  if (disposition) response.setHeader('Content-Disposition', disposition);
  const label = `archiv ${key} ${end - start}s`;
  const startedAt = Date.now();
  const abort = new AbortController();
  const temp = `/tmp/archive-${process.pid}-${startedAt}-${Math.random().toString(36).slice(2, 8)}.mp4`;
  let ffmpeg = null, done = false;
  const entry = {cancel: () => stop('durch neuere Wiedergabe ersetzt')};
  archivePlaybacks.add(entry);
  function stop(reason) {
    if (done) return;
    done = true; archivePlaybacks.delete(entry);
    abort.abort(); ffmpeg?.kill('SIGTERM');
    fs.rm(temp, {force: true}).catch(() => {});
    if (reason) {
      console.log(`${label}: ${reason}`);
      if (!response.headersSent) { response.writeHead(502, {'Content-Type': 'text/plain; charset=utf-8'}); response.end('Archiv-Wiedergabe fehlgeschlagen'); }
      else response.destroy();
    }
  }
  response.on('close', () => { if (!response.writableEnded) stop(); });
  try {
    const iso = seconds => new Date(seconds * 1000).toISOString().replace('.000Z', '+00:00');
    const upstream = await haFetch(`/api/unifiprotect/video/${await protectNvr()}/${cameraId}/${iso(start)}/${iso(end)}`, abort.signal);
    if (!upstream.ok) throw new Error(`Home Assistant HTTP ${upstream.status}`);
    await pipeline(Readable.fromWeb(upstream.body), createWriteStream(temp), {signal: abort.signal});
    if (done) return;
    console.log(`${label}: geladen nach ${Date.now() - startedAt} ms`);
    ffmpeg = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', temp,
      '-an', '-vf', 'fps=15,scale=w=min(1280\\,iw):h=-2', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
      '-crf', '27', '-maxrate', '3M', '-bufsize', '6M', '-pix_fmt', 'yuv420p', '-g', '30',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1',
    ], {stdio: ['ignore', 'pipe', 'pipe']});
    ffmpeg.stdout.on('data', chunk => {
      if (!response.headersSent) {
        console.log(`${label}: erstes Bild nach ${Date.now() - startedAt} ms`);
        response.writeHead(200, {'Content-Type': 'video/mp4', 'Cache-Control': 'no-store', 'Accept-Ranges': 'none'});
      }
      if (!response.write(chunk)) ffmpeg.stdout.pause();
    });
    response.on('drain', () => ffmpeg?.stdout.resume());
    ffmpeg.stderr.on('data', chunk => console.error(`UniFi-Archiv ffmpeg: ${String(chunk).trim()}`));
    ffmpeg.on('error', error => stop(error.message));
    ffmpeg.on('close', code => {
      if (done) return;
      if (code) return stop(`ffmpeg beendet mit ${code}`);
      if (!response.writableEnded) response.end();
      console.log(`${label}: fertig nach ${Date.now() - startedAt} ms`);
      stop();
    });
  } catch (error) {
    if (!done) stop(error.message);
  }
}

// ================================================================ PTZ
// The integration API only knows presets (and patrols): there is no call for free movement or zoom.
function gotoPreset(id, slot) {
  return new Promise((resolve, reject) => {
    if (!protectBase || !protectKey) return reject(new Error('UniFi-Protect-Zugang fehlt'));
    const request = https.request(new URL(`${protectBase}/proxy/protect/integration/v1/cameras/${id}/ptz/goto/${slot}`), {
      method: 'POST',
      headers: {'X-API-Key': protectKey, Accept: 'application/json', 'Content-Length': 0},
      rejectUnauthorized: false,
      timeout: 6000,
    }, response => {
      response.resume();
      if (response.statusCode >= 200 && response.statusCode < 300) resolve();
      else reject(new Error(`UniFi HTTP ${response.statusCode}`));
    });
    request.on('timeout', () => request.destroy(new Error('UniFi-Zeitüberschreitung')));
    request.on('error', reject);
    request.end();
  });
}

async function ptz(request, url, response) {
  // Only the page itself may move a camera: a request sent by another website carries that site's Origin.
  const origin = request.headers.origin;
  if (origin) {
    const own = String(request.headers['x-forwarded-host'] || request.headers.host || '').split(',')[0].trim();
    let host = null;
    try { host = new URL(origin).host; } catch { /* not an address */ }
    if (!host || host !== own) return sendJson(response, 403, {error: 'Fremde Herkunft'});
  }
  const key = url.searchParams.get('camera');
  const slot = Number(url.searchParams.get('slot'));
  const allowed = ptzPresets.get(key);
  if (!allowed || !/^(-1|\d{1,3})$/.test(url.searchParams.get('slot') || '') || !allowed.has(slot)) {
    return sendJson(response, 404, {error: 'Unbekannte Kamera oder Position'});
  }
  try { await gotoPreset(cameras.get(key), slot); return sendJson(response, 200, {ok: true}); }
  catch (error) { console.error(`UniFi-PTZ ${key}/${slot}: ${error.message}`); return sendJson(response, 502, {error: 'Kamera nicht erreichbar'}); }
}

// ================================================================ HTTP
function sendJson(response, status, value) {
  response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
  response.end(JSON.stringify(value));
}

http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/ptz') {
    if (request.method !== 'POST') { response.writeHead(405, {Allow: 'POST'}); response.end(); return; }
    request.resume();
    return ptz(request, url, response);
  }
  if (request.method !== 'GET') { response.writeHead(405); response.end(); return; }
  if (url.pathname === '/health') { response.writeHead(200, {'Content-Type': 'text/plain'}); response.end('ok'); return; }
  if (url.pathname === '/live') return live(url, response);
  if ((url.pathname === '/api/day' || url.pathname === '/thumb' || url.pathname === '/play') && (!haBase || !haToken)) {
    return sendJson(response, 503, {error: 'UniFi-Archiv nicht eingerichtet (HA_BASE_URL/HA_TOKEN)'});
  }
  if (url.pathname === '/api/day') {
    const date = url.searchParams.get('date') || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendJson(response, 400, {error: 'Ungültiges Datum'});
    try {
      const items = await day(date);
      return sendJson(response, 200, {date, items: items.map(({key, ...item}) => item)});
    } catch (error) { return sendJson(response, 502, {error: `UniFi-Archiv: ${error.message}`}); }
  }
  if (url.pathname === '/thumb') return thumb(url, response);
  if (url.pathname === '/play') return play(url, response);
  response.writeHead(404); response.end();
}).listen(3000, '0.0.0.0', () => console.log('UniFi-Dienst auf Port 3000'));
