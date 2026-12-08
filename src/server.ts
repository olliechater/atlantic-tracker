import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { journeyFilled } from './journey.ts';
import { routeWeatherAll } from './routewx.ts';
import { fetchHazards, type Hazards } from './hazards.ts';
import { gridMeta, getGrid, lastGridRun, gridProgress } from './grid.ts';
import { getNoaaFine, getNoaaGrid, initNoaaTables, noaaMeta } from './noaa.ts';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

/** Tiny memo so many phone refreshes don't hammer SQLite. */
function memo<T>(ttlMs: number, fn: () => T) {
  let at = 0; let val: T;
  return () => { if (Date.now() - at > ttlMs) { val = fn(); at = Date.now(); } return val; };
}

export function createApp(opts: { dbPath: string; webDir: string; boat: string; endDate?: string | null }) {
  const open = () => { const d = new DatabaseSync(opts.dbPath, { readOnly: true }); d.exec('PRAGMA busy_timeout = 5000'); return d; };
  let db = open();
  // read-only handle can't create tables; ensure grid tables exist via a short writable open
  try { const w0 = new DatabaseSync(opts.dbPath); initNoaaTables(w0); w0.close(); } catch { /* ignore */ }
  try { const w = new DatabaseSync(opts.dbPath); w.exec(`CREATE TABLE IF NOT EXISTS grid_hourly (var TEXT NOT NULL, hour_utc TEXT NOT NULL, run_utc TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (var, hour_utc)); CREATE TABLE IF NOT EXISTS grid_log (id INTEGER PRIMARY KEY, ran_utc TEXT NOT NULL, status TEXT NOT NULL, detail TEXT);`); w.close(); } catch { /* ignore */ }

  // Hazard feeds are fetched in the background (every 3 h) and served from memory.
  let hazards: Hazards | null = null;
  const refreshHazards = () => fetchHazards().then((h) => { hazards = h; }).catch(() => {});
  refreshHazards(); setInterval(refreshHazards, 3 * 3600_000).unref();

  const tracks = memo(30_000, () => {
    const rows = db.prepare(`SELECT boat, boat_id, ts_utc, lat, lon FROM fixes ORDER BY boat_id, ts_utc`).all() as any[];
    const m = new Map<string, { id: string; name: string; pts: [number, number, number][] }>();
    for (const r of rows) {
      const key = r.boat_id || r.boat;
      let b = m.get(key);
      if (!b) m.set(key, (b = { id: key, name: r.boat, pts: [] }));
      const t = Math.floor(Date.parse(r.ts_utc) / 1000);
      const last = b.pts[b.pts.length - 1];
      if (last && last[0] === t) continue;
      b.pts.push([t, Math.round(r.lat * 1e5) / 1e5, Math.round(r.lon * 1e5) / 1e5]);
    }
    return { boats: [...m.values()] };
  });

  const journey = memo(30_000, () => journeyFilled(db, opts.boat));
  const routewx = memo(300_000, () => { const t = tracks().boats; return routeWeatherAll(db, t, t.find((b: any) => b.name === opts.boat)?.id); });

  const status = () => {
    const last = db.prepare(`SELECT MAX(ts_utc) t, COUNT(*) n FROM fixes`).get() as any;
    const poll = db.prepare(`SELECT ran_utc, status FROM poll_log ORDER BY id DESC LIMIT 1`).get() as any;
    const pollOk = db.prepare(`SELECT ran_utc FROM poll_log WHERE status='ok' ORDER BY id DESC LIMIT 1`).get() as any;
    const hb = db.prepare(`SELECT boat_id FROM fixes WHERE boat=? LIMIT 1`).get(opts.boat) as any;
    const w = db.prepare(`SELECT COUNT(*) n FROM weather_hourly`).get() as any;
    return {
      boat: opts.boat, boatId: hb?.boat_id || opts.boat, latestFixUtc: last?.t ?? null, fixes: last?.n ?? 0,
      lastPoll: poll ?? null, lastSuccessfulPollUtc: pollOk?.ran_utc ?? null,
      lastGridRun: lastGridRun(db) ?? null, routeWeatherRows: w?.n ?? 0, endDate: opts.endDate ?? null, serverTimeUtc: new Date().toISOString(), gridRefresh: { ...gridProgress },
    };
  };

  const send = (req: http.IncomingMessage, res: http.ServerResponse, code: number, body: string | Buffer, type: string, cache = 'no-store') => {
    const buf = typeof body === 'string' ? Buffer.from(body) : body;
    const gz = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? '')) && buf.length > 1024;
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': cache, ...(gz ? { 'Content-Encoding': 'gzip' } : {}), 'X-Content-Type-Options': 'nosniff' });
    res.end(gz ? gzipSync(buf) : buf);
  };
  const json = (req: any, res: any, obj: unknown, code = 200) => send(req, res, code, JSON.stringify(obj), 'application/json');

  return http.createServer((req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(req, res, { error: 'read-only' }, 405);
      const url = new URL(req.url ?? '/', 'http://x');
      const p = url.pathname;
      if (p === '/api/status') return json(req, res, status());
      if (p === '/api/hazards') return json(req, res, hazards ?? { fetchedUtc: null, sources: { nga: 'unavailable', nhc: 'unavailable' }, storms: [], warnings: [], warningsTotal: 0 });
      if (p === '/api/tracks') return json(req, res, tracks());
      if (p === '/api/journey') return json(req, res, journey());
      if (p === '/api/routewx') return json(req, res, routewx());
      const noaa = url.searchParams.get('src') === 'noaa'; // second weather source (NOAA GFS)
      const gm = () => (noaa ? noaaMeta(db) : gridMeta(db));
      const gg = (vars: string[], t: string) => (noaa ? getNoaaGrid(db, vars, t) : getGrid(db, vars, t));
      if (p === '/api/noaa/rain') { // finer (0.5 degree) rain grid of one hour
        const t = url.searchParams.get('t');
        if (!t || Number.isNaN(Date.parse(t))) return json(req, res, { error: 'need t' }, 400);
        const f = getNoaaFine(db, t);
        return f.v ? json(req, res, f) : json(req, res, { error: 'no fine rain for that hour' }, 404);
      }
      if (p === '/api/grid/meta') return json(req, res, gm());
      if (p === '/api/grid/range') {
        const from = url.searchParams.get('from');
        const n = Math.min(Math.max(Number(url.searchParams.get('n') ?? 24) | 0, 1), 48);
        const vars = (url.searchParams.get('vars') ?? '').split(',').filter(Boolean).slice(0, 12);
        if (!from || Number.isNaN(Date.parse(from)) || !vars.length) return json(req, res, { error: 'need from and vars' }, 400);
        const t0 = Date.parse(from);
        const hours = Array.from({ length: n }, (_, i) => gg(vars, new Date(t0 + i * 3600_000).toISOString()));
        const past = t0 + n * 3600_000 < Date.now() - 6 * 3600_000;
        return send(req, res, 200, JSON.stringify({ hours }), 'application/json', past ? 'public, max-age=86400' : 'public, max-age=300');
      }
      if (p === '/api/grid') {
        const t = url.searchParams.get('t');
        const vars = (url.searchParams.get('vars') ?? '').split(',').filter(Boolean).slice(0, 8);
        if (!t || Number.isNaN(Date.parse(t)) || !vars.length) return json(req, res, { error: 'need t and vars' }, 400);
        return send(req, res, 200, JSON.stringify(gg(vars, t)), 'application/json', 'public, max-age=300');
      }
      if (p.startsWith('/api/')) return json(req, res, { error: 'not found' }, 404);
      // static
      let rel = decodeURIComponent(p === '/' ? '/index.html' : p);
      const file = path.join(opts.webDir, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
      if (!file.startsWith(path.resolve(opts.webDir)) || !existsSync(file) || !statSync(file).isFile()) {
        const idx = path.join(opts.webDir, 'index.html');
        if (existsSync(idx)) return send(req, res, 200, readFileSync(idx), MIME['.html']);
        return json(req, res, { error: 'web app not built' }, 404);
      }
      const hashed = /assets\//.test(file);
      return send(req, res, 200, readFileSync(file), MIME[path.extname(file)] ?? 'application/octet-stream', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
    } catch (e: any) {
      json(req, res, { error: String(e?.message ?? e) }, 500);
    }
  });
}
