// Sing UI: count-in Sing + "Keep that" retro-capture (rolling 45 s mic buffer while playing, up to 3 kept takes).
// His voice is analysed and thrown away. Nothing is stored or sent anywhere. Only notes are kept (S.tune).
import { buildGraph, playEvent, scaleMidi, refrainCap } from './grow.js';
import { buildTunes, buildRetroTunes, tuneEvents } from './sing.js';

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const ROLLING_SEC = 45;
const KEEP_SEC = 30;
const MAX_KEPT = 3;

export function initSing(d) {
  const { $, getS } = d;
  const panel = $('#singPanel');

  // Count-in Sing + result preview state
  let busy = false, keeping = false, ctx = null, res = null, which = 'polished', pv = null, singTimer = null, abort = null;

  // Listen (rolling 45 s buffer) state — RAM only, never stored or sent
  let listening = false, listenBusy = false, listenStream = null, listenCtx = null, listenSrc = null, listenNode = null, listenZero = null;
  let ring = null, ringCap = 0, ringWrite = 0, ringTotal = 0, ringSr = 48000;
  let trackLatency = 0, quantumLatency = 0, delSamples = [], measuredDelivery = 0;
  let lastAnchor = { total: 0, songPos: 0, playing: false };
  let listenUiTimer = null;

  // Kept takes (max 3), saved with the piece so they survive a reload and sync to the other device
  const loadTakes = () => { try { return JSON.parse(localStorage.getItem('grow.takes')) || []; } catch { return []; } };
  const saveTakes = () => {
    try { localStorage.setItem('grow.takes', JSON.stringify(kept.map((k) => ({ id: k.id, label: k.label, tunes: k.tunes, which: k.which, S: k.S, shift: k.shift })))); } catch {}
    d.touch && d.touch();
  };
  let kept = loadTakes(), nextTakeNum = kept.reduce((m, k) => Math.max(m, k.id), 0) + 1, activeTakeId = null, appliedTakeId = null;

  const say = d.say;

  const closeCtx = () => {
    stopPreview();
    if (ctx) { const c = ctx; ctx = null; c.close().catch(() => {}); }
  };
  const ensurePreviewCtx = () => {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
    return ctx;
  };

  // ------------------------------------------------------------ latency
  function getLatency() {
    const pCtx = d.player.ctx;
    const lCtx = listenCtx;
    const baseLatency = (pCtx && Number.isFinite(pCtx.baseLatency) ? pCtx.baseLatency : 0)
      + (lCtx && lCtx !== pCtx && Number.isFinite(lCtx.baseLatency) ? lCtx.baseLatency : 0);
    const outputLatency = (pCtx && Number.isFinite(pCtx.outputLatency) ? pCtx.outputLatency : 0);
    const micLatency = trackLatency + quantumLatency + measuredDelivery;
    return { baseLatency, outputLatency, micLatency, totalLatency: baseLatency + outputLatency + micLatency };
  }

  // ------------------------------------------------------------ sound (count-in + preview)
  const chordEvents = (S, t, dur, vel) => {
    const evs = [];
    const cel = (m) => { while (m > 55) m -= 12; while (m < 38) m += 12; return m; };
    [0, 2, 4].forEach((i, k) => {
      let m = scaleMidi(i, S.key, S.mode) - 12; while (m > 58) m -= 12; while (m < 43) m += 12;
      evs.push({ role: 'bed', midi: m, vel: vel * 0.9, att: 2.2, rel: 2.5, dur, pan: (k - 1) * 0.3, det: 0, z: 0, when: t + k * 0.35 });
    });
    evs.push({ role: 'low', midi: cel(scaleMidi(0, S.key, S.mode)), vel: vel * 1.2, att: 1.5, rel: 2.5, dur, pan: 0, det: 0, z: 0, when: t });
    return evs;
  };
  const click = (c, dest, when, accent) => {
    const o = c.createOscillator(), g = c.createGain();
    o.type = 'sine'; o.frequency.value = accent ? 1760 : 1320;
    g.gain.setValueAtTime(0, when); g.gain.linearRampToValueAtTime(accent ? 0.16 : 0.09, when + 0.004); g.gain.exponentialRampToValueAtTime(0.0008, when + 0.05);
    o.connect(g); g.connect(dest); o.start(when); o.stop(when + 0.08);
  };
  const tonicCue = (c, dest, S, when, dur) => {
    for (const oct of [-1, 0]) {
      const o = c.createOscillator(), g = c.createGain();
      o.type = 'sine'; o.frequency.value = 440 * Math.pow(2, (scaleMidi(0, S.key, S.mode) + 12 * oct - 69) / 12);
      g.gain.setValueAtTime(0, when); g.gain.linearRampToValueAtTime(0.1, when + 0.05); g.gain.setValueAtTime(0.1, when + dur - 0.15); g.gain.linearRampToValueAtTime(0, when + dur);
      o.connect(g); g.connect(dest); o.start(when); o.stop(when + dur + 0.05);
    }
  };

  function stopPreview() {
    if (!pv) return;
    const { g, handles, timer } = pv; pv = null; clearTimeout(timer);
    if (ctx) {
      const now = ctx.currentTime;
      for (const h of handles) { try { h.env.gain.cancelScheduledValues(now); h.env.gain.setTargetAtTime(0, now, 0.06); h.src.stop(now + 0.6); } catch {} }
      setTimeout(() => { try { g.master.disconnect(); } catch {} }, 900);
    }
    const b = panel.querySelector('[data-sing=play]'); if (b) b.querySelector('span').textContent = 'Play';
  }
  async function preview(tune) {
    stopPreview();
    if (d.player.state === 'playing') await d.player.pause();
    const c = ensurePreviewCtx();
    try { await c.resume(); } catch {}
    if (!d.kit.ready) await d.ensureKit();
    const S = getS(), g = buildGraph(c, S), handles = [];
    const t0 = c.currentTime + 0.2;
    const evs = tuneEvents(tune, S), end = Math.max(...evs.map((e) => e.t + e.dur)) + 0.3;
    for (const e of chordEvents(S, t0, end + 2.5, 0.3)) { const h = playEvent(c, g, d.kit, e, e.when); if (h) handles.push(h); }
    evs.forEach((e) => {
      const h = playEvent(c, g, d.kit, { role: 'voice', midi: e.midi, vel: 0.85, att: 0.22, rel: e.last ? 2.6 : 1.6, dur: e.last ? e.dur + 0.6 : e.dur, pan: 0, det: 0, z: 0 }, t0 + 0.3 + e.t);
      if (h) handles.push(h);
    });
    pv = { g, handles, timer: setTimeout(() => stopPreview(), (0.3 + end + 3.5) * 1000) };
    const b = panel.querySelector('[data-sing=play]'); if (b) b.querySelector('span').textContent = 'Stop';
  }

  // ------------------------------------------------------------ panel render
  function rollSvg(tune, ghost) {
    const all = tune.notes.concat(ghost ? ghost.notes : []);
    const lo = Math.min(...all.map((n) => n.i)) - 1, hi = Math.max(...all.map((n) => n.i)) + 1;
    const total = Math.max(8, tune.total, ghost ? ghost.total : 0);
    const W = 300, H = 84, x = (b) => 4 + (b / total) * (W - 8), y = (i) => H - 6 - ((i - lo) / Math.max(4, hi - lo)) * (H - 12);
    const bar = (n, cls) => `<rect class="${cls}" x="${x(n.b).toFixed(1)}" y="${(y(n.i) - 4).toFixed(1)}" width="${Math.max(3, x(n.b + n.l * 0.94) - x(n.b)).toFixed(1)}" height="8" rx="4"/>`;
    let lines = ''; for (let b = 0; b <= total; b += 4) lines += `<line x1="${x(b).toFixed(1)}" x2="${x(b).toFixed(1)}" y1="2" y2="${H - 2}"/>`;
    return `<svg class="gr-roll" viewBox="0 0 ${W} ${H}" role="img" aria-label="Notes of the tune"><g class="gr-roll__grid">${lines}</g>${ghost ? `<g class="gr-roll__ghost">${ghost.notes.map((n) => bar(n, 'g')).join('')}</g>` : ''}<g class="gr-roll__notes">${tune.notes.map((n) => bar(n, 'n')).join('')}</g></svg>`;
  }

  const bufferSec = () => (listening && ringSr ? Math.min(ROLLING_SEC, ringTotal / ringSr) : 0);
  const fmtSec = (s) => `${Math.floor(s)}s`;

  function updateListenTimer() {
    const el = panel.querySelector('#singTimer');
    if (el && listening) el.textContent = fmtSec(bufferSec());
  }

  function paintPanel() {
    panel.hidden = false;
    const tune = res ? res.tunes[which] : null;
    const other = res ? res.tunes[which === 'polished' ? 'close' : 'polished'] : null;
    const on = (w) => (which === w ? 'true' : 'false');
    const headMeta = keeping
      ? '<span class="ds-meta" id="singStatus">Working</span>'
      : listening
        ? `<span class="ds-meta gr-sing__timer" id="singTimer" title="Rolling mic buffer (up to 45 s)">${fmtSec(bufferSec())}</span>`
        : tune
          ? `<span class="ds-meta">${tune.notes.length} notes, ${Math.round(tune.total)} beats</span>`
          : '';
    const chipsHtml = kept.length ? `
      <div class="ds-chips gr-sing__takes" role="group" aria-label="Kept takes">
        ${kept.map((tk) => {
          const sel = tk.id === activeTakeId;
          const cnt = tk.tunes[tk.which].notes.length;
          return `<button type="button" class="ds-chip" data-sing="take" data-take-id="${tk.id}" aria-pressed="${sel ? 'true' : 'false'}" title="Use ${tk.label} as refrain (${cnt} notes)">${tk.label}</button>`;
        }).join('')}
      </div>` : '';
    const resultHtml = tune ? `
      ${listening ? `<div class="ds-meta">${tune.notes.length} notes, ${Math.round(tune.total)} beats</div>` : ''}
      ${rollSvg(tune, other)}
      <div class="ds-seg" role="radiogroup" aria-label="Version" id="singSeg">
        <button type="button" class="ds-seg__opt" role="radio" aria-checked="${on('close')}" data-value="close" title="Your notes, lightly cleaned">Close</button>
        <button type="button" class="ds-seg__opt" role="radio" aria-checked="${on('polished')}" data-value="polished" title="Stronger shaping, same contour">Polished</button>
      </div>
      <div class="gr-sing__acts">
        <button type="button" class="ds-btn ds-btn--sm ds-btn--raised" data-sing="play" title="Hear this take on the melody instrument"><svg class="ds-icon ds-icon--sm" aria-hidden="true"><use href="ds/icons/sprite.svg#i-play"></use></svg><span>${pv ? 'Stop' : 'Play'}</span></button>
        <button type="button" class="ds-btn ds-btn--sm ds-btn--primary" data-sing="use" title="Set this take as the refrain melody">Use</button>
        <button type="button" class="ds-btn ds-btn--sm ds-btn--ghost" data-sing="discard" title="Drop this take">Discard</button>
      </div>` : '';

    panel.innerHTML = `
      <div class="gr-sing__head"><span class="ds-label">Sing</span>${headMeta}</div>
      <div class="gr-sing__acts gr-sing__retro">
        <button type="button" class="ds-btn ds-btn--sm ds-btn--raised" data-sing="listen" aria-pressed="${listening ? 'true' : 'false'}" title="Buffer 45 s of mic while playing; nothing stored until tapped">
          <span class="ds-dot ${listening ? 'ds-dot--working' : 'ds-dot--idle'}" aria-hidden="true"></span><span>Listen</span>
        </button>
        <button type="button" class="ds-btn ds-btn--sm ds-btn--primary" data-sing="keep"${!listening || keeping ? ' disabled' : ''} title="Capture the last 30 s as a refrain melody">
          <span>Keep that</span>
        </button>
      </div>
      ${chipsHtml}
      ${resultHtml}`;

    const seg = panel.querySelector('#singSeg');
    if (seg) {
      if (window.DS && DS.seg) DS.seg(seg);
      seg.addEventListener('seg-change', (e) => {
        const w = e.detail.value;
        if (!res || !res.tunes[w] || w === which) return;
        which = w;
        const tk = kept.find((x) => x.id === activeTakeId);
        if (tk) {
          tk.which = w;
          if (appliedTakeId === tk.id) d.useTune(Object.assign({}, tk.tunes[w]));
        }
        paintPanel();
        if (d.player.state !== 'playing') preview(res.tunes[which]).catch(() => {});
      });
    }
  }

  // ------------------------------------------------------------ rolling 45 s listen buffer
  function pushChunk(samples, endTime) {
    if (!listening || !ring) return;
    const dl = listenCtx ? clamp(listenCtx.currentTime - endTime, 0, 0.25) : 0;
    delSamples.push(dl);
    if (delSamples.length > 20) delSamples.shift();
    const s = delSamples.slice().sort((a, b) => a - b);
    measuredDelivery = s[s.length >> 1] || 0;

    const n = samples.length;
    const first = Math.min(n, ringCap - ringWrite);
    ring.set(samples.subarray(0, first), ringWrite);
    if (n > first) ring.set(samples.subarray(first), 0);
    ringWrite = (ringWrite + n) % ringCap;
    ringTotal += n;

    if (d.player.state === 'playing' && d.player.ctx) {
      lastAnchor = {
        total: ringTotal,
        songPos: (d.player.ctx.currentTime - d.player.t0) - dl,
        playing: true,
      };
    } else {
      lastAnchor = { total: ringTotal, songPos: 0, playing: false };
    }
  }

  function snapshotLast(maxSec) {
    if (!ring || ringTotal <= 0) return { data: new Float32Array(0), sr: ringSr, anchor: lastAnchor };
    const avail = Math.min(ringTotal, ringCap);
    const take = Math.min(avail, Math.floor(maxSec * ringSr));
    const out = new Float32Array(take);
    const start = (ringWrite - take + ringCap) % ringCap;
    const first = Math.min(take, ringCap - start);
    out.set(ring.subarray(start, start + first), 0);
    if (take > first) out.set(ring.subarray(0, take - first), first);
    return { data: out, sr: ringSr, anchor: Object.assign({}, lastAnchor) };
  }

  async function startListen() {
    if (listening || listenBusy || busy) return;
    listenBusy = true;
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new DOMException('no mic', 'NotFoundError');
      d.session('play-and-record');
      listenCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
      listenCtx.resume().catch(() => {});
      // echoCancellation stays ON so the playing piece is cancelled out of the mic
      listenStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false } });
      if (!listenCtx) { listenStream.getTracks().forEach((t) => t.stop()); listenStream = null; return; }
      const tr = listenStream.getAudioTracks()[0];
      const st = tr && tr.getSettings ? tr.getSettings() : {};
      trackLatency = (typeof st.latency === 'number' && Number.isFinite(st.latency) && st.latency > 0 && st.latency < 0.5) ? st.latency : 0;
      delSamples = []; measuredDelivery = 0;

      ringSr = listenCtx.sampleRate || 48000;
      ringCap = Math.ceil(ROLLING_SEC * ringSr);
      ring = new Float32Array(ringCap);
      ringWrite = 0; ringTotal = 0;
      lastAnchor = { total: 0, songPos: 0, playing: false };

      listenSrc = listenCtx.createMediaStreamSource(listenStream);
      listenZero = listenCtx.createGain();
      listenZero.gain.value = 0; // never play back the user's voice

      let wired = false;
      if (listenCtx.audioWorklet) {
        try {
          const url = new URL('./sing_worklet.js', import.meta.url).href;
          await listenCtx.audioWorklet.addModule(url);
          const wn = new AudioWorkletNode(listenCtx, 'sing-ring', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
          quantumLatency = 128 / ringSr;
          wn.port.onmessage = (ev) => pushChunk(ev.data.samples, ev.data.endTime);
          listenNode = wn;
          listenSrc.connect(wn); wn.connect(listenZero); listenZero.connect(listenCtx.destination);
          wired = true;
        } catch (err) {
          console.warn('worklet fallback', err);
        }
      }
      if (!wired) {
        const sp = listenCtx.createScriptProcessor(2048, 1, 1);
        quantumLatency = 2048 / ringSr;
        sp.onaudioprocess = (ev) => {
          const ch = ev.inputBuffer.getChannelData(0);
          pushChunk(ch.slice(), listenCtx ? listenCtx.currentTime : 0);
        };
        listenNode = sp;
        listenSrc.connect(sp); sp.connect(listenZero); listenZero.connect(listenCtx.destination);
      }

      listening = true;
      clearInterval(listenUiTimer);
      listenUiTimer = setInterval(updateListenTimer, 500);
      paintPanel();
    } catch (e) {
      console.warn(e);
      stopListen();
      const n = e && e.name;
      say(n === 'NotAllowedError' ? 'Microphone blocked. Allow it in the browser to listen.' : 'No microphone available.');
    } finally {
      listenBusy = false;
    }
  }

  function stopListen() {
    listening = false;
    clearInterval(listenUiTimer); listenUiTimer = null;
    try { if (listenNode && listenNode.port) listenNode.port.onmessage = null; } catch {}
    try { if (listenNode) listenNode.disconnect(); } catch {}
    try { if (listenSrc) listenSrc.disconnect(); } catch {}
    try { if (listenZero) listenZero.disconnect(); } catch {}
    listenNode = null; listenSrc = null; listenZero = null;
    if (listenCtx) { const c = listenCtx; listenCtx = null; c.close().catch(() => {}); }
    if (listenStream) { listenStream.getTracks().forEach((t) => t.stop()); listenStream = null; }
    if (ring) { ring.fill(0); ring = null; }
    ringCap = 0; ringWrite = 0; ringTotal = 0;
    trackLatency = 0; quantumLatency = 0; delSamples = []; measuredDelivery = 0;
    if (!busy) d.session('playback');
    if (!busy) paintPanel();
  }

  async function keepThat() {
    if (!listening || keeping || busy) return null;
    keeping = true;
    paintPanel();
    await new Promise((r) => setTimeout(r, 20));
    try {
      const S = Object.assign({}, getS());
      const snap = snapshotLast(KEEP_SEC);
      const dur = snap.data.length / snap.sr;
      if (dur < 0.8) { say('Nothing heard yet. Hum a phrase first.'); return null; }
      const lat = getLatency();
      // measuredDelivery is already subtracted inside anchor.songPos; subtract base + output + track + quantum here
      const speakerOffset = lat.baseLatency + lat.outputLatency + trackLatency + quantumLatency;
      const usePieceClock = !!snap.anchor.playing;
      const bufStartSongTime = usePieceClock ? (snap.anchor.songPos - speakerOffset - dur) : 0;
      const out = buildRetroTunes(snap.data, snap.sr, S, {
        cap: refrainCap(S.bpm),
        bufStartSongTime,
        usePieceClock,
      });
      if (out.error) { say(out.error); return null; }
      const entry = {
        id: nextTakeNum++,
        label: `Take ${nextTakeNum - 1}`,
        tunes: out.tunes,
        which: 'polished',
        S,
        raw: out.raw,
        shift: out.shift,
        retro: out.retro,
        latency: lat,
      };
      kept.push(entry);
      if (kept.length > MAX_KEPT) kept.shift();
      saveTakes();
      activeTakeId = entry.id;
      res = entry;
      which = entry.which;
      paintPanel();
      if (d.player.state !== 'playing') preview(res.tunes[which]).catch(() => {});
      return entry;
    } catch (e) {
      console.warn(e);
      say('Could not capture that phrase.');
      return null;
    } finally {
      keeping = false;
      if (!busy) paintPanel();
    }
  }

  function selectTake(id) {
    const tk = kept.find((x) => x.id === id);
    if (!tk) return;
    stopPreview();
    activeTakeId = tk.id;
    appliedTakeId = tk.id;
    res = tk;
    which = tk.which;
    const t = Object.assign({}, tk.tunes[which]);
    d.useTune(t);
    paintPanel();
    say(`${tk.label} is in the refrains (${t.name}).`);
  }

  // ------------------------------------------------------------ panel events
  panel.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-sing]'); if (!b) return;
    const a = b.dataset.sing;
    if (a === 'stop') abort && abort();
    else if (a === 'listen') { if (listening) stopListen(); else startListen(); }
    else if (a === 'keep') keepThat();
    else if (a === 'take') selectTake(+b.dataset.takeId);
    else if (a === 'play') { if (pv) stopPreview(); else if (res) preview(res.tunes[which]); }
    else if (a === 'use') {
      if (!res) return;
      const t = Object.assign({}, res.tunes[which]);
      const isKept = activeTakeId != null && kept.some((x) => x.id === activeTakeId);
      stopPreview();
      if (isKept) {
        appliedTakeId = activeTakeId;
      } else {
        closeCtx();
        res = null;
        activeTakeId = null;
        appliedTakeId = null;
      }
      d.useTune(t);
      paintPanel();
      say(`Your tune is in the refrains (${t.name}). Jumping to the next one.`);
    } else if (a === 'discard') {
      stopPreview();
      if (activeTakeId != null) {
        kept = kept.filter((x) => x.id !== activeTakeId); saveTakes();
        if (appliedTakeId === activeTakeId) appliedTakeId = null;
        activeTakeId = null;
      }
      closeCtx();
      res = null;
      paintPanel();
    }
  });

  // ------------------------------------------------------------ count-in Sing take
  async function start() {
    if (busy) return;
    if (listening) stopListen();
    busy = true;
    let stream = null, mr = null;
    const S = Object.assign({}, getS());
    try {
      if (!navigator.mediaDevices || typeof MediaRecorder === 'undefined') throw new DOMException('no recorder', 'NotFoundError');
      closeCtx(); res = null; activeTakeId = null;
      if (d.player.state === 'playing') await d.player.pause(); // the mic would hear the piece
      d.session('play-and-record');
      ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
      const c = ctx; c.resume().catch(() => {});
      panel.hidden = false;
      panel.innerHTML = `<div class="gr-sing__head"><span class="ds-label">Sing</span><span class="ds-meta" id="singStatus">Allow microphone</span></div>`;
      if (!d.kit.ready) await d.ensureKit();
      // echoCancellation stays ON here: the chords come out of the speaker while he sings
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false } });
      await d.ensureKit();
      mr = new MediaRecorder(stream); const chunks = [];
      mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      const started = new Promise((r) => (mr.onstart = r)), stopped = new Promise((r) => (mr.onstop = r));
      mr.start(); await started;
      const recStart = c.currentTime;
      const beat = 60 / S.bpm, bar = beat * 4;
      const bars = clamp(Math.ceil(refrainCap(S.bpm) / 4), 3, 8);
      const t0 = c.currentTime + 0.3, tuneStart = t0 + 4 * beat, tuneEnd = tuneStart + bars * bar;
      const g = buildGraph(c, S); g.master.gain.value = 0.3;
      const dest = c.createGain(); dest.gain.value = 1; dest.connect(c.destination);
      for (let k = 0; k < 4; k++) click(c, dest, t0 + k * beat, k === 0);
      tonicCue(c, dest, S, t0, 4 * beat * 0.9);
      for (const e of chordEvents(S, tuneStart - 0.2, bars * bar + 3, 0.34)) playEvent(c, g, d.kit, e, e.when);
      panel.innerHTML = `
        <div class="gr-sing__head"><span class="ds-label">Sing</span><span class="ds-meta" id="singStatus">Count in</span></div>
        <span class="ds-meter gr-meter" id="singMeter" data-value="0" data-label=" "></span>
        <div class="gr-sing__acts"><button type="button" class="ds-btn ds-btn--sm ds-btn--raised" data-sing="stop" title="Headphones keep the chords out of the mic">Stop</button></div>`;
      const meter = $('#singMeter'), status = $('#singStatus');
      let stopping = false;
      const end = () => { if (stopping) return; stopping = true; clearInterval(singTimer); if (mr.state !== 'inactive') mr.stop(); };
      abort = end;
      singTimer = setInterval(() => {
        const now = c.currentTime;
        if (now < tuneStart) status.textContent = `Count in ${clamp(Math.ceil((tuneStart - now) / beat), 1, 4)}`;
        else { status.textContent = `Sing ${Math.max(0, Math.ceil(tuneEnd - now))}`; if (window.DS) DS.meter(meter, clamp((now - tuneStart) / (tuneEnd - tuneStart), 0, 1)); }
        if (now > tuneEnd + 0.8) end();
      }, 100);
      await stopped; clearInterval(singTimer);
      const sungFor = c.currentTime - tuneStart;
      stream.getTracks().forEach((t) => t.stop()); stream = null;
      d.session('playback');
      g.master.disconnect(); try { dest.disconnect(); } catch {}
      panel.innerHTML = `<div class="gr-sing__head"><span class="ds-label">Sing</span><span class="ds-meta">Working</span></div>`;
      await new Promise((r) => setTimeout(r, 30));
      if (sungFor < 1) { say('That was too short. Sing a few notes after the count.'); closeCtx(); paintPanel(); return; }
      const ab = await new Blob(chunks, { type: mr.mimeType }).arrayBuffer();
      const { mono, sr } = await d.decode(ab, 45);
      const data = mono.subarray(Math.floor(Math.max(0, tuneStart - recStart) * sr));
      const out = buildTunes(data, sr, S, { cap: refrainCap(S.bpm) });
      if (out.error) { say(out.error); closeCtx(); paintPanel(); return; }
      res = out; res.S = S; which = 'polished';
      paintPanel();
      preview(res.tunes[which]).catch(() => {});
    } catch (e) {
      console.warn(e);
      const n = e && e.name;
      say(n === 'NotAllowedError' ? 'Microphone blocked. Allow it in the browser to sing.' : n === 'EncodingError' ? 'That recording could not be read.' : mr ? 'Singing failed.' : 'No microphone available.');
      closeCtx(); paintPanel();
    } finally {
      clearInterval(singTimer); abort = null; busy = false;
      if (stream) stream.getTracks().forEach((t) => t.stop());
      d.session('playback');
    }
  }

  // Initial compact render
  paintPanel();

  return {
    start,
    stop: () => abort && abort(),
    stopListen,
    onClearTune: () => { appliedTakeId = null; if (!busy) paintPanel(); },
    busy: () => busy,
    test: {
      result: () => res,
      which: () => which,
      busy: () => busy,
      listening: () => listening,
      bufferSeconds: () => bufferSec(),
      kept: () => kept.map((k) => ({ id: k.id, label: k.label, which: k.which, notes: k.tunes[k.which].notes.length })),
      activeTakeId: () => activeTakeId,
      appliedTakeId: () => appliedTakeId,
      latency: () => getLatency(),
      keepThat: () => keepThat(),
      stopListen: () => stopListen(),
    },
  };
}
