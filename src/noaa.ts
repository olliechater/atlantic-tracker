import type { DatabaseSync } from 'node:sqlite';

/**
 * Second gridded-weather source: NOAA's GFS model (and GFS-Wave), downloaded as small GRIB2 regional subsets from NOMADS
 * and decoded by tools/grib2grid.py (Python eccodes). No API key and no daily call budget, so the grid can be much
 * bigger than the Open-Meteo one.
 * Like the Open-Meteo grid this is MODEL FORECAST output (the latest run that covers each hour), never measured.
 * Stored in its own table and exported under data/noaa/ so the app can switch source.
 * Not provided by GFS: ocean currents and precipitation probability (those layers show as unavailable).
 */
export const NOAA_GRID = { latMin: -36, latMax: 76, lonMin: -130, lonMax: 60, step: 2 };
export const NOAA_NLAT = Math.round((NOAA_GRID.latMax - NOAA_GRID.latMin) / NOAA_GRID.step) + 1;
export const NOAA_NLON = Math.round((NOAA_GRID.lonMax - NOAA_GRID.lonMin) / NOAA_GRID.step) + 1;
export const NOAA_NPTS = NOAA_NLAT * NOAA_NLON;
const KN = 1.943844; // m/s -> knots
const HOURS = 120;   // forecast hours per run (hourly)

