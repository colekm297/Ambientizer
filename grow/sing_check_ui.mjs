// Sing + Keep that end to end in Chromium against a TEST copy (python3 serve.py 5072).
// Fake mic plays synthetic hums via MediaStreamDestination (with live -12 dB music bleed for Keep that).
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { synthHum, wavBytes } from './sing_synth.mjs';
const require = createRequire('/Users/colemonroe/Projects/satie-app/package.json');
const { chromium } = require('playwright');
const PORT = process.env.GROW_PORT || process.argv[2] || '5072';
const URL_ = `http://127.0.0.1:${PORT}/`;
const DIR = path.dirname(new URL(import.meta.url).pathname);
let fails = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };

const rmsOf = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, a.length)); };

// Phase 1 hum (existing Sing check): E aeolian, 56 bpm, 8-note contour an octave low.
const beat = 60 / 56;
const steps = [[0, 1], [2, 1], [4, 1.5], [3, 0.5], [2, 1], [1, 1], [2, 1], [0, 3]].map(([i, beats]) => ({ i, beats }));
const hum = synthHum({ key: 4, mode: 'aeolian', bpm: 56, steps, octave: -1, lead: 0.4 + 4 * beat + 0.12, tail: 0, seed: 11 });
const padded = new Float32Array(Math.ceil(30 * hum.sr)); padded.set(hum.data.subarray(0, Math.min(hum.data.length, padded.length)));
const wavPath = path.join(os.tmpdir(), 'grow_sing_hum.wav');
fs.writeFileSync(wavPath, wavBytes(padded, hum.sr));

// Phase 2 hums (Keep that retro-capture while piece plays, with live -12 dB music bleed):
// 10-note contour (11 beats <= 13-beat refrainCap at 56 BPM) starting right on a piece bar boundary.
const retroSteps1 = [[0, 1], [2, 1], [4, 1], [3, 0.5], [2, 0.5], [1, 1], [2, 1], [4, 1], [3, 1], [0, 3]].map(([i, beats]) => ({ i, beats }));
const retroSteps2 = [[4, 1], [3, 1], [2, 1], [0, 1], [1, 1], [2, 1], [0, 2]].map(([i, beats]) => ({ i, beats }));
const retroSteps3 = [[0, 1], [1, 1], [2, 1], [4, 1], [5, 1], [4, 1], [2, 2]].map(([i, beats]) => ({ i, beats }));
const retroSteps4 = [[2, 1], [4, 1], [5, 1], [4, 1], [2, 1], [0, 3]].map(([i, beats]) => ({ i, beats }));
const retroHum1 = synthHum({ key: 4, mode: 'aeolian', bpm: 56, steps: retroSteps1, octave: -1, lead: 0, tail: 0, seed: 31 });
const retroHum2 = synthHum({ key: 4, mode: 'aeolian', bpm: 56, steps: retroSteps2, octave: -1, lead: 0, tail: 0, seed: 37 });
const retroHum3 = synthHum({ key: 4, mode: 'aeolian', bpm: 56, steps: retroSteps3, octave: -1, lead: 0, tail: 0, seed: 41 });
const retroHum4 = synthHum({ key: 4, mode: 'aeolian', bpm: 56, steps: retroSteps4, octave: -1, lead: 0, tail: 0, seed: 43 });
const retroHum1Rms = rmsOf(retroHum1.data);
const retroWavs = {
  '/__retro1.wav': wavBytes(retroHum1.data, retroHum1.sr),
  '/__retro2.wav': wavBytes(retroHum2.data, retroHum2.sr),
  '/__retro3.wav': wavBytes(retroHum3.data, retroHum3.sr),
  '/__retro4.wav': wavBytes(retroHum4.data, retroHum4.sr),
};

const b = await chromium.launch({ headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + wavPath, '--autoplay-policy=no-user-gesture-required'] });
const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, permissions: ['microphone'] });
const p = await ctx.newPage();

// Route fake hum WAVs
await p.route('**/__hum.wav', (r) => r.fulfill({ body: fs.readFileSync(wavPath), contentType: 'audio/wav' }));
for (const [u, buf] of Object.entries(retroWavs)) {
  await p.route('**' + u, (r) => r.fulfill({ body: buf, contentType: 'audio/wav' }));
}

