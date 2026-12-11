import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shuffled } from '../public/js/core/player.js';

test('shuffled garde le morceau choisi en tête et tous les autres', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const result = shuffled(ids, 'c');
  assert.equal(result[0], 'c');
  assert.deepEqual([...result].sort(), [...ids].sort());
});

test('shuffled sans morceau de départ', () => {
  assert.deepEqual(shuffled(['x', 'y'], undefined).sort(), ['x', 'y']);
});
