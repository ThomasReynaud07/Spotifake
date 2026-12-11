import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SignalingHub, sanitizePeerInfo } from '../server/hub.js';

function client(hub) {
  const inbox = [];
  const handlers = hub.connect((msg) => inbox.push(msg));
  return { inbox, ...handlers, last: () => inbox.at(-1) };
}

test('un nouveau pair reçoit la liste des pairs présents, les autres sont prévenus', () => {
  const hub = new SignalingHub();
  const alice = client(hub);
  const bob = client(hub);

  alice.onMessage({ type: 'join', peer: { id: 'a', name: 'Alice', trackCount: 3 } });
  assert.deepEqual(alice.last(), { type: 'welcome', peers: [] });

  bob.onMessage({ type: 'join', peer: { id: 'b', name: 'Bob' } });
  assert.deepEqual(bob.last(), { type: 'welcome', peers: [{ id: 'a', name: 'Alice', trackCount: 3 }] });
  assert.deepEqual(alice.last(), { type: 'peer-joined', peer: { id: 'b', name: 'Bob', trackCount: 0 } });
});

test('les messages de signalisation sont relayés au bon destinataire avec l’expéditeur', () => {
  const hub = new SignalingHub();
  const alice = client(hub);
  const bob = client(hub);
  alice.onMessage({ type: 'join', peer: { id: 'a', name: 'Alice' } });
  bob.onMessage({ type: 'join', peer: { id: 'b', name: 'Bob' } });

  bob.onMessage({ type: 'signal', to: 'a', data: { description: 'offer' } });
  assert.deepEqual(alice.last(), { type: 'signal', from: 'b', data: { description: 'offer' } });
});

test('un pair non inscrit ne peut pas signaler', () => {
  const hub = new SignalingHub();
  const alice = client(hub);
  const intrus = client(hub);
  alice.onMessage({ type: 'join', peer: { id: 'a', name: 'Alice' } });
  const before = alice.inbox.length;
  intrus.onMessage({ type: 'signal', to: 'a', data: {} });
  assert.equal(alice.inbox.length, before);
});

test('identifiant déjà pris refusé', () => {
  const hub = new SignalingHub();
  client(hub).onMessage({ type: 'join', peer: { id: 'a', name: 'Alice' } });
  const copy = client(hub);
  copy.onMessage({ type: 'join', peer: { id: 'a', name: 'Fake' } });
  assert.equal(copy.last().type, 'error');
});

test('mise à jour et départ sont diffusés', () => {
  const hub = new SignalingHub();
  const alice = client(hub);
  const bob = client(hub);
  alice.onMessage({ type: 'join', peer: { id: 'a', name: 'Alice' } });
  bob.onMessage({ type: 'join', peer: { id: 'b', name: 'Bob' } });

  bob.onMessage({ type: 'update', peer: { trackCount: 12 } });
  assert.deepEqual(alice.last(), { type: 'peer-updated', peer: { id: 'b', name: 'Bob', trackCount: 12 } });

  bob.onClose();
  assert.deepEqual(alice.last(), { type: 'peer-left', id: 'b' });
  assert.equal(hub.peers.size, 1);
});

test('sanitizePeerInfo', () => {
  assert.deepEqual(sanitizePeerInfo({ name: '   ', trackCount: -3 }), { name: 'Anonyme', trackCount: 0 });
  assert.equal(sanitizePeerInfo({ name: 'x'.repeat(100) }).name.length, 40);
});