// Fake mic via MediaStreamDestination:
// - Default mode: plays /__hum.wav (for existing Sing + Record checks).
// - Retro mode (window.__retroMode = true): taps the live Grow piece (player.g.master) at calibrated -12 dB
//   relative to the hum RMS, and exposes window.__retroMic.playHum(url, targetBeat) to schedule a hum on the exact piece beat.
await p.addInitScript(() => {
  window.__gumCalls = [];
  window.__retroMode = false;
  window.__retroMic = null;
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    window.__gumCalls.push(constraints);
    if (window.__retroMode) {
      const pl = window.GrowTest.player;
      const c = pl.ctx;
      const dst = c.createMediaStreamDestination();
      const bleedGain = c.createGain();
      bleedGain.gain.value = 0.25;
      pl.g.master.connect(bleedGain);
      bleedGain.connect(dst);
      // Analyser on bleed bus to verify exact -12 dB bleed level
      const bleedAna = c.createAnalyser();
      bleedAna.fftSize = 4096;
      bleedGain.connect(bleedAna);
      const srcs = [];
      const ctl = {
        dst, bleedGain, bleedAna,
        setBleedGain(g) { bleedGain.gain.setValueAtTime(g, c.currentTime); },
        measureBleedRms() {
          const a = new Float32Array(bleedAna.fftSize);
          bleedAna.getFloatTimeDomainData(a);
          let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * a[i];
          return Math.sqrt(s / a.length);
        },
        async playHum(url, targetBeat, bpm) {
          const buf = await c.decodeAudioData(await (await fetch(url)).arrayBuffer());
          const src = c.createBufferSource();
          src.buffer = buf;
          src.connect(dst);
          const beatSec = 60 / bpm;
          const when = pl.t0 + targetBeat * beatSec;
          src.start(when);
          srcs.push(src);
          return { when, dur: buf.duration, startPos: targetBeat * beatSec, endPos: targetBeat * beatSec + buf.duration };
        },
      };
      window.__retroMic = ctl;
      const s = dst.stream;
      const tr = s.getAudioTracks()[0];
      const stop = tr.stop.bind(tr);
      tr.stop = () => {
        stop();
        for (const x of srcs) { try { x.stop(); } catch {} }
        try { pl.g.master.disconnect(bleedGain); bleedGain.disconnect(); } catch {}
      };
      return s;
    }
    const c = new AudioContext({ sampleRate: 48000 });
    const buf = await c.decodeAudioData(await (await fetch('/__hum.wav')).arrayBuffer());
    const src = c.createBufferSource(); src.buffer = buf; const dst = c.createMediaStreamDestination();
    src.connect(dst); src.start(c.currentTime + 0.02);
    const s = dst.stream; const tr = s.getAudioTracks()[0]; const stop = tr.stop.bind(tr);
    tr.stop = () => { stop(); try { src.stop(); c.close(); } catch {} };
    return s;
  };
});

const bad = [];
p.on('console', (m) => { if (['error', 'warning'].includes(m.type())) { bad.push(m.text()); console.log('PAGE', m.type(), m.text()); } });
p.on('pageerror', (e) => bad.push('pageerror ' + e.message));
p.on('response', (r) => r.status() >= 400 && bad.push(r.status() + ' ' + r.url()));

await p.goto(URL_);
await p.waitForFunction(() => window.GrowTest); await p.evaluate(() => window.GrowTest.ready());
const sec = p.locator('#roles');
await sec.scrollIntoViewIfNeeded();
await p.screenshot({ path: path.join(DIR, 'shots/sing_idle_390.png') });

// ============================================================ PHASE 1: Existing Sing checks
console.log('--- Phase 1: Existing Sing checks ---');
ok(await p.locator('[data-act=sing]').count() === 1, 'Sing button is on the Melody part only');
ok((await p.locator('.gr-role[data-role=voice] [data-act]').allTextContents()).map((s) => s.trim()).join('|').startsWith('Import|Record|Sing'), 'order: Import, Record, Sing');
ok(await p.locator('[data-sing=listen]').count() === 1 && await p.locator('[data-sing=keep]').count() === 1, 'Listen and Keep that controls present in Sing panel');

