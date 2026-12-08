#!/usr/bin/env node
// Render a deterministic 120 s seamless loop tile of Grow's Scene at 1920x1080 30 fps.
// Uses Playwright's bundled headless Chromium on a dedicated test server (port 5073 only),
// with parallel headless pages feeding an ordered in-memory pipe straight into ffmpeg (zero disk temp frames).
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire('/Users/colemonroe/Projects/satie-app/package.json');
const { chromium } = require('playwright');

const REPO = '/Users/colemonroe/Projects/Ambientizer';
const OUT_DIR = path.join(REPO, 'work_scene_video');
const LOG_DIR = path.join(REPO, 'logs');
const TILE_OUT = process.env.TILE_OUT || path.join(OUT_DIR, 'tile_120s.mp4');
const START = Number(process.env.START_FRAME || 0); // short test: START_FRAME=3300 renders only the tail
const PORT = 5073; // dedicated test copy; never 5070 (Cole's live copy)
const PERIOD = 120;
const FPS = 30;
const TOTAL_FRAMES = PERIOD * FPS; // 3600 frames -> exact 120.000 s
const WORKERS = 4;
const STALL_MS = 45000; // no frame piped for this long = stalled: log state, re-render missing frames
const DEAD_MS = 120000; // no progress for this long = give up and exit nonzero (never hold the queue lock)
const MAX_WINDOW = 18; // max buffered out-of-order frames (~66 MB RAM)

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });

const logPath = path.join(LOG_DIR, 'scene_video_render_tile.log');
const logStream = fs.createWriteStream(logPath, { flags: 'w' });
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  logStream.write(line + '\n');
}

