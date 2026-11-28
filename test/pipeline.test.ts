import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, insertFixes } from '../src/db.ts';
import { parseCsv, parseJson } from '../src/sources.ts';
import { backfill, journeyWithWeather, missingCellDays, snap } from '../src/weather.ts';

const csv = `boat,time_utc,lat,lon,sog_kn,cog_deg
Hummingbird,2026-11-22T14:00:00Z,27.95,-15.60,6.1,250
Hummingbird,2026-11-22T18:00:00Z,27.50,-16.40,7.0,248
Other,2026-11-22T18:00:00Z,27.60,-16.30,5.0,251
Hummingbird,2026-11-27T20:00:00Z,24.00,-25.00,7.5,260`;

const day = (iso: string) => iso.slice(0, 10);
const NOW = Date.parse('2026-11-28T00:00:00Z');

function mockFetch(calls: string[], opts: { failOcean?: boolean } = {}) {
  return async (url: string) => {
    calls.push(url);
    const u = new URL(url);
    const d = u.searchParams.get('start_date')!;
    const time = Array.from({ length: 24 }, (_, h) => `${d}T${String(h).padStart(2, '0')}:00`);
    const ocean = u.hostname.startsWith('marine');
    if (ocean && opts.failOcean) return { status: 400, json: async () => ({ error: true, reason: 'bad variable' }) };
    const hourly: any = { time };
    for (const v of (u.searchParams.get('hourly') ?? '').split(',')) {
      hourly[v] = time.map((_, h) => (v === 'ocean_current_velocity' ? null : 10 + h));
    }
    return { status: 200, json: async () => ({ hourly }) };
  };
}

test('csv parse, dedupe, UTC', () => {
  const db = openDb(':memory:');
  const fixes = parseCsv(csv);
  assert.equal(insertFixes(db, fixes), 4);
  assert.equal(insertFixes(db, fixes), 0, 'second insert adds nothing');
  const r = db.prepare('SELECT ts_utc FROM fixes WHERE boat=? ORDER BY ts_utc').get('Hummingbird') as any;
  assert.equal(r.ts_utc, '2026-11-22T14:00:00.000Z');
});

test('json mapping with epoch seconds and nested paths', () => {
  const body = { data: { p: [{ n: 'Hummingbird', t: 1795356000, pos: { la: 27.9, lo: -15.5 } }] } };
  const fx = parseJson(body, {
    type: 'json', location: 'x', recordsPath: 'data.p', timeFormat: 's',
    fields: { boat: 'n', time: 't', lat: 'pos.la', lon: 'pos.lo' },
  });
  assert.equal(fx[0].lat, 27.9);
  assert.match(fx[0].tsUtc, /Z$/);
});

test('bad coordinates are skipped, not stored', () => {
  const db = openDb(':memory:');
  assert.equal(insertFixes(db, [{ boat: 'H', tsUtc: '2026-11-22T00:00:00Z', lat: 95, lon: 0 }]), 0);
});

test('backfill fetches only missing cell-days, skips recent fixes, never re-fetches', async () => {
  const db = openDb(':memory:');
  insertFixes(db, parseCsv(csv));
  const realNow = Date.now;
  Date.now = () => NOW;
  try {
    const calls: string[] = [];
    const todo = missingCellDays(db, 'Hummingbird', NOW);
    // 2 old fixes => 2 cells x 4 sources; recent fix => 1 cell x 2 model-archive sources (reanalysis not yet published)
    assert.equal(todo.length, 10);
    const r1 = await backfill(db, 'Hummingbird', mockFetch(calls) as any);
    assert.equal(r1.ok, 10);
    assert.equal(calls.length, 10);
    const r2 = await backfill(db, 'Hummingbird', mockFetch(calls) as any);
    assert.equal(r2.requested, 0);
    assert.equal(calls.length, 10, 'no repeat requests');

    const j = journeyWithWeather(db, 'Hummingbird');
    assert.equal(j.length, 3);
    assert.equal((j[0].weather as any).wind_speed_kn, 24); // hour 14 -> 10+14
    assert.equal((j[0].weather as any).current_speed_kn, null, 'missing variable stays null');
    assert.equal((j[0].weather as any).sst_c, 24, 'sst from era5-atmos');
    assert.match((j[0].weather_provenance as any).swell_height_m, /model-archive/);
    assert.match(j[0].weather_kind!, /not measured/);
    assert.match(j[2].weather_status, /partial/);
    assert.ok((j[2].weather as any).swell_height_m != null, 'model-archive data available for recent fix');
    assert.equal((j[2].weather as any).wind_speed_kn, undefined, 'no wind until ERA5 is published');
  } finally { Date.now = realNow; }
});

