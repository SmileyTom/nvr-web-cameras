import http from 'node:http';
import https from 'node:https';
import {spawn} from 'node:child_process';

const protectBase = process.env.PROTECT_BASE_URL?.replace(/\/$/, '');
const protectKey = process.env.PROTECT_API_KEY;
// UNIFI_CAMERAS="key=protectCameraId,key2=protectCameraId2" – keys are used by the web UI (config.js)
const cameras = new Map((process.env.UNIFI_CAMERAS || '')
  .split(',').map(pair => pair.trim().split('=').map(v => v.trim())).filter(([k, v]) => k && v));
if (!cameras.size) console.warn('UNIFI_CAMERAS is empty – no UniFi Protect camera can be streamed');
let active = 0;

function streamUrl(id) {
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
          const source = streams.low || streams.medium || streams.high;
          if (typeof source !== 'string' || !source.startsWith('rtsps://')) throw new Error('Kein aktiver RTSPS-Stream');
          resolve(source);
        } catch (error) { reject(error); }
      });
    });
    request.on('timeout', () => request.destroy(new Error('UniFi-Zeitüberschreitung')));
    request.on('error', reject);
  });
}

function codecOf(source) {
  return new Promise(resolve => {
    const probe = spawn('ffprobe', [
      '-v', 'error', '-rtsp_transport', 'tcp', '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', source,
    ], {stdio: ['ignore', 'pipe', 'ignore']});
    let output = '';
    const timeout = setTimeout(() => probe.kill('SIGTERM'), 10000);
    probe.stdout.on('data', chunk => { output += chunk; });
    probe.on('error', () => { clearTimeout(timeout); resolve(null); });
    probe.on('close', () => { clearTimeout(timeout); resolve(output.trim()); });
  });
}

http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/health') { response.writeHead(200, {'Content-Type': 'text/plain'}); response.end('ok'); return; }
  const id = cameras.get(url.searchParams.get('camera'));
  if (request.method !== 'GET' || url.pathname !== '/live' || !id) { response.writeHead(404); response.end(); return; }
  const quality = ['original', 'balanced', 'compact'].includes(url.searchParams.get('quality'))
    ? url.searchParams.get('quality') : 'original';
  if (active >= 4) { response.writeHead(429); response.end('Zu viele Streams'); return; }
  active++;
  let source;
  try { source = await streamUrl(id); }
  catch (error) { active--; console.error(`UniFi-Verbindung: ${error.message}`); response.writeHead(502); response.end('UniFi-Stream nicht verfügbar'); return; }
  if (response.destroyed) { active--; return; }
  const codec = await codecOf(source);
  if (response.destroyed) { active--; return; }

  const encode = quality === 'compact'
    ? ['-vf', 'fps=7,scale=w=min(480\\,iw):h=-2', '-c:v', 'libx264', '-preset', 'veryfast',
      '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-b:v', '320k', '-maxrate', '400k',
      '-bufsize', '640k', '-g', '14']
    : quality === 'balanced'
      ? ['-vf', 'fps=10,scale=w=min(800\\,iw):h=-2', '-c:v', 'libx264', '-preset', 'veryfast',
        '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-b:v', '700k', '-maxrate', '850k',
        '-bufsize', '1400k', '-g', '20']
      : codec === 'h264'
        ? ['-c:v', 'copy']
        : ['-vf', 'fps=12,scale=960:-2', '-c:v', 'libx264', '-preset', 'ultrafast',
          '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-g', '24'];
  const ffmpeg = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-rtsp_transport', 'tcp', '-i', source,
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
  ffmpeg.on('close', code => { if (code && !done) console.error(`UniFi ffmpeg beendet mit ${code}`); if (!response.writableEnded) response.end(); finish(); });
  response.on('close', () => { if (!response.writableEnded) ffmpeg.kill('SIGTERM'); finish(); });
}).listen(3000, '0.0.0.0', () => console.log('UniFi-Livedienst auf Port 3000'));
