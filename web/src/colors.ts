export type Stop = [number, string];
export interface LayerDef {
  id: string; label: string; unit: string; v: string; stops: Stop[]; decimals: number;
  dir?: string; dirKind?: 'from' | 'toward'; note?: string; xf?: (v: number) => number;
  /** Legend-only: bar position (0-100) of a value; the colour map itself is unchanged. */
  pos?: (v: number) => number; ticks?: number[];
}
const WIND: Stop[] = [[0, '#27418f'], [5, '#2b78c9'], [10, '#34b6c8'], [15, '#6fd36b'], [20, '#e6e14a'], [25, '#f5a53a'], [30, '#ea5b2f'], [40, '#c1262c'], [50, '#7d1a6e'], [65, '#3a0f4a']];
const HEIGHT: Stop[] = [[0, '#27418f'], [1, '#2b78c9'], [2, '#34b6c8'], [3, '#6fd36b'], [4, '#e6e14a'], [6, '#f5a53a'], [8, '#ea5b2f'], [10, '#c1262c'], [14, '#7d1a6e']];
const PERIOD: Stop[] = [[0, '#27418f'], [5, '#2b78c9'], [8, '#34b6c8'], [11, '#6fd36b'], [14, '#e6e14a'], [17, '#f5a53a'], [20, '#ea5b2f'], [25, '#7d1a6e']];
export const LAYERS: LayerDef[] = [
  { id: 'wind', label: 'Wind speed', unit: 'kn', v: 'wind_speed_kn', stops: WIND, decimals: 0, dir: 'wind_dir_deg', dirKind: 'from' },
  { id: 'gust', label: 'Wind gusts', unit: 'kn', v: 'wind_gust_kn', stops: WIND, decimals: 0, dir: 'wind_dir_deg', dirKind: 'from' },
  { id: 'waves', label: 'Wave height', unit: 'm', v: 'wave_height_m', stops: HEIGHT, decimals: 1, dir: 'wave_dir_deg', dirKind: 'from' },
  { id: 'waveper', label: 'Wave period', unit: 's', v: 'wave_period_s', stops: PERIOD, decimals: 0, dir: 'wave_dir_deg', dirKind: 'from' },
  { id: 'swell', label: 'Swell height', unit: 'm', v: 'swell_height_m', stops: HEIGHT, decimals: 1, dir: 'swell_dir_deg', dirKind: 'from' },
  { id: 'swellper', label: 'Swell period', unit: 's', v: 'swell_period_s', stops: PERIOD, decimals: 0, dir: 'swell_dir_deg', dirKind: 'from' },
  { id: 'current', label: 'Ocean current', unit: 'kn', v: 'current_speed_kn', stops: [[0, '#0f2a4a'], [0.5, '#2b78c9'], [1, '#34b6c8'], [2, '#6fd36b'], [3, '#e6e14a'], [4, '#ea5b2f']], decimals: 1, dir: 'current_dir_deg', dirKind: 'toward' },
  { id: 'sst', label: 'Sea temperature', unit: '°C', v: 'sst_c', stops: [[0, '#3a0f8a'], [5, '#2b4fd8'], [10, '#2b9fd8'], [15, '#34c8b6'], [20, '#6fd36b'], [24, '#e6e14a'], [27, '#f5a53a'], [30, '#ea5b2f'], [33, '#c1262c']], decimals: 1 },
  { id: 'temp', label: 'Air temperature', unit: '°C', v: 'air_temp_c', stops: [[0, '#3a0f8a'], [8, '#2b4fd8'], [14, '#2b9fd8'], [19, '#34c8b6'], [23, '#6fd36b'], [26, '#e6e14a'], [29, '#f5a53a'], [32, '#ea5b2f'], [36, '#c1262c']], decimals: 1 },
  { id: 'rain', label: 'Rain (mm/h)', unit: 'mm/h', v: 'precip_mm', stops: [[0, '#0b1d33'], [0.1, '#2b6cb0'], [0.5, '#34b6c8'], [1, '#6fd36b'], [2.5, '#e6e14a'], [5, '#f5a53a'], [10, '#ea5b2f'], [20, '#c1262c'], [40, '#d946ef']], decimals: 1, pos: (v) => (v <= 10 ? v * 7.5 : 75 + ((Math.min(v, 40) - 10) * 25) / 30), ticks: [0, 1, 2.5, 5, 10, 20, 40] },
  { id: 'storm', label: 'Thunderstorm potential', unit: '%', v: 'cape_jkg', xf: (v) => Math.min(100, Math.max(0, v / 25)), stops: [[0, '#0b1d33'], [10, '#2b6cb0'], [20, '#6fd36b'], [40, '#e6e14a'], [60, '#f5a53a'], [80, '#ea5b2f'], [100, '#c1262c']], decimals: 0, note: 'Index of storm fuel: CAPE scaled linearly, 0 J/kg = 0%, 2500 J/kg or more = 100%. It is not a probability of thunder.' },
  { id: 'rainprob', label: 'Rain probability', unit: '%', v: 'precip_prob_pct', stops: [[0, '#0b1d33'], [20, '#2b6cb0'], [40, '#34b6c8'], [60, '#6fd36b'], [80, '#e6e14a'], [100, '#ea5b2f']], decimals: 0, note: 'Model chance of measurable rain in that hour.' },
  { id: 'cloud', label: 'Cloud cover', unit: '%', v: 'cloud_pct', stops: [[0, '#0b2a4a'], [25, '#3c6a99'], [50, '#8fb0cc'], [75, '#d3dde6'], [100, '#ffffff']], decimals: 0 },
  { id: 'pressure', label: 'Sea-level pressure', unit: 'hPa', v: 'pressure_hpa', stops: [[970, '#4a1486'], [990, '#2b4fd8'], [1005, '#4fb3d9'], [1013, '#d9eef5'], [1020, '#f2e394'], [1030, '#f09a3e'], [1045, '#b2182b']], decimals: 0 },
];
export const layerById = (id: string) => LAYERS.find((l) => l.id === id)!;

const hex = (h: string): [number, number, number] => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const rgbStops = (s: Stop[]) => s.map(([v, c]) => [v, hex(c)] as [number, [number, number, number]]);
const cache = new WeakMap<Stop[], ReturnType<typeof rgbStops>>();
export function colorRGB(stops: Stop[], v: number): [number, number, number] {
  let r = cache.get(stops); if (!r) cache.set(stops, (r = rgbStops(stops)));
  if (v <= r[0][0]) return r[0][1];
  for (let i = 1; i < r.length; i++) {
    if (v <= r[i][0]) {
      const [v0, c0] = r[i - 1], [v1, c1] = r[i]; const f = (v - v0) / (v1 - v0);
      return [c0[0] + (c1[0] - c0[0]) * f, c0[1] + (c1[1] - c0[1]) * f, c0[2] + (c1[2] - c0[2]) * f];
    }
  }
  return r[r.length - 1][1];
}
export const colorCss = (stops: Stop[], v: number) => { const [r, g, b] = colorRGB(stops, v); return `rgb(${r | 0},${g | 0},${b | 0})`; };
/** MapLibre interpolate expression for a numeric property. */
export const colorExpr = (stops: Stop[], prop = 'v'): any => ['interpolate', ['linear'], ['get', prop], ...stops.flat()];
