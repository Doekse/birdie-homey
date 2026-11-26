'use strict';

const TuyaDevice = require('tuyapi');

const {
  DEFAULT_PORT,
  PROTOCOL_AUTO,
  PROTOCOL_VERSIONS,
  AUTO_PROTOCOL_ORDER,
  LOCAL_KEY_LENGTH,
} = require('./constants');

/**
 * Persistent LAN session for one Podium. tuyapi owns encryption and the
 * 10s heartbeat. This class owns connect, reconnect, a serial command queue,
 * and cleanup. It does not import Homey or decode data points.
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

/** @type {ReadonlySet<string>} */
const NOTHING_LISTENING = Object.freeze(new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
]));

const KEY_FAILURE = /hmac\s*mismatch|decrypt|decipher|invalid key|wrong key|bad decrypt|padding/i;
const UNREACHABLE = /timed?\s*out|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|socket closed|not connected|Cannot connect/i;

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
 * @typedef {{
 *   deviceId: string,
 *   host: string,
 *   localKey: string,
 *   protocolVersion: string,
 *   port: number,
 * }} SessionConfig
 */

/**
 * @param {string} name
 * @param {string} message
 * @param {unknown} [cause]
 * @returns {Error}
 */
function sessionError(name, message, cause) {
  const error = new Error(message);
  error.name = name;
  if (cause !== undefined) {
    error.cause = cause;
  }
  return error;
}

/**
 * @param {string} message
 * @param {unknown} [cause]
 * @returns {Error}
 */
function unreachableError(message, cause) {
  return sessionError('DeviceUnreachableError', message, cause);
}

/**
 * @param {string} message
 * @param {unknown} [cause]
 * @returns {Error}
 */
function invalidKeyError(message, cause) {
  return sessionError('InvalidLocalKeyError', message, cause);
}

/**
 * @param {unknown} error
 * @param {string} name
 * @returns {boolean}
 */
