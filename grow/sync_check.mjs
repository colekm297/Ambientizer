// Two devices on the test copy (5072): the phone's kept tune must reach the computer, and later changes flow both ways.
import { createRequire } from 'node:module';
const require = createRequire('/Users/colemonroe/Projects/satie-app/package.json');
const { chromium } = require('playwright');
const URL_ = 'http://127.0.0.1:5072/';
const b = await chromium.launch({ headless: true });
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const tune = { name: 'Close', notes: [{ i: 0, b: 0, l: 1 }, { i: 2, b: 1, l: 1 }, { i: 4, b: 2, l: 2 }] };
const comp = await b.newContext(), phone = await b.newContext();
const pc = await comp.newPage(); await pc.goto(URL_); await pc.waitForFunction(() => window.GrowTest); await pc.waitForTimeout(2000); await pc.evaluate(() => window.GrowTest.setS({ brightness: 1 })); await pc.waitForTimeout(1200);
// phone already has its old local state with a tune, never synced
const pp = await phone.newPage();
await pp.addInitScript((t) => { if (!localStorage.getItem('grow.seeded')) { localStorage.setItem('grow.seeded', '1'); localStorage.setItem('grow.current', JSON.stringify({ world: 'Folding City', tune: t, bpm: 56 })); localStorage.setItem('grow.takes', JSON.stringify([{ id: 1, label: 'Take 1', which: 'close', tunes: { close: t, polished: t } }, { id: 2, label: 'Take 2', which: 'close', tunes: { close: t, polished: t } }])); } }, tune);
await pp.goto(URL_); await pp.waitForFunction(() => window.GrowTest);
ok(!!(await pp.evaluate(() => window.GrowTest.getS().tune)), 'phone keeps its tune after first sync');
await pc.reload(); await pc.waitForFunction(() => window.GrowTest);
const ct = await pc.evaluate(() => window.GrowTest.getS().tune);
ok(ct && ct.notes.length === 3, 'computer gets the phone tune');
ok((await pc.evaluate(() => JSON.parse(localStorage.getItem('grow.takes') || '[]').length)) === 2, 'computer gets both kept takes');
await pc.waitForTimeout(2000); await pc.evaluate(() => window.GrowTest.setS({ bpm: 48 })); await pc.waitForTimeout(1200);
await pp.reload(); await pp.waitForFunction(() => window.GrowTest);
ok((await pp.evaluate(() => window.GrowTest.getS().bpm)) === 48, 'a change on the computer reaches the phone');
await b.close(); process.exit(fails ? 1 : 0);
