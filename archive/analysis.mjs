// KI-Nachtanalyse der NVR-Kameras.
// Fasst die Bewegungsclips einer Nacht zu Episoden zusammen, markiert auffällig lange Clips,
// verfolgt die Belegung der Nistkästen und lässt verkleinerte, maskierte Bilder von OpenAI
// einordnen. Ergebnisse gehen als sensor.nvr_nachtanalyse an Home Assistant; nach Ende der
// Nacht werden die Langzeitwerte der Vogelhäuser und ein Kalendereintrag geschrieben.
//
// Nistkästen – Grundsatz: keine Annahmen. Belegt/leer gilt nur, was ein geprüftes Bild zeigt.
//  - Dämmerung (abends Sonnenuntergang −Puffer … +150 min, morgens Sonnenaufgang −120 min … +Puffer):
//    jeder Clip wird am ENDE geprüft; bei einem Wechsel zusätzlich am Anfang (Einflug/Ausflug im Clip).
//  - Nachts bei Belegung: Live-Standbild im einstellbaren Intervall, dazu sehr lange Clips (3 Bilder,
//    u. a. auf fremde Tiere wie Marder). Kurze Clips bleiben „nicht geprüft“.
//  - Nachts ohne Belegung: jeder Clip wird geprüft (später Einflug).
//  - Wechsel werden durch eine zweite Prüfung bestätigt; Aufnahmelücken (NVR aus) werden erkannt.
//  - Ohne Bewegung kein Wechsel: Folgt auf einen Vogel ein „leer“, zeigt eine Bildfolge bis zum letzten Bild der
//    Bewegung davor den Zustand bis zur nächsten Bewegung (Endprüfung); abweichende Livebilder sind Fehlmessungen.
// Einstellungen (KI an/aus, Obergrenze, Schwellen, Puffer, Intervalle) liest der Dienst aus
// HA-Helfern, Kameras, Masken und Bildbeschreibungen aus analysis.json (siehe analysis.example.json).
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
const HA_EVENT_SCRIPT = process.env.HA_EVENT_SCRIPT || 'nvr_vogelhaus_ereignis';
const openaiKey = process.env.OPENAI_API_KEY;
const openaiModel = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const publicBase = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
const intervalMs = Number(process.env.ANALYSIS_INTERVAL_MIN || 10) * 60_000;
// Listenpreis in US-Dollar je 1 Mio. Tokens (gpt-4o-mini); nur für die Kostenanzeige
const PRICE_IN = Number(process.env.OPENAI_PRICE_IN || 0.15);
const PRICE_OUT = Number(process.env.OPENAI_PRICE_OUT || 0.60);
const EVENING_AFTER_SUNSET = 150 * 60;    // Abenddämmerung: bis 150 min nach Sonnenuntergang
const MORNING_BEFORE_SUNRISE = 120 * 60;  // Morgendämmerung: ab 120 min vor Sonnenaufgang
const MORNING_LIVE_MAX = 15 * 60;         // morgens bei Belegung spätestens alle 15 min ein Livebild
const GAP_MIN = 10 * 60;                  // Aufnahmelücke: mindestens 10 min ohne jede Aufnahme
const LEER_WIDERLEGT_MAX = 5 * 60;        // ein einzelnes „leer“, das die nächste Prüfung binnen 5 min widerlegt, ist eine Fehlmessung
const ENDE_MAX_JE_LAUF = 6;               // höchstens so viele neue Endprüfungen je Nistkasten und Lauf (je 3–4 Bilder)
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
  const sunset = Math.round(sunUnix(prev, false)), sunrise = Math.round(sunUnix(date, true));
  const birdStart = sunset - s.buffer * 60, birdEnd = sunrise + s.buffer * 60;
  const eveEnd = Math.min(sunset + EVENING_AFTER_SUNSET, birdEnd);
  return {
    date, birdStart, birdEnd,
    eveEnd, mornStart: Math.max(sunrise - MORNING_BEFORE_SUNRISE, eveEnd),   // dazwischen: „nachts“
    outStart: localToUnix(beginPrev ? prev : date, s.beginn),
    outEnd: localToUnix(date, s.ende),
  };
}
function phaseOf(night, t) { return t < night.eveEnd ? 'abend' : t < night.mornStart ? 'nacht' : 'morgen'; }
function currentNightDate(now, s) {
  const today = localDate(now);
  return now >= sunUnix(today, false) - s.buffer * 60 ? shiftDate(today, 1) : today;
}

