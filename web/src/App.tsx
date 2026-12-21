import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, wxSource, type GridMeta, type GridValues, type Journey, type RouteWx, type Status, type Track } from './api';
import { LAYERS, layerById, colorCss, type LayerDef } from './colors';
import { SATS, satFor, useSatAny, useSatPreload, useFineRain, type SatId } from './Extras';
import MapView, { type FleetPt, type MapHandle, type RoutePt } from './MapView';
import { bearing, currentUV, haversineNm, windUV } from './geo';
import DataTabs, { BLUES } from './DataTabs';
import { legs as legsOf, type RW } from './analytics';
import { START, FINISH, cleanFixes, profileOf, referenceAt, partialReferenceAt, attempted, isNonStarter, shapeBands, pathLonLat, deviation, FINISH_RADIUS_NM, GRID, type Profile, type Reference, type Deviation } from './analysis';

const STALE_S = 8 * 3600;
const HOUR = 3600;
/** Tiny tick under the finger: Vibration API where it exists (Android), the iOS Safari switch trick elsewhere. Best effort. */
function haptic() {
  try {
    if (navigator.vibrate) { navigator.vibrate(8); return; }
    const l = document.createElement('label'); l.setAttribute('aria-hidden', 'true'); l.style.display = 'none';
    const i = document.createElement('input'); i.type = 'checkbox'; i.setAttribute('switch', ''); l.appendChild(i);
    document.head.appendChild(l); l.click(); document.head.removeChild(l);
  } catch { /* no haptics here */ }
}

/** All times are shown in the viewer's own timezone (device setting); data stays UTC underneath. */
const fmtLocal = (s: number, tz = true) => new Date(s * 1000).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', ...(tz ? { timeZoneName: 'short' as const } : {}) });
const fmtDateL = (s: number) => new Date(s * 1000).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const fmtTimeL = (s: number) => new Date(s * 1000).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
const tzOff = (s: number) => -new Date(s * 1000).getTimezoneOffset() * 60; // seconds east of UTC at that moment
const fmtAgo = (s: number) => { const a = Math.max(0, Math.round(s / 60)); return a < 90 ? `${a} min ago` : a < 48 * 60 ? `${Math.round(a / 60)} h ago` : `${Math.round(a / 1440)} d ago`; };
const compass = (d: number) => ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][Math.round(d / 22.5) % 16];
const fmtPos = (lat: number, lon: number) => `${Math.abs(lat).toFixed(3)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(3)}°${lon >= 0 ? 'E' : 'W'}`;
const hourIso = (s: number) => new Date(Math.floor(s / HOUR) * HOUR * 1000).toISOString().slice(0, 13) + ':00';

/** index of last point with t <= time, or -1 */
function lastAtOrBefore(pts: [number, number, number][], t: number) {
  let lo = 0, hi = pts.length - 1, r = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (pts[m][0] <= t) { r = m; lo = m + 1; } else hi = m - 1; }
  return r;
}

