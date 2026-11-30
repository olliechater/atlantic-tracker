import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { atmUrl, convert, cycles, FINE_NPTS, getNoaaFine, getNoaaGrid, rleDecode, rleEncode, NOAA_GRID, NOAA_NLON, NOAA_NPTS, noaaMeta, refreshNoaa, waveUrl, type Decoder } from '../src/noaa.ts';

const fakeGrib = new Uint8Array(200).fill(1); fakeGrib.set([0x47, 0x52, 0x49, 0x42]);
const lat = (k: number) => NOAA_GRID.latMin + Math.floor(k / NOAA_NLON) * 2, lon = (k: number) => NOAA_GRID.lonMin + (k % NOAA_NLON) * 2;
const col = (fn: (k: number) => number | null) => Array.from({ length: NOAA_NPTS }, (_, k) => fn(k));
// a decoder that "reads" the fake files and returns SI-unit fields like tools/grib2grid.py does
const decode: Decoder = async (jobs) => {
  const out: Record<string, Record<string, (number | null)[]>> = {};
  for (const j of jobs) {
    const s = (out[j.fh] ??= {});
    if (j.kind === 'atm') Object.assign(s, { u10: col(() => 3), v10: col(() => 4), gust: col(() => 10), prmsl: col((k) => 100000 + lon(k) * 100), t2: col((k) => 273.15 + lat(k)), tcc: col(() => 50), prate_fine: Array.from({ length: FINE_NPTS }, (_, k) => (k % 7 === 0 ? 3 : 0)), prate: col(() => j.fh * 0.0001), cape: col(() => 200), tsfc: col(() => 290.15) });
    else Object.assign(s, { hs: col((k) => (lat(k) > 60 ? null : 2.5)), tp: col(() => 8), dp: col(() => 270), sh: col(() => 1.5), sp: col(() => 11), sd: col(() => 300) });
  }
  return out;
};
const NOW = Date.parse('2026-11-30T13:00:00Z');

