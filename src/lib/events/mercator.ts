/**
 * Web Mercator math for a store's map: which tiles cover it, and where each
 * goes. A few positioned images, not a map library, which alone would put the
 * page over its bundle budget.
 * @module lib/events/mercator
 */

export const TILE_SIZE = 256;
export const ZOOM = 16;
const MAX_LATITUDE = 85.05112878;

export interface Size {
  width: number;
  height: number;
}

/** The tiles covering a view of this size centred on a place, positioned in its pixels. */
export function tilesAround(lat: number, lon: number, size: Size) {
  const world = TILE_SIZE * 2 ** ZOOM;
  const sin = Math.sin((Math.max(-MAX_LATITUDE, Math.min(MAX_LATITUDE, lat)) * Math.PI) / 180);
  const left = ((lon + 180) / 360) * world - size.width / 2;
  const top = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * world - size.height / 2;
  const tiles = [];
  for (let y = Math.floor(top / TILE_SIZE); y * TILE_SIZE <= top + size.height; y++) {
    for (let x = Math.floor(left / TILE_SIZE); x * TILE_SIZE <= left + size.width; x++) {
      tiles.push({ x, y, left: x * TILE_SIZE - left, top: y * TILE_SIZE - top });
    }
  }
  return tiles;
}
