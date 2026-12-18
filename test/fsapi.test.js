import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFsApi, insideRoot, isAudioName, isLocalRequest } from '../server/fsapi.js';

test('seuls les fichiers audio visibles sont reconnus', () => {
  assert.ok(isAudioName('a.MP3') && isAudioName('x.flac'));
  assert.ok(!isAudioName('notes.txt') && !isAudioName('.cache.mp3') && !isAudioName('mp3'));
});

test('insideRoot refuse de sortir du dossier', () => {
  assert.equal(insideRoot('/m', 'a/b.mp3'), '/m/a/b.mp3');
  assert.equal(insideRoot('/m', '../etc/passwd'), null);
  assert.equal(insideRoot('/m', 'a/../../x.mp3'), null);
});

test('isLocalRequest : machine locale uniquement, sans DNS rebinding ni origine tierce', () => {
  const req = (remote, host, origin) => ({ socket: { remoteAddress: remote }, headers: { host, ...(origin && { origin }) } });
  assert.ok(isLocalRequest(req('127.0.0.1', 'localhost:3000')));
  assert.ok(isLocalRequest(req('::1', '127.0.0.1:3000', 'http://127.0.0.1:3000')));
  assert.ok(!isLocalRequest(req('192.168.1.20', 'localhost:3000')), 'autre ordinateur');
  assert.ok(!isLocalRequest(req('127.0.0.1', 'evil.example:3000')), 'DNS rebinding');
  assert.ok(!isLocalRequest(req('127.0.0.1', 'localhost:3000', 'http://evil.example')), 'origine tierce');
});

test('API dossiers : liste, lecture par morceaux, import et protections', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spk-'));
  const music = join(root, 'musique');
  mkdirSync(join(music, 'sub'), { recursive: true });
  const bytes = Buffer.from(Array.from({ length: 4000 }, (_, i) => i % 251));
  writeFileSync(join(music, 'a.mp3'), bytes);
  writeFileSync(join(music, 'sub', 'b.flac'), bytes);
  writeFileSync(join(music, 'notes.txt'), 'x');
  writeFileSync(join(root, 'secret.mp3'), 'secret');
  symlinkSync(join(root, 'secret.mp3'), join(music, 'lien.mp3'));

  const api = createFsApi({ storeFile: join(root, 'folders.json'), home: root });
  const server = createServer((req, res) => api.handle(req, res, new URL(req.url, 'http://localhost')).then((done) => done || res.writeHead(404).end()));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/api/fs`;
  const post = (path, body) => fetch(base + path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });

  try {
    const added = await (await post('/folders', { path: music })).json();
    assert.equal(added.name, 'musique');
    assert.equal((await post('/folders', { path: music })).status, 409, 'doublon refusé');
    assert.equal((await post('/folders', { path: join(root, 'nexiste-pas') })).status, 400);

    const files = await (await fetch(`${base}/files?folder=${added.id}`)).json();
    assert.deepEqual(files.map((f) => f.path).sort(), ['a.mp3', 'sub/b.flac'], 'ni txt, ni lien symbolique');

    const full = await fetch(`${base}/file?folder=${added.id}&path=a.mp3`);
    assert.equal(full.status, 200);
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);
    const part = await fetch(`${base}/file?folder=${added.id}&path=a.mp3`, { headers: { range: 'bytes=10-19' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 10-19/4000');
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), bytes.subarray(10, 20));
    assert.equal((await fetch(`${base}/file?folder=${added.id}&path=a.mp3`, { headers: { range: 'bytes=9000-' } })).status, 416);

    for (const path of ['../secret.mp3', 'lien.mp3', 'notes.txt', '/etc/hosts']) {
      assert.equal((await fetch(`${base}/file?folder=${added.id}&path=${encodeURIComponent(path)}`)).status, 403, path);
    }

    const saved = await (await post(`/import?folder=${added.id}&name=${encodeURIComponent('Reçu.mp3')}`, bytes)).json();
    assert.equal(saved.path, 'Importés/Reçu.mp3');
    assert.equal((await (await post(`/import?folder=${added.id}&name=Reçu.mp3`, bytes)).json()).name, 'Reçu (1).mp3', 'nom libre');
    assert.equal((await post(`/import?folder=${added.id}&name=${encodeURIComponent('../x.mp3')}`, bytes)).status, 400);

    assert.equal((await fetch(`${base}/folders/${added.id}`, { method: 'DELETE' })).status, 200);
    assert.deepEqual(await (await fetch(`${base}/folders`)).json(), []);
  } finally {
    server.close();
  }
});
