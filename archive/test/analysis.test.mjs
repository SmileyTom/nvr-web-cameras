// Tests der Nistkasten-Belegung (node --test archive/test/)
// Clip-Listen echter Nächte (nur Nistkästen; dazu die Aufnahme-Abdeckung als Blöcke) und synthetische Nächte.
// Die KI wird durch eine „Wahrheit“ je Kanal und Uhrzeit ersetzt: Jedes Testbild trägt Kanal und Zeitpunkt.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {startAnalysis, _test} from '../analysis.mjs';

_test.setPlace('Europe/Berlin', 50.11, 8.68);   // Frankfurt am Main (nur für Sonnenzeiten)
_test.setPrepare(async buf => buf);
const fixtures = JSON.parse(await fs.readFile(new URL('./fixtures/naechte.json', import.meta.url), 'utf8'));

const S = {enabled: true, maxImages: 1000, longFactor: 2.5, longMinutes: 2, buffer: 60, gap: 10,
  nightInterval: 30, duskStep: 2, nestLongMinutes: 3, beginn: '23:00:00', ende: '06:00:00'};
const CFG = {calendar: 'calendar.test', cameras: {
  1: {key: 'vogelhaus_1', name: 'Vogelhaus 1', icon: '🐦', kind: 'nestbox', channel: 1},
  3: {key: 'vogelhaus_2', name: 'Vogelhaus 2', icon: '🐦', kind: 'nestbox', channel: 3},
}};
const at = (date, time) => _test.localToUnix(date, time);
const clock = _test.clock;
const img = (ch, t) => Buffer.from(JSON.stringify({ch, t}));

function dayFrom(days) {
  return async date => {
    const d = days[date];
    if (!d) return [];
    return [...d.nistkasten.map(([channel, type, start, end]) => ({channel, type, start, end})),
      ...d.abdeckung.map(([start, end]) => ({channel: 0, type: 1, start, end}))];
  };
}
function clipAt(days, date, ch, hhmm) {
  const c = days[date].nistkasten.find(([k, , s]) => k === ch && clock(s) === hhmm);
  assert.ok(c, `Clip ${date} ${hhmm} Kanal ${ch}`);
  return {s: c[2], e: c[3], mid: (c[2] + c[3]) / 2};
}
// truth(ch, t) -> 'Vogel' | 'leer' | 'Marder' | 'Fehlalarm' (Vogel im Kasten, die erste Prüfung meint „Katze“)
function fakeAsk(truth, log = []) {
  return async (cam, text, imgs, name, schema, detail) => {
    const frames = imgs.map(b => JSON.parse(b.toString()));
    log.push({name, frames, detail});
    const _usage = {prompt_tokens: 3000 * frames.length, completion_tokens: 60};
    const ws = frames.map(f => truth(f.ch, f.t));
    if (name === 'nistkasten') {
      const w = ws[0], tier = w === 'Marder' || w === 'Fehlalarm' || w === 'Fellball';
      return {kategorie: tier ? 'anderes Tier' : w, objekt: w === 'leer' ? '' : w === 'Fehlalarm' || w === 'Fellball' ? 'Katze' : w,
        art: w === 'Vogel' ? (Math.floor(frames[0].t) % 2 ? 'Kohlmeise' : 'Blaumeise') : 'unbekannt',   // wechselt wie in echt
        anzahl: w === 'Vogel' ? 1 : 0, beschreibung: w === 'Vogel' ? 'Eine Blaumeise im Nistkasten' : w, unsicher: false, _usage};
    }
    if (name === 'nistkasten_lang') {
      const marder = ws.includes('Marder'), katze = ws.includes('Fehlalarm');
      const nest = w => (w === 'Marder' ? 'unklar' : w === 'Fehlalarm' ? 'Vogel' : w);
      return {kategorie: marder ? 'anderes Tier' : nest(ws[2]), fremdes_tier: marder || katze, objekt: marder ? 'Marder' : katze ? 'Katze' : '',
        anfang: nest(ws[0]), ende: nest(ws[2]), art: 'Kohlmeise', anzahl: 1, beschreibung: ws.join('/'), besonders: marder || katze, _usage};
    }
    if (name === 'nistkasten_ende') {   // Bildfolge bis zum letzten Bild: Zustand am Ende; Ausflug = Vogel, danach leer
      const zs = ws.map(w => (w === 'leer' ? 'leer' : w === 'Marder' ? 'unklar' : 'Vogel'));
      return {beschreibung: zs.join('/'), ausflug: zs.some((z, i) => z === 'Vogel' && zs.slice(i + 1).includes('leer')), ende: zs.at(-1), _usage};
    }
    if (name === 'nistkasten_gegen') {   // genauer Blick: ein echtes fremdes Tier bleibt; 'Fellball' = unscharf, kein Urteil möglich
      const marder = ws.includes('Marder'), ball = ws.every(w => w === 'Fellball');
      return {beschreibung: ws.map(w => (w === 'Fehlalarm' ? 'Vogel' : w)).join('/'), eindeutig: !ball,
        fremdes_tier: marder || ball, objekt: marder ? 'Marder' : ball ? 'Katze' : '', _usage};
    }
    return {kategorie: 'Sonstiges', objekt: '', anzahl: 0, beschreibung: 'Test', relevant: false, unsicher: false, vogel: false, _usage};
  };
}
function fakeHa() {
  const calls = [];
  return {calls, async call(domain, service, data) { calls.push({domain, service, data}); return null; }};
}
async function setup(days, extra = {}) {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nachtanalyse-'));
  await fs.mkdir(path.join(cacheDir, 'analysis'));
  const clockNow = {t: 0};
  const ha = fakeHa();
  const an = startAnalysis({
    cacheDir, day: dayFrom(days), fromNvr: x => x, autoStart: false, ha,
    thumbImage: async raw => img(raw.channel, raw.start + 1),
    grabFrame: async (raw, offset) => img(raw.channel, raw.start + offset),
    snapshot: async ch => img(ch, clockNow.t),
    ...extra,
  });
  return {an, ha, clockNow, cacheDir};
}
const quiet = async fn => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };

