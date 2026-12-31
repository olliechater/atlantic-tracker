import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createApp } from './server.ts';
import { pollOnce } from './poll.ts';
import { openDb } from './db.ts';
import { refreshGrid, lastGridRun, planPastDays } from './grid.ts';
import { refreshNoaa, initNoaaTables } from './noaa.ts';

/** One process: HTTP server + 4-hourly position polling + 6-hourly weather grid refresh. */
const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? '127.0.0.1';   // the tunnel connects locally; never exposes more than the read-only API
const DB = process.env.TRACKER_DB ?? 'data/tracker.sqlite';
const cfg = existsSync('config.json') ? JSON.parse(readFileSync('config.json', 'utf8')) : { boat: 'Hummingbird' };

openDb(DB).close(); // create/migrate before the read-only server opens it
const server = createApp({ dbPath: DB, webDir: path.resolve('web/dist'), boat: cfg.boat, endDate: cfg.endDate ?? null });
server.listen(PORT, HOST, () => console.log(`Race tracker on http://${HOST}:${PORT}`));

const safe = (name: string, fn: () => Promise<unknown>) => fn().catch((e) => console.error(`${name} failed:`, e?.message ?? e));

let lastAttempt = 0;
// After the end date (plus the final day) tracking stops; everything stays browsable.
const ended = () => !!cfg.endDate && Date.now() > Date.parse(cfg.endDate.length > 10 ? cfg.endDate : cfg.endDate + 'T23:59:59Z') + 86400_000;
async function gridIfStale() {
  if (ended()) return;
  if (Date.now() - lastAttempt < 15 * 60_000) return;
  const db = openDb(DB);
  try {
    const last = lastGridRun(db);
    if (last && Date.now() - Date.parse(last.ran_utc) < 5 * 3600_000) return;
    lastAttempt = Date.now();
    const pastDays = planPastDays(db);
    const r = await refreshGrid(db, undefined, { pastDays, pauseMs: pastDays > 2 ? 5000 : 3000 });
    console.log(`[${new Date().toISOString()}] weather grid: ${r.hours} hours stored`, r.problems.length ? r.problems : '');
    try { initNoaaTables(db); const first = (db.prepare(`SELECT MIN(ts_utc) t FROM fixes`).get() as any)?.t as string | undefined; const n = await refreshNoaa(db, { fromMs: first ? Date.parse(first) : Date.now() - 9 * 86400_000, maxBackfillHours: 120 }); console.log(`[${new Date().toISOString()}] NOAA GFS grid: ${n.hours} hours stored`, n.problems.length ? n.problems : ''); } catch (e: any) { console.log('NOAA grid failed:', e?.message ?? e); }
  } finally { db.close(); }
}

const FOUR_H = 4 * 3600_000;
const SIX_H = 6 * 3600_000;
safe('poll', async () => { if (!ended()) await pollOnce(); });
safe('grid', gridIfStale);
setInterval(() => safe('poll', async () => { if (!ended()) await pollOnce(); }), FOUR_H);
setInterval(() => safe('grid', gridIfStale), 20 * 60_000); // refresh when last complete run >5h old; a partial run is retried after 15 min