// ---------------------------------------------------------------- Einstellungen
async function loadSettings() {
  const ids = ['input_boolean.nvr_ki_auswertung', 'input_number.nvr_ki_max_bilder', 'input_number.nvr_lang_faktor',
    'input_number.nvr_lang_minuten', 'input_number.nvr_vogelhaus_puffer', 'input_number.nvr_episode_lucke',
    'input_number.nvr_vogelhaus_intervall_nacht', 'input_number.nvr_vogelhaus_takt_daemmerung',
    'input_number.nvr_vogelhaus_lang_minuten', 'input_datetime.nachtbericht_beginn', 'input_datetime.nachtbericht_ende'];
  const values = haBase && haToken ? await Promise.all(ids.map(id => ha.state(id))) : ids.map(() => null);
  const v = Object.fromEntries(ids.map((id, i) => [id.split('.')[1], values[i]]));
  const num = (value, fallback) => (value !== null && Number.isFinite(Number(value)) ? Number(value) : fallback);
  const time = (value, fallback) => (/^\d{2}:\d{2}(:\d{2})?$/.test(value || '') ? value : fallback);
  return {
    enabled: v.nvr_ki_auswertung !== 'off',
    maxImages: num(v.nvr_ki_max_bilder, 1000),
    longFactor: num(v.nvr_lang_faktor, 2.5),
    longMinutes: num(v.nvr_lang_minuten, 2),
    buffer: num(v.nvr_vogelhaus_puffer, 60),
    gap: num(v.nvr_episode_lucke, 10),
    nightInterval: Math.max(5, num(v.nvr_vogelhaus_intervall_nacht, 30)),   // min, Livebild nachts bei Belegung
    duskStep: Math.max(1, num(v.nvr_vogelhaus_takt_daemmerung, 2)),         // min, Takt in der Dämmerung
    nestLongMinutes: num(v.nvr_vogelhaus_lang_minuten, 3),                  // min, „sehr lang“ im Nistkasten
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
// Nistkasten: ein Bild (Clip-Ende, Clip-Anfang oder Livebild)
const NEST_KATEGORIEN = ['Vogel', 'anderes Tier', 'Insekt/Spinne', 'leer', 'unklar'];
const NEST_OBJEKT = {type: 'string', description: 'Konkretes Tier im Singular, z. B. Kohlmeise, Marder, Katze, Eichhörnchen, Spinne; leer wenn nichts'};
const NEST_ART = {type: 'string', description: 'Vogelart auf Deutsch, z. B. Kohlmeise, Blaumeise; "unbekannt" wenn nicht erkennbar; leer wenn kein Vogel'};
const SCHEMA_NEST = {
  type: 'object', additionalProperties: false,
  required: ['kategorie', 'objekt', 'art', 'anzahl', 'beschreibung', 'unsicher'],
  properties: {
    kategorie: {type: 'string', enum: NEST_KATEGORIEN, description: 'Vogel = mindestens ein Vogel im Kasten; anderes Tier = z. B. Marder, Katze, Eichhörnchen, Maus oder eine Pfote/Kralle im oder am Kasten; Insekt/Spinne = direkt vor der Linse; leer = kein Tier im Kasten; unklar = nicht beurteilbar'},
    objekt: NEST_OBJEKT, art: NEST_ART,
    anzahl: {type: 'integer', description: 'Anzahl der Vögel, 0 wenn keiner'},
    beschreibung: {type: 'string', description: 'Höchstens 12 Wörter'},
    unsicher: {type: 'boolean', description: 'true, wenn das Bild für eine sichere Aussage zu dunkel/unscharf ist'},
  },
};
// Nistkasten: sehr lange Aufnahme, drei Bilder (Anfang, Mitte, Ende)
const NEST_ZUSTAND = {type: 'string', enum: ['Vogel', 'leer', 'unklar']};
const SCHEMA_NEST_LANG = {
  type: 'object', additionalProperties: false,
  required: ['kategorie', 'fremdes_tier', 'objekt', 'anfang', 'ende', 'art', 'anzahl', 'beschreibung', 'besonders'],
  properties: {
    kategorie: {type: 'string', enum: NEST_KATEGORIEN, description: 'Was ist überwiegend zu sehen?'},
    fremdes_tier: {type: 'boolean', description: 'true, wenn auf IRGENDEINEM Bild ein anderes Tier als ein Vogel (z. B. Marder, Katze, Eichhörnchen, Maus) oder eine Pfote/Kralle im oder am Kasten zu sehen ist'},
    objekt: NEST_OBJEKT,
    anfang: {...NEST_ZUSTAND, description: 'Ist auf dem ERSTEN Bild ein Vogel im Kasten?'},
    ende: {...NEST_ZUSTAND, description: 'Ist auf dem LETZTEN Bild ein Vogel im Kasten?'},
    art: NEST_ART,
    anzahl: {type: 'integer', description: 'Höchste Anzahl Vögel auf einem Bild'},
    beschreibung: {type: 'string', description: 'Was ist passiert? Höchstens 15 Wörter'},
    besonders: {type: 'boolean', description: 'true, wenn etwas Ungewöhnliches oder Beachtenswertes zu sehen ist'},
  },
};
// Nistkasten: Gegenprüfung, wenn eine Prüfung ein fremdes Tier meldet (andere bzw. dieselben Bilder, höhere Auflösung)
// Reihenfolge = Reihenfolge der Antwort: erst beschreiben, dann beurteilen
const SCHEMA_NEST_GEGEN = {
  type: 'object', additionalProperties: false, required: ['beschreibung', 'eindeutig', 'fremdes_tier', 'objekt'],
  properties: {
    beschreibung: {type: 'string', description: 'Was ist zu sehen, wie deutlich? Höchstens 12 Wörter'},
    eindeutig: {type: 'boolean', description: 'true nur, wenn das Tier auf mindestens einem Bild scharf genug für eine sichere Bestimmung ist (z. B. Kopf mit Augen, Ohren oder Schnabel/Schnauze, Pfote mit Krallen); false, wenn es nur unscharf, als Fell-/Federball oder angeschnitten zu sehen ist'},
    fremdes_tier: {type: 'boolean', description: 'true, wenn das Tier ein anderes Tier als ein Vogel ist (z. B. Marder, Katze, Eichhörnchen, Maus) oder eine Pfote/Kralle zu sehen ist'},
    objekt: NEST_OBJEKT,
  },
};
// Nistkasten: Endprüfung – Bildfolge bis zum allerletzten Bild einer Bewegungsaufnahme (Zustand nach dieser Bewegung)
const SCHEMA_NEST_ENDE = {
  type: 'object', additionalProperties: false, required: ['beschreibung', 'ausflug', 'ende'],
  properties: {
    beschreibung: {type: 'string', description: 'Was passiert in der Bildfolge? Höchstens 12 Wörter'},
    ausflug: {type: 'boolean', description: 'true, wenn ein Vogel in der Bildfolge durch das Einflugloch hinausklettert (zuletzt nur noch der Schwanz im Loch oder nichts mehr zu sehen)'},
    ende: {...NEST_ZUSTAND, description: 'Ist auf dem LETZTEN Bild ein Vogel im Kasten? Ist vom Vogel nur noch der Schwanz im Einflugloch zu sehen, ist der Kasten leer.'},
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
  const data = JSON.parse(text2);
  return {...JSON.parse(data.choices[0].message.content), _usage: data.usage || null};   // _usage: Tokenzählung
}

let ask = askOpenAI;           // in Tests austauschbar
let prepare = prepareImage;    // in Tests austauschbar (ohne ffmpeg)

// ---------------------------------------------------------------- Analyse
const NEST_FRAGE = 'Ist ein Vogel im Kasten (wie viele, welche Art)? Ist ein anderes Tier (z. B. Marder, Katze, Eichhörnchen, Maus) '
  + 'oder eine Pfote/Kralle im oder am Kasten zu sehen? Oder ist der Kasten leer?';
const GEGEN_FRAGE = 'Ist auf einem der Bilder eindeutig ein anderes Tier als ein Vogel (z. B. Marder, Katze, Eichhörnchen, Maus) '
  + 'oder eine Pfote/Kralle im oder am Kasten zu erkennen? Ein Tier direkt unter der Kamera ist oft nur unscharf zu sehen: '
  + 'Nutze die Nachbarbilder, auf denen es deutlicher ist. Ein Vogel nahe an der Kamera wirkt groß und unscharf, '
  + 'ein aufgeplusterter Vogel rund und fellartig.';
// Bildfolge für die Gegenprüfung: alle 3 s rund um t (Sekunden ab Clip-Beginn), innerhalb des Clips, höchstens 5 Bilder
function gegenFolge(t, dur) {
  const lo = 0.5, hi = Math.max(lo, dur - 0.5), offs = [];
  for (const d of [0, -3, 3, -6, 6, -9, 9, -12, 12]) {
    const o = Math.min(hi, Math.max(lo, t + d));
    if (!offs.some(x => Math.abs(x - o) < 1.5)) offs.push(o);
    if (offs.length === 5) break;
  }
  return offs.sort((a, b) => a - b);
}
// Bildfolge für die Endprüfung: die letzten Sekunden einer Aufnahme bis zum allerletzten Bild (Sekunden ab Clip-Beginn)
function endeFolge(dur) {
  const offs = [];
  for (const d of [9, 6, 3, 0.5]) {
    const o = Math.max(0.5, dur - d);
    if (!offs.some(x => Math.abs(x - o) < 1.5)) offs.push(o);
  }
  return offs;
}
// Fremdtier-Befund, den die Gegenprüfung nicht bestätigt hat (false = widerlegt, null = nicht möglich).
// Ältere Ergebnisse ohne Gegenprüfung (Feld fehlt) gelten wie bisher als Befund.
const unbestaetigt = b => b.typ === 'fremdes_tier' && (b.bestaetigt === false || b.bestaetigt === null);
// Von der Gegenprüfung nicht bestätigt (widerlegt oder nicht eindeutig): nur ein Hinweis, keine Warnung
const nichtBestaetigt = b => b.typ === 'fremdes_tier' && b.bestaetigt === false;
// Kohl- und Blaumeise sind auf den Nachtbildern nicht sicher zu unterscheiden: angezeigt wird „Meise“.
// Die Antwort der KI bleibt im Zwischenspeicher unverändert.
const MEISE = /(?<![A-Za-zÄÖÜäöüß])[A-Za-zÄÖÜäöüß]*meise(n?)(?![A-Za-zÄÖÜäöüß])/gi;
const meiseText = s => (typeof s === 'string' ? s.replace(MEISE, 'Meise$1') : s);
const artAnzeige = a => (a && /meise$/i.test(a.trim()) ? 'Meise' : a);

// Zustand, den eine Prüfung zeigt: 'belegt' | 'leer' | null (nicht beurteilbar)
function nestZustand(r, src) {
  if (!r) return null;
  const k = src === 'lang' || src === 'endpruefung' ? r.ende : src === 'lang_anfang' ? r.anfang : r.kategorie;
  return k === 'Vogel' ? 'belegt' : k === 'leer' ? 'leer' : null;
}
function nestFremd(r, src) {
  if (!r || src === 'lang_anfang' || src === 'endpruefung') return false;
  return src === 'lang' ? !!r.fremdes_tier : r.kategorie === 'anderes Tier';
}
// Aufnahmelücken: Zeiträume ≥ GAP_MIN ohne jede Aufnahme (alle Kanäle, auch Daueraufnahme).
// Ein offenes Ende zählt nicht – die laufende Aufnahme steht evtl. noch nicht in der Liste.
function gapsOf(items, from, to, minSec = GAP_MIN) {
  const gaps = [];
  let cur = from;
  for (const i of items.filter(x => x.e > from && x.s < to).sort((a, b) => a.s - b.s)) {
    if (i.s - cur >= minSec) gaps.push([cur, i.s]);
    cur = Math.max(cur, i.e);
  }
  return gaps;
}
// Anteile am Bildbudget: je Nistkasten 30 %, Außenkameras zusammen 20 %, der Rest frei für alle
function budgetShares(max, nestChannels) {
  const groups = {};
  const nestShare = nestChannels.length ? Math.floor(max * 0.6 / nestChannels.length) : 0;
  for (const ch of nestChannels) groups[`ch${ch}`] = nestShare;
  groups.aussen = Math.floor(max * 0.2);
  return {groups, free: Math.max(0, max - Object.values(groups).reduce((a, b) => a + b, 0))};
}

export function startAnalysis(deps) {
  const hass = deps.ha || ha;   // in Tests austauschbar
  const dir = path.join(deps.cacheDir, 'analysis');
  const stateFile = date => path.join(dir, `${date}.json`);
  const recomputeFile = path.join(dir, 'nachrechnen.json');
  let running = false;
  let nvrFailSince = null;   // seit wann die NVR-Suche scheitert (NVR aus/nicht erreichbar)

  // Version 2: Nächte, die mit fehlerhafter NVR-Suche (parallele Abfragen) ausgewertet wurden, neu berechnen
  // und neu übernehmen; die zwischengespeicherten KI-Antworten bleiben erhalten.
  // Version 3: Ergebnis enthält zusätzlich die Einordnung je Clip (für die Archivseite); nur neu berechnen.
  // Version 4: Nistkasten-Belegung aus Zustandsverfolgung (Live-Bilder, Lücken, Befunde); nur neu berechnen.
  const STATE_VERSION = 4;
  async function loadState(date, max) {
    const fresh = {date, version: STATE_VERSION, ai: {}, aiUsed: 0, committed: false, result: null};
    let saved = fresh;
    try {
      saved = JSON.parse(await fs.readFile(stateFile(date), 'utf8'));
      if ((saved.version || 1) < 2) Object.assign(saved, {committed: false, result: null});
      if ((saved.version || 1) < STATE_VERSION) Object.assign(saved, {version: STATE_VERSION, result: null});
    } catch { /* neue Nacht */ }
    return {
      nest: {}, used: {alt: saved.aiUsed || 0}, tokens: {ein: 0, aus: 0}, events: {},
      ...saved, max, errors: [], budgetGroups: new Set(),
    };
  }
  async function saveState(st) {
    const {max, errors, budgetHit, budgetGroups, quotaHit, kiStatus, shares, ...rest} = st;
    await fs.writeFile(stateFile(st.date), JSON.stringify(rest));
  }

  async function thumbBuffer(clip) {
    if (deps.thumbImage) return deps.thumbImage(clip.raw);   // Tests
    const key = deps.thumbKey(clip.raw);
    if (!deps.hasThumb(key)) {
      deps.enqueueThumb(clip.raw, true);
      for (let i = 0; i < 45 && !deps.hasThumb(key); i++) await sleep(2000);
    }
    if (!deps.hasThumb(key)) throw new Error('Kein Vorschaubild');
    return fs.readFile(deps.thumbFile(key));
  }
  // Reicht das Budget der Gruppe (eigener Anteil, sonst der freie Rest)?
  function budgetOk(st, group, n) {
    if (st.aiUsed + n > st.max) return false;
    const {groups, free} = st.shares;
    const over = g => Math.max(0, (st.used[g] || 0) - (groups[g] ?? 0));
    const freeUsed = Object.keys(st.used).reduce((sum, g) => sum + over(g), 0);
    const needFree = Math.max(0, (st.used[group] || 0) + n - (groups[group] ?? 0)) - over(group);
    return needFree <= free - freeUsed;
  }
  // Eine KI-Anfrage mit Zwischenspeicher und Budget (n = Zahl der Bilder, group = ch<N> oder aussen)
  async function cached(st, key, n, enabled, fn, group = 'aussen') {
    if (key in st.ai) return st.ai[key];
    if (!enabled || (!openaiKey && ask === askOpenAI) || st.quotaHit) return null;
    if (!budgetOk(st, group, n)) { st.budgetHit = true; st.budgetGroups.add(group); return null; }
    st.aiUsed += n;
    st.used[group] = (st.used[group] || 0) + n;
    try {
      const {_usage, ...result} = await fn();
      if (_usage) { st.tokens.ein += _usage.prompt_tokens || 0; st.tokens.aus += _usage.completion_tokens || 0; }
      st.ai[key] = result;
      await saveState(st);
      return result;
    } catch (error) {
      if (/HTTP 429/.test(error.message)) {   // abgelehnt, kostet nichts; in diesem Lauf keine weiteren Anfragen
        st.aiUsed -= n; st.used[group] -= n; st.quotaHit = true;
        st.kiStatus = /insufficient_quota|billing/i.test(error.message) ? 'OpenAI-Limit erreicht' : 'OpenAI ausgelastet';
      }
      st.errors.push(`${key}: ${error.message}`);
      console.error(`KI ${key}: ${error.message}`);
      return null;
    }
  }
  const thumbUrl = c => `${publicBase}/archive/thumb?channel=${c.channel}&start=${c.s}&end=${c.e}&type=${c.type}`;
  const archiveUrl = c => `${publicBase}/cameras/#archiv&date=${localDate(c.s)}&t=${c.s}&cam=nvr:${c.channel}`;
  const archiveAt = (channel, t) => `${publicBase}/cameras/#archiv&date=${localDate(t)}&t=${t}&cam=nvr:${channel}`;

  async function recordingsOfNight(date) {
    // Kein stilles Leer-Ergebnis: schlägt die Suche fehl, bricht der Lauf ab und wird später wiederholt.
    const lists = [];
    try {
      for (const d of [shiftDate(date, -1), date]) lists.push(await deps.day(d));
    } catch (error) { error.nvr = true; throw error; }
    const all = lists.flat().map(i => ({raw: i, channel: i.channel, type: i.type, s: deps.fromNvr(i.start), e: deps.fromNvr(i.end)}))
      .sort((a, b) => a.s - b.s);
    return {all, clips: all.filter(c => c.type !== 1)};
  }
  const typicalCache = new Map();   // date -> {at, value}: die Clip-Längen der Vortage ändern sich kaum
  async function typicalLengths(date) {
    const hit = typicalCache.get(date);
    if (hit && Date.now() - hit.at < 3600_000) return hit.value;
    const lists = [];
    for (const k of [0, 1, 2, 3]) lists.push(await deps.day(shiftDate(date, -k)).catch(() => []));
    const per = new Map();
    for (const i of lists.flat()) if (i.type !== 1) (per.get(i.channel) || per.set(i.channel, []).get(i.channel)).push(i.end - i.start);
    const median = arr => { const s = [...arr].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 40; };
    const value = new Map([...per].map(([ch, arr]) => [ch, median(arr)]));
    typicalCache.clear();
    typicalCache.set(date, {at: Date.now(), value});
    return value;
  }

  async function longClip(st, cam, clip, enabled) {
    const dur = clip.e - clip.s;
    return cached(st, `L:${clip.channel}:${clip.s}`, 3, enabled, async () => {
      const raw = [await thumbBuffer(clip),
        await deps.grabFrame(clip.raw, dur * 0.5, {width: 640}),
        await deps.grabFrame(clip.raw, Math.max(dur * 0.85, dur - 6), {width: 640})];
      const imgs = [];
      for (const r of raw) imgs.push(await prepare(r, cam, dir));
      return ask(cam, `Drei Bilder aus EINER ungewöhnlich langen Aufnahme (${Math.round(dur)} s): Anfang, Mitte, Ende. `
        + 'Was ist in dieser Zeit passiert? Ist etwas Besonderes zu sehen, das auf dem ersten Bild allein nicht erkennbar ist?',
      imgs, 'lange_aufnahme', SCHEMA_EVENT);
    });
  }

  // ------------------------------------------------ Nistkasten: Belegung nur aus geprüften Bildern
  async function analyzeNestbox(st, cam, own, night, now, ctx) {
    const ch = cam.channel, group = `ch${ch}`;
    const {enabled, realtime, s, gaps, notes} = ctx;
    const nest = st.nest[ch] ||= {live: []};
    const longSec = s.nestLongMinutes * 60;
    const one = (key, text, image) => cached(st, key, 1, enabled, async () =>
      ask(cam, text, [await prepare(await image(), cam, dir)], 'nistkasten', SCHEMA_NEST), group);
    const checkEnd = c => one(`B:${ch}:${c.s}`, `Innenansicht eines Vogel-Nistkastens, Bild vom ENDE einer Bewegungsaufnahme (${clock(c.s)}). ${NEST_FRAGE}`,
      () => deps.grabFrame(c.raw, Math.max((c.e - c.s) * 0.9, c.e - c.s - 4), {width: 640}));
    const checkStart = c => one(`BA:${ch}:${c.s}`, `Innenansicht eines Vogel-Nistkastens, Bild vom ANFANG einer Bewegungsaufnahme (${clock(c.s)}). ${NEST_FRAGE}`,
      () => thumbBuffer(c));
    const checkLong = c => cached(st, `NL:${ch}:${c.s}`, 3, enabled, async () => {
      const dur = c.e - c.s;
      const raw = [await thumbBuffer(c), await deps.grabFrame(c.raw, dur * 0.5, {width: 640}),
        await deps.grabFrame(c.raw, Math.max(dur * 0.9, dur - 4), {width: 640})];
      const imgs = [];
      for (const r of raw) imgs.push(await prepare(r, cam, dir));
      return ask(cam, `Innenansicht eines Vogel-Nistkastens: drei Bilder aus EINER sehr langen Aufnahme (${Math.round(dur)} s, ab ${clock(c.s)}): `
        + 'Anfang, Mitte, Ende. Was ist passiert? Ist auf einem der Bilder ein anderes Tier als ein Vogel (z. B. Marder, Katze, '
        + 'Eichhörnchen) oder eine Pfote/Kralle im oder am Kasten? Ist auf dem ersten und auf dem letzten Bild ein Vogel im Kasten?',
      imgs, 'nistkasten_lang', SCHEMA_NEST_LANG);
    }, group);
    // Gegenprüfung eines Fremdtier-Befunds: eigene Frage, höhere Auflösung. Bei Clips eine Bildfolge (alle 3 s) rund um
    // das geprüfte Bild – ein Tier direkt unter der Kamera ist oft nur ein unscharfer Ball und erst auf einem Nachbarbild
    // erkennbar. Beim Livebild ein neues Livebild. null = nicht möglich (Budget, KI aus, Livebild zu alt).
    const gegen = async x => {
      const c = x.c, key = `F:${ch}:${x.src}:${c ? c.s : x.t}`;
      if (key in st.ai) return st.ai[key];
      let bilder, wann;
      if (x.src === 'live') {
        if (!realtime || now - x.t > 300) return null;   // ein späteres Livebild zeigt nicht mehr denselben Moment
        bilder = [() => deps.snapshot(ch)]; wann = `aktuelles Livebild (${clock(now)})`;
      } else {
        const dur = c.e - c.s, ende = Math.max(dur * 0.9, dur - 4);
        const offs = x.src === 'lang' ? [0.5, dur * 0.25, dur * 0.5, dur * 0.75, ende] : gegenFolge(x.src === 'anfang' ? 0.5 : ende, dur);
        bilder = offs.map(off => () => deps.grabFrame(c.raw, off, {width: 1280}));
        wann = `Bildfolge aus EINER Aufnahme (${offs.length} Bilder in zeitlicher Reihenfolge ab ${clock(c.s)})`;
      }
      return cached(st, key, bilder.length, enabled, async () => {
        const imgs = [];
        for (const b of bilder) imgs.push(await prepare(await b(), cam, dir, 768, 432));
        return ask(cam, `Innenansicht eines Vogel-Nistkastens (Kamera oben), ${wann}. Genaue Gegenprüfung: ${GEGEN_FRAGE}`,
          imgs, 'nistkasten_gegen', SCHEMA_NEST_GEGEN, 'high');
      }, group);
    };
    // true | false (widerlegt oder nicht eindeutig erkennbar) | null (nicht möglich)
    const bestaetigt = x => (x.gegen ? !!x.gegen.fremdes_tier && x.gegen.eindeutig !== false : null);
    // Endprüfung: Bildfolge bis zum allerletzten Bild einer Aufnahme – der Zustand nach dieser Bewegung
    const checkEndeGenau = c => cached(st, `A:${ch}:${c.s}`, endeFolge(c.e - c.s).length, enabled, async () => {
      const offs = endeFolge(c.e - c.s), imgs = [];
      for (const off of offs) imgs.push(await prepare(await deps.grabFrame(c.raw, off, {width: 640}), cam, dir));
      return ask(cam, `Innenansicht eines Vogel-Nistkastens (Kamera oben): ${offs.length} Bilder in zeitlicher Reihenfolge vom ENDE einer `
        + `Bewegungsaufnahme (${clock(c.s)}–${clock(c.e)}), das letzte ist das allerletzte Bild der Aufnahme. Ist auf dem letzten Bild `
        + 'noch ein Vogel im Kasten, oder ist der Kasten leer? Klettert ein Vogel durch das Einflugloch hinaus?',
      imgs, 'nistkasten_ende', SCHEMA_NEST_ENDE);
    }, group);

    // Ohne Bewegung kein Ausflug: frühester Zeitpunkt ab a, zu dem eine Bewegungsaufnahme läuft oder eine Aufnahmelücke
    // beginnt (dann ist nichts auszuschließen). Ein „leer“ vor diesem Zeitpunkt zeigt nur, dass der Vogel nicht erkannt wurde.
    const bewegtAb = a => Math.min(Infinity, ...own.filter(c => c.e >= a).map(c => c.s), ...gaps.filter(([, g1]) => g1 > a).map(([g0]) => g0));
    // Nächste Bewegung nach dem Ende von Clip c (Beginn einer späteren Aufnahme oder einer Aufnahmelücke)
    const bewegtNach = c => Math.min(Infinity, ...own.filter(k => k !== c && k.e > c.e).map(k => k.s), ...gaps.filter(([, g1]) => g1 > c.e).map(([g0]) => g0));

    // 1. Prüfungen in zeitlicher Reihenfolge; ob ein Clip nachts geprüft wird, hängt vom letzten Zustand ab
    const readings = [], auffaellig = [], uebersprungen = [];
    let last = null, lastBelegtT = null, endeZ = null;   // endeZ: Ergebnis der Endprüfung der zuletzt durchlaufenen Aufnahme
    const add = x => {
      x.z0 = x.z = nestZustand(x.r, x.src); x.obs = x.c ? `c${x.c.s}` : `l${x.t}`; readings.push(x);
      if (x.src === 'live' && endeZ && x.z && x.z !== endeZ) return;   // widerspricht der Endprüfung ohne Bewegung dazwischen (1b.)
      if (x.z) last = x.z;
      if (x.z === 'belegt') lastBelegtT = Math.max(lastBelegtT ?? x.t, x.t);
    };
    const addEnde = c => {   // vorhandene Endprüfung (Zwischenspeicher) direkt nach den übrigen Prüfungen der Aufnahme
      const r = st.ai[`A:${ch}:${c.s}`];
      if (r) { add({t: c.e, src: 'endpruefung', c, r}); endeZ = nestZustand(r, 'endpruefung'); }
    };
    const lives = nest.live.filter(l => l.t >= night.birdStart && l.t < night.birdEnd);
    const items = [...own.map(c => ({t: c.e, c})), ...lives.map(l => ({t: l.t, live: l}))].sort((a, b) => a.t - b.t);
    for (const it of items) {
      if (it.live) { add({t: it.t, src: 'live', r: st.ai[it.live.key] || null, zweck: it.live.zweck}); continue; }
      const c = it.c;
      endeZ = null;
      if (c.e - c.s >= longSec) {
        const r = await checkLong(c);
        add({t: c.s, src: 'lang_anfang', c, r});
        add({t: c.e, src: 'lang', c, r});
        auffaellig.push({start: c.s, dauer: c.e - c.s, dauer_text: minSec(c.e - c.s), kategorie: r?.kategorie || '',
          objekt: r?.objekt || '', beschreibung: meiseText(r?.beschreibung) || 'noch nicht ausgewertet', besonders: !!(r?.besonders || r?.fremdes_tier),
          fremdes_tier: !!r?.fremdes_tier, bild: thumbUrl(c), archiv: archiveUrl(c)});
        addEnde(c);
        continue;
      }
      if (phaseOf(night, c.s) === 'nacht' && last === 'belegt') { uebersprungen.push(c); addEnde(c); continue; }
      const before = last;
      const r = await checkEnd(c);
      const z = nestZustand(r, 'ende');
      // Wechsel (oder erster Vogel): zusätzlich den Clip-Anfang prüfen – geschah es in diesem Clip? Ebenso beim ersten
      // Clip nach dem letzten Vogel, wenn dazwischen nur „leer“ ohne Bewegung lag (dann ist hier der Ausflug).
      const ersteBewegung = z === 'leer' && before === 'leer' && lastBelegtT !== null && bewegtAb(lastBelegtT) >= c.s;
      if (z && (before === null ? z === 'belegt' : z !== before || ersteBewegung)) add({t: c.s, src: 'anfang', c, r: await checkStart(c)});
      add({t: c.e, src: 'ende', c, r});
      addEnde(c);
    }

    // Zeitlich ordnen: Clips laufen nach ihrem Ende ein, ihr Anfangsbild liegt aber davor (evtl. vor einem Livebild).
    // Die Sortierung ist stabil: Die Endprüfung bleibt hinter dem Endbild derselben Aufnahme.
    readings.sort((a, b) => a.t - b.t);

    // 1b. Endprüfung bei einem Wechsel „belegt“ → „leer“, der nicht in einer Aufnahme selbst liegt (Anfang Vogel, Ende leer):
    // Das Ende der letzten Bewegung davor wird genauer geprüft (Bildfolge bis zum allerletzten Bild). Bis zur nächsten
    // Bewegung ändert sich nichts – abweichende Prüfungen dazwischen (meist Livebilder) sind Fehlmessungen, in beide
    // Richtungen (10.12.: Vogel saß, Livebilder „leer“; 12.12. VH2: ausgeflogen, Livebilder „fünf Meisen“). Zeigt auch das
    // Ende „leer“, wird die Bewegung davor geprüft, solange sie nach dem letzten Vogel lag: So wird der Ausflug einer
    // Aufnahme zugeordnet.
    const endeVon = c => readings.find(x => x.src === 'endpruefung' && x.c === c) || null;
    const versucht = new Set(readings.filter(x => x.src === 'endpruefung').map(x => x.c));
    const verwerfen = () => {
      for (const x of readings) { x.z = x.z0; x.verworfen = false; }
      for (const a of readings.filter(x => x.src === 'endpruefung' && x.z0)) {
        const bis = bewegtNach(a.c);
        for (const x of readings) {
          if (x.z && x.c !== a.c && x.z !== a.z0 && x.t >= a.t && x.t < bis) { x.z = null; x.verworfen = true; }
        }
      }
    };
    const endpruefungen = async () => {
      for (let n = 0; n < ENDE_MAX_JE_LAUF; n++) {
        verwerfen();
        const info = readings.filter(x => x.z);
        let ziel = null;
        for (let i = 1; i < info.length && !ziel; i++) {
          const prev = info[i - 1], y = info[i];
          if (prev.z !== 'belegt' || y.z !== 'leer' || (y.c && y.c === prev.c)) continue;   // im selben Clip: Anfang Vogel, Ende leer
          let k = own.findLast(c => c.s < y.t);   // letzte Bewegung vor dem „leer“ (bzw. die Aufnahme, deren Ende „leer“ zeigt)
          if (k && versucht.has(k)) {   // schon genauer geprüft: zeigt ihr Ende „leer“, die Bewegung davor (nach dem letzten Vogel)
            k = endeVon(k)?.z0 === 'leer' ? own.findLast(c => c.s < k.s && c.e > prev.t) : null;
            if (k && versucht.has(k)) k = null;
          }
          ziel = k || null;
        }
        if (!ziel) return;
        versucht.add(ziel);
        const r = await checkEndeGenau(ziel);
        if (r) { add({t: ziel.e, src: 'endpruefung', c: ziel, r}); readings.sort((a, b) => a.t - b.t); }
      }
      verwerfen();
    };
    await endpruefungen();

    // 2. Live-Prüfung (nur während der laufenden Nacht): Grundzustand, Bestätigung, Intervall
    let nextDue = null;
    if (realtime && enabled && now >= night.birdStart && now < night.birdEnd) {
      const info = readings.filter(x => x.z);
      const lastInfo = info.at(-1), lastLive = lives.at(-1);
      const lastAny = Math.max(lastInfo?.t || 0, lastLive?.t || 0);
      const lastBelegt = info.findLast(x => x.z === 'belegt');
      const unbewegt = lastInfo?.z === 'leer' && !!lastBelegt && lastInfo.t < bewegtAb(lastBelegt.t);   // „leer“ zählt nicht (3.)
      const phase = phaseOf(night, now);
      let due = null, zweck = null;
      if (!lastInfo) {
        due = lastLive ? lastLive.t + (phase === 'abend' ? 600 : s.nightInterval * 60) : now; zweck = 'grundzustand';
      } else {
        // Wie viele verschiedene Beobachtungen zeigen den aktuellen Zustand, und gab es davor einen anderen?
        const obs = new Set();
        let k = info.length - 1;
        for (; k >= 0 && info[k].z === lastInfo.z; k--) obs.add(info[k].obs);
        const wechsel = k >= 0 || lastInfo.z === 'belegt';
        if (wechsel && obs.size < 2) {
          due = Math.max(lastInfo.t + 60, lastLive && lastLive.t > lastInfo.t ? lastLive.t + 300 : 0); zweck = 'bestaetigung';
        } else if (lastInfo.z === 'belegt' || unbewegt) {
          due = lastAny + (phase === 'morgen' ? Math.min(MORNING_LIVE_MAX, s.nightInterval * 60) : s.nightInterval * 60); zweck = 'intervall';
        }
      }
      if (due !== null && due <= now) {
        const key = `S:${ch}:${now}`;
        const r = await one(key, `Innenansicht eines Vogel-Nistkastens, aktuelles Livebild (${clock(now)}). ${NEST_FRAGE}`, () => deps.snapshot(ch));
        nest.live.push({t: now, key, zweck});
        add({t: now, src: 'live', r, zweck});
        await endpruefungen();   // z. B. „leer“ nach „Vogel“: gleich das Ende der letzten Bewegung genauer prüfen
        nextDue = now + 60;   // gleich neu bewerten (z. B. Bestätigung)
      } else if (due !== null) nextDue = due;
    }

    // 2b. Gegenprüfung jedes Fremdtier-Befunds; gemeldet (Push) wird nur ein bestätigter
    for (const x of readings) if (nestFremd(x.r, x.src)) x.gegen = await gegen(x);
    for (const a of auffaellig) {
      const x = readings.find(y => y.src === 'lang' && y.c.s === a.start);
      if (!a.fremdes_tier || !x || bestaetigt(x) === true) continue;
      a.fremdes_tier = false; a.unbestaetigt = true; a.gegenpruefung = x.gegen?.beschreibung || '';
    }

    // 3. Auswerten: Läufe gleicher Zustände, Fehlmessungen, Belegungszeiträume
    let runs = [];
    for (const x of readings.filter(r => r.z)) {
      if (runs.at(-1)?.z === x.z) runs.at(-1).items.push(x); else runs.push({z: x.z, items: [x]});
    }
    // Ohne Bewegung kein Ausflug: „leer“ nach „belegt“, vor dem keine Bewegungsaufnahme (und keine Aufnahmelücke) liegt,
    // ist eine Fehlmessung (12.12. morgens: zwei Livebilder „leer“, ohne einen Clip davor oder danach bis zum nächsten Vogel)
    runs = runs.reduce((out, run) => {
      const prev = out.at(-1);
      let items = run.items;
      if (prev?.z === 'belegt' && run.z === 'leer') { const ab = bewegtAb(prev.items.at(-1).t); items = items.filter(x => x.t >= ab); }
      if (!items.length) return out;
      if (prev?.z === run.z) prev.items.push(...items); else out.push({z: run.z, items: [...items]});
      return out;
    }, []);
    // Eine einzelne abweichende Beobachtung, die eine Bestätigungsprüfung sofort widerlegt, ist eine Fehlmessung –
    // ebenso ein einzelnes „leer“, das die nächste Prüfung (Clip oder Livebild) binnen Minuten widerlegt
    // (z. B. Livebild mitten in einem Clip, dessen Anfangs- und Endbild den Vogel zeigen).
    runs = runs.filter((run, i) => {
      const prev = runs[i - 1], next = runs[i + 1];
      const single = new Set(run.items.map(x => x.obs)).size === 1;
      if (!(single && prev && next && next.z === prev.z)) return true;
      if (next.items[0].zweck === 'bestaetigung') return false;
      return !(run.z === 'leer' && next.items[0].t - run.items.at(-1).t <= LEER_WIDERLEGT_MAX);
    });
    runs = runs.reduce((out, run) => {
      if (out.at(-1)?.z === run.z) out.at(-1).items.push(...run.items); else out.push({z: run.z, items: [...run.items]});
      return out;
    }, []);
    const gapIn = (a, b) => gaps.find(([g0, g1]) => g0 < b && g1 > a) || null;
    const perioden = [];
    runs.forEach((run, i) => {
      if (run.z !== 'belegt') return;
      const x0 = run.items[0], lastIn = run.items.at(-1), prev = runs[i - 1]?.items.at(-1) || null, y0 = runs[i + 1]?.items[0] || null;
      // Einflug
      let von = x0.c ? x0.c.s : x0.t, vonUnsicher = true, vonAb = prev ? prev.t : null;
      const ungeklaert = readings.some(r => !r.z && r.c && r.c !== x0.c && r.t > (prev ? prev.t : -Infinity) && r.t < x0.t);
      if ((x0.src === 'ende' || x0.src === 'lang') && prev && !ungeklaert) vonUnsicher = false;   // leer vorher, Vogel am Clip-Ende
      if (x0.src === 'live') von = x0.t;
      const vonLuecke = gapIn(prev ? prev.t : night.birdStart, x0.t);
      if (vonLuecke) vonUnsicher = true;
      // Ausflug
      let bis = null, bisUnsicher = false, bisAb = null, bisLuecke = null;
      if (y0) {
        bisAb = lastIn.t;
        const amEnde = y0.src === 'ende' || y0.src === 'lang' || y0.src === 'endpruefung';
        // Im Clip ausgeflogen: Anfang bzw. Endbild mit Vogel und Ende leer, die Endprüfung sieht ihn hinausklettern, oder
        // es war seit dem letzten Vogel die einzige Bewegung (ohne Bewegung kein Ausflug)
        const einzige = amEnde && !own.some(k => k !== y0.c && k.e > lastIn.t && k.s < y0.c.s);
        if (amEnde && (lastIn.c === y0.c || (y0.src === 'endpruefung' && y0.r.ausflug === true) || einzige)) { bis = y0.c.e; }
        else { bis = y0.src === 'live' ? y0.t : y0.c ? (amEnde ? y0.c.e : y0.c.s) : y0.t; bisUnsicher = true; }
        bisLuecke = gapIn(lastIn.t, y0.t);
        if (bisLuecke) bisUnsicher = true;
      }
      perioden.push({von, bis, von_unsicher: vonUnsicher, bis_unsicher: bisUnsicher, von_ab: vonAb, bis_ab: bisAb,
        letzte: lastIn.t, x0, lastIn, y0, vonLuecke, bisLuecke});
    });

    // Befunde: fremdes Tier; nachts unerwartet leer
    const befunde = [];
    const fremdeTiere = readings.filter(x => nestFremd(x.r, x.src));
    for (const obs of new Set(fremdeTiere.map(x => x.obs))) {   // je Clip bzw. Livebild ein Befund, ein bestätigter zuerst
      const xs = fremdeTiere.filter(x => x.obs === obs);
      const x = xs.find(y => bestaetigt(y) === true) || xs[0], ok = bestaetigt(x);
      befunde.push({typ: 'fremdes_tier', zeit: x.c ? x.c.s : x.t, objekt: (ok && x.gegen.objekt) || x.r.objekt || 'fremdes Tier',
        beschreibung: meiseText(x.r.beschreibung) || '', bestaetigt: ok, gegenpruefung: meiseText(x.gegen?.beschreibung) || '',
        bild: x.c ? thumbUrl(x.c) : null, archiv: x.c ? archiveUrl(x.c) : archiveAt(ch, x.t)});
    }
    for (const p of perioden) {
      if (p.bis && phaseOf(night, p.bis) === 'nacht') {
        befunde.push({typ: 'nachts_leer', zeit: p.bis, objekt: '', beschreibung: `Kasten nachts leer (zuletzt belegt ${clock(p.bis_ab ?? p.bis)})`,
          bild: p.y0?.c ? thumbUrl(p.y0.c) : null, archiv: p.y0?.c ? archiveUrl(p.y0.c) : archiveAt(ch, p.bis)});
      }
    }
    befunde.sort((a, b) => a.zeit - b.zeit);

    // Archivseite: Einordnung nur für tatsächlich geprüfte Clips
    for (const x of readings) {
      if (!x.c || !(x.src === 'ende' || x.src === 'lang' || x.src === 'endpruefung') || !x.r) continue;
      const raus = x.src === 'endpruefung' && x.r.ausflug === true;
      // Endprüfung nur, wenn sie etwas Neues zeigt (Ausflug, anderer Zustand oder Clip sonst ungeprüft)
      if (x.src === 'endpruefung' && !raus && readings.some(y => y.c === x.c && (y.src === 'ende' || y.src === 'lang') && y.r && y.z0 === x.z0)) continue;
      const fremd = nestFremd(x.r, x.src), echt = fremd && bestaetigt(x) === true;
      const k = echt ? 'Tier' : x.z0 === 'belegt' || raus ? 'Vogel' : x.z0 === 'leer' ? 'leer' : fremd ? 'unklar' : (x.r.kategorie || 'unklar');
      const t = echt ? `${x.gegen.objekt || x.r.objekt || 'Fremdes Tier'} am Kasten`
        : fremd ? `unbestätigt: ${x.r.objekt || 'fremdes Tier'}? (Gegenprüfung: ${meiseText(x.gegen?.beschreibung) || 'nicht möglich'})`
          : raus ? 'Vogel fliegt aus'
            : x.z0 === 'belegt' ? `${x.r.anzahl > 1 ? `${x.r.anzahl} ` : ''}${x.r.art && x.r.art !== 'unbekannt' ? artAnzeige(x.r.art) : 'Vogel'} im Kasten`
              : x.z0 === 'leer' ? 'Kasten leer' : (meiseText(x.r.beschreibung) || 'unklar');
      notes.push({ch, s: x.c.s, e: x.c.e, k, rel: k === 'Vogel' || k === 'Tier', t, ...(fremd ? {besonders: true} : {})});
    }

    // Ergebnis
    const info = readings.filter(x => x.z);
    const belegtInfo = info.filter(x => x.z === 'belegt' && x.r);
    const arten = belegtInfo.map(x => artAnzeige(x.r.art)).filter(a => a && a !== 'unbekannt');
    const art = arten.length ? Object.entries(arten.reduce((m, a) => ({...m, [a]: (m[a] || 0) + 1}), {})).sort((a, b) => b[1] - a[1])[0][0] : '';
    const windowOver = now >= night.birdEnd;
    const main = perioden.reduce((a, p) => (!a || (p.bis ?? p.letzte) - p.von > (a.bis ?? a.letzte) - a.von ? p : a), null);
    const reason = !enabled ? 'KI aus' : st.kiStatus || (st.budgetGroups.has(group) ? 'Bildlimit erreicht' : '');
    const out = {
      bewegungen: own.length, belegt: !!main, einflug: main?.von ?? null, ausflug: main?.bis ?? null,
      einflug_unsicher: main ? main.von_unsicher : false, ausflug_unsicher: main ? main.bis_unsicher : false,
      einflug_ab: main?.von_ab ?? null, ausflug_ab: main?.bis_ab ?? null,
      dauer_h: main ? Math.round((((main.bis ?? (windowOver ? main.letzte : now))) - main.von) / 36) / 100 : 0,
      voegel: belegtInfo.length ? Math.max(...belegtInfo.map(x => x.r.anzahl || 1)) : 0, art,
      unterbrechungen: Math.max(0, perioden.length - 1),
      zustand: runs.length ? runs.at(-1).z : 'unbekannt',
      jetzt_belegt: realtime && !windowOver && runs.length ? runs.at(-1).z === 'belegt' : null,
      seit: runs.length ? runs.at(-1).items[0].t : null,
      bestaetigt: runs.length ? runs.at(-1).items.at(-1).t : null,
      perioden: perioden.map(p => ({von: p.von, bis: p.bis, von_unsicher: p.von_unsicher, bis_unsicher: p.bis_unsicher, letzte: p.letzte})),
      befunde, pruefungen: readings.filter(x => x.r).length, ungeprueft: uebersprungen.filter(c => !endeVon(c)).length,
      status: '', auffaellig,
    };
    if (main) {
      out.status = main.bis ? 'belegt' : realtime && !windowOver ? 'belegt (im Kasten)' : 'Ausflug nicht ermittelt';
      if (!main.bis && !(realtime && !windowOver)) out.ausflug_status = `zuletzt bestätigt ${clock(main.letzte)}`;
      const first = main.x0.c || null, end = main.y0?.c || main.lastIn.c || null;
      out.bild = end ? thumbUrl(end) : first ? thumbUrl(first) : null;
      out.archiv = first ? archiveUrl(first) : archiveAt(ch, main.von);
      if (main.vonLuecke) out.einflug_luecke = main.vonLuecke;
      if (main.bisLuecke) out.ausflug_luecke = main.bisLuecke;
      if (ctx.exterior) {   // Bestätigung durch die Außenkamera (nur Zusatz, keine Voraussetzung)
        out.einflug_bestaetigt = await ctx.exterior(main.von);
        if (main.bis) out.ausflug_bestaetigt = await ctx.exterior(main.bis);
      }
    } else if (info.some(x => x.z === 'leer')) out.status = 'leer';
    else out.status = own.length ? `nicht geprüft${reason ? ` (${reason})` : ''}` : 'keine Aufnahmen';

    // Ereignisse für HA (nur live): bestätigter Einflug (einmal je Nacht), fremdes Tier
    const events = [];
    if (realtime) {
      const fired = st.events[ch] ||= {};
      const confirmed = perioden.find(p => new Set(info.filter(x => x.z === 'belegt' && x.t >= p.x0.t && x.t <= p.letzte).map(x => x.obs)).size >= 2
        && phaseOf(night, p.von) !== 'morgen');
      if (confirmed && !fired.einflug && confirmed.von >= now - 3 * 3600) {
        events.push({id: 'einflug', ereignis: 'einflug', zeit: confirmed.von, unsicher: confirmed.von_unsicher, art, objekt: art || 'Vogel',
          bild: confirmed.x0.c ? thumbUrl(confirmed.x0.c) : null, archiv: confirmed.x0.c ? archiveUrl(confirmed.x0.c) : archiveAt(ch, confirmed.von)});
      }
      for (const b of befunde) {
        const id = `${b.typ}:${b.zeit}`;
        if (b.typ === 'fremdes_tier' && b.bestaetigt === true && !fired[id] && b.zeit >= now - 1800) events.push({id, ereignis: 'fremdes_tier', zeit: b.zeit, art: '', objekt: b.objekt, bild: b.bild, archiv: b.archiv});
      }
    }
    return {box: out, auffaellig, nextDue, events};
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
        for (const c of pick) imgs.push(await prepare(await thumbBuffer(c), cam, dir));
        return ask(cam, `Bewegungs-Episode mit ${ep.clips.length} Aufnahme(n) von ${clock(ep.s)} bis ${clock(ep.e)}. Was hat die Bewegung ausgelöst?`,
          imgs, 'episode', SCHEMA_EVENT);
      });
      if (r?.unsicher) {   // zweite Stufe: ein Bild aus der Mitte in höherer Auflösung
        const r2 = await cached(st, `E2:${cam.channel}:${rep.s}`, 2, enabled, async () => {
          const frame = await deps.grabFrame(rep.raw, (rep.e - rep.s) / 2, {width: 1280});
          return ask(cam, 'Genauerer Blick (höhere Auflösung) auf dieselbe Bewegung. Was ist zu sehen?',
            [await prepare(frame, cam, dir, 1024, 576)], 'episode_genau', SCHEMA_EVENT, 'high');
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

  // Textzeile eines Nistkastens für Bericht, Sensorzustand und Log
  function nestLine(cam, box, realtime, windowOver) {
    // Warnung: bestätigtes fremdes Tier, nachts leer, Gegenprüfung nicht möglich. Nicht bestätigt: nur ein Hinweis am Ende.
    const warn = box.befunde.filter(b => !nichtBestaetigt(b)).map(b => (b.typ !== 'fremdes_tier' ? `⚠️ nachts leer ${clock(b.zeit)}`
      : unbestaetigt(b) ? `⚠️ nicht gegengeprüft: ${b.objekt}? ${clock(b.zeit)}` : `⚠️ ${b.objekt} ${clock(b.zeit)}`));
    const head = `${cam.icon} ${cam.name}: ${warn.length ? `${warn.join(', ')} · ` : ''}`;
    const n = box.bewegungen, beweg = `${n} ${n === 1 ? 'Bewegung' : 'Bewegungen'}`;
    const verdacht = box.befunde.filter(nichtBestaetigt);
    const lang = (box.auffaellig.length ? ` · ${box.auffaellig.length}× lang` : '')
      + (verdacht.length ? ` · ${verdacht.length}× Verdacht nicht bestätigt (${verdacht.map(b => clock(b.zeit)).join(', ')})` : '');
    if (!box.belegt) return `${head}${box.status}${n && !/keine Aufnahmen/.test(box.status) ? ` (${beweg})` : ''}${lang}`;
    const wer = [box.art, box.voegel > 1 ? `${box.voegel} Vögel` : ''].filter(Boolean).join(', ');
    const luecke = box.einflug_luecke ? ` (keine Aufnahmen ${clock(box.einflug_luecke[0])}–${clock(box.einflug_luecke[1])})` : '';
    const ein = box.einflug_unsicher ? `ab spätestens ${clock(box.einflug)}${luecke}` : clock(box.einflug);
    let aus;
    if (box.ausflug) aus = box.ausflug_unsicher ? `spätestens ${clock(box.ausflug)}` : clock(box.ausflug);
    else if (realtime && !windowOver) aus = `jetzt (bestätigt ${clock(box.bestaetigt)})`;
    else aus = null;
    const zeit = aus ? (box.einflug_unsicher ? `belegt ${ein} bis ${aus}` : `belegt ${ein}–${aus}`) : `belegt ${ein}, Ausflug nicht ermittelt`;
    return `${head}${zeit}${wer ? ` (${wer})` : ''}${box.einflug_bestaetigt ? ', Einflug gesehen' : ''} · ${beweg}${lang}`;
  }

  async function analyzeNight(date, s, cfg, now, {realtime = false} = {}) {
    const night = makeNight(date, s);
    const st = await loadState(date, s.maxImages);
    const cams = Object.values(cfg.cameras);
    st.shares = budgetShares(s.maxImages, cams.filter(c => c.kind === 'nestbox').map(c => c.channel));
    const {all, clips: allClips} = await recordingsOfNight(date);
    const clips = allClips.filter(c => (realtime ? c.e <= now - 15 : c.s <= now));   // laufende Clips erst nach ihrem Ende
    const typical = await typicalLengths(date);
    const enabledOf = new Map();
    for (const cam of cams) enabledOf.set(cam.channel, s.enabled && await cameraEnabled(cam));
    const windowOf = cam => (cam.kind === 'nestbox' ? [night.birdStart, night.birdEnd] : [night.outStart, night.outEnd]);
    const clipsOf = cam => { const [a, b] = windowOf(cam); return clips.filter(c => c.channel === cam.channel && c.s >= a && c.s < b); };
    const longLimit = ch => Math.min(s.longFactor * (typical.get(ch) || 40), s.longMinutes * 60);
    const gaps = gapsOf(all.filter(i => i.s <= now), night.birdStart, Math.min(now, night.birdEnd));

    // 1. Außenkameras: auffällig lange Clips (höchste Priorität für die KI)
    const longs = {};
    for (const cam of cams.filter(c => c.kind !== 'nestbox')) {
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
      daemmerung: [night.eveEnd, night.mornStart], fenster_aussen: [night.outStart, night.outEnd], kameras: {}};
    let nextDue = null;
    const events = [];
    for (const cam of cams.filter(c => c.kind === 'nestbox')) {
      const ext = cam.exterior && cfg.cameras[String(cam.exterior.channel)];
      const exterior = ext ? async t => {
        const near = clips.filter(c => c.channel === ext.channel && Math.abs(c.s - t) <= 180).sort((a, b) => Math.abs(a.s - t) - Math.abs(b.s - t))[0];
        if (!near) return null;
        const [x0, y0, x1, y1] = cam.exterior.rect;
        const r = await cached(st, `X:${cam.channel}:${near.s}`, 1, enabledOf.get(cam.channel), async () => {
          const frame = await deps.grabFrame(near.raw, Math.min(3, (near.e - near.s) / 3), {width: 512, crop: {x: x0, y: y0, w: x1 - x0, h: y1 - y0}});
          return ask(ext, `Ausschnitt mit dem Vogelhaus "${cam.name}" von außen. Ist ein Vogel am Vogelhaus oder im Anflug zu sehen?`, [frame], 'aussen', SCHEMA_AUSSEN);
        }, `ch${cam.channel}`);
        return r ? r.vogel : null;
      } : null;
      const nb = await analyzeNestbox(st, cam, clipsOf(cam), night, now,
        {enabled: enabledOf.get(cam.channel), realtime, s, gaps, notes, exterior});
      longs[cam.channel] = nb.auffaellig;
      if (nb.nextDue !== null) nextDue = nextDue === null ? nb.nextDue : Math.min(nextDue, nb.nextDue);
      for (const e of nb.events) events.push({...e, kanal: cam.channel, haus: cam.key, name: cam.name});
      const zeile = nestLine(cam, nb.box, realtime, now >= night.birdEnd);
      result.kameras[cam.key] = {name: cam.name, icon: cam.icon, typ: 'vogelhaus', kanal: cam.channel, zeile, ...nb.box};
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
      for (const l of longs[cam.channel] || []) {
        const key = `${cam.channel}:${l.start}`;
        const n = byClip.get(key) || {ch: cam.channel, s: l.start, e: l.start + l.dauer, k: l.kategorie, rel: RELEVANT.includes(l.kategorie)};
        byClip.set(key, {...n, lang: true, t: l.beschreibung, ...(l.besonders ? {besonders: true} : {})});
      }
    }
    result.clips = [...byClip.values()].sort((a, b) => a.s - b.s);
    result.luecken = gaps;
    result.nvr_ok = true;
    result.ki_bilder = st.aiUsed;
    result.ki_max = s.maxImages;
    result.ki_grenze_erreicht = !!st.budgetHit;
    result.ki_status = !s.enabled ? 'KI aus' : st.kiStatus || (st.budgetHit ? 'Bildlimit erreicht' : 'ok');
    result.ki_tokens_ein = st.tokens.ein;
    result.ki_tokens_aus = st.tokens.aus;
    result.ki_kosten_usd = Math.round((st.tokens.ein * PRICE_IN + st.tokens.aus * PRICE_OUT) / 1e6 * 10000) / 10000;
    result.ki_anteile = Object.fromEntries(Object.entries(st.shares.groups).map(([g, n]) => [g, {genutzt: st.used[g] || 0, anteil: n}]));
    result.fehler = st.errors.slice(0, 5);
    st.result = result;
    await saveState(st);
    return {st, night, result, nextDue, events};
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
    await hass.call('script', HA_SCRIPT, {zustand: kurz.slice(0, 250) || 'keine Daten', daten});
    lastPushed = key;
  }
  // Sofort-Ereignisse (Einflug, fremdes Tier) über script.nvr_vogelhaus_ereignis -> Ereignis nvr_vogelhaus.
  // Als gesendet gemerkt wird ein Ereignis erst nach Erfolg; ein Fehlschlag wird im nächsten Lauf wiederholt.
  async function fireEvents(st, events) {
    for (const e of events) {
      const {id, kanal, ...data} = e;   // unsicher geht mit (Einflug „spätestens“)
      const text = e.ereignis === 'einflug'
        ? (e.unsicher ? `🐦 ${e.name}: ${e.art || 'Vogel'} im Kasten (eingeflogen spätestens ${clock(e.zeit)})`
          : `🐦 ${e.name}: ${e.art || 'Vogel'} eingeflogen um ${clock(e.zeit)}`)
        : `⚠️ ${e.name}: ${e.objekt} am Kasten um ${clock(e.zeit)}`;
      try {
        await hass.call('script', HA_EVENT_SCRIPT, {...data, uhrzeit: clock(e.zeit), text});
        (st.events[kanal] ||= {})[id] = Math.floor(Date.now() / 1000);
        console.log(`Ereignis an HA: ${text}`);
      } catch (error) { console.error(`HA-Ereignis ${id}: ${error.message}`); }
    }
    if (events.length) await saveState(st);
  }

  async function commit(st, cfg, {nurKalender = false} = {}) {   // Langzeitwerte und Kalendereintrag, einmal je Nacht
    const tolerant = (label, p) => p.catch(e => console.error(`HA-Langzeitwert ${label}: ${e.message}`));
    for (const cam of Object.values(cfg.cameras).filter(c => c.kind === 'nestbox')) {
      const k = st.result.kameras[cam.key];
      if (!k) continue;
      const id = cam.key;   // vogelhaus_1 / vogelhaus_2
      if (!nurKalender) {
        const set = (entity, value) => tolerant(entity, hass.call('input_number', 'set_value', {entity_id: `input_number.${id}_daten_${entity}`, value}));
        // −1 = nicht ermittelt (die Template-Sensoren zeigen dann „unbekannt“ statt eines Vortageswerts)
        await set('einflug', k.belegt && k.einflug ? hoursOfDay(k.einflug) : -1);
        await set('ausflug', k.belegt && k.ausflug ? hoursOfDay(k.ausflug) : -1);
        await set('dauer', k.belegt ? k.dauer_h : 0);
        await set('voegel', k.belegt ? k.voegel : 0);
        await set('bewegungen', k.bewegungen);
        await set('auffaelligkeiten', k.auffaellig.length + (k.befunde || []).length);
        await tolerant('art', hass.call('input_text', 'set_value', {entity_id: `input_text.${id}_daten_art`, value: (k.art || '').slice(0, 100)}));
        await tolerant('belegt', hass.call('input_boolean', k.belegt ? 'turn_on' : 'turn_off', {entity_id: `input_boolean.${id}_daten_belegt`}));
      }
      if (!cfg.calendar) continue;
      const gegenText = b => (unbestaetigt(b) ? ` · Gegenprüfung: ${b.gegenpruefung || 'nicht möglich'}` : '');
      const befundZeilen = (k.befunde || []).map(b => `${nichtBestaetigt(b) ? '•' : '⚠️'} ${clock(b.zeit)}: ${b.typ !== 'fremdes_tier' ? 'Kasten nachts leer'
        : nichtBestaetigt(b) ? `nicht bestätigt: ${b.objekt}? am Kasten` : unbestaetigt(b) ? `unbestätigt: ${b.objekt}? am Kasten`
          : `${b.objekt} am Kasten`}${b.beschreibung ? ` – ${b.beschreibung}` : ''}${gegenText(b)}`);
      const warnen = (k.befunde || []).some(b => !nichtBestaetigt(b));
      if (k.belegt) {
        const details = [
          k.art ? `Art: ${k.art}` : '', `Vögel: ${k.voegel}`, `Bewegungen: ${k.bewegungen}`,
          k.einflug_unsicher ? `⚠️ Einflug unsicher (spätestens ${clock(k.einflug)})` : '',
          k.ausflug ? (k.ausflug_unsicher ? `⚠️ Ausflug unsicher (spätestens ${clock(k.ausflug)})` : '') : `⚠️ Ausflug nicht ermittelt${k.ausflug_status ? ` (${k.ausflug_status})` : ''}`,
          ...(st.result.luecken || []).map(([a, b]) => `⚠️ keine Aufnahmen ${clock(a)}–${clock(b)}`),
          k.unterbrechungen ? `Unterbrechungen: ${k.unterbrechungen}` : '',
          ...befundZeilen,
          ...k.auffaellig.map(a => `${a.fremdes_tier ? '⚠️' : '•'} ${clock(a.start)} (${a.dauer_text} min): ${a.beschreibung}`),
        ].filter(Boolean).join('\n');
        const ende = k.ausflug || (k.perioden?.length ? Math.max(...k.perioden.map(p => p.letzte)) : k.einflug + 60);
        await hass.call('calendar', 'create_event', {
          entity_id: cfg.calendar,
          summary: `🐦 ${cam.name}${k.art ? `: ${k.art}` : ''}${k.voegel > 1 ? ` (${k.voegel} Vögel)` : ''}${warnen ? ' ⚠️' : ''}`,
          description: details,
          start_date_time: haDateTime(k.einflug),
          end_date_time: haDateTime(Math.max(ende, k.einflug + 60)),
        });
      } else {
        for (const b of (k.befunde || []).filter(x => x.typ === 'fremdes_tier')) {   // fremdes Tier ohne Belegung: eigener Eintrag
          await hass.call('calendar', 'create_event', {
            entity_id: cfg.calendar, summary: nichtBestaetigt(b) ? `${cam.name}: ${b.objekt}? (nicht bestätigt)`
              : `⚠️ ${cam.name}: ${unbestaetigt(b) ? `${b.objekt}? (unbestätigt)` : b.objekt}`,
            description: `${b.beschreibung || ''}${gegenText(b)}`,
            start_date_time: haDateTime(b.zeit), end_date_time: haDateTime(b.zeit + 300),
          });
        }
      }
    }
    st.committed = true;
    await saveState(st);
    console.log(`Nachtanalyse ${st.date}: ${nurKalender ? 'Kalender' : 'Langzeitwerte und Kalender'} geschrieben`);
  }

  // Einmaliges Nachrechnen alter Nächte: Datei <cache>/analysis/nachrechnen.json = {"daten": ["2026-11-28", …]}.
  // Nur der Kalender wird neu geschrieben (Helfer und Statistik bleiben); die Datei wird danach gelöscht.
  async function recomputeRequested(s, cfg) {
    let req;
    try { req = JSON.parse(await fs.readFile(recomputeFile, 'utf8')); } catch { return; }
    await fs.rm(recomputeFile, {force: true});
    for (const date of (req.daten || []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d))) {
      try {
        const st0 = await loadState(date, s.maxImages);
        Object.assign(st0, {result: null, committed: false});
        await saveState(st0);
        const night = makeNight(date, s);
        const {st, result} = await analyzeNight(date, s, cfg, Math.max(night.birdEnd, night.outEnd));
        if (haBase && haToken) await commit(st, cfg, {nurKalender: true});
        console.log(`Nachgerechnet ${date}: ${Object.values(result.kameras).map(k => k.zeile).join(' | ')} · KI ${st.aiUsed}`);
      } catch (error) { console.error(`Nachrechnen ${date}: ${error.message}`); }
    }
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
    let next = intervalMs;
    for (const date of [shiftDate(current, -1), current]) {
      const night = makeNight(date, s);
      const over = now >= Math.max(night.birdEnd, night.outEnd) + 300;
      const known = await loadState(date, s.maxImages);
      if (date !== current && known.committed && known.result) continue;
      if (date !== current && !over) continue;
      const realtime = date === current && now < night.birdEnd;
      let res;
      try {
        res = await analyzeNight(date, s, cfg, Math.min(now, Math.max(night.birdEnd, night.outEnd)), {realtime});
        nvrFailSince = null;
      } catch (error) {
        if (!error.nvr || date !== current) throw error;
        // NVR nicht erreichbar: letzten Stand mit Warnung an HA, in 2 min erneut versuchen
        nvrFailSince ||= now;
        const lastResult = known.result || {nacht: date, kameras: {}};
        if (haBase && haToken) {
          await pushToHa({...lastResult, aktualisiert: new Date(now * 1000).toISOString(), nvr_ok: false, nvr_fehler_seit: nvrFailSince,
            fehler: [`NVR nicht erreichbar: ${error.message}`]}).catch(e => console.error(`HA: ${e.message}`));
        }
        console.error(`Nachtanalyse ${date}: NVR nicht erreichbar seit ${clock(nvrFailSince)} – ${error.message}`);
        return 2 * 60_000;
      }
      const {st, result, nextDue, events} = res;
      if (date === current && haBase && haToken) {
        await pushToHa(result).catch(e => console.error(`HA: ${e.message}`));
        if (events.length) await fireEvents(st, events);
      }
      if (over && !st.committed && haBase && haToken) await commit(st, cfg).catch(e => console.error(`HA-Langzeitwerte: ${e.message}`));
      console.log(`Nachtanalyse ${date}: ${Object.values(result.kameras).map(k => k.zeile).join(' | ')} · KI ${st.aiUsed}/${s.maxImages}`);
      if (date === current) next = nextDelay(night, now, s, nextDue, realtime);
    }
    await recomputeRequested(s, cfg);
    // alte Zustandsdateien nach 60 Tagen löschen
    for (const name of await fs.readdir(dir)) {
      const m = name.match(/^(\d{4}-\d{2}-\d{2})\.json$/);
      if (m && Date.parse(m[1]) < Date.now() - 60 * 86400_000) await fs.rm(path.join(dir, name), {force: true});
    }
    return next;
  }

  let timer = null;
  async function tick() {
    if (running) return;
    running = true;
    let next = intervalMs;
    try { next = await runOnce(); }
    catch (error) { console.error(`Nachtanalyse: ${error.message}`); }
    finally {
      running = false;
      clearTimeout(timer);
      timer = setTimeout(tick, Math.min(intervalMs, Math.max(20_000, next)));
    }
  }
  if (deps.autoStart !== false) {
    if (!haBase || !haToken) console.warn('Nachtanalyse: HA_BASE_URL/HA_TOKEN fehlen – keine Einstellungen, keine Übergabe an HA');
    if (!openaiKey) console.warn('Nachtanalyse: OPENAI_API_KEY fehlt – nur Episoden, keine KI');
    timer = setTimeout(tick, 60_000);
  }

  return {
    run: tick,
    async get(date) {
      try { return JSON.parse(await fs.readFile(stateFile(date), 'utf8')).result || null; } catch { return null; }
    },
    analyzeNight, fireEvents, commit,   // für Tests
  };
}

// Takt des nächsten Laufs (ms): in der Dämmerung kurz, nachts höchstens 5 min, sonst das normale Intervall;
// eine fällige Live-Prüfung früher; vor Beginn des Fensters pünktlich zum Beginn.
function nextDelay(night, now, s, nextDue, realtime) {
  let next = intervalMs;
  if (realtime && now >= night.birdStart) next = Math.min(next, 5 * 60_000);   // fremdes Tier zeitnah melden
  if (realtime && now >= night.birdStart && (now < night.eveEnd || now >= night.mornStart)) next = s.duskStep * 60_000;
  if (nextDue !== null) next = Math.min(next, Math.max(30, nextDue - now) * 1000);
  if (now < night.birdStart) next = Math.min(next, Math.max(30, night.birdStart - now) * 1000);
  return next;
}

// nur für Tests
export const _test = {
  nextDelay,
  setAsk(fn) { ask = fn; }, setPrepare(fn) { prepare = fn; }, prepareImage, maskFile, encodePng, inPolygon, sunUnix, makeNight,
  localToUnix, setPlace(z, la, lo) { tz = z; lat = la; lon = lo; }, hoursOfDay, clock, gapsOf, budgetShares, phaseOf, nestZustand, gegenFolge, endeFolge,
  artAnzeige, meiseText,
};