function isNamed(error, name) {
  return Boolean(error && typeof error === 'object' && error.name === name);
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isInvalidKeyError(error) {
  return isNamed(error, 'InvalidLocalKeyError');
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isUnreachableError(error) {
  return isNamed(error, 'DeviceUnreachableError');
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorText(error) {
  const message = error instanceof Error ? error.message : String(error || '');
  const code = error && typeof error === 'object' && 'code' in error
    ? String(/** @type {{ code?: unknown }} */ (error).code || '')
    : '';
  return code ? `${code} ${message}` : message;
}

/**
 * A refused address will fail every protocol the same way, so probing can stop.
 * @param {unknown} error
 * @returns {boolean}
 */
function nothingListening(error) {
  const code = error && typeof error === 'object' && 'code' in error
    ? String(/** @type {{ code?: unknown }} */ (error).code || '')
    : '';
  if (NOTHING_LISTENING.has(code)) return true;
  return /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND/.test(errorText(error));
}

/**
 * Wrong key and wrong protocol version often look the same. Typed errors pass through.
 * @param {unknown} error
 * @param {string} fallback
 * @returns {Error}
 */
function classify(error, fallback) {
  if (isInvalidKeyError(error) || isUnreachableError(error)) {
    return /** @type {Error} */ (error);
  }
  const text = errorText(error);
  if (KEY_FAILURE.test(text)) {
    return invalidKeyError('The device did not accept the local key', error);
  }
  if (UNREACHABLE.test(text)) {
    return unreachableError('Cannot connect to the device', error);
  }
  return unreachableError(fallback, error);
}

/**
 * @param {Record<string, unknown>} fields
 * @returns {SessionConfig}
 */
function normalizeConfig(fields) {
  const deviceId = typeof fields.deviceId === 'string' ? fields.deviceId.trim() : '';
  const host = typeof fields.host === 'string' ? fields.host.trim() : '';
  const localKey = typeof fields.localKey === 'string' ? fields.localKey : '';
  const protocolVersion = typeof fields.protocolVersion === 'string' && fields.protocolVersion
    ? fields.protocolVersion
    : PROTOCOL_AUTO;
  const port = typeof fields.port === 'number' && Number.isInteger(fields.port) && fields.port > 0
    ? fields.port
    : DEFAULT_PORT;

  if (!deviceId || !host) {
    throw new TypeError('deviceId and host are required');
  }
  if (localKey.length !== LOCAL_KEY_LENGTH) {
    throw new TypeError(`localKey must be ${LOCAL_KEY_LENGTH} characters`);
  }
  if (protocolVersion !== PROTOCOL_AUTO && !PROTOCOL_VERSIONS.includes(protocolVersion)) {
    throw new TypeError(`Unsupported protocol version ${protocolVersion}`);
  }

  return {
    deviceId,
    host,
    localKey,
    protocolVersion,
    port,
  };
}

/**
 * @param {Record<string, unknown>} raw
 * @returns {Record<string, unknown>}
 */
function copyDps(raw) {
  /** @type {Record<string, unknown>} */
  const dps = {};
  for (const [key, value] of Object.entries(raw)) {
    dps[String(key)] = value;
  }
  return dps;
}

/**
 * @param {unknown} data
 * @returns {Record<string, unknown> | null}
 */
function dpsFromPayload(data) {
  if (!data || typeof data !== 'object') return null;
  const raw = /** @type {{ dps?: unknown }} */ (data).dps;
  if (!raw || typeof raw !== 'object') return null;
  return copyDps(/** @type {Record<string, unknown>} */ (raw));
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
   *   onError?: (error: Error) => void,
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
    /** @type {SessionConfig | null} */
    this._config = null;
    /** Set while the details cannot work; the session then stays down without retrying. */
    /** @type {Error | null} */
    this._configError = null;
    this._applyConfig(config);
    this._translate = options.translate || null;
    this._onStatus = options.onStatus || null;
    this._onAvailability = options.onAvailability || null;
    this._onError = options.onError || null;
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
    /** @type {Record<string, unknown>} */
    this._dps = {};
    this._closed = false;
    this._running = false;
    /** Null until the first connect or failure, so the owner hears the first "down". */
    /** @type {boolean | null} */
    this._available = null;
    this._connecting = false;
    /** Bumped on close and reconfigure so an in-flight open cannot win. */
    this._epoch = 0;
    /** @type {Error | null} */
    this.lastError = null;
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

  /** @returns {Readonly<SessionConfig> | null} Null while the details cannot work. */
  get config() {
    return this._config;
  }

  /** @returns {string | null} */
  get protocolVersion() {
    return this._version;
  }

  /** @returns {boolean} */
  get closed() {
    return this._closed;
  }

  /** @returns {boolean} */
  get available() {
    return this._available === true;
  }

  /** @returns {Record<string, unknown>} */
  get dps() {
    return copyDps(this._dps);
  }

  /**
   * Connect and read the full status once. Does not start reconnect.
   * @returns {Promise<Record<string, unknown>>}
   */
  async connect() {
    try {
      const dps = await this._open();
      if (this._closed) {
        this._drop();
        throw unreachableError('The device connection is closed');
      }
      this._handleConnected(dps);
      return this.dps;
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
    this._epoch += 1;
    this._onStatus = null;
    this._onAvailability = null;
    this._onError = null;
    this._clearTimer('_reconnectTimer');
    this._drop();
    this._available = false;
    await this._enqueue(async () => undefined).catch(() => undefined);
  }

  /**
   * Read the full status now.
   * @returns {Promise<Record<string, unknown>>}
   */
  refresh() {
    return this._withDevice('Status request failed', async (device) => {
      const payload = await this._withTimeout(device.get({ schema: true }), device);
      const dps = dpsFromPayload(payload);
      if (!dps) throw unreachableError('Status request returned no data points');
      this._handleDps(dps, true);
      return this.dps;
    }).catch((error) => {
      throw this._localize(error);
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
  async setDps(dps) {
    if (!dps || Object.keys(dps).length === 0) return;
    const payload = copyDps(dps);
    await this._withDevice('Sending the command failed', async (device) => {
      await device.set({
        multiple: true,
        data: payload,
        shouldWaitForResponse: false,
      });
      this._armRefreshAfterCommand();
    }).catch((error) => {
      throw this._localize(error);
    });
  }

  /**
   * Use a new address, key, or version. Reconnects when the session is running.
   * Details that cannot work keep the session down until the next reconfigure.
   * @param {{
   *   host?: string,
   *   localKey?: string,
   *   protocolVersion?: string,
   *   port?: number,
   * }} [changes]
   * @returns {Promise<void>}
   */
  async reconfigure(changes = {}) {
    if (this._closed) throw this._localize(unreachableError('The device connection is closed'));
    const previous = this._config;
    const fields = {};
    for (const key of ['deviceId', 'host', 'localKey', 'protocolVersion', 'port']) {
      fields[key] = changes[key] !== undefined && key !== 'deviceId' ? changes[key] : this._fields[key];
    }
    this._applyConfig(fields);
    const next = this._config;
    const same = previous && next
      && next.host === previous.host
      && next.localKey === previous.localKey
      && next.protocolVersion === previous.protocolVersion
      && next.port === previous.port;
    if (same) return;

    this._epoch += 1;
    this._reconnectAttempt = 0;
    this._drop();
    if (this._configError) {
      this._fail(this._configError, null);
      return;
    }
    if (this._available) {
      this._setAvailable(false, unreachableError('Reconnecting with new settings'));
    }
    if (this._running) this._scheduleReconnect(0);
  }

  /**
   * Keeps the raw fields so a later reconfigure can fix one of them.
   * @param {Record<string, unknown>} fields
   * @private
   */
  _applyConfig(fields) {
    this._fields = fields;
    try {
      this._config = normalizeConfig(fields);
      this._configError = null;
    } catch (error) {
      this._config = null;
      this._configError = unreachableError('Missing or invalid connection details', error);
    }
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
    if (isInvalidKeyError(error)) {
      return invalidKeyError(this._translate('errors.invalid_local_key'), error);
    }
    if (isUnreachableError(error)) {
      return unreachableError(this._translate('errors.cannot_connect'), error);
    }
    return error;
  }

  /**
   * @param {() => Promise<unknown>} work
   * @returns {Promise<any>}
   */
  _enqueue(work) {
    const epoch = this._epoch;
    const runNext = () => {
      if (this._closed) throw unreachableError('The device connection is closed');
      // reconfigure abandoned this attempt; the session itself is still open.
      if (epoch !== this._epoch) throw unreachableError('The device is not connected');
      return work();
    };
    const run = this._queue.then(runNext, runNext);
    this._queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Run one read or write on the live socket. Failures drop the connection.
   * @template T
   * @param {string} fallback
   * @param {(device: TuyaClient) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  _withDevice(fallback, fn) {
    return this._enqueue(async () => {
      const device = this._device;
      if (this._closed || !device || !this._available) {
        throw unreachableError(this._closed
          ? 'The device connection is closed'
          : 'The device is not connected');
      }
      try {
        return await fn(device);
      } catch (error) {
        await this._lose(error);
        throw classify(error, fallback);
      }
    });
  }

  /**
   * @returns {string[]}
   */
  _versionsToTry() {
    if (this._config.protocolVersion !== PROTOCOL_AUTO) {
      return [this._config.protocolVersion];
    }
    const order = AUTO_PROTOCOL_ORDER.slice();
    for (const preferred of [this._versionHint, this._version]) {
      if (!preferred || !PROTOCOL_VERSIONS.includes(preferred)) continue;
      const index = order.indexOf(preferred);
      if (index !== -1) order.splice(index, 1);
      order.unshift(preferred);
    }
    return order;
  }

  /**
   * @returns {Promise<Record<string, unknown>>}
   */
  async _open() {
    if (this._closed) throw unreachableError('The device connection is closed');
    if (this._configError) throw this._configError;
    if (this._connecting) throw unreachableError('A connection attempt is already in progress');
    this._connecting = true;
    this._drop();
    const epoch = this._epoch;
    /** @type {Error | null} */
    let keyError = null;
    /** @type {Error | null} */
    let lastError = null;

    try {
      for (const version of this._versionsToTry()) {
        this._ensureCurrent(epoch);
        try {
          const dps = await this._openWithVersion(version, epoch);
          this._ensureCurrent(epoch);
          this._version = version;
          return dps;
        } catch (error) {
          if (this._closed || epoch !== this._epoch) {
            this._drop();
            throw classify(error, 'The device connection was cancelled');
          }
          const classified = classify(
            error,
            `No valid answer from the device (protocol ${version})`,
          );
          lastError = classified;
          if (isInvalidKeyError(classified) && !keyError) keyError = classified;
          if (nothingListening(error)) throw classified;
        }
      }
    } finally {
      this._connecting = false;
    }

    throw keyError || lastError || unreachableError('No protocol version to try');
  }

  /**
   * @param {string} version
   * @param {number} epoch
   * @returns {Promise<Record<string, unknown>>}
   */
  async _openWithVersion(version, epoch) {
    const device = this._createDevice({
      id: this._config.deviceId,
      ip: this._config.host,
      key: this._config.localKey,
      version,
      port: this._config.port,
      issueGetOnConnect: false,
      issueRefreshOnConnect: false,
      issueRefreshOnPing: false,
    });
    this._opening = device;
    this._listen(device, true);

    try {
      await this._withTimeout(device.connect(), device);
      this._ensureCurrent(epoch);
      const payload = await this._withTimeout(device.get({ schema: true }), device);
      this._ensureCurrent(epoch);
      const dps = dpsFromPayload(payload);
      if (!dps || !device.isConnected()) {
        throw unreachableError(`No valid answer from the device (protocol ${version})`);
      }
      this._device = device;
      this._opening = null;
      return dps;
    } catch (error) {
      this._discard(device);
      throw error;
    }
  }

  /**
   * @param {number} epoch
   */
  _ensureCurrent(epoch) {
    if (this._closed) throw unreachableError('The device connection is closed');
    if (epoch !== this._epoch) throw unreachableError('The device connection was cancelled');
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
        reject(unreachableError('connection timed out'));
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
    this.lastError = null;
    this._reconnectAttempt = 0;
    this._setAvailable(true, null);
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
      if (!Object.prototype.hasOwnProperty.call(this._dps, key) || this._dps[key] !== value) {
        changed = true;
      }
      this._dps[key] = value;
    }
    if (full) this._clearTimer('_refreshTimer');
    if ((changed || full) && this._onStatus) this._onStatus(this.dps);
  }

  /**
   * @param {boolean} available
   * @param {Error | null} error
   */
  _setAvailable(available, error) {
    if (available === this._available) return;
    this._available = available;
    if (!this._onAvailability) return;
    this._onAvailability(available, error && /** @type {Error} */ (this._localize(error)));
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
    this._lose(error).catch(() => undefined);
  }

  /**
   * @private
   */
  _onDisconnected() {
    if (this._closed || this._connecting) return;
    this._lose(unreachableError('The device disconnected')).catch(() => undefined);
  }

  /**
   * Drop a live socket, tell the owner, and reconnect when the loop is running.
   * A second event for the same drop finds no socket and does nothing.
   * @param {unknown} error
   * @returns {Promise<void>}
   */
  async _lose(error) {
    if (this._closed || !this._live()) return;
    this._drop();
    this._fail(classify(error, 'The device connection failed'), this._timings.retryAfterDropMs);
  }

  /**
   * @param {Error} error
   * @param {number | null} retryDelayMs Null keeps the session down.
   */
  _fail(error, retryDelayMs) {
    this.lastError = error;
    if (this._onError) this._onError(/** @type {Error} */ (this._localize(error)));
    this._setAvailable(false, error);
    if (retryDelayMs != null && this._running && !this._closed) {
      this._scheduleReconnect(retryDelayMs);
    }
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
      this._reconnect().catch((error) => {
        if (!this.lastError) this.lastError = classify(error, 'Reconnect failed');
      });
    });
  }

  /**
   * @returns {Promise<void>}
   */
  async _reconnect() {
    if (this._closed || !this._running || this._available || this._connecting) return;
    const epoch = this._epoch;
    try {
      const dps = await this._open();
      if (this._closed || epoch !== this._epoch) return;
      this._handleConnected(dps);
    } catch (error) {
      if (this._closed) return;
      if (epoch !== this._epoch) {
        // reconfigure's immediate retry may have fired while this attempt still
        // held `_connecting` and returned without trying, so retry here.
        if (!this._available && !this._configError && !this._reconnectTimer) {
          this._scheduleReconnect(0);
        }
        return;
      }
      this._drop();
      this._fail(classify(error, 'Reconnect failed'), this._configError ? null : this._backoff());
    }
  }

  /**
   * @private
   */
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
    if (!on && typeof device.removeListener !== 'function') return;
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
  DEFAULT_TIMINGS,
  BirdieTuyaSession,
  sessionError,
  unreachableError,
  invalidKeyError,
  isInvalidKeyError,
  isUnreachableError,
};