export default function App() {
  const mapRef = useRef<MapHandle>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [allTracks, setTracks] = useState<Track[]>([]);
  const profiles = useMemo(() => new Map(allTracks.map((t) => [t.id, profileOf(t.pts)] as [string, Profile])), [allTracks]);
  // The race ends when a boat arrives in St Lucia (first report after crossing the finish). Everything about the race stops there; what a boat does afterwards is post-race sailing, shown only when asked for.
  const raceTracks = useMemo(() => allTracks.map((t) => { const ft = profiles.get(t.id)?.finishT; if (ft == null) return t; const k = t.pts.findIndex((q) => q[0] >= ft - 1); return k < 0 ? t : { ...t, pts: t.pts.slice(0, k + 1) }; }), [allTracks, profiles]); // up to the report at (or just after) the closest approach
  const tracks = raceTracks;
  const [journey, setJourney] = useState<Journey[]>([]);
  const [meta, setMeta] = useState<GridMeta | null>(null);
  const [wxSrc, setWxSrc] = useState<'om' | 'noaa'>(() => { wxSource.v = 'noaa'; return 'noaa'; });
  const noaaMissing = useRef(false); // NOAA has nothing stored on this copy: stay on Open-Meteo
  /* Only accept a grid description from the source that is still selected (a late answer from the old one is dropped). */
  const loadMeta = useCallback(() => {
  const s = wxSource.v;
  const fallBack = () => { // NOAA not published/decoded on this copy (yet): quietly use Open-Meteo, unless the person picked NOAA themselves
    if (s !== 'noaa' || wxSource.v !== 'noaa') return false; // also when NOAA was picked by hand: an empty source shows nothing at all
    noaaMissing.current = true; wxSource.v = 'om'; cache.current = new Map(); lastGd.current = null; setGridData(null); setWxSrc('om');
    api.gridMeta().then((m) => { if (wxSource.v === 'om') setMeta(m); }).catch(() => {});
    return true;
  };
  return api.gridMeta().then((m) => { if (wxSource.v !== s) return; if (!m.hours.length && fallBack()) return; setMeta(m); }).catch(() => { fallBack(); });
  }, []);
  const [err, setErr] = useState<string | null>(null);
  const [nowS, setNowS] = useState(() => Math.floor(Date.now() / 1000));
  const [T, setT] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState(4);
  const [buffering, setBuffering] = useState(false);
  const gran = 1 as 1 | 4; // the ruler steps hour by hour; "now" is the current hour
  const [wxErr, setWxErr] = useState(false);
  const [bgLoad, setBgLoad] = useState<{ done: number; total: number } | null>(null);
  const gHourRef = useRef('');
  const [retry, setRetry] = useState(0);
  const [wxLoad, setWxLoad] = useState<{ done: number; total: number } | null>(null);
  const metaRef = useRef<GridMeta | null>(null);
  const neededRef = useRef<string[]>([]);
  const [sel, setSel] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [drawer, setDrawer] = useState<null | 'fleet' | 'wx' | 'info'>(null);
  const [dataW, setDataW] = useState(() => { try { return Math.min(Math.max(Number(localStorage.getItem('dataw')) || 440, 320), 900); } catch { return 440; } }); // Data panel width, dragged from its left edge
  const [resizing, setResizing] = useState(false);
  const [dataOpen, setDataOpen] = useState(false); // the Data panel is independent of the other panels, so layers can be switched on while it is open
  const [wxOpen, setWxOpen] = useState(false); // weather report box open; it follows the boat under the pointer, else the selected boat
  const [hoverId, setHoverId] = useState<string | null>(null); // desktop: boat under the pointer in the boat selector
  const [mapReady, setMapReady] = useState(false);
  // layers
  const [layerId, setLayerId] = useState('rain');
  const [showScalar, setShowScalar] = useState(false) // desktop starts with the satellite picture instead of the colour map;
  const [showNums, setShowNums] = useState(false);
  const [satStat, setSatStat] = useState<{ ok: number; bad: number; total: number } | null>(null);
  const [sbOpen, setSbOpen] = useState(true); // desktop: boat list shown
  const [satId, setSatId] = useState<SatId>('goesir');
  const [windParts, setWindParts] = useState(false);
  const [curParts, setCurParts] = useState(false);
  const [isobars, setIsobars] = useState(true);
  const [dirArrows, setDirArrows] = useState(false);
  const [showRoute, setShowRoute] = useState(false);
  const [showFleetSel, setShowFleet] = useState(false);
  const [follow, setFollow] = useState(true);
  const layer = layerById(layerId);

  /* ---------- data loading ---------- */
  const loadAll = useCallback(async () => {
    try {
      const [s, t, j] = await Promise.all([api.status(), api.tracks(), api.journey()]);
      setStatus(s); setTracks(t.boats.map((b) => ({ ...b, pts: cleanFixes(b.pts as any) as any }))); setJourney(j); setErr(null);
    } catch (e: any) { setErr(String(e?.message ?? e)); }
  }, []);
  useEffect(() => { loadAll(); loadMeta(); }, [loadAll, loadMeta]);
  const refreshing = !!status?.gridRefresh?.running;
  useEffect(() => {
    if (!refreshing) return;
    const id = setInterval(() => api.status().then((s) => { setStatus(s); if (!s.gridRefresh?.running) loadMeta(); }).catch(() => {}), 3000);
    return () => clearInterval(id);
  }, [refreshing]);
  useEffect(() => {
    const id = setInterval(async () => {
      setNowS(Math.floor(Date.now() / 1000));
      try {
        const s = await api.status();
        setStatus((old) => { if (!old || old.latestFixUtc !== s.latestFixUtc || old.lastSuccessfulPollUtc !== s.lastSuccessfulPollUtc) loadAll(); return s; });
        setErr(null);
      } catch (e: any) { setErr('Server unreachable'); }
    }, 30_000);
    const g = setInterval(() => loadMeta(), 10 * 60_000);
    return () => { clearInterval(id); clearInterval(g); };
  }, [loadAll, loadMeta]);

  const hbId = status?.boatId ?? null;
  const hb = useMemo(() => tracks.find((t) => t.id === hbId) ?? tracks.find((t) => t.name === 'Hummingbird') ?? null, [tracks, hbId]);
  useEffect(() => { if (hb && sel === null) setSel(hb.id); }, [hb, sel]);

  /* ---------- time ---------- */
  const gridEnd = meta?.hours.length ? Date.parse(meta.hours[meta.hours.length - 1] + ':00Z') / 1000 : nowS;
  const tMin = hb?.pts[0]?.[0] ?? nowS - 6 * 86400;
  const endS = status?.endDate ? Date.parse(status.endDate + 'T23:59:59Z') / 1000 : null;
  const archived = endS !== null && nowS > endS + 86400;
  const tMax = endS !== null ? Math.min(Math.max(nowS, gridEnd), endS) : Math.max(nowS, gridEnd);
  const tEff = Math.min(T ?? nowS, tMax);
  const live = T === null;
  const tAge = Math.min(tEff, nowS); // staleness is measured to "now" at most: positions are never projected into the future
  const stopAtRef = useRef(tMax);
  const dirRef = useRef<1 | -1>(1);
  const [dir, setDir] = useState<1 | -1>(1);
  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => setT((cur) => {
      const d = dirRef.current;
      const next = (cur ?? nowS) + d * rate * HOUR * 0.1;
      const lim = stopAtRef.current;
      if (d > 0 ? next >= lim : next <= tMin) { setPlaying(false); return d > 0 ? lim : tMin; }
      // wait (buffer) rather than race ahead of weather that hasn't loaded yet
      const nh = hourIso(next);
      const have = cache.current.get(nh);
      if (metaRef.current?.hours.includes(nh) && neededRef.current.some((v) => !have || !(v in have))) { setBuffering(true); return cur; }
      setBuffering(false);
      return next;
    }), 100);
    return () => clearInterval(id);
  }, [playing, rate, tMin, tMax]);
  useEffect(() => { if (!playing) setBuffering(false); }, [playing]);
  /* Step through Hummingbird's own tracker pings, first to last. */
  // Steps: from ping 336 onwards every ping; before that, the ping closest to each 4 h mark.
  const FULL_FROM = 336; // 1-based ping number
  const { fixTimes, stepPingNo } = useMemo(() => {
    const all = (hb?.pts ?? []).map((p) => p[0]);
    const cut = Math.min(FULL_FROM - 1, all.length); // all[0..cut) are the sparse part
    const idx: number[] = [];
    if (cut > 0) {
      const t0 = all[0], tEnd = all[cut - 1];
      for (let m = t0; m <= tEnd + 1; m += 4 * 3600) {
        let best = 0; for (let i = 0; i < cut; i++) if (Math.abs(all[i] - m) < Math.abs(all[best] - m)) best = i;
        if (idx[idx.length - 1] !== best) idx.push(best);
      }
    }
    for (let i = cut; i < all.length; i++) idx.push(i);
    return { fixTimes: idx.map((i) => all[i]), stepPingNo: idx.map((i) => i + 1) };
  }, [hb]);
  const pingIdx = useMemo(() => { let lo = 0, hi = fixTimes.length - 1, r = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (fixTimes[m] <= tEff + 0.5) { r = m; lo = m + 1; } else hi = m - 1; } return r; }, [fixTimes, tEff]);
  const gotoPing = (i: number) => { if (!fixTimes.length) return; setPlaying(false); setT(fixTimes[Math.min(Math.max(i, 0), fixTimes.length - 1)]); };
  const stepPing = (n: number) => {
    // from a time between pings, "next" goes to the following ping and "previous" to the one just before the current time
    const exact = pingIdx >= 0 && Math.abs(fixTimes[pingIdx] - tEff) < 1;
    gotoPing(n > 0 ? pingIdx + n : (exact ? pingIdx + n : pingIdx + n + 1));
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      const n = e.shiftKey ? 10 : 1;
      if (e.key === 'ArrowLeft') { e.preventDefault(); stepPing(-n); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); stepPing(n); }
      else if (e.key === 'Home') { e.preventDefault(); gotoPing(0); }
      else if (e.key === 'End') { e.preventDefault(); gotoPing(fixTimes.length - 1); }
      else if (e.key === ' ') { e.preventDefault(); play(1); }
    };
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey);
  });
  /* Past -> play up to the present and stop. Present/future -> play the forecast to its end (from "now" if already at the end). */
  const play = (d: 1 | -1) => {
    if (playing && dirRef.current === d) return setPlaying(false); // pressing the active direction pauses
    dirRef.current = d; setDir(d);
    if (d < 0) { if (tEff <= tMin + 60) return; if (T === null) setT(nowS); }
    else if (tEff < nowS - 60) stopAtRef.current = nowS;
    else { stopAtRef.current = tMax; if (tEff >= tMax - 60) setT(nowS); }
    setPlaying(true);
  };
  const goNow = () => { setPlaying(false); setT(null); };

  /* ---------- derived fleet state ---------- */
  const fleetAt = useMemo(() => tracks.map((tr) => {
    const i = lastAtOrBefore(tr.pts, tEff);
    if (i < 0) return null;
    const [t, lat, lon] = tr.pts[i];
    // Heading = bearing from the last earlier fix that is at least ~0.3 nm away (so GPS jitter at anchor doesn't spin the icon).
    let hdg = 0;
    for (let k = i - 1; k >= 0 && k >= i - 12; k--) {
      const dy = lat - tr.pts[k][1], dx = (lon - tr.pts[k][2]) * Math.cos((lat * Math.PI) / 180);
      if (Math.hypot(dx, dy) * 60 >= 0.3) { hdg = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360; break; }
    }
    return { id: tr.id, name: tr.name, lat, lon, t, stale: tAge - t > STALE_S && !(profiles.get(tr.id)?.finishT != null && profiles.get(tr.id)!.finishT! <= tEff), hb: tr.id === hb?.id, sel: tr.id === sel, hdg, i };
  }).filter((x): x is NonNullable<typeof x> => !!x), [tracks, tEff, tAge, hb, sel, profiles]);
  // Which boats are drawn on the map: the toggle switches in the boat selector (Hummingbird on by default), or everyone with "Show all boats".
  const [shown, setShown] = useState<string[] | null>(null);
  const master0 = sel ?? hb?.id ?? null;
  const shownSet = useMemo(() => new Set(shown ?? (hb ? [hb.id] : [])), [shown, hb]);
  const showFleet = showFleetSel; // the Data panel works on the boats ticked in the Boat Selector
  const isShown = (id: string) => (showFleet || shownSet.has(id)) && !cvHide.has(id);
  const toggleShown = (id: string) => {
    const base = showFleet ? new Set(fleetAt.map((b) => b.id)) : new Set(shownSet);
    if (base.has(id)) base.delete(id); else base.add(id);
    setShowFleet(false); setShown([...base]);
  };
  // Route analysis (Data panel): average / fastest path of the boats that have finished by the timeline time.
  const [anaShape, setAnaShape] = useState(true), [anaAvg, setAnaAvg] = useState(true), [anaFast, setAnaFast] = useState(true);
  const [exclCV, setExclCV] = useState(true), [hideNA, setHideNA] = useState(true); // Boat Selector filters: boats via Cape Verde, boats that never really set off
  // Boats filtered out by the Boat Selector checkboxes. They leave the map, the list and every Data chart (the selected boat itself always stays on the map).
  const filteredOut = useMemo(() => new Set(tracks.filter((t) => { const p = profiles.get(t.id); return (exclCV && p?.viaCV) || (hideNA && (!attempted(p) || isNonStarter(t.name))); }).map((t) => t.id)), [tracks, profiles, exclCV, hideNA]);
  const cvHide = useMemo(() => { const s = new Set(filteredOut); if (master0) s.delete(master0); return s; }, [filteredOut, master0]);
  const dataTracks = useMemo(() => raceTracks.filter((t) => !filteredOut.has(t.id) && (showFleetSel || shownSet.has(t.id))), [raceTracks, filteredOut, showFleetSel, shownSet]);
  // Route analysis: the boats that have finished; before anyone has, every boat on the water plus the three furthest along.
  const anaRef = useMemo(() => (dataOpen ? referenceAt(dataTracks, profiles, tEff, false) ?? partialReferenceAt(dataTracks, profiles, tEff) : null), [dataOpen, profiles, dataTracks, tEff]);
  // The purple bounds always cover every boat on the water (after the Boat Selector filters), finished or not.
  const anaBounds = useMemo(() => (dataOpen ? partialReferenceAt(dataTracks, profiles, tEff) : null), [dataOpen, profiles, dataTracks, tEff]);
  const anaOverlay = useMemo(() => {
    if (!anaRef) return null;
    // Purple at the average path fading out to blue at the edge of the fleet (every boat so far)
    return { bands: anaShape && anaBounds ? shapeBands(anaBounds) : [], avg: anaAvg ? pathLonLat(anaRef.avgC) : [], fast: anaFast ? pathLonLat(anaRef.fastest.c) : [] };
  }, [anaRef, anaBounds, anaShape, anaAvg, anaFast]);
  const master = master0; // the boat you are looking at: Hummingbird at launch, or the one you click
  const fleetPts: FleetPt[] = useMemo(() => fleetAt.filter((b) => isShown(b.id)).map(({ i, ...b }) => ({ ...b, hb: b.id === master })), [fleetAt, showFleet, shownSet, master, cvHide]); // the master boat gets the emphasised marker

  // The master boat (Hummingbird at launch, or whichever boat you click) gets the thick line; every boat is treated the same.
  const hbTrack = useMemo<[number, number][]>(() => {
    const t = master ? raceTracks.find((x) => x.id === master) : null;
    if (!t || !isShown(t.id)) return [];
    return t.pts.slice(0, lastAtOrBefore(t.pts, tEff) + 1).map(([, la, lo]): [number, number] => [la, lo]);
  }, [raceTracks, master, tEff, shownSet, showFleet, cvHide]); // eslint-disable-line
  const otherTracks = useMemo<[number, number][][]>(() => {
    return raceTracks.filter((t) => t.id !== master && isShown(t.id)).map((t) => t.pts.slice(0, lastAtOrBefore(t.pts, tEff) + 1).map(([, la, lo]): [number, number] => [la, lo])).filter((t) => t.length > 1);
  }, [raceTracks, master, shownSet, showFleet, cvHide, Math.floor(tEff / 1800)]); // eslint-disable-line

  const jIdx = useMemo(() => { let r = -1; for (let i = 0; i < journey.length; i++) { if (Date.parse(journey[i].ts_utc) / 1000 <= tEff) r = i; else break; } return r; }, [journey, tEff]);
  const route: RoutePt[] = useMemo(() => {
    const out: RoutePt[] = []; const dkey = layer.dir ?? 'wind_dir_deg'; const kind = layer.dir ? layer.dirKind : 'from';
    for (let i = 0; i <= jIdx; i++) {
      const w = journey[i].weather; const v = w?.[layer.v]; const d = w?.[dkey];
      out.push({ idx: i, lat: journey[i].lat, lon: journey[i].lon, v: v == null ? null : layer.xf ? layer.xf(v) : v, rot: d == null ? null : (kind === 'from' ? d + 180 : d) % 360 });
    }
    return out;
  }, [journey, jIdx, layer]);

  // Route weather painted along a boat's line: one colour per report, stepping with a short blend halfway between reports.
  const gradFor = (pts: [number, number, number][], tmax: number, reps0: { t: number; v: number | null }[]): { p: number; c: string }[] | null => {
    const i = lastAtOrBefore(pts, tmax); if (i < 1 || !reps0.length) return null;
    const my = (la: number) => Math.log(Math.tan(Math.PI / 4 + (la * Math.PI) / 360));
    const d = [0];
    for (let k = 1; k <= i; k++) d.push(d[k - 1] + Math.hypot(((pts[k][2] - pts[k - 1][2]) * Math.PI) / 180, my(pts[k][1]) - my(pts[k - 1][1])));
    const total = d[i]; if (!(total > 0)) return null;
    const head = pts.slice(0, i + 1);
    const reps: { p: number; c: string }[] = [];
    for (const r of reps0) {
      const k = Math.max(0, lastAtOrBefore(head, r.t)); const pr = d[k] / total;
      const c = r.v == null ? 'rgb(138,152,165)' : colorCss(layer.stops, r.v);
      if (reps.length && pr <= reps[reps.length - 1].p) reps[reps.length - 1] = { p: reps[reps.length - 1].p, c };
      else reps.push({ p: pr, c });
    }
    const out: { p: number; c: string }[] = [{ p: 0, c: reps[0].c }];
    const add = (p: number, c: string) => { if (p > out[out.length - 1].p + 1e-9 && p < 1) out.push({ p, c }); };
    for (let j = 0; j < reps.length - 1; j++) {
      if (reps[j].c === reps[j + 1].c) continue;
      const gap = reps[j + 1].p - reps[j].p; const bb = (reps[j].p + reps[j + 1].p) / 2; const w = Math.min(0.0015, gap / 4);
      add(bb - w, reps[j].c); add(bb + w, reps[j + 1].c);
    }
    out.push({ p: 1, c: reps[reps.length - 1].c });
    return out.length >= 2 ? out : null;
  };
  const hbGrad = useMemo(() => {
    if (!showRoute || !hb || jIdx < 0) return null;
    return gradFor(hb.pts, tEff, journey.slice(0, jIdx + 1).filter((r) => Date.parse(r.ts_utc) / 1000 <= (profiles.get(hb.id)?.finishT ?? Infinity)).map((r) => ({ t: Date.parse(r.ts_utc) / 1000, v: r.weather?.[layer.v] == null ? null : layer.xf ? layer.xf(r.weather[layer.v]!) : r.weather[layer.v]! })));
  }, [showRoute, hb, tEff, journey, jIdx, layer]); // eslint-disable-line
  // Other boats: model values from the stored forecast grids at each whole hour (loaded only when needed).
  const [routeWx, setRouteWx] = useState<RouteWx | null>(null);
  const rwsAll = useMemo(() => {
    if (!routeWx || !dataOpen) return null;
    const m = new Map<string, RW>(Object.entries(routeWx.boats));
    if (hb && journey.length) { const vars = [...new Set(journey.flatMap((j) => Object.keys(j.weather ?? {})))]; m.set(hb.id, { t: journey.map((j) => Date.parse(j.ts_utc) / 1000), v: Object.fromEntries(vars.map((v) => [v, journey.map((j) => j.weather?.[v] ?? null)])) }); }
    return m;
  }, [routeWx, dataOpen, hb, journey]);
  const infoId = hoverId ?? sel ?? hb?.id ?? null; // details shown: the boat under the pointer, else the master boat
  const wxRepId = wxOpen ? infoId : null;
  useEffect(() => { if (((showRoute && sel && sel !== hb?.id) || (wxRepId && wxRepId !== hb?.id) || dataOpen) && !routeWx) api.routewx().then(setRouteWx).catch(() => {}); }, [showRoute, sel, hb, routeWx, wxRepId, dataOpen]);
  // The weather report for the chosen boat: Hummingbird from its per-report archive, every other boat from the hourly forecast-model grid at its position.
  const wxCur: Journey | undefined = useMemo(() => {
    if (!wxRepId) return undefined;
    const ft = profiles.get(wxRepId)?.finishT, tw = ft != null ? Math.min(tEff, ft) : tEff; // the report freezes when the boat finishes: no weather for the mooring
    if (wxRepId === hb?.id) { let r = -1; for (let i = 0; i < journey.length; i++) { if (Date.parse(journey[i].ts_utc) / 1000 <= tw) r = i; else break; } return journey[r]; }
    const rw = routeWx?.boats[wxRepId]; if (!rw) return undefined;
    let k = -1; for (let i = 0; i < rw.t.length && rw.t[i] <= tw; i++) k = i;
    if (k < 0) return undefined;
    return { ts_utc: new Date(rw.t[k] * 1000).toISOString(), lat: 0, lon: 0, sog_kn: null, cog_deg: null, weather: Object.fromEntries(Object.keys(rw.v).map((v) => [v, rw.v[v][k]])), weather_kind: null, weather_provenance: null, weather_status: 'ok' };
  }, [wxRepId, hb, journey, profiles, routeWx, tEff]);
  const selGrad = useMemo(() => {
    if (!showRoute || !sel || sel === hb?.id || !routeWx) return null;
    const tr = raceTracks.find((x) => x.id === sel), rw = routeWx.boats[sel]; if (!tr || !rw) return null;
    const vals = rw.v[layer.v]; const reps: { t: number; v: number | null }[] = [];
    const ftS = profiles.get(sel)?.finishT ?? Infinity;
    for (let k = 0; k < rw.t.length && rw.t[k] <= Math.min(tEff, ftS); k++) reps.push({ t: rw.t[k], v: vals && vals[k] != null ? (layer.xf ? layer.xf(vals[k]!) : vals[k]) : null });
    return gradFor(tr.pts, tEff, reps);
  }, [showRoute, sel, hb, routeWx, raceTracks, tEff, layer, profiles]); // eslint-disable-line

  /* ---------- grid overlays ---------- */
  const gHour = hourIso(tEff);
  const gridAvailable = !!meta?.hours.includes(gHour);
  const needed = useMemo(() => {
    const s = new Set<string>();
    if (showScalar || showNums) s.add(layer.v);
    if (dirArrows && layer.dir) s.add(layer.dir);
    if (windParts) { s.add('wind_speed_kn'); s.add('wind_dir_deg'); }
    if (curParts) { s.add('current_speed_kn'); s.add('current_dir_deg'); }
    if (isobars) s.add('pressure_hpa');
    return [...s].sort();
  }, [layer, showScalar, showNums, dirArrows, windParts, curParts, isobars]);
  metaRef.current = meta; neededRef.current = needed;
  const cache = useRef(new Map<string, Record<string, GridValues | null>>());
  const [gridData, setGridData] = useState<{ hour: string; data: Record<string, GridValues | null>; run: string | null } | null>(null);
  useEffect(() => {
    const cch = cache.current;
    if (!meta || !gridAvailable || !needed.length) { setGridData(null); return; }
    let cancelled = false;
    const id = setTimeout(async () => {
      const have = cch.get(gHour) ?? {};
      const missing = needed.filter((v) => !(v in have));
      let run = gridData?.hour === gHour ? gridData.run : null;
      if (missing.length) {
        try {
          const r = await api.grid(missing, gHour);
          Object.assign(have, r.data); cch.set(gHour, have); run = r.runUtc ?? run;
          if (cch.size > 1200) cch.delete(cch.keys().next().value!);
        } catch { return; }
      }
      if (!cancelled) setGridData({ hour: gHour, data: have, run });
    }, 0);
    return () => { cancelled = true; clearTimeout(id); };
  }, [meta, gridAvailable, gHour, needed.join(',')]); // eslint-disable-line
  // Prefetch the hours just ahead (more while playing fast) so replay never waits on the network.
  useEffect(() => {
    const cch = cache.current;
    if (!meta || !needed.length) return;
    let cancelled = false;
    const ahead = playing ? Math.min(Math.max(Math.round(rate * 12), 24), 144) : 12;
    const want: string[] = [];
    for (let i = playing ? 0 : -6; i <= ahead; i++) {
      const h = new Date(Date.parse(gHour + ':00Z') + i * (playing ? dir : 1) * 3600_000).toISOString().slice(0, 13) + ':00';
      if (!meta.hours.includes(h)) continue;
      const have = cch.get(h);
      if (needed.some((v) => !have || !(v in have))) want.push(h);
    }
    setWxErr(false);
    let doneH = 0; setWxLoad(want.length > 4 ? { done: 0, total: want.length } : null);
    (async () => {
      let i = 0;
      while (i < want.length && !cancelled) {
        let j = i; while (j + 1 < want.length && j - i < 47 && Date.parse(want[j + 1] + ':00Z') - Date.parse(want[j] + ':00Z') === 3600_000) j++;
        try {
          const r = await api.gridRange(needed, want[i], j - i + 1);
          if (cancelled) return;
          for (const x of r.hours) {
            if (!x.data) continue;
            const h = x.hour;
            cch.set(h, Object.assign(cch.get(h) ?? {}, x.data));
          }
          doneH += r.hours.length; if (want.length > 4) setWxLoad({ done: Math.min(doneH, want.length), total: want.length });
        } catch {
          // Range endpoint unavailable (older server) or a hiccup: fall back to one hour at a time.
          let failed = false;
          for (let k = i; k <= j && !cancelled; k++) {
            try {
              const r = await api.grid(needed, want[k]);
              cch.set(want[k], Object.assign(cch.get(want[k]) ?? {}, r.data));
              doneH++; if (want.length > 4) setWxLoad({ done: Math.min(doneH, want.length), total: want.length });
            } catch { failed = true; break; }
          }
          if (cancelled) return;
          if (failed) { setWxLoad(null); setWxErr(true); return; }
        }
        i = j + 1;
      }
      if (!cancelled) setWxLoad(null);
    })();
    return () => { cancelled = true; };
  }, [meta, gHour, needed.join(','), playing, rate, retry, dir]); // eslint-disable-line
  // Background download of the whole weather timeline (nearest hours first), so scrubbing/replay never waits.
  gHourRef.current = gHour;
  useEffect(() => {
    const cch = cache.current;
    if (!meta || !needed.length) { setBgLoad(null); return; }
    let cancelled = false;
    const all = meta.hours;
    const missing = (h: string) => { const have = cch.get(h); return needed.some((v) => !have || !(v in have)); };
    const total = all.filter(missing).length;
    if (!total) { setBgLoad(null); return; }
    let done = 0; setBgLoad({ done: 0, total });
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    (async () => {
      await sleep(1500); // let the screen and the hours right around the playhead load first
      const chunk = 24;
      const fetchRun = async (i0: number, i1: number) => { // inclusive indexes into `all`
        const want = all.slice(i0, i1 + 1).filter(missing); if (!want.length) return true;
        try {
          const r = await api.gridRange(needed, all[i0], i1 - i0 + 1);
          for (const x of r.hours) if (x.data) cch.set(x.hour, Object.assign(cch.get(x.hour) ?? {}, x.data));
          done += want.length; if (!cancelled) setBgLoad({ done: Math.min(done, total), total });
          return true;
        } catch { return false; }
      };
      const cur = Math.max(0, all.indexOf(gHourRef.current));
      // outwards from the playhead: a block ahead, a block behind, and so on (replay in either direction never waits)
      const blk = 12; let fwd = cur, bwd = cur - 1;
      while ((fwd < all.length || bwd >= 0) && !cancelled) {
        if (fwd < all.length) { if (!(await fetchRun(fwd, Math.min(fwd + blk - 1, all.length - 1)))) { await sleep(5000); } fwd += blk; await sleep(120); }
        if (bwd >= 0 && !cancelled) { if (!(await fetchRun(Math.max(bwd - blk + 1, 0), bwd))) { await sleep(5000); } bwd -= blk; await sleep(120); }
      }
      if (!cancelled) setBgLoad(null);
    })();
    return () => { cancelled = true; };
  }, [meta, needed.join(',')]); // eslint-disable-line
  useEffect(() => { if (!wxErr) return; const id = setTimeout(() => setRetry((n) => n + 1), 6000); return () => clearTimeout(id); }, [wxErr]);
  // Use cached data for this hour straight away; while a new hour is still loading keep showing the previous one
  // (never blank the overlay between frames).
  const lastGd = useRef<Record<string, GridValues | null> | null>(null);
  const switchSrc = (v: 'om' | 'noaa') => {
    if (v === wxSource.v) return;
    wxSource.v = v; cache.current = new Map(); lastGd.current = null;
    setGridData(null); setMeta(null); setWxSrc(v); loadMeta();
  };
  // NOAA is the main source. Open-Meteo only fills what NOAA does not have (ocean currents, rain probability), so those layers switch to it automatically.
  const OM_ONLY = ['current_speed_kn', 'current_dir_deg', 'precip_prob_pct'];
  const needsOm = needed.some((v) => OM_ONLY.includes(v));
  useEffect(() => {
    if (needsOm && wxSrc === 'noaa') switchSrc('om');
    else if (!needsOm && wxSrc === 'om' && !noaaMissing.current) switchSrc('noaa');
  }, [needsOm, wxSrc]); // eslint-disable-line
  const cachedNow = (() => { const h = cache.current.get(gHour); return h && needed.every((v) => v in h) ? h : null; })();
  const fresh = cachedNow ?? (gridData && gridData.hour === gHour ? gridData.data : null);
  if (fresh) lastGd.current = fresh;
  const gd = fresh ?? (gridAvailable ? lastGd.current : null);
  const rawScalar = gd?.[layer.v] ?? null;
  const scalar = useMemo(() => (rawScalar && layer.xf ? rawScalar.map((v) => (v == null ? null : layer.xf!(v))) : rawScalar), [rawScalar, layer]);
  const g = meta?.grid ?? null;
  const fineRain = useFineRain(meta, gHour, wxSrc === 'noaa' && layer.v === 'precip_mm' && showScalar && gridAvailable, playing ? 12 : 3, dir);
  const windField = useMemo(() => {
    const s = gd?.wind_speed_kn, d = gd?.wind_dir_deg;
    if (!windParts || !g || !s || !d) return null;
    const { u, v } = windUV(s, d);
    return { u, v, grid: g, stops: layerById('wind').stops, pxPerFrame: 0.1, count: 3200, hist: 10, width: 1.2 };
  }, [gd?.wind_speed_kn, gd?.wind_dir_deg, windParts, g]);
  const currentField = useMemo(() => {
    const s = gd?.current_speed_kn, d = gd?.current_dir_deg;
    if (!curParts || !g || !s || !d) return null;
    const { u, v } = currentUV(s, d);
    return { u, v, grid: g, stops: layerById('current').stops, pxPerFrame: 1.4, count: 2200, hist: 12, width: 1.5 };
  }, [gd?.current_speed_kn, gd?.current_dir_deg, curParts, g]);
  const arrows = useMemo(() => {
    if (!dirArrows || !layer.dir || !g || !gd?.[layer.dir] || !scalar) return [];
    const dir = gd[layer.dir]!; const out: { lat: number; lon: number; rot: number }[] = [];
    for (let i = 0; i < g.nlat; i += 2) for (let j = 0; j < g.nlon; j += 2) {
      const k = i * g.nlon + j; const d = dir[k]; if (d == null || scalar[k] == null) continue;
      out.push({ lat: g.latMin + i * g.step, lon: g.lonMin + j * g.step, rot: layer.dirKind === 'from' ? (d + 180) % 360 : d });
    }
    return out;
  }, [dirArrows, layer, g, gd, scalar]);

  /* ---------- camera ---------- */
  const fitFleet = () => mapRef.current?.fitBoats(fleetAt.filter((b) => !cvHide.has(b.id)).map((b) => [b.lat, b.lon]), 6);
  const goHb = () => { const b = fleetAt.find((x) => x.hb); if (b) mapRef.current?.flyTo(b.lat, b.lon, 5.5); };
  const fitRoute = () => { if (hb) mapRef.current?.fitBoats(hb.pts.map(([, la, lo]) => [la, lo]), 7); };
  const didFit = useRef(false);
  useEffect(() => { if (mapReady && fleetAt.length && !didFit.current) { didFit.current = true; setTimeout(fitFleet, 300); } }, [mapReady, fleetAt.length]); // eslint-disable-line
  const hbNow = fleetAt.find((b) => b.hb);

  const pickBoat = (id: string) => { setSel(id); if (!isShown(id)) setShown([...shownSet, id]); setDrawer('info'); };
  const pickFix = (idx: number) => { const j = journey[idx]; if (!j) return; setPlaying(false); setT(Date.parse(j.ts_utc) / 1000); setSel(hb?.id ?? null); setDrawer('info'); };
  const jumpTo = (id: string) => {
    const b = fleetAt.find((x) => x.id === id), t = tracks.find((x) => x.id === id); setSel(id); if (!isShown(id)) setShown([...shownSet, id]);
    if (!dataOpen) { // with the Data panel open the view stays put: the chosen boat just moves to the top
      if (t && id !== hb?.id) { const i = lastAtOrBefore(t.pts, tEff); mapRef.current?.fitBoats(t.pts.slice(0, i + 1).map(([, la, lo]) => [la, lo] as [number, number]), 7); }
      else if (b) mapRef.current?.flyTo(b.lat, b.lon, 5);
    }
    setDrawer('info');
  };

  /* ---------- panels ---------- */
  const selBoat = fleetAt.find((b) => b.id === infoId) ?? null;
  const selTrack = tracks.find((t) => t.id === infoId) ?? null;
  const derived = useMemo(() => {
    if (!selBoat || !selTrack || selBoat.i < 1) return null;
    const a = selTrack.pts[selBoat.i - 1], b = selTrack.pts[selBoat.i]; const hrs = (b[0] - a[0]) / 3600;
    if (hrs <= 0 || hrs > 24) return null;
    return { sog: haversineNm([a[1], a[2]], [b[1], b[2]]) / hrs, cog: bearing([a[1], a[2]], [b[1], b[2]]), hrs };
  }, [selBoat, selTrack]);
  // Per-boat distance sailed (sum of straight lines between consecutive reports), cumulative so any replay time is a lookup.
  const distAt = (id: string, i: number) => { const c = cumNm.get(id); return c ? c[Math.min(i, c.length - 1)] ?? 0 : 0; }; // race distance: stops at the finish even when post-race sailing is shown
  const cumNm = useMemo(() => {
    const m = new Map<string, number[]>();
    for (const t of raceTracks) { const c = new Array<number>(t.pts.length); let d = 0; for (let k = 0; k < t.pts.length; k++) { if (k) d += haversineNm([t.pts[k - 1][1], t.pts[k - 1][2]], [t.pts[k][1], t.pts[k][2]]); c[k] = d; } m.set(t.id, c); }
    return m;
  }, [raceTracks]);
  // Favourites sit at the top of the boat selector. Hummingbird is a favourite until you un-star it.
  const [favs, setFavs] = useState<string[] | null>(() => { try { const v = localStorage.getItem('favs1'); return v ? JSON.parse(v) : null; } catch { return null; } });
  const favSet = useMemo(() => new Set(favs ?? (hb ? [hb.id] : [])), [favs, hb]);
  const toggleFav = (id: string) => { const n = new Set(favSet); if (n.has(id)) n.delete(id); else n.add(id); const arr = [...n]; setFavs(arr); try { localStorage.setItem('favs1', JSON.stringify(arr)); } catch { /* ignore */ } };
  // Finish position in the race: finishers in order of arrival, DNF for boats known not to have attempted the crossing, TBC for everyone still racing.
  const standings = useMemo(() => {
    const m = new Map<string, { pos: number | null; status: 'FIN' | 'DNF' | 'TBC' }>();
    tracks.map((t) => ({ id: t.id, ft: profiles.get(t.id)?.finishT ?? null })).filter((x): x is { id: string; ft: number } => x.ft != null && x.ft <= tEff).sort((a, b) => a.ft - b.ft).forEach((x, k) => m.set(x.id, { pos: k + 1, status: 'FIN' }));
    for (const t of tracks) if (!m.has(t.id)) m.set(t.id, { pos: null, status: isNonStarter(t.name) ? 'DNF' : 'TBC' });
    return m;
  }, [tracks, profiles, tEff]);
  // Boat Selector order: favourites stay on top; within the favourites and within the rest, boats follow the chosen column (click a heading again to reverse).
  const [sortBy, setSortBy] = useState<{ k: 'pos' | 'name' | 'dur' | 'dist'; dir: 1 | -1 }>({ k: 'pos', dir: 1 });
  const clickSort = (k: 'pos' | 'name' | 'dur' | 'dist') => setSortBy((c) => (c.k === k ? { k, dir: (-c.dir) as 1 | -1 } : { k, dir: 1 }));
  const durSecOf = (id: string, lastT: number) => { const p = profiles.get(id); if (!p) return 0; const fin = p.finishT != null && p.finishT <= tEff; return (fin ? p.finishT! : tAge) - (p.startT ?? lastT); };
  const list = useMemo(() => {
    const rk = (id: string) => { const x = standings.get(id); return x?.status === 'FIN' ? x.pos! : x?.status === 'DNF' ? 2e6 : 1e6; };
    const key = (b: (typeof fleetAt)[number]) => (sortBy.k === 'pos' ? rk(b.id) : sortBy.k === 'dur' ? durSecOf(b.id, b.t) : sortBy.k === 'dist' ? distAt(b.id, b.i) : 0);
    return fleetAt.filter((b) => (b.id === sel || !filteredOut.has(b.id)) && b.name.toLowerCase().includes(search.toLowerCase())).sort((a, b) => {
      const f = Number(favSet.has(b.id)) - Number(favSet.has(a.id)); if (f) return f;
      const c = sortBy.k === 'name' ? a.name.localeCompare(b.name) : key(a) - key(b); if (c) return c * sortBy.dir;
      return a.name.localeCompare(b.name);
    });
  }, [fleetAt, search, favSet, filteredOut, sel, standings, sortBy, cumNm, profiles, tEff, tAge]); // eslint-disable-line

  const latest = status?.latestFixUtc ? Date.parse(status.latestFixUtc) / 1000 : null;
  const stepS = gran * HOUR, offS = tzOff(nowS);
  const cellOf = (t: number) => Math.floor((t + offS) / stepS);
  /* Satellite pictures only exist up to the present. Going into the future swaps to the rain forecast (colour map), and coming back restores the satellite. */
  const future = tEff > nowS + 60;
  const savedView = useRef<{ sat: SatId; scalar: boolean; layer: string } | null>(null);
  useEffect(() => {
    if (future && satId !== 'off' && !savedView.current) {
      savedView.current = { sat: satId, scalar: showScalar, layer: layerId };
      setSatId('off'); setShowScalar(true); setLayerId('rain');
    } else if (!future && savedView.current) {
      const v = savedView.current; savedView.current = null;
      setSatId(v.sat); setShowScalar(v.scalar); setLayerId(v.layer);
    }
  }, [future]);
  /* One control for what the colour picture shows: nothing, the model (past analysis + forecast) or a satellite (observations, past and now only). */
  const view: 'off' | 'model' | 'sat' = satId !== 'off' ? 'sat' : showScalar ? 'model' : 'off';
  const lastSat = useRef<SatId>('goesir'); if (satId !== 'off') lastSat.current = satId;
  const setView = (v: 'off' | 'model' | 'sat') => {
    if (v === 'sat') { if (future) return; setShowScalar(false); setSatId(lastSat.current); }
    else { setSatId('off'); setShowScalar(v === 'model'); }
  };
  /* While the Data panel is open the map is kept quiet: no satellite, model colours, values, flow, isobars or route weather. They can be switched back on, and come back as they were when the panel closes. */
  const preData = useRef<{ sat: SatId; scalar: boolean; nums: boolean; wind: boolean; cur: boolean; iso: boolean; route: boolean } | null>(null);
  useEffect(() => {
    if (dataOpen && !preData.current) {
      if (shown === null && !showFleetSel) { setShowFleet(true); setHideNA(true); } // still on the default of just Hummingbird: look at the whole fleet (minus boats that never set off)
      preData.current = { sat: satId, scalar: showScalar, nums: showNums, wind: windParts, cur: curParts, iso: isobars, route: showRoute };
      setSatId('off'); setShowScalar(false); setShowNums(false); setWindParts(false); setCurParts(false); setIsobars(false); setShowRoute(false);
    } else if (!dataOpen && preData.current) {
      const v = preData.current; preData.current = null;
      setSatId(v.sat); setShowScalar(v.scalar); setShowNums(v.nums); setWindParts(v.wind); setCurParts(v.cur); setIsobars(v.iso); setShowRoute(v.route);
    }
  }, [dataOpen]); // eslint-disable-line
  const [skipSplash, setSkipSplash] = useState(false);
  const pre = useSatPreload(satId, true);
  const firstLoad = useRef(true);
  if (pre.finished && pre.total > 0) firstLoad.current = false;
  const splash = window.innerWidth < 900 && satId !== 'off' && pre.total > 0 && !pre.finished && !skipSplash && firstLoad.current;
  const sat = useSatAny(satId, playing ? Math.floor(tEff / HOUR) * HOUR : tEff, Math.floor(Date.now() / 1000)); // while playing, one satellite frame per hour like the weather (10-min frames would never finish loading)
  // Pre-load upcoming satellite frames while playing (best effort; the previous frame stays up until the next is ready).
  useEffect(() => {
    if (satId === 'off') return;
    if (sat?.kind === 'image') { mapRef.current?.prefetchImages(sat.ahead ?? []); return; }
    const nowSec = Math.floor(Date.now() / 1000);
    const tpls: string[] = []; let mz = 7;
    for (let k = 1; k <= Math.min(24, Math.max(4, Math.round(rate * 3))); k++) {
      const f = satFor(satId, Math.min(Math.floor(tEff / HOUR) * HOUR + k * HOUR, tMax), nowSec);
      if (f) { tpls.push(f.url); mz = f.maxzoom; }
    }
    mapRef.current?.prefetchSat(tpls, mz);
  }, [satId, Math.floor(tEff / HOUR), rate, sat?.url]); // eslint-disable-line
  const isNow = live || cellOf(tEff) === cellOf(nowS); // selected time falls in the current 1h / 4h window
  const label = isNow ? 'NOW' : tEff > nowS ? 'FORECAST' : 'REPLAY';

  return (
    <div className={`app d-${drawer ?? 'none'} ${dataOpen ? 'data-open' : ''} ${resizing ? 'resizing' : ''} ${sbOpen ? '' : 'sb-closed'}`} style={{ '--datap-w': `${dataW}px` } as React.CSSProperties}>
      {splash && <div className="splash"><div className="sp-t">Atlantic Race Tracker</div><div className="sp-s">Loading satellite clouds…</div>
        <div className="sp-bar"><i style={{ width: `${Math.round((100 * pre.done) / pre.total)}%` }} /></div>
        <div className="sp-n">{pre.done} / {pre.total} pictures</div><button className="sp-skip" onClick={() => setSkipSplash(true)}>Skip</button></div>}
      <MapView ref={mapRef} sat={sat} fleet={fleetPts} showFleet={showFleet} selTrack={[]} ana={anaOverlay} hbTrack={hbTrack} hbGrad={master === hb?.id ? hbGrad : selGrad} selGrad={null} allTracks={otherTracks}
        route={route} showRoute={showRoute} layer={layer} grid={fineRain ? fineRain.grid : g} scalar={fineRain ? fineRain.values : scalar} showScalar={showScalar && gridAvailable} showNumbers={showNums && gridAvailable}
        pressure={gd?.pressure_hpa ?? null} pressureGrid={g} showIsobars={isobars && gridAvailable} dirArrows={arrows}
        windField={gridAvailable ? windField : null} currentField={gridAvailable ? currentField : null}
        onPickBoat={pickBoat} onHoverBoat={(id) => { if (window.innerWidth >= 900) setHoverId(id); }} onPickFix={pickFix} onReady={() => setMapReady(true)} onSatStatus={setSatStat} onMapClick={() => { setSbOpen(false); setDrawer(null); }} />

      <header className="topbar">
        <button className={`iconbtn bsel ${sbOpen ? 'sb-open' : ''}`} onClick={() => (window.innerWidth < 900 ? setDrawer(drawer === 'fleet' ? null : 'fleet') : setSbOpen(!sbOpen))} aria-label="Boat Selector" title="Boat Selector">Boat Selector</button>
      </header>
      {(err || archived) && <div className="statuschip tr" title={status ? `Last successful poll ${status.lastSuccessfulPollUtc ?? 'never'}` : ''}>
        {err ? <span className="bad">⚠ {err}</span> : <>Archive · tracking ended {fmtDateL(endS!)}</>}
      </div>}

      <div className="rightcol">
        <button className={`iconbtn bsel dbtn ${dataOpen ? 'on' : ''}`} onClick={() => { if (!dataOpen && window.innerWidth < 900) setDrawer(null); setDataOpen(!dataOpen); }} aria-label="Race data" title="Race data">Race data</button>
        <button className="circ" onClick={fitFleet} aria-label="Zoom to fleet" title="Zoom to fleet">⤢</button>
      </div>
      <div className="playcol">
        <div className={`tag ${buffering ? 'buffering' : label.toLowerCase()}`}>{buffering ? 'LOADING' : label}</div>
        <select className="rate pillsel" value={rate} onChange={(e) => setRate(Number(e.target.value))} aria-label="Playback speed">
          <option value={1}>1 h/s</option><option value={4}>4 h/s</option><option value={24}>1 d/s</option>
        </select>
        <div className="playrow">
          <button className="circ pb" onClick={() => play(-1)} aria-label="Play backwards">{playing && dir < 0 ? '❚❚' : '◀'}</button>
          <button className="circ pb now" onClick={goNow} aria-label="Go to now">Now</button>
          <button className="circ pb fwd" onClick={() => play(1)} aria-label="Play forwards">{playing && dir > 0 ? '❚❚' : '▶'}</button>
        </div>
      </div>
      <button className="wxpill" onClick={() => setDrawer(drawer === 'wx' ? null : 'wx')} aria-label="Weather layers">
        <span className="pi">☰</span><span><b>{layer.label.replace(/ \(.*\)/, '')}</b><small>{layer.unit}{sat ? (satStat && satStat.ok + satStat.bad < satStat.total ? ` · loading clouds ${satStat.ok}/${satStat.total}` : ' · satellite') : ''}</small></span>
      </button>

      <aside className="sidebar">
        <div className="sb-head"><button className="x sb-x" aria-label="Close Boat Selector" onClick={() => { setSbOpen(false); setDrawer((d) => (d === 'fleet' ? null : d)); }}>✕</button><h1>Boat Selector</h1><div className="sub">ARC 2026 · Las Palmas → Rodney Bay</div></div>
        <input className="search" placeholder={`Search ${fleetAt.length} boats…`} value={search} onChange={(e) => setSearch(e.target.value)} />
        <div className="opts">
          <label><input type="checkbox" checked={showFleetSel} onChange={(e) => setShowFleet(e.target.checked)} /> Show all boats</label>
          <label><input type="checkbox" checked={exclCV} onChange={(e) => setExclCV(e.target.checked)} /> Exclude boats via Cape Verde</label>
          <label><input type="checkbox" checked={hideNA} onChange={(e) => setHideNA(e.target.checked)} /> Hide boats that didn't attempt transatlantic</label>
        </div>
        <div className="boats-head"><span className="c-tog" /><span className="c-star">Data</span>{([['pos', 'Pos', 'c-pos'], ['name', 'Boat', 'nm'], ['dur', 'Duration', 'c-dur'], ['dist', 'Distance', 'c-dist']] as const).map(([k, l, c]) => <button key={k} className={`${c} hsort ${sortBy.k === k ? 'on' : ''}`} onClick={() => clickSort(k)}>{l}{sortBy.k === k ? (sortBy.dir === 1 ? ' ▲' : ' ▼') : ''}</button>)}</div>
        <ul className="boats" onMouseLeave={() => setHoverId(null)}>
          {list.map((b) => (
            <li key={b.id} className={`${b.sel ? 'sel' : ''} ${b.hb ? 'hbrow' : ''}`} onClick={() => jumpTo(b.id)} onMouseEnter={() => { if (window.innerWidth >= 900) setHoverId(b.id); }}>
              <button role="switch" aria-checked={isShown(b.id)} aria-label={`Show ${b.name} on the map`} className={`tog ${isShown(b.id) ? 'on' : ''}`} onClick={(e) => { e.stopPropagation(); toggleShown(b.id); }}><i /></button>
              <button className={`star ${favSet.has(b.id) ? 'on' : ''}`} aria-label={favSet.has(b.id) ? `Remove ${b.name} from favourites` : `Add ${b.name} to favourites`} aria-pressed={favSet.has(b.id)} onClick={(e) => { e.stopPropagation(); toggleFav(b.id); }}>{favSet.has(b.id) ? '★' : '☆'}</button>
              <span className={`c-pos ${standings.get(b.id)?.status === 'DNF' ? 'dnf' : ''}`}>{standings.get(b.id)?.status === 'FIN' ? standings.get(b.id)!.pos : standings.get(b.id)?.status}</span>
              <span className="nm">{b.name}</span>
              <span className="c-dur">{(() => { const p = profiles.get(b.id), fin = p?.finishT != null && p.finishT <= tEff; return fmtDur(((fin ? p!.finishT! : tAge) - (p?.startT ?? b.t))); })()}</span>
              <span className="c-dist">{nmFmt(distAt(b.id, b.i))} nm</span>
            </li>
          ))}
        </ul>
        <div className="sb-foot">Positions: YB Tracking (official race viewer). Reported fixes only, never interpolated.</div>
      </aside>

      <section className={`wx ${drawer === 'wx' ? 'open' : ''}`}>
        <div className="wx-h">Weather</div>
        <div className="srow">
          <span className="sl">Satellite</span>
          <button role="switch" aria-checked={view === 'sat'} aria-label="Satellite" className={`tog ${view === 'sat' ? 'on' : ''}`} disabled={future} title={future ? 'Satellite has no forecast' : undefined} onClick={() => setView(view === 'sat' ? 'off' : 'sat')}><i /></button>
          <select aria-label="Satellite layer" value={satId === 'off' ? lastSat.current : satId} onChange={(e) => { lastSat.current = e.target.value as SatId; if (view === 'sat') setSatId(e.target.value as SatId); else if (!future) { setShowScalar(false); setSatId(e.target.value as SatId); } }}>{SATS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}</select>
        </div>
        <div className="srow">
          <span className="sl">Forecast model</span>
          <button role="switch" aria-checked={view === 'model'} aria-label="Forecast model" className={`tog ${view === 'model' ? 'on' : ''}`} onClick={() => setView(view === 'model' ? 'off' : 'model')}><i /></button>
          <select aria-label="Forecast model layer" value={layerId} onChange={(e) => { setLayerId(e.target.value); if (view !== 'model') setView('model'); }}>{LAYERS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}</select>
        </div>
        {future && <div className="lnote">Satellite has no forecast, so it is unavailable in the future.</div>}
        <div className="checks">
          <label><input type="checkbox" checked={showNums} onChange={(e) => setShowNums(e.target.checked)} /> Values</label>
          <label><input type="checkbox" checked={windParts} onChange={(e) => setWindParts(e.target.checked)} /> Wind flow</label>
          <label><input type="checkbox" checked={curParts} onChange={(e) => setCurParts(e.target.checked)} /> Current flow</label>
          <label><input type="checkbox" checked={isobars} onChange={(e) => setIsobars(e.target.checked)} /> Isobars</label>
          {layer.dir && <label><input type="checkbox" checked={dirArrows} onChange={(e) => setDirArrows(e.target.checked)} /> Direction arrows</label>}
          <label><input type="checkbox" checked={showRoute} onChange={(e) => setShowRoute(e.target.checked)} /> Route weather</label>
        </div>
        {view !== 'sat' && <Legend layer={layer} />}
        {!gridAvailable && <div className="src"><span className="warn">No gridded weather stored for {fmtLocal(tEff)}{meta?.hours.length ? ` (stored ${fmtLocal(Date.parse(meta.hours[0] + ':00Z') / 1000)} → ${fmtLocal(Date.parse(meta.hours[meta.hours.length - 1] + ':00Z') / 1000)})` : ' yet'}.</span></div>}
      </section>

      <section className={`info ${drawer === 'info' ? 'open' : ''} ${hoverId ? 'hov' : ''}`}>
        {selBoat && selTrack ? (
          <>
            <div className="info-h">
              <div><div className="bn">{selBoat.hb ? '★ ' : ''}{selBoat.name}</div><div className={`age ${selBoat.stale && !(profiles.get(selBoat.id)?.finishT != null && profiles.get(selBoat.id)!.finishT! <= tEff) ? 'bad' : ''}`}>{(profiles.get(selBoat.id)?.finishT != null && profiles.get(selBoat.id)!.finishT! <= tEff) ? 'Finished' : selBoat.stale ? 'STALE' : ''}</div></div>
              <button className="x only-mobile" onClick={() => setDrawer(null)}>✕</button>
            </div>
            <table className="kv"><tbody>
              <tr><td>Position</td><td>{fmtPos(selBoat.lat, selBoat.lon)}</td></tr>
              <tr><td>To St Lucia</td><td>{Math.round(haversineNm([selBoat.lat, selBoat.lon], [FINISH.lat, FINISH.lon])).toLocaleString()} nm</td></tr>
              <tr><td>From Gran Canaria</td><td>{Math.round(haversineNm([selBoat.lat, selBoat.lon], [START.lat, START.lon])).toLocaleString()} nm</td></tr>
              <tr><td>Reported</td><td>{fmtLocal(selBoat.t)}</td></tr>
              <tr><td>Speed</td><td>{derived ? `${derived.sog.toFixed(1)} kn` : 'n/a'}</td></tr>
              <tr><td>Heading</td><td>{derived ? `${Math.round(derived.cog)}° ${compass(derived.cog)}` : 'n/a'}</td></tr>
              <tr><td>Last report</td><td>{(profiles.get(selBoat.id)?.finishT != null && profiles.get(selBoat.id)!.finishT! <= tEff) ? 'finished' : fmtAgo(tAge - selBoat.t)}</td></tr>
            </tbody></table>
            <button className={`wxrep-btn ${wxOpen ? 'on' : ''}`} onClick={() => setWxOpen(!wxOpen)}>Weather report</button>
          </>
        ) : <div className="empty">Tap a boat to see details.</div>}
      </section>

      <section className={`wxrep ${wxRepId ? 'open' : ''}`}>
        <div className="info-h"><div className="bn">Weather report{wxRepId ? ` · ${tracks.find((t) => t.id === wxRepId)?.name ?? ''}` : ''}</div><button className="x" onClick={() => setWxOpen(false)} aria-label="Close">✕</button></div>
        <WxPanel cur={wxCur} loading={!!wxRepId && wxRepId !== hb?.id && !routeWx} tEff={tEff} />
      </section>

      <div className="datap-grip" title="Drag to resize" onPointerDown={(e) => {
        e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); setResizing(true);
      }} onPointerMove={(e) => { if (!resizing) return; setDataW(Math.round(Math.min(Math.max(window.innerWidth - e.clientX, 320), Math.min(900, window.innerWidth * 0.7)))); }}
        onPointerUp={(e) => { e.currentTarget.releasePointerCapture(e.pointerId); setResizing(false); try { localStorage.setItem('dataw', String(dataW)); } catch { /* ignore */ } }}
        onPointerCancel={() => setResizing(false)} />
      <section className={`datap ${dataOpen ? 'open' : ''}`}>
        <DataTabs favIds={[...favSet]} tracks={dataTracks} profiles={profiles} tEff={tEff} nowS={nowS} masterId={master} rws={rwsAll}
          onPick={(id) => setSel(id)} onClose={() => setDataOpen(false)}
          route={<AnalysisPanel hideHead favIds={[...favSet]} tracks={raceTracks} profiles={profiles} reference={anaRef} bounds={anaBounds} masterId={master} tEff={tEff}
          opts={{ shape: anaShape, avg: anaAvg, fast: anaFast }} setOpts={{ shape: setAnaShape, avg: setAnaAvg, fast: setAnaFast }}
          onClose={() => setDataOpen(false)} />} />
      </section>

      <footer className="timeline">
        {wxErr && !refreshing && !wxLoad && <div className="tl-prog err"><span>Couldn't load weather — retrying…</span></div>}
        {!refreshing && !wxLoad && !wxErr && bgLoad && <div className="tl-prog bg" role="progressbar"><div className="fill" style={{ width: `${Math.max(2, (bgLoad.done / bgLoad.total) * 100)}%` }} /><span>Downloading weather in the background · {bgLoad.done}/{bgLoad.total} hours — you can keep using the map</span></div>}
        {(refreshing || wxLoad) && (() => {
          const g = status?.gridRefresh; const r = refreshing && g ? { d: g.done, t: g.total, l: 'Fetching weather from Open-Meteo' } : { d: wxLoad!.done, t: wxLoad!.total, l: 'Loading weather' };
          return <div className="tl-prog" role="progressbar" aria-valuemin={0} aria-valuemax={r.t} aria-valuenow={r.d}><div className="fill" style={{ width: `${Math.max(3, (r.d / Math.max(r.t, 1)) * 100)}%` }} /><span>{r.l} · {r.d}/{r.t}</span></div>;
        })()}
        <TimeStrips tMin={tMin} tMax={tMax} tEff={tEff} nowS={nowS} pings={fixTimes}
          onPick={(t) => { setPlaying(false); setT(Math.min(Math.max(t, tMin), tMax)); }} />
        {tEff > nowS && <div className="tl-note">Forecast: model weather.{savedView.current ? ' Satellite has no forecast, so the model colour map is showing.' : ''} Boats stay at last report, never predicted.</div>}
      </footer>

    </div>
  );
}

