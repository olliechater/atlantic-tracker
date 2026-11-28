import type { DatabaseSync } from 'node:sqlite';
import { journeyWithWeather } from './weather.ts';
import { ALL_VARS, GRID, NLON, NLAT, initGridTables } from './grid.ts';

/**
 * Route weather = reanalysis/marine-model values for each ping, which lag several days for wind, pressure and rain.
 * Gaps are filled from the stored forecast-model grid (nearest 2-degree cell, same hour) and flagged as such.
 * Never measured on the boat.
 */
export function journeyFilled(db: DatabaseSync, boat: string) {
  initGridTables(db);
  const rows = journeyWithWeather(db, boat);
  const q = db.prepare(`SELECT data FROM grid_hourly WHERE var=? AND hour_utc=?`);
  const cache = new Map<string, (number | null)[] | null>();
  const arr = (v: string, hour: string) => {
    const k = v + '|' + hour; if (cache.has(k)) return cache.get(k)!;
    const r = q.get(v, hour) as any; const a = r ? (JSON.parse(r.data) as (number | null)[]) : null; cache.set(k, a); return a;
  };
  for (const r of rows as any[]) {
    const hour = new Date(r.ts_utc).toISOString().slice(0, 13) + ':00';
    const i = Math.round((r.lat - GRID.latMin) / GRID.step), j = Math.round((r.lon - GRID.lonMin) / GRID.step);
    if (i < 0 || i >= NLAT || j < 0 || j >= NLON) continue;
    const w: Record<string, number | null> = r.weather ?? {}; const filled: string[] = [];
    for (const v of ALL_VARS) {
      if (w[v] != null) continue;
      const a = arr(v, hour); const x = a?.[i * NLON + j];
      if (x != null) { w[v] = x; filled.push(v); }
    }
    if (filled.length) {
      r.weather = w; r.weather_fill = filled;
      r.weather_kind = 'model-derived, not measured on the boat';
      r.weather_provenance = { ...(r.weather_provenance ?? {}), ...Object.fromEntries(filled.map((v) => [v, 'forecast-model grid (2 degree cell), not reanalysis'])) };
    }
  }
  return rows;
}