async function waitForServer(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Test server did not respond at ${url} within ${timeoutMs} ms`);
}

async function main() {
  const tStart = Date.now();
  log(`Starting render_tile: ${TOTAL_FRAMES} frames (${PERIOD}s @ ${FPS}fps, ${WORKERS} workers) -> ${TILE_OUT}`);

  // 1. Start dedicated test server on port 5073
  const srvLog = fs.openSync(path.join(LOG_DIR, 'scene_video_serve_5073.log'), 'w');
  const server = spawn('python3', ['grow/serve.py', String(PORT)], {
    cwd: REPO,
    stdio: ['ignore', srvLog, srvLog],
  });
  let browser = null;
  let pipeServer = null;
  let ffmpeg = null;

  const cleanup = async () => {
    try { if (browser) await browser.close(); } catch {}
    try { if (pipeServer) pipeServer.close(); } catch {}
    try { if (server && !server.killed) server.kill('SIGTERM'); } catch {}
    try { fs.closeSync(srvLog); } catch {}
  };

  process.on('SIGINT', async () => { await cleanup(); process.exit(130); });
  process.on('SIGTERM', async () => { await cleanup(); process.exit(143); });

  try {
    await waitForServer(`http://127.0.0.1:${PORT}/scene.html`);
    log(`Test server ready on http://127.0.0.1:${PORT}`);

    // 2. Launch Playwright bundled headless Chromium (never user Chrome)
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      deviceScaleFactor: 1,
    });
    const pageErrors = [];
    const sceneUrl = `http://127.0.0.1:${PORT}/scene.html?loop=${PERIOD}&t=0`;

    // Open worker pages
    const pages = [];
    for (let w = 0; w < WORKERS; w++) {
      const page = await context.newPage();
      page.on('pageerror', (e) => pageErrors.push(`w${w} pageerror: ${e.message}`));
      page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(`w${w} console.error: ${m.text()}`); });
      await page.goto(sceneUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => typeof window.__sceneRenderAt === 'function', null, { timeout: 20000 });
      pages.push(page);
    }

    // 3. Verify periodicity on worker 0 (t=120 equals t=0, including deep-dusk stars)
    const verify = await pages[0].evaluate((period) => {
      const cv = document.getElementById('cv');
      const ctx = cv.getContext('2d');
      const w = cv.width, h = cv.height;
      const grab = (t) => {
        window.__sceneRenderAt(t);
        return new Uint8ClampedArray(ctx.getImageData(0, 0, w, h).data);
      };
      const meanDiff = (a, b) => {
        let s = 0;
        const n = w * h;
        for (let i = 0; i < n * 4; i += 4) {
          s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
        }
        return s / (n * 3);
      };
      const f0 = grab(0);
      const fMid = grab(period / 2);
      const fEnd = grab(period);
      const prevTime = window.SceneTest.st().time;
      window.SceneTest.setState({ time: 0.85 });
      const s0 = grab(0);
      const sEnd = grab(period);
      window.SceneTest.setState({ time: prevTime });
      const f0Restored = grab(0);
      return {
        w, h,
        diff0VsEnd: meanDiff(f0, fEnd),
        diff0VsMid: meanDiff(f0, fMid),
        diffStars0VsEnd: meanDiff(s0, sEnd),
        diffRestored: meanDiff(f0, f0Restored),
      };
    }, PERIOD);
    log(`Periodicity check: ${JSON.stringify(verify)}`);
    if (verify.diff0VsEnd !== 0 || verify.diffStars0VsEnd !== 0 || verify.diffRestored !== 0) {
      throw new Error(`Periodicity verification failed: ${JSON.stringify(verify)}`);
    }
    if (verify.diff0VsMid <= 0) {
      throw new Error(`Scene appears static (diff0VsMid=${verify.diff0VsMid})`);
    }

    // 4. Spawn ffmpeg receiving raw RGBA frames on stdin
    // CRF 18 with 4000k VBV ceiling keeps 1-hour concat master ~1.9 GB (< 3 GB) and disk >= 40 GB free.
    const expectedBytes = verify.w * verify.h * 4;
    const ffLog = fs.openSync(path.join(LOG_DIR, 'scene_video_render_tile_ffmpeg.log'), 'w');
    const ffArgs = [
      '-y',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      '-s', `${verify.w}x${verify.h}`,
      '-r', String(FPS),
      '-i', 'pipe:0',
      '-vf', 'scale=1920:1080:flags=lanczos',
      '-c:v', 'libx264',
      '-preset', 'slow',
      // constant quantizer with I = P = B, so the first frame of the next tile matches the last frame's quality (seam QC)
      '-qp', '16',  // was 28: at 28 every keyframe pulsed 0.9 vs 0.13 normal, which also failed the wrap seam (12-08)
      '-x264-params', 'ipratio=1.0:pbratio=1.0:aq-mode=0',
      '-g', '60',
      '-pix_fmt', 'yuv420p',
      '-colorspace', 'bt709',
      '-color_primaries', 'bt709',
      '-color_trc', 'bt709',
      '-movflags', '+faststart',
      '-an',
      TILE_OUT,
    ];
    ffmpeg = spawn('ffmpeg', ffArgs, { stdio: ['pipe', ffLog, ffLog] });
    let ffError = null;
    const ffDone = new Promise((resolve, reject) => {
      ffmpeg.on('error', (err) => { ffError = err; reject(err); });
      ffmpeg.on('close', (code) => {
        fs.closeSync(ffLog);
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exited with code ${code}`));
      });
    });

    // 5. Ordered in-memory pipe server straight to ffmpeg.stdin
    const pending = new Map();
    const waiters = [];
    let nextToWrite = START;
    let lastProgress = Date.now();
    let piped = 0;
    let rescuing = false;
    let flushing = false;

    async function flushOrdered() {
      if (flushing) return;
      flushing = true;
      try {
        while (pending.has(nextToWrite)) {
          const buf = pending.get(nextToWrite);
          pending.delete(nextToWrite);
          nextToWrite++;
          lastProgress = Date.now();
          if (!ffmpeg.stdin.write(buf)) {
            await new Promise((r) => ffmpeg.stdin.once('drain', r));
          }
          piped = nextToWrite; lastProgress = Date.now();
          if (nextToWrite % 300 === 0 || nextToWrite === TOTAL_FRAMES) {
            const elapsed = ((Date.now() - tStart) / 1000).toFixed(1);
            const fpsEff = (nextToWrite / Math.max(0.1, (Date.now() - tStart) / 1000)).toFixed(1);
            log(`Piped ${nextToWrite}/${TOTAL_FRAMES} frames (${fpsEff} fps eff, ${elapsed}s elapsed)`);
          }
          // Release any workers whose next frame is now inside the window
          for (let j = waiters.length - 1; j >= 0; j--) {
            if (waiters[j].idx < nextToWrite + MAX_WINDOW) {
              const w = waiters.splice(j, 1)[0];
              w.reply();
            }
          }
        }
      } finally {
        flushing = false;
      }
    }

    pipeServer = http.createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      const u = new URL(req.url, 'http://127.0.0.1');
      if (req.method !== 'POST' || u.pathname !== '/frame') {
        res.writeHead(404); res.end('not found'); return;
      }
      const idx = Number(u.searchParams.get('i'));
      if (!Number.isInteger(idx) || idx < 0 || idx >= TOTAL_FRAMES) {
        res.writeHead(400); res.end('bad index'); return;
      }
      const chunks = [];
      let got = 0;
      req.on('data', (c) => { chunks.push(c); got += c.length; });
      req.on('end', () => {
        if (got !== expectedBytes) {
          res.writeHead(400); res.end(`expected ${expectedBytes}, got ${got}`); return;
        }
        pending.set(idx, Buffer.concat(chunks, got));
        flushOrdered().catch((err) => { ffError = err; });
        const reply = () => { res.writeHead(200); res.end('ok'); };
        if (idx < nextToWrite + MAX_WINDOW) reply();
        else waiters.push({ idx, reply });
      });
    });
    await new Promise((resolve) => pipeServer.listen(0, '127.0.0.1', resolve));
    const uploadBase = `http://127.0.0.1:${pipeServer.address().port}/frame`;

    // Watchdog: a frame that never arrives used to hang the whole job at 0% CPU (12-07, 5 h at 3300/3600).
    // On a stall, log the window state and re-render each missing frame on a fresh page; past DEAD_MS, fail.
    const watchdog = setInterval(async () => {
      if (piped >= TOTAL_FRAMES && !flushing) return;
      const idle = Date.now() - lastProgress;
      if (idle > 15000) log(`idle ${(idle / 1000).toFixed(0)}s next=${nextToWrite} piped=${piped} flushing=${flushing} rescuing=${rescuing} pending=${pending.size} waiters=${waiters.length} stdinBuffered=${ffmpeg.stdin.writableLength}`);
      if (idle > DEAD_MS) {
        log(`DEAD: no frame piped for ${(idle / 1000).toFixed(0)}s at ${nextToWrite}/${TOTAL_FRAMES}; exiting`);
        try { ffmpeg.kill('SIGKILL'); } catch {}
        await cleanup(); process.exit(3);
      }
      if (idle < STALL_MS || rescuing || nextToWrite >= TOTAL_FRAMES) return;
      rescuing = true;
      try {
        const missing = [];
        for (let i = nextToWrite; i < Math.min(TOTAL_FRAMES, nextToWrite + MAX_WINDOW + WORKERS); i++) if (!pending.has(i)) missing.push(i);
        log(`STALL ${(idle / 1000).toFixed(0)}s at ${nextToWrite}: pending=[${[...pending.keys()].sort((a, b) => a - b).join(',')}] waiters=[${waiters.map((x) => x.idx).join(',')}] missing=[${missing.join(',')}] errors=${pageErrors.length}`);
        const rp = await context.newPage();
        await rp.goto(sceneUrl, { waitUntil: 'domcontentloaded' });
        await rp.waitForFunction(() => typeof window.__sceneRenderAt === 'function', null, { timeout: 20000 });
        for (const i of missing.slice(0, WORKERS)) {
          await rp.evaluate(async ({ i, fps, uploadBase }) => {
            const cv = document.getElementById('cv');
            window.__sceneRenderAt(i / fps);
            const rgba = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
            await fetch(`${uploadBase}?i=${i}`, { method: 'POST', body: rgba });
          }, { i, fps: FPS, uploadBase }).catch((e) => log(`rescue frame ${i} failed: ${e.message}`));
          log(`rescued frame ${i}`);
        }
        await rp.close().catch(() => {});
      } catch (e) {
        log(`rescue error: ${e.message}`);
      } finally {
        rescuing = false;
      }
    }, 5000);

    // 6. Workers render interleaved indices (i = START + w + k * WORKERS). Each upload is a 3.7 MB Blob, and
    // Chromium keeps a page's Blobs in its blob store until the page goes away; the store filled and every upload
    // stalled at frame ~3300 (12-07, twice; one page alone stalls at frame 582). So each worker opens a fresh page
    // for every PAGE_FRAMES frames and closes it after. Raw typed-array bodies avoid the store but are 20x slower.
    const PAGE_FRAMES = 100;
    for (const pg of pages) await pg.close().catch(() => {});
    const workersDone = Promise.all(Array.from({ length: WORKERS }, async (_, w) => {
      const mine = [];
      for (let i = START + w; i < TOTAL_FRAMES; i += WORKERS) mine.push(i);
      for (let c = 0; c < mine.length; c += PAGE_FRAMES) {
        const page = await context.newPage();
        page.on('pageerror', (e) => pageErrors.push(`w${w} pageerror: ${e.message}`));
        page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(`w${w} console.error: ${m.text()}`); });
        await page.goto(sceneUrl, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof window.__sceneRenderAt === 'function', null, { timeout: 20000 });
        await page.evaluate(async ({ idx, fps, uploadBase }) => {
          const cv = document.getElementById('cv');
          const ctx = cv.getContext('2d');
          for (const i of idx) {
            window.__sceneRenderAt(i / fps);
            const rgba = ctx.getImageData(0, 0, cv.width, cv.height).data;
            const r = await fetch(`${uploadBase}?i=${i}`, { method: 'POST', body: new Blob([rgba]) });
            if (!r.ok) throw new Error(`Frame ${i} upload failed: ${r.status} ${await r.text()}`);
          }
        }, { idx: mine.slice(c, c + PAGE_FRAMES), fps: FPS, uploadBase });
        await page.close();
      }
    }));
    workersDone.catch((e) => log(`worker error (watchdog will rescue): ${e.message}`));

    // Wait for ordered flush to finish piping every last frame
    while (nextToWrite < TOTAL_FRAMES || flushing) {
      if (ffError) throw ffError;
      await flushOrdered();
      // always yield to the event loop: when the last frame waits on ffmpeg's 'drain', flushOrdered() returns at once,
      // and a microtask-only loop spun at 100% CPU forever, starving 'drain' and the watchdog (the 3300/3600 hang, 12-07 x3)
      await new Promise((r) => setTimeout(r, 20));
    }
    if (ffError) throw ffError;
    clearInterval(watchdog);

    ffmpeg.stdin.end();
    await ffDone;

    if (pageErrors.length) {
      throw new Error(`Browser errors during render: ${pageErrors.join('; ')}`);
    }

    const sizeBytes = fs.statSync(TILE_OUT).size;
    const elapsed = ((Date.now() - tStart) / 1000).toFixed(1);
    log(`Done: ${TILE_OUT} (${(sizeBytes / (1024 * 1024)).toFixed(2)} MiB, ${sizeBytes} bytes) in ${elapsed}s`);
  } finally {
    await cleanup();
    logStream.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
