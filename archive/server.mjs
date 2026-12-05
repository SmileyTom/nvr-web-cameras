// Archive service for KP2P NVRs:
//   GET /api/day?date=YYYY-MM-DD   recordings of one day (searched on the NVR, cached); all times are real Unix seconds
//   GET /play?channel&start&end&type[&id]   clip as fragmented H.264 MP4
//   GET /api/clip?id=…             real start (ms) of a clip started with that id
//   GET /thumb?channel&start&end&type      cached preview image (JPEG)
//   GET /snapshot?channel=N                current still image of the live substream (JPEG)
//   GET /api/analysis?date=YYYY-MM-DD      KI-Nachtanalyse der Nacht, die an diesem Morgen endet (analysis.mjs)
import http from 'node:http';
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {startAnalysis} from './analysis.mjs';

const host = process.env.NVR_HOST;
if (!host) { console.error('NVR_HOST is required (IP or hostname of the NVR)'); process.exit(1); }
const port = Number(process.env.PORT || 3000);
const nvrUser = process.env.NVR_USER ?? 'admin';
const nvrPassword = process.env.NVR_PASSWORD ?? '';
const channels = (process.env.NVR_CHANNELS || '0,1,2,3').split(',').map(Number).filter(Number.isInteger);
const thumbDir = path.join(process.env.CACHE_DIR || '/cache', 'thumbs');
const thumbDays = Number(process.env.THUMB_DAYS || 30);
const backgroundThumbs = process.env.THUMBS_BACKGROUND !== '0';
// The NVR counts time as its local wall clock written as if it were UTC. The API speaks real Unix time.
const nvrZone = process.env.NVR_TIMEZONE || 'Europe/Berlin';
const MAX_PLAYBACKS = 2;
const MAX_CLIP_SECONDS = 900;
const SEARCH_PAGE = 500;

const OPEN_PREFIX = hex('d9ffcc028c38eed2d199ac6026947fae');
const OPEN_REPLY = hex('96d5390d12fcbe8f4790d932ccd849f3');
const TRANSPORT = hex('cefaeffe');
const IOT_MAGIC = hex('abbccdde');
const KEY = new TextEncoder().encode('~!JUAN*&Vision-=');
let activePlaybacks = 0;
const playbacks = new Set();   // oldest first; a new playback replaces the oldest when the limit is reached
let abortThumb = null;   // stops a preview image being made, so playback gets the NVR to itself

function hex(value) { return Uint8Array.from(value.match(/../g), part => parseInt(part, 16)); }
function u32(value) { const out = new Uint8Array(4); new DataView(out.buffer).setUint32(0, value, true); return out; }
function num(bytes, offset) { return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true); }
function concat(...parts) { const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0)); let at = 0; for (const part of parts) { out.set(part, at); at += part.length; } return out; }
function equal(a, b) { return a.length === b.length && a.every((value, index) => value === b[index]); }
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function nalTypes(bytes) {
  const types = new Set();
  for (let at = 0; at < bytes.length - 4; at++) {
    if (bytes[at] !== 0 || bytes[at + 1] !== 0) continue;
    const header = bytes[at + 2] === 1 ? at + 3 : bytes[at + 2] === 0 && bytes[at + 3] === 1 ? at + 4 : -1;
    if (header < 0 || header >= bytes.length) continue;
    types.add((bytes[header] >> 1) & 63);
    at = header;
  }
  return types;
}
async function encryptName(value) {
  const padded = new Uint8Array(32); padded.set(new TextEncoder().encode(value));
  const secret = await crypto.subtle.importKey('raw', KEY, {name: 'AES-CBC'}, false, ['encrypt']);
  const out = new Uint8Array(32);
  for (let at = 0; at < 32; at += 16) {
    const block = await crypto.subtle.encrypt({name: 'AES-CBC', iv: new Uint8Array(16)}, secret, padded.slice(at, at + 16));
    out.set(new Uint8Array(block).slice(0, 16), at);
  }
  return out;
}

const zoneFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: nvrZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
function zoneOffset(seconds) {   // wall clock minus UTC at that instant, in seconds
  const part = Object.fromEntries(zoneFormat.formatToParts(new Date(seconds * 1000)).map(p => [p.type, Number(p.value)]));
  return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second) / 1000 - Math.floor(seconds);
}
function fromNvr(value) { return value - zoneOffset(value - zoneOffset(value)); }
function toNvr(seconds) { return seconds + zoneOffset(seconds); }

// ---------------------------------------------------------------- KP2P replay
function replayRequest(channel, start, end, type) {
  const body = new Uint8Array(52), view = new DataView(body.buffer);
  view.setUint32(0, 3, true);
  body[8 + Math.floor(channel / 8)] |= 1 << (channel % 8);
  view.setUint32(24, type, true);
  view.setUint32(32, start, true);
  view.setUint32(36, end, true);
  return body;
}