test('latest cycle is a 6-hourly run at least ~4 h old', () => {
  assert.equal(cycles(NOW, 2).map((d) => d.toISOString()).join(), '2026-11-30T06:00:00.000Z,2026-11-30T00:00:00.000Z');
});
test('request urls cover the grid region and the right files', () => {
  const c = cycles(NOW, 1)[0];
  assert.ok(atmUrl(c, 7).includes('gfs.t06z.pgrb2.0p25.f007') && atmUrl(c, 7).includes(`toplat=${NOAA_GRID.latMax}`) && atmUrl(c, 7).includes(`leftlon=${NOAA_GRID.lonMin}`));
  assert.ok(waveUrl(c, 7).includes('gfswave.t06z.global.0p25.f007.grib2') && waveUrl(c, 7).includes('var_SWELL=on'));
});
test('converts SI model fields to knots / hPa / degC / mm and keeps sea temperature to sea points', () => {
  const o = convert({ u10: [3, null], v10: [4, null], gust: [10, 10], prmsl: [101300, 101300], t2: [293.15, 273.15], tcc: [49.6, 0], prate: [0.0002, -0.0001], cape: [200, 0], tsfc: [290.15, 280], hs: [2.5, null], sh: [1.5, 1.5] });
  assert.equal(o.wind_speed_kn[0], 9.7); assert.equal(o.wind_dir_deg[0], 217); assert.equal(o.wind_speed_kn[1], null);
  assert.equal(o.wind_gust_kn[0], 19.4); assert.equal(o.pressure_hpa[0], 1013); assert.equal(o.air_temp_c[0], 20); assert.equal(o.cloud_pct[0], 50);
  assert.equal(o.precip_mm[0], 0.72); assert.equal(o.precip_mm[1], 0); assert.equal(o.swell_height_m[1], 1.5);
  assert.equal(o.sst_c[0], 17); assert.equal(o.sst_c[1], null);
  assert.ok(!('current_speed_kn' in o));
});
test('stores a whole cycle, then does nothing until a newer one exists', async () => {
  const db = new DatabaseSync(':memory:');
  const asked: string[] = [];
  const download = async (u: string) => { asked.push(u); return fakeGrib; };
  const r = await refreshNoaa(db, { nowMs: NOW, pauseMs: 0, download, decode, hours: 30 });
  assert.equal(r.problems.length, 0, r.problems.join(';')); assert.equal(r.hours, 31);
  const meta = noaaMeta(db); assert.equal(meta.hours.length, 31); assert.equal(meta.hours[0], '2026-11-30T06:00'); assert.equal(meta.latestRunUtc, '2026-11-30T06:00:00.000Z');
  assert.ok(!meta.vars.includes('current_speed_kn') && meta.vars.includes('wave_height_m') && meta.vars.includes('sst_c'));
  const g = getNoaaGrid(db, ['wind_speed_kn', 'precip_mm', 'pressure_hpa', 'sst_c', 'wave_height_m'], '2026-11-30T08:00:00Z');
  const at = (a: (number | null)[] | null, la: number, lo: number) => a![((la - NOAA_GRID.latMin) / 2) * NOAA_NLON + (lo - NOAA_GRID.lonMin) / 2];
  assert.equal(at(g.data.wind_speed_kn, 20, -40), 9.7); assert.equal(at(g.data.precip_mm, 20, -40), 0.72); assert.equal(at(g.data.pressure_hpa, 0, 0), 1000);
  assert.equal(at(g.data.wave_height_m, 62, -40), null); assert.equal(at(g.data.sst_c, 20, -40), 17);
  const n = asked.length;
  const again = await refreshNoaa(db, { nowMs: NOW + 3600_000, pauseMs: 0, download, decode, hours: 30 });
  assert.ok(again.upToDate && asked.length === n, 'same cycle is not downloaded again');
  const next = await refreshNoaa(db, { nowMs: NOW + 6 * 3600_000, pauseMs: 0, download, decode, hours: 30 });
  assert.equal(next.hours, 31); assert.equal(noaaMeta(db).latestRunUtc, '2026-11-30T12:00:00.000Z'); assert.ok(noaaMeta(db).hours.length > 31);
});
test('falls back to the previous cycle when the newest is not published yet; waves optional', async () => {
  const db = new DatabaseSync(':memory:');
  const download = async (u: string) => (u.includes('gfs.20261130%2F06') || u.includes('gfswave') ? null : fakeGrib);
  const r = await refreshNoaa(db, { nowMs: NOW, pauseMs: 0, download, decode, hours: 3 });
  assert.equal(r.hours, 4); assert.equal(noaaMeta(db).hours[0], '2026-11-30T00:00');
  assert.ok(r.problems.some((p) => p.includes('not published')) && r.problems.some((p) => p.includes('waves')));
  assert.ok(!noaaMeta(db).vars.includes('wave_height_m'));
});
test('a decoder failure is reported and stored nothing', async () => {
  const db = new DatabaseSync(':memory:');
  const r = await refreshNoaa(db, { nowMs: NOW, pauseMs: 0, download: async () => fakeGrib, decode: async () => { throw new Error('python decode failed: no eccodes'); }, hours: 2 });
  assert.equal(r.hours, 0); assert.ok(r.problems[0].includes('no eccodes')); assert.equal(noaaMeta(db).hours.length, 0);
});
const py = spawnSync('python3', ['-c', 'import eccodes, numpy']);
test('tools/grib2grid.py resamples a real GRIB2 file onto the 2-degree grid', { skip: py.status !== 0 && 'python eccodes/numpy not installed' }, () => {
  const make = `
import numpy as np
from eccodes import *
h=codes_grib_new_from_samples('regular_ll_sfc_grib2')
codes_set(h,'Ni',761); codes_set(h,'Nj',449)
codes_set(h,'latitudeOfFirstGridPointInDegrees',76.0); codes_set(h,'latitudeOfLastGridPointInDegrees',-36.0)
codes_set(h,'longitudeOfFirstGridPointInDegrees',230.0); codes_set(h,'longitudeOfLastGridPointInDegrees',60.0)
codes_set(h,'iDirectionIncrementInDegrees',0.25); codes_set(h,'jDirectionIncrementInDegrees',0.25); codes_set(h,'jScansPositively',0)
codes_set(h,'shortName','2t'); codes_set(h,'typeOfLevel','heightAboveGround'); codes_set(h,'level',2)
la=76-0.25*np.arange(449); LA,_=np.meshgrid(la,np.arange(761),indexing='ij')
codes_set(h,'bitmapPresent',0); codes_set_values(h,(273.15+LA).flatten())
codes_write(h,open('/tmp/_t2.grb','wb'))`;
  assert.equal(spawnSync('python3', ['-c', make]).status, 0);
  const out = '/tmp/_t2.json';
  const r = spawnSync('python3', ['tools/grib2grid.py', out, String(NOAA_GRID.latMin), String(NOAA_GRID.latMax), String(NOAA_GRID.lonMin), String(NOAA_GRID.lonMax), String(NOAA_GRID.step), 'atm:/tmp/_t2.grb:3'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const t2 = JSON.parse(readFileSync(out, 'utf8'))['3'].t2 as number[];
  assert.equal(t2.length, NOAA_NPTS); assert.equal(t2[0], 237.15); assert.equal(t2[NOAA_NPTS - 1], 349.15);
});
test('tools/grib2grid.py also produces the native 0.25-degree rain lattice (integers of 0.05 mm/h)', { skip: py.status !== 0 && 'python eccodes/numpy not installed' }, () => {
  const make = `
import numpy as np
from eccodes import *
h=codes_grib_new_from_samples('regular_ll_sfc_grib2')
codes_set(h,'Ni',761); codes_set(h,'Nj',449)
codes_set(h,'latitudeOfFirstGridPointInDegrees',76.0); codes_set(h,'latitudeOfLastGridPointInDegrees',-36.0)
codes_set(h,'longitudeOfFirstGridPointInDegrees',230.0); codes_set(h,'longitudeOfLastGridPointInDegrees',60.0)
codes_set(h,'iDirectionIncrementInDegrees',0.25); codes_set(h,'jDirectionIncrementInDegrees',0.25); codes_set(h,'jScansPositively',0)
codes_set(h,'shortName','prate'); codes_set(h,'typeOfLevel','surface')
codes_set(h,'bitmapPresent',0); codes_set_values(h,np.full(761*449,0.0001))
codes_write(h,open('/tmp/_pr.grb','wb'))`;
  assert.equal(spawnSync('python3', ['-c', make]).status, 0);
  const out = '/tmp/_pr.json';
  const r = spawnSync('python3', ['tools/grib2grid.py', out, String(NOAA_GRID.latMin), String(NOAA_GRID.latMax), String(NOAA_GRID.lonMin), String(NOAA_GRID.lonMax), String(NOAA_GRID.step), 'atm:/tmp/_pr.grb:0'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const f = JSON.parse(readFileSync(out, 'utf8'))['0'];
  assert.equal(f.prate_fine.length, FINE_NPTS); assert.equal(f.prate_fine[1000], 7); // 0.0001 kg/m2/s = 0.36 mm/h = 7 x 0.05
  assert.equal(f.prate.length, NOAA_NPTS);
});
test('back-fills missing past hours hourly from f000-f005 of the cycle that started them, newest first, within a budget', async () => {
  const db = new DatabaseSync(':memory:');
  const asked: string[] = [];
  const download = async (u: string) => { asked.push(u); return fakeGrib; };
  const fromMs = Date.parse('2026-11-29T00:00:00Z');
  const r = await refreshNoaa(db, { nowMs: NOW, pauseMs: 0, download, decode, hours: 2, fromMs, maxBackfillHours: 12 });
  assert.equal(r.backfilled, 12); // budget: the 2 newest cycles (00z Nov 30 and 18z Nov 29)
  assert.equal(noaaMeta(db).hours[0], '2026-11-29T18:00');
  const r2 = await refreshNoaa(db, { nowMs: NOW, pauseMs: 0, download, decode, hours: 2, fromMs, maxBackfillHours: 100 });
  assert.equal(r2.backfilled, 18); assert.ok(r2.upToDate);
  const hs = noaaMeta(db).hours; assert.equal(hs[0], '2026-11-29T00:00');
  for (let i = 1; i < hs.length; i++) assert.equal(Date.parse(hs[i] + ':00Z') - Date.parse(hs[i - 1] + ':00Z'), 3600_000, `no gap before ${hs[i]}`);
  const r3 = await refreshNoaa(db, { nowMs: NOW, pauseMs: 0, download, decode, hours: 2, fromMs, maxBackfillHours: 100 });
  assert.equal(r3.backfilled, 0);
});
test('a cycle that NOMADS no longer keeps is skipped, not fatal', async () => {
  const db = new DatabaseSync(':memory:');
  const download = async (u: string) => (u.includes('gfs.20261129') ? null : fakeGrib);
  const r = await refreshNoaa(db, { nowMs: NOW, pauseMs: 0, download, decode, hours: 2, fromMs: Date.parse('2026-11-29T00:00:00Z'), maxBackfillHours: 100 });
  assert.ok(r.problems.some((p) => p.includes('no longer on NOMADS')) && r.backfilled === 6);
});

test('stores the finer 0.5-degree rain grid per hour and describes it in the meta', async () => {
  const db = new DatabaseSync(':memory:');
  await refreshNoaa(db, { nowMs: NOW, pauseMs: 0, download: async () => fakeGrib, decode, hours: 2 });
  const f = getNoaaFine(db, '2026-11-30T07:00:00Z');
  assert.equal(f.enc, 'rle'); const dv = rleDecode(f.v as number[]); assert.equal(dv.length, FINE_NPTS); assert.equal(dv[0], 3); assert.equal(dv[1], 0); assert.equal(f.unit, 0.05);
  assert.deepEqual(rleDecode(rleEncode([0, 0, 0, 4, 0, 2, 2, 0, 0])), [0, 0, 0, 4, 0, 2, 2, 0, 0]);
  const m = noaaMeta(db); assert.equal(m.fine.step, 0.25); assert.equal(m.fine.nlat * m.fine.nlon, FINE_NPTS); assert.equal(m.fine.hours.length, 3);
  assert.ok(!m.vars.includes('precip_fine'));
  assert.equal(getNoaaFine(db, '2026-12-25T00:00:00Z').v, null);
});
