import type { DatabaseSync } from 'node:sqlite';
import { openDb } from './db.ts';

/**
 * Historical weather = REANALYSIS (ERA5 family via Open-Meteo), never measured on the boat.
 * Two requests per (cell, UTC day): atmosphere and ocean. Results are cached hourly in SQLite,
 * and every attempt is logged so we only ever fetch what is missing.
 *
 * Endpoint/parameter names below follow Open-Meteo's docs but are UNVERIFIED from the build
 * sandbox (no network). Run `npm run probe` first and adjust SOURCES if a variable is rejected.
 */
export const GRID = 0.25;           // degrees; snap positions to cells to share cache
export const ERA5_DELAY_DAYS = 5;   // ERA5(-Ocean) arrives with ~5 day delay

interface WeatherSource {
  id: string;
  /** 'reanalysis' = ERA5 family; 'model-archive' = stored analysis/forecast-run data from an operational model */
  kind: 'reanalysis' | 'model-archive';
  url: string;
  params: Record<string, string>;
  /** API variable -> stored name */
  vars: Record<string, string>;
}

export const SOURCES: WeatherSource[] = [
  {
    id: 'era5-atmos',
    kind: 'reanalysis',
    url: 'https://archive-api.open-meteo.com/v1/archive',
    params: { wind_speed_unit: 'kn', models: 'era5' },
    vars: {
      wind_speed_10m: 'wind_speed_kn',
      wind_direction_10m: 'wind_dir_deg',
      wind_gusts_10m: 'wind_gust_kn',
      pressure_msl: 'pressure_hpa',
      sea_surface_temperature: 'sst_c',          // verified by probe2 (ERA5, archive API)
    },
  },
  {
    id: 'era5-ocean',
    kind: 'reanalysis',
    url: 'https://marine-api.open-meteo.com/v1/marine',
    params: { models: 'era5_ocean' },
    vars: {                                      // probe: only these three return data
      wave_height: 'wave_height_m',
      wave_direction: 'wave_dir_deg',
      wave_period: 'wave_period_s',
    },
  },
  {
    id: 'mfwam-swell',
    kind: 'model-archive',                       // Meteo-France MFWAM, from Oct 2021, ~8 km
    url: 'https://marine-api.open-meteo.com/v1/marine',
    params: { models: 'meteofrance_wave' },
    vars: {
      swell_wave_height: 'swell_height_m',
      swell_wave_direction: 'swell_dir_deg',
      swell_wave_period: 'swell_period_s',
      wind_wave_height: 'windwave_height_m',
    },
  },
  {
    id: 'smoc-current',
    kind: 'model-archive',                       // Meteo-France SMOC currents, from Jan 2022, ~8 km
    url: 'https://marine-api.open-meteo.com/v1/marine',
    params: { models: 'meteofrance_currents' },
    vars: {
      ocean_current_velocity: 'current_speed_kn', // API returns km/h; converted below
      ocean_current_direction: 'current_dir_deg',
    },
  },
];

export const snap = (x: number) => Math.round(x / GRID) * GRID;
export const hourKey = (iso: string) => new Date(iso).toISOString().slice(0, 13) + ':00';
export const dayKey = (iso: string) => new Date(iso).toISOString().slice(0, 10);

export type Fetcher = (url: string) => Promise<{ status: number; json: () => Promise<any> }>;

