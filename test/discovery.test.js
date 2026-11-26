'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { MessageParser, CommandType } = require('tuyapi/lib/message-parser');
const { UDP_KEY } = require('tuyapi/lib/config');

const {
  parseBroadcast,
  requestPayload,
  BirdieTuyaDiscovery,
} = require('../lib/Tuya/discovery');

const DEVICE_ID = 'bf3a9c71d2e04b58f6qz1x';
const PRODUCT_KEY = 'a2zf7q0zxcutn5dy';
const HOST = '192.168.1.40';

/**
 * @param {string} version
 * @param {Record<string, unknown>} [overrides]
 * @returns {Buffer}
 */
function encodeAnnouncement(version, overrides = {}) {
  const payload = {
    ip: HOST,
    gwId: DEVICE_ID,
    active: 2,
    ability: 0,
    mode: 0,
    encrypt: version !== '3.1',
    productKey: PRODUCT_KEY,
    version,
  };
  for (const key of Object.keys(overrides)) {
    payload[key] = overrides[key];
  }

  const parser = new MessageParser({ key: UDP_KEY, version });
  if (version === '3.5') {
    return parser.encode({
      data: Buffer.from(JSON.stringify(payload)),
      commandByte: CommandType.UDP_NEW,
      encrypted: true,
    });
  }

  return parser.encode({
    data: payload,
    commandByte: CommandType.UDP_NEW,
    encrypted: version !== '3.1',
  });
}

describe('parseBroadcast', () => {
  for (const version of ['3.1', '3.3', '3.5']) {
    it(`decodes a ${version} announcement`, () => {
      const packet = encodeAnnouncement(version);
      const device = parseBroadcast(packet, '10.0.0.9');
      assert.ok(device);
      assert.equal(device.deviceId, DEVICE_ID);
      assert.equal(device.host, HOST);
      assert.equal(device.protocolVersion, version);
      assert.equal(device.productKey, PRODUCT_KEY);
    });
  }

  it('falls back to the source IP when the payload has no ip', () => {
    const parser = new MessageParser({ key: UDP_KEY, version: '3.3' });
    const buf = parser.encode({
      data: {
        gwId: DEVICE_ID,
        active: 2,
        ability: 0,
        mode: 0,
        encrypt: true,
        productKey: PRODUCT_KEY,
        version: '3.3',
      },
      commandByte: CommandType.UDP_NEW,
      encrypted: true,
    });
    const device = parseBroadcast(buf, '10.0.0.9');
    assert.ok(device);
    assert.equal(device.host, '10.0.0.9');
  });

  it('ignores foreign or corrupt datagrams', () => {
    assert.equal(parseBroadcast(Buffer.alloc(0), '10.0.0.9'), null);
    assert.equal(parseBroadcast(Buffer.from('garbage'), '10.0.0.9'), null);
    assert.equal(
      parseBroadcast(Buffer.concat([Buffer.from([0, 0, 0x55, 0xaa]), Buffer.alloc(40)]), '10.0.0.9'),
      null,
    );
  });

  it('ignores discovery request packets from the app', () => {
    assert.equal(parseBroadcast(requestPayload('10.0.0.2'), '10.0.0.2'), null);
  });
});

/**
 * @param {Buffer} packet
 * @returns {Record<string, unknown>}
 */
function requestBody(packet) {
  const packets = new MessageParser({ key: UDP_KEY, version: '3.5' }).parse(packet);
  const payload = packets && packets[0] && packets[0].payload;
  const text = Buffer.isBuffer(payload) ? payload.toString('utf8') : '';
  const start = text.indexOf('{');
  assert.ok(start >= 0);
  return JSON.parse(text.slice(start));
}

describe('requestPayload', () => {
  it('names the sender when its address is known', () => {
    assert.deepEqual(requestBody(requestPayload('10.0.0.2')), {
      from: 'app',
      ip: '10.0.0.2',
    });
  });
});

describe('BirdieTuyaDiscovery', () => {
  it('keeps only Podium product keys', () => {
    const discovery = new BirdieTuyaDiscovery();

    discovery._onMessage(encodeAnnouncement('3.3'), HOST);
    discovery._onMessage(
      encodeAnnouncement('3.3', { gwId: 'other', productKey: 'notapodiumkey!!!' }),
      '192.168.1.41',
    );

    const devices = discovery.podiumDevices();
    assert.equal(devices.length, 1);
    assert.equal(devices[0].deviceId, DEVICE_ID);
  });

  it('lists what answered this search, not an older announcement', async () => {
    const discovery = new BirdieTuyaDiscovery();
    discovery._started = true;
    discovery._devices.set('stale', {
      deviceId: 'stale',
      host: '10.0.0.1',
      protocolVersion: '3.3',
      productKey: PRODUCT_KEY,
      seenAt: 0,
    });
    discovery.request = async () => {
      discovery.emit('device', {
        deviceId: DEVICE_ID,
        host: HOST,
        protocolVersion: '3.3',
        productKey: PRODUCT_KEY,
        seenAt: Date.now(),
      });
    };

    const found = await discovery.scan(20);
    assert.deepEqual(found.map((device) => device.deviceId), [DEVICE_ID]);
  });
});
