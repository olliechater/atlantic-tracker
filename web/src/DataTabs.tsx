import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Track } from './api';
import type { Profile } from './analysis';
import { LAYERS } from './colors';
import { avgSpeed, dailyRuns, eligible, exposure, extremeLegs, fullDays, leaderboard, legs, mean, median, rankSeries, speedBins, wxAt, wxSamples, wxSum, wxHours, wxAvg, wxMax, wxMin, wxHoursAbove, wxLongestBelow, wxEvents, type WxSample, type RW, DAY } from './analytics';

export const BLUES = ['#38bdf8', '#3b82f6', '#22d3ee', '#818cf8', '#60a5fa', '#0ea5e9', '#93c5fd', '#6366f1']; // favourite boats: shades of blue
const SEL = '#ffb300', BEST = '#4ade80', WORST = '#f87171', MID = '#9aa7b4', BOX = 'rgba(79,195,247,.24)';
const fmtD = (t: number) => new Date(t * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
void fmtD;
const fmtDay = (t: number) => new Date(t * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const f0 = (n: number) => (Number.isFinite(n) ? Math.round(n).toLocaleString() : '–');
const f1 = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? '–' : n.toFixed(1));

interface S { id: string; label: string; color: string; y: (number | null)[]; w?: number; dash?: string; op?: number }
interface Band { lo: (number | null)[]; hi: (number | null)[]; color: string }
function Chart({ xs, series, xFmt, yFmt = (v: number) => String(Math.round(v)), now, yRev, h = 150, yMin, band, w = 360 }: { xs: number[]; series: S[]; xFmt: (x: number) => string; yFmt?: (v: number) => string; now?: number; yRev?: boolean; h?: number; yMin?: number; band?: Band; w?: number }) {
  const W = w, L = 34, Rr = 8, T = 8, B = 18;
  const vals = [...series.flatMap((s) => s.y), ...(band ? [...band.lo, ...band.hi] : [])].filter((v): v is number => v != null && Number.isFinite(v));
  if (!xs.length || !vals.length) return <div className="note">Nothing to plot yet.</div>;
  let lo = yMin ?? Math.min(...vals), hi = Math.max(...vals); if (hi - lo < 1e-6) hi = lo + 1;
  const x0 = xs[0], x1 = xs[xs.length - 1] || x0 + 1, X = (x: number) => L + ((x - x0) / (x1 - x0 || 1)) * (W - L - Rr);
  const Y = (v: number) => { const f = (v - lo) / (hi - lo); return T + (yRev ? f : 1 - f) * (h - T - B); };
  const path = (s: S) => { let d = '', pen = false; s.y.forEach((v, i) => { if (v == null || !Number.isFinite(v)) { pen = false; return; } d += `${pen ? 'L' : 'M'}${X(xs[i]).toFixed(1)},${Y(v).toFixed(1)}`; pen = true; }); return d; };
  const bandPath = () => { // one polygon per unbroken run: along the highest values, back along the lowest
    if (!band) return ''; let d = ''; let run: number[] = [];
    const flush = () => { if (run.length) { d += run.map((i, k) => `${k ? 'L' : 'M'}${X(xs[i]).toFixed(1)},${Y(band.hi[i]!).toFixed(1)}`).join('') + [...run].reverse().map((i) => `L${X(xs[i]).toFixed(1)},${Y(band.lo[i]!).toFixed(1)}`).join('') + 'Z'; run = []; } };
    xs.forEach((_, i) => { if (band.lo[i] != null && band.hi[i] != null) run.push(i); else flush(); }); flush(); return d;
  };
  const yt = [0, 1, 2, 3].map((k) => lo + ((hi - lo) * k) / 3), xt = [0, 1, 2, 3].map((k) => x0 + ((x1 - x0) * k) / 3);
  return (
    <svg className="anachart" viewBox={`0 0 ${W} ${h}`} style={w !== 360 ? { height: h, width: '100%' } : undefined}>
      {yt.map((v, i) => <g key={i}><line x1={L} x2={W - Rr} y1={Y(v)} y2={Y(v)} stroke="rgba(255,255,255,.08)" /><text x={L - 3} y={Y(v) + 3} textAnchor="end" className="ct">{yFmt(v)}</text></g>)}
      {xt.map((x, i) => <text key={i} x={X(x)} y={h - 4} textAnchor={i === 0 ? 'start' : i === 3 ? 'end' : 'middle'} className="ct">{xFmt(x)}</text>)}
      {band && <path d={bandPath()} fill={band.color} stroke="rgba(79,195,247,.55)" strokeWidth=".6" />}
      {series.map((s) => <path key={s.id} d={path(s)} fill="none" stroke={s.color} strokeWidth={s.w ?? 1.5} strokeDasharray={s.dash} opacity={s.op ?? 1} strokeLinejoin="round" />)}
      {now != null && now >= x0 && now <= x1 && <line x1={X(now)} x2={X(now)} y1={T} y2={h - B} stroke="#fff" strokeOpacity=".7" strokeWidth=".8" strokeDasharray="3 3" />}
    </svg>
  );
}
/** A chart that is as tall as the visible Data panel from where it starts down to the timeline; the content below it is reached by scrolling. */
function FillChart({ render }: { render: (w: number, h: number) => ReactNode }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 360, h: 300 });
  useLayoutEffect(() => {
    const el = wrap.current, panel = el?.closest('.datap') as HTMLElement | null; if (!el || !panel) return;
    const measure = () => {
      const top = el.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop;
      const w = Math.max(240, Math.round(el.clientWidth)), h = Math.max(220, Math.round(panel.clientHeight - top - 14));
      setSize((o) => (o.w === w && o.h === h ? o : { w, h }));
    };
    measure(); const ro = new ResizeObserver(measure); ro.observe(panel); ro.observe(el); if (el.parentElement) ro.observe(el.parentElement);
    return () => ro.disconnect();
  }, []);
  return <div ref={wrap} style={{ minHeight: 220 }}>{render(size.w, size.h)}</div>;
}
const Key = ({ items }: { items: { label: string; color: string; dash?: boolean; box?: boolean }[] }) => <div className="chartkey" style={{ flexWrap: 'wrap' }}>{items.map((i) => <span key={i.label} style={{ color: i.color }}>{i.box ? '▇' : i.dash ? '┅' : '━'} {i.label}</span>)}</div>;
function RangeTbl({ rows, names, sel, favs = [], favColor }: { favs?: string[]; favColor?: (id: string) => string; rows: { label: string; vals: Map<string, number>; fmt: (n: number) => string }[]; names: Map<string, string>; sel: string | null }) {
  const sub = (t: string) => <span style={{ opacity: 0.65, fontSize: 10.5 }}>{t}</span>;
  const cols = rows.map((r) => { const a = [...r.vals].filter(([, v]) => Number.isFinite(v)).sort((x, y) => y[1] - x[1]); return a.length ? { r, a, hi: a[0], lo: a[a.length - 1], me: sel ? r.vals.get(sel) : undefined } : null; }).filter((c): c is NonNullable<typeof c> => !!c);
  if (!cols.length) return null;
  const cell = (id: string | undefined, v: number | undefined, f: (n: number) => string) => <>{sub(id ? names.get(id) ?? '–' : '–')}<br />{v != null && Number.isFinite(v) ? f(v) : '–'}</>;
  const line = (label: string, f: (c: (typeof cols)[number]) => ReactNode) => <tr key={label}><td>{label}</td>{cols.map((c) => <td key={c.r.label}>{f(c)}</td>)}</tr>;
  const c0 = cols[0];
  const lines = [
    { k: c0.hi[1], n: 0, el: line('Highest', (c) => cell(c.hi[0], c.hi[1], c.r.fmt)) },
    { k: c0.me ?? -Infinity, n: 1, el: line('Selected', (c) => cell(sel ?? undefined, c.me, c.r.fmt)) },
    { k: mean(c0.a.map((x) => x[1])), n: 2, el: line('Fleet average', (c) => <>{sub(`${c.a.length} boats`)}<br />{c.r.fmt(mean(c.a.map((x) => x[1])))}</>) },
    { k: c0.lo[1], n: 3, el: line('Lowest', (c) => cell(c.lo[0], c.lo[1], c.r.fmt)) },
    ...favs.map((id, i) => ({ k: c0.r.vals.get(id) ?? -Infinity, n: 4 + i, el: <tr key={'f' + id}><td style={{ color: favColor?.(id) }}>Favourite</td>{cols.map((c) => <td key={c.r.label} style={{ color: favColor?.(id) }}>{cell(id, c.r.vals.get(id), c.r.fmt)}</td>)}</tr> })),
  ].sort((x, y) => (y.k - x.k) || (x.n - y.n)); // ranked by the first column, so the selected boat sits where it falls between highest and lowest
  return <table className="kv tight rtab"><thead><tr><th></th>{cols.map((c) => <th key={c.r.label}>{c.r.label}</th>)}</tr></thead><tbody>{lines.map((l) => l.el)}</tbody></table>;
}
type StatRow = { label: string; fn: (s: WxSample[]) => number; fmt: (n: number) => string };
/** What to measure for each weather layer over a boat's whole journey so far: totals, averages, peaks and time above a threshold, not just a single reading. */
function statRows(layer: { v: string; unit: string; decimals: number }): StatRow[] {
  const d = (n: number) => (x: number) => `${x.toFixed(n)}${layer.unit === '%' ? '%' : ' ' + layer.unit}`, hrs = (x: number) => `${Math.round(x)} h`;
  switch (layer.v) {
    case 'precip_mm': return [{ label: 'Total rain fallen on the boat', fn: wxSum, fmt: (x) => `${x.toFixed(x < 10 ? 1 : 0)} mm` }, { label: 'Hours of rain (0.1 mm/h or more)', fn: (s) => wxHoursAbove(s, 0.1), fmt: hrs }, { label: 'Heaviest rain rate', fn: wxMax, fmt: d(1) }];
    case 'wind_speed_kn': return [{ label: 'Average', fn: wxAvg, fmt: d(1) }, { label: 'Peak', fn: wxMax, fmt: d(0) }, { label: 'Longest calm (under 8 kn)', fn: (s) => wxLongestBelow(s, 8), fmt: hrs }];
    case 'wind_gust_kn': return [{ label: 'Strongest gust', fn: wxMax, fmt: d(0) }, { label: 'Average', fn: wxAvg, fmt: d(1) }, { label: 'Hours above 35 kn', fn: (s) => wxHoursAbove(s, 35), fmt: hrs }];
    case 'wave_height_m': return [{ label: 'Average', fn: wxAvg, fmt: d(1) }, { label: 'Biggest', fn: wxMax, fmt: d(1) }, { label: 'Hours above 2 m', fn: (s) => wxHoursAbove(s, 2), fmt: hrs }];
    case 'swell_height_m': return [{ label: 'Average', fn: wxAvg, fmt: d(1) }, { label: 'Biggest', fn: wxMax, fmt: d(1) }, { label: 'Hours above 3 m', fn: (s) => wxHoursAbove(s, 3), fmt: hrs }];
    case 'precip_prob_pct': return [{ label: 'Average', fn: wxAvg, fmt: d(0) }, { label: 'Hours above 50%', fn: (s) => wxHoursAbove(s, 50), fmt: hrs }];
    case 'cape_jkg': return [{ label: 'Average', fn: wxAvg, fmt: d(0) }, { label: 'Peak', fn: wxMax, fmt: d(0) }, { label: 'Hours above 60%', fn: (s) => wxHoursAbove(s, 60), fmt: hrs }];
    case 'cloud_pct': return [{ label: 'Average', fn: wxAvg, fmt: d(0) }, { label: 'Hours above 80%', fn: (s) => wxHoursAbove(s, 80), fmt: hrs }];
    case 'pressure_hpa': return [{ label: 'Average', fn: wxAvg, fmt: d(0) }, { label: 'Lowest reading', fn: wxMin, fmt: d(0) }, { label: 'Highest reading', fn: wxMax, fmt: d(0) }];
    case 'sst_c': case 'air_temp_c': return [{ label: 'Average', fn: wxAvg, fmt: d(1) }, { label: 'Coolest', fn: wxMin, fmt: d(1) }, { label: 'Warmest', fn: wxMax, fmt: d(1) }];
    default: return [{ label: 'Average', fn: wxAvg, fmt: d(layer.decimals) }, { label: 'Peak', fn: wxMax, fmt: d(layer.decimals) }];
  }
}
function Tbl({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return <table className="kv tight"><thead><tr>{head.map((h, i) => <th key={i}>{h}</th>)}</tr></thead><tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody></table>;
}

const TABS = ['Route', 'Speed', 'Distance', 'Weather'] as const;
type Tab = (typeof TABS)[number];
const WX_STEP = 3 * 3600;
const SHOWN_LAYERS = ['wind', 'rain', 'waves']; // charts shown, in this order

export default function DataTabs({ tracks, profiles, tEff, nowS, masterId, rws, favIds, onPick, route, onClose }: {
  favIds: string[]; tracks: Track[]; profiles: Map<string, Profile> | null; tEff: number; nowS: number; masterId: string | null;
  rws: Map<string, RW> | null; onPick(id: string): void; route: ReactNode; onClose(): void;
}) {
  const [tab, setTab] = useState<Tab>('Route');
  const tq = Math.floor(tEff / 1800) * 1800;
  // tracks arrive already filtered by the Boat Selector (Cape Verde / didn't attempt)
  // Every analysis stops at the boat's finish: whatever it does moored up afterwards (0 nm days, 0 kn legs, mooring weather) is not part of the race.
  const el = useMemo(() => (profiles && tab !== 'Route' ? eligible(tracks, profiles, nowS, false).map((t) => {
    const ft = profiles.get(t.id)?.finishT; if (ft == null) return t;
    const k = t.pts.findIndex((p) => p[0] > ft + 1); return k < 0 ? t : { ...t, pts: t.pts.slice(0, Math.max(2, k)) };
  }) : []), [tracks, profiles, nowS, tab]);
  const names = useMemo(() => new Map(tracks.map((t) => [t.id, t.name])), [tracks]);
  const selId = masterId && el.some((t) => t.id === masterId) ? masterId : null;
  const selName = selId ? names.get(selId)! : '';
  // Favourites ticked in the Boat Selector join the charts and tables (never twice: the selected boat, and the max/min boats, keep their own colour)
  const favAll = useMemo(() => new Set(favIds), [favIds]);
  const favOrder = useMemo(() => favIds.filter((id) => el.some((t) => t.id === id)), [favIds, el]);
  const favColor = (id: string) => BLUES[Math.max(0, favOrder.indexOf(id)) % BLUES.length];
  const favsExcept = (ex: (string | null | undefined)[]) => favOrder.filter((id) => !ex.includes(id));
  const tStart = useMemo(() => (el.length ? Math.min(...el.map((t) => t.pts[0][0])) : 0), [el]);
  const tEnd = useMemo(() => (el.length ? Math.max(...el.map((t) => t.pts[t.pts.length - 1][0])) : 0), [el]);
  const upTo = Math.min(tq, tEnd);
  const cut = (xs: number[]) => xs.filter((x) => x <= upTo);

  // ---- per-tab data
  const speed = useMemo(() => (tab === 'Speed' && el.length ? speedBins(el, tStart, tEnd) : null), [tab, el, tStart, tEnd]);
  const days = useMemo(() => { if (tab !== 'Distance') return null; const per = new Map<string, { t: number; nm: number }[]>(); for (const b of el) { const r = dailyRuns(b.pts, upTo); if (r) per.set(b.id, fullDays(r, b.pts[0][0], upTo)); } return per; }, [tab, el, upTo]);
  // Weather: for every model layer, the lowest and highest value any boat met at each time, the fleet average, and the selected boat. Whole race at once, nothing animated.
  const wx = useMemo(() => {
    if (tab !== 'Weather' || !rws || !el.length) return null;
    const xs: number[] = []; for (let t = tStart; t <= tEnd; t += WX_STEP) xs.push(t);
    const out = SHOWN_LAYERS.map((id) => LAYERS.find((l) => l.id === id)!).filter(Boolean).map((layer) => {
      const f = (v: number | null) => (v == null ? null : layer.xf ? layer.xf(v) : v);
      const at = (b: Track, t: number) => (t >= b.pts[0][0] && t <= Math.min(b.pts[b.pts.length - 1][0], profiles?.get(b.id)?.finishT ?? Infinity) ? f(wxAt(rws.get(b.id), layer.v, t, WX_STEP * 2)) : null);
      const lo: (number | null)[] = [], hi: (number | null)[] = [], avg: (number | null)[] = [], sel: (number | null)[] = [], fav = new Map<string, (number | null)[]>(favOrder.filter((id) => id !== selId).map((id) => [id, []]));
      for (const t of xs) {
        const a: number[] = []; for (const b of el) { const v = at(b, t); if (v != null) a.push(v); }
        lo.push(a.length ? Math.min(...a) : null); hi.push(a.length ? Math.max(...a) : null); avg.push(a.length ? mean(a) : null);
        const sb = selId ? el.find((b) => b.id === selId) : null; sel.push(sb ? at(sb, t) : null);
        for (const [id, arr] of fav) { const fb = el.find((b) => b.id === id); arr.push(fb ? at(fb, t) : null); }
      }
      return { layer, lo, hi, avg, sel, fav, has: lo.some((v) => v != null) };
    });
    return { xs, charts: out.filter((c) => c.has) };
  }, [tab, rws, el, tStart, tEnd, selId, profiles, favOrder]);
  // For every layer and every boat, the weather it has met on its journey up to the timeline time (frozen at its finish): totals, averages, peaks, time above a threshold.
  const wxNow = useMemo(() => {
    if (!wx || !rws) return null;
    const m = new Map<string, { label: string; vals: Map<string, number>; fmt: (n: number) => string }[]>();
    for (const { layer } of wx.charts) {
      const rows = statRows(layer).map((r) => ({ label: r.label, fmt: r.fmt, vals: new Map<string, number>(), fn: r.fn }));
      for (const b of el) {
        const t1 = Math.min(tq, b.pts[b.pts.length - 1][0], profiles?.get(b.id)?.finishT ?? Infinity), smp = wxSamples(rws.get(b.id), layer.v, b.pts[0][0], t1, layer.xf);
        if (smp.length < 3) continue; for (const r of rows) { const x = r.fn(smp); if (Number.isFinite(x)) r.vals.set(b.id, x); }
      }
      m.set(layer.id, rows.map(({ label, vals, fmt }) => ({ label, vals, fmt })));
    }
    return m;
  }, [wx, rws, el, tq, profiles]);

  const body = (() => {
    if (tab === 'Route') return route;
    if (!profiles) return <div className="note">Working…</div>;
    if (!el.length) return <div className="note">No boats to analyse yet.</div>;
    const noSel = !selId && <div className="note">The selected boat isn’t part of this view (it is hidden by a Boat Selector filter or has dropped out), so it isn’t plotted.</div>;

    if (tab === 'Speed' && speed) {
      const xs = Array.from({ length: speed.fleet.length }, (_, i) => speed.t0 + (i + 0.5) * speed.binS), keep = xs.map((x) => x <= upTo);
      const cl = (a: (number | null)[]) => a.map((v, i) => (keep[i] ? v : null));
      // fastest / slowest by average speed over everything sailed so far (at least a day of reports)
      const ranked = el.flatMap((b) => { const q = b.pts.filter((x) => x[0] <= tq); if (q.length < 2 || q[q.length - 1][0] - q[0][0] < DAY) return []; const kn = avgSpeed(q, tq); return kn == null ? [] : [{ id: b.id, kn }]; }).sort((a, b) => b.kn - a.kn);
      const fast = ranked[0]?.id, slow = ranked.length > 1 ? ranked[ranked.length - 1].id : undefined;
      const series: S[] = [{ id: 'fleet', label: 'Fleet median', color: MID, y: cl(speed.fleet), w: 2, dash: '4 3' }];
      if (slow) series.push({ id: 'slow', label: `Slowest boat · ${names.get(slow)}`, color: WORST, y: cl(speed.per.get(slow) ?? []), w: 1.6 });
      if (fast) series.push({ id: 'fast', label: `Fastest boat · ${names.get(fast)}`, color: BEST, y: cl(speed.per.get(fast) ?? []), w: 1.6 });
      const favs = favsExcept([selId, fast, slow]); for (const id of favs) series.push({ id: 'fav' + id, label: `Favourite · ${names.get(id)}`, color: favColor(id), y: cl(speed.per.get(id) ?? []), w: 1.8 });
      if (selId) series.push({ id: 'sel', label: `Selected boat · ${selName}`, color: SEL, y: cl(speed.per.get(selId) ?? []), w: 2.4 });
      const kn0 = new Map(ranked.map((r) => [r.id, r.kn])), rows = [...new Set([fast, slow, selId, ...favs].filter((x): x is string => !!x))].sort((a, b) => (kn0.get(b) ?? -1) - (kn0.get(a) ?? -1)); // ordered by the first data column, average speed
      const tag = (id: string) => [id === fast ? 'fastest' : '', id === slow ? 'slowest' : '', id === selId ? 'selected' : '', favAll.has(id) && id !== selId ? 'favourite' : ''].filter(Boolean).join(' / ');
      return <>
        <div className="note">Average speed over each 6 hours, from the distance between consecutive reports. Fastest and slowest are by average speed over everything sailed so far.</div>
        <Chart xs={xs} series={series} xFmt={fmtDay} yFmt={(v) => v.toFixed(0)} now={tq} />
        <Key items={series.map((s) => ({ label: s.label, color: s.color, dash: !!s.dash }))} />{noSel}
        <Tbl head={['Boat', 'Avg kn', 'Fastest leg', 'Slowest leg']} rows={rows.map((id) => { const b = (el.find((t) => t.id === id) ?? tracks.find((t) => t.id === id))!, p = b.pts.filter((x) => x[0] <= tq), L = legs(p), e = extremeLegs(p), d = L.reduce((s, l) => s + l.nm, 0), t = L.length ? p[p.length - 1][0] - p[0][0] : 0;
          return [<span style={{ color: id === selId ? SEL : id === fast ? BEST : id === slow ? WORST : favColor(id) }}>{names.get(id)} <small style={{ opacity: 0.6 }}>{tag(id)}</small></span>, f1(t ? d / (t / 3600) : null), e ? `${f1(e.fast.kn)} kn · ${fmtDay(e.fast.t)}` : '–', e ? `${f1(e.slow.kn)} kn · ${fmtDay(e.slow.t)}` : '–']; })} />
      </>;
    }

    if (tab === 'Distance' && days) {
      const all = [...days].flatMap(([id, d]) => d.map((x) => ({ id, ...x })));
      const keys = [...new Set(all.map((x) => x.t))].sort((a, b) => a - b);
      const by = (t: number) => all.filter((x) => x.t === t).map((x) => x.nm);
      const total = new Map(el.map((b) => [b.id, legs(b.pts.filter((p) => p[0] <= tq)).reduce((a, l) => a + l.nm, 0)] as [string, number])), order = [...total].sort((a, b) => b[1] - a[1]);
      const most = order[0]?.[0], least = order.length > 1 ? order[order.length - 1][0] : undefined;
      const own = (id: string) => keys.map((t) => days.get(id)?.find((x) => x.t === t)?.nm ?? null); // that boat's own days, so its line stops when it finishes
      const favs = favsExcept([selId, most, least]);
      const series: S[] = [
        ...favs.map((id) => ({ id: 'fav' + id, label: `Favourite · ${names.get(id)}`, color: favColor(id), y: own(id), w: 1.8 })),
        ...(least ? [{ id: 'least', label: `Least mileage · ${names.get(least)}`, color: WORST, y: own(least), w: 1.6 }] : []),
        ...(most ? [{ id: 'most', label: `Most mileage · ${names.get(most)}`, color: BEST, y: own(most), w: 1.6 }] : []),
        { id: 'med', label: 'Fleet median mileage', color: MID, y: keys.map((t) => median(by(t))), w: 2, dash: '4 3' },
        ...(selId ? [{ id: 'sel', label: `Selected Boat ${selName} Mileage`, color: SEL, w: 2.6, y: own(selId) }] : [])];
      const rows = [...new Set([most, least, selId, ...favs].filter((x): x is string => !!x))].sort((a, b) => (total.get(b) ?? -1) - (total.get(a) ?? -1)); // ordered by the first data column, total distance
      const tag = (id: string) => [id === most ? 'most' : '', id === least ? 'least' : '', id === selId ? 'selected' : '', favAll.has(id) && id !== selId ? 'favourite' : ''].filter(Boolean).join(' / ');
      return <>
        <div className="note">Nautical miles sailed in each ship’s day (12:00 to 12:00 UTC), complete days only. A leg’s distance is shared across days by time.</div>
        <Chart xs={keys} series={series} xFmt={fmtDay} now={tq} yMin={0} />
        <Key items={series.map((s) => ({ label: s.label, color: s.color, dash: !!s.dash }))} />{noSel}
        <Tbl head={['Boat', 'Total nm', 'Avg nm/day', 'Best day', 'Worst day']} rows={rows.map((id) => { const d = days.get(id) ?? [], best = d.length ? d.reduce((a, b) => (b.nm > a.nm ? b : a)) : null, worst = d.length ? d.reduce((a, b) => (b.nm < a.nm ? b : a)) : null;
          return [<span style={{ color: id === selId ? SEL : id === most ? BEST : id === least ? WORST : favColor(id) }}>{names.get(id)} <small style={{ opacity: 0.6 }}>{tag(id)}</small></span>, f0(total.get(id)!), d.length ? f0(mean(d.map((x) => x.nm))) : '–', best ? `${f0(best.nm)} · ${fmtDay(best.t)}` : '–', worst ? `${f0(worst.nm)} · ${fmtDay(worst.t)}` : '–']; })} />
        <div className="note">Most and least are by total distance sailed so far.</div>
      </>;
    }

    if (tab === 'Weather') {
      if (!rws) return <div className="note">Loading route weather…</div>;
      if (!wx) return <div className="note">Nothing to plot yet.</div>;
      const sb = selId ? (el.find((t) => t.id === selId) ?? tracks.find((t) => t.id === selId)) : null, ex = sb ? exposure(sb.pts, rws.get(sb.id), tq) : null;
      return <>
        <div className="note">Forecast-model values at each boat’s position, not measured on the boat. Charts show the whole race, with the dashed line at the timeline. The tables under each chart cover each boat’s journey up to the timeline (or its finish).</div>
        <Key items={[{ label: 'Lowest to highest of any boat', color: 'rgba(79,195,247,.9)', box: true }, { label: 'Fleet average', color: MID, dash: true }, ...favOrder.filter((id) => id !== selId).map((id) => ({ label: `Favourite · ${names.get(id)}`, color: favColor(id) })), ...(selId ? [{ label: `Selected boat · ${selName}`, color: SEL }] : [])]} />{noSel}
        {wx.charts.map(({ layer, lo, hi, avg, sel, fav }) => (
          <div key={layer.id}>
            <div className="wx-h" style={{ marginTop: 12, fontSize: 13 }}>{layer.label.includes(layer.unit) ? layer.label : `${layer.label} (${layer.unit})`}</div>
            <Chart xs={wx.xs} h={120} xFmt={fmtDay} yFmt={(v) => v.toFixed(layer.decimals)} now={tEff} band={{ lo, hi, color: BOX }}
              series={[{ id: 'avg', label: 'Fleet average', color: MID, y: avg, w: 1.6, dash: '4 3' }, ...[...fav].map(([id, y]) => ({ id: 'fav' + id, label: names.get(id) ?? '', color: favColor(id), y, w: 1.8 })), ...(selId ? [{ id: 'sel', label: 'Selected', color: SEL, y: sel, w: 2.2 }] : [])]} />
            {wxNow?.get(layer.id) && <RangeTbl rows={wxNow.get(layer.id)!} names={names} sel={selId} favs={favOrder.filter((id) => id !== selId)} favColor={favColor} />}
          </div>))}
      </>;
    }
    return null;
  })();

  return (
    <>
      <div className="info-h"><div className="bn">Race data</div><button className="x" onClick={onClose} aria-label="Close">✕</button></div>
      <div className="dtabs">{TABS.map((t) => <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{t}</button>)}</div>
      <div className="dbody">{body}</div>
    </>
  );
}