// ------------------------------------------------------------------ Bausteine
test('Aufnahmelücken: nur Löcher ab 10 min, offenes Ende zählt nicht', () => {
  const items = [{s: 100, e: 200}, {s: 250, e: 400}, {s: 1500, e: 1600}, {s: 1550, e: 2000}];
  assert.deepEqual(_test.gapsOf(items, 0, 5000), [[400, 1500]]);
  assert.deepEqual(_test.gapsOf(items, -1000, 5000), [[-1000, 100], [400, 1500]]);
});

test('Bildbudget: je Nistkasten 30 %, außen 20 %, Rest frei', () => {
  assert.deepEqual(_test.budgetShares(1000, [1, 3]), {groups: {ch1: 300, ch3: 300, aussen: 200}, free: 200});
  assert.deepEqual(_test.budgetShares(20, [1, 3]), {groups: {ch1: 6, ch3: 6, aussen: 4}, free: 4});
});

test('Gegenprüfung: Bildfolge alle 3 s rund um das geprüfte Bild, innerhalb des Clips', () => {
  assert.deepEqual(_test.gegenFolge(0.5, 39), [0.5, 3.5, 6.5, 9.5, 12.5]);   // Clip-Anfang
  assert.deepEqual(_test.gegenFolge(45, 49), [36, 39, 42, 45, 48]);         // Clip-Ende
  assert.deepEqual(_test.gegenFolge(9, 10), [0.5, 3, 6, 9]);                // kurzer Clip
});

test('Endprüfung: die letzten Sekunden bis zum allerletzten Bild', () => {
  assert.deepEqual(_test.endeFolge(38), [29, 32, 35, 37.5]);
  assert.deepEqual(_test.endeFolge(5), [0.5, 2, 4.5]);
});

test('Anzeige: Kohl-/Blaumeise als „Meise“, andere Arten unverändert', () => {
  assert.equal(_test.artAnzeige('Kohlmeise'), 'Meise');
  assert.equal(_test.artAnzeige('Blaumeise'), 'Meise');
  assert.equal(_test.artAnzeige('Meise'), 'Meise');
  assert.equal(_test.artAnzeige('Sperling'), 'Sperling');
  assert.equal(_test.artAnzeige(''), '');
  assert.equal(_test.meiseText('Eine Kohlmeise im Nistkasten'), 'Eine Meise im Nistkasten');
  assert.equal(_test.meiseText('Zwei Blaumeisen, eine Tannenmeise; ein Sperling'), 'Zwei Meisen, eine Meise; ein Sperling');
});

test('Nacht: Phasen und Takt', () => {
  const night = _test.makeNight('2026-12-05', S);
  assert.ok(night.birdStart < night.eveEnd && night.eveEnd < night.mornStart && night.mornStart < night.birdEnd);
  assert.equal(_test.phaseOf(night, night.birdStart + 60), 'abend');
  assert.equal(_test.phaseOf(night, at('2026-12-05', '02:00:00')), 'nacht');
  assert.equal(_test.phaseOf(night, night.birdEnd - 60), 'morgen');
  assert.equal(_test.nextDelay(night, night.birdStart + 60, S, null, true), 2 * 60_000);   // Dämmerung
  const midnight = at('2026-12-05', '00:00:00');
  assert.equal(_test.nextDelay(night, midnight, S, midnight + 300, true), 300_000);          // fällige Live-Prüfung
  assert.equal(_test.nextDelay(night, midnight, S, null, true), 5 * 60_000);                // nachts höchstens 5 min
  assert.equal(_test.nextDelay(night, night.birdEnd + 60, S, null, false), 10 * 60_000);    // tagsüber normales Intervall
  assert.equal(_test.nextDelay(night, night.birdStart - 120, S, null, false), 120_000);     // pünktlich zum Fensterbeginn
});

