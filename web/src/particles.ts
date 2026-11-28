import type maplibregl from 'maplibre-gl';
import type { GridSpec } from './api';
import { bilinear } from './geo';
import { colorCss, type Stop } from './colors';

export interface Field { u: Float32Array; v: Float32Array; grid: GridSpec; stops: Stop[]; pxPerFrame: number; count: number; hist: number; width: number }

/** Animated flow particles drawn on a 2D canvas over the map (wind, currents). */
export class Particles {
  private ctx: CanvasRenderingContext2D;
  private field: Field | null = null;
  private raf = 0;
  private N = 0; private H = 0;
  private ll!: Float32Array;      // lon,lat per particle
  private hist!: Float32Array;    // N*H*2 lon/lat history, newest at 0
  private age!: Float32Array; private max!: Float32Array;
  private lastView = '';
  constructor(private map: maplibregl.Map, private canvas: HTMLCanvasElement) { this.ctx = canvas.getContext('2d')!; }

  setField(f: Field | null) {
    const prev = this.field; this.field = f;
    if (!f) { this.stop(); this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height); return; }
    if (!prev || prev.count !== f.count || prev.hist !== f.hist) this.alloc(f.count, f.hist);
    this.start();
  }
  private alloc(n: number, h: number) {
    this.N = n; this.H = h;
    this.ll = new Float32Array(n * 2); this.hist = new Float32Array(n * h * 2);
    this.age = new Float32Array(n); this.max = new Float32Array(n);
    for (let i = 0; i < n; i++) this.respawn(i, true);
  }
  resize() {
    const r = this.canvas.parentElement!.getBoundingClientRect();
    this.canvas.width = Math.round(r.width); this.canvas.height = Math.round(r.height);
  }
  private respawn(i: number, scatter = false) {
    const f = this.field; const g = f?.grid ?? { lonMin: -84, lonMax: 0, latMin: 0, latMax: 50 };
    const b = this.map.getBounds();
    const w = Math.max(g.lonMin, b.getWest()), e = Math.min(g.lonMax, b.getEast());
    const s = Math.max(g.latMin, b.getSouth()), n = Math.min(g.latMax, b.getNorth());
    const lon = e > w ? w + Math.random() * (e - w) : g.lonMin + Math.random() * (g.lonMax - g.lonMin);
    const lat = n > s ? s + Math.random() * (n - s) : g.latMin + Math.random() * (g.latMax - g.latMin);
    this.ll[i * 2] = lon; this.ll[i * 2 + 1] = lat;
    for (let k = 0; k < this.H; k++) { this.hist[(i * this.H + k) * 2] = lon; this.hist[(i * this.H + k) * 2 + 1] = lat; }
    this.max[i] = 50 + Math.random() * 90; this.age[i] = scatter ? Math.random() * this.max[i] : 0;
  }
  start() { if (!this.raf) this.raf = requestAnimationFrame(this.tick); }
  stop() { if (this.raf) cancelAnimationFrame(this.raf); this.raf = 0; }
  destroy() { this.stop(); }

  private tick = () => {
    this.raf = requestAnimationFrame(this.tick);
    const f = this.field; if (!f || document.hidden) return;
    const { ctx, canvas, map, H } = this;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const c = map.getCenter(); const view = `${c.lng.toFixed(5)},${c.lat.toFixed(5)},${map.getZoom().toFixed(4)},${map.getBearing().toFixed(2)}`;
    this.lastView = view;
    ctx.lineWidth = f.width; ctx.lineCap = 'round';
    const buckets = new Map<string, number[]>();
    for (let i = 0; i < this.N; i++) {
      this.age[i]++;
      let lon = this.ll[i * 2], lat = this.ll[i * 2 + 1];
      const gu = bilinear(f.u as any, f.grid, lat, lon), gv = bilinear(f.v as any, f.grid, lat, lon);
      if (this.age[i] > this.max[i] || gu == null || gv == null || Number.isNaN(gu) || Number.isNaN(gv)) { this.respawn(i); continue; }
      const p = map.project([lon, lat]);
      const q = map.unproject([p.x + gu * f.pxPerFrame, p.y - gv * f.pxPerFrame]);
      lon = q.lng; lat = q.lat; this.ll[i * 2] = lon; this.ll[i * 2 + 1] = lat;
      const o = i * H * 2;
      this.hist.copyWithin(o + 2, o, o + (H - 1) * 2);
      this.hist[o] = lon; this.hist[o + 1] = lat;
      const spd = Math.hypot(gu, gv); const col = colorCss(f.stops, spd);
      let arr = buckets.get(col); if (!arr) buckets.set(col, (arr = [])); arr.push(i);
    }
    for (const [col, ids] of buckets) {
      for (const [from, to, alpha] of [[H >> 1, H, 0.28], [0, (H >> 1) + 1, 0.85]] as const) {
        ctx.strokeStyle = col; ctx.globalAlpha = alpha; ctx.beginPath();
        for (const i of ids) {
          const o = i * H * 2;
          for (let k = from; k < to; k++) {
            const pt = map.project([this.hist[o + k * 2], this.hist[o + k * 2 + 1]]);
            if (k === from) ctx.moveTo(pt.x, pt.y); else ctx.lineTo(pt.x, pt.y);
          }
        }
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  };
}
