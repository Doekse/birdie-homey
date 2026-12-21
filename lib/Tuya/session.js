'use strict';

const TuyaDevice = require('tuyapi');

const { DEFAULT_PORT, LOCAL_KEY_LENGTH } = require('./constants');
const { InvalidLocalKeyError, DeviceUnreachableError } = require('./errors');

/**
 * Persistent LAN session for one Podium. tuyapi owns encryption and the
 * 10s heartbeat. This class owns connect, reconnect, a serial command queue,
 * and cleanup. It does not import Homey or decode data points.
 * The connection details are fixed: to use new ones, close it and start another.
 */

const DEFAULT_TIMINGS = Object.freeze({
  connectTimeoutMs: 5_000,
  statusIntervalMs: 60_000,
  refreshAfterCommandMs: 3_000,
  /** A live socket that drops is tried again after this pause. */
  retryAfterDropMs: 1_000,
  /** Failed connect attempts wait this long, then double up to reconnectMaxMs. */
  reconnectMinMs: 5_000,
  reconnectMaxMs: 60_000,
});

/** Tried in this order, after the hint. 3.2 answers a probe with a burst of requests, so it is skipped. */
const PROTOCOL_VERSIONS = Object.freeze(['3.3', '3.5', '3.4', '3.1']);

/** Nothing listens at the address, so another protocol version will not help. */
const NOTHING_LISTENING = /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND/;
const KEY_FAILURE = /hmac\s*mismatch|decrypt|decipher|invalid key|wrong key|bad decrypt|padding/i;

/**
 * @typedef {import('events').EventEmitter & {
 *   connect(): Promise<unknown>,
 *   disconnect(): void,
 *   isConnected(): boolean,
 *   get(options?: Record<string, unknown>): Promise<unknown>,
 *   set(options: Record<string, unknown>): Promise<unknown>,
 *   client?: { destroy?: () => void },
 * }} TuyaClient
 */

/**
 * @typedef {{ deviceId: string, host: string, localKey: string }} SessionConfig
 */

/**
 * The error's code and message on one line, to match against.
 * @param {unknown} error
 * @returns {string}
 */
function errorText(error) {
  const message = error instanceof Error ? error.message : String(error || '');
  const code = String(error?.code || '');
  return code ? `${code} ${message}` : message;
}

/**
 * Wrong key and wrong protocol version often look the same. Typed errors pass through.
 * @param {unknown} error
 * @returns {InvalidLocalKeyError | DeviceUnreachableError}
 */
function classify(error) {
  if (error instanceof InvalidLocalKeyError || error instanceof DeviceUnreachableError) return error;
  return KEY_FAILURE.test(errorText(error))
    ? new InvalidLocalKeyError('The device did not accept the local key', error)
    : new DeviceUnreachableError('Cannot connect to the device', error);
}

/**
 * @param {unknown} data
 * @returns {Record<string, unknown> | null}
 */
function dpsFromPayload(data) {
  const dps = data && typeof data === 'object' ? /** @type {{ dps?: unknown }} */ (data).dps : null;
  return dps && typeof dps === 'object' ? /** @type {Record<string, unknown>} */ (dps) : null;
}

/**
 * tuyapi's disconnect() returns without touching the socket until the
 * handshake has finished. Destroy the client first so a timeout cannot leak it.
 * @param {TuyaClient | null | undefined} device
 */
function forceDisconnect(device) {
  if (!device) return;
  const { client } = device;
  if (client && typeof client.destroy === 'function') {
    try {
      client.destroy();
    } catch (_) {
      // ignore
    }
  }
  try {
    device.disconnect();
  } catch (_) {
    // ignore
  }
}

/**
 * One purifier connection.
 */