await p.locator('[data-act=sing]').click();
await p.waitForTimeout(1500);
await p.locator('#singPanel').scrollIntoViewIfNeeded();
await p.screenshot({ path: path.join(DIR, 'shots/sing_countin_390.png') });
console.log('status', await p.locator('#singStatus').textContent());
await p.waitForTimeout(8000);
await p.screenshot({ path: path.join(DIR, 'shots/sing_singing_390.png') });
console.log('status', await p.locator('#singStatus').textContent());
await p.waitForFunction(() => window.GrowTest.sing && window.GrowTest.sing.result(), null, { timeout: 60000 }).catch(async (e) => { console.log('PANEL', await p.evaluate(() => [document.querySelector('#singPanel')?.innerText, window.GrowTest.lastNote(), !!window.GrowTest.sing, window.GrowTest.sing && window.GrowTest.sing.busy()])); throw e; });
await p.waitForTimeout(600);
const r = await p.evaluate(() => { const x = window.GrowTest.sing.result(); return { close: x.tunes.close, polished: x.tunes.polished, raw: x.raw.map((n) => +n.midi.toFixed(1)), shift: x.shift }; });
console.log('raw', r.raw.join(' '), '| shift', r.shift.toFixed(3));
console.log('close   ', r.close.notes.map((n) => n.i).join(','), '| polished', r.polished.notes.map((n) => n.i).join(','));
const want = [0, 2, 4, 3, 2, 1, 2, 0];
ok(r.close.notes.map((n) => n.i).join() === want.join(), 'Close matches the contour sung through the mic');
ok(r.polished.notes.length === 8 && r.polished.notes.every((n, k) => Math.abs(n.i - want[k]) <= 1), 'Polished keeps the contour');
ok([r.close, r.polished].every((t) => t.notes.every((n) => (n.b * 2) % 1 === 0 && (n.l * 2) % 1 === 0)), 'on the 8th grid');
ok(r.polished.notes.at(-1).i % 7 === 0 && r.polished.notes.at(-1).l >= 3, 'Polished ends on the tonic, held');
await p.locator('#singPanel').scrollIntoViewIfNeeded();
await p.screenshot({ path: path.join(DIR, 'shots/sing_result_polished_390.png') });
await p.locator('#singSeg [data-value=close]').click();
await p.waitForTimeout(800);
await p.screenshot({ path: path.join(DIR, 'shots/sing_result_close_390.png') });
ok(await p.locator('#singSeg [data-value=close]').getAttribute('aria-checked') === 'true', 'Close selected');
await p.locator('[data-sing=play]').click(); await p.waitForTimeout(300);
console.log('play button', (await p.locator('[data-sing=play]').textContent()).trim());
await p.locator('[data-sing=play]').click();
await p.locator('#singSeg [data-value=polished]').click();
await p.waitForTimeout(500);