// Opens a replay session and hands every H.265 frame (starting with a complete keyframe) to onFrame.
// The NVR starts at the keyframe before `start`, i.e. up to ~20 s early. Returns stop().
// Large frames (daytime keyframes) arrive in several packets: only the first carries the frame
// header, the following ones are plain data and belong to that frame.
function replay(channel, start, end, type, {onFrame, onEnd, onError}) {
  const sid = 1 + Math.floor(Math.random() * 10000);
  let stage = 'arq', ticket = 0, stopped = false, started = false, serial = Promise.resolve();
  let assembling = null;   // {keep, parts, timestamp, key}
  const ws = new WebSocket(`ws://${host}:10000/`); ws.binaryType = 'arraybuffer';
  const ping = setInterval(() => { if (stage === 'replay') send(17, new Uint8Array(96)); }, 10000);

  function api(cmd, payload) { return concat(u32(0x4b503250), u32(1), u32(++ticket), u32(cmd), u32(0), u32(payload.length), payload); }
  function iot(cmd, payload) { return concat(IOT_MAGIC, u32(cmd), u32(1), u32(0), u32(sid), u32(0), u32(0), u32(payload.length), payload); }
  function send(cmd, payload) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const packet = iot(cmd, payload);
    ws.send(concat(TRANSPORT, u32(packet.length))); ws.send(packet);
  }
  function stop() {
    if (stopped) return;
    stopped = true; clearInterval(ping);
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
  }
  function fail(error) { if (stopped) return; stop(); onError(error); }
  function flush() {
    const frame = assembling;
    assembling = null;
    if (!frame?.keep || stopped) return;
    const bytes = frame.parts.length === 1 ? frame.parts[0] : concat(...frame.parts);
    if (!started) {
      if (!frame.key) return;
      const types = nalTypes(bytes);
      if (![32, 33, 34].every(t => types.has(t)) || ![19, 20, 21].some(t => types.has(t))) return;
      started = true;
    }
    onFrame(bytes, frame.timestamp, frame.key);
  }
  async function handle(data) {
    if (stopped) return;
    const bytes = new Uint8Array(data);
    if (stage === 'arq' && equal(bytes, OPEN_REPLY)) { stage = 'link'; send(20, concat(u32(sid), u32(0))); return; }
    if (bytes.length < 32 || !equal(bytes.slice(0, 4), IOT_MAGIC)) return;
    const cmd = num(bytes, 4), error = new DataView(bytes.buffer).getInt32(24, true);
    let payload = bytes.slice(32, 32 + num(bytes, 28));
    if (cmd === 21 && stage === 'link') {
      if (error) throw new Error(`NVR-Verbindung ${error}`);
      stage = 'auth'; send(19, api(10, concat(await encryptName(nvrUser), await encryptName(nvrPassword)))); return;
    }
    if (cmd !== 19 && cmd !== 43 || !payload.length) return;
    const magic = payload.length >= 4 ? num(payload, 0) : 0;
    if (magic === 0x4b503250 && payload.length >= 24) {
      const result = new DataView(payload.buffer, payload.byteOffset).getInt32(16, true);
      if (result) throw new Error(`NVR-Antwort ${result}`);
      if (num(payload, 12) === 11 && stage === 'auth') { stage = 'replay'; send(19, api(40, replayRequest(channel, start, end, type))); }
      return;
    }
    if (magic !== 0x4652414e && magic !== 0x4652414d) {
      if (assembling?.keep) assembling.parts.push(payload);   // rest of a large frame
      return;
    }
    flush();
    if (magic === 0x4652414e) payload = payload.slice(40);
    const frameType = payload.length >= 65 ? num(payload, 24) : 0;
    // The NVR may interleave the H.264 substream with the H.265 main stream; use the main stream only.
    const keep = payload.length >= 65 && num(payload, 8) === 1 && num(payload, 28) === channel
      && (frameType === 1 || frameType === 2) && new TextDecoder().decode(payload.slice(40, 48)).startsWith('H265');
    assembling = {
      keep, parts: keep ? [payload.slice(64)] : [], key: frameType === 1,
      timestamp: keep ? Number(new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getBigUint64(16, true)) : 0,
    };
  }
  ws.onopen = () => ws.send(concat(OPEN_PREFIX, u32(sid)));
  ws.onmessage = event => { serial = serial.then(() => handle(event.data)).catch(fail); };
  ws.onerror = () => fail(new Error('NVR-WebSocket-Fehler'));
  ws.onclose = () => { serial = serial.then(() => { if (!stopped) { flush(); stop(); onEnd(); } }); };
  return stop;
}

