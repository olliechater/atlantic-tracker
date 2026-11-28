/**
 * Stored satellite imagery (NASA GIBS), so the hosted site serves its own copies:
 * fast, preloadable, same-origin (no CORS problems on phones) and safe if NASA changes or goes away.
 * One stitched picture per hour for the Atlantic box, fetched with a single WMS request each.
 * These are satellite OBSERVATIONS; they are never mixed up with the model weather layers.
 */
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const BOX = { west: -84, south: 0, east: 0, north: 50 };
const W = 1100, H = 758;
// Web-mercator metres for the box above.
const MERC = { x0: -9350837, y0: 0, x1: 0, y1: 6446276 };

export interface SatLayerDef { id: string; wms: string; label: string; ext: 'jpg' | 'png'; stepS: number; latencyS: number; transparent: boolean; minBytes: number }
export const SAT_LAYERS: SatLayerDef[] = [
  { id: 'ir', wms: 'GOES-East_ABI_Band13_Clean_Infrared', label: 'Clouds, infrared (GOES-East)', ext: 'jpg', stepS: 3600, latencyS: 2 * 3600, transparent: false, minBytes: 20000 },
  { id: 'imerg', wms: 'IMERG_Precipitation_Rate', label: 'Rain (NASA IMERG)', ext: 'png', stepS: 3600, latencyS: 26 * 3600, transparent: true, minBytes: 6000 },
  { id: 'sst', wms: 'GHRSST_L4_MUR_Sea_Surface_Temperature', label: 'Sea temperature (MUR)', ext: 'png', stepS: 86400, latencyS: 3 * 86400, transparent: true, minBytes: 20000 },
];

export interface SatIndex {
  updatedUtc: string; bbox: typeof BOX;
  layers: Record<string, { label: string; ext: string; stepS: number; frames: string[] }>;
  missing: Record<string, string[]>;
}
/** Frame key for a time: hourly "2026-11-28T08-00-00Z", daily "2026-11-25". */
export const frameKey = (sec: number, stepS: number) => {
  const iso = new Date(Math.floor(sec / stepS) * stepS * 1000).toISOString().replace('.000Z', 'Z');
  return stepS >= 86400 ? iso.slice(0, 10) : iso.replace(/:/g, '-');
};
export const keyToWmsTime = (key: string) => (key.length === 10 ? key : key.replace(/T(\d\d)-(\d\d)-(\d\d)Z/, 'T$1:$2:$3Z'));
export function planKeys(def: SatLayerDef, fromSec: number, toSec: number): string[] {
  const out: string[] = [];
  for (let t = Math.ceil(fromSec / def.stepS) * def.stepS; t <= toSec; t += def.stepS) out.push(frameKey(t, def.stepS));
  return out;
}
export const wmsUrl = (def: SatLayerDef, key: string) =>
  `https://gibs.earthdata.nasa.gov/wms/epsg3857/best/wms.cgi?SERVICE=WMS&REQUEST=GetMap&VERSION=1.1.1&LAYERS=${def.wms}&STYLES=&SRS=EPSG:3857` +
  `&BBOX=${MERC.x0},${MERC.y0},${MERC.x1},${MERC.y1}&WIDTH=${W}&HEIGHT=${H}&FORMAT=${def.ext === 'jpg' ? 'image/jpeg' : 'image/png'}&TRANSPARENT=${def.transparent ? 'TRUE' : 'FALSE'}&TIME=${keyToWmsTime(key)}`;

type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer> }>;
const defaultFetch: Fetcher = (u) => fetch(u, { signal: AbortSignal.timeout(60000), headers: { 'User-Agent': 'personal-race-tracker/0.1 (single user)' } }) as any;

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  const q = [...items];
  await Promise.all(Array.from({ length: n }, async () => { for (let x = q.shift(); x !== undefined; x = q.shift()) await fn(x); }));
}

