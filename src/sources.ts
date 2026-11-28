import { readFileSync } from 'node:fs';
import type { Fix } from './db.ts';
import { ybSource } from './yb.ts';

/**
 * A position source returns fixes for the whole fleet. Swap the implementation
 * (config.json "source") without touching storage or weather code.
 */
export interface PositionSource {
  name: string;
  fetchFixes(): Promise<Fix[]>;
}

export interface SourceConfig {
  type: 'csv' | 'json' | 'yb';
  /** csv: file path. json: URL (or file path) of the data you're permitted to poll. */
  location: string;
  /** json only: dotted path to the array of records, e.g. "data.positions". Empty = root. */
  recordsPath?: string;
  /** json only: record field names. Values may be dotted paths. */
  fields?: {
    boat: string; boatId?: string; time: string; lat: string; lon: string; sog?: string; cog?: string;
  };
  /** json only: time is epoch seconds ('s'), epoch ms ('ms') or ISO ('iso') */
  timeFormat?: 's' | 'ms' | 'iso';
  /** yb only: viewer base URL and race slug, e.g. https://pro.yb.tl + arc2026 */
  ybBase?: string;
  ybRace?: string;
  /** yb only: keep only these boat names (omit for whole fleet) */
  boats?: string[];
  /** Be polite: identify ourselves. */
  userAgent?: string;
}

const get = (o: any, path: string): any =>
  path.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o);

function toIso(v: any, fmt: 's' | 'ms' | 'iso'): string {
  if (fmt === 's') return new Date(Number(v) * 1000).toISOString();
  if (fmt === 'ms') return new Date(Number(v)).toISOString();
  return new Date(String(v)).toISOString();
}

export function parseCsv(text: string): Fix[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const head = lines.shift()!.split(',').map((h) => h.trim().toLowerCase());
  const idx = (n: string) => head.indexOf(n);
  const need = ['boat', 'time_utc', 'lat', 'lon'];
  for (const n of need) if (idx(n) < 0) throw new Error(`CSV missing column "${n}" (have: ${head.join(', ')})`);
  return lines.map((l) => {
    const c = l.split(',').map((x) => x.trim());
    const num = (n: string) => (idx(n) >= 0 && c[idx(n)] !== '' ? Number(c[idx(n)]) : null);
    return {
      boat: c[idx('boat')],
      tsUtc: toIso(c[idx('time_utc')], 'iso'),
      lat: Number(c[idx('lat')]),
      lon: Number(c[idx('lon')]),
      sog: num('sog_kn'),
      cog: num('cog_deg'),
    };
  });
}

export function parseJson(body: unknown, cfg: SourceConfig): Fix[] {
  const f = cfg.fields;
  if (!f) throw new Error('json source needs "fields" mapping in config');
  const recs = cfg.recordsPath ? get(body, cfg.recordsPath) : body;
  if (!Array.isArray(recs)) throw new Error(`recordsPath "${cfg.recordsPath}" did not resolve to an array`);
  const fmt = cfg.timeFormat ?? 'iso';
  return recs.map((r: any) => ({
    boat: String(get(r, f.boat)),
    boatId: f.boatId ? String(get(r, f.boatId)) : undefined,
    tsUtc: toIso(get(r, f.time), fmt),
    lat: Number(get(r, f.lat)),
    lon: Number(get(r, f.lon)),
    sog: f.sog ? Number(get(r, f.sog)) : null,
    cog: f.cog ? Number(get(r, f.cog)) : null,
    raw: r,
  }));
}

export function makeSource(cfg: SourceConfig): PositionSource {
  if (cfg.type === 'yb') return ybSource(cfg.ybBase ?? 'https://pro.yb.tl', cfg.ybRace ?? 'arc2026', cfg.userAgent, cfg.boats);
  if (cfg.type === 'csv') {
    return { name: `csv:${cfg.location}`, fetchFixes: async () => parseCsv(readFileSync(cfg.location, 'utf8')) };
  }
  return {
    name: `json:${cfg.location}`,
    async fetchFixes() {
      let body: unknown;
      if (/^https?:\/\//.test(cfg.location)) {
        const res = await fetch(cfg.location, {
          headers: { 'User-Agent': cfg.userAgent ?? 'personal-race-tracker/0.1 (single user, 4-hourly)' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} from source`);
        body = await res.json();
      } else {
        body = JSON.parse(readFileSync(cfg.location, 'utf8'));
      }
      return parseJson(body, cfg);
    },
  };
}
