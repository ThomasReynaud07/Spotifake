import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FRAME, FileAssembler, decodeFrame, encodeFrame, isSafeId, parseCatalog, parsePresence, parseTopic, safeFileName, sanitizeRemoteTrack, topics,
} from '../public/js/core/protocol.js';

test('les topics se lisent dans les deux sens', () => {
  assert.deepEqual(parseTopic(topics.presence('abc')), { kind: 'presence', id: 'abc' });
  assert.deepEqual(parseTopic(topics.catalog('abc')), { kind: 'catalog', id: 'abc' });
  assert.deepEqual(parseTopic(topics.request('abc')), { kind: 'request', id: 'abc' });
  assert.deepEqual(parseTopic(topics.cover('me', 'you')), { kind: 'cover', id: 'me', from: 'you' });
  assert.deepEqual(parseTopic(topics.file('me', 'you', 'r1')), { kind: 'file', id: 'me', from: 'you', req: 'r1' });
  assert.equal(parseTopic('autre/projet/presence/x'), null);
  assert.equal(parseTopic(`${topics.presence('a')}/extra`), null);
});

test('isSafeId refuse séparateurs et jokers MQTT', () => {
  assert.ok(isSafeId('a1b2-c_3'));
  for (const bad of ['', 'a/b', 'a+', '#', 'a b', 'x'.repeat(65), null]) assert.ok(!isSafeId(bad), String(bad));
});

test('les trames binaires font l’aller-retour', () => {
  const header = decodeFrame(encodeFrame(FRAME.HEADER, { name: 'a.mp3', size: 3, type: 'audio/mpeg' }));
  assert.deepEqual(header, { kind: FRAME.HEADER, name: 'a.mp3', size: 3, type: 'audio/mpeg' });

  const chunk = decodeFrame(encodeFrame(FRAME.CHUNK, { seq: 70000, data: Uint8Array.of(1, 2, 3) }));
  assert.equal(chunk.seq, 70000);
  assert.deepEqual([...chunk.data], [1, 2, 3]);

  assert.deepEqual(decodeFrame(encodeFrame(FRAME.END, 12)), { kind: FRAME.END, count: 12 });
  assert.equal(decodeFrame(new Uint8Array(0)), null);
  assert.equal(decodeFrame(Uint8Array.of(9, 9)), null);
});

test('FileAssembler reconstitue un fichier même dans le désordre et avec des doublons', async () => {
  const asm = new FileAssembler();
  asm.push({ kind: FRAME.HEADER, name: '../x.mp3', size: 6, type: 'audio/mpeg' });
  asm.push({ kind: FRAME.CHUNK, seq: 1, data: Uint8Array.of(4, 5, 6) });
  asm.push({ kind: FRAME.CHUNK, seq: 1, data: Uint8Array.of(4, 5, 6) });
  asm.push({ kind: FRAME.END, count: 2 });
  const result = asm.push({ kind: FRAME.CHUNK, seq: 0, data: Uint8Array.of(1, 2, 3) });
  assert.ok(result.done);
  assert.deepEqual([...new Uint8Array(await result.blob.arrayBuffer())], [1, 2, 3, 4, 5, 6]);
  assert.ok(!result.name.includes('/'));
});

test('FileAssembler détecte un fichier incomplet ou une erreur distante', () => {
  const asm = new FileAssembler();
  asm.push({ kind: FRAME.HEADER, name: 'a', size: 10, type: '' });
  asm.push({ kind: FRAME.CHUNK, seq: 0, data: Uint8Array.of(1) });
  assert.throws(() => asm.push({ kind: FRAME.END, count: 1 }), /incomplet/);
  assert.throws(() => new FileAssembler().push({ kind: FRAME.ERROR, message: 'Non' }), /Non/);
});

test('parsePresence : message vide = hors ligne, noms bornés', () => {
  assert.equal(parsePresence(''), null);
  assert.equal(parsePresence('pas du json'), null);
  assert.deepEqual(parsePresence(JSON.stringify({ name: '  Léa  ', trackCount: 12.7 })), { name: 'Léa', trackCount: 12 });
  assert.equal(parsePresence(JSON.stringify({ name: 'x'.repeat(100) })).name.length, 40);
});

test('parseCatalog nettoie les morceaux et refuse le reste', () => {
  assert.equal(parseCatalog('{"tracks":3}'), null);
  const tracks = parseCatalog(JSON.stringify({ tracks: [{ id: 1, title: 'T', size: -4 }] }));
  assert.equal(tracks[0].id, '1');
  assert.equal(tracks[0].size, 0);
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