async function fetchRetry(url: string, f: Fetcher, tries = 3) {
  let last: any;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await f(url);
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`);
      return r;
    } catch (e) {
      last = e;
      await new Promise((res) => setTimeout(res, 1500 * 2 ** i));
    }
  }
  throw last;
}

/** Fetch one cell-day for one source, store hourly rows + log. */
export async function fetchCellDay(
  db: DatabaseSync, src: WeatherSource, lat: number, lon: number, day: string, f: Fetcher = fetch as any,
): Promise<'ok' | 'unavailable' | 'error'> {
  const now = new Date().toISOString();
  const log = (status: string, detail: string) =>
    db.prepare(`INSERT OR REPLACE INTO weather_fetch_log VALUES (?,?,?,?,?,?,?)`)
      .run(src.id, lat, lon, day, status, detail, now);

  const q = new URLSearchParams({
    latitude: String(lat), longitude: String(lon), start_date: day, end_date: day,
    hourly: Object.keys(src.vars).join(','), timezone: 'GMT', ...src.params,
  });
  try {
    const res = await fetchRetry(`${src.url}?${q}`, f);
    const body = await res.json();
    if (res.status !== 200 || body?.error) {
      log('unavailable', String(body?.reason ?? `HTTP ${res.status}`));
      return 'unavailable';
    }
    const h = body.hourly;
    if (!h?.time) { log('unavailable', 'no hourly block'); return 'unavailable'; }
    const upsert = db.prepare(`INSERT OR REPLACE INTO weather_hourly VALUES (?,?,?,?,?,?,?)`);
    let nonNull = 0;
    db.exec('BEGIN');
    h.time.forEach((t: string, i: number) => {
      const vars: Record<string, number | null> = {};
      for (const [api, mine] of Object.entries(src.vars)) {
        let v = h[api]?.[i];
        if (typeof v === 'number' && mine.endsWith('_kn') && body.hourly_units?.[api] === 'km/h') v = v / 1.852;
        vars[mine] = typeof v === 'number' ? Math.round(v * 100) / 100 : null; // missing stays null
        if (typeof v === 'number') nonNull++;
      }
      upsert.run(src.id, src.kind, lat, lon, hourKey(t + 'Z'), JSON.stringify(vars), now);
    });
    db.exec('COMMIT');
    log(nonNull ? 'ok' : 'unavailable', nonNull ? `${nonNull} values` : 'all values null');
    return nonNull ? 'ok' : 'unavailable';
  } catch (e: any) {
    try { db.exec('ROLLBACK'); } catch { /* none open */ }
    log('error', String(e?.message ?? e));
    return 'error';
  }
}

const RETRY_RECENT_DAYS = 10;   // 'unavailable' on a recent day may just mean the data isn't published yet
const RETRY_AFTER_MS = 6 * 3600_000;

/** Cell-days still needed for stored fixes of `boat`.
 *  - reanalysis sources skip fixes newer than the ERA5 delay
 *  - 'ok' is final; 'error' always retries; 'unavailable' retries only for recent days, at most every 6 h */
export function missingCellDays(db: DatabaseSync, boat: string, nowMs = Date.now()) {
  const cutoff = nowMs - ERA5_DELAY_DAYS * 86400_000;
  const recentDay = nowMs - RETRY_RECENT_DAYS * 86400_000;
  const rows = db.prepare(`SELECT lat, lon, ts_utc FROM fixes WHERE boat = ?`).all(boat) as any[];
  const need = new Map<string, { lat: number; lon: number; day: string; source: string }>();
  const q = db.prepare(
    `SELECT status, attempted_utc FROM weather_fetch_log WHERE source=? AND cell_lat=? AND cell_lon=? AND day_utc=?`);
  for (const r of rows) {
    const t = new Date(r.ts_utc).getTime();
    const lat = snap(r.lat), lon = snap(r.lon), day = dayKey(r.ts_utc);
    for (const s of SOURCES) {
      if (s.kind === 'reanalysis' && t > cutoff) continue; // not published yet
      const key = `${s.id}|${lat}|${lon}|${day}`;
      if (need.has(key)) continue;
      const done = q.get(s.id, lat, lon, day) as any;
      if (done?.status === 'ok') continue;
      if (done?.status === 'unavailable') {
        const dayMs = Date.parse(day + 'T00:00:00Z');
        const stale = nowMs - Date.parse(done.attempted_utc) > RETRY_AFTER_MS;
        if (!(dayMs > recentDay && stale)) continue;
      }
      need.set(key, { lat, lon, day, source: s.id });
    }
  }
  return [...need.values()];
}

export async function backfill(db: DatabaseSync, boat: string, f?: Fetcher) {
  const todo = missingCellDays(db, boat);
  const out = { requested: todo.length, ok: 0, unavailable: 0, error: 0 };
  for (const t of todo) {
    const src = SOURCES.find((s) => s.id === t.source)!;
    out[await fetchCellDay(db, src, t.lat, t.lon, t.day, f)]++;
    await new Promise((r) => setTimeout(r, 300)); // gentle on the free API
  }
  return out;
}

/** Fixes joined with their weather. Fixes without data get weather: null and a reason. */
export function journeyWithWeather(db: DatabaseSync, boat: string) {
  const fixes = db.prepare(`SELECT * FROM fixes WHERE boat=? ORDER BY ts_utc`).all(boat) as any[];
  const w = db.prepare(
    `SELECT vars_json FROM weather_hourly WHERE source=? AND cell_lat=? AND cell_lon=? AND hour_utc=?`,
  );
  return fixes.map((fx) => {
    const lat = snap(fx.lat), lon = snap(fx.lon), hour = hourKey(fx.ts_utc);
    const merged: Record<string, number | null> = {};
    const provenance: Record<string, string> = {};
    let found = false;
    for (const s of SOURCES) {
      const row = w.get(s.id, lat, lon, hour) as any;
      if (row) {
        const vars = JSON.parse(row.vars_json);
        Object.assign(merged, vars);
        for (const k of Object.keys(vars)) provenance[k] = `${s.id} (${s.kind})`;
        found = true;
      }
    }
    const tooRecent = new Date(fx.ts_utc).getTime() > Date.now() - ERA5_DELAY_DAYS * 86400_000;
    return {
      ts_utc: fx.ts_utc, lat: fx.lat, lon: fx.lon, sog_kn: fx.sog_kn, cog_deg: fx.cog_deg,
      weather: found ? merged : null,
      weather_kind: found ? 'model-derived, not measured on the boat' : null,
      weather_provenance: found ? provenance : null,
      weather_status: found
        ? (tooRecent ? 'partial: reanalysis (wind, gusts, pressure, waves, SST) not yet published' : 'ok')
        : tooRecent ? 'pending: nothing fetched yet' : 'unavailable or not yet fetched',
    };
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const boat = process.argv[2] ?? 'Hummingbird';
  const db = openDb();
  console.log(await backfill(db, boat));
}
