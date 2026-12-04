import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type GridMeta, type GridSpec, type Hazards } from './api';

/* ---------- NASA GIBS satellite layers (observations, not model output) ---------- */
export type SatId = 'off' | 'goesir' | 'goes' | 'imerg' | 'sst';
const GIBS = 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best';
export interface SatDef { id: SatId; label: string; step: number; latencyS: number; build(iso: string): string; maxzoom: number; fmt(iso: string): string }
const iso10 = (s: number, step: number) => new Date(Math.floor(s / step) * step * 1000).toISOString().replace('.000Z', 'Z');
export const SATS: SatDef[] = [
  { id: 'goesir', label: 'Clouds, infrared (GOES-East, day+night)', step: 600, latencyS: 90 * 60, maxzoom: 6,
    build: (t) => `${GIBS}/GOES-East_ABI_Band13_Clean_Infrared/default/${t}/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`, fmt: (t) => t },
  { id: 'goes', label: 'Clouds, true colour (GOES-East, dark at night)', step: 600, latencyS: 90 * 60, maxzoom: 7,
    build: (t) => `${GIBS}/GOES-East_ABI_GeoColor/default/${t}/GoogleMapsCompatible_Level7/{z}/{y}/{x}.png`, fmt: (t) => t },
  { id: 'imerg', label: 'Rain (NASA IMERG, observed)', step: 1800, latencyS: 26 * 3600, maxzoom: 6,
    build: (t) => `${GIBS}/IMERG_Precipitation_Rate/default/${t}/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`, fmt: (t) => t },
  { id: 'sst', label: 'Sea temp (MUR, observed, daily)', step: 86400, latencyS: 3 * 86400, maxzoom: 7,
    build: (t) => `${GIBS}/GHRSST_L4_MUR_Sea_Surface_Temperature/default/${t.slice(0, 10)}/GoogleMapsCompatible_Level7/{z}/{y}/{x}.png`, fmt: (t) => t.slice(0, 10) },
];
/** Tile URL for the selected time, clamped to the newest imagery that exists (satellites publish with a delay). */
export function satFor(id: SatId, tSec: number, nowSec: number) {
  const d = SATS.find((s) => s.id === id); if (!d) return null;
  const t = Math.min(tSec, nowSec - d.latencyS);
  const iso = iso10(t, d.step);
  return { url: d.build(iso), maxzoom: d.maxzoom, iso: d.fmt(iso), clamped: tSec > nowSec - d.latencyS, label: d.label };
}

/* ---------- Multi-model comparison at a point (forecast/model values, never measurements) ---------- */
const WIND = [['ecmwf_ifs025', 'ECMWF'], ['gfs_seamless', 'GFS'], ['icon_seamless', 'ICON']] as const;
const WAVE = [['ecmwf_wam025', 'ECMWF WAM'], ['ncep_gfswave025', 'GFS Wave'], ['meteofrance_wave', 'Météo-France']] as const;
interface Series { time: string[]; [k: string]: any }
const cache = new Map<string, Promise<{ w: Series | null; m: Series | null }>>();
function load(lat: number, lon: number) {
  const key = `${lat.toFixed(1)},${lon.toFixed(1)}`;
  let p = cache.get(key);
  if (!p) {
    const q = `latitude=${lat.toFixed(2)}&longitude=${lon.toFixed(2)}&timezone=GMT&past_days=3&forecast_days=7`;
    const j = (u: string) => fetch(u).then((r) => (r.ok ? r.json() : null)).then((x) => x?.hourly ?? null).catch(() => null);
    p = Promise.all([
      j(`https://api.open-meteo.com/v1/forecast?${q}&hourly=wind_speed_10m,wind_direction_10m&wind_speed_unit=kn&models=${WIND.map((m) => m[0]).join(',')}`),
      j(`https://marine-api.open-meteo.com/v1/marine?${q}&hourly=wave_height&models=${WAVE.map((m) => m[0]).join(',')}`),
    ]).then(([w, m]) => ({ w, m }));
    cache.set(key, p);
  }
  return p;
}
export function ModelCompare({ lat, lon, tSec }: { lat: number; lon: number; tSec: number }) {
  const [d, setD] = useState<{ w: Series | null; m: Series | null } | null>(null);
  useEffect(() => { let on = true; setD(null); load(lat, lon).then((x) => on && setD(x)); return () => { on = false; }; }, [lat.toFixed(1), lon.toFixed(1)]); // eslint-disable-line
  if (!d) return <div className="cmp-note">Loading model comparison…</div>;
  const hour = new Date(Math.round(tSec / 3600) * 3600 * 1000).toISOString().slice(0, 13) + ':00';
  const at = (s: Series | null, k: string) => { if (!s) return null; const i = s.time.indexOf(hour); const v = i >= 0 ? s[k]?.[i] : null; return v == null ? null : Number(v); };
  const rows = [
    ...WIND.map(([id, nm]) => ({ nm, a: at(d.w, `wind_speed_10m_${id}`), b: at(d.w, `wind_direction_10m_${id}`), kind: 'w' })),
    ...WAVE.map(([id, nm]) => ({ nm, a: at(d.m, `wave_height_${id}`), b: null as number | null, kind: 'm' })),
  ];
  const spread = (k: string) => { const v = rows.filter((r) => r.kind === k && r.a != null).map((r) => r.a as number); return v.length > 1 ? [Math.min(...v), Math.max(...v)] : null; };
  const sw = spread('w'), sm = spread('m');
  if (rows.every((r) => r.a == null)) return <div className="cmp-note">No model data for this time (available about 3 days back to 7 days ahead).</div>;
  return (
    <div className="cmp">
      <table><tbody>
        {rows.map((r) => (
          <tr key={r.kind + r.nm}><td>{r.nm}</td><td>{r.a == null ? '–' : r.kind === 'w' ? `${r.a.toFixed(0)} kn${r.b != null ? ` ${Math.round(r.b)}°` : ''}` : `${r.a.toFixed(1)} m`}</td></tr>
        ))}
      </tbody></table>
      <div className="cmp-note">
        {sw && <>Wind spread {sw[0].toFixed(0)}–{sw[1].toFixed(0)} kn. </>}{sm && <>Wave spread {sm[0].toFixed(1)}–{sm[1].toFixed(1)} m. </>}
        Different forecast models at Hummingbird's position; a wide spread means low confidence. Model output, not measured.
      </div>
    </div>
  );
}

