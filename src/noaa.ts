import type { DatabaseSync } from 'node:sqlite';

/**
 * Second gridded-weather source: NOAA's GFS model (and GFS-Wave) read from NOMADS' OPeNDAP ASCII service.
 * No API key and no rate limit worth worrying about, so the grid can be much bigger than the Open-Meteo one.
 * Like the Open-Meteo grid this is MODEL FORECAST output (the latest run that covers each hour), never measured.
 * Stored in its own table and exported under data/noaa/ so the app can switch source.
 * Not provided by GFS: ocean currents and precipitation probability (those layers show as unavailable).
 */
export const NOAA_GRID = { latMin: -10, latMax: 66, lonMin: -100, lonMax: 26, step: 2 };
export const NOAA_NLAT = Math.round((NOAA_GRID.latMax - NOAA_GRID.latMin) / NOAA_GRID.step) + 1;
export const NOAA_NLON = Math.round((NOAA_GRID.lonMax - NOAA_GRID.lonMin) / NOAA_GRID.step) + 1;
export const NOAA_NPTS = NOAA_NLAT * NOAA_NLON;
const KN = 1.943844; // m/s -> knots
const HOURS = 120;   // forecast hours per run (hourly)
const BASE = 'https://nomads.ncep.noaa.gov/dods';

