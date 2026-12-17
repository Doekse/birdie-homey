'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { resolveLocalKey, BirdieTuyaPairing } = require('../lib/Tuya/pairing');
const { DeviceUnreachableError, InvalidLocalKeyError } = require('../lib/Tuya/errors');

const SAVED = '0123456789abcdef';
const DEVICE_ID = 'bf3a9c71d2e04b58f6qz1x';

describe('resolveLocalKey', () => {
  it('requires a key when pairing', () => {
    assert.deepEqual(resolveLocalKey('', SAVED, true), { error: 'errors.local_key_required' });
  });

  it('requires a key when the device has none saved', () => {
    assert.deepEqual(resolveLocalKey('', '', false), { error: 'errors.local_key_required' });
  });

  it('uses the key saved on the device when the repair field is empty', () => {
    assert.deepEqual(resolveLocalKey('', SAVED, false), { localKey: SAVED });
  });

  it('uses a typed key for this attempt', () => {
    assert.deepEqual(resolveLocalKey('abcdef0123456789', SAVED, false), { localKey: 'abcdef0123456789' });
  });

  it('rejects a key that is not 16 characters', () => {
    assert.deepEqual(resolveLocalKey('short', SAVED, false), { error: 'errors.local_key_length' });
  });
});

/**
 * Pairing with a fake driver and a stubbed probe that records each try.
 * @param {{
 *   heard?: Array<Record<string, unknown>>,
 *   scanned?: Array<Record<string, unknown>>,
 *   scanError?: Error,
 *   probeError?: Error,
 * }} [options]
 */
function pairingWith({
  heard = [], scanned = [], scanError = null, probeError = null,
} = {}) {
  const driver = {
    homey: { __: (key) => key },
    log: () => undefined,
    error: () => undefined,
    getDevices: () => [],
    getDiscovery: () => ({
      devices: new Map(heard.map((device) => [device.deviceId, device])),
      podiumDevices: () => heard,
      scan: async () => {
        if (scanError) throw scanError;
        return scanned;
      },
    }),
  };
  const pairing = new BirdieTuyaPairing(driver);
  pairing.probed = [];
  pairing._probe = async (attempt) => {
    pairing.probed.push(attempt);
    if (probeError) throw probeError;
    return { dps: {}, version: '3.3' };
  };
  pairing.searched = 0;
  pairing._search = async () => {
    pairing.searched += 1;
    return null;
  };
  return pairing;
}

const ATTEMPT = {
  deviceId: DEVICE_ID, host: '', localKey: SAVED, versionHint: null,
};

describe('connecting without an IP address', () => {
  it('accepts an empty address in the form', () => {
    const pairing = pairingWith();
    assert.deepEqual(
      pairing._parseManualConnection({ device_id: DEVICE_ID, host: ' ' }, { requireDeviceId: true }),
      { deviceId: DEVICE_ID, host: '' },
    );
  });

  it('connects to a typed address without looking for the Podium', async () => {
    const pairing = pairingWith();
    const result = await pairing._connect({
      deviceId: DEVICE_ID, host: '192.168.1.9', localKey: SAVED, versionHint: null,
    });
    assert.deepEqual(result, { host: '192.168.1.9', version: '3.3' });
    assert.equal(pairing.searched, 0);
  });

  it('uses a broadcast heard earlier, with its version as the hint', async () => {
    const pairing = pairingWith({
      heard: [{ deviceId: DEVICE_ID, host: '192.168.1.40', protocolVersion: '3.5' }],
    });
    const result = await pairing._connect(ATTEMPT);
    assert.equal(result.host, '192.168.1.40');
    assert.equal(pairing.probed[0].versionHint, '3.5');
    assert.equal(pairing.searched, 0);
  });

  it('uses a short scan when nothing was heard yet', async () => {
    const pairing = pairingWith({
      scanned: [{ deviceId: DEVICE_ID, host: '192.168.1.41', protocolVersion: null }],
    });
    const result = await pairing._connect(ATTEMPT);
    assert.equal(result.host, '192.168.1.41');
    assert.equal(pairing.searched, 0);
  });

  it('searches the network when no broadcast names the Podium', async () => {
    const pairing = pairingWith({
      scanned: [{ deviceId: 'someone-else', host: '192.168.1.42', protocolVersion: null }],
    });
    await assert.rejects(pairing._connect(ATTEMPT), { message: 'errors.podium_not_found' });
    assert.equal(pairing.searched, 1);
    assert.equal(pairing.probed.length, 0);
  });

  it('searches the network when a heard address no longer answers', async () => {
    const pairing = pairingWith({
      heard: [{ deviceId: DEVICE_ID, host: '192.168.1.40', protocolVersion: '3.5' }],
      probeError: new DeviceUnreachableError('connection timed out'),
    });
    await assert.rejects(pairing._connect(ATTEMPT), { message: 'errors.podium_not_found' });
    assert.equal(pairing.probed.length, 1);
    assert.equal(pairing.searched, 1);
  });

  it('reports a rejected key at a heard address without searching', async () => {
    const pairing = pairingWith({
      heard: [{ deviceId: DEVICE_ID, host: '192.168.1.40', protocolVersion: '3.5' }],
      probeError: new InvalidLocalKeyError('errors.invalid_local_key'),
    });
    await assert.rejects(pairing._connect(ATTEMPT), { message: 'errors.invalid_local_key' });
    assert.equal(pairing.searched, 0);
  });
});

describe('listing Podiums', () => {
  it('still offers heard Podiums and the manual row when the scan fails', async () => {
    const pairing = pairingWith({
      heard: [{ deviceId: DEVICE_ID, host: '192.168.1.40', protocolVersion: '3.3' }],
      scanError: new Error('Podium UDP discovery could not bind any port'),
    });
    const devices = await pairing._onListDevices();
    assert.deepEqual(devices.map((device) => device.data.id), [DEVICE_ID, 'manual']);
  });
});
