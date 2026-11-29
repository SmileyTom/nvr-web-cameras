// KI-Nachtanalyse der NVR-Kameras.
// Fasst die Bewegungsclips einer Nacht zu Episoden zusammen, markiert auffällig lange Clips,
// erkennt die Belegung der Nistkästen und lässt verkleinerte, maskierte Vorschaubilder von
// OpenAI einordnen. Ergebnisse gehen als sensor.nvr_nachtanalyse an Home Assistant; nach Ende
// der Nacht werden die Langzeitwerte der Vogelhäuser und ein Kalendereintrag geschrieben.
// Einstellungen (KI an/aus, Obergrenze, Schwellen, Puffer) liest der Dienst aus HA-Helfern,
// Kameras, Masken und Bildbeschreibungen aus analysis.json (siehe analysis.example.json).
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import {spawn} from 'node:child_process';

const CONFIG_FILE = process.env.ANALYSIS_CONFIG || '/app/analysis.json';
const haBase = process.env.HA_BASE_URL?.replace(/\/$/, '');
const haToken = process.env.HA_TOKEN;
const HA_SCRIPT = process.env.HA_ANALYSIS_SCRIPT || 'nvr_nachtanalyse_uebernehmen';
const openaiKey = process.env.OPENAI_API_KEY;
const openaiModel = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const publicBase = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
const intervalMs = Number(process.env.ANALYSIS_INTERVAL_MIN || 10) * 60_000;
const NESTBOX_SAMPLES = 14;        // Stichproben je Nistkasten und Nacht, dazu Verfeinerung an Wechseln
const RELEVANT = ['Vogel', 'Tier', 'Person', 'Fahrzeug'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------- HTTP
function request(url, {method = 'GET', headers = {}, body = null, timeout = 30_000, insecure = false} = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.request(target, {method, headers, timeout, rejectUnauthorized: !insecure}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 300) reject(new Error(`HTTP ${res.statusCode} ${target.pathname}: ${text.slice(0, 200)}`));
        else resolve(text);
      });
    });
    req.on('timeout', () => req.destroy(new Error('Zeitüberschreitung')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const ha = {
  async get(p) {
    return JSON.parse(await request(`${haBase}${p}`, {headers: {Authorization: `Bearer ${haToken}`}, insecure: true}));
  },
  async post(p, data) {
    const text = await request(`${haBase}${p}`, {
      method: 'POST', insecure: true, body: JSON.stringify(data),
      headers: {Authorization: `Bearer ${haToken}`, 'Content-Type': 'application/json'},
    });
    return text ? JSON.parse(text) : null;
  },
  async state(id) { try { return (await ha.get(`/api/states/${id}`)).state; } catch { return null; } },
  call(domain, service, data) { return ha.post(`/api/services/${domain}/${service}`, data); },
};

// ---------------------------------------------------------------- Zeit und Sonne
let tz = 'Europe/Berlin', lat = null, lon = null;
function offsetAt(unix) {
  const fmt = new Intl.DateTimeFormat('en-US', {timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'});
  const p = Object.fromEntries(fmt.formatToParts(new Date(unix * 1000)).map(x => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000 - unix;
}
function localToUnix(date, time) {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm, ss = 0] = time.split(':').map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm, ss) / 1000;
  const first = wall - offsetAt(wall);
  return wall - offsetAt(first);
}
function localDate(unix) {
  return new Intl.DateTimeFormat('en-CA', {timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date(unix * 1000));
}
function clock(unix) {
  return new Intl.DateTimeFormat('de-DE', {timeZone: tz, hour: '2-digit', minute: '2-digit'}).format(new Date(unix * 1000));
}
function haDateTime(unix) {   // 'YYYY-MM-DD HH:MM:SS' in Ortszeit, für calendar.create_event
  return `${localDate(unix)} ${new Intl.DateTimeFormat('de-DE', {timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit'}).format(new Date(unix * 1000))}`;
}
function hoursOfDay(unix) { const s = ((unix + offsetAt(unix)) % 86400 + 86400) % 86400; return Math.round(s / 36) / 100; }
function shiftDate(date, days) { return new Date(Date.parse(`${date}T12:00:00Z`) + days * 86400_000).toISOString().slice(0, 10); }
function minSec(seconds) { const s = Math.round(seconds); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }

// Sonnenauf-/untergang nach dem NOAA-Näherungsverfahren (Genauigkeit ~1 min)
function sunUnix(date, rising) {
  const [y, m, d] = date.split('-').map(Number);
  if (lat === null || lon === null) return localToUnix(date, rising ? '07:30:00' : '16:45:00');
  const rad = Math.PI / 180;
  const n = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 0)) / 86400_000);
  const lngHour = lon / 15;
  const t = n + ((rising ? 6 : 18) - lngHour) / 24;
  const M = 0.9856 * t - 3.289;
  let L = M + 1.916 * Math.sin(M * rad) + 0.020 * Math.sin(2 * M * rad) + 282.634;
  L = ((L % 360) + 360) % 360;
  let RA = Math.atan(0.91764 * Math.tan(L * rad)) / rad;
  RA = ((RA % 360) + 360) % 360;
  RA = (RA + Math.floor(L / 90) * 90 - Math.floor(RA / 90) * 90) / 15;
  const sinDec = 0.39782 * Math.sin(L * rad), cosDec = Math.cos(Math.asin(sinDec));
  const cosH = (Math.cos(90.833 * rad) - sinDec * Math.sin(lat * rad)) / (cosDec * Math.cos(lat * rad));
  if (cosH > 1 || cosH < -1) return localToUnix(date, rising ? '07:30:00' : '16:45:00');
  const H = (rising ? 360 - Math.acos(cosH) / rad : Math.acos(cosH) / rad) / 15;
  const T = H + RA - 0.06571 * t - 6.622;
  const UT = ((T - lngHour) % 24 + 24) % 24;
  return Date.UTC(y, m - 1, d) / 1000 + UT * 3600;
}

// Nacht = Datum des Morgens. Vogelhäuser: Sonnenuntergang (Vortag) - Puffer bis Sonnenaufgang + Puffer.
// Außenkameras: Nachtbericht-Fenster (Beginn/Ende aus HA).
function makeNight(date, s) {
  const prev = shiftDate(date, -1);
  const beginPrev = s.beginn > s.ende;
  return {
    date,
    birdStart: Math.round(sunUnix(prev, false) - s.buffer * 60),
    birdEnd: Math.round(sunUnix(date, true) + s.buffer * 60),
    outStart: localToUnix(beginPrev ? prev : date, s.beginn),
    outEnd: localToUnix(date, s.ende),
  };
}
function currentNightDate(now, s) {
  const today = localDate(now);
  return now >= sunUnix(today, false) - s.buffer * 60 ? shiftDate(today, 1) : today;
}

// ---------------------------------------------------------------- Einstellungen
async function loadSettings() {
  const ids = ['input_boolean.nvr_ki_auswertung', 'input_number.nvr_ki_max_bilder', 'input_number.nvr_lang_faktor',
    'input_number.nvr_lang_minuten', 'input_number.nvr_vogelhaus_puffer', 'input_number.nvr_episode_lucke',
    'input_datetime.nachtbericht_beginn', 'input_datetime.nachtbericht_ende'];
  const values = haBase && haToken ? await Promise.all(ids.map(id => ha.state(id))) : ids.map(() => null);
  const v = Object.fromEntries(ids.map((id, i) => [id.split('.')[1], values[i]]));
  const num = (value, fallback) => (value !== null && Number.isFinite(Number(value)) ? Number(value) : fallback);
  const time = (value, fallback) => (/^\d{2}:\d{2}(:\d{2})?$/.test(value || '') ? value : fallback);
  return {
    enabled: v.nvr_ki_auswertung !== 'off',
    maxImages: num(v.nvr_ki_max_bilder, 100),
    longFactor: num(v.nvr_lang_faktor, 2.5),
    longMinutes: num(v.nvr_lang_minuten, 2),
    buffer: num(v.nvr_vogelhaus_puffer, 60),
    gap: num(v.nvr_episode_lucke, 10),
    beginn: time(v.nachtbericht_beginn, '23:00:00'),
    ende: time(v.nachtbericht_ende, '06:00:00'),
  };
}
async function cameraEnabled(cam) {
  if (!cam.helper || !haBase) return true;
  return (await ha.state(`input_boolean.nvr_ki_${cam.helper}`)) !== 'off';
}

// ---------------------------------------------------------------- Bilder: Masken, Ausschnitte, Verkleinern
const crcTable = Array.from({length: 256}, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function pngChunk(type, data) {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
function encodePng(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}
function inPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function inRect(x, y, [x0, y0, x1, y1]) { return x >= x0 && x <= x1 && y >= y0 && y <= y1; }
const maskFiles = new Map();
async function maskFile(cam, dir) {   // schwarz = abgedeckt (Straße), durchsichtig = sichtbar
  if (!cam.mask?.length) return null;
  if (maskFiles.has(cam.channel)) return maskFiles.get(cam.channel);
  const w = 640, h = 360, rgba = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const nx = (x + 0.5) / w, ny = (y + 0.5) / h;
    if (cam.mask.some(p => inPolygon(nx, ny, p)) && !(cam.keep || []).some(r => inRect(nx, ny, r))) rgba[(y * w + x) * 4 + 3] = 255;
  }
  const file = path.join(dir, `maske-${cam.channel}.png`);
  await fs.writeFile(file, encodePng(w, h, rgba));
  maskFiles.set(cam.channel, file);
  return file;
}
function ffmpegJpeg(input, extraInputs, filter) {
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0'];
    for (const file of extraInputs) args.push('-i', file);
    args.push('-filter_complex', filter, '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '4', 'pipe:1');
    const ff = spawn('ffmpeg', args, {stdio: ['pipe', 'pipe', 'pipe']});
    const out = [], err = [];
    ff.stdout.on('data', c => out.push(c)); ff.stderr.on('data', c => err.push(c));
    ff.on('error', reject);
    ff.on('close', code => (code === 0 && out.length ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg ${code}: ${Buffer.concat(err).toString().slice(0, 200)}`))));
    ff.stdin.on('error', () => {});
    ff.stdin.end(input);
  });
}
// Verkleinert auf w×h (16:9) und schwärzt die Straße. Ohne Maske nur verkleinern.
async function prepareImage(jpeg, cam, dir, w = 512, h = 288) {
  const mask = await maskFile(cam, dir);
  if (!mask) return ffmpegJpeg(jpeg, [], `[0:v]scale=${w}:${h},setsar=1[o]`.replace('[o]', ''));
  return ffmpegJpeg(jpeg, [mask], `[0:v]scale=${w}:${h},setsar=1[b];[1:v]scale=${w}:${h}[m];[b][m]overlay=format=auto`);
}

// ---------------------------------------------------------------- OpenAI
const KATEGORIEN = ['Vogel', 'Tier', 'Person', 'Fahrzeug', 'Insekt/Spinne', 'Wetter', 'Licht/Straße', 'Nichts erkennbar'];
const SCHEMA_EVENT = {
  type: 'object', additionalProperties: false,
  required: ['kategorie', 'objekt', 'anzahl', 'beschreibung', 'unsicher', 'besonders'],
  properties: {
    kategorie: {type: 'string', enum: KATEGORIEN},
    objekt: {type: 'string', description: 'Konkretes Objekt im Singular, z. B. Katze, Fuchs, Igel, Kohlmeise, Spinne; leer wenn nichts'},
    anzahl: {type: 'integer'},
    beschreibung: {type: 'string', description: 'Höchstens 15 Wörter'},
    unsicher: {type: 'boolean', description: 'true, wenn das Bild zu klein/unscharf für eine sichere Aussage ist'},
    besonders: {type: 'boolean', description: 'true, wenn etwas Ungewöhnliches oder Beachtenswertes zu sehen ist'},
  },
};
const SCHEMA_BOX = {
  type: 'object', additionalProperties: false,
  required: ['vogel', 'anzahl', 'art', 'beschreibung', 'unsicher'],
  properties: {
    vogel: {type: 'boolean', description: 'Ist mindestens ein Vogel im Kasten zu sehen?'},
    anzahl: {type: 'integer'},
    art: {type: 'string', description: 'Vogelart auf Deutsch, z. B. Kohlmeise, Blaumeise; "unbekannt" wenn nicht erkennbar'},
    beschreibung: {type: 'string', description: 'Höchstens 12 Wörter'},
    unsicher: {type: 'boolean'},
  },
};
const SCHEMA_AUSSEN = {
  type: 'object', additionalProperties: false, required: ['vogel', 'beschreibung'],
  properties: {vogel: {type: 'boolean', description: 'Ist ein Vogel am, im Einflugloch oder direkt beim Vogelhaus zu sehen?'}, beschreibung: {type: 'string'}},
};
function systemPrompt(cam) {
  return ['Du wertest Standbilder privater Überwachungskameras aus und antwortest knapp auf Deutsch im vorgegebenen JSON-Format.',
    'Nachts sind die Bilder Infrarot (schwarz-weiß). Schwarz abgedeckte Flächen sind absichtlich ausgeblendet (öffentliche Straße, Nachbarn) und zählen nicht.',
    'Scheinwerfer- oder Laternenlicht ohne Objekt auf dem Grundstück ist "Licht/Straße". Eine Spinne oder ein Insekt direkt vor der Linse wirkt groß, hell und unscharf.',
    `Kamera "${cam.name}": ${cam.context || ''}`].join('\n');
}
async function askOpenAI(cam, text, images, name, schema, detail = 'low') {
  const body = {
    model: openaiModel, temperature: 0.2, max_tokens: 400,
    response_format: {type: 'json_schema', json_schema: {name, strict: true, schema}},
    messages: [
      {role: 'system', content: systemPrompt(cam)},
      {role: 'user', content: [{type: 'text', text}, ...images.map(buf => ({type: 'image_url', image_url: {url: `data:image/jpeg;base64,${buf.toString('base64')}`, detail}}))]},
    ],
  };
  const text2 = await request('https://api.openai.com/v1/chat/completions', {
    method: 'POST', timeout: 90_000, body: JSON.stringify(body),
    headers: {Authorization: `Bearer ${openaiKey}`, 'Content-Type': 'application/json'},
  });
  return JSON.parse(JSON.parse(text2).choices[0].message.content);
}

let ask = askOpenAI;   // in Tests austauschbar

// ---------------------------------------------------------------- Analyse
export function startAnalysis(deps) {
  const dir = path.join(deps.cacheDir, 'analysis');
  const stateFile = date => path.join(dir, `${date}.json`);
  let running = false;

  // Version 2: Nächte, die mit fehlerhafter NVR-Suche (parallele Abfragen) ausgewertet wurden, neu berechnen
  // und neu übernehmen; die zwischengespeicherten KI-Antworten bleiben erhalten.
  // Version 3: Ergebnis enthält zusätzlich die Einordnung je Clip (für die Archivseite); nur neu berechnen.
  const STATE_VERSION = 3;
  async function loadState(date, max) {
    try {
      const saved = JSON.parse(await fs.readFile(stateFile(date), 'utf8'));
      if ((saved.version || 1) < 2) Object.assign(saved, {committed: false, result: null});
      if ((saved.version || 1) < STATE_VERSION) Object.assign(saved, {version: STATE_VERSION, result: null});
      return {...saved, max, errors: []};
    } catch { return {date, version: STATE_VERSION, ai: {}, aiUsed: 0, committed: false, result: null, max, errors: []}; }
  }
  async function saveState(st) {
    const {max, errors, budgetHit, ...rest} = st;
    await fs.writeFile(stateFile(st.date), JSON.stringify(rest));
  }

  async function thumbBuffer(clip) {
    const key = deps.thumbKey(clip.raw);
    if (!deps.hasThumb(key)) {
      deps.enqueueThumb(clip.raw, true);
      for (let i = 0; i < 45 && !deps.hasThumb(key); i++) await sleep(2000);
    }
    if (!deps.hasThumb(key)) throw new Error('Kein Vorschaubild');
    return fs.readFile(deps.thumbFile(key));
  }
  // Eine KI-Anfrage mit Zwischenspeicher und Obergrenze (n = Zahl der Bilder)
  async function cached(st, key, n, enabled, fn) {
    if (key in st.ai) return st.ai[key];
    if (!enabled || (!openaiKey && ask === askOpenAI)) return null;
    if (st.aiUsed + n > st.max) { st.budgetHit = true; return null; }
    st.aiUsed += n;
    try {
      const result = await fn();
      st.ai[key] = result;
      await saveState(st);
      return result;
    } catch (error) {
      st.errors.push(`${key}: ${error.message}`);
      console.error(`KI ${key}: ${error.message}`);
      return null;
    }
  }
  const thumbUrl = c => `${publicBase}/archive/thumb?channel=${c.channel}&start=${c.s}&end=${c.e}&type=${c.type}`;
  const archiveUrl = c => `${publicBase}/cameras/#archiv&date=${localDate(c.s)}&t=${c.s}&cam=nvr:${c.channel}`;

  async function clipsOfNight(date) {
    // Kein stilles Leer-Ergebnis: schlägt die Suche fehl, bricht der Lauf ab und wird 10 min später wiederholt.
    const lists = [];
    for (const d of [shiftDate(date, -1), date]) lists.push(await deps.day(d));
    return lists.flat().filter(i => i.type !== 1)
      .map(i => ({raw: i, channel: i.channel, type: i.type, s: deps.fromNvr(i.start), e: deps.fromNvr(i.end)}))
      .sort((a, b) => a.s - b.s);
  }
  async function typicalLengths(date) {
    const lists = [];
    for (const k of [0, 1, 2, 3]) lists.push(await deps.day(shiftDate(date, -k)).catch(() => []));
    const per = new Map();
    for (const i of lists.flat()) if (i.type !== 1) (per.get(i.channel) || per.set(i.channel, []).get(i.channel)).push(i.end - i.start);
    const median = arr => { const s = [...arr].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 40; };
    return new Map([...per].map(([ch, arr]) => [ch, median(arr)]));
  }

  async function longClip(st, cam, clip, enabled) {
    const dur = clip.e - clip.s;
    return cached(st, `L:${clip.channel}:${clip.s}`, 3, enabled, async () => {
      const raw = [await thumbBuffer(clip),
        await deps.grabFrame(clip.raw, dur * 0.5, {width: 640}),
        await deps.grabFrame(clip.raw, Math.max(dur * 0.85, dur - 6), {width: 640})];
      const imgs = [];
      for (const r of raw) imgs.push(await prepareImage(r, cam, dir));
      return ask(cam, `Drei Bilder aus EINER ungewöhnlich langen Aufnahme (${Math.round(dur)} s): Anfang, Mitte, Ende. `
        + 'Was ist in dieser Zeit passiert? Ist etwas Besonderes zu sehen, das auf dem ersten Bild allein nicht erkennbar ist?',
      imgs, 'lange_aufnahme', SCHEMA_EVENT);
    });
  }

  async function analyzeNestbox(st, cam, clips, night, now, enabled, exterior, notes) {
    const n = clips.length;
    const base = {bewegungen: n, belegt: false, einflug: null, ausflug: null, dauer_h: 0, voegel: 0, art: '', unterbrechungen: 0, status: n ? 'leer' : 'keine Aufnahmen'};
    if (!n) return base;
    const check = i => cached(st, `P:${cam.channel}:${clips[i].s}`, 1, enabled, async () =>
      ask(cam, 'Innenansicht eines Vogel-Nistkastens. Ist ein Vogel im Kasten? Wie viele? Welche Art?',
        [await prepareImage(await thumbBuffer(clips[i]), cam, dir)], 'nistkasten', SCHEMA_BOX));
    const want = Math.min(n, NESTBOX_SAMPLES);
    const plan = new Set([0, n - 1]);
    for (let k = 0; k < want; k++) plan.add(Math.round(k * (n - 1) / Math.max(1, want - 1)));
    const res = new Map(), tried = new Set();
    for (const i of [...plan].sort((a, b) => a - b)) { tried.add(i); const r = await check(i); if (r) res.set(i, r); }
    for (let round = 0; round < 25; round++) {   // Wechsel leer/belegt genauer eingrenzen
      const known = [...res.keys()].sort((a, b) => a - b);
      let refined = false;
      for (let k = 1; k < known.length; k++) {
        const a = known[k - 1], b = known[k];
        if (b - a > 1 && res.get(a).vogel !== res.get(b).vogel) {
          const m = Math.floor((a + b) / 2);
          if (tried.has(m)) continue;
          tried.add(m); refined = true;
          const r = await check(m); if (r) res.set(m, r);
        }
      }
      if (!refined) break;
    }
    for (const [i, r] of res) {
      notes.push({ch: cam.channel, s: clips[i].s, e: clips[i].e, k: r.vogel ? 'Vogel' : 'leer', rel: !!r.vogel,
        t: r.vogel ? `${r.anzahl > 1 ? `${r.anzahl} ` : ''}${r.art && r.art !== 'unbekannt' ? r.art : 'Vogel'} im Kasten` : 'Kasten leer'});
    }
    if (!res.size) return {...base, status: enabled ? 'nicht ausgewertet (KI-Grenze)' : 'KI aus'};
    const known = [...res.keys()].sort((a, b) => a - b);
    const present = known.filter(i => res.get(i).vogel);
    if (!present.length) return {...base, status: 'leer'};
    let wechsel = 0;
    for (let k = 1; k < known.length; k++) if (known[k] > present[0] && known[k] < present.at(-1) && !res.get(known[k]).vogel && res.get(known[k - 1]).vogel) wechsel++;
    const first = clips[present[0]], last = clips[present.at(-1)];
    const stillInside = present.at(-1) === n - 1;
    const windowOver = now >= night.birdEnd;
    const einflug = first.s;
    const ausflug = stillInside ? (windowOver ? night.birdEnd : null) : last.e;
    const arten = present.map(i => res.get(i).art).filter(a => a && a !== 'unbekannt');
    const art = arten.length ? Object.entries(arten.reduce((m, a) => ({...m, [a]: (m[a] || 0) + 1}), {})).sort((a, b) => b[1] - a[1])[0][0] : '';
    const out = {
      ...base, belegt: true, einflug, ausflug, unterbrechungen: wechsel,
      dauer_h: Math.round(((ausflug || now) - einflug) / 36) / 100,
      voegel: Math.max(...present.map(i => res.get(i).anzahl || 1)), art,
      status: stillInside && !windowOver ? 'belegt (noch im Kasten)' : stillInside ? 'belegt bis Fensterende' : 'belegt',
      bild: thumbUrl(last), archiv: archiveUrl(first),
    };
    // Bestätigung durch die Außenkamera (nur Zusatz, keine Voraussetzung)
    if (exterior) {
      out.einflug_bestaetigt = await exterior(einflug);
      if (ausflug && !stillInside) out.ausflug_bestaetigt = await exterior(ausflug);
    }
    return out;
  }

  function episodesOf(clips, gapSeconds) {
    const eps = [];
    for (const c of clips) {
      const cur = eps.at(-1);
      if (cur && c.s - cur.e <= gapSeconds) { cur.clips.push(c); cur.e = Math.max(cur.e, c.e); }
      else eps.push({s: c.s, e: c.e, clips: [c]});
    }
    return eps;
  }

  async function analyzeOutdoor(st, cam, clips, s, enabled, notes) {
    const eps = episodesOf(clips, s.gap * 60);
    const out = [];
    for (const ep of eps) {
      const rep = ep.clips.reduce((a, b) => (b.e - b.s > a.e - a.s ? b : a));
      const first = ep.clips[0];
      const pick = rep === first ? [first] : [first, rep];
      let r = await cached(st, `E:${cam.channel}:${first.s}:${rep.s}`, pick.length, enabled, async () => {
        const imgs = [];
        for (const c of pick) imgs.push(await prepareImage(await thumbBuffer(c), cam, dir));
        return ask(cam, `Bewegungs-Episode mit ${ep.clips.length} Aufnahme(n) von ${clock(ep.s)} bis ${clock(ep.e)}. Was hat die Bewegung ausgelöst?`,
          imgs, 'episode', SCHEMA_EVENT);
      });
      if (r?.unsicher) {   // zweite Stufe: ein Bild aus der Mitte in höherer Auflösung
        const r2 = await cached(st, `E2:${cam.channel}:${rep.s}`, 2, enabled, async () => {
          const frame = await deps.grabFrame(rep.raw, (rep.e - rep.s) / 2, {width: 1280});
          return ask(cam, 'Genauerer Blick (höhere Auflösung) auf dieselbe Bewegung. Was ist zu sehen?',
            [await prepareImage(frame, cam, dir, 1024, 576)], 'episode_genau', SCHEMA_EVENT, 'high');
        });
        if (r2) r = r2;
      }
      if (r) for (const c of ep.clips) {
        notes.push({ch: cam.channel, s: c.s, e: c.e, k: r.kategorie, rel: RELEVANT.includes(r.kategorie), t: r.beschreibung || label(r)});
      }
      out.push({
        start: ep.s, ende: ep.e, clips: ep.clips.length,
        kategorie: r?.kategorie || 'unbekannt', objekt: r?.objekt || '', anzahl: r?.anzahl || 0,
        beschreibung: r?.beschreibung || '', relevant: !!r && RELEVANT.includes(r.kategorie),
        bild: thumbUrl(rep), archiv: archiveUrl(first),
      });
    }
    return out;
  }

  function label(e) { return e.objekt ? e.objekt[0].toUpperCase() + e.objekt.slice(1) : e.kategorie; }

  async function analyzeNight(date, s, cfg, now) {
    const night = makeNight(date, s);
    const st = await loadState(date, s.maxImages);
    const clips = (await clipsOfNight(date)).filter(c => c.s <= now);
    const typical = await typicalLengths(date);
    const cams = Object.values(cfg.cameras);
    const enabledOf = new Map();
    for (const cam of cams) enabledOf.set(cam.channel, s.enabled && await cameraEnabled(cam));
    const windowOf = cam => (cam.kind === 'nestbox' ? [night.birdStart, night.birdEnd] : [night.outStart, night.outEnd]);
    const clipsOf = cam => { const [a, b] = windowOf(cam); return clips.filter(c => c.channel === cam.channel && c.s >= a && c.s < b); };
    const longLimit = ch => Math.min(s.longFactor * (typical.get(ch) || 40), s.longMinutes * 60);

    // 1. auffällig lange Clips (höchste Priorität für die KI)
    const longs = {};
    for (const cam of cams) {
      longs[cam.channel] = [];
      for (const c of clipsOf(cam).filter(c => c.e - c.s >= longLimit(cam.channel))) {
        const r = await longClip(st, cam, c, enabledOf.get(cam.channel));
        longs[cam.channel].push({
          start: c.s, dauer: c.e - c.s, dauer_text: minSec(c.e - c.s), kategorie: r?.kategorie || '',
          beschreibung: r?.beschreibung || 'noch nicht ausgewertet', besonders: !!r?.besonders, bild: thumbUrl(c), archiv: archiveUrl(c),
        });
      }
    }
    // 2. Nistkästen, 3. Außenkameras
    const notes = [];   // Einordnung je Clip für die Archivseite: {ch, s, e, k, t, rel, lang}
    const result = {nacht: date, aktualisiert: new Date(now * 1000).toISOString(), fenster_vogelhaus: [night.birdStart, night.birdEnd],
      fenster_aussen: [night.outStart, night.outEnd], kameras: {}};
    for (const cam of cams.filter(c => c.kind === 'nestbox')) {
      const ext = cam.exterior && cfg.cameras[String(cam.exterior.channel)];
      const exterior = ext ? async t => {
        const near = clips.filter(c => c.channel === ext.channel && Math.abs(c.s - t) <= 180).sort((a, b) => Math.abs(a.s - t) - Math.abs(b.s - t))[0];
        if (!near) return null;
        const [x0, y0, x1, y1] = cam.exterior.rect;
        const r = await cached(st, `X:${cam.channel}:${near.s}`, 1, enabledOf.get(cam.channel), async () => {
          const frame = await deps.grabFrame(near.raw, Math.min(3, (near.e - near.s) / 3), {width: 512, crop: {x: x0, y: y0, w: x1 - x0, h: y1 - y0}});
          return ask(ext, `Ausschnitt mit dem Vogelhaus "${cam.name}" von außen. Ist ein Vogel am Vogelhaus oder im Anflug zu sehen?`, [frame], 'aussen', SCHEMA_AUSSEN);
        });
        return r ? r.vogel : null;
      } : null;
      const own = clipsOf(cam);
      const box = await analyzeNestbox(st, cam, own, night, now, enabledOf.get(cam.channel), exterior, notes);
      const lang = longs[cam.channel];
      const wer = [box.art, box.voegel > 1 ? `${box.voegel} Vögel` : ''].filter(Boolean).join(', ');
      const zeile = box.belegt
        ? `${cam.icon} ${cam.name}: belegt ${clock(box.einflug)}–${box.ausflug ? clock(box.ausflug) : 'jetzt'}${wer ? ` (${wer})` : ''}`
          + `${box.einflug_bestaetigt ? ', Einflug gesehen' : ''} · ${box.bewegungen} ${box.bewegungen === 1 ? "Bewegung" : "Bewegungen"}${lang.length ? ` · ⚠️ ${lang.length}× lang` : ''}`
        : `${cam.icon} ${cam.name}: ${box.status}${box.bewegungen ? ` (${box.bewegungen} ${box.bewegungen === 1 ? "Bewegung" : "Bewegungen"})` : ''}${lang.length ? ` · ⚠️ ${lang.length}× lang` : ''}`;
      result.kameras[cam.key] = {name: cam.name, icon: cam.icon, typ: 'vogelhaus', kanal: cam.channel, zeile, ...box, auffaellig: lang};
    }
    for (const cam of cams.filter(c => c.kind !== 'nestbox')) {
      const own = clipsOf(cam);
      const eps = await analyzeOutdoor(st, cam, own, s, enabledOf.get(cam.channel), notes);
      const lang = longs[cam.channel];
      const relevant = eps.filter(e => e.relevant);
      const ruhig = eps.filter(e => !e.relevant);
      const ruhigArten = [...new Set(ruhig.map(e => e.kategorie).filter(k => k !== 'unbekannt'))];
      const teile = [];
      if (relevant.length) teile.push(relevant.map(e => `${e.anzahl > 1 ? `${e.anzahl}× ` : ''}${label(e)} ${clock(e.start)}`).join(', '));
      if (ruhig.length) teile.push(`${ruhig.length}× unauffällig${ruhigArten.length ? ` (${ruhigArten.join(', ')})` : ''}`);
      if (lang.length) teile.push(`⚠️ ${lang.length}× lang`);
      const zeile = `${cam.icon} ${cam.name}: ${own.length ? `${own.length} ${own.length === 1 ? "Clip" : "Clips"} · ${teile.join(' · ') || 'nicht ausgewertet'}` : 'keine Aufnahmen'}`;
      result.kameras[cam.key] = {name: cam.name, icon: cam.icon, typ: 'aussen', kanal: cam.channel, zeile, clips: own.length, episoden: eps, auffaellig: lang};
    }
    const byClip = new Map(notes.map(n => [`${n.ch}:${n.s}`, n]));
    for (const cam of cams) {
      for (const l of longs[cam.channel]) {
        const key = `${cam.channel}:${l.start}`;
        const n = byClip.get(key) || {ch: cam.channel, s: l.start, e: l.start + l.dauer, k: l.kategorie, rel: RELEVANT.includes(l.kategorie)};
        byClip.set(key, {...n, lang: true, t: l.beschreibung, ...(l.besonders ? {besonders: true} : {})});
      }
    }
    result.clips = [...byClip.values()].sort((a, b) => a.s - b.s);
    result.ki_bilder = st.aiUsed;
    result.ki_max = s.maxImages;
    result.ki_grenze_erreicht = !!st.budgetHit;
    result.fehler = st.errors.slice(0, 5);
    st.result = result;
    await saveState(st);
    return {st, night, result};
  }

  // Übergabe über das HA-Skript script.nvr_nachtanalyse_uebernehmen: Es löst ein Ereignis aus, eine Automation
  // schreibt die Daten per MQTT in sensor.nvr_nachtanalyse. So reicht ein Token ohne Admin-Rechte
  // (/api/states und mqtt.publish verlangen Admin). Gesendet wird nur, wenn sich etwas geändert hat.
  let lastPushed = '';
  async function pushToHa(result) {
    const kurz = Object.values(result.kameras).map(k => k.zeile.replace(/^\S+\s/, '')).join(' | ');
    const {clips, ...daten} = result;   // die Einordnung je Clip braucht nur die Archivseite
    const {aktualisiert, ...inhalt} = daten;
    const key = JSON.stringify(inhalt);
    if (key === lastPushed) return;
    await ha.call('script', HA_SCRIPT, {zustand: kurz.slice(0, 250) || 'keine Daten', daten});
    lastPushed = key;
  }

  async function commit(st, cfg) {   // Langzeitwerte und Kalendereintrag, einmal je Nacht
    for (const cam of Object.values(cfg.cameras).filter(c => c.kind === 'nestbox')) {
      const k = st.result.kameras[cam.key];
      const id = cam.key;   // vogelhaus_1 / vogelhaus_2
      const set = (entity, value) => ha.call('input_number', 'set_value', {entity_id: `input_number.${id}_daten_${entity}`, value});
      if (k.belegt) {
        await set('einflug', hoursOfDay(k.einflug));
        if (k.ausflug) await set('ausflug', hoursOfDay(k.ausflug));
      }
      await set('dauer', k.belegt ? k.dauer_h : 0);
      await set('voegel', k.belegt ? k.voegel : 0);
      await set('bewegungen', k.bewegungen);
      await set('auffaelligkeiten', k.auffaellig.length);
      await ha.call('input_text', 'set_value', {entity_id: `input_text.${id}_daten_art`, value: (k.art || '').slice(0, 100)});
      await ha.call('input_boolean', k.belegt ? 'turn_on' : 'turn_off', {entity_id: `input_boolean.${id}_daten_belegt`});
      if (k.belegt && cfg.calendar) {
        const details = [k.art ? `Art: ${k.art}` : '', `Vögel: ${k.voegel}`, `Bewegungen: ${k.bewegungen}`,
          k.unterbrechungen ? `Unterbrechungen: ${k.unterbrechungen}` : '',
          ...k.auffaellig.map(a => `⚠️ ${clock(a.start)} (${a.dauer_text} min): ${a.beschreibung}`)].filter(Boolean).join('\n');
        await ha.call('calendar', 'create_event', {
          entity_id: cfg.calendar,
          summary: `🐦 ${cam.name}${k.art ? `: ${k.art}` : ''}${k.voegel > 1 ? ` (${k.voegel} Vögel)` : ''}`,
          description: details,
          start_date_time: haDateTime(k.einflug),
          end_date_time: haDateTime(Math.max(k.ausflug || k.einflug + 60, k.einflug + 60)),
        });
      }
    }
    st.committed = true;
    await saveState(st);
    console.log(`Nachtanalyse ${st.date}: Langzeitwerte geschrieben`);
  }

  async function runOnce() {
    const cfg = JSON.parse(await fs.readFile(CONFIG_FILE, 'utf8'));
    for (const [ch, cam] of Object.entries(cfg.cameras)) cam.channel = Number(ch);
    await fs.mkdir(dir, {recursive: true});
    if (haBase && haToken && lat === null) {
      try { const c = await ha.get('/api/config'); tz = c.time_zone || tz; lat = c.latitude; lon = c.longitude; }
      catch (error) { console.error(`HA-Konfiguration: ${error.message}`); }
    }
    const s = await loadSettings();
    const now = Math.floor(Date.now() / 1000);
    const current = currentNightDate(now, s);
    for (const date of [shiftDate(current, -1), current]) {
      const night = makeNight(date, s);
      const over = now >= Math.max(night.birdEnd, night.outEnd) + 300;
      const known = await loadState(date, s.maxImages);
      if (date !== current && known.committed && known.result) continue;
      if (date !== current && !over) continue;
      const {st, result} = await analyzeNight(date, s, cfg, Math.min(now, Math.max(night.birdEnd, night.outEnd)));
      if (date === current && haBase && haToken) await pushToHa(result).catch(e => console.error(`HA: ${e.message}`));
      if (over && !st.committed && haBase && haToken) await commit(st, cfg).catch(e => console.error(`HA-Langzeitwerte: ${e.message}`));
      console.log(`Nachtanalyse ${date}: ${Object.values(result.kameras).map(k => k.zeile).join(' | ')} · KI ${st.aiUsed}/${s.maxImages}`);
    }
    // alte Zustandsdateien nach 60 Tagen löschen
    for (const name of await fs.readdir(dir)) {
      const m = name.match(/^(\d{4}-\d{2}-\d{2})\.json$/);
      if (m && Date.parse(m[1]) < Date.now() - 60 * 86400_000) await fs.rm(path.join(dir, name), {force: true});
    }
  }

  async function tick() {
    if (running) return;
    running = true;
    try { await runOnce(); }
    catch (error) { console.error(`Nachtanalyse: ${error.message}`); }
    finally { running = false; }
  }
  if (!haBase || !haToken) console.warn('Nachtanalyse: HA_BASE_URL/HA_TOKEN fehlen – keine Einstellungen, keine Übergabe an HA');
  if (!openaiKey) console.warn('Nachtanalyse: OPENAI_API_KEY fehlt – nur Episoden, keine KI');
  setTimeout(tick, 60_000);
  setInterval(tick, intervalMs).unref();

  return {
    run: tick,
    async get(date) {
      try { return JSON.parse(await fs.readFile(stateFile(date), 'utf8')).result || null; } catch { return null; }
    },
  };
}

// nur für Tests
export const _test = {setAsk(fn) { ask = fn; }, prepareImage, maskFile, encodePng, inPolygon, sunUnix, makeNight, localToUnix, setPlace(z, la, lo) { tz = z; lat = la; lon = lo; }, hoursOfDay, clock};