export function initNoaaTables(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS grid_noaa (
    var TEXT NOT NULL, hour_utc TEXT NOT NULL, run_utc TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (var, hour_utc));
  CREATE TABLE IF NOT EXISTS grid_noaa_log (id INTEGER PRIMARY KEY, ran_utc TEXT NOT NULL, status TEXT NOT NULL, detail TEXT);`);
}

export const NOAA_VARS = [
  'wind_speed_kn', 'wind_dir_deg', 'wind_gust_kn', 'pressure_hpa', 'air_temp_c', 'cloud_pct', 'precip_mm', 'cape_jkg',
  'wave_height_m', 'wave_dir_deg', 'wave_period_s', 'swell_height_m', 'swell_dir_deg', 'swell_period_s', 'sst_c',
];

export type TextFetcher = (url: string) => Promise<{ status: number; text: () => Promise<string> }>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Parse an OPeNDAP .ascii answer: `name, [a][b][c]` headers followed by `[i][j], v, v, ...` rows; 1-D axes as plain lists. */
export function parseAscii(text: string) {
  const arrays: Record<string, { dims: number[]; rows: Map<string, number[]> }> = {};
  const axes: Record<string, number[]> = {};
  let cur: string | null = null, curAxis: string | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const h = /^([A-Za-z0-9_]+),\s*((?:\[\d+\])+)\s*$/.exec(line);
    if (h) {
      const dims = [...h[2].matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
      if (dims.length >= 2) { cur = h[1]; curAxis = null; arrays[cur] = { dims, rows: new Map() }; }
      else { cur = null; curAxis = h[1]; axes[curAxis] = []; }
      continue;
    }
    const r = /^((?:\[\d+\])+),\s*(.*)$/.exec(line);
    if (r && cur) {
      const key = [...r[1].matchAll(/\[(\d+)\]/g)].map((m) => m[1]).join(',');
      arrays[cur].rows.set(key, r[2].split(',').map((x) => { const v = Number(x); return Number.isFinite(v) && Math.abs(v) < 1e19 ? v : NaN; }));
      continue;
    }
    if (curAxis && /^[-+0-9.eE, ]+$/.test(line)) axes[curAxis].push(...line.split(',').map((x) => Number(x)).filter((x) => !Number.isNaN(x)));
  }
  return { arrays, axes };
}

/** Index runs [start, stride, end] covering the wanted target indices (which are `stride` apart) in order. */
export function runs(idx: number[], stride: number): [number, number][] {
  const out: [number, number][] = [];
  for (const i of idx) {
    const last = out[out.length - 1];
    if (last && i === last[1] + stride) last[1] = i; else out.push([i, i]);
  }
  return out;
}

const cycleStr = (d: Date) => ({ day: d.toISOString().slice(0, 10).replace(/-/g, ''), hh: String(d.getUTCHours()).padStart(2, '0') });
export const cycles = (nowMs: number, n = 3) => {
  const base = Math.floor((nowMs - 4.5 * 3600_000) / (6 * 3600_000)) * 6 * 3600_000; // a run is usually on NOMADS ~4 h after its cycle time
  return Array.from({ length: n }, (_, i) => new Date(base - i * 6 * 3600_000));
};

/** One OPeNDAP dataset (GFS atmosphere or GFS-Wave): which axis indices cover the 2-degree output grid. */
async function plan(f: TextFetcher, dsUrl: string) {
  const get = async (q: string) => { const r = await f(`${dsUrl}.ascii?${q}`); if (r.status !== 200) throw new Error(`HTTP ${r.status} ${q}`); return parseAscii(await r.text()); };
  const lat = (await get('lat')).axes.lat, lon = (await get('lon')).axes.lon;
  if (!lat?.length || !lon?.length) throw new Error('no lat/lon axis');
  const dlat = Math.abs(lat[1] - lat[0]), dlon = Math.abs(lon[1] - lon[0]);
  const sLat = Math.max(1, Math.round(NOAA_GRID.step / dlat)), sLon = Math.max(1, Math.round(NOAA_GRID.step / dlon));
  const nearest = (axis: number[], v: number, wrap360: boolean) => {
    let best = 0, bd = Infinity;
    for (let i = 0; i < axis.length; i++) { let d = Math.abs(axis[i] - v); if (wrap360) d = Math.min(d, 360 - d); if (d < bd) { bd = d; best = i; } }
    return best;
  };
  const wrap = lon[lon.length - 1] > 180;
  const latIdx: number[] = [], lonIdx: number[] = [];
  for (let i = 0; i < NOAA_NLAT; i++) latIdx.push(nearest(lat, NOAA_GRID.latMin + i * NOAA_GRID.step, false));
  for (let j = 0; j < NOAA_NLON; j++) lonIdx.push(nearest(lon, wrap ? (NOAA_GRID.lonMin + j * NOAA_GRID.step + 360) % 360 : NOAA_GRID.lonMin + j * NOAA_GRID.step, wrap));
  return { latIdx, lonIdx, sLat, sLon };
}

type Field = Float64Array; // [hour][NPTS] flattened, NaN = missing

/** Fetch one variable over [0..HOURS] and the output grid. Returns null when the dataset has no such variable. */
async function fetchVar(f: TextFetcher, dsUrl: string, p: Awaited<ReturnType<typeof plan>>, name: string): Promise<Field | null> {
  const out: Field = new Float64Array((HOURS + 1) * NOAA_NPTS).fill(NaN);
  const latRuns = runs(p.latIdx, p.sLat), lonRuns = runs(p.lonIdx, p.sLon);
  // output row/col of each index in a run
  for (const [la0, la1] of latRuns) for (const [lo0, lo1] of lonRuns) {
    const q = `${name}[0:${HOURS}][${la0}:${p.sLat}:${la1}][${lo0}:${p.sLon}:${lo1}]`;
    const r = await f(`${dsUrl}.ascii?${q}`);
    if (r.status === 404 || r.status === 400) return null;
    if (r.status !== 200) throw new Error(`HTTP ${r.status} ${name}`);
    const txt = await r.text();
    const arr = parseAscii(txt).arrays[name];
    if (!arr) return null;
    for (const [key, vals] of arr.rows) {
      const [t, li] = key.split(',').map(Number);
      const latIndex = la0 + li * p.sLat;
      const i = p.latIdx.indexOf(latIndex); if (i < 0) continue;
      vals.forEach((v, k) => {
        const j = p.lonIdx.indexOf(lo0 + k * p.sLon); if (j < 0) return;
        out[t * NOAA_NPTS + i * NOAA_NLON + j] = v;
      });
    }
  }
  return out;
}

const rnd = (v: number, d: number) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);

/** Download the newest available GFS (+wave) cycle and store the hours it covers. */
export async function refreshNoaa(db: DatabaseSync, f: TextFetcher = fetch as any, opts: { nowMs?: number; pauseMs?: number } = {}) {
  initNoaaTables(db);
  const log = db.prepare(`INSERT INTO grid_noaa_log (ran_utc, status, detail) VALUES (?,?,?)`);
  const problems: string[] = [];
  for (const cyc of cycles(opts.nowMs ?? Date.now())) {
    const { day, hh } = cycleStr(cyc);
    const atm = `${BASE}/gfs_0p25_1hr/gfs${day}/gfs_0p25_1hr_${hh}z`;
    const wav = `${BASE}/wave/gfswave/${day}/gfswave.global.0p25_${hh}z`;
    try {
      const pa = await plan(f, atm);
      const get = async (name: string) => { const x = await fetchVar(f, atm, pa, name); await sleep(opts.pauseMs ?? 300); return x; };
      const u = await get('ugrd10m'), v = await get('vgrd10m');
      if (!u || !v) throw new Error('no wind in this cycle');
      const opt = async (name: string) => { try { return await get(name); } catch (e: any) { problems.push(`${name}: ${e?.message ?? e}`); return null; } }; // one failing variable must not sink the rest
      const gust = await opt('gustsfc'), prmsl = await opt('prmslmsl'), t2 = await opt('tmp2m'), cloud = await opt('tcdcclm');
      const prate = await opt('pratesfc'), cape = await opt('capesfc'), tsfc = await opt('tmpsfc');
      let w: Record<string, Field | null> = {};
      try {
        const pw = await plan(f, wav);
        const gw = async (name: string) => { try { const x = await fetchVar(f, wav, pw, name); await sleep(opts.pauseMs ?? 300); return x; } catch (e: any) { problems.push(`${name}: ${e?.message ?? e}`); return null; } };
        w = { hs: await gw('htsgwsfc'), tp: await gw('perpwsfc'), dp: await gw('dirpwsfc'), sh: await gw('swell_1'), sp: await gw('swper_1'), sd: await gw('swdir_1') };
      } catch (e: any) { problems.push(`waves ${day}/${hh}z: ${e?.message ?? e}`); }

      const runIso = cyc.toISOString();
      const upsert = db.prepare(`INSERT OR REPLACE INTO grid_noaa VALUES (?,?,?,?)`);
      let hours = 0;
      db.exec('BEGIN');
      try {
        for (let t = 0; t <= HOURS; t++) {
          const o = t * NOAA_NPTS, hour = new Date(cyc.getTime() + t * 3600_000).toISOString().slice(0, 13) + ':00';
          const col = (fn: (k: number) => number | null) => Array.from({ length: NOAA_NPTS }, (_, k) => fn(o + k));
          const put = (name: string, data: (number | null)[]) => { if (data.some((x) => x !== null)) upsert.run(name, hour, runIso, JSON.stringify(data)); };
          put('wind_speed_kn', col((k) => rnd(Math.hypot(u[k], v[k]) * KN, 1)));
          put('wind_dir_deg', col((k) => (Number.isFinite(u[k]) ? Math.round(((Math.atan2(-u[k], -v[k]) * 180) / Math.PI + 360) % 360) : null)));
          if (gust) put('wind_gust_kn', col((k) => rnd(gust[k] * KN, 1)));
          if (prmsl) put('pressure_hpa', col((k) => rnd(prmsl[k] / 100, 1)));
          if (t2) put('air_temp_c', col((k) => rnd(t2[k] - 273.15, 1)));
          if (cloud) put('cloud_pct', col((k) => rnd(cloud[k], 0)));
          if (prate) put('precip_mm', col((k) => rnd(prate[k] * 3600, 2))); // kg/m2/s -> mm in an hour
          if (cape) put('cape_jkg', col((k) => rnd(cape[k], 0)));
          if (w.hs) put('wave_height_m', col((k) => rnd(w.hs![k], 2)));
          if (w.dp) put('wave_dir_deg', col((k) => rnd(w.dp![k], 0)));
          if (w.tp) put('wave_period_s', col((k) => rnd(w.tp![k], 1)));
          if (w.sh) put('swell_height_m', col((k) => rnd(w.sh![k], 2)));
          if (w.sd) put('swell_dir_deg', col((k) => rnd(w.sd![k], 0)));
          if (w.sp) put('swell_period_s', col((k) => rnd(w.sp![k], 1)));
          if (tsfc && w.hs) put('sst_c', col((k) => (Number.isFinite(w.hs![k]) ? rnd(tsfc[k] - 273.15, 1) : null))); // sea only: where the wave model has water
          hours++;
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      log.run(runIso, problems.length ? 'partial' : 'ok', problems.join(' | ') || `${hours} hours from GFS ${day}/${hh}z`);
      return { hours, run: runIso, problems };
    } catch (e: any) {
      problems.push(`GFS ${day}/${hh}z: ${e?.message ?? e}`);
    }
  }
  log.run(new Date().toISOString(), 'error', problems.join(' | '));
  return { hours: 0, run: null as string | null, problems };
}

export function noaaMeta(db: DatabaseSync) {
  initNoaaTables(db);
  const hours = (db.prepare(`SELECT DISTINCT hour_utc h FROM grid_noaa ORDER BY h`).all() as any[]).map((r) => r.h);
  const vars = (db.prepare(`SELECT DISTINCT var v FROM grid_noaa`).all() as any[]).map((r) => r.v);
  const run = db.prepare(`SELECT MAX(run_utc) r FROM grid_noaa`).get() as any;
  return { grid: { ...NOAA_GRID, nlat: NOAA_NLAT, nlon: NOAA_NLON }, hours, vars, latestRunUtc: run?.r ?? null };
}

export function getNoaaGrid(db: DatabaseSync, vars: string[], hourIso: string) {
  initNoaaTables(db);
  const hour = new Date(hourIso).toISOString().slice(0, 13) + ':00';
  const q = db.prepare(`SELECT data, run_utc FROM grid_noaa WHERE var=? AND hour_utc=?`);
  const out: Record<string, (number | null)[] | null> = {};
  let run: string | null = null;
  for (const v of vars) {
    if (!NOAA_VARS.includes(v)) continue;
    const r = q.get(v, hour) as any;
    out[v] = r ? JSON.parse(r.data) : null;
    if (r && (!run || r.run_utc > run)) run = r.run_utc;
  }
  return { hour, runUtc: run, data: out };
}