const DAY = 86400;
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Horizontal picker: swipe/scroll and the cell that settles in the centre is selected (tap also works). */
function SnapStrip({ n, stride, sel, onSel, render, className, gap = 6, bare }: { gap?: number; bare?: boolean; n: number; stride: number; sel: number; onSel(i: number): void; render(i: number): React.ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const user = useRef(false), prog = useRef(false), tmr = useRef<number>(0), progT = useRef<number>(0), selRef = useRef(sel);
  selRef.current = sel;
  const [pad, setPad] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    const f = () => setPad(Math.max(0, el.clientWidth / 2 - (stride - gap) / 2));
    f(); const ro = new ResizeObserver(f); ro.observe(el); return () => ro.disconnect();
  }, [stride]);
  useEffect(() => {
    const el = ref.current; if (!el || user.current) return;
    const target = sel * stride;
    if (Math.abs(el.scrollLeft - target) > 1) {
      // a tap on a date or time, the Now button, or any other long jump slides there; one-step changes (replay) stay instant
      const slide = Math.abs(el.scrollLeft - target) > stride * 2.5;
      prog.current = true; el.scrollTo({ left: target, behavior: slide ? 'smooth' : 'auto' });
      window.clearTimeout(progT.current);
      progT.current = window.setTimeout(() => { prog.current = false; }, slide ? Math.min(900, 250 + Math.abs(el.scrollLeft - target) * 0.35) : 120);
    }
  }, [sel, stride, pad, n]);
  const onScroll = () => {
    const el = ref.current; if (!el || prog.current) return;
    user.current = true; window.clearTimeout(tmr.current);
    tmr.current = window.setTimeout(() => { user.current = false; }, 220);
    const i = Math.min(Math.max(Math.round(el.scrollLeft / stride), 0), n - 1);
    if (i !== selRef.current) onSel(i);
  };
  // Click-and-drag with a mouse (touch already swipes natively).
  const drag = useRef<{ x: number; left: number; moved: boolean } | null>(null);
  const suppress = useRef(false);
  const onDown = (e: React.PointerEvent) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return; const el = ref.current; if (!el) return;
    drag.current = { x: e.clientX, left: el.scrollLeft, moved: false }; el.style.scrollSnapType = 'none'; user.current = true; el.setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current, el = ref.current; if (!d || !el) return;
    if (Math.abs(e.clientX - d.x) > 3) d.moved = true;
    el.scrollLeft = d.left - (e.clientX - d.x);
  };
  const onUp = (e: React.PointerEvent) => {
    const d = drag.current, el = ref.current; if (!d || !el) return; drag.current = null; suppress.current = d.moved; window.setTimeout(() => { suppress.current = false; }, 50);
    el.releasePointerCapture(e.pointerId); el.style.scrollSnapType = '';
    const i = Math.min(Math.max(Math.round(el.scrollLeft / stride), 0), n - 1);
    el.scrollTo({ left: i * stride, behavior: 'smooth' }); onSel(i);
    window.setTimeout(() => { user.current = false; }, 300);
  };
  return (
    <div className={`strip ${className ?? ''}`} ref={ref} onScroll={onScroll} style={{ paddingLeft: pad, paddingRight: pad }}
      onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}
      onClickCapture={(e) => { if (drag.current?.moved || suppress.current) { e.stopPropagation(); e.preventDefault(); } }}>
      {Array.from({ length: n }, (_, i) => (
        bare
          ? <div key={i} className={`tick${i === sel ? ' sel' : ''}`} style={{ width: stride }} onClick={() => { user.current = false; onSel(i); }}>{render(i)}</div>
          : <button key={i} className={`cell${i === sel ? ' sel' : ''}`} style={{ width: stride - gap }} onClick={() => { user.current = false; onSel(i); }}>{render(i)}</button>
      ))}
    </div>
  );
}