// ---------------------------------------------------------------- live still images
// GET /snapshot?channel=N: a JPEG of the live substream (e.g. for the walltablet). The first request opens a
// live session; while images keep being asked for, the substream is decoded and the newest picture (about one
// per second) is kept. Decoding every frame, not just keyframes, matters: some cameras send a keyframe only
// every ~8 s. 30 s without a request closes the session.
const SNAPSHOT_IDLE_MS = 30_000;
const snapshotSessions = new Map();   // channel -> session

function liveFrames(channel, onFrame, onError) {
  const sid = 1 + Math.floor(Math.random() * 10000);
  let stage = 'arq', ticket = 0, stopped = false, serial = Promise.resolve(), partial = null;
  const ws = new WebSocket(`ws://${host}:10000/`); ws.binaryType = 'arraybuffer';
  const ping = setInterval(() => { if (stage === 'stream') send(17, new Uint8Array(96)); }, 10000);
  function api(cmd, payload) { return concat(u32(0x4b503250), u32(1), u32(++ticket), u32(cmd), u32(0), u32(payload.length), payload); }
  function send(cmd, payload) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const packet = concat(IOT_MAGIC, u32(cmd), u32(1), u32(0), u32(sid), u32(0), u32(0), u32(payload.length), payload);
    ws.send(concat(TRANSPORT, u32(packet.length))); ws.send(packet);
  }
  function stop() {
    if (stopped) return;
    stopped = true; clearInterval(ping);
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
  }
  function fail(error) { if (stopped) return; stop(); onError(error); }
  function frame(bytes) {   // bytes start with the 56 byte FRAM header
    if (bytes.length < 56 || num(bytes, 0) !== 0x4652414d) return;
    const type = num(bytes, 24);
    if (type !== 1 && type !== 2) return;
    const data = bytes.slice(56, 56 + num(bytes, 12));
    const key = type === 1 && [32, 33, 34].every(t => nalTypes(data).has(t));
    onFrame(data, key);
  }
  async function handle(raw) {
    if (stopped) return;
    const bytes = new Uint8Array(raw);
    if (stage === 'arq' && equal(bytes, OPEN_REPLY)) { stage = 'link'; send(20, concat(u32(sid), u32(0))); return; }
    if (bytes.length < 32 || !equal(bytes.slice(0, 4), IOT_MAGIC)) return;
    const cmd = num(bytes, 4), error = new DataView(bytes.buffer).getInt32(24, true);
    const payload = bytes.slice(32, 32 + num(bytes, 28));
    if (cmd === 21 && stage === 'link') {
      if (error) throw new Error(`NVR-Verbindung ${error}`);
      stage = 'auth'; send(19, api(10, concat(await encryptName(nvrUser), await encryptName(nvrPassword)))); return;
    }
    if (cmd !== 19 && cmd !== 43 || payload.length < 4) return;
    const magic = num(payload, 0);
    // frames larger than one 64 KB packet continue in packets without a header
    if (partial) {
      if (magic !== 0x4652414e && magic !== 0x4652414d && magic !== 0x4b503250) {
        partial.parts.push(payload); partial.size += payload.length;
        if (partial.size >= partial.need) { const whole = concat(...partial.parts); partial = null; frame(whole.slice(40)); }
        return;
      }
      partial = null;
    }
    if (magic === 0x4b503250) {
      if (payload.length < 24) return;
      const result = new DataView(payload.buffer, payload.byteOffset).getInt32(16, true);
      if (result) throw new Error(`NVR-Antwort ${result}`);
      if (num(payload, 12) === 11 && stage === 'auth') { stage = 'opening'; send(19, api(30, concat(u32(channel), u32(1), u32(2)))); }
      else if (num(payload, 12) === 31 && stage === 'opening') stage = 'stream';
      return;
    }
    if (magic === 0x4652414e && payload.length >= 96 && num(payload, 40) === 0x4652414d) {
      const need = 40 + 56 + num(payload, 52) + 8;
      if (payload.length < need && need < 4_000_000) { partial = {parts: [payload], size: payload.length, need}; return; }
      frame(payload.slice(40));
    } else if (magic === 0x4652414d) frame(payload);
  }
  ws.onopen = () => ws.send(concat(OPEN_PREFIX, u32(sid)));
  ws.onmessage = event => { serial = serial.then(() => handle(event.data)).catch(fail); };
  ws.onerror = () => fail(new Error('NVR-WebSocket-Fehler'));
  ws.onclose = () => { if (!stopped) fail(new Error('NVR-Verbindung geschlossen')); };
  return stop;
}

