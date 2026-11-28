import http from 'node:http';
import {spawn} from 'node:child_process';

const host = process.env.NVR_HOST;
if (!host) { console.error('NVR_HOST is required (IP or hostname of the NVR)'); process.exit(1); }
const port = Number(process.env.PORT || 3000);
const nvrUser = process.env.NVR_USER ?? 'admin';
const nvrPassword = process.env.NVR_PASSWORD ?? '';
const OPEN_PREFIX = hex('d9ffcc028c38eed2d199ac6026947fae');
const OPEN_REPLY = hex('96d5390d12fcbe8f4790d932ccd849f3');
const TRANSPORT = hex('cefaeffe');
const IOT_MAGIC = hex('abbccdde');
const KEY = new TextEncoder().encode('~!JUAN*&Vision-=');
let active = 0;

function hex(value) { return Uint8Array.from(value.match(/../g), part => parseInt(part, 16)); }
function u32(value) { const out = new Uint8Array(4); new DataView(out.buffer).setUint32(0, value, true); return out; }
function num(bytes, offset) { return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true); }
function concat(...parts) { const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0)); let at = 0; for (const part of parts) { out.set(part, at); at += part.length; } return out; }
function equal(a, b) { return a.length === b.length && a.every((value, index) => value === b[index]); }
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

function replayRequest(channel, start, end, type) {
  const body = new Uint8Array(52), view = new DataView(body.buffer);
  view.setUint32(0, 3, true);
  body[8 + Math.floor(channel / 8)] |= 1 << (channel % 8);
  view.setUint32(24, type, true);
  view.setUint32(32, start, true);
  view.setUint32(36, end, true);
  return body;
}

