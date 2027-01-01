/**
 * Static-site updater for GitHub Actions (free hosting, no always-on server).
 *   node --experimental-strip-types src/ci.ts <siteDir> [siteUrl]
 * The previously published site is the only persistent state: it is downloaded, merged with fresh YB positions
 * and a fresh weather grid, and re-exported as plain JSON files under <siteDir>/data/.
 */
import { mkdirSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { openDb, insertFixes } from './db.ts';
import { pollOnce } from './poll.ts';
import { fetchHazards } from './hazards.ts';
import { restoreSat, updateSat, writeSatIndex } from './sat.ts';
import { journeyFilled } from './journey.ts';
import { routeWeatherAll } from './routewx.ts';
import { FINE_NPTS, getNoaaFine, rleDecode, getNoaaGrid, initNoaaTables, noaaMeta, NOAA_NPTS, NOAA_VARS, refreshNoaa } from './noaa.ts';
import { ALL_VARS, gridMeta, getGrid, initGridTables, lastGridRun, planPastDays, refreshGrid } from './grid.ts';

const outDir = process.argv[2] ?? 'site';
const siteUrl = (process.argv[3] ?? '').replace(/\/$/, '');
const cfg = JSON.parse(readFileSync('config.json', 'utf8')) as { boat: string; endDate?: string };
// endDate is a date (end of that day) or a full UTC timestamp. Tracking stops the day after it; the site then stays published as an archive.
const archived = !!cfg.endDate && Date.now() > Date.parse(cfg.endDate.length > 10 ? cfg.endDate : cfg.endDate + 'T23:59:59Z') + 86400_000;
const dataDir = path.join(outDir, 'data');
const hourFile = (h: string) => h.replace(/:/g, '-') + '.json';

async function getPrev<T>(rel: string, required = false): Promise<T | null> {
  if (!siteUrl) return null;
  let last = '';
  for (let a = 0; a < 6; a++) { // GitHub Pages answers 503 now and then: retry before giving up
    if (a) await new Promise((r) => setTimeout(r, 2000 * a));
    try {
      const r = await fetch(`${siteUrl}/data/${rel}?t=${Date.now()}`, { signal: AbortSignal.timeout(60000) });
      if (r.status === 404) return null;
      if (r.ok) return (await r.json()) as T;
      last = `HTTP ${r.status}`;
    } catch (e: any) { last = String(e?.message ?? e); }
  }
  throw new Error(`restore ${rel}: ${last}`); // never publish over good data with a partial restore
}

async function restore(db: ReturnType<typeof openDb>) {
  initGridTables(db);
  const tracks = await getPrev<{ boats: { id: string; name: string; pts: [number, number, number][] }[] }>('tracks.json');
  if (!tracks) { console.log('no previous site data: starting fresh'); return; }
  let n = 0;
  for (const b of tracks.boats) {
    n += insertFixes(db, b.pts.map(([t, lat, lon]) => ({ boat: b.name, boatId: b.id, tsUtc: new Date(t * 1000).toISOString(), lat, lon })));
  }
  const wc = await getPrev<{ hourly: any[]; fetchLog: any[] }>('weather-cache.json');
  if (wc) {
    const h = db.prepare(`INSERT OR IGNORE INTO weather_hourly VALUES (?,?,?,?,?,?,?)`);
    const f = db.prepare(`INSERT OR IGNORE INTO weather_fetch_log VALUES (?,?,?,?,?,?,?)`);
    db.exec('BEGIN');
    for (const r of wc.hourly) h.run(r.source, r.kind, r.cell_lat, r.cell_lon, r.hour_utc, r.vars_json, r.fetched_utc);
    for (const r of wc.fetchLog) f.run(r.source, r.cell_lat, r.cell_lon, r.day_utc, r.status, r.detail, r.attempted_utc);
    db.exec('COMMIT');
  }
  const meta = await getPrev<{ hours: string[]; latestRunUtc: string | null }>('grid-meta.json');
  let gh = 0;
  if (meta) {
    const ins = db.prepare(`INSERT OR REPLACE INTO grid_hourly VALUES (?,?,?,?)`);
    const queue = [...meta.hours];
    const worker = async () => {
      for (let h = queue.shift(); h; h = queue.shift()) {
        const g = await getPrev<{ hour: string; runUtc: string | null; data: Record<string, unknown> }>(`grid/${hourFile(h)}`);
        if (!g) continue;
        for (const [v, arr] of Object.entries(g.data)) if (arr) ins.run(v, g.hour, g.runUtc ?? meta.latestRunUtc ?? new Date().toISOString(), JSON.stringify(arr));
        gh++;
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    if (meta.latestRunUtc) db.prepare(`INSERT INTO grid_log (ran_utc, status, detail) VALUES (?,?,?)`).run(meta.latestRunUtc, 'ok', 'restored');
  }
  const nmeta = await getPrev<{ hours: string[]; latestRunUtc: string | null; fine?: { hours: string[] } }>('noaa/grid-meta.json');
  let nh = 0;
  if (nmeta) {
    initNoaaTables(db);
    const ins = db.prepare(`INSERT OR REPLACE INTO grid_noaa VALUES (?,?,?,?)`);
    const queue = [...nmeta.hours];
    const worker = async () => {
      for (let h = queue.shift(); h; h = queue.shift()) {
        const g = await getPrev<{ hour: string; runUtc: string | null; data: Record<string, unknown> }>(`noaa/grid/${hourFile(h)}`);
        if (!g) continue;
        for (const [v, arr] of Object.entries(g.data)) if (Array.isArray(arr) && arr.length === NOAA_NPTS) ins.run(v, g.hour, g.runUtc ?? nmeta.latestRunUtc ?? new Date().toISOString(), JSON.stringify(arr)); // other sizes = an older grid
        if (nmeta.fine?.hours?.includes(h)) { // the finer 0.5-degree rain grid of that hour
          const f = await getPrev<{ hour: string; runUtc: string | null; v: unknown }>(`noaa/rain/${hourFile(h)}`);
          const fv = f && Array.isArray(f.v) ? rleDecode(f.v as number[]) : null;
          if (f && fv && fv.length === FINE_NPTS) ins.run('precip_fine', f.hour, f.runUtc ?? nmeta.latestRunUtc ?? new Date().toISOString(), JSON.stringify(fv));
        }
        nh++;
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
  }
  console.log(`restored ${n} fixes, ${gh} grid hours, ${nh} NOAA grid hours`);
}

/** Drop stored weather outside the race window: from the first tracker ping to the configured end. */
function pruneWeather(db: ReturnType<typeof openDb>) {
  const first = (db.prepare(`SELECT MIN(ts_utc) t FROM fixes`).get() as any)?.t as string | null;
  if (!first) return;
  const hourKey = (ms: number) => new Date(ms).toISOString().slice(0, 13) + ':00';
  const lo = hourKey(Date.parse(first));
  const endMs = cfg.endDate ? Date.parse(cfg.endDate.length > 10 ? cfg.endDate : cfg.endDate + 'T23:59:59Z') : null;
  const hi = endMs !== null ? hourKey(endMs) : null;
  const del = (sql: string, a: string, b: string | null) =>
    b === null ? db.prepare(`DELETE FROM ${sql} WHERE ${a} < ?`).run(lo.slice(0, a === 'day_utc' ? 10 : 16))
               : db.prepare(`DELETE FROM ${sql} WHERE ${a} < ? OR ${a} > ?`).run(lo.slice(0, a === 'day_utc' ? 10 : 16), b);
  let n = 0;
  for (const t of ['weather_hourly', 'grid_hourly', 'grid_noaa']) n += Number(del(t, 'hour_utc', hi).changes);
  n += Number(del('weather_fetch_log', 'day_utc', hi ? hi.slice(0, 10) : null).changes);
  if (n) console.log(`pruned ${n} weather rows outside the race window (${lo} .. ${hi ?? 'open'})`);
}
async function exportSite(db: ReturnType<typeof openDb>) {
  mkdirSync(path.join(dataDir, 'grid'), { recursive: true });
  const w = (rel: string, obj: unknown) => writeFileSync(path.join(dataDir, rel), JSON.stringify(obj));

  const rows = db.prepare(`SELECT boat, boat_id, ts_utc, lat, lon FROM fixes ORDER BY boat_id, ts_utc`).all() as any[];
  const m = new Map<string, { id: string; name: string; pts: [number, number, number][] }>();
  for (const r of rows) {
    const key = r.boat_id || r.boat; let b = m.get(key);
    if (!b) m.set(key, (b = { id: key, name: r.boat, pts: [] }));
    const t = Math.floor(Date.parse(r.ts_utc) / 1000); const last = b.pts[b.pts.length - 1];
    if (last && last[0] === t) continue;
    b.pts.push([t, Math.round(r.lat * 1e5) / 1e5, Math.round(r.lon * 1e5) / 1e5]);
  }
  w('tracks.json', { boats: [...m.values()] });
  w('routewx.json', routeWeatherAll(db, [...m.values()], [...m.values()].find((b) => b.name === cfg.boat)?.id));
  w('journey.json', journeyFilled(db, cfg.boat));

  const meta = gridMeta(db);
  w('grid-meta.json', meta);
  for (const h of meta.hours) w(`grid/${hourFile(h)}`, getGrid(db, ALL_VARS, h + ':00Z'));
  mkdirSync(path.join(dataDir, 'noaa', 'grid'), { recursive: true });
  mkdirSync(path.join(dataDir, 'noaa', 'rain'), { recursive: true });
  const nm = noaaMeta(db);
  if (nm.hours.length) { w('noaa/grid-meta.json', nm); for (const h of nm.hours) w(`noaa/grid/${hourFile(h)}`, getNoaaGrid(db, NOAA_VARS, h + ':00Z')); for (const h of nm.fine.hours) w(`noaa/rain/${hourFile(h)}`, getNoaaFine(db, h + ':00Z')); }
  w('weather-cache.json', {
    hourly: db.prepare(`SELECT * FROM weather_hourly`).all(),
    fetchLog: db.prepare(`SELECT * FROM weather_fetch_log`).all(),
  });

  const last = db.prepare(`SELECT MAX(ts_utc) t, COUNT(*) n FROM fixes`).get() as any;
  const poll = db.prepare(`SELECT ran_utc, status FROM poll_log ORDER BY id DESC LIMIT 1`).get() as any;
  const pollOk = db.prepare(`SELECT ran_utc FROM poll_log WHERE status='ok' ORDER BY id DESC LIMIT 1`).get() as any;
  const hb = db.prepare(`SELECT boat_id FROM fixes WHERE boat=? LIMIT 1`).get(cfg.boat) as any;
  w('status.json', {
    boat: cfg.boat, boatId: hb?.boat_id || cfg.boat, latestFixUtc: last?.t ?? null, fixes: last?.n ?? 0,
    lastPoll: poll ?? null, lastSuccessfulPollUtc: pollOk?.ran_utc ?? null, lastGridRun: lastGridRun(db) ?? null,
    routeWeatherRows: (db.prepare(`SELECT COUNT(*) n FROM weather_hourly`).get() as any).n, endDate: cfg.endDate ?? null, serverTimeUtc: new Date().toISOString(),
  });
  if (!archived) w('hazards.json', await fetchHazards());
  console.log(`exported ${m.size} boats, ${rows.length} fixes, ${meta.hours.length} grid hours`);
}

{
  const db = openDb();
  await restore(db);
  db.close();
  if (!process.env.CI_SKIP_FETCH && !archived) {
    await pollOnce();                                   // positions + route weather (writes into the same DB)
    const db2 = openDb();
    try {
      const r = await refreshGrid(db2, undefined, { pastDays: planPastDays(db2), pauseMs: 4000 });
      console.log('weather grid:', r.hours, 'hours', r.problems.length ? r.problems : '');
    } catch (e: any) { console.error('weather grid failed:', e?.message ?? e); }
    try { // NOAA GFS (second source, no rate limit): failures never stop the site publishing
      const first = (db2.prepare(`SELECT MIN(ts_utc) t FROM fixes`).get() as any)?.t as string | undefined; // back-fill the weather history from the first tracker ping
      const r = await refreshNoaa(db2, { fromMs: first ? Date.parse(first) : Date.now() - 9 * 86400_000, maxBackfillHours: 120 });
      console.log('NOAA GFS grid:', r.hours, 'forecast hours,', r.backfilled, 'past hours back-filled', r.run ?? '', r.problems.length ? r.problems : '');
    } catch (e: any) { console.error('NOAA grid failed:', e?.message ?? e); }
    db2.close();
  }
  const db3 = openDb();
  try { // stored satellite imagery (observations), restored from the previous site then topped up from NASA GIBS
    const first = (db3.prepare(`SELECT MIN(ts_utc) t FROM fixes`).get() as any)?.t as string | null;
    const fromSec = Math.floor(Date.parse(first ?? '2026-11-22T00:00:00Z') / 86400_000) * 86400;
    const endSec = cfg.endDate ? Date.parse(cfg.endDate.length > 10 ? cfg.endDate : cfg.endDate + 'T23:59:59Z') / 1000 + 86400 : Date.now() / 1000;
    const prev = await restoreSat(siteUrl, dataDir);
    const idx = await updateSat({ dataDir, prev, fromSec, endSec, skipFetch: !!process.env.CI_SKIP_FETCH || archived });
    writeSatIndex(dataDir, idx);
    // Keep the published site under GitHub Pages' 1 GB limit: shrink big satellite JPEGs (pictures already small enough are left alone).
    const py = (args: string[]) => spawnSync('python3', args, { stdio: 'inherit' });
    if (spawnSync('python3', ['-c', 'import PIL'], { stdio: 'ignore' }).status !== 0) spawnSync('pip', ['install', '--break-system-packages', 'pillow'], { stdio: 'inherit' });
    if (py(['tools/compress_sat.py', path.join(dataDir, 'sat')]).status !== 0) console.error('satellite compression failed (site still publishes)');
  } catch (e: any) { console.error('satellite step failed (site still publishes):', e?.message ?? e); }
  if (archived) console.log('Race archived: no new data fetched.');
  pruneWeather(db3); // weather is only kept for the race window (first tracker ping .. end time)
  await exportSite(db3);
  db3.close();
  // Where the published megabytes are (GitHub Pages allows about 1 GB in all).
  { const du = spawnSync('du', ['-sm', ...['sat/gc2', 'sat/ir4', 'sat/imerg2', 'sat/sst3', 'grid', 'noaa/grid', 'noaa/rain'].map((d) => path.join(dataDir, d)), dataDir, outDir], { encoding: 'utf8' });
    console.log('site size (MB):\n' + (du.stdout ?? '').split('\n').filter(Boolean).map((l) => '  ' + l.replace(/\t.*?\/data\//, '\t').replace(/\t.*?\/?site$/, '\tTOTAL')).join('\n')); }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `archived=${archived}\n`);
}
