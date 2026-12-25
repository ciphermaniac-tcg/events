import test from 'node:test';
import assert from 'node:assert/strict';
import { TILE_SIZE, tilesAround, ZOOM } from '../../src/lib/events/mercator';

test('a store map is covered by tiles, and a store at a pole still ends', () => {
  const size = { width: 600, height: 240 };
  const tiles = tilesAround(0, 0, size);
  const middle = 2 ** (ZOOM - 1);
  assert.deepEqual(
    tiles.find(tile => tile.x === middle && tile.y === middle),
    { x: middle, y: middle, left: 300, top: 120 }
  );
  assert.ok(Math.min(...tiles.map(tile => tile.left)) <= 0);
  assert.ok(Math.max(...tiles.map(tile => tile.left)) + TILE_SIZE >= size.width);
  assert.ok(tilesAround(90, 0, size).length > 0);
});
