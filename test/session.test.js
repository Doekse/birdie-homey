'use strict';

const { EventEmitter } = require('events');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { BirdieTuyaSession } = require('../lib/Tuya/session');
const { InvalidLocalKeyError, DeviceUnreachableError } = require('../lib/Tuya/errors');

const DEVICE_ID = 'bf3a9c71d2e04b58f6qz1x';
const LOCAL_KEY = '0123456789abcdef';
const INITIAL_DPS = {
  1: false,
  2: 12,
  3: 'auto',
};

/**
 * @param {Record<string, unknown>} source
 * @returns {Record<string, unknown>}
 */
function copyDps(source) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const key of Object.keys(source)) {
    out[key] = source[key];
  }
  return out;
}

/**
 * Controllable tuyapi stand-in so session tests do not need a real purifier.
 */
class FakeTuyaDevice extends EventEmitter {
  /**
   * @param {Record<string, unknown>} options
   * @param {{
   *   created: FakeTuyaDevice[],
   *   dps: Record<string, unknown>,
   *   version: string,
   *   localKey: string,
   *   connectError: Error | null,
   *   pushOnSet: boolean,
   *   connectCount: number,
   *   onConnect: (device: FakeTuyaDevice) => Promise<void>,
   *   onGet: (device: FakeTuyaDevice) => Promise<{ dps: Record<string, unknown> }>,
   *   onSet: (device: FakeTuyaDevice, options: Record<string, unknown>) => Promise<unknown>,
   * }} backend
   */
  constructor(options, backend) {
    super();
    this.options = options;
    this.backend = backend;
    this._connected = false;
    backend.created.push(this);
  }

  /** @returns {Promise<boolean>} */
  async connect() {
    await this.backend.onConnect(this);
    this._connected = true;
    this.emit('connected');
    return true;
  }

  disconnect() {
    const wasConnected = this._connected;
    this._connected = false;
    if (wasConnected) {
      this.emit('disconnected');
    }
  }

  /** @returns {boolean} */
  isConnected() {
    return this._connected;
  }

  /**
   * @returns {Promise<{ dps: Record<string, unknown> }>}
   */
  async get() {
    return this.backend.onGet(this);
  }

  /**
   * @param {Record<string, unknown>} options
   * @returns {Promise<unknown>}
   */
  async set(options) {
    return this.backend.onSet(this, options);
  }
}

/**
 * @returns {{
 *   created: FakeTuyaDevice[],
 *   dps: Record<string, unknown>,
 *   version: string,
 *   localKey: string,
 *   connectError: Error | null,
 *   pushOnSet: boolean,
 *   connectCount: number,
 *   onConnect: (device: FakeTuyaDevice) => Promise<void>,
 *   onGet: (device: FakeTuyaDevice) => Promise<{ dps: Record<string, unknown> }>,
 *   onSet: (device: FakeTuyaDevice, options: Record<string, unknown>) => Promise<unknown>,
 *   createSession: (options?: Record<string, unknown>) => BirdieTuyaSession,
 *   drop: (device: FakeTuyaDevice) => void,
 * }}
 */
