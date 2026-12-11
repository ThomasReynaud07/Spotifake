import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compareValues,
  formatDuration,
  formatSize,
  formatTotalDuration,
  hashString,
  initials,
  normalizeText,
  plural,
  trackFingerprint,
} from '../public/js/core/format.js';

test('formatDuration', () => {
  assert.equal(formatDuration(187), '3:07');
  assert.equal(formatDuration(59.6), '1:00');
  assert.equal(formatDuration(3723), '1:02:03');
  assert.equal(formatDuration(null), '–:––');
  assert.equal(formatDuration(0), '–:––');
});

test('formatTotalDuration', () => {
  assert.equal(formatTotalDuration(42 * 60), '42 min');
  assert.equal(formatTotalDuration(2 * 3600 + 5 * 60), '2 h 05 min');
  assert.equal(formatTotalDuration(undefined), '0 min');
});

test('formatSize utilise les unités françaises', () => {
  assert.equal(formatSize(512), '512 o');
  assert.equal(formatSize(1536), '1,5 Ko');
  assert.equal(formatSize(4.2 * 1024 * 1024), '4,2 Mo');
  assert.equal(formatSize(150 * 1024 * 1024), '150 Mo');
  assert.equal(formatSize(3 * 1024 ** 3), '3,0 Go');
});

test('plural', () => {
  assert.equal(plural(0, 'titre'), '0 titre');
  assert.equal(plural(1, 'titre'), '1 titre');
  assert.equal(plural(2, 'titre'), '2 titres');
  assert.equal(plural(3, 'titre trouvé', 'titres trouvés'), '3 titres trouvés');
});

test('hashString est stable et non signé', () => {
  assert.equal(hashString('abc'), hashString('abc'));
  assert.notEqual(hashString('abc'), hashString('abd'));
  assert.ok(hashString('x') >= 0);
});

test('normalizeText retire accents et casse', () => {
  assert.equal(normalizeText('  Éléphant Rosé '), 'elephant rose');
});

test("trackFingerprint ignore la casse et les accents mais pas la taille", () => {
  const a = trackFingerprint({ size: 100, title: 'Café', artist: 'Zaz' });
  assert.equal(a, trackFingerprint({ size: 100, title: 'cafe', artist: 'ZAZ' }));
  assert.notEqual(a, trackFingerprint({ size: 101, title: 'Café', artist: 'Zaz' }));
});

test('initials', () => {
  assert.equal(initials('Marie Curie'), 'MC');
  assert.equal(initials('léa'), 'L');
  assert.equal(initials(''), '?');
  assert.equal(initials('Jean Paul Sartre'), 'JS');
});

test('compareValues trie les vides en dernier et les nombres numériquement', () => {
  assert.ok(compareValues(2, 10) < 0);
  assert.ok(compareValues('', 'a') > 0);
  assert.ok(compareValues(null, 1) > 0);
  assert.equal(compareValues('école', 'Ecole'), 0);
  assert.ok(compareValues('Titre 2', 'Titre 10') < 0);
});

test('trackId : stable, distinct selon l’emplacement et le chemin', async () => {
  const { trackId } = await import('../public/js/core/format.js');
  assert.equal(trackId('loc', 'a/b.mp3'), trackId('loc', 'a/b.mp3'));
  assert.notEqual(trackId('loc', 'a/b.mp3'), trackId('loc2', 'a/b.mp3'));
  const ids = new Set();
  for (let i = 0; i < 100_000; i++) ids.add(trackId('loc', `dossier/morceau ${i}.mp3`));
  assert.equal(ids.size, 100_000);
});