export function initNoaaTables(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS grid_noaa (
    var TEXT NOT NULL, hour_utc TEXT NOT NULL, run_utc TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (var, hour_utc));
  CREATE TABLE IF NOT EXISTS grid_noaa_log (id INTEGER PRIMARY KEY, ran_utc TEXT NOT NULL, status TEXT NOT NULL, detail TEXT);`);
}

export const NOAA_VARS = [
  'wind_speed_kn', 'wind_dir_deg', 'wind_gust_kn', 'pressure_hpa', 'air_temp_c', 'cloud_pct', 'precip_mm', 'cape_jkg',
  'wave_height_m', 'wave_dir_deg', 'wave_period_s', 'swell_height_m', 'swell_dir_deg', 'swell_period_s', 'sst_c',
];


export interface Decoded { [fh: string]: Record<string, (number | null)[]> }
export type Downloader = (url: string) => Promise<Uint8Array | null>; // null = not published (yet)
export type Decoder = (jobs: { kind: 'atm' | 'wave'; path: string; fh: number }[]) => Promise<Decoded>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isGrib = (b: Uint8Array | null) => !!b && b.length > 100 && b[0] === 0x47 && b[1] === 0x52 && b[2] === 0x49 && b[3] === 0x42; // "GRIB"

const defaultDownload: Downloader = async (url) => {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url);
      if (r.status === 200) { const b = new Uint8Array(await r.arrayBuffer()); return isGrib(b) ? b : null; }
      if (r.status === 404) return null;
    } catch { /* retry */ }
    await sleep(2000 * (i + 1));
  }
  return null;
};

/** Decode with tools/grib2grid.py (needs python3 + eccodes + numpy). */
export const pythonDecode: Decoder = async (jobs) => {
  const { execFile } = await import('node:child_process');
  const { mkdtempSync, readFileSync } = await import('node:fs');
  const os = await import('node:os'), path = await import('node:path');
  const out = path.join(mkdtempSync(path.join(os.tmpdir(), 'grib-')), 'out.json');
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'tools', 'grib2grid.py');
  const G = NOAA_GRID;
  await new Promise<void>((resolve, reject) => execFile('python3', [script, out, String(G.latMin), String(G.latMax), String(G.lonMin), String(G.lonMax), String(G.step), ...jobs.map((j) => `${j.kind}:${j.path}:${j.fh}`)],
    { maxBuffer: 1 << 26 }, (e, _o, stderr) => (e ? reject(new Error(`python decode failed: ${String(stderr || e.message).slice(0, 300)}`)) : resolve())));
  return JSON.parse(readFileSync(out, 'utf8'));
};

const cycleStr = (d: Date) => ({ day: d.toISOString().slice(0, 10).replace(/-/g, ''), hh: String(d.getUTCHours()).padStart(2, '0') });
/** Candidate GFS cycles, newest first: runs are every 6 h and usually complete on NOMADS ~4 h after their cycle time. */
export const cycles = (nowMs: number, n = 3) => {
  const base = Math.floor((nowMs - 4.5 * 3600_000) / (6 * 3600_000)) * 6 * 3600_000;
  return Array.from({ length: n }, (_, i) => new Date(base - i * 6 * 3600_000));
};
const REGION = `subregion=&toplat=${NOAA_GRID.latMax}&leftlon=${NOAA_GRID.lonMin}&rightlon=${NOAA_GRID.lonMax}&bottomlat=${NOAA_GRID.latMin}`;
export const atmUrl = (c: Date, fh: number) => { const { day, hh } = cycleStr(c); return `https://nomads.ncep.noaa.gov/cgi-bin/filter_gfs_0p25.pl?dir=%2Fgfs.${day}%2F${hh}%2Fatmos&file=gfs.t${hh}z.pgrb2.0p25.f${String(fh).padStart(3, '0')}&var_UGRD=on&var_VGRD=on&var_GUST=on&var_PRMSL=on&var_TMP=on&var_TCDC=on&var_PRATE=on&var_CAPE=on&lev_10_m_above_ground=on&lev_2_m_above_ground=on&lev_mean_sea_level=on&lev_surface=on&lev_entire_atmosphere=on&${REGION}`; };
export const waveUrl = (c: Date, fh: number) => { const { day, hh } = cycleStr(c); return `https://nomads.ncep.noaa.gov/cgi-bin/filter_gfswave.pl?dir=%2Fgfs.${day}%2F${hh}%2Fwave%2Fgridded&file=gfswave.t${hh}z.global.0p25.f${String(fh).padStart(3, '0')}.grib2&var_HTSGW=on&var_PERPW=on&var_DIRPW=on&var_SWELL=on&var_SWPER=on&var_SWDIR=on&lev_surface=on&lev_1_in_sequence=on&${REGION}`; };

const rnd = (v: number | null | undefined, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
const map = (a: (number | null)[] | undefined, fn: (v: number) => number | null) => (a ? a.map((v) => (v === null ? null : fn(v))) : null);

/** Convert decoded GFS fields (SI units) to the app's variables. */
export function convert(f: Record<string, (number | null)[]>) {
  const o: Record<string, (number | null)[]> = {};
  const { u10, v10 } = f;
  if (u10 && v10) {
    o.wind_speed_kn = u10.map((u, k) => (u === null || v10[k] === null ? null : rnd(Math.hypot(u, v10[k]!) * KN, 1)));
    o.wind_dir_deg = u10.map((u, k) => (u === null || v10[k] === null ? null : Math.round(((Math.atan2(-u, -v10[k]!) * 180) / Math.PI + 360) % 360))); // direction the wind blows FROM
  }
  const put = (name: string, a: (number | null)[] | null) => { if (a) o[name] = a; };
  put('wind_gust_kn', map(f.gust, (v) => rnd(v * KN, 1)));
  put('pressure_hpa', map(f.prmsl, (v) => rnd(v / 100, 1)));
  put('air_temp_c', map(f.t2, (v) => rnd(v - 273.15, 1)));
  put('cloud_pct', map(f.tcc, (v) => rnd(v, 0)));
  put('precip_mm', map(f.prate, (v) => rnd(Math.max(v, 0) * 3600, 2))); // instantaneous rate kg/m2/s -> mm per hour
  put('cape_jkg', map(f.cape, (v) => rnd(v, 0)));
  put('wave_height_m', map(f.hs, (v) => rnd(v, 2)));
  put('wave_dir_deg', map(f.dp, (v) => rnd(v, 0)));
  put('wave_period_s', map(f.tp, (v) => rnd(v, 1)));
  put('swell_height_m', map(f.sh, (v) => rnd(v, 2)));
  put('swell_dir_deg', map(f.sd, (v) => rnd(v, 0)));
  put('swell_period_s', map(f.sp, (v) => rnd(v, 1)));
  if (f.tsfc && f.hs) o.sst_c = f.tsfc.map((t, k) => (t === null || f.hs[k] === null ? null : rnd(t - 273.15, 1))); // sea only: where the wave model has water
  return o;
}

/** Download the newest GFS (+wave) cycle not stored yet, decode it and store the hours it covers. */
export async function refreshNoaa(db: DatabaseSync, opts: { nowMs?: number; pauseMs?: number; download?: Downloader; decode?: Decoder; hours?: number; tmpDir?: string } = {}) {
  initNoaaTables(db);
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const os = await import('node:os'), path = await import('node:path');
  const dl = opts.download ?? defaultDownload, decode = opts.decode ?? pythonDecode, last = opts.hours ?? HOURS;
  const log = db.prepare(`INSERT INTO grid_noaa_log (ran_utc, status, detail) VALUES (?,?,?)`);
  db.prepare(`DELETE FROM grid_noaa WHERE json_array_length(data) != ?`).run(NOAA_NPTS); // stored under an older (smaller) grid: drop, it can't be mixed
  const have = (db.prepare(`SELECT MAX(run_utc) r FROM grid_noaa`).get() as any)?.r as string | null;
  const problems: string[] = [];
  for (const cyc of cycles(opts.nowMs ?? Date.now())) {
    const runIso = cyc.toISOString();
    if (have && have >= runIso) return { hours: 0, run: have, problems, upToDate: true };
    const first = await dl(atmUrl(cyc, 0));
    if (!first) { problems.push(`GFS ${runIso}: not published yet`); continue; }
    const dir = mkdtempSync(path.join(opts.tmpDir ?? os.tmpdir(), 'gfs-'));
    try {
      const jobs: { kind: 'atm' | 'wave'; path: string; fh: number }[] = [];
      let waves = true;
      for (let fh = 0; fh <= last; fh++) {
        const a = fh === 0 ? first : await dl(atmUrl(cyc, fh));
        if (!a) { problems.push(`atmos f${fh} missing`); continue; }
        const ap = path.join(dir, `a${fh}.grb`); writeFileSync(ap, a); jobs.push({ kind: 'atm', path: ap, fh });
        if (waves) {
          const w = await dl(waveUrl(cyc, fh));
          if (w) { const wp = path.join(dir, `w${fh}.grb`); writeFileSync(wp, w); jobs.push({ kind: 'wave', path: wp, fh }); }
          else if (fh === 0) { waves = false; problems.push('waves: not available for this cycle'); }
          else problems.push(`waves f${fh} missing`);
        }
        await sleep(opts.pauseMs ?? 400);
      }
      const decoded: Decoded = {};
      for (let i = 0; i < jobs.length; i += 24) { // decode in slices to keep memory flat
        const part = await decode(jobs.slice(i, i + 24));
        for (const [fh, fields] of Object.entries(part)) Object.assign((decoded[fh] ??= {}), fields);
      }
      const upsert = db.prepare(`INSERT OR REPLACE INTO grid_noaa VALUES (?,?,?,?)`);
      let hours = 0;
      db.exec('BEGIN');
      try {
        for (const [fh, fields] of Object.entries(decoded)) {
          const hour = new Date(cyc.getTime() + Number(fh) * 3600_000).toISOString().slice(0, 13) + ':00';
          const conv = convert(fields);
          if (!conv.wind_speed_kn) { problems.push(`f${fh}: no wind decoded`); continue; }
          for (const [name, data] of Object.entries(conv)) if (data.some((x) => x !== null)) upsert.run(name, hour, runIso, JSON.stringify(data));
          hours++;
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      if (!hours) { problems.push(`GFS ${runIso}: nothing decoded`); continue; }
      log.run(runIso, problems.length ? 'partial' : 'ok', problems.join(' | ') || `${hours} hours from GFS ${runIso}`);
      return { hours, run: runIso, problems, upToDate: false };
    } catch (e: any) {
      problems.push(`GFS ${runIso}: ${e?.message ?? e}`);
      break; // a decode/tooling failure won't be fixed by an older cycle
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  log.run(new Date().toISOString(), 'error', problems.join(' | '));
  return { hours: 0, run: null as string | null, problems, upToDate: false };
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
