import type { DatabaseSync } from 'node:sqlite';

/**
 * Gridded "current forecast" weather for the live overlays (Ventusky-style).
 * Source: Open-Meteo forecast + marine APIs (latest model runs). This is NOT reanalysis and NOT
 * measured: it is whatever the models currently say. Hours already stored are kept, so the grid
 * archive grows over the race (each hour holds the most recent run that covered it).
 */
export const GRID = { latMin: 0, latMax: 50, lonMin: -84, lonMax: 0, step: 2 };
export const NLAT = Math.round((GRID.latMax - GRID.latMin) / GRID.step) + 1;
export const NLON = Math.round((GRID.lonMax - GRID.lonMin) / GRID.step) + 1;
export const NPTS = NLAT * NLON;

/** Row-major, index = i * NLON + j, lat = latMin + i*step, lon = lonMin + j*step. */
export const gridPoints = () => {
  const pts: { lat: number; lon: number }[] = [];
  for (let i = 0; i < NLAT; i++) for (let j = 0; j < NLON; j++) {
    pts.push({ lat: GRID.latMin + i * GRID.step, lon: GRID.lonMin + j * GRID.step });
  }
  return pts;
};

interface Spec {
  api: string;
  params: Record<string, string>;
  /** API variable -> [stored name, decimals, convert?] */
  vars: Record<string, [string, number, ((v: number) => number)?]>;
}

const SPECS: Spec[] = [
  {
    api: 'https://api.open-meteo.com/v1/forecast',
    params: { wind_speed_unit: 'kn' },
    vars: {
      wind_speed_10m: ['wind_speed_kn', 1],
      wind_direction_10m: ['wind_dir_deg', 0],
      wind_gusts_10m: ['wind_gust_kn', 1],
      pressure_msl: ['pressure_hpa', 1],
      temperature_2m: ['air_temp_c', 1],
      precipitation_probability: ['precip_prob_pct', 0], // model/ensemble chance of measurable rain in the hour
      cloud_cover: ['cloud_pct', 0],
      precipitation: ['precip_mm', 2],   // mm in the preceding hour (model)
      cape: ['cape_jkg', 0],             // convective available potential energy: thunderstorm potential
    },
  },
  {
    api: 'https://marine-api.open-meteo.com/v1/marine',
    params: {},
    vars: {
      wave_height: ['wave_height_m', 2],
      wave_direction: ['wave_dir_deg', 0],
      wave_period: ['wave_period_s', 1],
      swell_wave_height: ['swell_height_m', 2],
      swell_wave_direction: ['swell_dir_deg', 0],
      swell_wave_period: ['swell_period_s', 1],
      sea_surface_temperature: ['sst_c', 1],
      ocean_current_velocity: ['current_speed_kn', 2, (v) => v / 1.852], // API gives km/h
      ocean_current_direction: ['current_dir_deg', 0],                    // direction the current flows TOWARD
    },
  },
];

export const ALL_VARS = SPECS.flatMap((s) => Object.values(s.vars).map((v) => v[0]));

