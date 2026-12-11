import { test } from 'node:test';
import assert from 'node:assert/strict';
import { headBytesNeeded, parseFileName, parseTags, parseYear } from '../public/js/core/metadata.js';

/* ---------- Petits générateurs de fichiers de test ---------- */

const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
const synchsafe = (n) => [(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f];
const be32 = (n) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const le32 = (n) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
const utf8 = (s) => [...new TextEncoder().encode(s)];

function id3Frame(version, id, payload) {
  const size = version === 4 ? synchsafe(payload.length) : be32(payload.length);
  return [...ascii(id), ...size, 0, 0, ...payload];
}

function id3Tag(version, frames) {
  const body = frames.flat();
  return new Uint8Array([...ascii('ID3'), version, 0, 0, ...synchsafe(body.length + 10), ...body, ...new Array(10).fill(0)]);
}

const textFrame = (version, id, text, encoding = 3) => {
  if (encoding === 1) {
    const bytes = [0xff, 0xfe];
    for (const c of text) bytes.push(c.charCodeAt(0) & 0xff, c.charCodeAt(0) >> 8);
    return id3Frame(version, id, [1, ...bytes]);
  }
  return id3Frame(version, id, [encoding, ...(encoding === 3 ? utf8(text) : ascii(text))]);
};

/* ---------- Tests ---------- */

test('ID3v2.4 (UTF-8) : titre, artiste, album, année', () => {
  const tag = id3Tag(4, [
    textFrame(4, 'TIT2', 'Où es-tu ?'),
    textFrame(4, 'TPE1', 'Zaz'),
    textFrame(4, 'TALB', 'Recto Verso'),
    textFrame(4, 'TDRC', '2013-05-13'),
  ]);
  const tags = parseTags(tag, null, 'fichier.mp3');
  assert.equal(tags.title, 'Où es-tu ?');
  assert.equal(tags.artist, 'Zaz');
  assert.equal(tags.album, 'Recto Verso');
  assert.equal(tags.year, 2013);
});

test('ID3v2.3 (UTF-16 avec BOM) + durée TLEN', () => {
  const tag = id3Tag(3, [textFrame(3, 'TIT2', 'Été', 1), textFrame(3, 'TYER', '1999', 0), textFrame(3, 'TLEN', '215000', 0)]);
  const tags = parseTags(tag, null, 'x.mp3');
  assert.equal(tags.title, 'Été');
  assert.equal(tags.year, 1999);
  assert.equal(tags.duration, 215);
});

test('ID3v2.3 : pochette APIC (couverture avant prioritaire)', () => {
  const image = [0xff, 0xd8, 0xff, 0xe0, 1, 2, 3];
  const apic = (type) => id3Frame(3, 'APIC', [0, ...ascii('image/jpeg'), 0, type, ...ascii('desc'), 0, ...image, type]);
  const tags = parseTags(id3Tag(3, [apic(0), apic(3)]), null, 'x.mp3');
  assert.equal(tags.picture.mime, 'image/jpeg');
  assert.deepEqual([...tags.picture.data], [...image, 3]);
});

test('ID3v1 complète les champs manquants', () => {
  const tail = new Uint8Array(128);
  tail.set(ascii('TAG'), 0);
  tail.set(ascii('Song One'), 3);
  tail.set(ascii('Old Band'), 33);
  tail.set(ascii('1987'), 93);
  const tags = parseTags(new Uint8Array(16), tail, 'track.mp3');
  assert.equal(tags.title, 'Song One');
  assert.equal(tags.artist, 'Old Band');
  assert.equal(tags.year, 1987);
});

test('FLAC : STREAMINFO (durée) + VORBIS_COMMENT', () => {
  // STREAMINFO : 44100 Hz, 441000 échantillons → 10 s
  const streaminfo = new Array(34).fill(0);
  const sampleRate = 44100;
  streaminfo[10] = (sampleRate >> 12) & 0xff;
  streaminfo[11] = (sampleRate >> 4) & 0xff;
  streaminfo[12] = (sampleRate & 0x0f) << 4;
  streaminfo.splice(14, 4, ...be32(441000));

  const comments = ['TITLE=Clair de lune', 'ARTIST=Debussy', 'ARTIST=Orchestre', 'DATE=1905'];
  const vorbis = [...le32(3), ...ascii('lib'), ...le32(comments.length), ...comments.flatMap((c) => [...le32(utf8(c).length), ...utf8(c)])];

  const block = (type, data, last = false) => [(last ? 0x80 : 0) | type, (data.length >> 16) & 0xff, (data.length >> 8) & 0xff, data.length & 0xff, ...data];
  const file = new Uint8Array([...ascii('fLaC'), ...block(0, streaminfo), ...block(4, vorbis, true)]);

  const tags = parseTags(file, null, 'x.flac');
  assert.equal(tags.title, 'Clair de lune');
  assert.equal(tags.artist, 'Debussy, Orchestre');
  assert.equal(tags.year, 1905);
  assert.equal(tags.duration, 10);
});

test('Fichier sans tags : repli sur le nom de fichier', () => {
  const tags = parseTags(new Uint8Array(32), null, '03 - Daft Punk - Veridis Quo.mp3');
  assert.equal(tags.artist, 'Daft Punk');
  assert.equal(tags.title, 'Veridis Quo');
  assert.equal(tags.year, null);
});

test('Fichier tronqué ou corrompu : pas d’exception', () => {
  const broken = new Uint8Array([...ascii('ID3'), 3, 0, 0, 0, 0, 0x7f, 0x7f, ...ascii('TIT2'), 0xff, 0xff]);
  assert.doesNotThrow(() => parseTags(broken, null, 'cassé.mp3'));
  assert.equal(parseTags(broken, null, 'cassé.mp3').title, 'cassé');
});

test('parseFileName', () => {
  assert.deepEqual(parseFileName('01. Artiste - Titre - Remix.mp3'), { artist: 'Artiste', title: 'Titre - Remix' });
  assert.deepEqual(parseFileName('mon_super_son.ogg'), { title: 'mon super son' });
  assert.deepEqual(parseFileName('2Pac - Changes.mp3'), { artist: '2Pac', title: 'Changes' });
});

test('parseYear', () => {
  assert.equal(parseYear('2019-05-03'), 2019);
  assert.equal(parseYear('vers 1975'), 1975);
  assert.equal(parseYear('n/a'), null);
});

test('headBytesNeeded lit tout le tag ID3', () => {
  const header = new Uint8Array([...ascii('ID3'), 3, 0, 0, ...synchsafe(500_000)]);
  assert.equal(headBytesNeeded(header), 500_000 + 10 + 16);
  assert.equal(headBytesNeeded(new Uint8Array(10)), 256 * 1024);
});
