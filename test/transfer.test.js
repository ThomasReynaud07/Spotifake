import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CATALOG_SLICE, CatalogAssembler, catalogMessages, safeFileName, sanitizeRemoteTrack } from '../public/js/core/transfer.js';

const fakeTracks = (n) => Array.from({ length: n }, (_, i) => ({ id: `t${i}`, title: `Titre ${i}`, size: i }));

test('un catalogue vide produit un seul message', () => {
  const messages = catalogMessages([], 1);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].last, true);
});

test('un grand catalogue est découpé puis réassemblé à l’identique', () => {
  const tracks = fakeTracks(CATALOG_SLICE * 2 + 7);
  const messages = catalogMessages(tracks, 5);
  assert.equal(messages.length, 3);

  const assembler = new CatalogAssembler();
  const results = messages.map((m) => assembler.push(m));
  assert.deepEqual(results.slice(0, 2), [null, null]);
  assert.equal(results[2].length, tracks.length);
  assert.equal(results[2][CATALOG_SLICE + 3].id, `t${CATALOG_SLICE + 3}`);
});

test('les tranches d’une ancienne version sont ignorées', () => {
  const assembler = new CatalogAssembler();
  const v1 = catalogMessages(fakeTracks(CATALOG_SLICE + 1), 1);
  const v2 = catalogMessages(fakeTracks(2), 2);
  assembler.push(v1[0]);
  assert.equal(assembler.push(v2[0]).length, 2); // v2 complète
  assert.equal(assembler.push(v1[1]), null); // reste de v1 ignoré
});

test('sanitizeRemoteTrack ne fait pas confiance au pair', () => {
  const t = sanitizeRemoteTrack({ id: 42, title: 'x'.repeat(1000), size: -5, year: 'abc', hasCover: 'yes', fileName: '../../etc/passwd' });
  assert.equal(t.id, '42');
  assert.equal(t.title.length, 200);
  assert.equal(t.size, 0);
  assert.equal(t.year, null);
  assert.equal(t.hasCover, false);
  assert.ok(!t.fileName.includes('/'));
});

test('safeFileName', () => {
  assert.equal(safeFileName('Artiste - Titre.mp3'), 'Artiste - Titre.mp3');
  assert.equal(safeFileName('..\\..\\evil.mp3'), '_.._evil.mp3');
  assert.equal(safeFileName('a/b:c*.mp3'), 'a_b_c_.mp3');
  assert.equal(safeFileName(''), 'son-importe');
  assert.equal(safeFileName('...'), 'son-importe');
});