function streamClip(request, response, channel, start, end, type) {
  active++;
  const sid = 1 + Math.floor(Math.random() * 10000);
  let stage = 'arq', ticket = 0, stopped = false, frames = 0, pendingBytes = 0, endWhenDrained = false, firstTimestamp;
  const pending = [];
  const ffmpeg = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 'hevc', '-framerate', '15', '-i', 'pipe:0',
    '-an', '-vf', 'scale=-2:720', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-g', '30',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4', 'pipe:1'
  ], {stdio: ['pipe', 'pipe', 'pipe']});
  const ws = new WebSocket(`ws://${host}:10000/`); ws.binaryType = 'arraybuffer';
  const timeout = setTimeout(() => fail(new Error('NVR-Zeitüberschreitung')), Math.min(20 * 60_000, Math.max(60_000, (end - start + 30) * 1000)));
  const ping = setInterval(() => { if (stage === 'replay') send(17, new Uint8Array(96)); }, 10000);
  let serial = Promise.resolve();

  function api(cmd, payload) { return concat(u32(0x4b503250), u32(1), u32(++ticket), u32(cmd), u32(0), u32(payload.length), payload); }
  function iot(cmd, payload) { return concat(IOT_MAGIC, u32(cmd), u32(1), u32(0), u32(sid), u32(0), u32(0), u32(payload.length), payload); }
  function send(cmd, payload) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const packet = iot(cmd, payload);
    ws.send(concat(TRANSPORT, u32(packet.length))); ws.send(packet);
  }
  function fail(error) {
    if (stopped) return;
    console.error(`archive channel=${channel}: ${error.message}`);
    if (!response.headersSent) { response.writeHead(502, {'Content-Type': 'text/plain; charset=utf-8'}); response.end('Archiv-Wiedergabe fehlgeschlagen'); }
    else response.destroy(error);
    finish();
    ffmpeg.kill('SIGTERM');
  }
  function finish() {
    if (stopped) return;
    stopped = true; active--; clearTimeout(timeout); clearInterval(ping);
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    if (!ffmpeg.stdin.destroyed) ffmpeg.stdin.end();
  }
  function drainPending() {
    while (pending.length && !stopped) {
      const bytes = pending.shift(); pendingBytes -= bytes.length;
      if (!ffmpeg.stdin.write(bytes)) return;
    }
    if (endWhenDrained && !pending.length && !ffmpeg.stdin.destroyed) ffmpeg.stdin.end();
  }
  function closeInput() {
    if (endWhenDrained) return;
    endWhenDrained = true; stage = 'ended';
    if (ws.readyState === WebSocket.OPEN) ws.close();
    drainPending();
  }
  async function handle(data) {
    if (stopped) return;
    let bytes = new Uint8Array(data);
    if (stage === 'arq' && equal(bytes, OPEN_REPLY)) { stage = 'link'; send(20, concat(u32(sid), u32(0))); return; }
    if (bytes.length < 32 || !equal(bytes.slice(0, 4), IOT_MAGIC)) return;
    const cmd = num(bytes, 4), error = new DataView(bytes.buffer).getInt32(24, true);
    let payload = bytes.slice(32, 32 + num(bytes, 28));
    if (cmd === 21 && stage === 'link') {
      if (error) throw new Error(`NVR-Verbindung ${error}`);
      stage = 'auth'; send(19, api(10, concat(await encryptName(nvrUser), await encryptName(nvrPassword)))); return;
    }
    if (cmd !== 19 && cmd !== 43 || payload.length < 24) return;
    const magic = num(payload, 0);
    if (magic === 0x4b503250) {
      const result = new DataView(payload.buffer, payload.byteOffset).getInt32(16, true);
      if (result) throw new Error(`NVR-Antwort ${result}`);
      const reply = num(payload, 12);
      if (reply === 11 && stage === 'auth') { stage = 'replay'; send(19, api(40, replayRequest(channel, start, end, type))); }
      return;
    }
    if (magic === 0x4652414e) payload = payload.slice(40);
    else if (magic !== 0x4652414d) return;
    if (payload.length < 65 || num(payload, 8) !== 1 || num(payload, 28) !== channel) return;
    const frameType = num(payload, 24);
    if (frameType !== 1 && frameType !== 2) return;
    const encoding = new TextDecoder().decode(payload.slice(40, 48));
    // The NVR may interleave the H.264 substream with the H.265 main stream.
    // FFmpeg receives only the main stream selected for this archive player.
    if (!encoding.startsWith('H265')) return;
    const frame = payload.slice(64);
    if (firstTimestamp === undefined) {
      if (frameType !== 1) return;
      const types = nalTypes(frame);
      if (![32, 33, 34].every(type => types.has(type)) || ![19, 20, 21].some(type => types.has(type))) return;
    }
    const timestamp = Number(new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getBigUint64(16, true));
    if (firstTimestamp === undefined) firstTimestamp = timestamp;
    if (++frames > 200_000) throw new Error('Clip ist zu lang');
    pending.push(frame); pendingBytes += frame.length;
    if (pendingBytes > 32 * 1024 * 1024) throw new Error('Transcoder zu langsam');
    drainPending();
    if (timestamp - firstTimestamp >= (end - start) * 1000) closeInput();
  }

  ffmpeg.stdin.on('drain', drainPending);
  ffmpeg.stdin.on('error', error => { if (!stopped) fail(error); });
  ffmpeg.stdout.on('data', chunk => {
    if (!response.headersSent) response.writeHead(200, {'Content-Type': 'video/mp4', 'Cache-Control': 'no-store', 'Accept-Ranges': 'none'});
    response.write(chunk);
  });
  ffmpeg.stderr.on('data', chunk => console.error(String(chunk).trim()));
  ffmpeg.on('error', error => { if (!stopped) fail(error); });
  ffmpeg.on('close', code => {
    if (!stopped && code !== 0) fail(new Error(`ffmpeg beendet mit ${code}`));
    else { finish(); if (!response.writableEnded) response.end(); }
  });
  ws.onopen = () => ws.send(concat(OPEN_PREFIX, u32(sid)));
  ws.onmessage = event => { serial = serial.then(() => handle(event.data)).catch(fail); };
  ws.onerror = () => { if (!stopped) fail(new Error('NVR-WebSocket-Fehler')); };
  ws.onclose = () => { if (!stopped) closeInput(); };
  response.on('close', () => { if (!response.writableEnded) { finish(); ffmpeg.kill('SIGTERM'); } });
}

http.createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/health') { response.writeHead(200, {'Content-Type': 'text/plain'}); response.end('ok'); return; }
  if (request.method !== 'GET' || url.pathname !== '/play') { response.writeHead(404); response.end(); return; }
  const channel = Number(url.searchParams.get('channel'));
  const start = Number(url.searchParams.get('start'));
  const end = Number(url.searchParams.get('end'));
  const type = Number(url.searchParams.get('type'));
  if (!Number.isInteger(channel) || channel < 0 || channel > 3 || !Number.isInteger(start) || !Number.isInteger(end) || end <= start || end - start > 900 || ![1, 2, 4, 8].includes(type)) {
    response.writeHead(400); response.end('Ungültiger Clip'); return;
  }
  if (active >= 2) { response.writeHead(429); response.end('Zu viele gleichzeitige Wiedergaben'); return; }
  streamClip(request, response, channel, start, end, type);
}).listen(port, '0.0.0.0', () => console.log(`Archivdienst auf Port ${port}`));
