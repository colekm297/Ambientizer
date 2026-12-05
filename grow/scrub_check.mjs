// Drag along the picture: idle drag sets where Play starts; a drag while playing jumps there on release.
import { createRequire } from 'node:module';
const require = createRequire('/Users/colemonroe/Projects/satie-app/package.json');
const { chromium } = require('playwright');
const b = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
let fails = 0; const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };
for (const vp of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
  const p = await b.newPage({ viewport: vp }); p.on('pageerror', (e) => console.log('ERR', e.message));
  await p.goto('http://127.0.0.1:5072/'); await p.waitForFunction(() => window.GrowTest); await p.evaluate(() => window.GrowTest.ready());
  const box = await p.locator('#pic').boundingBox(); const L = await p.evaluate(() => window.GrowTest.player.plan.meta.length);
  const at = (f) => box.x + 18 + f * (box.width - 36);
  await p.mouse.move(at(0.1), box.y + box.height / 2); await p.mouse.down(); await p.mouse.move(at(0.4), box.y + box.height / 2, { steps: 5 });
  const mid = await p.evaluate(() => document.querySelector('#time').textContent);
  await p.mouse.move(at(0.5), box.y + box.height / 2, { steps: 5 }); await p.mouse.up();
  await p.click('#play'); await p.waitForTimeout(2500);
  let pos = await p.evaluate(() => window.GrowTest.player.position);
  ok(Math.abs(pos - 0.5 * L) < 5, `${vp.width}px: idle drag then Play starts near ${Math.round(0.5 * L)} s (at ${pos.toFixed(1)}, clock read ${mid} mid-drag)`);
  await p.mouse.move(at(0.8), box.y + box.height / 2); await p.mouse.down(); await p.mouse.move(at(0.2), box.y + box.height / 2, { steps: 6 }); await p.mouse.up();
  await p.waitForTimeout(2000);
  pos = await p.evaluate(() => window.GrowTest.player.position);
  ok(Math.abs(pos - 0.2 * L) < 5, `${vp.width}px: drag while playing jumps to ${Math.round(0.2 * L)} s (at ${pos.toFixed(1)})`);
  const rms = await p.evaluate(() => { const pl = window.GrowTest.player; const a = new Float32Array(pl.g.analyser.fftSize); pl.g.analyser.getFloatTimeDomainData(a); let s = 0; for (const v of a) s += v * v; return Math.sqrt(s / a.length); });
  ok(rms > 0.005, `${vp.width}px: sound after the jump (rms ${rms.toFixed(4)})`);
  await p.close();
}
await b.close(); process.exit(fails ? 1 : 0);
