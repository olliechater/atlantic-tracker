export interface Track { id: string; name: string; pts: [number, number, number][] } // [unix s, lat, lon], ascending
export interface Journey {
  ts_utc: string; lat: number; lon: number; sog_kn: number | null; cog_deg: number | null;
  weather: Record<string, number | null> | null;
  weather_kind: string | null;
  weather_provenance: Record<string, string> | null;
  weather_status: string;
}
export interface Status {
  boat: string; boatId: string; latestFixUtc: string | null; fixes: number;
  lastPoll: { ran_utc: string; status: string } | null; lastSuccessfulPollUtc: string | null;
  lastGridRun: { ran_utc: string; status: string } | null; routeWeatherRows: number; endDate?: string | null; serverTimeUtc: string; gridRefresh?: { running: boolean; done: number; total: number };
}
export interface GridSpec { latMin: number; latMax: number; lonMin: number; lonMax: number; step: number; nlat: number; nlon: number }
export interface FineSpec extends GridSpec { unit: number; hours: string[] }
export interface GridMeta { grid: GridSpec; hours: string[]; vars: string[]; latestRunUtc: string | null; fine?: FineSpec }
export interface FineRain { hour: string; runUtc: string | null; unit: number; v: (number | null)[] }
export interface Hazards { fetchedUtc: string | null; sources: { nga: 'ok' | 'unavailable'; nhc: 'ok' | 'unavailable' }; storms: { name: string; classification: string; lat: number | null; lon: number | null; wind_kn: number | null; updated: string | null }[]; warnings: { id: string; area: string; issued: string | null; text: string; nearRoute: boolean }[]; warningsTotal: number }
export type GridValues = (number | null)[];

/** Static build (GitHub Pages): same data as plain JSON files published under data/. */
const STATIC = (import.meta as any).env?.VITE_STATIC === '1';
async function j<T>(url: string, cache: RequestCache = 'no-store'): Promise<T> {
  const r = await fetch(url, { cache });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}
type GridHour = { hour: string; runUtc: string | null; data: Record<string, GridValues | null> };
/** Which weather model feeds the grid overlays: Open-Meteo ('om') or NOAA GFS ('noaa'). Read at call time. */
export interface RouteWx { vars: string[]; boats: Record<string, { t: number[]; v: Record<string, (number | null)[]> }> }
export const wxSource = { v: 'om' as 'om' | 'noaa' };
const hourFile = (h: string) => `data/${wxSource.v === 'noaa' ? 'noaa/' : ''}grid/${h.replace(/:/g, '-')}.json`;
const srcQ = () => (wxSource.v === 'noaa' ? '&src=noaa' : '');
const pick = (g: GridHour, vars: string[]): GridHour => ({ ...g, data: Object.fromEntries(vars.map((v) => [v, g.data[v] ?? null])) });
const nextHour = (h: string, i: number) => new Date(Date.parse(h + ':00Z') + i * 3600_000).toISOString().slice(0, 13) + ':00';

export const api = STATIC ? {
  status: () => j<Status>('data/status.json'),
  tracks: () => j<{ boats: Track[] }>('data/tracks.json'),
  journey: () => j<Journey[]>('data/journey.json'),
  routewx: () => j<RouteWx>('data/routewx.json'),
  gridMeta: () => j<GridMeta>(wxSource.v === 'noaa' ? 'data/noaa/grid-meta.json' : 'data/grid-meta.json'),
  hazards: () => j<Hazards>('data/hazards.json'),
  gridRange: async (vars: string[], fromHour: string, n: number) => {
    const hours = await Promise.all(Array.from({ length: n }, (_, i) =>
      j<GridHour>(hourFile(nextHour(fromHour, i)), 'default').catch(() => null)));
    return { hours: hours.filter((x): x is GridHour => !!x).map((g) => pick(g, vars)) };
  },
  grid: async (vars: string[], hour: string) => pick(await j<GridHour>(hourFile(hour), 'default'), vars),
  rainFine: (hour: string) => j<FineRain>(`data/noaa/rain/${hour.replace(/:/g, '-')}.json`, 'default'),
} : {
  status: () => j<Status>('api/status'),
  tracks: () => j<{ boats: Track[] }>('api/tracks'),
  journey: () => j<Journey[]>('api/journey'),
  routewx: () => j<RouteWx>('api/routewx'),
  gridMeta: () => j<GridMeta>(`api/grid/meta?${srcQ()}`),
  hazards: () => j<Hazards>('api/hazards'),
  gridRange: (vars: string[], fromHour: string, n: number) =>
    j<{ hours: GridHour[] }>(`api/grid/range?vars=${vars.join(',')}&from=${encodeURIComponent(fromHour + ':00Z')}&n=${n}${srcQ()}`),
  grid: (vars: string[], hour: string) =>
    j<GridHour>(`api/grid?vars=${vars.join(',')}&t=${encodeURIComponent(hour + ':00Z')}${srcQ()}`),
  rainFine: (hour: string) => j<FineRain>(`api/noaa/rain?t=${encodeURIComponent(hour + ':00Z')}`, 'default'),
};