// ------------------------------------------------------------------ echte Nacht 05.12.: NVR bis 17:41 aus
test('05.12.: Ausflug 07:41/07:51 sicher, Einflug wegen Aufnahmelücke nur „spätestens“', async t => {
  const days = {'2026-12-04': fixtures['2026-12-04'], '2026-12-05': fixtures['2026-12-05']};
  const {an} = await setup(days);
  const out1 = at('2026-12-05', '07:41:20'), out2 = at('2026-12-05', '07:51:20');
  _test.setAsk(fakeAsk((ch, t) => (t < (ch === 1 ? out1 : out2) ? 'Vogel' : 'leer')));
  const night = _test.makeNight('2026-12-05', S);
  const {result} = await an.analyzeNight('2026-12-05', S, CFG, night.birdEnd + 600);
  const vh1 = result.kameras.vogelhaus_1, vh2 = result.kameras.vogelhaus_2;
  t.diagnostic(`${vh1.zeile} | ${vh2.zeile} | KI ${result.ki_bilder} Bilder, ${result.ki_kosten_usd} $`);

  assert.equal(result.luecken.length, 1);
  assert.equal(result.luecken[0][0], night.birdStart);
  assert.equal(clock(result.luecken[0][1]), '17:38');

  assert.equal(vh1.belegt, true);
  assert.equal(clock(vh1.einflug), '17:50');
  assert.equal(vh1.einflug_unsicher, true);
  assert.deepEqual(vh1.einflug_luecke, result.luecken[0]);
  assert.equal(clock(vh1.ausflug), '07:41');
  assert.equal(vh1.ausflug_unsicher, false);
  assert.match(vh1.zeile, /belegt ab spätestens 17:50 \(keine Aufnahmen \d\d:\d\d–17:38\) bis 07:41 \(Meise\)/);
  assert.equal(vh1.art, 'Meise');
  assert.equal(vh1.befunde.length, 0);
  assert.equal(vh1.unterbrechungen, 0);
  assert.ok(vh1.ungeprueft > 10, 'kurze Clips nachts bei Belegung werden nicht geprüft');
  assert.equal(vh1.auffaellig.length, 3, 'drei Clips ≥ 3 min');

  assert.equal(clock(vh2.einflug), '17:40');
  assert.equal(vh2.einflug_unsicher, true);
  assert.equal(clock(vh2.ausflug), '07:51');
  assert.equal(vh2.ausflug_unsicher, false);

  // keine abgeleiteten Einordnungen: ein ungeprüfter Nacht-Clip hat keinen Eintrag
  const unchecked = clipAt(days, '2026-12-04', 1, '22:29');
  assert.equal(result.clips.find(n => n.ch === 1 && n.s === unchecked.s), undefined);
  assert.ok(result.ki_bilder > 0 && result.ki_bilder < 150, `ki_bilder ${result.ki_bilder}`);
  assert.ok(result.ki_kosten_usd > 0);
  assert.equal(result.ki_status, 'ok');
});

// ------------------------------------------------------------------ echte Nacht 01.12. (früher Bildlimit erschöpft)
test('01.12.: sichere Ein- und Ausflüge mit wenig Bildern', async t => {
  const days = {'2026-11-30': fixtures['2026-11-30'], '2026-12-01': fixtures['2026-12-01']};
  const in1 = clipAt(days, '2026-11-30', 1, '16:41'), out1 = clipAt(days, '2026-12-01', 1, '07:29');
  const in2 = clipAt(days, '2026-11-30', 3, '16:50'), out2 = clipAt(days, '2026-12-01', 3, '07:39');
  _test.setAsk(fakeAsk((ch, t) => {
    const [a, b] = ch === 1 ? [in1.mid, out1.mid] : [in2.mid, out2.mid];
    return t > a && t < b ? 'Vogel' : 'leer';
  }));
  const {an} = await setup(days);
  const night = _test.makeNight('2026-12-01', S);
  const {result} = await an.analyzeNight('2026-12-01', S, CFG, night.birdEnd + 600);
  const vh1 = result.kameras.vogelhaus_1, vh2 = result.kameras.vogelhaus_2;
  t.diagnostic(`${vh1.zeile} | ${vh2.zeile} | KI ${result.ki_bilder} Bilder, ${result.ki_kosten_usd} $`);
  assert.equal(vh1.einflug, in1.s);
  assert.equal(vh1.einflug_unsicher, false);
  assert.equal(vh1.ausflug, out1.e);
  assert.equal(vh1.ausflug_unsicher, false);
  assert.ok(vh1.zeile.includes(`belegt 16:41–${clock(out1.e)} (Meise)`), vh1.zeile);
  assert.equal(vh2.einflug, in2.s);
  assert.equal(vh2.ausflug, out2.e);
  assert.equal(result.luecken.length, 0);
  assert.ok(result.ki_bilder < 150, `ki_bilder ${result.ki_bilder}`);
});