function snapshotSession(channel) {
  let session = snapshotSessions.get(channel);
  if (session) return session;
  session = {jpeg: null, waiters: [], idle: null, ffmpeg: null, synced: false};
  const close = error => {
    if (snapshotSessions.get(channel) !== session) return;
    snapshotSessions.delete(channel); clearTimeout(session.idle); session.stop();
    session.ffmpeg?.kill('SIGKILL');
    for (const waiter of session.waiters.splice(0)) waiter.reject(error || new Error('Sitzung beendet'));
  };
  const startDecoder = () => {
    // wall clock timestamps: the raw stream has none, and fps=1 then means one picture per real second
    const ffmpeg = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin',
      '-probesize', '32768', '-analyzeduration', '0', '-flags', 'low_delay',
      '-use_wallclock_as_timestamps', '1', '-f', 'hevc', '-i', 'pipe:0',
      '-vf', 'fps=1', '-q:v', '4', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'], {stdio: ['pipe', 'pipe', 'ignore']});
    let buffer = Buffer.alloc(0);
    ffmpeg.stdout.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {   // each picture is one complete JPEG; FF D9 (end of image) cannot occur inside one
        const end = buffer.indexOf(Buffer.from([0xff, 0xd9]));
        if (end < 0) break;
        const start = buffer.indexOf(Buffer.from([0xff, 0xd8]));
        if (start >= 0 && start < end) {
          session.jpeg = buffer.subarray(start, end + 2);
          for (const waiter of session.waiters.splice(0)) waiter.resolve();
        }
        buffer = buffer.subarray(end + 2);
      }
      if (buffer.length > 4_000_000) buffer = Buffer.alloc(0);
    });
    ffmpeg.stdin.on('error', () => {});
    ffmpeg.on('error', error => close(error));
    ffmpeg.on('close', () => { if (session.ffmpeg === ffmpeg) close(new Error('Decoder beendet')); });
    session.ffmpeg = ffmpeg;
  };
  session.stop = liveFrames(channel, (data, key) => {
    if (!session.synced && !key) return;   // decoding starts at a keyframe
    if (!session.ffmpeg) startDecoder();
    // a decoder that falls behind skips ahead to the next keyframe instead of piling up old pictures
    if (session.ffmpeg.stdin.writableLength > 2_000_000) { session.synced = false; return; }
    session.synced = true;
    session.ffmpeg.stdin.write(data);
  }, error => { console.error(`snapshot ch=${channel}: ${error.message}`); close(error); });
  session.touch = () => { clearTimeout(session.idle); session.idle = setTimeout(() => close(), SNAPSHOT_IDLE_MS); };
  snapshotSessions.set(channel, session);
  return session;
}

async function snapshot(channel) {
  const session = snapshotSession(channel);
  session.touch();
  if (!session.jpeg) {
    await new Promise((resolve, reject) => {
      const waiter = {resolve, reject};
      session.waiters.push(waiter);
      setTimeout(() => { const at = session.waiters.indexOf(waiter); if (at >= 0) { session.waiters.splice(at, 1); reject(new Error('Kein Bild vom NVR')); } }, 8000);
    });
  }
  return session.jpeg;
}

// ---------------------------------------------------------------- clip playback
const clipStarts = new Map();   // id -> {first, at}
setInterval(() => { for (const [id, info] of clipStarts) if (Date.now() - info.at > 30 * 60_000) clipStarts.delete(id); }, 60_000).unref();


