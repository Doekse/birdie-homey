'use strict';

const net = require('net');
const {
  describe, it, before, after,
} = require('node:test');
const assert = require('node:assert/strict');

const { addressesToSearch, findDevice } = require('../lib/Tuya/search');

describe('addressesToSearch', () => {
  it('lists the /24 around a private address, without that address', () => {
    const addresses = addressesToSearch('192.168.1.50');
    assert.equal(addresses.length, 253);
    assert.equal(addresses[0], '192.168.1.1');
    assert.equal(addresses[addresses.length - 1], '192.168.1.254');
    assert.ok(!addresses.includes('192.168.1.50'));
  });

  it('accepts every private range', () => {
    assert.equal(addressesToSearch('10.0.0.2').length, 253);
    assert.equal(addressesToSearch('172.20.4.9').length, 253);
  });

  it('searches nothing for public, missing, or malformed addresses', () => {
    assert.deepEqual(addressesToSearch('8.8.8.8'), []);
    assert.deepEqual(addressesToSearch('172.32.0.1'), []);
    assert.deepEqual(addressesToSearch(''), []);
    assert.deepEqual(addressesToSearch(null), []);
    assert.deepEqual(addressesToSearch('192.168.1'), []);
    assert.deepEqual(addressesToSearch('192.168.1.300'), []);
    assert.deepEqual(addressesToSearch('fe80::1'), []);
  });
});

describe('findDevice', () => {
  /** @type {net.Server} */
  let server;
  /** @type {number} */
  let port;

  before(async () => {
    server = net.createServer((socket) => socket.destroy());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    ({ port } = server.address());
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('only tries addresses that accept connections', async () => {
    const tried = [];
    const closed = await new Promise((resolve) => {
      const probe = net.createServer();
      probe.listen(0, '127.0.0.1', () => {
        const free = probe.address().port;
        probe.close(() => resolve(free));
      });
    });

    const found = await findDevice(['127.0.0.1'], async (host) => {
      tried.push(host);
      return null;
    }, { port: closed });

    assert.equal(found, null);
    assert.deepEqual(tried, []);
  });

  it('returns the first result and aborts the attempts still running', { timeout: 5_000 }, async () => {
    // The same address twice gives two candidates without needing IPv6.
    let calls = 0;
    let aborted = false;
    const found = await findDevice(['127.0.0.1', '127.0.0.1'], (host, signal) => {
      calls += 1;
      if (calls === 2) return Promise.resolve({ host, attempt: 2 });
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          resolve(null);
        });
      });
    }, { port });

    assert.deepEqual(found, { host: '127.0.0.1', attempt: 2 });
    assert.equal(aborted, true);
  });

  it('treats a failed attempt as not found', async () => {
    const found = await findDevice(['127.0.0.1'], async () => {
      throw new Error('handshake failed');
    }, { port });
    assert.equal(found, null);
  });
});
