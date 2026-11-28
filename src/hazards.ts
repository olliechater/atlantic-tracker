/**
 * Free official hazard feeds, fetched server-side (browsers can't call them directly: no CORS).
 *  - NGA Maritime Safety Information: active HYDROLANT + NAVAREA IV navigational warnings
 *  - NOAA National Hurricane Center: currently active Atlantic storms
 * Every source fails soft: an outage is reported as such, never as "all clear".
 */
export interface Hazards {
  fetchedUtc: string;
  sources: { nga: 'ok' | 'unavailable'; nhc: 'ok' | 'unavailable' };
  storms: { name: string; classification: string; lat: number | null; lon: number | null; wind_kn: number | null; updated: string | null }[];
  warnings: { id: string; area: string; issued: string | null; text: string; nearRoute: boolean }[];
  warningsTotal: number;
}

/** Route box for ARC (Las Palmas -> Rodney Bay) with margin. */
export const ROUTE_BOX = { latMin: 8, latMax: 32, lonMin: -64, lonMax: -10 };

/** Pull "28-30.5N 015-25.3W" style coordinates out of a warning text. */
export function coordsIn(text: string): { lat: number; lon: number }[] {
  const out: { lat: number; lon: number }[] = [];
  const re = /(\d{1,2})-(\d{1,2}(?:\.\d+)?)\s?([NS])\s+(\d{1,3})-(\d{1,2}(?:\.\d+)?)\s?([EW])/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const lat = (Number(m[1]) + Number(m[2]) / 60) * (m[3] === 'S' ? -1 : 1);
    const lon = (Number(m[4]) + Number(m[5]) / 60) * (m[6] === 'W' ? -1 : 1);
    out.push({ lat, lon });
  }
  return out;
}
export const nearRoute = (text: string) =>
  coordsIn(text).some((c) => c.lat >= ROUTE_BOX.latMin && c.lat <= ROUTE_BOX.latMax && c.lon >= ROUTE_BOX.lonMin && c.lon <= ROUTE_BOX.lonMax);

type Fetcher = (url: string) => Promise<{ ok: boolean; json: () => Promise<any> }>;
const UA = { headers: { 'User-Agent': 'personal-race-tracker/0.1 (single user)' } };
const get: Fetcher = (u) => fetch(u, { ...UA, signal: AbortSignal.timeout(20000) } as any) as any;

export async function fetchHazards(f: Fetcher = get): Promise<Hazards> {
  const h: Hazards = { fetchedUtc: new Date().toISOString(), sources: { nga: 'unavailable', nhc: 'unavailable' }, storms: [], warnings: [], warningsTotal: 0 };
  try {
    const r = await f('https://www.nhc.noaa.gov/CurrentStorms.json');
    if (r.ok) {
      const j = await r.json();
      h.storms = (j.activeStorms ?? []).map((s: any) => ({
        name: String(s.name ?? s.id ?? 'unnamed'), classification: String(s.classification ?? ''),
        lat: s.latitudeNumeric != null ? Number(s.latitudeNumeric) : null, lon: s.longitudeNumeric != null ? Number(s.longitudeNumeric) : null,
        wind_kn: s.intensity != null ? Number(s.intensity) : null, updated: s.lastUpdate ?? null,
      }));
      h.sources.nhc = 'ok';
    }
  } catch { /* leave unavailable */ }
  try {
    const all: any[] = [];
    for (const area of ['HYDROLANT', '4']) {
      const r = await f(`https://msi.nga.mil/api/publications/broadcast-warn?navArea=${area}&status=active&output=json`);
      if (!r.ok) throw new Error('nga');
      const j = await r.json();
      const arr = Array.isArray(j) ? j : (Object.values(j).find(Array.isArray) as any[] | undefined) ?? [];
      for (const w of arr) all.push({ area, w });
    }
    h.warningsTotal = all.length;
    h.warnings = all.map(({ area, w }) => {
      const text = String(w.text ?? '').replace(/\s+/g, ' ').trim();
      return { id: `${area === '4' ? 'NAVAREA IV' : 'HYDROLANT'} ${w.msgNumber ?? ''}/${w.msgYear ?? ''}`.trim(), area, issued: w.issueDate ?? null, text: text.slice(0, 600), nearRoute: nearRoute(text) };
    }).filter((w) => w.nearRoute).slice(0, 40);
    h.sources.nga = 'ok';
  } catch { /* leave unavailable */ }
  return h;
}
