import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { cycles, getNoaaGrid, NOAA_GRID, NOAA_NLAT, NOAA_NLON, noaaMeta, parseAscii, refreshNoaa, runs } from '../src/noaa.ts';

const LAT = Array.from({ length: 721 }, (_, i) => -90 + i * 0.25), LON = Array.from({ length: 1440 }, (_, i) => i * 0.25);
const val: Record<string, (lat: number, lon: number, t: number) => number> = {
  ugrd10m: () => 3, vgrd10m: () => 4, gustsfc: () => 10, prmslmsl: (_a, lo) => 100000 + lo * 100, tmp2m: (la) => 273.15 + la,
  tcdcclm: () => 50, pratesfc: (_a, _b, t) => t * 0.0001, capesfc: () => 200, tmpsfc: () => 290.15,
  htsgwsfc: (la) => (la > 60 ? NaN : 2.5), perpwsfc: () => 8, dirpwsfc: () => 270, swell_1: () => 1.5, swper_1: () => 11, swdir_1: () => 300,
};
const fake = async (url: string) => {
  const q = url.split('.ascii?')[1];
  if (!url.includes('gfs_0p25_1hr') && !url.includes('gfswave')) return { status: 404, text: async () => '' };
  if (q === 'lat') return { status: 200, text: async () => `lat, [721]\n${LAT.join(', ')}\n` };
  if (q === 'lon') return { status: 200, text: async () => `lon, [1440]\n${LON.join(', ')}\n` };
  const m = /^(\w+)\[0:(\d+)\]\[(\d+):(\d+):(\d+)\]\[(\d+):(\d+):(\d+)\]$/.exec(q)!;
  const [, name, tmax, la0, sla, la1, lo0, slo, lo1] = m;
  const f = val[name]; if (!f) return { status: 404, text: async () => '' };
  const las: number[] = [], los: number[] = [];
  for (let i = +la0; i <= +la1; i += +sla) las.push(i); for (let i = +lo0; i <= +lo1; i += +slo) los.push(i);
  let out = `${name}, [${+tmax + 1}][${las.length}][${los.length}]\n`;
  for (let t = 0; t <= +tmax; t++) las.forEach((la, li) => { out += `[${t}][${li}], ${los.map((lo) => { const v = f(LAT[la], LON[lo], t); return Number.isNaN(v) ? '9.999E20' : v; }).join(', ')}\n`; });
  return { status: 200, text: async () => out + '\ntime, [121]\n1, 2\n' };
};

test('parses OPeNDAP ascii arrays and axes', () => {
  const r = parseAscii('v, [2][2][3]\n[0][0], 1, 2, 3\n[0][1], 4, 9.999E20, 6\n[1][0], 7, 8, 9\n[1][1], 1, 1, 1\n\nlat, [3]\n-1, 0, 1\n');
  assert.equal(r.arrays.v.rows.get('0,1')![0], 4); assert.ok(Number.isNaN(r.arrays.v.rows.get('0,1')![1])); assert.deepEqual(r.axes.lat, [-1, 0, 1]);
});
test('index runs split where the grid wraps past 360', () => {
  assert.deepEqual(runs([1040, 1048, 1432, 0, 8, 104], 8), [[1040, 1048], [1432, 1432], [0, 8], [104, 104]]);
});
test('latest cycle is a 6-hourly run at least ~4 h old', () => {
  assert.equal(cycles(Date.parse('2026-11-30T13:00:00Z'), 2).map((d) => d.toISOString()).join(), '2026-11-30T06:00:00.000Z,2026-11-30T00:00:00.000Z');
});
test('builds the 2-degree grid with converted units and sea-only sst', async () => {
  const db = new DatabaseSync(':memory:');
  const r = await refreshNoaa(db, fake as any, { nowMs: Date.parse('2026-11-30T13:00:00Z'), pauseMs: 0 });
  assert.equal(r.problems.length, 0, r.problems.join(';')); assert.equal(r.hours, 121);
  const meta = noaaMeta(db); assert.equal(meta.hours.length, 121); assert.equal(meta.hours[0], '2026-11-30T06:00');
  assert.ok(!meta.vars.includes('current_speed_kn') && meta.vars.includes('wave_height_m') && meta.vars.includes('sst_c'));
  const g = getNoaaGrid(db, ['wind_speed_kn', 'wind_dir_deg', 'air_temp_c', 'pressure_hpa', 'precip_mm', 'sst_c', 'wave_height_m'], '2026-11-30T08:00:00Z');
  const at = (a: (number | null)[] | null, lat: number, lon: number) => a![((lat - NOAA_GRID.latMin) / 2) * NOAA_NLON + (lon - NOAA_GRID.lonMin) / 2];
  assert.equal(g.data.wind_speed_kn!.length, NOAA_NLAT * NOAA_NLON);
  assert.equal(at(g.data.wind_speed_kn, 20, -40), 9.7); assert.equal(at(g.data.wind_dir_deg, 20, -40), 217);
  assert.equal(at(g.data.air_temp_c, 30, -50), 30); assert.equal(at(g.data.air_temp_c, -10, 26), -10);
  assert.equal(at(g.data.pressure_hpa, 0, -2), 1358); assert.equal(at(g.data.pressure_hpa, 0, 0), 1000); assert.equal(at(g.data.pressure_hpa, 0, 20), 1020); assert.equal(at(g.data.pressure_hpa, 0, -100), 1260);
  assert.equal(at(g.data.precip_mm, 10, -30), 0.72); // t=2 -> 2*0.0001*3600
  assert.equal(at(g.data.wave_height_m, 20, -40), 2.5); assert.equal(at(g.data.wave_height_m, 62, -40), null);
  assert.equal(at(g.data.sst_c, 20, -40), 17); assert.equal(at(g.data.sst_c, 62, -40), null);
});
test('falls back to the previous cycle when the newest is not published yet', async () => {
  const db = new DatabaseSync(':memory:');
  const only = async (u: string) => (u.includes('gfs20261130/gfs_0p25_1hr_06z') ? { status: 404, text: async () => '' } : (fake as any)(u));
  const r = await refreshNoaa(db, only as any, { nowMs: Date.parse('2026-11-30T13:00:00Z'), pauseMs: 0 });
  assert.equal(r.hours, 121); assert.equal(noaaMeta(db).hours[0], '2026-11-30T00:00'); assert.ok(r.problems.some((p) => p.includes('06z')));
});