/* ---------- Warnings (NHC storms, NGA navigational warnings), fetched server-side ---------- */
export function HazardsPanel() {
  const [h, setH] = useState<Hazards | null | 'err'>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => { api.hazards().then(setH).catch(() => setH('err')); }, []);
  if (h === null) return <div className="cmp-note">Loading warnings…</div>;
  if (h === 'err') return <div className="cmp-note warn">Warnings feed unavailable. Not an all-clear.</div>;
  const near = h.warnings;
  return (
    <div className="haz">
      <div className="haz-row"><b>Storms (NHC)</b> {h.sources.nhc === 'ok' ? (h.storms.length ? h.storms.map((s) => `${s.classification} ${s.name}${s.wind_kn ? ` ${s.wind_kn} kn` : ''}`).join(', ') : 'none active in the Atlantic') : <span className="warn">feed unavailable (not an all-clear)</span>}</div>
      <div className="haz-row"><b>Nav warnings (NGA)</b> {h.sources.nga === 'ok'
        ? <>{near.length} near the route <button className="lnk" onClick={() => setOpen(!open)}>{open ? 'hide' : 'show'}</button></>
        : <span className="warn">feed unavailable (not an all-clear). <a href="https://msi.nga.mil/NavWarnings" target="_blank" rel="noreferrer">Check NGA directly</a></span>}</div>
      {open && near.map((w) => <div key={w.id} className="haz-w"><b>{w.id}</b> {w.text}</div>)}
      <div className="cmp-note">{h.fetchedUtc ? `Fetched ${new Date(h.fetchedUtc).toLocaleString()}. ` : ''}Informational only; for navigation use official channels.</div>
    </div>
  );
}

/** Like satFor, but checks that the newest tile really exists and steps back until it does (publication delay varies). */
const exists = new Map<string, Promise<boolean>>();
const probe = (url: string) => {
  let p = exists.get(url);
  if (!p) { p = new Promise<boolean>((r) => { const i = new Image(); i.onload = () => r(true); i.onerror = () => r(false); i.src = url.replace('{z}', '3').replace('{y}', '3').replace('{x}', '2'); }); exists.set(url, p); }
  return p;
};
export function useSat(id: SatId, tSec: number, nowSec: number) {
  const base = id === 'off' ? null : satFor(id, tSec, nowSec);
  const d = SATS.find((x) => x.id === id);
  const [res, setRes] = useState<ReturnType<typeof satFor> | null>(null);
  const key = base ? `${id}|${base.iso}` : 'off';
  useEffect(() => {
    let on = true;
    if (!base || !d) { setRes(null); return; }
    if (!base.clamped) { setRes(base); return; } // past imagery exists: no probe round-trip (keeps playback snappy)
    (async () => {
      let t = Math.min(tSec, nowSec - d.latencyS);
      for (let k = 0; k < 14; k++, t -= d.step) {
        const iso = iso10(t, d.step); const url = d.build(iso);
        if (await probe(url)) { if (on) setRes({ url, maxzoom: d.maxzoom, iso: d.fmt(iso), clamped: tSec > nowSec - d.latencyS || k > 0, label: d.label }); return; }
      }
      if (on) setRes(null);
    })();
    return () => { on = false; };
  }, [key]); // eslint-disable-line
  return res;
}

