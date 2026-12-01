/** A map rectangle: [west, south, east, north] in degrees. */
export type BBox = readonly [number, number, number, number];

/** The largest area a viewport query may cover (degrees on a side); anything bigger is not a viewport. */
export const MAX_BBOX_SPAN_DEG = 4;

/** "w,s,e,n" as sent by the browser, or nothing if it is not a sensible rectangle. */
export function parseBbox(raw: string | null | undefined, maxSpanDeg = MAX_BBOX_SPAN_DEG): BBox | undefined {
  const parts = (raw ?? "").split(",").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return undefined;
  const [w, s, e, n] = parts as [number, number, number, number];
  if (e <= w || n <= s || e - w > maxSpanDeg || n - s > maxSpanDeg) return undefined;
  if (s < -90 || n > 90 || w < -180 || e > 180) return undefined;
  return [w, s, e, n];
}

export const inBBox = ([w, s, e, n]: BBox, lat: number, lon: number) => lon >= w && lon <= e && lat >= s && lat <= n;

/**
 * What to ask the server about for a view that may be bigger than the world or than a question can be: the part of it on the
 * map (a zoomed-out view reaches past the poles and the date line), shrunk about its centre to at most `maxSpanDeg` a side.
 */
export function fitToQuestion([w, s, e, n]: BBox, maxSpanDeg: number): BBox {
  const lo = (v: number, min: number) => Math.max(min, v);
  const hi = (v: number, max: number) => Math.min(max, v);
  const [cw, cs, ce, cn] = [lo(w, -180), lo(s, -90), hi(e, 180), hi(n, 90)];
  const shrink = (a: number, b: number, min: number, max: number): [number, number] => {
    if (b - a <= maxSpanDeg) return [a, b];
    const mid = Math.min(max - maxSpanDeg / 2, Math.max(min + maxSpanDeg / 2, (a + b) / 2));
    return [mid - maxSpanDeg / 2, mid + maxSpanDeg / 2];
  };
  const [w2, e2] = shrink(cw, ce, -180, 180);
  const [s2, n2] = shrink(cs, cn, -90, 90);
  return [w2, s2, e2, n2];
}

/**
 * Rounds a rectangle outward to a grid, so the many slightly different views of a pan share a few cacheable
 * requests (and the edges come with a margin).
 */
export function snapBbox([w, s, e, n]: BBox, stepDeg = 0.02): BBox {
  const down = (v: number) => Math.floor(v / stepDeg) * stepDeg;
  const up = (v: number) => Math.ceil(v / stepDeg) * stepDeg;
  const r = (v: number) => Math.round(v * 1e4) / 1e4;
  return [r(down(w)), r(down(s)), r(up(e)), r(up(n))];
}

export const formatBbox = (b: BBox) => b.join(",");