test('01.12. mit Bildlimit 20: nichts geraten, Ausflug „nicht ermittelt“, Helfer −1', async () => {
  const days = {'2026-11-30': fixtures['2026-11-30'], '2026-12-01': fixtures['2026-12-01']};
  const in1 = clipAt(days, '2026-11-30', 1, '16:41'), out1 = clipAt(days, '2026-12-01', 1, '07:29');
  _test.setAsk(fakeAsk((ch, t) => (t > in1.mid && t < out1.mid ? 'Vogel' : 'leer')));
  const {an, ha} = await setup(days);
  const night = _test.makeNight('2026-12-01', S);
  const {st, result} = await an.analyzeNight('2026-12-01', {...S, maxImages: 20}, CFG, night.birdEnd + 600);
  const vh1 = result.kameras.vogelhaus_1;
  assert.ok(result.ki_bilder <= 20);
  assert.equal(result.ki_grenze_erreicht, true);
  assert.equal(result.ki_status, 'Bildlimit erreicht');
  assert.equal(vh1.belegt, true);
  assert.equal(vh1.ausflug, null);
  assert.match(vh1.zeile, /Ausflug nicht ermittelt/);
  assert.match(vh1.ausflug_status, /zuletzt bestätigt/);

  await quiet(() => an.commit(st, CFG));
  const set = id => ha.calls.find(c => c.data.entity_id === `input_number.vogelhaus_1_daten_${id}`)?.data.value;
  assert.equal(set('ausflug'), -1);
  assert.ok(set('einflug') > 16 && set('einflug') < 17);
  const cal = ha.calls.find(c => c.service === 'create_event' && c.data.summary.includes('Vogelhaus 1'));
  assert.match(cal.data.description, /⚠️ Ausflug nicht ermittelt/);

  ha.calls.length = 0;
  await quiet(() => an.commit(st, CFG, {nurKalender: true}));
  assert.ok(ha.calls.length > 0 && ha.calls.every(c => c.domain === 'calendar'));
});

test('OpenAI-Limit (HTTP 429): Status statt Raten, nichts verbraucht', async () => {
  const days = {'2026-11-30': fixtures['2026-11-30'], '2026-12-01': fixtures['2026-12-01']};
  _test.setAsk(async () => { throw new Error('HTTP 429 /v1/chat/completions: {"error":{"code":"insufficient_quota"}}'); });
  const {an} = await setup(days);
  const night = _test.makeNight('2026-12-01', S);
  const {result} = await quiet(() => an.analyzeNight('2026-12-01', S, CFG, night.birdEnd + 600));
  assert.equal(result.ki_status, 'OpenAI-Limit erreicht');
  assert.equal(result.ki_bilder, 0);
  assert.equal(result.kameras.vogelhaus_1.belegt, false);
  assert.match(result.kameras.vogelhaus_1.status, /nicht geprüft \(OpenAI-Limit erreicht\)/);
});

