/**
 * Satellite imagery: USGS The National Map's orthoimagery tiles (US government work, public
 * domain, no key needed). Tiles load as they come into view; until one has loaded, a coarser one
 * that covers it is drawn stretched in its place.
 */

import type { View } from './view';

const URL = (z: number, x: number, y: number) =>
  `https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/${z}/${y}/${x}`;
export const ATTRIBUTION = 'USGS';
const MAX_Z = 19;
const MAX_CACHE = 400;

interface Tile {
  img: HTMLImageElement;
  ok: boolean;
  failed: boolean;
  used: number;
}

export class TileLayer {
  private cache = new Map<string, Tile>();
  private frame = 0;
  /** Goes up each time a tile arrives, so a drawing made before it can tell it is out of date. */
  version = 0;
  /** Called when a tile finishes loading (to draw again). */
  onLoad: () => void = () => {};

  private get(z: number, x: number, y: number, load: boolean): Tile | undefined {
    const key = `${z}/${x}/${y}`;
    let t = this.cache.get(key);
    if (!t && load) {
      const img = new Image();
      img.decoding = 'async';
      t = { img, ok: false, failed: false, used: this.frame };
      const tile = t;
      img.onload = () => {
        tile.ok = true;
        this.version++;
        this.onLoad();
      };
      img.onerror = () => {
        tile.failed = true;
      };
      img.src = URL(z, x, y);
      this.cache.set(key, t);
      this.evict();
    }
    if (t) t.used = this.frame;
    return t;
  }

  private evict() {
    if (this.cache.size <= MAX_CACHE) return;
    const old = [...this.cache.entries()].sort((a, b) => a[1].used - b[1].used).slice(0, this.cache.size - MAX_CACHE);
    for (const [k, t] of old) {
      t.img.src = '';
      this.cache.delete(k);
    }
  }

  draw(ctx: CanvasRenderingContext2D, view: View, dpr: number) {
    this.frame++;
    // Pixels per mercator radian on screen, and the zoom level whose tiles are about 256 device pixels... per 256 CSS pixels.
    const pxPerRad = view.scale * view.zoom;
    const z = Math.max(0, Math.min(MAX_Z, Math.round(Math.log2((2 * Math.PI * pxPerRad * Math.min(dpr, 2)) / 256 / 1.4))));
    const n = 2 ** z;
    const tl = view.toMercator([0, 0]);
    const br = view.toMercator([view.w, view.h]);
    const tx0 = Math.max(0, Math.floor(((tl[0] + Math.PI) / (2 * Math.PI)) * n));
    const tx1 = Math.min(n - 1, Math.floor(((br[0] + Math.PI) / (2 * Math.PI)) * n));
    const ty0 = Math.max(0, Math.floor(((tl[1] + Math.PI) / (2 * Math.PI)) * n));
    const ty1 = Math.min(n - 1, Math.floor(((br[1] + Math.PI) / (2 * Math.PI)) * n));
    if ((tx1 - tx0 + 1) * (ty1 - ty0 + 1) > 120) return;
    const screenOf = (zz: number, x: number, y: number) => {
      const size = (2 * Math.PI) / 2 ** zz;
      const a = view.cam(view.toBase([x * size - Math.PI, y * size - Math.PI]));
      const b = view.cam(view.toBase([(x + 1) * size - Math.PI, (y + 1) * size - Math.PI]));
      return [a[0], a[1], b[0] - a[0], b[1] - a[1]] as const;
    };
    ctx.imageSmoothingQuality = 'high';
    for (let x = tx0; x <= tx1; x++) {
      for (let y = ty0; y <= ty1; y++) {
        const t = this.get(z, x, y, true)!;
        if (t.ok) {
          const [sx, sy, sw, sh] = screenOf(z, x, y);
          // Half a pixel of overlap hides seams between tiles.
          ctx.drawImage(t.img, sx - 0.5, sy - 0.5, sw + 1, sh + 1);
          continue;
        }
        // Stand-in: the nearest coarser tile that has loaded, cropped to this tile's part of it.
        for (let up = 1; up <= 6 && z - up >= 0; up++) {
          const zz = z - up;
          const px = x >> up, py = y >> up;
          const p = this.get(zz, px, py, false);
          if (p?.ok) {
            const k = 2 ** up;
            const s = p.img.naturalWidth / k;
            const [sx, sy, sw, sh] = screenOf(z, x, y);
            ctx.drawImage(p.img, (x - px * k) * s, (y - py * k) * s, s, s, sx - 0.5, sy - 0.5, sw + 1, sh + 1);
            break;
          }
        }
      }
    }
  }
}