// ?download=<file name> turns a clip into a file download
function downloadName(url) {
  const name = (url.searchParams.get('download') || '').replace(/[\x00-\x1f\x7f"\\/:*?<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!name) return '';
  const file = /\.mp4$/i.test(name) ? name : `${name}.mp4`;
  return `attachment; filename="${file.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(file)}`;
}
function streamClip(response, channel, start, end, type, id) {
  activePlaybacks++;
  abortThumb?.();
  const startedAt = Date.now();
  const label = `play ch=${channel} ${end - start}s`;
  console.log(`${label}: angefordert (${activePlaybacks} aktiv)`);
  const entry = {cancel: () => fail(new Error('durch neuere Wiedergabe ersetzt'))};
  playbacks.add(entry);
  let ffmpeg = null, done = false, endWhenDrained = false, first, frames = 0, pendingBytes = 0;
  const pending = [], probe = [];
  const timeout = setTimeout(() => fail(new Error('NVR-Zeitüberschreitung')), Math.min(20 * 60_000, Math.max(60_000, (end - start + 60) * 1000)));
  // The NVR sometimes ignores a session opened right after others were dropped; open it again then.
  let attempts = 1;
  let stopReplay = replay(channel, start, end, type, {onFrame, onEnd: closeInput, onError: fail});
  let watchdog = setTimeout(reopen, 8000);
  function reopen() {
    if (done || first !== undefined) return;
    if (attempts >= 3) return fail(new Error('NVR liefert keine Bilder'));
    attempts++;
    console.log(`${label}: kein Bild, neuer Versuch ${attempts}`);
    stopReplay();
    stopReplay = replay(channel, start, end, type, {onFrame, onEnd: closeInput, onError: fail});
    watchdog = setTimeout(reopen, 8000);
  }

  function onFrame(frame, timestamp) {
    if (done || endWhenDrained) return;
    if (first === undefined) {
      first = timestamp;
      clearTimeout(watchdog);
      console.log(`${label}: erstes Bild nach ${Date.now() - startedAt} ms, ${((start * 1000 - first) / 1000).toFixed(1)} s Vorlauf`);
      if (id) clipStarts.set(id, {first: Math.round(fromNvr(first / 1000) * 1000), at: Date.now()});
    }
    if (++frames > 200_000) return fail(new Error('Clip ist zu lang'));
    if (ffmpeg) push(frame);
    else {
      // collect a few frames to measure the real frame rate before starting ffmpeg
      probe.push([frame, timestamp]);
      if (probe.length >= 8 || timestamp - first >= 1500) startFfmpeg();
    }
    if (timestamp >= end * 1000) closeInput();
  }
  function startFfmpeg() {
    let fps = 15;
    if (probe.length >= 3) {
      const span = probe.at(-1)[1] - probe[0][1];
      if (span > 0) fps = Math.min(30, Math.max(1, Math.round((probe.length - 1) * 1000 / span)));
    }
    ffmpeg = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'hevc', '-framerate', String(fps), '-i', 'pipe:0',
      '-an', '-vf', 'scale=-2:720', '-c:v', 'libx264', '-preset', 'ultrafast',
      '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-g', String(fps * 2),
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', 'pipe:1',
    ], {stdio: ['pipe', 'pipe', 'pipe']});
    ffmpeg.stdin.on('drain', drainPending);
    ffmpeg.stdin.on('error', error => { if (!done) fail(error); });
    ffmpeg.stdout.on('data', chunk => {
      if (!response.headersSent) {
        response.writeHead(200, {'Content-Type': 'video/mp4', 'Cache-Control': 'no-store', 'Accept-Ranges': 'none'});
      }
      response.write(chunk);
    });
    ffmpeg.stderr.on('data', chunk => console.error(String(chunk).trim()));
    ffmpeg.on('error', error => { if (!done) fail(error); });
    ffmpeg.on('close', code => {
      if (!done && code !== 0) fail(new Error(`ffmpeg beendet mit ${code}`));
      else { finish(); if (!response.writableEnded) response.end(); }
    });
    for (const [frame] of probe.splice(0)) push(frame);
  }
  function push(frame) {
    pending.push(frame); pendingBytes += frame.length;
    if (pendingBytes > 32 * 1024 * 1024) return fail(new Error('Transcoder zu langsam'));
    drainPending();
  }
  function drainPending() {
    if (!ffmpeg) return;
    while (pending.length && !done) {
      const bytes = pending.shift(); pendingBytes -= bytes.length;
      if (!ffmpeg.stdin.write(bytes)) return;
    }
    if (endWhenDrained && !pending.length && !ffmpeg.stdin.writableEnded) ffmpeg.stdin.end();
  }
  function closeInput() {
    if (endWhenDrained || done) return;
    endWhenDrained = true; stopReplay();
    if (!ffmpeg) {
      if (!probe.length) return fail(new Error('Keine Bilddaten vom NVR'));
      startFfmpeg();
    }
    drainPending();
  }
  function finish() {
    if (done) return;
    done = true; activePlaybacks--; playbacks.delete(entry); clearTimeout(timeout); clearTimeout(watchdog); stopReplay();
    console.log(`${label}: beendet nach ${Date.now() - startedAt} ms, ${frames} Bilder`);
    if (ffmpeg && !ffmpeg.stdin.writableEnded) ffmpeg.stdin.end();
  }
  function fail(error) {
    if (done) return;
    console.error(`archive channel=${channel}: ${error.message}`);
    if (!response.headersSent) { response.writeHead(502, {'Content-Type': 'text/plain; charset=utf-8'}); response.end('Archiv-Wiedergabe fehlgeschlagen'); }
    else response.destroy(error);
    finish();
    ffmpeg?.kill('SIGTERM');
  }
  response.on('close', () => { if (!response.writableEnded) { finish(); ffmpeg?.kill('SIGTERM'); } });
}

// ---------------------------------------------------------------- day search
const dayCache = new Map();   // date -> {at, promise}

async function searchPage(date, page) {
  const body = {
    DEV: 'XVR', VER: '1.0', API: 'R.SearchRecord',
    Parameter: {
      Channel: Array.from({length: 8}, (_, index) => channels.includes(index) ? 'True' : 'False'),
      Type: ['True', 'True', 'True'],
      Date: date, BeginTime: '00:00:00', EndTime: '23:59:59',
      PageSize: SEARCH_PAGE, CurrentPage: page, Reload: page === 1 ? 'True' : 'False',
    },
  };
  const response = await fetch(`http://${host}/netsdk/R.SearchRecord`, {
    method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    headers: {'Content-Type': 'application/json', Authorization: `Basic ${Buffer.from(`${nvrUser}:${nvrPassword}`).toString('base64')}`},
  });
  if (!response.ok) throw new Error(`NVR-Suche: HTTP ${response.status}`);
  const data = await response.json();
  if (data.RetCode !== '0') throw new Error(data.RetDetail || 'NVR-Suche fehlgeschlagen');
  return {items: Array.isArray(data.Item) ? data.Item : [], total: Number(data.SearchCnt) || 0};
}