// ------------------------------------------------------------------ Live-Nacht (synthetisch)
test('Live-Nacht: Einflug sofort gemeldet, Intervall nachts, Marder gemeldet, Fehlerkennung verworfen', async t => {
  const D0 = '2026-12-09', D = '2026-12-10';
  const clips = [
    [D0, '16:10:00', 40], [D0, '16:41:30', 60], [D0, '16:55:00', 40], [D0, '17:30:00', 45],
    [D0, '19:10:00', 45], [D0, '20:00:00', 45], [D0, '21:00:00', 45], [D0, '22:00:00', 45], [D0, '23:00:00', 45],
    [D, '00:30:00', 45], [D, '01:30:00', 45], [D, '02:13:00', 240], [D, '03:30:00', 45], [D, '04:30:00', 45], [D, '05:30:00', 45],
    [D, '06:30:00', 45], [D, '07:00:00', 45], [D, '07:20:00', 45], [D, '07:40:00', 60], [D, '07:55:00', 40],
  ];
  const days = {
    [D0]: {nistkasten: clips.filter(c => c[0] === D0).map(([d, t, n]) => [1, 2, at(d, t), at(d, t) + n]),
      abdeckung: [[at(D0, '15:00:00'), at(D, '00:00:00')]]},
    [D]: {nistkasten: clips.filter(c => c[0] === D).map(([d, t, n]) => [1, 2, at(d, t), at(d, t) + n]),
      abdeckung: [[at(D, '00:00:00'), at(D, '09:30:00')]]},
  };
  const birdIn = at(D0, '16:42:00'), birdOut = at(D, '07:40:30');
  const marder = [at(D, '02:14:30'), at(D, '02:16:00')];
  let misread = false;
  const log = [];
  _test.setAsk(fakeAsk((ch, t) => {
    if (ch !== 1) return 'leer';
    if (t >= marder[0] && t <= marder[1]) return 'Marder';
    if (!misread && t >= at(D, '03:00:00') && t < at(D, '04:00:00') && log.at(-1)?.frames.length === 1
      && !days[D].nistkasten.some(([, , s, e]) => t >= s && t <= e)) { misread = true; return 'leer'; }   // Livebild falsch erkannt
    return t >= birdIn && t < birdOut ? 'Vogel' : 'leer';
  }, log));
  const {an, ha, clockNow} = await setup(days);
  const night = _test.makeNight(D, S);
  const fired = [];
  let now = at(D0, '15:00:00');
  await quiet(async () => {
    while (now < night.birdEnd + 900) {
      clockNow.t = now;
      const realtime = now < night.birdEnd;
      const {st, events, nextDue} = await an.analyzeNight(D, S, CFG, Math.min(now, night.birdEnd), {realtime});
      const before = ha.calls.length;
      if (events.length) await an.fireEvents(st, events);
      for (const c of ha.calls.slice(before)) fired.push({...c.data, at: now});
      now += Math.round(_test.nextDelay(night, now, S, nextDue, realtime) / 1000);
    }
  });
  const einflug = fired.filter(e => e.ereignis === 'einflug');
  assert.equal(einflug.length, 1, 'Einflug genau einmal gemeldet');
  assert.equal(einflug[0].zeit, at(D0, '16:41:30'));
  assert.equal(einflug[0].unsicher, false);
  assert.ok(einflug[0].at - at(D0, '16:42:30') <= 5 * 60, `Meldung ${clock(einflug[0].at)}`);
  assert.equal(einflug[0].text, '🐦 Vogelhaus 1: Meise eingeflogen um 16:41');

  const tier = fired.filter(e => e.ereignis === 'fremdes_tier');
  assert.equal(tier.length, 1, 'Marder genau einmal gemeldet');
  assert.equal(tier[0].objekt, 'Marder');
  assert.equal(tier[0].zeit, at(D, '02:13:00'));
  assert.ok(misread, 'Fehlerkennung wurde ausgelöst');

  const {result} = await quiet(() => an.analyzeNight(D, S, CFG, night.birdEnd + 900));
  const vh1 = result.kameras.vogelhaus_1;
  assert.equal(vh1.einflug, at(D0, '16:41:30'));
  assert.equal(vh1.einflug_unsicher, false);
  assert.equal(vh1.ausflug, at(D, '07:41:00'));
  assert.equal(vh1.ausflug_unsicher, false);
  assert.equal(vh1.unterbrechungen, 0, 'Fehlerkennung erzeugt keine Unterbrechung');
  assert.deepEqual(vh1.befunde.map(b => b.typ), ['fremdes_tier']);
  assert.equal(vh1.befunde[0].bestaetigt, true);
  assert.match(vh1.zeile, /^🐦 Vogelhaus 1: ⚠️ Marder 02:13 · belegt 16:41–07:41/);
  const gegen = log.filter(l => l.name === 'nistkasten_gegen');
  assert.equal(gegen.length, 1, 'Gegenprüfung einmal (zwischengespeichert)');
  assert.equal(gegen[0].detail, 'high');
  assert.equal(result.kameras.vogelhaus_2.status, 'leer');

  // Live-Prüfungen nachts im Intervall (nicht öfter als alle 30 min, außer Bestätigungen)
  const lives = log.filter(l => l.name === 'nistkasten' && l.frames[0].ch === 1
    && !days[D0].nistkasten.concat(days[D].nistkasten).some(([, , s, e]) => l.frames[0].t >= s && l.frames[0].t <= e))
    .map(l => l.frames[0].t).filter(t => t >= night.eveEnd && t < night.mornStart);
  const spacing = lives.slice(1).map((x, i) => x - lives[i]);
  t.diagnostic(`${vh1.zeile} | Meldungen: ${fired.map(e => `${e.text} (gesendet ${clock(e.at)})`).join('; ')}`);
  t.diagnostic(`Live-Prüfungen nachts: ${lives.length}, Abstände min: ${spacing.map(x => Math.round(x / 60)).join(',')} | KI ${result.ki_bilder} Bilder, ${result.ki_kosten_usd} $`);
  assert.ok(lives.length >= 15 && lives.length <= 30, `Live-Prüfungen nachts: ${lives.length}`);
  assert.ok(spacing.filter(x => x < 29 * 60).length <= 3, `zu dichte Live-Prüfungen: ${spacing.map(x => Math.round(x / 60))}`);
  assert.ok(result.ki_bilder < 120, `ki_bilder ${result.ki_bilder}`);
});