class BirdieTuyaSession {
  /**
   * @param {SessionConfig} config
   * @param {{
   *   onStatus?: (dps: Record<string, unknown>) => void,
   *   onAvailability?: (available: boolean, error: Error | null) => void,
   *   timings?: Partial<typeof DEFAULT_TIMINGS>,
   *   versionHint?: string | null,
   *   createDevice?: (options: Record<string, unknown>) => TuyaClient,
   *   setTimeout?: typeof setTimeout,
   *   clearTimeout?: typeof clearTimeout,
   *   translate?: (key: string) => string,
   * }} [options]
   */
  constructor(config, options = {}) {
    const timings = options.timings || {};
    this._config = config;
    /** Set when the details cannot work; the session then stays down without retrying. */
    this._configError = config.deviceId && config.host && config.localKey.length === LOCAL_KEY_LENGTH
      ? null
      : new DeviceUnreachableError('Missing or invalid connection details');
    this._translate = options.translate || null;
    this._onStatus = options.onStatus || null;
    this._onAvailability = options.onAvailability || null;
    this._timings = {
      connectTimeoutMs: timings.connectTimeoutMs ?? DEFAULT_TIMINGS.connectTimeoutMs,
      statusIntervalMs: timings.statusIntervalMs ?? DEFAULT_TIMINGS.statusIntervalMs,
      refreshAfterCommandMs: timings.refreshAfterCommandMs ?? DEFAULT_TIMINGS.refreshAfterCommandMs,
      retryAfterDropMs: timings.retryAfterDropMs ?? DEFAULT_TIMINGS.retryAfterDropMs,
      reconnectMinMs: timings.reconnectMinMs ?? DEFAULT_TIMINGS.reconnectMinMs,
      reconnectMaxMs: timings.reconnectMaxMs ?? DEFAULT_TIMINGS.reconnectMaxMs,
    };
    this._versionHint = options.versionHint || null;
    this._createDevice = options.createDevice || ((deviceOptions) => new TuyaDevice(deviceOptions));
    this._setTimeout = options.setTimeout || setTimeout;
    this._clearTimeout = options.clearTimeout || clearTimeout;

    /** @type {TuyaClient | null} */
    this._device = null;
    /** @type {TuyaClient | null} */
    this._opening = null;
    /** @type {string | null} */
    this._version = null;
    /** Every DP reported so far; pushes only carry the ones that changed. */
    /** @type {Record<string, unknown>} */
    this._dps = {};
    this._closed = false;
    this._running = false;
    this._available = false;
    this._connecting = false;
    this._reconnectAttempt = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._reconnectTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._statusTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._refreshTimer = null;
    /** @type {Promise<void>} */
    this._queue = Promise.resolve();

    this._onData = this._onData.bind(this);
    this._onDisconnected = this._onDisconnected.bind(this);
    this._onDeviceError = this._onDeviceError.bind(this);
  }

  /** @returns {string | null} */
  get protocolVersion() {
    return this._version;
  }

  /**
   * Connect and read the full status once. Does not start reconnect.
   * @returns {Promise<void>}
   */
  async connect() {
    try {
      const dps = await this._open();
      if (this._closed) throw new DeviceUnreachableError('The device connection is closed');
      this._handleConnected(dps);
    } catch (error) {
      throw this._localize(error);
    }
  }

  /**
   * Keep reconnecting after the socket drops.
   */
  start() {
    if (this._closed || this._running) return;
    this._running = true;
    if (this._available) this._armStatusTimer();
    else if (!this._connecting) this._scheduleReconnect(0);
  }

  /**
   * Stop reconnect, close the socket, and unblock queued commands.
   * No callback runs after this, so the owner needs no stale-session check.
   * @returns {Promise<void>}
   */
  async close() {
    if (this._closed) return;
    this._closed = true;
    this._running = false;
    this._available = false;
    this._onStatus = null;
    this._onAvailability = null;
    this._clearTimer('_reconnectTimer');
    this._drop();
    await this._enqueue(async () => undefined).catch(() => undefined);
  }

  /**
   * Read the full status now.
   * @returns {Promise<void>}
   */
  refresh() {
    return this._withDevice(async (device) => {
      const dps = dpsFromPayload(await this._withTimeout(device.get({ schema: true }), device));
      if (!dps) throw new DeviceUnreachableError('Status request returned no data points');
      this._handleDps(dps, true);
    });
  }

  /**
   * Send DP values. The call finishes when the packet is handed to the socket.
   * tuyapi's control acknowledgement does not resolve `set()`, and waiting for
   * the later status packet would drop a purifier that is slow to report.
   * The next push, or the refresh armed below, is the authoritative state.
   * @param {Record<string, unknown>} dps
   * @returns {Promise<void>}
   */
  setDps(dps) {
    return this._withDevice(async (device) => {
      await device.set({ multiple: true, data: dps, shouldWaitForResponse: false });
      this._armRefreshAfterCommand();
    });
  }

  /**
   * The error the owner sees: translated text, same type, original as the cause.
   * Without a translate option, errors pass through unchanged.
   * @param {unknown} error
   * @returns {unknown}
   * @private
   */
  _localize(error) {
    if (!this._translate) return error;
    if (error instanceof InvalidLocalKeyError) {
      return new InvalidLocalKeyError(this._translate('errors.invalid_local_key'), error);
    }
    if (error instanceof DeviceUnreachableError) {
      return new DeviceUnreachableError(this._translate('errors.cannot_connect'), error);
    }
    return error;
  }