async function searchDay(date) {
  const dayStart = Date.parse(`${date}T00:00:00Z`) / 1000;   // NVR time = local wall clock as UTC
  const all = [];
  let total = 0;
  for (let page = 1; page <= 10; page++) {
    const result = await searchPage(date, page);
    if (page === 1) total = result.total;
    all.push(...result.items);
    if (result.items.length < SEARCH_PAGE || all.length >= total) break;
  }
  const seen = new Set();
  return all
    .map(item => ({channel: Number(item.Channel), type: Number(item.Type), start: Number(item.TimeStart), end: Number(item.TimeEnd)}))
    .filter(item => channels.includes(item.channel) && item.end > item.start)
    .filter(item => item.start < dayStart + 86400 && item.end > dayStart)   // safety net: only this day (NVR time)
    .filter(item => { const key = thumbKey(item); return !seen.has(key) && seen.add(key); })
    .sort((a, b) => b.start - a.start || a.channel - b.channel);
}

function recentDay(date) {   // today or yesterday (any time zone) changes; older days barely do
  return Date.parse(`${date}T00:00:00Z`) >= Date.now() - 2 * 86400_000;
}

// The NVR keeps one search result per session (Reload/CurrentPage): two searches at the same time mix their
// pages. So all day searches run strictly one after another.
let searchChain = Promise.resolve();
function searchDaySerial(date) {
  const promise = searchChain.then(() => searchDay(date));
  searchChain = promise.catch(() => {});
  return promise;
}

function day(date) {
  const cached = dayCache.get(date);
  const ttl = recentDay(date) ? 20_000 : 10 * 60_000;
  if (cached && Date.now() - cached.at < ttl) return cached.promise;
  const promise = searchDaySerial(date);
  dayCache.set(date, {at: Date.now(), promise});
  promise.catch(() => dayCache.delete(date));
  if (dayCache.size > 40) dayCache.delete(dayCache.keys().next().value);
  return promise;
}

// ---------------------------------------------------------------- preview images
const thumbs = new Set();          // keys with a cached image
const failedThumbs = new Map();    // key -> time of last failure
const queue = [];
const queued = new Set();
let thumbWorker = false;

// Vorschaubilder und Einzelbilder für die Nachtanalyse greifen nacheinander auf den NVR zu;
// eine Wiedergabe hat immer Vorrang (abortThumb bricht das laufende Bild ab).
let nvrChain = Promise.resolve();
function withNvr(job) {
  const run = nvrChain.then(async () => { while (activePlaybacks > 0) await sleep(1000); return job(); });
  nvrChain = run.catch(() => {});
  return run;
}

// Ein Einzelbild `offset` Sekunden nach Beginn der Aufnahme als JPEG-Puffer (für die Nachtanalyse),
// optional mit Ausschnitt crop = {x, y, w, h} (Anteile 0..1).
function grabFrame(item, offset, {width = 640, crop = null} = {}) {
  return withNvr(() => new Promise((resolve, reject) => {
    const temp = path.join(os.tmpdir(), `frame-${item.channel}-${item.start}-${Math.round(offset)}-${process.pid}.jpg`);
    const target = (item.start + offset) * 1000;
    let fed = 0, closed = false, aborted = false;
    abortThumb = () => { aborted = true; finishInput(); };
    const filters = [];
    if (crop) filters.push(`crop=iw*${crop.w}:ih*${crop.h}:iw*${crop.x}:ih*${crop.y}`);
    filters.push(`scale=${width}:-2`);
    const ffmpeg = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'hevc', '-i', 'pipe:0',
      '-vf', filters.join(','), '-q:v', '4', '-update', '1', '-y', temp,
    ], {stdio: ['pipe', 'ignore', 'pipe']});
    const deadline = setTimeout(() => finishInput(), 40_000);
    const from = item.start + Math.max(0, Math.floor(offset) - 2);
    const stopReplay = replay(item.channel, from, Math.min(item.end, from + 30), item.type, {
      onFrame(frame, timestamp) {
        if (closed) return;
        fed++; ffmpeg.stdin.write(frame);
        if (timestamp >= target) finishInput();
      },
      onEnd: () => finishInput(),
      onError: error => { finishInput(); if (!fed) reject(error); },
    });
    function finishInput() {
      if (closed) return;
      closed = true; clearTimeout(deadline); stopReplay();
      if (!ffmpeg.stdin.writableEnded) ffmpeg.stdin.end();
    }
    ffmpeg.stdin.on('error', () => {});
    ffmpeg.stderr.on('data', () => {});
    ffmpeg.on('error', error => { finishInput(); reject(error); });
    ffmpeg.on('close', async code => {
      finishInput();
      abortThumb = null;
      try {
        if (aborted) throw new Error('abgebrochen (Wiedergabe hat Vorrang)');
        if (code !== 0 || !fed) throw new Error(fed ? `ffmpeg ${code}` : 'Keine Bilddaten');
        resolve(await fs.readFile(temp));
      } catch (error) { reject(error); }
      finally { fs.rm(temp, {force: true}).catch(() => {}); }
    });
  }));
}