test('API failure is logged, retried later, and other source still stored', async () => {
  const db = openDb(':memory:');
  insertFixes(db, parseCsv(csv));
  const realNow = Date.now;
  Date.now = () => NOW;
  try {
    const r = await backfill(db, 'Hummingbird', mockFetch([], { failOcean: true }) as any);
    assert.equal(r.ok, 2);           // atmosphere only (old cells)
    assert.equal(r.unavailable, 8);  // marine sources rejected: 3 x 2 old cells + 2 x 1 recent cell
    const j = journeyWithWeather(db, 'Hummingbird');
    assert.ok((j[0].weather as any).wind_speed_kn != null);
    assert.equal((j[0].weather as any).wave_height_m, undefined, 'no invented ocean values');
  } finally { Date.now = realNow; }
});

test('grid snap', () => { assert.equal(snap(27.95), 28); assert.equal(snap(-15.6), -15.5); });
void day;

import { decodeYbPositions } from '../src/yb.ts';
test('YB binary decoder: full record then compact delta record, newest first', () => {
  // flags=2 (dtf only), base=1000000
  const b = Buffer.alloc(5 + 4 + 16 + 8);
  let o = 0;
  b.writeUInt8(2, o); o += 1;
  b.writeUInt32BE(1_000_000, o); o += 4;
  b.writeUInt16BE(41, o); o += 2;        // team id
  b.writeUInt16BE(2, o); o += 2;         // 2 moments
  // full: dt=14400, lat=2500000 (25.0), lon=-3500000 (-35.0), dtf=5000 (flags bit2 => int32)
  b.writeUInt32BE(14400, o); o += 4;
  b.writeInt32BE(2_500_000, o); o += 4;
  b.writeInt32BE(-3_500_000, o); o += 4;
  b.writeInt32BE(5000, o); o += 4;
  // compact: 0x8000 | 3600 s earlier, dLat=-100, dLon=+200, dDtf=+7
  b.writeUInt16BE(0x8000 | 3600, o); o += 2;
  b.writeInt16BE(-100, o); o += 2;
  b.writeInt16BE(200, o); o += 2;
  b.writeInt16BE(7, o); o += 2;
  const t = decodeYbPositions(b.buffer.slice(b.byteOffset, b.byteOffset + o));
  assert.equal(t.length, 1);
  assert.equal(t[0].id, 41);
  assert.equal(t[0].moments[0].at, 1_014_400);
  assert.equal(t[0].moments[0].lat, 25);
  assert.equal(t[0].moments[1].at, 1_014_400 - 3600);
  assert.equal(t[0].moments[1].lat, 24.999);
  assert.equal(t[0].moments[1].lon, -34.998);
  assert.equal(t[0].moments[1].dtf, 5007);
});

test('unavailable recent days are retried after 6h; unavailable old days are not', () => {
  const db = openDb(':memory:');
  insertFixes(db, [
    { boat: 'H', tsUtc: '2026-11-22T10:00:00Z', lat: 28, lon: -15.5 },
    { boat: 'H', tsUtc: '2026-09-01T10:00:00Z', lat: 28, lon: -15.5 },
  ]);
  const now = Date.parse('2026-11-28T12:00:00Z');
  const log = db.prepare(`INSERT INTO weather_fetch_log VALUES (?,?,?,?,?,?,?)`);
  for (const s of ['era5-atmos', 'era5-ocean', 'mfwam-swell', 'smoc-current']) {
    log.run(s, 28, -15.5, '2026-11-22', 'unavailable', 'all values null', '2026-11-27T22:00:00Z'); // 14h ago
    log.run(s, 28, -15.5, '2026-09-01', 'unavailable', 'all values null', '2026-11-27T22:00:00Z');
  }
  const todo = missingCellDays(db, 'H', now);
  assert.ok(todo.every((x) => x.day === '2026-11-22'), 'only the recent day is retried');
  assert.equal(todo.length, 4);
  assert.equal(missingCellDays(db, 'H', Date.parse('2026-11-27T23:00:00Z')).length, 0, 'not before 6h');
});

test('two teams with the same name keep separate tracks', () => {
  const db = openDb(':memory:');
  insertFixes(db, [
    { boat: 'Aquila', boatId: '23', tsUtc: '2026-11-22T10:00:00Z', lat: 28, lon: -15 },
    { boat: 'Aquila', boatId: '99', tsUtc: '2026-11-22T10:00:00Z', lat: 29, lon: -16 },
  ]);
  assert.equal((db.prepare('SELECT count(*) n FROM fixes').get() as any).n, 2);
});
