import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { routeWeatherAll } from '../src/routewx.ts';
import { NOAA_NLAT, NOAA_NLON } from '../src/noaa.ts';

test('route weather samples the stored grid at each whole hour for every boat but the skipped one', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE grid_noaa (var TEXT, hour_utc TEXT, run_utc TEXT, data TEXT, PRIMARY KEY(var,hour_utc))`);
  const arr = Array.from({ length: NOAA_NLAT * NOAA_NLON }, (_, i) => i % 10);
  for (const h of ['2026-12-01T10:00', '2026-12-01T11:00']) db.prepare(`INSERT INTO grid_noaa VALUES (?,?,?,?)`).run('wind_speed_kn', h, 'r', JSON.stringify(arr));
  const t0 = Date.parse('2026-12-01T09:30:00Z') / 1000;
  const r = routeWeatherAll(db, [{ id: 'a', name: 'A', pts: [[t0, 20, -30], [t0 + 3600, 20.5, -31]] }, { id: 'hb', name: 'H', pts: [[t0, 20, -30]] }], 'hb');
  assert.deepEqual(Object.keys(r.boats), ['a']);
  assert.equal(r.boats.a.t.length, 2);
  assert.equal(r.boats.a.v.wind_speed_kn.length, 2);
});