function TimeStrips({ tMin, tMax, tEff, nowS, onPick }: { tMin: number; tMax: number; tEff: number; nowS: number; pings?: number[]; onPick(t: number): void }) {
  const off = tzOff(nowS); // device timezone (fixed at the current offset)
  const dayStart = (t: number) => Math.floor((t + off) / DAY) * DAY - off;
  const d0 = dayStart(tMin), nDays = Math.floor((dayStart(tMax) - d0) / DAY) + 1;
  const selDay = dayStart(tEff), dayIdx = Math.floor((selDay - d0) / DAY);
  const step = HOUR;
  const h0 = Math.floor((tMin + off) / step) * step - off, nH = Math.floor((tMax - h0) / step) + 1;
  const hIdx = Math.min(Math.max(Math.floor((tEff - h0) / step), 0), nH - 1);
  const pick = (t: number) => onPick(Math.min(Math.max(t, tMin), tMax));
  return (
    <div className="strips">
      <SnapStrip className="days" n={nDays} stride={90} sel={dayIdx} onSel={(i) => pick(d0 + i * DAY + (tEff - selDay))}
        render={(i) => { const d = d0 + i * DAY, dt = new Date((d + off) * 1000); return <><span className="d1">{WD[dt.getUTCDay()]} <small>{dt.getUTCDate()}</small></span>{d === dayStart(nowS) && <i className="dot" />}</>; }} />
      <div className="ruler">
        <div className="rnow">{(() => { const dt = new Date((tEff + off) * 1000); return `${String(dt.getUTCHours()).padStart(2, '0')}:${String(dt.getUTCMinutes()).padStart(2, '0')}`; })()}</div>
        <SnapStrip bare gap={0} className="hours" n={nH} stride={12} sel={hIdx} onSel={(i) => { const hr = new Date((h0 + i * step + off) * 1000).getUTCHours(); if (i !== hIdx && hr % 4 === 0) haptic(); pick(h0 + i * step); }}
          render={(i) => {
            const a = h0 + i * step, dt = new Date((a + off) * 1000), hr = dt.getUTCHours(), big = hr % 4 === 0, now = nowS >= a && nowS < a + step;
            const fc = a >= nowS, first = fc && a - step < nowS;
            return <>{fc && <i className={`fcbg${first ? ' first' : ''}`} />}{first && <span className="fclab">Forecast ▸</span>}<i className={`tk ${big ? 'big' : 'small'}${now ? ' isnow' : ''}`} />{big && <span className="tl">{String(hr).padStart(2, '0')}:00</span>}</>;
          }} />
        <div className="rmark" />
      </div>
      <div className="tzl">Times in {Intl.DateTimeFormat().resolvedOptions().timeZone} · {new Date(nowS * 1000).toLocaleTimeString(undefined, { timeZoneName: 'short' }).split(' ').pop()}</div>
    </div>
  );
}

