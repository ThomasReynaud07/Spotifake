import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHUNK_SIZE, FileAssembler, MAX_CATALOG, SINGLE_MESSAGE_MAX, TOPIC, fileMessages, fromMedia, makeEnvelope, parseEnvelope, safeFileName, toMedia,
} from '../public/js/core/protocol.js';

const envelope = (over = {}) => JSON.stringify({ v: 1, id: 'x', from: 'bob', to: '*', ts: 'now', type: 'catalog-request', payload: {}, ...over });

test('le topic est celui de la classe', () => assert.equal(TOPIC, 'elchoco/bitruisseau'));

test('makeEnvelope produit une enveloppe conforme', () => {
  const e = makeEnvelope({ from: 'moi', type: 'announce-presence', payload: { name: 'Léa', count: 3 } });
  assert.equal(e.v, 1);
  assert.equal(e.to, '*');
  assert.match(e.id, /^[0-9a-f-]{36}$/);
  assert.ok(!Number.isNaN(Date.parse(e.ts)));
});

test('parseEnvelope ignore mes messages, ceux d’un autre destinataire et les invalides', () => {
  assert.equal(parseEnvelope(envelope(), 'moi').from, 'bob');
  assert.equal(parseEnvelope(envelope({ to: 'moi' }), 'moi').to, 'moi');
  assert.equal(parseEnvelope(envelope({ from: 'moi' }), 'moi'), null);
  assert.equal(parseEnvelope(envelope({ to: 'alice' }), 'moi'), null);
  assert.equal(parseEnvelope(envelope({ v: 9 }), 'moi'), null);
  assert.equal(parseEnvelope(envelope({ payload: null }), 'moi'), null);
  assert.equal(parseEnvelope('pas du json', 'moi'), null);
  assert.equal(parseEnvelope(new TextEncoder().encode(envelope()), 'moi').type, 'catalog-request');
});

test('toMedia : unités du protocole, limites et doublons', () => {
  const t = (over) => ({ fileName: 'a.mp3', title: 'A', artist: 'X', year: null, duration: 12.3456, size: 100, ...over });
  const [m] = toMedia([t()]);
  assert.deepEqual(m, { name: 'a.mp3', title: 'A', artist: 'X', year: 0, duration: 12346, size: 100 });
  assert.equal(toMedia([t(), t()]).length, 1, 'noms uniques');
  assert.equal(toMedia([t({ size: 10 * 1024 * 1024 + 1 })]).length, 0, 'fichier trop gros');
  const many = Array.from({ length: 1500 }, (_, i) => t({ fileName: `${i}.mp3` }));
  assert.equal(toMedia(many).length, MAX_CATALOG);
});

test('fromMedia convertit et ne fait pas confiance', () => {
  assert.equal(fromMedia({ media: 3 }), null);
  const [a, b] = fromMedia({ media: [
    { name: 'Artiste - Titre.mp3', title: 'Titre', artist: 'Artiste', year: 2024, duration: 581000, size: 9611767 },
    { name: '../../x.mp3', title: 'y'.repeat(999), year: 0, duration: -5, size: 'beaucoup' },
    { name: 'Artiste - Titre.mp3' }, { title: 'sans nom' },
  ] });
  assert.equal(a.id, 'Artiste - Titre.mp3');
  assert.equal(a.duration, 581);
  assert.equal(a.year, 2024);
  assert.equal(b.year, null);
  assert.equal(b.duration, null);
  assert.equal(b.size, 0);
  assert.equal(b.title.length, 200);
  assert.ok(!b.fileName.includes('/'));
  assert.equal(b.id, '../../x.mp3', 'l’id reste le nom demandé au pair');
});

const sample = (n) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) & 255);

test('un petit fichier part en un seul file-response', () => {
  const messages = [...fileMessages('a.mp3', sample(1000))];
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'file-response');
  const asm = new FileAssembler();
  const result = asm.push(messages[0].type, messages[0].payload);
  assert.deepEqual(result.bytes, sample(1000));
});

test('un gros fichier est coupé en morceaux de 512 Kio, dans l’ordre', () => {
  const size = CHUNK_SIZE * 2 + 1234;
  const messages = [...fileMessages('b.mp3', sample(size))];
  assert.equal(messages.length, 3);
  assert.deepEqual(messages.map((m) => m.payload.index), [0, 1, 2]);
  assert.ok(messages.every((m) => m.type === 'file-chunk' && m.payload.count === 3 && m.payload.size === size));
  for (const m of messages) assert.ok(JSON.stringify(m).length < 1024 * 1024, 'sous la limite du broker');

  const asm = new FileAssembler();
  let result;
  for (const m of [messages[2], messages[0], messages[0], messages[1]]) result = asm.push(m.type, m.payload); // désordre + doublon
  assert.ok(result.done);
  assert.deepEqual(result.bytes, sample(size));
});

test('la limite entre message unique et morceaux est respectée', () => {
  assert.equal([...fileMessages('a', sample(SINGLE_MESSAGE_MAX))].length, 1);
  assert.ok([...fileMessages('a', sample(SINGLE_MESSAGE_MAX + 1))][0].type === 'file-chunk');
});

test('FileAssembler refuse les réponses incohérentes', () => {
  const ok = [...fileMessages('a', sample(10))][0].payload;
  assert.throws(() => new FileAssembler().push('file-response', { ...ok, size: 11 }), /incomplet/);
  assert.throws(() => new FileAssembler().push('file-response', { ...ok, size: 99 * 1024 * 1024 }), /Taille/);
  assert.throws(() => new FileAssembler().push('file-chunk', { name: 'a', size: 10, index: 5, count: 2, data: ok.data }), /invalide/);
  assert.throws(() => new FileAssembler().push('file-chunk', { name: 'a', size: 10, index: 0, count: 9999, data: ok.data }), /invalide/);
  assert.throws(() => new FileAssembler().push('file-response', { name: 'a', size: 3, data: 42 }), /invalides/);
});

test('safeFileName', () => {
  assert.equal(safeFileName('Artiste - Titre.mp3'), 'Artiste - Titre.mp3');
  assert.equal(safeFileName('..\\..\\evil.mp3'), '_.._evil.mp3');
  assert.equal(safeFileName('a/b:c*.mp3'), 'a_b_c_.mp3');
  assert.equal(safeFileName(''), 'son-importe');
  assert.equal(safeFileName('...'), 'son-importe');
});