export function initGridTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS grid_hourly (
      var TEXT NOT NULL, hour_utc TEXT NOT NULL, run_utc TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (var, hour_utc));
    CREATE TABLE IF NOT EXISTS grid_log (
      id INTEGER PRIMARY KEY, ran_utc TEXT NOT NULL, status TEXT NOT NULL, detail TEXT);
  `);
}

/** Live progress of the running refresh, shown in the app as a progress bar. */
export const gridProgress = { running: false, done: 0, total: 0 };

export type GridFetcher = (url: string) => Promise<{ status: number; json: () => Promise<any> }>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson(url: string, f: GridFetcher, retryMs = 20000, tries = 5) {
  let last: any;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await f(url);
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) { last = e; if (i < tries - 1) await sleep(retryMs * (i + 1)); }
  }
  throw last;
}

/** Fetch the whole grid for both APIs and upsert hourly layers. Returns hours stored. */
export async function refreshGrid(
  db: DatabaseSync, f: GridFetcher = fetch as any,
  opts: { batch?: number; pastDays?: number; forecastDays?: number; pauseMs?: number; retryMs?: number } = {},
) {
  initGridTables(db);
  const batch = opts.batch ?? 100;
  const pts = gridPoints();
  const run = new Date().toISOString();
  const upsert = db.prepare(`INSERT OR REPLACE INTO grid_hourly VALUES (?,?,?,?)`);
  const log = db.prepare(`INSERT INTO grid_log (ran_utc, status, detail) VALUES (?,?,?)`);
  const hoursSeen = new Set<string>();
  const problems: string[] = [];
  gridProgress.running = true; gridProgress.done = 0; gridProgress.total = SPECS.length * Math.ceil(pts.length / batch);

  for (const spec of SPECS) {
    const names = Object.keys(spec.vars);
    // series[var][hour] = number[] (NPTS) filled with null
    const series: Record<string, Record<string, (number | null)[]>> = {};
    let failed = false;
    for (let s = 0; s < pts.length; s += batch) {
      const chunk = pts.slice(s, s + batch);
      const q = new URLSearchParams({
        latitude: chunk.map((p) => p.lat).join(','), longitude: chunk.map((p) => p.lon).join(','),
        hourly: names.join(','), timezone: 'GMT',
        past_days: String(opts.pastDays ?? 1), forecast_days: String(opts.forecastDays ?? 5), ...spec.params,
      });
      try {
        const body = await getJson(`${spec.api}?${q}`, f, opts.retryMs);
        const arr = Array.isArray(body) ? body : [body];
        if (arr.length !== chunk.length) throw new Error(`expected ${chunk.length} locations, got ${arr.length}`);
        arr.forEach((loc: any, k: number) => {
          const times: string[] = loc?.hourly?.time ?? [];
          for (const api of names) {
            const [mine, dec, conv] = spec.vars[api];
            const vals: any[] = loc.hourly?.[api] ?? [];
            const bySrc = (series[mine] ??= {});
            times.forEach((t, h) => {
              const arrH = (bySrc[t] ??= new Array(NPTS).fill(null));
              let v = vals[h];
              if (typeof v === 'number') { if (conv) v = conv(v); arrH[s + k] = Math.round(v * 10 ** dec) / 10 ** dec; }
            });
          }
        });
      } catch (e: any) {
        failed = true;
        problems.push(`${spec.api} batch@${s}: ${e?.message ?? e}`);
        break; // don't store a half-filled grid
      }
      gridProgress.done++;
      await sleep(opts.pauseMs ?? 3000);
    }
    if (failed) continue;
    db.exec('BEGIN');
    try {
      for (const [mine, byHour] of Object.entries(series)) {
        for (const [t, data] of Object.entries(byHour)) {
          if (data.every((x) => x === null)) continue; // nothing usable for this hour
          const hour = t.slice(0, 13) + ':00';
          upsert.run(mine, hour, run, JSON.stringify(data));
          hoursSeen.add(hour);
        }
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  gridProgress.running = false;
  log.run(run, problems.length ? (hoursSeen.size ? 'partial' : 'error') : 'ok', problems.join(' | ') || `${hoursSeen.size} hours`);
  return { hours: hoursSeen.size, problems };
}

export function lastGridRun(db: DatabaseSync): { ran_utc: string; status: string } | undefined {
  initGridTables(db);
  return db.prepare(`SELECT ran_utc, status FROM grid_log WHERE status = 'ok' ORDER BY id DESC LIMIT 1`).get() as any;
}

export function gridMeta(db: DatabaseSync) {
  initGridTables(db);
  const hours = (db.prepare(`SELECT DISTINCT hour_utc h FROM grid_hourly ORDER BY h`).all() as any[]).map((r) => r.h);
  const vars = (db.prepare(`SELECT DISTINCT var v FROM grid_hourly`).all() as any[]).map((r) => r.v);
  const run = db.prepare(`SELECT MAX(run_utc) r FROM grid_hourly`).get() as any;
  return { grid: { ...GRID, nlat: NLAT, nlon: NLON }, hours, vars, latestRunUtc: run?.r ?? null };
}

export function getGrid(db: DatabaseSync, vars: string[], hourIso: string) {
  initGridTables(db);
  const hour = new Date(hourIso).toISOString().slice(0, 13) + ':00';
  const q = db.prepare(`SELECT data, run_utc FROM grid_hourly WHERE var=? AND hour_utc=?`);
  const out: Record<string, (number | null)[] | null> = {};
  let run: string | null = null;
  for (const v of vars) {
    if (!ALL_VARS.includes(v)) continue;
    const r = q.get(v, hour) as any;
    out[v] = r ? JSON.parse(r.data) : null;
    if (r && (!run || r.run_utc > run)) run = r.run_utc;
  }
  return { hour, runUtc: run, data: out };
}

/**
 * How many past days the next refresh must reach back to leave no gap: to the first tracker ping on a fresh
 * start, or to the last complete run after downtime. Stored hours are kept (never pruned).
 */
export function planPastDays(db: DatabaseSync, nowMs = Date.now()): number {
  initGridTables(db);
  const first = (db.prepare(`SELECT MIN(ts_utc) t FROM fixes`).get() as any)?.t as string | undefined;
  const oldest = gridMeta(db).hours[0];
  const last = lastGridRun(db);
  const haveVars = gridMeta(db).vars;
  const newVars = ALL_VARS.some((v) => !haveVars.includes(v)); // a variable added since the stored hours were fetched
  const firstMs = first ? Date.parse(first) : nowMs - 6 * 86400_000;
  let fromMs = oldest && Date.parse(oldest + ':00Z') <= firstMs + 3600_000 && !newVars ? nowMs - 86400_000 : firstMs;
  if (last && !newVars && fromMs > Date.parse(last.ran_utc) - 3600_000) fromMs = Date.parse(last.ran_utc) - 3600_000;
  return Math.min(92, Math.max(1, Math.ceil((nowMs - fromMs) / 86400_000) + 1));
}
