import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Client } from 'blind-relay';
import Server from 'hyperdht/lib/server.js';
import BlindRelay from '../features/blind-relay/index.js';

const key = n => Buffer.alloc(32, n);

// Runs HyperDHT's own server relay step through the feature, with a pairing that throws synchronously.
function fixture() {
  const swarm = new EventEmitter();
  const connect = (remote, options) => {
    const connection = new EventEmitter();
    Object.assign(connection, { publicKey: key(1), remotePublicKey: remote, options, userData: null,
      rawStream: {}, destroyed: false, destroying: false, write: () => true,
      setKeepAlive() {},
      destroy() { if (this.destroyed) return; this.destroyed = true; this.emit('close'); } });
    return connection;
  };
  const dht = { connect, stats: { relaying: { attempts: 0, successes: 0, aborts: 0 } } };
  const server = Object.assign(Object.create(Server.prototype), { dht, relayKeepAlive: 5000, firewall: async () => false });
  Object.assign(swarm, { keyPair: { publicKey: key(2) }, connections: new Set(), peers: new Map(), dht, server,
    relayThrough: () => null });
  const feature = new BlindRelay({ swarm }, { relays: [key(3).toString('hex')] });
  return { feature, server };
}

for (const message of ['CHANNEL_DESTROYED', 'ALREADY_PAIRING']) {
  test(`a relay pairing that throws ${message} is dropped without a late timeout crash`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(Client.prototype, 'pair', () => { throw new Error(message); });
    const { feature, server } = fixture(); await feature.start(); t.after(() => feature.stop());
    let destroyedWith = null;
    const handshake = { rawStream: { destroy(error) { destroyedWith = error; } }, relayPaired: false };
    server._relayConnection(handshake, null, { relayThrough: { publicKey: key(3), token: key(9) } }, null);
    assert.equal(handshake.relayTimeout, null);
    assert.equal(handshake.relaySocket, null);
    assert.equal(destroyedWith?.message, message);
    assert.equal(feature.counters.relay_setup_failures, 1);
    t.mock.timers.tick(16_000); // HyperDHT's relay timeout would fire here and exit the process.
  });
}

test('without the feature the same pairing failure leaves the HyperDHT timeout armed', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(Client.prototype, 'pair', () => { throw new Error('CHANNEL_DESTROYED'); });
  const { server } = fixture();
  const handshake = { rawStream: { destroy() {} }, relayPaired: false };
  assert.throws(() => server._relayConnection(handshake, null, { relayThrough: { publicKey: key(3), token: key(9) } }, null));
  assert.throws(() => t.mock.timers.tick(16_000), ReferenceError);
});