function Legend({ layer }: { layer: LayerDef }) {
  const lo = layer.stops[0][0], hi = layer.stops[layer.stops.length - 1][0];
  const pos = layer.pos ?? ((v: number) => ((v - lo) / (hi - lo)) * 100);
  const grad = layer.stops.map(([v, c]) => `${c} ${pos(v)}%`).join(',');
  return (
    <div className="legend"><div className="bar" style={{ backgroundImage: `linear-gradient(90deg,${grad})` }} />
      {layer.ticks
        ? <div className="ticks">{layer.ticks.map((t) => <span key={t} style={{ left: `${pos(t)}%` }}>{t}</span>)}</div>
        : <div className="lab"><span>{lo}</span><span>{layer.label.includes(layer.unit) ? layer.label : `${layer.label} (${layer.unit})`}</span><span>{hi}+</span></div>}
      {layer.ticks && <div className="lab"><span /><span>{layer.label.includes(layer.unit) ? layer.label : `${layer.label} (${layer.unit})`}</span><span /></div>}
      {layer.note && <div className="lnote">{layer.note}</div>}</div>
  );
}

const ROWS: { label: string; keys: [string, string, number][]; dirKey?: string; dirNote?: string }[] = [
  { label: 'Wind', keys: [['wind_speed_kn', 'kn', 0], ['wind_gust_kn', 'gust kn', 0]], dirKey: 'wind_dir_deg', dirNote: 'from' },
  { label: 'Waves', keys: [['wave_height_m', 'm', 1], ['wave_period_s', 's', 1]], dirKey: 'wave_dir_deg', dirNote: 'from' },
  { label: 'Swell', keys: [['swell_height_m', 'm', 1], ['swell_period_s', 's', 1]], dirKey: 'swell_dir_deg', dirNote: 'from' },
  { label: 'Wind waves', keys: [['windwave_height_m', 'm', 1]] },
  { label: 'Current', keys: [['current_speed_kn', 'kn', 1]], dirKey: 'current_dir_deg', dirNote: 'toward' },
  { label: 'Pressure', keys: [['pressure_hpa', 'hPa', 0]] },
  { label: 'Sea temp', keys: [['sst_c', '°C', 1]] },
];
function cell(j: Journey | undefined, r: (typeof ROWS)[number]) {
  const w = j?.weather; if (!w) return null;
  const parts: string[] = []; let any = false;
  for (const [k, u, d] of r.keys) { const v = w[k]; if (v != null) { any = true; parts.push(`${v.toFixed(d)} ${u}`); } }
  if (r.dirKey && w[r.dirKey] != null) { any = true; parts.push(`${Math.round(w[r.dirKey]!)}° ${compass(w[r.dirKey]!)} (${r.dirNote})`); }
  const tag = j?.weather_provenance?.[r.keys[0][0]]; const t = tag ? (tag.includes('reanalysis') ? 'R' : 'M') : '';
  return { text: any ? parts.join(' · ') : null, tag: t, title: tag };
}
function WxPanel({ cur, loading, tEff }: { cur: Journey | undefined; loading: boolean; tEff: number }) {
  if (loading) return <div className="wxp"><div className="note">Loading…</div></div>;
  if (!cur) return <div className="wxp"><div className="note">No weather before the first report.</div></div>;
  const ts = Date.parse(cur.ts_utc) / 1000;
  return (
    <div className="wxp">
      <div className="wxp-h">Weather at <b>{fmtLocal(ts)}</b>{tEff - ts > 5 * 3600 && <span className="warn"> (no newer data)</span>}</div>
      <table className="kv wxt">
        <tbody>{ROWS.map((r) => { const a = cell(cur, r); if (!a?.text && !cur.weather) return null;
          return (<tr key={r.label}><td>{r.label}</td><td title={a?.title}>{a?.text ?? <span className="na">n/a</span>}</td></tr>); })}</tbody></table>
      {!cur.weather && <div className="warn">{cur.weather_status}</div>}
    </div>
  );
}