  /**
   * @param {() => Promise<unknown>} work
   * @returns {Promise<any>}
   */
  _enqueue(work) {
    const runNext = () => {
      if (this._closed) throw new DeviceUnreachableError('The device connection is closed');
      return work();
    };
    const run = this._queue.then(runNext, runNext);
    this._queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Run one read or write on the live socket. Failures drop the connection.
   * @template T
   * @param {(device: TuyaClient) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  _withDevice(fn) {
    return this._enqueue(async () => {
      const device = this._device;
      if (!device || !this._available) throw new DeviceUnreachableError('The device is not connected');
      try {
        return await fn(device);
      } catch (error) {
        this._lose(error);
        throw classify(error);
      }
    }).catch((error) => {
      throw this._localize(error);
    });
  }

  /**
   * The version that last worked, then the hint, then the usual order.
   * @returns {string[]}
   */
  _versionsToTry() {
    const preferred = [this._version, this._versionHint].filter((version) => PROTOCOL_VERSIONS.includes(version));
    return [...new Set([...preferred, ...PROTOCOL_VERSIONS])];
  }

  /**
   * @returns {Promise<Record<string, unknown>>}
   */
  async _open() {
    this._ensureOpen();
    if (this._configError) throw this._configError;
    if (this._connecting) throw new DeviceUnreachableError('A connection attempt is already in progress');
    this._connecting = true;
    this._drop();
    /** @type {Error | null} */
    let keyError = null;
    /** @type {Error | null} */
    let lastError = null;

    try {
      for (const version of this._versionsToTry()) {
        try {
          const dps = await this._openWithVersion(version);
          this._version = version;
          return dps;
        } catch (error) {
          this._ensureOpen();
          lastError = classify(error);
          if (lastError instanceof InvalidLocalKeyError) keyError = keyError || lastError;
          if (NOTHING_LISTENING.test(errorText(error))) throw lastError;
        }
      }
    } finally {
      this._connecting = false;
    }

    throw keyError || lastError;
  }

  /**
   * @param {string} version
   * @returns {Promise<Record<string, unknown>>}
   */
  async _openWithVersion(version) {
    const device = this._createDevice({
      id: this._config.deviceId,
      ip: this._config.host,
      key: this._config.localKey,
      version,
      port: DEFAULT_PORT,
      issueGetOnConnect: false,
      issueRefreshOnConnect: false,
      issueRefreshOnPing: false,
    });
    this._opening = device;
    this._listen(device, true);

    try {
      await this._withTimeout(device.connect(), device);
      this._ensureOpen();
      const dps = dpsFromPayload(await this._withTimeout(device.get({ schema: true }), device));
      this._ensureOpen();
      if (!dps || !device.isConnected()) {
        throw new DeviceUnreachableError(`No valid answer from the device (protocol ${version})`);
      }
      this._device = device;
      this._opening = null;
      return dps;
    } catch (error) {
      this._discard(device);
      throw error;
    }
  }

  _ensureOpen() {
    if (this._closed) throw new DeviceUnreachableError('The device connection is closed');
  }

  /**
   * @param {Promise<unknown>} promise
   * @param {TuyaClient | null} [device]
   * @returns {Promise<unknown>}
   */
  _withTimeout(promise, device = null) {
    const timeoutMs = this._timings.connectTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = this._setTimeout(() => {
        forceDisconnect(device);
        reject(new DeviceUnreachableError('connection timed out'));
      }, timeoutMs);
      Promise.resolve(promise).then(
        (value) => {
          this._clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          this._clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  /**
   * @param {Record<string, unknown>} dps
   */
  _handleConnected(dps) {
    this._reconnectAttempt = 0;
    this._available = true;
    if (this._onAvailability) this._onAvailability(true, null);
    this._handleDps(dps, true);
    if (this._running) this._armStatusTimer();
  }

  /**
   * @param {Record<string, unknown>} dps
   * @param {boolean} full
   */
  _handleDps(dps, full) {
    let changed = false;
    for (const [key, value] of Object.entries(dps)) {
      if (this._dps[key] !== value) changed = true;
      this._dps[key] = value;
    }
    if (full) this._clearTimer('_refreshTimer');
    if ((changed || full) && this._onStatus) this._onStatus(this._dps);
  }

  /**
   * @param {unknown} data
   */
  _onData(data) {
    const dps = dpsFromPayload(data);
    if (dps) this._handleDps(dps, false);
  }

  /**
   * Transport events during a version probe belong to `_open`, which already
   * classifies the rejected handshake. Handling them here would start a second connection.
   * @param {unknown} error
   */
  _onDeviceError(error) {
    if (this._closed || this._connecting) return;
    this._lose(error);
  }

  _onDisconnected() {
    if (this._closed || this._connecting) return;
    this._lose(new DeviceUnreachableError('The device disconnected'));
  }

  /**
   * Drop a live socket, tell the owner, and reconnect when the loop is running.
   * A second event for the same drop finds no socket and does nothing.
   * @param {unknown} error
   */
  _lose(error) {
    if (this._closed || !this._live()) return;
    this._drop();
    this._fail(classify(error), this._timings.retryAfterDropMs);
  }

  /**
   * Every failure is reported, so the owner can count repeated key rejections.
   * @param {Error} error
   * @param {number | null} retryDelayMs Null keeps the session down.
   */
  _fail(error, retryDelayMs) {
    this._available = false;
    if (this._onAvailability) this._onAvailability(false, /** @type {Error} */ (this._localize(error)));
    if (retryDelayMs != null) this._scheduleReconnect(retryDelayMs);
  }

  /**
   * @returns {boolean}
   */
  _live() {
    return this._available || Boolean(this._device) || Boolean(this._opening);
  }

  /**
   * @returns {number}
   */
  _backoff() {
    const attempt = this._reconnectAttempt;
    this._reconnectAttempt += 1;
    return Math.min(
      this._timings.reconnectMinMs * (2 ** attempt),
      this._timings.reconnectMaxMs,
    );
  }

  /**
   * @param {number} delayMs
   */
  _scheduleReconnect(delayMs) {
    if (this._closed || !this._running) return;
    this._arm('_reconnectTimer', delayMs, () => {
      this._reconnect().catch(() => undefined);
    });
  }

  /**
   * @returns {Promise<void>}
   */
  async _reconnect() {
    if (this._closed || !this._running || this._available || this._connecting) return;
    try {
      const dps = await this._open();
      if (this._closed) return;
      this._handleConnected(dps);
    } catch (error) {
      if (this._closed) return;
      this._fail(classify(error), this._configError ? null : this._backoff());
    }
  }

  _armStatusTimer() {
    if (!this._running || this._closed || this._timings.statusIntervalMs <= 0) return;
    this._arm('_statusTimer', this._timings.statusIntervalMs, () => {
      this.refresh().catch(() => undefined).finally(() => {
        if (this._available && this._running && !this._closed) this._armStatusTimer();
      });
    });
  }

  /**
   * Read the status back once, in case the purifier accepts a command and does not push it.
   */
  _armRefreshAfterCommand() {
    if (this._timings.refreshAfterCommandMs <= 0) return;
    this._arm('_refreshTimer', this._timings.refreshAfterCommandMs, () => {
      this.refresh().catch(() => undefined);
    });
  }

  /**
   * `delayMs` of 0 means "now". Callers that use 0 as "off" check that themselves.
   * @param {'_reconnectTimer' | '_statusTimer' | '_refreshTimer'} slot
   * @param {number} delayMs
   * @param {() => void} fn
   */
  _arm(slot, delayMs, fn) {
    this._clearTimer(slot);
    if (this._closed) return;
    this[slot] = this._setTimeout(() => {
      this[slot] = null;
      fn();
    }, delayMs);
  }

  /**
   * @param {'_reconnectTimer' | '_statusTimer' | '_refreshTimer'} slot
   */
  _clearTimer(slot) {
    const timer = this[slot];
    if (!timer) return;
    this._clearTimeout(timer);
    this[slot] = null;
  }

  /**
   * @param {TuyaClient} device
   * @param {boolean} on
   */
  _listen(device, on) {
    const method = on ? 'on' : 'removeListener';
    device[method]('data', this._onData);
    device[method]('dp-refresh', this._onData);
    device[method]('disconnected', this._onDisconnected);
    device[method]('error', this._onDeviceError);
  }

  /**
   * @param {TuyaClient} device
   */
  _discard(device) {
    if (this._opening === device) this._opening = null;
    if (this._device === device) this._device = null;
    this._listen(device, false);
    forceDisconnect(device);
  }

  /**
   * Close the in-flight handshake and the live socket.
   */
  _drop() {
    this._clearTimer('_statusTimer');
    this._clearTimer('_refreshTimer');
    const opening = this._opening;
    const device = this._device;
    this._opening = null;
    this._device = null;
    if (opening) this._discard(opening);
    if (device && device !== opening) this._discard(device);
  }
}

module.exports = {
  BirdieTuyaSession,
};