function createBackend() {
  const backend = {
    created: /** @type {FakeTuyaDevice[]} */ ([]),
    dps: copyDps(INITIAL_DPS),
    version: '3.3',
    localKey: LOCAL_KEY,
    connectError: /** @type {Error | null} */ (null),
    pushOnSet: true,
    connectCount: 0,
    /**
     * @param {FakeTuyaDevice} device
     * @returns {Promise<void>}
     */
    async onConnect(device) {
      backend.connectCount += 1;
      if (backend.connectError) {
        throw backend.connectError;
      }
      if (String(device.options.key) !== backend.localKey) {
        throw new Error('HMAC mismatch(keys): expected deadbeef, was cafebabe');
      }
      if (String(device.options.version) !== backend.version) {
        throw new Error(`No valid answer from the device (protocol ${device.options.version})`);
      }
    },
    /**
     * @returns {Promise<{ dps: Record<string, unknown> }>}
     */
    async onGet() {
      return { dps: copyDps(backend.dps) };
    },
    /**
     * @param {FakeTuyaDevice} device
     * @param {Record<string, unknown>} options
     * @returns {Promise<Record<string, unknown>>}
     */
    async onSet(device, options) {
      backend.lastSet = options;
      const data = options.multiple
        ? /** @type {Record<string, unknown>} */ (options.data)
        : { [String(options.dps || 1)]: options.set };
      Object.assign(backend.dps, data);
      if (backend.pushOnSet) {
        Promise.resolve().then(() => {
          if (device.isConnected()) {
            device.emit('data', { dps: copyDps(data) });
          }
        }).catch(() => undefined);
      }
      return { dps: copyDps(data) };
    },
    /**
     * @param {Record<string, unknown>} [options]
     * @returns {BirdieTuyaSession}
     */
    createSession(options = {}) {
      const timings = {
        connectTimeoutMs: 200,
        statusIntervalMs: 0,
        refreshAfterCommandMs: 0,
        retryAfterDropMs: 20,
        reconnectMinMs: 20,
        reconnectMaxMs: 50,
      };
      if (options.timings && typeof options.timings === 'object') {
        Object.assign(timings, options.timings);
      }
      return new BirdieTuyaSession(
        {
          deviceId: DEVICE_ID,
          host: typeof options.host === 'string' ? options.host : '127.0.0.1',
          localKey: typeof options.localKey === 'string' ? options.localKey : LOCAL_KEY,
          protocolVersion: typeof options.protocolVersion === 'string'
            ? options.protocolVersion
            : '3.3',
          port: 6668,
        },
        {
          onStatus: /** @type {((dps: Record<string, unknown>) => void) | undefined} */ (
            options.onStatus
          ),
          onAvailability: /** @type {((available: boolean, error: Error | null) => void) | undefined} */ (
            options.onAvailability
          ),
          onError: /** @type {((error: Error) => void) | undefined} */ (options.onError),
          versionHint: /** @type {string | undefined} */ (options.versionHint),
          translate: /** @type {((key: string) => string) | undefined} */ (options.translate),
          timings,
          createDevice: (deviceOptions) => new FakeTuyaDevice(deviceOptions, backend),
          setTimeout,
          clearTimeout,
        },
      );
    },
    /**
     * @param {FakeTuyaDevice} device
     */
    drop(device) {
      device.disconnect();
    },
  };
  return backend;
}

/**
 * @param {() => boolean} condition
 * @param {number} [ms]
 * @returns {Promise<void>}
 */