/** Download previously published frames (so each build keeps the whole archive). Failures are simply re-fetched from NASA. */
export async function restoreSat(siteUrl: string, dataDir: string, f: Fetcher = defaultFetch): Promise<SatIndex | null> {
  if (!siteUrl) return null;
  let idx: SatIndex;
  try { const r = await fetch(`${siteUrl}/data/sat/index.json?t=${Date.now()}`); if (!r.ok) return null; idx = await r.json(); } catch { return null; }
  const jobs: [string, string][] = [];
  for (const [id, l] of Object.entries(idx.layers)) for (const k of l.frames) jobs.push([id, k]);
  let ok = 0; const keep: Record<string, Set<string>> = {};
  await pool(jobs, 8, async ([id, k]) => {
    const ext = idx.layers[id].ext; const rel = path.join(dataDir, 'sat', id, `${k}.${ext}`);
    try {
      const r = await f(`${siteUrl}/data/sat/${id}/${k}.${ext}`);
      if (!r.ok) return;
      mkdirSync(path.dirname(rel), { recursive: true }); writeFileSync(rel, Buffer.from(await r.arrayBuffer()));
      (keep[id] ??= new Set()).add(k); ok++;
    } catch { /* will be re-fetched */ }
  });
  for (const id of Object.keys(idx.layers)) idx.layers[id].frames = [...(keep[id] ?? [])];
  console.log(`restored ${ok}/${jobs.length} satellite frames`);
  return idx;
}

export async function updateSat(opts: {
  dataDir: string; prev: SatIndex | null; fromSec: number; endSec: number; nowSec?: number; maxNew?: number; budgetMs?: number; fetcher?: Fetcher; skipFetch?: boolean;
}): Promise<SatIndex> {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000), f = opts.fetcher ?? defaultFetch, t0 = Date.now();
  const idx: SatIndex = { updatedUtc: new Date().toISOString(), bbox: BOX, layers: {}, missing: { ...(opts.prev?.missing ?? {}) } };
  let budget = opts.maxNew ?? 700;
  for (const def of SAT_LAYERS) {
    const have = new Set(opts.prev?.layers[def.id]?.frames ?? []); const miss = new Set(idx.missing[def.id] ?? []);
    const want = opts.skipFetch ? [] : planKeys(def, opts.fromSec, Math.min(nowSec - def.latencyS, opts.endSec)).filter((k) => !have.has(k) && !miss.has(k)).reverse(); // newest first
    const todo = want.slice(0, Math.max(0, budget)); budget -= todo.length;
    let got = 0, bad = 0;
    await pool(todo, 4, async (k) => {
      if (Date.now() - t0 > (opts.budgetMs ?? 20 * 60_000)) return;
      for (let a = 0; a < 3; a++) {
        try {
          const r = await f(wmsUrl(def, k)); const buf = Buffer.from(await r.arrayBuffer());
          if (!r.ok) { await new Promise((s) => setTimeout(s, 1500 * (a + 1))); continue; }
          if (buf.length < def.minBytes) { // GIBS answers a blank picture when it has nothing for that time
            if (nowSec - Date.parse(keyToWmsTime(k).length === 10 ? k + 'T00:00:00Z' : keyToWmsTime(k)) / 1000 > def.latencyS + 12 * 3600) (miss.add(k), bad++);
            return;
          }
          const rel = path.join(opts.dataDir, 'sat', def.id, `${k}.${def.ext}`); mkdirSync(path.dirname(rel), { recursive: true }); writeFileSync(rel, buf);
          have.add(k); got++; return;
        } catch { await new Promise((s) => setTimeout(s, 1500 * (a + 1))); }
      }
    });
    idx.missing[def.id] = [...miss];
    idx.layers[def.id] = { label: def.label, ext: def.ext, stepS: def.stepS, frames: [...have].sort() };
    console.log(`satellite ${def.id}: +${got} new, ${bad} blank/missing, ${have.size} stored`);
  }
  return idx;
}

export function writeSatIndex(dataDir: string, idx: SatIndex) {
  mkdirSync(path.join(dataDir, 'sat'), { recursive: true });
  writeFileSync(path.join(dataDir, 'sat', 'index.json'), JSON.stringify(idx));
}
