import type { DatabaseSync } from 'node:sqlite';
import { GRID, NLAT, NLON, ALL_VARS, initGridTables } from './grid.ts';
import { NOAA_GRID, NOAA_NLAT, NOAA_NLON, NOAA_VARS, initNoaaTables } from './noaa.ts';

type Track = { id: string; name: string; pts: [number, number, number][] };
export interface RouteWx { vars: string[]; boats: Record<string, { t: number[]; v: Record<string, (number | null)[]> }> }

/**
 * Route weather for every boat except `skipId`: for each whole hour, the stored forecast-model grid value
 * (NOAA GFS first, Open-Meteo for the variables NOAA does not have) in the 2-degree cell nearest the boat's latest fix.
 * Model values, never measured on the boat. Hours without a stored grid are left out.
 */
export function routeWeatherAll(db: DatabaseSync, tracks: Track[], skipId?: string): RouteWx {
  initGridTables(db); initNoaaTables(db);
  const vars = [...new Set([...NOAA_VARS, ...ALL_VARS])];
  const out: RouteWx = { vars, boats: {} };
  const hoursNoaa = new Set((db.prepare(`SELECT DISTINCT hour_utc h FROM grid_noaa`).all() as any[]).map((r) => r.h));
  const hoursOm = new Set((db.prepare(`SELECT DISTINCT hour_utc h FROM grid_hourly`).all() as any[]).map((r) => r.h));
  const hours = [...new Set([...hoursNoaa, ...hoursOm])].sort();
  const qn = db.prepare(`SELECT data FROM grid_noaa WHERE var=? AND hour_utc=?`);
  const qo = db.prepare(`SELECT data FROM grid_hourly WHERE var=? AND hour_utc=?`);
  const boats = tracks.filter((b) => b.id !== skipId && b.pts.length);
  const ptr = new Map<string, number>();
  for (const b of boats) { out.boats[b.id] = { t: [], v: Object.fromEntries(vars.map((v) => [v, []])) }; ptr.set(b.id, -1); }
  for (const h of hours) {
    const ts = Date.parse(h + ':00Z') / 1000;
    const arrs = new Map<string, { a: (number | null)[]; noaa: boolean }>();
    const load = (v: string) => {
      if (hoursNoaa.has(h) && NOAA_VARS.includes(v)) { const r = qn.get(v, h) as any; if (r) return { a: JSON.parse(r.data), noaa: true }; }
      if (hoursOm.has(h)) { const r = qo.get(v, h) as any; if (r) return { a: JSON.parse(r.data), noaa: false }; }
      return null;
    };
    for (const v of vars) { const x = load(v); if (x) arrs.set(v, x); }
    if (!arrs.size) continue;
    for (const b of boats) {
      const pts = b.pts; let k = ptr.get(b.id)!;
      while (k + 1 < pts.length && pts[k + 1][0] <= ts) k++;
      ptr.set(b.id, k);
      if (k < 0 || ts - pts[k][0] > 36 * 3600) continue; // not yet started, or no recent fix
      const [, lat, lon] = pts[k]; const o = out.boats[b.id]; o.t.push(ts);
      for (const v of vars) {
        const x = arrs.get(v); let val: number | null = null;
        if (x) {
          const G = x.noaa ? NOAA_GRID : GRID, nlat = x.noaa ? NOAA_NLAT : NLAT, nlon = x.noaa ? NOAA_NLON : NLON;
          const i = Math.round((lat - G.latMin) / G.step), j = Math.round((lon - G.lonMin) / G.step);
          if (i >= 0 && i < nlat && j >= 0 && j < nlon) { const y = x.a[i * nlon + j]; if (y != null) val = Math.round(y * 100) / 100; }
        }
        o.v[v].push(val);
      }
    }
  }
  for (const [id, o] of Object.entries(out.boats)) {
    if (!o.t.length) { delete out.boats[id]; continue; }
    for (const v of vars) if (o.v[v].every((x) => x == null)) delete o.v[v];
  }
  return out;
}