async function waitFor(condition, ms = 1000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > ms) {
      throw new Error('waitFor timed out');
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

describe('BirdieTuyaSession', () => {
  it('connects, reports status, and exposes the protocol version', async () => {
    const backend = createBackend();
    /** @type {Record<string, unknown>[]} */
    const statuses = [];
    /** @type {Array<[boolean, Error | null]>} */
    const availability = [];
    const session = backend.createSession({
      onStatus: (dps) => statuses.push(dps),
      onAvailability: (up, err) => availability.push([up, err]),
    });

    assert.deepEqual(await session.connect(), INITIAL_DPS);
    assert.equal(session.protocolVersion, '3.3');
    assert.equal(session.available, true);
    assert.deepEqual(statuses[0], INITIAL_DPS);
    assert.equal(availability.length, 1);
    assert.equal(availability[0][0], true);

    await session.close();
    assert.equal(session.closed, true);
    assert.equal(session.available, false);
  });

  it('auto-detects the protocol version', async () => {
    const backend = createBackend();
    backend.version = '3.5';
    const session = backend.createSession({ protocolVersion: 'auto' });

    await session.connect();
    assert.equal(session.protocolVersion, '3.5');
    assert.ok(backend.created.length >= 2);
    await session.close();
  });

  it('tries the hinted protocol version first', async () => {
    const backend = createBackend();
    backend.version = '3.4';
    const session = backend.createSession({ protocolVersion: 'auto', versionHint: '3.4' });

    await session.connect();
    assert.equal(session.protocolVersion, '3.4');
    assert.equal(backend.created.length, 1);
    await session.close();
  });

  it('queues commands and merges pushed data points', async () => {
    const backend = createBackend();
    /** @type {Record<string, unknown>[]} */
    const statuses = [];
    const session = backend.createSession({
      onStatus: (dps) => statuses.push(dps),
    });
    await session.connect();

    await session.setDps({ 1: true, 3: 'manual2' });
    await waitFor(() => session.dps['3'] === 'manual2');
    assert.equal(session.dps['1'], true);
    assert.equal(backend.lastSet.shouldWaitForResponse, false);

    const device = backend.created[backend.created.length - 1];
    device.emit('data', { dps: { 2: 35 } });
    assert.equal(session.dps['2'], 35);
    assert.equal(statuses[statuses.length - 1]['2'], 35);

    await session.close();
  });

  it('retries a dropped socket before the failed-attempt backoff', async () => {
    const backend = createBackend();
    const session = backend.createSession({
      timings: { retryAfterDropMs: 30, reconnectMinMs: 2_000, reconnectMaxMs: 2_000 },
    });
    await session.connect();
    session.start();
    backend.drop(backend.created[0]);
    await waitFor(() => session.available && backend.connectCount >= 2, 500);
    await session.close();
  });

  it('reconnects after the device drops the connection', async () => {
    const backend = createBackend();
    const session = backend.createSession();
    await session.connect();
    session.start();
    const first = backend.created[0];
    const connectsBefore = backend.connectCount;

    backend.drop(first);
    await waitFor(() => !session.available);
    await waitFor(() => session.available && backend.connectCount > connectsBefore);

    assert.equal(session.available, true);
    await session.close();
  });

  it('rejects a wrong local key as InvalidLocalKeyError', async () => {
    const backend = createBackend();
    const session = backend.createSession({ localKey: 'fedcba9876543210' });

    await assert.rejects(() => session.connect(), (error) => {
      assert.equal(error instanceof InvalidLocalKeyError, true);
      return true;
    });
    assert.equal(session.available, false);
    await session.close();
  });

  it('marks the session unavailable when nothing accepts the connection', async () => {
    const backend = createBackend();
    const refused = new Error('connect ECONNREFUSED');
    refused.code = 'ECONNREFUSED';
    backend.connectError = refused;
    const session = backend.createSession();

    await assert.rejects(() => session.connect(), (error) => {
      assert.equal(error instanceof DeviceUnreachableError, true);
      return true;
    });
    await session.close();
  });

  it('reconnects after reconfigure with a new key', async () => {
    const backend = createBackend();
    const session = backend.createSession();
    await session.connect();
    session.start();

    backend.localKey = 'fedcba9876543210';
    backend.drop(backend.created[0]);
    await waitFor(() => session.lastError instanceof InvalidLocalKeyError);

    await session.reconfigure({ localKey: 'fedcba9876543210' });
    await waitFor(() => session.available);
    assert.equal(session.config.localKey, 'fedcba9876543210');
    await session.close();
  });

  it('connects to the new host when reconfigure lands during a hanging connect', async () => {
    const backend = createBackend();
    let markStarted = () => undefined;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const originalOnConnect = backend.onConnect.bind(backend);
    backend.onConnect = async (device) => {
      if (device.options.ip === '127.0.0.1') {
        markStarted();
        await new Promise(() => undefined);
      }
      return originalOnConnect(device);
    };
    const session = backend.createSession();
    session.start();
    await started;

    await session.reconfigure({ host: '127.0.0.2' });
    await waitFor(() => session.available);
    assert.equal(backend.created.at(-1).options.ip, '127.0.0.2');
    await session.close();
  });

  it('rejects a command queued across reconfigure as not connected', async () => {
    const backend = createBackend();
    let release = () => undefined;
    let markStarted = () => undefined;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const originalOnSet = backend.onSet.bind(backend);
    backend.onSet = async (device, options) => {
      markStarted();
      await gate;
      return originalOnSet(device, options);
    };
    const session = backend.createSession();
    await session.connect();

    const first = session.setDps({ 1: true });
    await started;
    const second = session.setDps({ 3: 'sleep' });
    await session.reconfigure({ host: '127.0.0.2' });
    release();

    await first;
    await assert.rejects(() => second, (error) => {
      assert.equal(error instanceof DeviceUnreachableError, true);
      assert.equal(error.message, 'The device is not connected');
      return true;
    });
    assert.equal(session.closed, false);
    await session.close();
  });

  it('refuses commands while disconnected', async () => {
    const backend = createBackend();
    const session = backend.createSession();

    await assert.rejects(() => session.setDps({ 1: true }), (error) => {
      assert.equal(error instanceof DeviceUnreachableError, true);
      return true;
    });
    await session.close();
  });

  it('close is idempotent and stops reconnect', async () => {
    const backend = createBackend();
    const session = backend.createSession();
    await session.connect();
    session.start();

    await session.close();
    await session.close();
    const connects = backend.connectCount;
    await new Promise((resolve) => {
      setTimeout(resolve, 80);
    });
    assert.equal(backend.connectCount, connects);
    assert.equal(session.closed, true);
  });

  it('close silences every callback', async () => {
    const backend = createBackend();
    /** @type {string[]} */
    const calls = [];
    const session = backend.createSession({
      onStatus: () => calls.push('status'),
      onAvailability: () => calls.push('availability'),
      onError: () => calls.push('error'),
    });
    await session.connect();
    session.start();
    calls.length = 0;

    await session.close();
    backend.created[backend.created.length - 1].emit('data', { dps: { 2: 99 } });
    assert.deepEqual(calls, []);
    assert.equal(session.available, false);
  });

  it('close aborts an in-flight connect so the session stays unavailable', async () => {
    const backend = createBackend();
    let releaseConnect;
    const gate = new Promise((resolve) => {
      releaseConnect = resolve;
    });
    const originalOnConnect = backend.onConnect.bind(backend);
    backend.onConnect = async (device) => {
      await gate;
      return originalOnConnect(device);
    };

    const session = backend.createSession();
    const connecting = session.connect();
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    await session.close();
    releaseConnect();

    await assert.rejects(() => connecting, (error) => {
      assert.equal(error instanceof DeviceUnreachableError, true);
      return true;
    });
    assert.equal(session.available, false);
    assert.equal(session.closed, true);
  });

  it('device error events mark the session unavailable', async () => {
    const backend = createBackend();
    /** @type {Array<[boolean, Error | null]>} */
    const availability = [];
    const session = backend.createSession({
      onAvailability: (up, err) => availability.push([up, err]),
    });
    await session.connect();
    session.start();

    const device = backend.created[backend.created.length - 1];
    device.emit('error', new Error('HMAC mismatch(keys): expected a, was b'));
    await waitFor(() => !session.available);
    assert.equal(session.lastError instanceof InvalidLocalKeyError, true);
    assert.equal(availability.some(([up]) => up === false), true);

    await session.close();
  });

  it('translates errors it hands out, keeping the type and the cause', async () => {
    const backend = createBackend();
    const errors = [];
    const availability = [];
    const session = backend.createSession({
      localKey: 'fedcba9876543210',
      translate: (key) => `t:${key}`,
      onError: (error) => errors.push(error),
      onAvailability: (up, error) => availability.push([up, error]),
    });

    await assert.rejects(() => session.setDps({ 1: true }), (error) => {
      assert.equal(error.message, 't:errors.cannot_connect');
      assert.equal(error instanceof DeviceUnreachableError, true);
      assert.equal(error.cause.message, 'The device is not connected');
      return true;
    });

    session.start();
    await waitFor(() => availability.length === 1);
    assert.equal(availability[0][0], false);
    assert.equal(availability[0][1].message, 't:errors.invalid_local_key');
    assert.equal(availability[0][1] instanceof InvalidLocalKeyError, true);
    assert.equal(errors[0].message, 't:errors.invalid_local_key');

    await session.close();
  });

  it('reports the first failed connect as unavailable', async () => {
    const backend = createBackend();
    const refused = new Error('connect ECONNREFUSED');
    refused.code = 'ECONNREFUSED';
    backend.connectError = refused;
    const availability = [];
    const session = backend.createSession({ onAvailability: (up) => availability.push(up) });

    session.start();
    await waitFor(() => availability.length === 1);
    assert.deepEqual(availability, [false]);
    await session.close();
  });

  it('accepts unusable details, stays down without retrying, and recovers on reconfigure', async () => {
    const backend = createBackend();
    const availability = [];
    const session = backend.createSession({
      host: '',
      translate: (key) => `t:${key}`,
      onAvailability: (up, error) => availability.push([up, error && error.message]),
    });
    assert.equal(session.config, null);

    session.start();
    await waitFor(() => availability.length === 1);
    assert.deepEqual(availability[0], [false, 't:errors.cannot_connect']);
    await assert.rejects(() => session.setDps({ 1: true }), { message: 't:errors.cannot_connect' });
    await new Promise((resolve) => {
      setTimeout(resolve, 80);
    });
    assert.equal(backend.connectCount, 0);

    await session.reconfigure({ host: '127.0.0.1' });
    await waitFor(() => session.available);
    assert.equal(availability[1][0], true);
    await session.close();
  });
});
