import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { copyFileSync, mkdirSync } from 'node:fs';
import { openDb } from '../src/db.ts';
import { refreshGrid, gridMeta, getGrid, NPTS, NLAT, NLON, gridPoints } from '../src/grid.ts';
import { createApp } from '../src/server.ts';
import { fakeOpenMeteo } from './helpers.ts';

test('grid refresh stores hourly layers, converts current to knots, keeps nulls', async () => {
  const db = openDb(':memory:');
  const calls: string[] = [];
  const r = await refreshGrid(db, fakeOpenMeteo(calls) as any, { pauseMs: 0 });
  assert.equal(r.problems.length, 0);
  assert.equal(r.hours, 144);
  const batches = Math.ceil(NPTS / 100);
  assert.equal(calls.length, batches * 2);
  const meta = gridMeta(db);
  assert.equal(meta.hours.length, 144);
  assert.equal(meta.grid.nlat, NLAT);
  const g = getGrid(db, ['wind_speed_kn', 'current_speed_kn', 'wave_height_m', 'bogus'], '2026-11-27T05:30:00Z');
  assert.equal(g.hour, '2026-11-27T05:00');
  assert.equal(g.data.wind_speed_kn!.length, NPTS);
  assert.equal(g.data.bogus, undefined);
  const pts = gridPoints();
  const landIdx = pts.findIndex((p) => p.lat === 48 && p.lon === -4);
  assert.equal(g.data.wave_height_m![landIdx], null, 'land stays null, not invented');
  assert.notEqual(g.data.wind_speed_kn![landIdx], null);
  const k = pts.findIndex((p) => p.lat === 20 && p.lon === -40);
  assert.ok(Math.abs(g.data.current_speed_kn![k]! - (1.8 + 3 * Math.sin(-4)) / 1.852) < 0.01, 'km/h -> kn');
});

test('failed API leaves existing grid hours untouched', async () => {
  const db = openDb(':memory:');
  await refreshGrid(db, fakeOpenMeteo() as any, { pauseMs: 0 });
  const before = getGrid(db, ['wind_speed_kn'], '2026-11-27T05:00Z').data.wind_speed_kn;
  const bad = async () => ({ status: 400, json: async () => ({ error: true, reason: 'nope' }) });
  const r = await refreshGrid(db, bad as any, { pauseMs: 0, retryMs: 0 });
  assert.ok(r.problems.length >= 1);
  assert.deepEqual(getGrid(db, ['wind_speed_kn'], '2026-11-27T05:00Z').data.wind_speed_kn, before);
});

test('HTTP API: status, tracks, journey, grid, static, read-only', async () => {
  mkdirSync('data', { recursive: true });
  const dbPath = process.env.TEST_REAL_DB ?? 'data/test-api.sqlite';
  if (!process.env.TEST_REAL_DB) {
    const db = openDb(dbPath);
    db.prepare(`INSERT OR IGNORE INTO fixes (boat, boat_id, ts_utc, lat, lon, first_seen_utc) VALUES ('Hummingbird','41','2026-11-22T10:00:00.000Z',28.1,-15.4,'x')`).run();
    db.prepare(`INSERT OR IGNORE INTO fixes (boat, boat_id, ts_utc, lat, lon, first_seen_utc) VALUES ('Hummingbird','41','2026-11-22T14:00:00.000Z',27.9,-16.0,'x')`).run();
    await refreshGrid(db, fakeOpenMeteo() as any, { pauseMs: 0 });
    db.close();
  }
  const app = createApp({ dbPath, webDir: 'web/dist', boat: 'Hummingbird' });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  const port = (app.address() as any).port;
  const get = (p: string, method = 'GET') => new Promise<{ s: number; b: string }>((res, rej) => {
    http.request({ port, path: p, method, host: '127.0.0.1' }, (r) => { let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => res({ s: r.statusCode!, b })); }).on('error', rej).end();
  });
  try {
    const st = JSON.parse((await get('/api/status')).b);
    assert.equal(st.boat, 'Hummingbird');
    assert.ok(st.fixes >= 2);
    const tr = JSON.parse((await get('/api/tracks')).b);
    const hb = tr.boats.find((b: any) => b.name === 'Hummingbird');
    assert.ok(hb.pts.length >= 2);
    assert.ok(hb.pts[0][0] < hb.pts[1][0], 'ascending time');
    const j = JSON.parse((await get('/api/journey')).b);
    assert.ok(Array.isArray(j) && j.length >= 2);
    assert.ok('weather_status' in j[0]);
    const m = JSON.parse((await get('/api/grid/meta')).b);
    assert.ok(m.hours.length > 0);
    const gr = JSON.parse((await get(`/api/grid?vars=wind_speed_kn,wind_dir_deg&t=${m.hours[3]}Z`)).b);
    assert.equal(gr.data.wind_speed_kn.length, NPTS);
    assert.equal((await get('/api/grid?vars=x')).s, 400);
    assert.equal((await get('/api/status', 'POST')).s, 405);
    const trav = await get('/..%2f..%2f..%2fetc/passwd');
    assert.ok(!/root:/.test(trav.b), 'no path traversal');
    assert.ok(!/root:/.test((await get('/../../../../etc/passwd')).b));
  } finally { app.close(); }
});