const nmFmt = (n: number) => (n >= 100 ? Math.round(n).toLocaleString() : n.toFixed(1));
const fmtDur = (sec: number) => { const h = Math.round(sec / 3600); return h >= 48 ? `${Math.floor(h / 24)} d ${h % 24} h` : `${h} h`; };
const fmtGap = (sec: number | null) => (sec == null ? 'n/a' : Math.abs(sec) < 1800 ? 'level' : `${fmtDur(Math.abs(sec))} ${sec < 0 ? 'ahead' : 'behind'}`);
const fmtNS = (nm: number) => (Math.abs(nm) < 0.5 ? 'on the line' : `${Math.round(Math.abs(nm)).toLocaleString()} nm ${nm > 0 ? 'north' : 'south'}`);
function DevBlock({ title, d }: { title: string; d: Deviation | null }) {
  if (!d) return <><div className="wx-h">{title}</div><div className="note">Not enough of the course covered yet.</div></>;
  return (
    <>
      <div className="wx-h">{title}</div>
      <table className="kv"><tbody>
        <tr><td>Furthest off</td><td>{fmtNS(d.maxC)} at {Math.round(d.maxAtS * 100)}% (average gap {Math.round(d.meanAbsC)} nm)</td></tr>
        <tr><td>Time</td><td>{fmtGap(d.dtS)} at the same point</td></tr>
        <tr><td>Distance</td><td>{Math.round(d.sailedNm).toLocaleString()} nm vs {Math.round(d.refNm).toLocaleString()} nm ({d.sailedNm - d.refNm >= 0 ? '+' : '−'}{Math.abs(Math.round(d.sailedNm - d.refNm)).toLocaleString()} nm)</td></tr>
      </tbody></table>
    </>
  );
}
function AnalysisPanel({ hideHead, favIds, tracks, profiles, reference, bounds, masterId, tEff, opts, setOpts, onClose }: {
  hideHead?: boolean; favIds: string[]; tracks: Track[]; profiles: Map<string, Profile> | null; reference: Reference | null; bounds: Reference | null; masterId: string | null; tEff: number;
  opts: { shape: boolean; avg: boolean; fast: boolean }; setOpts: { shape(v: boolean): void; avg(v: boolean): void; fast(v: boolean): void };
  onClose(): void;
}) {
  const boat = tracks.find((t) => t.id === masterId), prof = masterId && profiles ? profiles.get(masterId) : undefined;
  const dAvg = reference && prof ? deviation(prof, tEff, reference.avgC, reference.avgT) : null;
  const dFast = reference && prof ? deviation(prof, tEff, reference.fastest.c, reference.fastest.t) : null;
  const avgDur = reference && profiles && reference.finishers.length ? reference.finishers.reduce((a, id) => { const p = profiles.get(id)!; return a + (p.finishT! - p.startT); }, 0) / reference.finishers.length : 0;
  // Other paths to compare: the slowest finisher, the most direct finisher (least distance sailed), and the favourites (blue)
  const extra = useMemo(() => {
    if (!reference || reference.partial || !profiles) return null;
    const fin = reference.finishers.map((id) => { const p = profiles.get(id), t = tracks.find((x) => x.id === id); return p && t && p.finishT != null ? { id, name: t.name, p, dur: p.finishT - p.startT, nm: legsOf(t.pts.filter((q) => q[0] <= p.finishT! + 1)).reduce((a, l) => a + l.nm, 0) } : null; }).filter((x): x is NonNullable<typeof x> => !!x);
    if (!fin.length) return null;
    const slow = fin.reduce((a, b) => (b.dur > a.dur ? b : a)), direct = fin.reduce((a, b) => (b.nm < a.nm ? b : a));
    return { slow: { id: slow.id, name: slow.name, c: slow.p.c, dur: slow.dur }, direct: { id: direct.id, name: direct.name, c: direct.p.c, nm: direct.nm } };
  }, [reference, profiles, tracks]);
  const favLines = favIds.filter((id) => id !== masterId && profiles?.get(id)).map((id, i) => { const p = profiles!.get(id)!; return { id, name: tracks.find((t) => t.id === id)?.name ?? id, color: BLUES[i % BLUES.length], c: p.c.map((v, j) => (v != null && p.t[j] != null && p.t[j]! <= tEff ? v : null)) }; });
  // chart: cross-track (nm, + north) against progress along the course
  const W = 360, H = 150, pad = 8;
  const bc = prof ? prof.c.map((v, j) => (v != null && prof.t[j] != null && prof.t[j]! <= tEff ? v : null)) : [];
  const bnd = bounds ?? reference; // purple bounds: every boat so far
  const all: number[] = reference ? [...(bnd?.minC ?? []), ...(bnd?.maxC ?? []), ...bc, ...(extra?.slow.c ?? []), ...(extra?.direct.c ?? []), ...favLines.flatMap((f) => f.c)].filter((v): v is number => v != null) : [];
  const ext = Math.max(20, ...all.map((v) => Math.abs(v))) * 1.1;
  const X = (j: number) => pad + (1 - j / (GRID - 1)) * (W - 2 * pad), // east (Las Palmas) on the right, west (Rodney Bay) on the left, like the map
     Y = (v: number) => H / 2 - (v / ext) * (H / 2 - pad);
  const line = (a: (number | null)[]) => { let d = '', pen = false; a.forEach((v, j) => { if (v == null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${X(j).toFixed(1)},${Y(v).toFixed(1)}`; pen = true; }); return d; };
  return (
    <>
      {!hideHead && <div className="info-h"><div className="bn">Route analysis</div><button className="x" onClick={onClose} aria-label="Close">✕</button></div>}
      <div className="note">{reference?.partial ? 'Nobody has finished by this time, so the green line is the average of the three furthest along.' : `The average and fastest paths come from the boats that have finished (within ${FINISH_RADIUS_NM} nm of Rodney Bay) by the time on the timeline, so they change as more boats arrive.`} The purple area always covers every boat so far.</div>
      <div className="anaopts">
        <label><input type="checkbox" checked={opts.shape} onChange={(e) => setOpts.shape(e.target.checked)} /> Spread of the fleet</label>
        <label><input type="checkbox" checked={opts.avg} onChange={(e) => setOpts.avg(e.target.checked)} /> Average path</label>
        <label><input type="checkbox" checked={opts.fast} onChange={(e) => setOpts.fast(e.target.checked)} /> Fastest path</label>
      </div>
      {!profiles ? <div className="note">Working…</div> : !reference ? <div className="note">No boat has reported by this time. Move the timeline forward.</div> : (
        <>
          <table className="kv"><tbody>
            {reference.partial
              ? <><tr><td>Reference</td><td>No finishers yet · all {reference.partial.boats} boat{reference.partial.boats === 1 ? '' : 's'} so far</td></tr>
                <tr><td>Fastest</td><td>Average of {reference.partial.leaderNames.join(', ')}</td></tr></>
              : <><tr><td>Reference</td><td>{reference.finishers.length} finisher{reference.finishers.length === 1 ? '' : 's'}{reference.excludedCV.length ? ` (${reference.excludedCV.length} via Cape Verde left out)` : ''}</td></tr>
                <tr><td>Fastest</td><td>{reference.fastest.name} · {fmtDur(reference.fastest.durationS)}</td></tr>
                <tr><td>Slowest</td><td>{extra ? `${extra.slow.name} · ${fmtDur(extra.slow.dur)}` : '–'}</td></tr>
                <tr><td>Most direct</td><td>{extra ? `${extra.direct.name} · ${Math.round(extra.direct.nm).toLocaleString()} nm sailed` : '–'}</td></tr>
                <tr><td>Average time</td><td>{fmtDur(avgDur)}</td></tr></>}
          </tbody></table>
          {boat && (
            <>
              <div className="wx-h" style={{ marginTop: 10 }}>{boat.name}</div>
              <svg className="anachart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Cross-track position against progress">
                <path d={(() => { const ix = bnd!.maxC.map((_, j) => j).filter((j) => bnd!.maxC[j] != null && bnd!.minC[j] != null); return ix.length < 2 ? '' : `${ix.map((j, k) => `${k ? 'L' : 'M'}${X(j).toFixed(1)},${Y(bnd!.maxC[j]!).toFixed(1)}`).join('')}${[...ix].reverse().map((j) => `L${X(j).toFixed(1)},${Y(bnd!.minC[j]!).toFixed(1)}`).join('')}Z`; })()} fill="rgba(154,134,255,.25)" />
                <line x1={pad} x2={W - pad} y1={H / 2} y2={H / 2} stroke="rgba(255,255,255,.15)" />
                {extra && <path d={line(extra.slow.c)} fill="none" stroke="#f87171" strokeWidth="1.4" />}
                {extra && <path d={line(extra.direct.c)} fill="none" stroke="#c084fc" strokeWidth="1.4" />}
                <path d={line(reference.fastest.c)} fill="none" stroke="#4ade80" strokeWidth="1.5" />
                {favLines.map((f) => <path key={f.id} d={line(f.c)} fill="none" stroke={f.color} strokeWidth="1.6" />)}
                <path d={line(reference.avgC)} fill="none" stroke="#fff" strokeWidth="1.5" strokeDasharray="4 3" />
                <path d={line(bc)} fill="none" stroke="#ffb300" strokeWidth="2" />
                <text x={W - pad - 2} y={12} textAnchor="end" className="ct">north</text><text x={W - pad - 2} y={H - 4} textAnchor="end" className="ct">south</text><text x={pad + 2} y={H / 2 - 4} className="ct">← Rodney Bay</text><text x={W - pad - 2} y={H / 2 - 4} textAnchor="end" className="ct">Las Palmas</text>
              </svg>
              <div className="chartkey" style={{ flexWrap: 'wrap' }}><span style={{ color: '#ffb300' }}>━ {boat.name}</span><span>┅ average</span><span style={{ color: '#4ade80' }}>━ {reference.partial ? 'leaders (top 3)' : `fastest · ${reference.fastest.name}`}</span>{extra && <span style={{ color: '#f87171' }}>━ slowest · {extra.slow.name}</span>}{extra && <span style={{ color: '#c084fc' }}>━ most direct · {extra.direct.name}</span>}{favLines.map((f) => <span key={f.id} style={{ color: f.color }}>━ {f.name}</span>)}</div>
              <DevBlock title="Against the average path" d={dAvg} />
              <DevBlock title="Against the fastest path" d={dFast} />
            </>
          )}
        </>
      )}
      <div className="note">Positions are reported fixes joined by straight lines, measured along and across the straight course from Las Palmas to Rodney Bay. Nothing is predicted.</div>
    </>
  );
}