test('Live-Nacht: Fehlalarm „Katze“ von der Gegenprüfung widerlegt – kein Push, im Bericht nur Hinweis', async t => {
  const D0 = '2026-12-09', D = '2026-12-10';
  const clips = [[D0, '16:41:30', 60], [D0, '17:30:00', 45], [D0, '18:20:00', 30], [D0, '20:00:00', 45], [D, '02:13:00', 240], [D, '07:40:00', 60], [D, '07:55:00', 40]];
  const mk = d => clips.filter(c => c[0] === d).map(([dd, tt, n]) => [1, 2, at(dd, tt), at(dd, tt) + n]);
  const days = {[D0]: {nistkasten: mk(D0), abdeckung: [[at(D0, '15:00:00'), at(D, '00:00:00')]]},
    [D]: {nistkasten: mk(D), abdeckung: [[at(D, '00:00:00'), at(D, '09:30:00')]]}};
  const birdIn = at(D0, '16:42:00'), birdOut = at(D, '07:40:30');
  const katze = [[at(D0, '17:30:30'), at(D0, '17:30:45')], [at(D, '02:14:30'), at(D, '02:16:00')]];
  const log = [];
  _test.setAsk(fakeAsk((ch, tt) => {
    if (ch !== 1) return 'leer';
    if (katze.some(([a, b]) => tt >= a && tt <= b)) return 'Fehlalarm';
    if (tt >= at(D0, '18:20:00') && tt <= at(D0, '18:20:30')) return 'Fellball';   // Meise direkt unter der Kamera
    return tt >= birdIn && tt < birdOut ? 'Vogel' : 'leer';
  }, log));
  const {an, ha, clockNow} = await setup(days);
  const night = _test.makeNight(D, S);
  const fired = [];
  let now = at(D0, '15:00:00');
  await quiet(async () => {
    while (now < night.birdEnd + 900) {
      clockNow.t = now;
      const realtime = now < night.birdEnd;
      const {st, events, nextDue} = await an.analyzeNight(D, S, CFG, Math.min(now, night.birdEnd), {realtime});
      const before = ha.calls.length;
      if (events.length) await an.fireEvents(st, events);
      for (const c of ha.calls.slice(before)) fired.push({...c.data, at: now});
      now += Math.round(_test.nextDelay(night, now, S, nextDue, realtime) / 1000);
    }
  });
  assert.equal(fired.filter(e => e.ereignis === 'fremdes_tier').length, 0, 'kein Push für widerlegte Befunde');
  assert.equal(fired.filter(e => e.ereignis === 'einflug').length, 1);

  const {st, result} = await quiet(() => an.analyzeNight(D, S, CFG, night.birdEnd + 900));
  const vh1 = result.kameras.vogelhaus_1;
  t.diagnostic(vh1.zeile);
  const tier = vh1.befunde.filter(b => b.typ === 'fremdes_tier');
  assert.ok(tier.length >= 3, `Befunde: ${tier.length}`);
  assert.ok(tier.every(b => b.bestaetigt === false && b.objekt === 'Katze'));
  assert.ok(!vh1.zeile.includes('⚠️'), `nicht bestätigt ist keine Warnung: ${vh1.zeile}`);
  assert.match(vh1.zeile, / · 3× Verdacht nicht bestätigt \(17:30, 18:20, 02:13\)$/);
  assert.equal(vh1.einflug, at(D0, '16:41:30'));
  assert.equal(vh1.ausflug, at(D, '07:41:00'));
  assert.equal(vh1.unterbrechungen, 0);
  const lang = vh1.auffaellig.find(a => a.start === at(D, '02:13:00'));
  assert.equal(lang.fremdes_tier, false);
  assert.equal(lang.unbestaetigt, true);
  const note = result.clips.find(n => n.ch === 1 && n.s === at(D0, '17:30:00'));
  assert.equal(note.k, 'unklar');
  assert.match(note.t, /^unbestätigt: Katze\? \(Gegenprüfung: Vogel/);
  assert.equal(log.filter(l => l.name === 'nistkasten_gegen' && l.frames[0].t < at(D, '08:00:00')
    && l.frames.length > 1).length, 3, 'je Clip genau eine Gegenprüfung');

  ha.calls.length = 0;
  await quiet(() => an.commit(st, CFG, {nurKalender: true}));
  const cal = ha.calls.find(c => c.service === 'create_event' && c.data.summary.includes('Vogelhaus 1'));
  assert.match(cal.data.description, /• 17:30: nicht bestätigt: Katze\? am Kasten – Fehlalarm · Gegenprüfung: Vogel/);
  assert.ok(!cal.data.description.includes('⚠️'), cal.data.description);
  assert.equal(cal.data.summary, '🐦 Vogelhaus 1: Meise');
});

// ------------------------------------------------------------------ echte Nacht 12.12. (VH1), alle KI-Antworten aus dem Zwischenspeicher
test('12.12. (echt): „leer“ im Clip bzw. ohne Bewegung ist Fehlmessung, nicht bestätigter Verdacht nur Hinweis, Art „Meise“', async t => {
  const fx = JSON.parse(await fs.readFile(new URL('./fixtures/nacht-2026-12-12-vh1.json', import.meta.url), 'utf8'));
  const neu = [];
  _test.setAsk(async (cam, text) => { neu.push(text.slice(0, 90)); return {}; });   // nichts erfinden: ohne Antwort kein Zustand
  const {an, ha, cacheDir} = await setup(fx.days);
  await fs.writeFile(path.join(cacheDir, 'analysis', '2026-12-12.json'), JSON.stringify(fx.state));
  const night = _test.makeNight('2026-12-12', S);
  const cfg = {...CFG, cameras: {1: CFG.cameras[1]}};
  const {st, result} = await quiet(() => an.analyzeNight('2026-12-12', S, cfg, night.birdEnd + 600));
  const vh1 = result.kameras.vogelhaus_1;
  t.diagnostic(`${vh1.zeile} | ohne Zwischenspeicher: ${neu.length}`);

  // Livebild 04:51:28 „leer“ lag im Clip 04:51:11–04:52:09, dessen Anfangs- und Endbild den Vogel zeigen
  assert.equal(vh1.befunde.some(b => b.typ === 'nachts_leer'), false, 'kein „nachts leer“');
  assert.equal(clock(vh1.einflug), '16:52');
  // Morgens zeigen Livebilder 06:53, 06:55 und 06:56 „leer“ – zwischen 06:38 und 06:59 gab es aber keine einzige
  // Bewegungsaufnahme: ohne Bewegung kein Ausflug. Ausgeflogen ist der Vogel im Clip 07:46.
  assert.deepEqual(vh1.perioden.map(p => [clock(p.von), p.bis && clock(p.bis)]), [['16:52', '07:46']]);
  assert.equal(vh1.unterbrechungen, 0);
  assert.equal(vh1.ausflug_unsicher, false);
  assert.equal(vh1.art, 'Meise');
  assert.deepEqual(vh1.befunde.map(b => [b.typ, clock(b.zeit), b.bestaetigt]),
    [['fremdes_tier', '04:21', false], ['fremdes_tier', '07:38', false]]);
  assert.ok(!vh1.zeile.includes('⚠️'), vh1.zeile);
  assert.match(vh1.zeile, / bis 07:46 \(Meise, 2 Vögel\).* · 2× Verdacht nicht bestätigt \(04:21, 07:38\)$/);

  await quiet(() => an.commit(st, cfg, {nurKalender: true}));
  const cal = ha.calls.find(c => c.service === 'create_event');
  assert.equal(cal.data.summary, '🐦 Vogelhaus 1: Meise (2 Vögel)');
  assert.match(cal.data.description, /^Art: Meise$/m);
  assert.match(cal.data.description, /^• 04:21: nicht bestätigt: unbekannt\? am Kasten – Pfote eines Tieres im Kasten · Gegenprüfung: Vogel/m);
});

// ------------------------------------------------------------------ Ohne Bewegung kein Ausflug, Endprüfung (synthetisch)
// Gespeicherte Livebilder (KI-Antwort aus dem Zwischenspeicher), dazu Clips mit einer „Wahrheit“; Auswertung nach der Nacht.
const D0 = '2026-12-09', D = '2026-12-10';
async function nachtMitLive(nachtClips, truth, live, ch = 1) {
  const mk = d => nachtClips.filter(c => c[0] === d).map(([dd, tt, n]) => [ch, 2, at(dd, tt), at(dd, tt) + n]);
  const days = {[D0]: {nistkasten: mk(D0), abdeckung: [[at(D0, '15:00:00'), at(D, '00:00:00')]]},
    [D]: {nistkasten: mk(D), abdeckung: [[at(D, '00:00:00'), at(D, '09:30:00')]]}};
  const log = [];
  _test.setAsk(fakeAsk(truth, log));
  const {an, cacheDir} = await setup(days);
  const state = {date: D, version: 4, aiUsed: 0, committed: false, result: null, events: {},
    nest: {[ch]: {live: live.map(([tt, zweck]) => ({t: tt, key: `S:${ch}:${tt}`, zweck}))}},
    ai: Object.fromEntries(live.map(([tt, , k, n = k === 'Vogel' ? 1 : 0]) => [`S:${ch}:${tt}`,
      {kategorie: k, objekt: '', art: k === 'Vogel' ? 'Blaumeise' : '', anzahl: n, beschreibung: k}]))};
  await fs.writeFile(path.join(cacheDir, 'analysis', `${D}.json`), JSON.stringify(state));
  const night = _test.makeNight(D, S);
  const cam = Object.values(CFG.cameras).find(c => c.channel === ch);
  const {result} = await quiet(() => an.analyzeNight(D, S, {...CFG, cameras: {[ch]: cam}}, night.birdEnd + 600));
  return {box: result.kameras[cam.key], log, result};
}

test('„leer“ auf Livebildern zählt nur, wenn seit dem letzten Vogel eine Bewegungsaufnahme lag', async t => {
  const birdIn = at(D0, '16:42:00'), birdOut = at(D, '07:40:30');
  const live = [[at(D0, '21:32:00'), 'intervall', 'Vogel'], [at(D0, '22:02:00'), 'intervall', 'leer'], [at(D0, '22:03:00'), 'bestaetigung', 'leer']];
  // a) keine Bewegung zwischen 21:32 (Vogel) und 22:02/22:03 („leer“): Fehlmessung, durchgehend belegt
  const {box: a, log: logA} = await nachtMitLive([[D0, '16:41:30', 60], [D, '07:40:00', 60]], (ch, tt) => (tt >= birdIn && tt < birdOut ? 'Vogel' : 'leer'), live);
  t.diagnostic(`ohne Bewegung: ${a.zeile}`);
  assert.equal(a.unterbrechungen, 0);
  assert.equal(a.befunde.length, 0);
  assert.equal(a.ausflug, at(D, '07:41:00'));
  assert.equal(a.ausflug_unsicher, false, 'Ausflug im Clip 07:40 (Anfangsbild geprüft)');
  assert.ok(logA.filter(l => l.name === 'nistkasten_ende').length <= 1, 'höchstens eine Endprüfung (Einflug-Clip)');
  // b) Clip 21:55 (nachts bei Belegung nicht geprüft) liegt dazwischen, der Vogel fliegt darin aus: Die Endprüfung
  //    zeigt den leeren Kasten – Ausflug im Clip 21:55 (einzige Bewegung seit dem letzten Vogel), Rückkehr 22:17
  const weg = [at(D0, '21:55:20'), at(D0, '22:17:10')];
  const {box: b} = await nachtMitLive([[D0, '16:41:30', 60], [D0, '21:55:00', 45], [D0, '22:17:00', 50], [D, '07:40:00', 60]],
    (ch, tt) => (tt >= birdIn && tt < birdOut && !(tt >= weg[0] && tt < weg[1]) ? 'Vogel' : 'leer'), live);
  t.diagnostic(`ausgeflogen: ${b.zeile}`);
  assert.equal(b.unterbrechungen, 1);
  assert.deepEqual(b.befunde.map(x => [x.typ, clock(x.zeit)]), [['nachts_leer', '21:55']]);
  assert.deepEqual(b.perioden.slice(0, 1).map(p => [p.bis, p.bis_unsicher]), [[at(D0, '21:55:45'), false]]);
});

test('Endprüfung (10.12. echt): Vogel saß im Clip 21:55 – „leer“ auf den Livebildern danach ist Fehlmessung', async t => {
  const birdIn = at(D0, '16:42:00'), birdOut = at(D, '07:40:30');
  const live = [[at(D0, '21:32:00'), 'intervall', 'Vogel'], [at(D0, '22:02:00'), 'intervall', 'leer'], [at(D0, '22:03:00'), 'bestaetigung', 'leer']];
  const {box, log, result} = await nachtMitLive([[D0, '16:41:30', 60], [D0, '21:55:55', 45], [D0, '22:17:34', 55], [D, '07:40:00', 60]],
    (ch, tt) => (tt >= birdIn && tt < birdOut ? 'Vogel' : 'leer'), live);
  t.diagnostic(box.zeile);
  assert.equal(box.befunde.length, 0, 'kein „nachts leer“');
  assert.equal(box.unterbrechungen, 0);
  assert.equal(box.einflug, at(D0, '16:41:30'));
  assert.equal(box.einflug_unsicher, false);
  assert.equal(box.ausflug, at(D, '07:41:00'));
  const ende = log.filter(l => l.name === 'nistkasten_ende');
  assert.equal(ende.length, 1, 'eine Endprüfung');
  assert.deepEqual(ende[0].frames.map(f => f.t - at(D0, '21:55:55')), [36, 39, 42, 44.5], 'bis zum letzten Bild');
  assert.equal(box.ungeprueft, 0, 'Clip 21:55 durch die Endprüfung geprüft');
  assert.equal(result.clips.find(n => n.s === at(D0, '21:55:55')).t, 'Vogel im Kasten');
});

test('Endprüfung (12.12. VH2 echt): Endbild „Vogel“ (Schwanz im Loch), ausgeflogen 07:51 – spätere „Vögel“ ohne Bewegung verworfen', async t => {
  const birdIn = at(D0, '16:42:00'), birdOut = at(D, '07:51:08');   // Endbild 07:51:06 zeigt noch den Schwanz
  const live = [[at(D, '08:06:14'), 'intervall', 'Vogel', 0], [at(D, '08:21:14'), 'intervall', 'leer'],
    [at(D, '08:22:19'), 'bestaetigung', 'Vogel', 5], [at(D, '08:33:30'), 'bestaetigung', 'leer']];
  const {box, log, result} = await nachtMitLive([[D0, '16:41:30', 60], [D, '07:40:07', 111], [D, '07:49:18', 43], [D, '07:50:32', 38]],
    (ch, tt) => (tt >= birdIn && tt < birdOut ? 'Vogel' : 'leer'), live, 3);
  t.diagnostic(box.zeile);
  assert.equal(box.ausflug, at(D, '07:51:10'));
  assert.equal(box.ausflug_unsicher, false);
  assert.equal(box.voegel, 1, '„fünf Meisen“ um 08:22 verworfen');
  assert.equal(box.unterbrechungen, 0);
  assert.equal(box.status, 'belegt');
  assert.match(box.zeile, /belegt 16:41–07:51 \(Meise\)/);
  assert.equal(log.filter(l => l.name === 'nistkasten_ende').length, 1);
  assert.equal(result.clips.find(n => n.s === at(D, '07:50:32')).t, 'Vogel fliegt aus');
});
