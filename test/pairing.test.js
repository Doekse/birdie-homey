'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { listPodiums, readForm, connectPodium } = require('../lib/Tuya/pairing');
const { DeviceUnreachableError, InvalidLocalKeyError } = require('../lib/Tuya/errors');

const SAVED = '0123456789abcdef';
const DEVICE_ID = 'bf3a9c71d2e04b58f6qz1x';

/**
 * A fake driver with the discovery the helpers read.
 * @param {{
 *   heard?: Array<Record<string, unknown>>,
 *   scanned?: Array<Record<string, unknown>>,
 *   scanError?: Error,
 * }} [options]
 */
function driverWith({ heard = [], scanned = [], scanError = null } = {}) {
  const devices = new Map(heard.map((podium) => [podium.deviceId, podium]));
  return {
    homey: { __: (key) => key },
    log: () => undefined,
    error: () => undefined,
    getDevices: () => [],
    getDiscovery: () => ({
      devices,
      scan: async () => {
        if (scanError) throw scanError;
        for (const podium of scanned) devices.set(podium.deviceId, podium);
      },
    }),
  };
}

/**
 * Probe and search stubs that record each call.
 * @param {Error | null} [probeError]
 */
function stepsWith(probeError = null) {
  const steps = {
    probed: [],
    searched: 0,
    probe: async (driver, attempt, options = {}) => {
      steps.probed.push({ attempt, options });
      if (probeError) throw probeError;
      return '3.3';
    },
    search: async () => {
      steps.searched += 1;
      return null;
    },
  };
  return steps;
}

const driver = driverWith();

describe('readForm', () => {
  it('requires a key when pairing', () => {
    assert.throws(() => readForm(driver, { device_id: DEVICE_ID }, {}), { message: 'errors.local_key_required' });
  });

  it('uses the key saved on the device when the repair field is empty', () => {
    assert.equal(readForm(driver, {}, { deviceId: DEVICE_ID, localKey: SAVED }).localKey, SAVED);
  });

  it('uses a typed key for this attempt', () => {
    const attempt = readForm(driver, { local_key: 'abcdef0123456789' }, { deviceId: DEVICE_ID, localKey: SAVED });
    assert.equal(attempt.localKey, 'abcdef0123456789');
  });

  it('rejects a key that is not 16 characters', () => {
    assert.throws(
      () => readForm(driver, { local_key: 'short' }, { deviceId: DEVICE_ID, localKey: SAVED }),
      { message: 'errors.local_key_length' },
    );
  });

  it('requires a device id for the manual row', () => {
    assert.throws(() => readForm(driver, { local_key: SAVED }, {}), { message: 'errors.device_id_required' });
  });

  it('accepts an empty address', () => {
    assert.deepEqual(readForm(driver, { device_id: DEVICE_ID, host: ' ', local_key: SAVED }, {}), {
      deviceId: DEVICE_ID, host: '', localKey: SAVED, versionHint: null,
    });
  });
});

const ATTEMPT = {
  deviceId: DEVICE_ID, host: '', localKey: SAVED, versionHint: null,
};

describe('connecting without an IP address', () => {
  it('connects to a typed address without looking for the Podium', async () => {
    const steps = stepsWith();
    const result = await connectPodium(driverWith(), {
      deviceId: DEVICE_ID, host: '192.168.1.9', localKey: SAVED, versionHint: null,
    }, steps);
    assert.deepEqual(result, { host: '192.168.1.9', version: '3.3' });
    assert.equal(steps.searched, 0);
  });

  it('uses a broadcast heard earlier, with its version as the hint', async () => {
    const steps = stepsWith();
    const driver = driverWith({
      heard: [{ deviceId: DEVICE_ID, host: '192.168.1.40', protocolVersion: '3.5' }],
    });
    const result = await connectPodium(driver, ATTEMPT, steps);
    assert.equal(result.host, '192.168.1.40');
    assert.equal(steps.probed[0].options.versionHint, '3.5');
    assert.equal(steps.searched, 0);
  });

  it('uses a short scan when nothing was heard yet', async () => {
    const steps = stepsWith();
    const driver = driverWith({
      scanned: [{ deviceId: DEVICE_ID, host: '192.168.1.41', protocolVersion: null }],
    });
    const result = await connectPodium(driver, ATTEMPT, steps);
    assert.equal(result.host, '192.168.1.41');
    assert.equal(steps.searched, 0);
  });

  it('searches the network when no broadcast names the Podium', async () => {
    const steps = stepsWith();
    const driver = driverWith({
      scanned: [{ deviceId: 'someone-else', host: '192.168.1.42', protocolVersion: null }],
    });
    await assert.rejects(connectPodium(driver, ATTEMPT, steps), { message: 'errors.podium_not_found' });
    assert.equal(steps.searched, 1);
    assert.equal(steps.probed.length, 0);
  });

  it('searches the network when a heard address no longer answers', async () => {
    const steps = stepsWith(new DeviceUnreachableError('connection timed out'));
    const driver = driverWith({
      heard: [{ deviceId: DEVICE_ID, host: '192.168.1.40', protocolVersion: '3.5' }],
    });
    await assert.rejects(connectPodium(driver, ATTEMPT, steps), { message: 'errors.podium_not_found' });
    assert.equal(steps.probed.length, 1);
    assert.equal(steps.searched, 1);
  });

  it('reports a rejected key at a heard address without searching', async () => {
    const steps = stepsWith(new InvalidLocalKeyError('errors.invalid_local_key'));
    const driver = driverWith({
      heard: [{ deviceId: DEVICE_ID, host: '192.168.1.40', protocolVersion: '3.5' }],
    });
    await assert.rejects(connectPodium(driver, ATTEMPT, steps), { message: 'errors.invalid_local_key' });
    assert.equal(steps.searched, 0);
  });
});

describe('listing Podiums', () => {
  it('still offers heard Podiums and the manual row when the scan fails', async () => {
    const driver = driverWith({
      heard: [{ deviceId: DEVICE_ID, host: '192.168.1.40', protocolVersion: '3.3' }],
      scanError: new Error('Podium UDP discovery could not bind any port'),
    });
    const devices = await listPodiums(driver);
    assert.deepEqual(devices.map((device) => device.data.id), [DEVICE_ID, 'manual']);
  });
});