/* ---------- Stored copies of the satellite imagery, hosted with the site (see src/sat.ts) ---------- */
interface SatIdx { bbox: { west: number; south: number; east: number; north: number }; layers: Record<string, { label: string; ext: string; stepS: number; frames: string[]; bbox?: SatIdx['bbox'] }> }
/** Stored layers to try per satellite option, best first: desktop gets the wide-area pictures, phones the sharper race-corridor ones. */
const wide = () => true; // phones use the same wide pictures as the desktop (they just take longer to load)
const chain = (id: SatId): string[] => ({
  goesir: wide() ? ['ir4', 'ir3'] : ['ir3'], goes: ['gc2'],
  imerg: wide() ? ['imerg2', 'imerg'] : ['imerg'], sst: wide() ? ['sst3', 'sst2', 'sst'] : ['sst2', 'sst'], off: [],
} as Record<SatId, string[]>)[id];
const STORED = { goesir: 1, goes: 1, imerg: 1, sst: 1 } as Partial<Record<SatId, 1>>;
/** First layer in the chain that already has nearly as many pictures as the best one (so a half-built wide layer never leaves gaps). */
const layerFor = (id: SatId, idx: SatIdx | null) => {
  const c = chain(id); if (!idx) return c[0];
  const n = (l: string) => idx.layers[l]?.frames.length ?? 0, best = Math.max(0, ...c.map(n));
  return c.find((l) => n(l) > 0 && n(l) >= 0.8 * best) ?? c[0];
};
let idxP: Promise<SatIdx | null> | null = null;
/* Copies that don't build their own satellite frames (e.g. the Mac/tunnel one) borrow the hosted site's stored frames. */
const PAGES = 'https://olliechater.github.io/atlantic-tracker/';
let satBase = '';
const tryIdx = (base: string): Promise<SatIdx | null> => fetch(new URL('data/sat/index.json', base).href).then((r) => (r.ok ? r.json() : null)).then((x: SatIdx | null) => (x && Object.values(x.layers ?? {}).some((l) => l.frames?.length) ? x : null)).catch(() => null);
const loadIdx = () => (idxP ??= tryIdx(document.baseURI).then(async (x) => { if (x) return x; const y = await tryIdx(PAGES); if (y) satBase = PAGES; return y; }));
const keySec = (k: string) => Date.parse(k.length === 10 ? `${k}T00:00:00Z` : k.replace(/T(\d\d)-(\d\d)-(\d\d)Z/, 'T$1:$2:$3Z')) / 1000;
export interface SatView { url: string; maxzoom: number; iso: string; clamped: boolean; label: string; kind?: 'image'; bbox?: SatIdx['bbox']; ahead?: string[] }
/** Stored hosted frame for the time if the site has one for this layer; otherwise the live NASA tiles. */
export function useSatAny(id: SatId, tSec: number, nowSec: number): SatView | null {
  const [idx, setIdx] = useState<SatIdx | null>(null);
  useEffect(() => { let on = true; loadIdx().then((x) => on && setIdx(x)); return () => { on = false; }; }, []);
  const sid = layerFor(id, idx), L = sid && idx?.layers[sid];
  const stored = !!(L && L.frames.length);
  const live = useSat(stored ? 'off' : id, tSec, nowSec);
  if (!stored || !L || !sid || !idx) return live;
  let lo = 0, hi = L.frames.length - 1, at = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (keySec(L.frames[mid]) <= tSec) { at = mid; lo = mid + 1; } else hi = mid - 1; }
  if (at < 0) return null; // before the first stored picture
  const u = (k: string) => `${satBase}data/sat/${sid}/${k}.${L.ext}`; const k = L.frames[at];
  return { url: u(k), maxzoom: 0, kind: 'image', bbox: L.bbox ?? idx.bbox, label: L.label, iso: k.length === 10 ? k : new Date(keySec(k) * 1000).toISOString().replace('.000Z', 'Z'),
    clamped: tSec - keySec(k) > 1.5 * L.stepS, ahead: L.frames.slice(at + 1, at + 25).map(u) };
}

