// Grow sync: settings, kit, kept tune and saved pieces live in one file on the Mac, so phone and computer match.
// Last change wins. A device that has never synced only seeds the Mac when the Mac has nothing better.
const KEYS = ['grow.current', 'grow.kit', 'grow.pieces', 'grow.takes'];
const API = 'api/grow/state';
const get = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const set = (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch {} };
const snap = () => Object.fromEntries(KEYS.map((k) => [k, get(k)]));
const hasTune = (d) => { try { return !!(JSON.parse((d && d['grow.current']) || 'null') || {}).tune; } catch { return false; } };
const localAt = () => +(get('grow.updatedAt') || 0);
const device = (() => { let d = get('grow.device'); if (!d) { d = Math.random().toString(36).slice(2); set('grow.device', d); } return d; })();
let ready = false; // changes made while the page builds itself are not edits
async function pull() { try { const r = await fetch(API, { cache: 'no-store' }); return r.ok ? await r.json() : null; } catch { return null; } }
async function send(at, extra = {}) {
  try { await fetch(API, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ updatedAt: at, device, data: snap() }, extra)) }); } catch {}
}
function apply(r) { KEYS.forEach((k) => set(k, r.data[k] ?? null)); set('grow.updatedAt', String(r.updatedAt)); }

export async function boot() {
  const r = await pull(); if (!r) return; // offline or old server: work locally as before
  const la = localAt();
  if (!r.data) { setTimeout(() => { ready = true; }, 1500); if (get('grow.current')) await send(la || 1, la ? {} : { seed: true }); if (!la) set('grow.updatedAt', '1'); return; }
  setTimeout(() => { ready = true; }, 1500);
  if (r.updatedAt > la || (r.updatedAt === la && r.device !== device)) {
    const mine = snap();
    apply(r);
    if (la <= 1) { // first sync on this device: keep its tune and takes if the shared copy lacks them
      let changed = false;
      if (hasTune(mine) && !hasTune(r.data)) { try { const cur = JSON.parse(get('grow.current') || '{}'); cur.tune = JSON.parse(mine['grow.current']).tune; set('grow.current', JSON.stringify(cur)); changed = true; } catch {} }
      const takes = (x) => { try { return JSON.parse(x || '[]'); } catch { return []; } };
      if (takes(mine['grow.takes']).length && !takes(r.data['grow.takes']).length) { set('grow.takes', mine['grow.takes']); changed = true; }
      if (takes(mine['grow.pieces']).length && !takes(r.data['grow.pieces']).length) { set('grow.pieces', mine['grow.pieces']); changed = true; }
      if (changed) { const at = Date.now(); set('grow.updatedAt', String(at)); await send(at); }
    }
  } else if (la > r.updatedAt) await send(la);
}
let timer = null;
export function touch() { // call after any saved change
  if (!ready) return;
  const at = Date.now(); set('grow.updatedAt', String(at));
  clearTimeout(timer); timer = setTimeout(() => send(at), 600);
}
export function watch(canReload) { // coming back to the tab: take newer changes from the other device
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible') return;
    const r = await pull();
    if (r && r.data && r.updatedAt > localAt() && canReload()) { apply(r); location.reload(); }
  });
}
