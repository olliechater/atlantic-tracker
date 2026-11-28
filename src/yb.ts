import type { Fix } from './db.ts';
import type { PositionSource } from './sources.ts';

/**
 * Decoder for YB viewer "BIN/<race>/AllPositions3" (and LatestPositions3) files.
 * Ported from the public viewer's own client code. UNOFFICIAL format: it may change without notice.
 *
 * Layout (big-endian):
 *   byte0 flags: 1=alt 2=dtf 4=lap 8=pc (all of 1|4|8 => 64-bit group counts, other flags cleared)
 *   uint32 baseTime (unix s)
 *   repeat: uint16 teamId, count (uint16 | uint64), then `count` moments, newest first.
 *   moment: first byte bit7 set => compact delta record vs previous moment
 *           (uint16 time-delta&0x7fff, int16 dLat, int16 dLon, [int16 alt], [int16 dDtf, uint8 lap], [int16 pc])
 *           else full record (uint32 t-baseTime, int32 lat, int32 lon, [int16 alt], [int32 dtf, uint8 lap], [int32 pc]).
 *   lat/lon are degrees*1e5.
 */
export interface YbMoment { at: number; lat: number; lon: number; alt?: number; dtf?: number; lap?: number; pc?: number }
export interface YbTrack { id: number; moments: YbMoment[] }

export function decodeYbPositions(buf: ArrayBuffer): YbTrack[] {
  const e = new DataView(buf);
  if (buf.byteLength < 5) return [];
  const flags = e.getUint8(0);
  let hasAlt = (flags & 1) === 1;
  const hasDtf = (flags & 2) === 2;
  let hasLap = (flags & 4) === 4;
  let hasPc = (flags & 8) === 8;
  const wide = hasPc && hasLap && hasAlt;
  if (wide) { hasPc = false; hasLap = false; hasAlt = false; }
  const base = e.getUint32(1);
  let p = 5;
  const out: YbTrack[] = [];
  while (p < buf.byteLength) {
    const id = e.getUint16(p); p += 2;
    let count: number;
    if (wide) { count = Number(e.getBigUint64(p)); p += 8; } else { count = e.getUint16(p); p += 2; }
    const moments: any[] = new Array(count);
    let prev: any = {};
    for (let i = 0; i < count; i++) {
      const m: any = {};
      if ((e.getUint8(p) & 128) === 128) {
        const dt = e.getUint16(p) & 32767; p += 2;
        const dLat = e.getInt16(p); p += 2;
        const dLon = e.getInt16(p); p += 2;
        if (hasAlt) { m.alt = e.getInt16(p); p += 2; }
        if (hasDtf) {
          const dd = e.getInt16(p); p += 2;
          m.dtf = (prev.dtf ?? 0) + dd;
          if (hasLap) { m.lap = e.getUint8(p); p += 1; }
        }
        let pcDelta = 0;
        if (hasPc) { pcDelta = e.getInt16(p) / 32000; p += 2; }
        m.lat = (prev.lat ?? 0) + dLat;
        m.lon = (prev.lon ?? 0) + dLon;
        m.at = (prev.at ?? 0) - dt;
        if (hasPc) m.pc = (prev.pc ?? 0) + pcDelta;
      } else {
        const dt = e.getUint32(p); p += 4;
        m.lat = e.getInt32(p); p += 4;
        m.lon = e.getInt32(p); p += 4;
        if (hasAlt) { m.alt = e.getInt16(p); p += 2; }
        if (hasDtf) {
          m.dtf = e.getInt32(p); p += 4;
          if (hasLap) { m.lap = e.getUint8(p); p += 1; }
        }
        if (hasPc) { m.pc = e.getInt32(p) / 21e6; p += 4; }
        m.at = base + dt;
      }
      moments[i] = m;
      prev = m;
    }
    for (const m of moments) { m.lat /= 1e5; m.lon /= 1e5; }
    out.push({ id, moments });
  }
  return out;
}

/** Position source for a YB race viewer, e.g. base 'https://pro.yb.tl', race 'arc2026'. */
export function ybSource(base: string, race: string, userAgent = 'personal-race-tracker/0.1 (single user, 4-hourly)', boatFilter?: string[]): PositionSource {
  const get = async (path: string) => {
    const res = await fetch(`${base}/${path}`, { headers: { 'User-Agent': userAgent }, cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
    return res.arrayBuffer();
  };
  return {
    name: `yb:${base}/${race}`,
    async fetchFixes(): Promise<Fix[]> {
      const setupBuf = await get(`JSON/${race}/RaceSetup`);
      const setup = JSON.parse(new TextDecoder('iso-8859-1').decode(setupBuf));
      const names = new Map<number, string>(setup.teams.map((t: any) => [t.id, t.name]));
      const tracks = decodeYbPositions(await get(`BIN/${race}/AllPositions3`));
      const want = boatFilter?.map((b) => b.toLowerCase());
      const fixes: Fix[] = [];
      for (const t of tracks) {
        const name = names.get(t.id) ?? `team-${t.id}`;
        if (want && !want.includes(name.toLowerCase())) continue;
        for (const m of t.moments) {
          fixes.push({
            boat: name, boatId: String(t.id), tsUtc: new Date(m.at * 1000).toISOString(),
            lat: m.lat, lon: m.lon, sog: null, cog: null,
            raw: { dtf: m.dtf, lap: m.lap, pc: m.pc, alt: m.alt },
          });
        }
      }
      return fixes;
    },
  };
}
