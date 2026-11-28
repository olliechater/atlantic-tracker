import { DatabaseSync } from 'node:sqlite';

export interface Fix {
  boat: string;          // boat name as reported
  boatId?: string;       // source's own id, if any
  tsUtc: string;         // ISO-8601 UTC, original GPS timestamp
  lat: number;
  lon: number;
  sog?: number | null;   // knots
  cog?: number | null;   // degrees
  raw?: unknown;         // untouched source record
}

/** v1 keyed positions on (boat name, time); two YB teams share a name, so v2 adds boat_id. */
function migrate(db: DatabaseSync) {
  const v = (db.prepare('PRAGMA user_version').get() as any).user_version as number;
  const has = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='fixes'`).get();
  if (v < 1 && has) {
    db.exec(`
      BEGIN;
      ALTER TABLE fixes RENAME TO fixes_v0;
      DROP INDEX IF EXISTS fixes_boat_ts;
      CREATE TABLE fixes (
        id INTEGER PRIMARY KEY, boat TEXT NOT NULL, boat_id TEXT NOT NULL DEFAULT '',
        ts_utc TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, sog_kn REAL, cog_deg REAL,
        raw_json TEXT, first_seen_utc TEXT NOT NULL, UNIQUE (boat, boat_id, ts_utc));
      INSERT INTO fixes (boat, boat_id, ts_utc, lat, lon, sog_kn, cog_deg, raw_json, first_seen_utc)
        SELECT boat, COALESCE(boat_id,''), ts_utc, lat, lon, sog_kn, cog_deg, raw_json, first_seen_utc FROM fixes_v0;
      DROP TABLE fixes_v0;
      CREATE INDEX fixes_boat_ts ON fixes (boat, ts_utc);
      COMMIT;`);
  }
  db.exec('PRAGMA user_version = 1');
}

export function openDb(path = process.env.TRACKER_DB ?? 'data/tracker.sqlite'): DatabaseSync {
  const db = new DatabaseSync(path);
  migrate(db);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    -- Original tracking data. Never modified by weather code.
    CREATE TABLE IF NOT EXISTS fixes (
      id INTEGER PRIMARY KEY,
      boat TEXT NOT NULL,
      boat_id TEXT NOT NULL DEFAULT '',
      ts_utc TEXT NOT NULL,
      lat REAL NOT NULL,
      lon REAL NOT NULL,
      sog_kn REAL,
      cog_deg REAL,
      raw_json TEXT,
      first_seen_utc TEXT NOT NULL,
      UNIQUE (boat, boat_id, ts_utc)
    );
    CREATE INDEX IF NOT EXISTS fixes_boat_ts ON fixes (boat, ts_utc);

    -- Derived data: cached hourly series per grid cell + source.
    -- Missing variables are stored as NULL and never extrapolated.
    CREATE TABLE IF NOT EXISTS weather_hourly (
      source TEXT NOT NULL,        -- 'era5-atmos' | 'era5-ocean' | 'smoc-current'
      kind TEXT NOT NULL,          -- 'reanalysis' (see README: never 'measured')
      cell_lat REAL NOT NULL,
      cell_lon REAL NOT NULL,
      hour_utc TEXT NOT NULL,      -- ISO hour, e.g. 2026-11-22T14:00
      vars_json TEXT NOT NULL,     -- {"wind_speed_kn":12.3,...}
      fetched_utc TEXT NOT NULL,
      PRIMARY KEY (source, cell_lat, cell_lon, hour_utc)
    );

    -- Which (source, cell, UTC day) requests have completed, incl. empty/failed ones.
    CREATE TABLE IF NOT EXISTS weather_fetch_log (
      source TEXT NOT NULL,
      cell_lat REAL NOT NULL,
      cell_lon REAL NOT NULL,
      day_utc TEXT NOT NULL,
      status TEXT NOT NULL,        -- 'ok' | 'unavailable' | 'error'
      detail TEXT,
      attempted_utc TEXT NOT NULL,
      PRIMARY KEY (source, cell_lat, cell_lon, day_utc)
    );

    CREATE TABLE IF NOT EXISTS poll_log (
      id INTEGER PRIMARY KEY,
      ran_utc TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      fixes_seen INTEGER,
      fixes_new INTEGER,
      detail TEXT
    );
  `);
  return db;
}

/** Insert fixes, ignoring duplicates. Returns number of new rows. */
export function insertFixes(db: DatabaseSync, fixes: Fix[]): number {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO fixes (boat, boat_id, ts_utc, lat, lon, sog_kn, cog_deg, raw_json, first_seen_utc)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const now = new Date().toISOString();
  let added = 0;
  db.exec('BEGIN');
  try {
    for (const f of fixes) {
      const ts = new Date(f.tsUtc);
      if (Number.isNaN(ts.getTime()) || !Number.isFinite(f.lat) || !Number.isFinite(f.lon)) continue;
      if (Math.abs(f.lat) > 90 || Math.abs(f.lon) > 180) continue;
      const r = stmt.run(
        f.boat, f.boatId ?? '', ts.toISOString(), f.lat, f.lon,
        f.sog ?? null, f.cog ?? null, f.raw === undefined ? null : JSON.stringify(f.raw), now,
      );
      added += Number(r.changes);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return added;
}