/** Download every stored frame of the layer into the browser cache (bytes only, no decoding, so memory stays flat). */
export function useSatPreload(id: SatId, enabled: boolean) {
  const [st, setSt] = useState({ done: 0, total: 0, finished: false });
  useEffect(() => {
    if (!enabled || !STORED[id]) { setSt({ done: 0, total: 0, finished: true }); return; }
    let on = true;
    (async () => {
      const idx = await loadIdx(); const sid = layerFor(id, idx); const L = idx && sid && idx.layers[sid];
      if (!L || !L.frames.length) { on && setSt({ done: 0, total: 0, finished: true }); return; }
      const urls = [...L.frames].reverse().map((k) => `${satBase}data/sat/${sid}/${k}.${L.ext}`); // newest first
      let done = 0, i = 0; on && setSt({ done: 0, total: urls.length, finished: false });
      const worker = async () => {
        while (on && i < urls.length) {
          const u = urls[i++];
          try { const r = await fetch(u, { cache: 'force-cache' }); await r.arrayBuffer(); } catch { /* a missed frame just loads on demand */ }
          done++; if (on && (done % 3 === 0 || done === urls.length)) setSt({ done, total: urls.length, finished: done === urls.length });
        }
      };
      await Promise.all(Array.from({ length: 6 }, worker));
      on && setSt({ done: urls.length, total: urls.length, finished: true });
    })();
    return () => { on = false; };
  }, [id, enabled]);
  return st;
}


/**
 * Finer (0.5 degree) NOAA rain map for one hour, or null (then the 2 degree grid is used).
 * Keeps the previous hour on screen while the next one loads and warms the hours ahead while playing.
 */
export function useFineRain(meta: GridMeta | null, hour: string, enabled: boolean, _ahead = 0, _dir: 1 | -1 = 1) {
  const cache = useRef(new Map<string, Uint16Array | null>()); // raw integers (0.05 mm/h each): 0.7 MB an hour
  const [cur, setCur] = useState<{ hour: string; values: Float32Array } | null>(null);
  const fine = meta?.fine ?? null;
  const key = fine ? fine.hours.length + ':' + fine.hours[fine.hours.length - 1] : '';
  useEffect(() => { cache.current = new Map(); }, [key]);
  const load = useCallback(async (h: string): Promise<Uint16Array | null> => {
    const c = cache.current; if (c.has(h)) return c.get(h)!;
    try {
      const r = await api.rainFine(h);
      const v = new Uint16Array(fine!.nlat * fine!.nlon); // run-length coded: a negative number -n is n zeros
      let k = 0; for (const x of r.v as number[]) { if (x == null || x < 0) k += x == null ? 1 : -x; else v[k++] = x; }
      c.set(h, v);
      if (c.size > 80) { // keep the hours nearest the playhead
        const hrs = fine!.hours, at = hrs.indexOf(h); let far = '', fd = -1;
        for (const k2 of c.keys()) { const d = Math.abs(hrs.indexOf(k2) - at); if (d > fd) { fd = d; far = k2; } }
        c.delete(far);
      }
      return v;
    } catch { c.set(h, null); return null; }
  }, [fine]);
  useEffect(() => {
    if (!enabled || !fine || !fine.hours.includes(hour)) { setCur(null); return; } // (an hour that is merely loading keeps the previous picture: see the return below)
    let cancelled = false;
    (async () => {
      const raw = await load(hour);
      if (cancelled) return;
      if (raw) { const f = new Float32Array(raw.length); for (let i = 0; i < raw.length; i++) f[i] = raw[i] * fine.unit; setCur({ hour, values: f }); }
      // warm the cache outwards from the playhead (now first, then one hour later, one earlier, ...) so replay never waits
      const hrs = fine.hours, at = hrs.indexOf(hour);
      const order: string[] = [];
      for (let d = 1; d < hrs.length; d++) { if (at + d < hrs.length) order.push(hrs[at + d]); if (at - d >= 0) order.push(hrs[at - d]); }
      for (let i = 0; i < Math.min(order.length, 70) && !cancelled; i += 6) await Promise.all(order.slice(i, i + 6).map(load));
    })();
    return () => { cancelled = true; };
  }, [enabled, hour, key, load]); // eslint-disable-line
  // While the sharp picture for this hour is still loading, keep showing the nearest one already loaded (within 3 h) or nothing,
  // never the coarse 2 degree blocks: they are only used for hours that have no sharp rain at all.
  if (!(enabled && fine && fine.hours.includes(hour))) return null;
  const near = cur && Math.abs(fine.hours.indexOf(cur.hour) - fine.hours.indexOf(hour)) <= 3 ? cur : null;
  return { grid: fine as GridSpec, values: (near ? near.values : null) as unknown as (number | null)[] };
}