function thumbKey(item) { return `${item.channel}-${item.start}-${item.type}`; }
function thumbFile(key) { return path.join(thumbDir, `${key}.jpg`); }

// One frame a moment after the start of the recording, scaled to 320 px.
function makeThumb(item) {
  return new Promise((resolve, reject) => {
    const key = thumbKey(item);
    const temp = path.join(thumbDir, `.${key}.${process.pid}.jpg`);
    const target = (item.start + Math.min(3, (item.end - item.start) / 3)) * 1000;
    let fed = 0, closed = false, aborted = false;
    abortThumb = () => { aborted = true; finishInput(); };
    const ffmpeg = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'hevc', '-i', 'pipe:0',
      '-vf', 'scale=320:-2', '-q:v', '6', '-update', '1', '-y', temp,
    ], {stdio: ['pipe', 'ignore', 'pipe']});
    const deadline = setTimeout(() => finishInput(), 25_000);
    const stopReplay = replay(item.channel, item.start, Math.min(item.end, item.start + 60), item.type, {
      onFrame(frame, timestamp) {
        if (closed) return;
        fed++; ffmpeg.stdin.write(frame);
        if (timestamp >= target) finishInput();
      },
      onEnd: () => finishInput(),
      onError: error => { finishInput(); if (!fed) reject(error); },
    });
    function finishInput() {
      if (closed) return;
      closed = true; clearTimeout(deadline); stopReplay();
      if (!ffmpeg.stdin.writableEnded) ffmpeg.stdin.end();
    }
    ffmpeg.stdin.on('error', () => {});
    ffmpeg.stderr.on('data', () => {});
    ffmpeg.on('error', error => { finishInput(); reject(error); });
    ffmpeg.on('close', async code => {
      finishInput();
      abortThumb = null;
      try {
        if (aborted) throw Object.assign(new Error('abgebrochen'), {aborted: true});
        if (code !== 0 || !fed) throw new Error(fed ? `ffmpeg ${code}` : 'Keine Bilddaten');
        await fs.rename(temp, thumbFile(key));
        thumbs.add(key);
        resolve();
      } catch (error) { fs.rm(temp, {force: true}).catch(() => {}); reject(error); }
    });
  });
}

function enqueueThumb(item, urgent = false) {
  const key = thumbKey(item);
  if (thumbs.has(key) || Date.now() - (failedThumbs.get(key) || 0) < 3600_000) return;
  if (queued.has(key)) {
    if (!urgent) return;
    const index = queue.findIndex(job => thumbKey(job) === key);
    if (index > 0) queue.unshift(...queue.splice(index, 1));
    return;
  }
  queued.add(key);
  urgent ? queue.unshift(item) : queue.push(item);
  pumpThumbs();
}

async function pumpThumbs() {
  if (thumbWorker) return;
  thumbWorker = true;
  try {
    while (queue.length) {
      while (activePlaybacks > 0) await sleep(1000);    // playback always has priority
      const item = queue.shift();
      const key = thumbKey(item);
      try { if (!thumbs.has(key)) await withNvr(() => makeThumb(item)); }
      catch (error) {
        if (error.aborted) { queue.unshift(item); continue; }   // try again after the playback
        failedThumbs.set(key, Date.now()); console.error(`thumb ${key}: ${error.message}`);
      }
      queued.delete(key);
    }
  } finally { thumbWorker = false; }
}

async function warmThumbs() {   // previews for motion and alarm recordings of today and yesterday
  try {
    const today = new Date(toNvr(Date.now() / 1000) * 1000);   // NVR wall clock
    for (const offset of [0, 1]) {
      const date = new Date(today.getTime() - offset * 86400_000).toISOString().slice(0, 10);
      for (const item of await day(date)) if (item.type !== 1) enqueueThumb(item);
    }
  } catch (error) { console.error(`Vorschaubilder: ${error.message}`); }
}

async function cleanThumbs() {
  try {
    const limit = Date.now() - thumbDays * 86400_000;
    for (const name of await fs.readdir(thumbDir)) {
      const file = path.join(thumbDir, name);
      const stat = await fs.stat(file).catch(() => null);
      if (stat && stat.mtimeMs < limit) { await fs.rm(file, {force: true}); thumbs.delete(name.replace(/\.jpg$/, '')); }
    }
  } catch (error) { console.error(`Aufräumen: ${error.message}`); }
}