// what the plan does without and with the tune
const planFirst = (withTune) => p.evaluate(async (withTune) => {
  const g = await import('/grow.js');
  const S = Object.assign({}, window.GrowTest.getS()); if (!withTune) delete S.tune;
  const pl = g.plan(S);
  const ev = pl.events.filter((e) => e.role === 'voice' && e.tag === 'refrain' && e.ref === 0).sort((a, b) => a.t - b.t).map((e) => e.midi);
  const fr = pl.events.filter((e) => e.role === 'voice' && e.tag === 'fragment').length;
  return { ev, fr, refrains: pl.refrains.length, tune: pl.meta.tune };
}, withTune);
const before = await planFirst(true);
ok(before.tune === false, 'no tune yet: generated refrain');
await p.locator('[data-sing=use]').click();
await p.waitForTimeout(400);
await p.waitForTimeout(2500);
const jump = await p.evaluate(() => { const pl = window.GrowTest.player; const pos = pl.position; const r = (pl.plan.refrains || []).find((r) => pos >= r.start - 3.5 && pos < r.start + 1.5); return { state: pl.state, pos, hit: r ? r.start : null }; });
ok(jump.state === 'playing' && jump.hit != null, 'Use jumps to just before a refrain (pos ' + jump.pos.toFixed(1) + ', refrain ' + jump.hit + ')');
const used = await p.evaluate(() => ({ tune: window.GrowTest.getS().tune, ls: JSON.parse(localStorage.getItem('grow.current')).tune }));
ok(used.tune && used.tune.notes.length === 8 && used.ls && used.ls.notes.length === 8, 'Use stores S.tune (and localStorage grow.current)');
const after = await planFirst(true), without = await planFirst(false);
const tuneMidi = used.tune.notes.map((n) => [64, 66, 67, 69, 71, 72, 74][((n.i % 7) + 7) % 7] + 12 * Math.floor(n.i / 7));
console.log('refrain 1 notes with tune', after.ev.slice(0, 8).join(','), '| generated', without.ev.slice(0, 8).join(','), '| tune', tuneMidi.join(','));
ok(after.tune === true && after.ev.slice(0, 8).join() === tuneMidi.join(), 'plan() plays his tune as the first statement of the refrain');
ok(after.ev.join() !== without.ev.join(), 'refrain differs from the generated one');
ok(after.fr > 0, 'fragments between refrains use the tune (' + after.fr + ')');
const stm = await p.evaluate(async () => {
  const g = await import('/grow.js'); const pl = g.plan(window.GrowTest.getS());
  return pl.refrains.map((r) => pl.events.filter((e) => e.role === 'voice' && e.tag === 'refrain' && e.ref === r.k).sort((a, b) => a.t - b.t).map((e) => e.midi));
});
console.log('every refrain:', stm.map((x) => x.length + ' notes').join(', '));
ok(stm.every((s) => s.length >= 24 && s.slice(0, 8).join() === stm[0].slice(0, 8).join()), 'every refrain opens with the same tune, later statements vary');
await p.locator('.gr-role[data-role=voice]').scrollIntoViewIfNeeded();
await p.screenshot({ path: path.join(DIR, 'shots/sing_used_390.png') });
ok(await p.locator('.gr-role__tune').count() === 1, 'Your tune indicator shows');

// reload
await p.reload(); await p.waitForFunction(() => window.GrowTest); await p.evaluate(() => window.GrowTest.ready()); await p.waitForTimeout(500);
const re = await p.evaluate(() => ({ tune: window.GrowTest.getS().tune && window.GrowTest.getS().tune.notes.length, plan: window.GrowTest.player.plan.meta.tune, ind: !!document.querySelector('.gr-role__tune') }));
ok(re.tune === 8 && re.plan === true && re.ind, 'tune survives reload (state, plan, indicator)');
await p.locator('.gr-role[data-role=voice]').scrollIntoViewIfNeeded();
await p.screenshot({ path: path.join(DIR, 'shots/sing_reload_390.png') });

// key change follows
const kc = await p.evaluate(async () => { const g = await import('/grow.js'); const S = Object.assign({}, window.GrowTest.getS(), { key: 9, mode: 'dorian' }); const pl = g.plan(S); const t = pl.events.filter((e) => e.role === 'voice' && e.tag === 'refrain' && e.ref === 0).sort((a, b) => a.t - b.t)[0].midi; return { first: t, scaleMidi: g.scaleMidi(S.tune.notes[0].i, 9, 'dorian') }; });
ok(kc.first === kc.scaleMidi, `tune follows a key change (first note ${kc.first})`);

