import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanName, moveItem, resolveItems } from '../public/js/core/playlists.js';

const track = (id, fingerprint = `fp-${id}`) => ({ id, fingerprint });
const index = (...tracks) => [new Map(tracks.map((t) => [t.id, t])), new Map(tracks.map((t) => [t.fingerprint, t]))];

test('resolveItems retrouve les morceaux par identifiant puis par empreinte', () => {
  const [byId, byFp] = index(track('a'), track('b2', 'fp-b'));
  const { tracks, missing } = resolveItems(
    [{ id: 'a', fp: 'fp-a' }, { id: 'b', fp: 'fp-b' }, { id: 'zzz', fp: 'fp-zzz' }],
    byId,
    byFp,
  );
  assert.deepEqual(tracks.map((t) => t.id), ['a', 'b2']); // « b » retrouvé via son empreinte
  assert.equal(missing, 1);
});

test('resolveItems ne renvoie jamais deux fois le même morceau', () => {
  const [byId, byFp] = index(track('a'));
  const { tracks } = resolveItems([{ id: 'a', fp: 'fp-a' }, { id: 'old', fp: 'fp-a' }], byId, byFp);
  assert.equal(tracks.length, 1);
});

test('moveItem déplace sans modifier l’original et borne les indices', () => {
  const items = ['a', 'b', 'c', 'd'];
  assert.deepEqual(moveItem(items, 0, 2), ['b', 'c', 'a', 'd']);
  assert.deepEqual(moveItem(items, 3, 0), ['d', 'a', 'b', 'c']);
  assert.deepEqual(moveItem(items, 1, 99), ['a', 'c', 'd', 'b']);
  assert.deepEqual(moveItem(items, 9, 0), items);
  assert.deepEqual(items, ['a', 'b', 'c', 'd']);
});

test('cleanName nettoie les espaces et borne la longueur', () => {
  assert.equal(cleanName('  Ma   playlist \n été '), 'Ma playlist été');
  assert.equal(cleanName('x'.repeat(100)).length, 60);
  assert.equal(cleanName(null), '');
});