try {
  await fs.mkdir(thumbDir, {recursive: true});
  for (const name of await fs.readdir(thumbDir)) if (/^\d+-\d+-\d+\.jpg$/.test(name)) thumbs.add(name.slice(0, -4));
} catch (error) { console.error(`Cache-Ordner ${thumbDir}: ${error.message}`); }
cleanThumbs();
setInterval(cleanThumbs, 12 * 3600_000).unref();
if (backgroundThumbs) { setTimeout(warmThumbs, 10_000); setInterval(warmThumbs, 2 * 60_000); }

const analysis = startAnalysis({
  cacheDir: process.env.CACHE_DIR || '/cache', day, fromNvr, thumbKey, thumbFile,
  hasThumb: key => thumbs.has(key), enqueueThumb, grabFrame, snapshot,
});

// ---------------------------------------------------------------- HTTP
function sendJson(response, status, value) {
  response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
  response.end(JSON.stringify(value));
}
// start/end arrive as real Unix seconds and are converted to the NVR's clock
function clipParams(url) {
  const value = name => Number(url.searchParams.get(name));
  const item = {channel: value('channel'), start: value('start'), end: value('end'), type: value('type')};
  const valid = channels.includes(item.channel) && Number.isInteger(item.start) && Number.isInteger(item.end)
    && item.end > item.start && [1, 2, 4, 8].includes(item.type);
  return valid ? {...item, start: toNvr(item.start), end: toNvr(item.end)} : null;
}

http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (request.method !== 'GET') { response.writeHead(405); response.end(); return; }
  if (url.pathname === '/health') { response.writeHead(200, {'Content-Type': 'text/plain'}); response.end('ok'); return; }

  if (url.pathname === '/api/day') {
    const date = url.searchParams.get('date') || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendJson(response, 400, {error: 'Ungültiges Datum'});
    try {
      const items = await day(date);
      sendJson(response, 200, {date, items: items.map(item => ({
        camera: `nvr:${item.channel}`, channel: item.channel, type: item.type,
        start: fromNvr(item.start), end: fromNvr(item.end), thumb: thumbs.has(thumbKey(item)),
      }))});
    } catch (error) { sendJson(response, 502, {error: error.message}); }
    return;
  }

  if (url.pathname === '/api/analysis') {
    const date = url.searchParams.get('date') || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendJson(response, 400, {error: 'Ungültiges Datum'});
    const result = await analysis.get(date);
    return result ? sendJson(response, 200, result) : sendJson(response, 404, {error: 'Keine Analyse für diese Nacht'});
  }

  if (url.pathname === '/api/clip') {
    const info = clipStarts.get(url.searchParams.get('id') || '');
    return info ? sendJson(response, 200, {first: info.first}) : sendJson(response, 404, {error: 'Unbekannt'});
  }

  if (url.pathname === '/thumb') {
    const item = clipParams(url);
    if (!item) { response.writeHead(400); response.end(); return; }
    const key = thumbKey(item);
    if (thumbs.has(key)) {
      try {
        const data = await fs.readFile(thumbFile(key));
        response.writeHead(200, {'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=31536000, immutable'});
        response.end(data); return;
      } catch { thumbs.delete(key); }
    }
    enqueueThumb(item, true);
    response.writeHead(404, {'Cache-Control': 'no-store'}); response.end(); return;
  }

  if (url.pathname === '/snapshot') {
    const channel = Number(url.searchParams.get('channel'));
    if (!channels.includes(channel)) { response.writeHead(400); response.end(); return; }
    try {
      const jpeg = await snapshot(channel);
      response.writeHead(200, {'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length, 'Cache-Control': 'no-store'});
      response.end(jpeg);
    } catch (error) {
      response.writeHead(502, {'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store'}); response.end('Kein Standbild');
    }
    return;
  }

  if (url.pathname === '/play') {
    const item = clipParams(url);
    const id = url.searchParams.get('id') || '';
    if (!item || item.end - item.start > MAX_CLIP_SECONDS || (id && !/^[a-z0-9]{6,32}$/.test(id))) {
      response.writeHead(400); response.end('Ungültiger Clip'); return;
    }
    // Apache reports a client that went away only once data flows, so abandoned clips can still hold
    // a slot. The newest request wins.
    while (activePlaybacks >= MAX_PLAYBACKS && playbacks.size) playbacks.values().next().value.cancel();
    const disposition = downloadName(url);
    if (disposition) response.setHeader('Content-Disposition', disposition);
    streamClip(response, item.channel, item.start, item.end, item.type, id);
    return;
  }

  response.writeHead(404); response.end();
}).listen(port, '0.0.0.0', () => console.log(`Archivdienst auf Port ${port}`));