// export
for (const f of ['sing_export_tune.wav', 'sing_export_plain.wav']) { try { fs.unlinkSync(path.join(DIR, 'renders', f)); } catch {} }
const t0 = Date.now();
const sz1 = await p.evaluate(() => window.GrowTest.render({}, 130, 'sing_export_tune.wav'));
await p.evaluate(() => { const S = window.GrowTest.getS(); delete S.tune; });
const sz2 = await p.evaluate(() => window.GrowTest.render({}, 130, 'sing_export_plain.wav'));
const a = fs.readFileSync(path.join(DIR, 'renders/sing_export_tune.wav')), c2 = fs.readFileSync(path.join(DIR, 'renders/sing_export_plain.wav'));
const rms16 = (buf) => { let s = 0, n = 0; for (let i = 44; i < buf.length - 1; i += 40) { const v = buf.readInt16LE(i) / 32768; s += v * v; n++; } return Math.sqrt(s / n); };
ok(sz1 > 1e6 && a.length === c2.length && rms16(a) > 0.005, `Export renders with the tune (${(sz1 / 1e6).toFixed(1)} MB, rms ${rms16(a).toFixed(3)}, ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
ok(!a.equals(c2), 'Export with the tune differs from the one without');
for (const f of ['sing_export_tune.wav', 'sing_export_plain.wav']) fs.unlinkSync(path.join(DIR, 'renders', f));

// clear
await p.reload(); await p.waitForFunction(() => window.GrowTest); await p.evaluate(() => window.GrowTest.ready());
ok(await p.locator('.gr-role__tune').count() === 1, 'tune back after reload (the delete above was memory only)');
await p.locator('[data-act=clear-tune]').click(); await p.waitForTimeout(300);
const cl = await p.evaluate(() => ({ s: !!window.GrowTest.getS().tune, ls: !!JSON.parse(localStorage.getItem('grow.current')).tune, ind: !!document.querySelector('.gr-role__tune'), plan: window.GrowTest.player.plan.meta.tune }));
ok(!cl.s && !cl.ls && !cl.ind && !cl.plan, 'Clear removes the tune everywhere');

// Record still works with echoCancellation off
const rec = await p.evaluate(async () => { const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); let c; navigator.mediaDevices.getUserMedia = (x) => { c = x; return orig(x); }; document.querySelector('.gr-role[data-role=low] [data-act=record]').click(); await new Promise((r) => setTimeout(r, 800)); document.querySelector('.gr-role[data-role=low] [data-act=record]').click(); await new Promise((r) => setTimeout(r, 1500)); navigator.mediaDevices.getUserMedia = orig; return { c, yours: document.querySelector('#chipYours').textContent }; });
ok(rec.c && rec.c.audio.echoCancellation === false && /1 of 4/.test(rec.yours), 'Record still works, echoCancellation off for his sound: ' + JSON.stringify(rec));

// ============================================================ PHASE 2: Keep that (retro-capture with -12 dB music bleed)
console.log('\n--- Phase 2: Keep that (retro-capture while piece plays, -12 dB music bleed) ---');
await p.evaluate(() => { window.__retroMode = true; window.__gumCalls = []; });

// Start the real piece playing
await p.locator('#play').click();
await p.waitForFunction(() => window.GrowTest.player.state === 'playing', null, { timeout: 15000 });
// Wait until Grow's opening fade-in settles so live pad+cello are at steady level for accurate -12 dB bleed calibration
await p.waitForFunction(() => window.GrowTest.player.position >= 7.0, null, { timeout: 15000 });

// Turn on Listen toggle in Sing panel
ok(await p.locator('[data-sing=keep]').isDisabled(), 'Keep that disabled before Listen is on');
await p.locator('[data-sing=listen]').click();
await p.waitForFunction(() => window.GrowTest.sing.listening() === true, null, { timeout: 10000 });
ok(await p.locator('[data-sing=listen]').getAttribute('aria-pressed') === 'true', 'Listen toggle active (aria-pressed=true)');
ok(!(await p.locator('[data-sing=keep]').isDisabled()), 'Keep that enabled while Listen is on');
const listenGum = await p.evaluate(() => window.__gumCalls.at(-1));
ok(listenGum && listenGum.audio && listenGum.audio.echoCancellation === true, 'Listen uses getUserMedia with echoCancellation: true');
ok(await p.evaluate(() => window.GrowTest.player.state === 'playing'), 'Piece keeps playing when Listen turns on');

// Use jumped into a refrain; hum where the old check did, between refrains
await p.evaluate(() => window.GrowTest.player.seek(30));
await p.waitForTimeout(6000); // let the music settle before the bleed is measured
// Calibrate live piece bleed into the fake mic to exact -12.0 dB relative to the hum RMS
const bleedCal = await p.evaluate(async (humRms) => {
  const pl = window.GrowTest.player;
  const targetBleedRms = humRms * Math.pow(10, -12 / 20);
  // Sample live master RMS over 1.2 s once steady
  let sumSq = 0, n = 0;
  for (let k = 0; k < 12; k++) {
    const a = new Float32Array(pl.g.analyser.fftSize);
    pl.g.analyser.getFloatTimeDomainData(a);
    let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * a[i];
    sumSq += s / a.length; n++;
    await new Promise((res) => setTimeout(res, 100));
  }
  const masterRms = Math.sqrt(sumSq / n);
  const gain = targetBleedRms / Math.max(0.001, masterRms);
  window.__retroMic.setBleedGain(gain);
  await new Promise((res) => setTimeout(res, 250));
  const actualBleedRms = window.__retroMic.measureBleedRms();
  const snrDb = 20 * Math.log10(humRms / Math.max(1e-6, actualBleedRms));
  return { masterRms, targetBleedRms, gain, actualBleedRms, snrDb };
}, retroHum1Rms);
console.log(`bleed calibration: masterRms=${bleedCal.masterRms.toFixed(4)} gain=${bleedCal.gain.toFixed(2)} bleedRms=${bleedCal.actualBleedRms.toFixed(4)} humRms=${retroHum1Rms.toFixed(4)} bleedLevel=${(-bleedCal.snrDb).toFixed(1)} dB`);

// Let 2.5 s of pure -12 dB music bleed accumulate first, then play the 10-note hum aligned to an exact even piece bar boundary
const sched1 = await p.evaluate(async () => {
  const pl = window.GrowTest.player, bpm = window.GrowTest.getS().bpm, bSec = 60 / bpm;
  const curBeat = pl.position / bSec;
  const targetBeat = Math.ceil((curBeat + 2.5) / 4) * 4; // next 4/4 bar boundary >= 2.5 beats ahead
  const info = await window.__retroMic.playHum('/__retro1.wav', targetBeat, bpm);
  return { targetBeat, ...info, curPos: pl.position };
});
console.log(`scheduled retro hum 1 at bar beat ${sched1.targetBeat} (pos ${sched1.startPos.toFixed(2)}s..${sched1.endPos.toFixed(2)}s, now ${sched1.curPos.toFixed(2)}s)`);

// Wait until 1.2 s after hum ends (while piece + -12 dB bleed continue)
await p.waitForFunction((endPos) => window.GrowTest.player.position >= endPos + 1.2, sched1.endPos, { timeout: 35000 });
const bufBeforeKeep = await p.evaluate(() => window.GrowTest.sing.bufferSeconds());
ok(bufBeforeKeep >= 10, `rolling buffer captured live audio (${bufBeforeKeep.toFixed(1)} s)`);

// Tap "Keep that"!
await p.locator('[data-sing=keep]').click();
await p.waitForFunction(() => window.GrowTest.sing.kept().length === 1, null, { timeout: 15000 });

const k1 = await p.evaluate(() => {
  const r = window.GrowTest.sing.result();
  return {
    close: r.tunes.close,
    polished: r.tunes.polished,
    retro: r.retro,
    latency: r.latency,
    shift: r.shift,
    playing: window.GrowTest.player.state === 'playing',
    kept: window.GrowTest.sing.kept(),
  };
});
ok(k1.playing, 'Piece stays playing after tapping Keep that');
ok(k1.latency && typeof k1.latency.baseLatency === 'number' && typeof k1.latency.outputLatency === 'number' && typeof k1.latency.micLatency === 'number',
  `latency compensation active (base=${(k1.latency.baseLatency * 1000).toFixed(1)}ms out=${(k1.latency.outputLatency * 1000).toFixed(1)}ms mic=${(k1.latency.micLatency * 1000).toFixed(1)}ms total=${(k1.latency.totalLatency * 1000).toFixed(1)}ms)`);

// Score accuracy against ground truth: right scale step AND within one 8th (<= 0.5 beat) of the right beat
const expBeats1 = []; let acc = 0;
for (const s of retroSteps1) { expBeats1.push(acc); acc += s.beats; }
let rightStep = 0, rightBeat = 0, rightBoth = 0;
const diffs = [];
for (let i = 0; i < retroSteps1.length; i++) {
  const wantI = retroSteps1[i].i, wantB = expBeats1[i];
  const byBeat = k1.close.notes.find((n) => Math.abs(n.b - wantB) <= 0.5 + 1e-9);
  const byBoth = k1.close.notes.find((n) => n.i === wantI && Math.abs(n.b - wantB) <= 0.5 + 1e-9);
  const nearest = k1.close.notes.reduce((best, n) => (!best || Math.abs(n.b - wantB) < Math.abs(best.b - wantB) ? n : best), null);
  if (nearest && nearest.i === wantI) rightStep++;
  if (byBeat) rightBeat++;
  if (byBoth) rightBoth++;
  diffs.push(`${wantI}@${wantB}->${nearest ? `${nearest.i}@${nearest.b}` : 'miss'}`);
}
const stepPct = (100 * rightStep) / retroSteps1.length;
const beatPct = (100 * rightBeat) / retroSteps1.length;
const bothPct = (100 * rightBoth) / retroSteps1.length;
console.log(`Keep that accuracy (-12 dB bleed): step=${rightStep}/${retroSteps1.length} (${stepPct.toFixed(1)}%), beat<=1/8=${rightBeat}/${retroSteps1.length} (${beatPct.toFixed(1)}%), both=${rightBoth}/${retroSteps1.length} (${bothPct.toFixed(1)}%)`);
console.log('  alignment:', diffs.join('  '));
console.log('  retro meta:', JSON.stringify(k1.retro));
ok(bothPct >= 95, `Keep that >= 95% notes at right scale step AND within one 8th of right beat (${rightBoth}/${retroSteps1.length} = ${bothPct.toFixed(1)}%)`);
ok([k1.close, k1.polished].every((t) => t.notes.every((n) => (n.b * 2) % 1 === 0 && (n.l * 2) % 1 === 0)), 'Keep that Close & Polished on 8th grid');

// ============================================================ PHASE 3: Up to 3 kept takes in memory + chip switching
console.log('\n--- Phase 3: Up to 3 kept takes per session + chip switching ---');
async function captureNext(url, expectCount) {
  const sched = await p.evaluate(async (u) => {
    const pl = window.GrowTest.player, bpm = window.GrowTest.getS().bpm, bSec = 60 / bpm;
    const targetBeat = Math.ceil((pl.position / bSec + 3.0) / 4) * 4;
    return await window.__retroMic.playHum(u, targetBeat, bpm);
  }, url);
  await p.waitForFunction((endPos) => window.GrowTest.player.position >= endPos + 1.0, sched.endPos, { timeout: 30000 });
  const prevIds = await p.evaluate(() => window.GrowTest.sing.kept().map((k) => k.id).join(','));
  await p.locator('[data-sing=keep]').click();
  await p.waitForFunction((prev) => window.GrowTest.sing.kept().map((k) => k.id).join(',') !== prev, prevIds, { timeout: 15000 });
  const ks = await p.evaluate(() => window.GrowTest.sing.kept());
  ok(ks.length === expectCount, `kept takes count = ${ks.length} (expected ${expectCount}): ${ks.map((k) => k.label).join(', ')}`);
  return ks;
}

await captureNext('/__retro2.wav', 2);
await captureNext('/__retro3.wav', 3);

// Switch between Take 1 and Take 2 chips and confirm refrain melody switches
const chipLabels = await p.locator('[data-sing=take]').allTextContents();
ok(chipLabels.map((s) => s.trim()).join('|') === 'Take 1|Take 2|Take 3', 'chips show Take 1, Take 2, Take 3');

await p.locator('[data-sing=take]').nth(0).click();
await p.waitForTimeout(250);
const t1Ref = await p.evaluate(async () => {
  const g = await import('/grow.js');
  const pl = g.plan(window.GrowTest.getS());
  return {
    active: window.GrowTest.sing.activeTakeId(),
    notes: window.GrowTest.getS().tune.notes.map((n) => n.i).join(','),
    refrain: pl.events.filter((e) => e.role === 'voice' && e.tag === 'refrain' && e.ref === 0).sort((a, b) => a.t - b.t).slice(0, 6).map((e) => e.midi).join(','),
  };
});
await p.locator('[data-sing=take]').nth(1).click();
await p.waitForTimeout(250);
const t2Ref = await p.evaluate(async () => {
  const g = await import('/grow.js');
  const pl = g.plan(window.GrowTest.getS());
  return {
    active: window.GrowTest.sing.activeTakeId(),
    notes: window.GrowTest.getS().tune.notes.map((n) => n.i).join(','),
    refrain: pl.events.filter((e) => e.role === 'voice' && e.tag === 'refrain' && e.ref === 0).sort((a, b) => a.t - b.t).slice(0, 6).map((e) => e.midi).join(','),
  };
});
ok(t1Ref.active === 1 && t2Ref.active === 2 && t1Ref.notes !== t2Ref.notes && t1Ref.refrain !== t2Ref.refrain,
  `chip switching updates refrain melody (Take 1 [${t1Ref.notes}] vs Take 2 [${t2Ref.notes}])`);

// 4th Keep that stays capped at 3 kept takes in memory (drops Take 1 -> keeps Take 2, Take 3, Take 4)
const ks4 = await captureNext('/__retro4.wav', 3);
ok(ks4.map((k) => k.label).join('|') === 'Take 2|Take 3|Take 4', '4th kept take caps session list at 3 (Take 2, Take 3, Take 4)');

// ============================================================ PHASE 4: Screenshots (390 px & desktop, light & dark) + layout checks
console.log('\n--- Phase 4: Sing panel screenshots (390 px & desktop, light & dark) ---');
const shotSpecs = [
  { name: 'sing_panel_390_light.png', width: 390, height: 844, theme: 'light' },
  { name: 'sing_panel_390_dark.png', width: 390, height: 844, theme: 'dark' },
  { name: 'sing_panel_desktop_light.png', width: 1440, height: 900, theme: 'light' },
  { name: 'sing_panel_desktop_dark.png', width: 1440, height: 900, theme: 'dark' },
];
const shotPaths = [];
for (const sp of shotSpecs) {
  await p.setViewportSize({ width: sp.width, height: sp.height });
  await p.emulateMedia({ colorScheme: sp.theme });
  await p.evaluate((theme) => {
    document.documentElement.dataset.theme = theme;
  }, sp.theme);
  await p.waitForTimeout(250);
  await p.locator('#singPanel').scrollIntoViewIfNeeded();
  await p.waitForTimeout(150);
  const lay = await p.evaluate((theme) => {
    const pan = document.querySelector('#singPanel');
    const btns = [...pan.querySelectorAll('button')];
    const wrapped = btns.filter((b) => b.getBoundingClientRect().height > 52).map((b) => b.textContent.trim());
    const ink = getComputedStyle(document.body).getPropertyValue('--ink').trim();
    return {
      pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
      panelOverflow: pan.scrollWidth > pan.clientWidth + 1,
      wrapped,
      ink,
      okInk: theme === 'dark' ? ink === '#f3eee3' : ink === '#1c1a17',
    };
  }, sp.theme);
  ok(!lay.pageOverflow && !lay.panelOverflow && lay.wrapped.length === 0 && lay.okInk,
    `layout ${sp.width}px ${sp.theme}: overflow=${lay.pageOverflow || lay.panelOverflow} wrapped=${lay.wrapped.length} ink=${lay.ink}`);
  const outPath = path.join(DIR, 'shots', sp.name);
  await p.screenshot({ path: outPath });
  shotPaths.push(outPath);
}

// Toggle Listen OFF and verify buffer is cleared and mic stopped
await p.locator('[data-sing=listen]').click();
await p.waitForTimeout(200);
ok(await p.evaluate(() => window.GrowTest.sing.listening() === false && window.GrowTest.sing.bufferSeconds() === 0), 'Listen off clears rolling buffer and stops mic');
await p.evaluate(() => window.GrowTest.player.stop());

console.log('screenshots:', shotPaths.join(', '));
console.log('console errors:', bad.length ? bad : 'none');
if (bad.length) fails++;
await b.close();
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
