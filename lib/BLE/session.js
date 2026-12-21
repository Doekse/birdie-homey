'use strict';

const { SERVICES, CHARACTERISTICS } = require('./constants');
const { encodeCurrentTime } = require('./gatt');

/**
 * Persistent BLE connection to one Birdie Pro. This class owns find, connect,
 * GATT discovery, notifications, the clock sync, and reconnect with backoff.
 * It hands raw characteristic values to its owner and does not import Homey
 * or decode values, the same split as Tuya/session.js.
 */

const DEFAULT_TIMINGS = Object.freeze({
  /** Failed connect attempts wait this long, then double up to reconnectMaxMs. */
  reconnectMinMs: 5_000,
  reconnectMaxMs: 5 * 60 * 1000,
  /** A read on request must answer within this time. */
  readTimeoutMs: 20_000,
  /** A stream has ended when no packet comes for this long. */
  silenceMs: 5_000,
});

/** Failed connects in a row before the owner hears "unavailable". */
const FAILURES_BEFORE_UNAVAILABLE = 3;

const noop = () => {};

/**
 * Lowercases UUIDs so a service or characteristic lookup survives format differences.
 * @param {Array<{ uuid?: string }>} items
 * @returns {Record<string, any>}
 */
function mapByUuid(items) {
  const map = {};
  for (const item of items || []) {
    if (item?.uuid) map[item.uuid.toLowerCase()] = item;
  }
  return map;
}

class BirdieBLESession {

  /**
   * @param {string} peripheralUuid
   * @param {{
   *   ble: { find(uuid: string): Promise<{ connect(): Promise<any> }> },
   *   notify?: string[],
   *   read?: string[],
   *   onReport?: (uuid: string, buf: Buffer) => unknown,
   *   onConnected?: () => unknown,
   *   onAvailability?: (available: boolean, error: Error | null) => void,
   *   log?: (...args: unknown[]) => void,
   *   timings?: Partial<typeof DEFAULT_TIMINGS>,
   *   setTimeout?: typeof setTimeout,
   *   clearTimeout?: typeof clearTimeout,
   *   now?: () => number,
   *   translate?: (key: string) => string,
   * }} options
   */
  constructor(peripheralUuid, options) {
    this._peripheralUuid = peripheralUuid;
    this._ble = options.ble;
    this._notify = options.notify || [];
    this._read = options.read || [];
    this._onReport = options.onReport || noop;
    this._onConnected = options.onConnected || noop;
    this._onAvailability = options.onAvailability || noop;
    this._log = options.log || noop;
    const timings = options.timings || {};
    this._timings = {
      reconnectMinMs: timings.reconnectMinMs ?? DEFAULT_TIMINGS.reconnectMinMs,
      reconnectMaxMs: timings.reconnectMaxMs ?? DEFAULT_TIMINGS.reconnectMaxMs,
      readTimeoutMs: timings.readTimeoutMs ?? DEFAULT_TIMINGS.readTimeoutMs,
      silenceMs: timings.silenceMs ?? DEFAULT_TIMINGS.silenceMs,
    };
    this._setTimeout = options.setTimeout || setTimeout;
    this._clearTimeout = options.clearTimeout || clearTimeout;
    this._now = options.now || Date.now;
    this._translate = options.translate || null;

    this._peripheral = null;
    /** @type {Record<string, any>} */
    this._characteristics = {};
    this._subscribed = [];
    this._running = false;
    this._closed = false;
    /** @type {boolean | null} */
    this._available = null;
    this._reconnectTimer = null;
    this._reconnectAttempt = 0;
    this._failures = 0;
    this._queue = Promise.resolve();
  }

  /** @returns {boolean} */
  get connected() {
    return Boolean(this._peripheral);
  }

  /** @returns {boolean} */
  get closed() {
    return this._closed;
  }

  /**
   * Connect now and keep reconnecting until close.
   */
  start() {
    if (this._closed || this._running) return;
    this._running = true;
    this._connect().catch((error) => this._log('Connect failed', error));
  }

  /**
   * Stop reconnecting and release the peripheral. No callback runs after this.
   * @returns {Promise<void>}
   */
  async close() {
    if (this._closed) return;
    this._closed = true;
    this._running = false;
    this._onReport = noop;
    this._onConnected = noop;
    this._onAvailability = noop;
    this._clearReconnect();
    await this._drop();
  }

  /**
   * Reads one value now. Rejects when the Birdie is not connected or does not
   * answer in time, so a link that went quiet without a disconnect gives no value.
   * @param {string} uuid
   * @returns {Promise<Buffer>}
   */
  read(uuid) {
    return this._queued(async () => {
      const characteristic = this._characteristics[uuid];
      if (!this._peripheral || !characteristic) {
        throw new Error(`Birdie is not connected or has no characteristic ${uuid}`);
      }
      const ms = this._timings.readTimeoutMs;
      let timer;
      const timeout = new Promise((resolve, reject) => {
        timer = this._setTimeout(() => reject(new Error(`No answer within ${ms} ms`)), ms);
      });
      try {
        return await Promise.race([characteristic.read(), timeout]);
      } finally {
        this._clearTimeout(timer);
      }
    });
  }

  /**
   * @param {string} uuid
   * @param {Buffer} data
   * @returns {Promise<void>}
   */
  write(uuid, data) {
    return this._queued(async () => {
      try {
        const characteristic = this._characteristics[uuid];
        if (!this._peripheral || !characteristic) {
          throw new Error(`Birdie is not connected or has no characteristic ${uuid}`);
        }
        await characteristic.write(data);
      } catch (error) {
        throw this._localize(error);
      }
    });
  }

  /**
   * Subscribes to `notifyUuid`, writes `data` to `writeUuid`, and gives every
   * notification to `onPacket` until it returns true or none comes for the
   * silence time. Rejects when the Birdie is not connected, or drops out meanwhile.
   * @param {string} notifyUuid
   * @param {string} writeUuid
   * @param {Buffer} data
   * @param {(packet: Buffer) => boolean} onPacket
   * @returns {Promise<void>}
   */
  stream(notifyUuid, writeUuid, data, onPacket) {
    return this._queued(async () => {
      const notifier = this._characteristics[notifyUuid];
      const writer = this._characteristics[writeUuid];
      const peripheral = this._peripheral;
      if (!peripheral || !notifier || !writer) {
        throw new Error(`Birdie is not connected or has no characteristic ${notifier ? writeUuid : notifyUuid}`);
      }
      let end;
      let timer;
      let over = false;
      const ended = new Promise((resolve) => {
        end = resolve;
      });
      const wait = () => {
        this._clearTimeout(timer);
        timer = this._setTimeout(end, this._timings.silenceMs);
      };
      try {
        await notifier.subscribeToNotifications((packet) => {
          if (over) return;
          if (onPacket(packet)) end();
          else wait();
        });
        wait();
        await writer.write(data);
        await ended;
        if (this._peripheral !== peripheral) throw new Error('Birdie disconnected during the stream');
      } finally {
        over = true;
        this._clearTimeout(timer);
        await notifier.unsubscribeFromNotifications().catch(noop);
      }
    });
  }

  /**
   * Runs a request after the ones before it: the BLE stack handles one request
   * per connection, and the data log read keeps it busy for minutes.
   * @param {() => Promise<any>} request
   * @returns {Promise<any>}
   * @private
   */
  _queued(request) {
    const result = this._queue.then(request);
    this._queue = result.catch(noop);
    return result;
  }

  /**
   * One connect → discover → subscribe → read pass. Failures schedule the next try,
   * and the owner only hears "unavailable" after several in a row.
   * @private
   */
  async _connect() {
    if (this._closed) return;
    try {
      this._log('Connecting to peripheral', this._peripheralUuid);
      const advertisement = await this._ble.find(this._peripheralUuid);
      const peripheral = await advertisement.connect();
      if (this._closed) {
        await peripheral.disconnect().catch(noop);
        return;
      }
      this._peripheral = peripheral;
      peripheral.once('disconnect', () => this._onDisconnect(peripheral));

      this._characteristics = await this._discover(peripheral);
      await this._subscribe();
      // Behind any request already waiting: one request per connection
      await this._queued(async () => {
        await this._syncClock();
        await this._readAll();
      });

      this._reconnectAttempt = 0;
      this._failures = 0;
      this._setAvailable(true, null);
      this._onConnected();
    } catch (error) {
      if (this._closed) return;
      this._log('Connection failed', error);
      await this._drop();
      this._failures += 1;
      if (this._failures >= FAILURES_BEFORE_UNAVAILABLE) {
        this._setAvailable(false, error);
      } else {
        this._log(`Connect failed (${this._failures}/${FAILURES_BEFORE_UNAVAILABLE}), still available while retrying`);
      }
      this._scheduleReconnect();
    }
  }

  /**
   * @param {any} peripheral
   * @returns {Promise<Record<string, any>>} Every characteristic of the known services, by UUID.
   * @private
   */
  async _discover(peripheral) {
    const services = mapByUuid(await peripheral.discoverServices());
    const characteristics = {};
    for (const serviceId of Object.values(SERVICES)) {
      if (services[serviceId]) {
        Object.assign(characteristics, mapByUuid(await services[serviceId].discoverCharacteristics()));
      }
    }
    return characteristics;
  }

  /** @private */
  async _subscribe() {
    for (const uuid of this._notify) {
      const characteristic = this._characteristics[uuid];
      if (!characteristic) continue;
      await characteristic.subscribeToNotifications((buf) => this._report(uuid, buf));
      this._subscribed.push(characteristic);
    }
  }

  /**
   * Sets the device clock to the current Unix time, per the Birdie Pro BLE spec (§5.1).
   * @private
   */
  async _syncClock() {
    const characteristic = this._characteristics[CHARACTERISTICS.CURRENT_TIME];
    if (characteristic) await characteristic.write(encodeCurrentTime(Math.floor(this._now() / 1000)));
  }

  /**
   * Reads every value once, through the same callback as notifications.
   * A failed read is logged and does not fail the connection.
   * @private
   */
  async _readAll() {
    await Promise.all(this._read.map(async (uuid) => {
      const characteristic = this._characteristics[uuid];
      if (!characteristic) return;
      try {
        this._report(uuid, await characteristic.read());
      } catch (error) {
        this._log(`Initial read of ${uuid} failed`, error);
      }
    }));
  }

  /**
   * @param {string} uuid
   * @param {Buffer} buf
   * @private
   */
  _report(uuid, buf) {
    Promise.resolve()
      .then(() => this._onReport(uuid, buf))
      .catch((error) => this._log(`Report handler failed for ${uuid}`, error));
  }

  /**
   * @param {any} peripheral
   * @private
   */
  _onDisconnect(peripheral) {
    if (this._closed || this._peripheral !== peripheral) return;
    this._log('Peripheral disconnected');
    this._drop().catch(noop);
    this._scheduleReconnect();
  }

  /**
   * @param {boolean} available
   * @param {Error | null} error
   * @private
   */
  _setAvailable(available, error) {
    if (this._available === available) return;
    this._available = available;
    this._onAvailability(available, error && this._localize(error));
  }

  /**
   * The error the owner sees: translated text with the original as the cause.
   * Without a translate option, errors pass through unchanged.
   * @param {Error} error
   * @returns {Error}
   * @private
   */
  _localize(error) {
    if (!this._translate) return error;
    const localized = new Error(this._translate('errors.birdie_pro_connect_failed'));
    localized.cause = error;
    return localized;
  }

  /** @private */
  _scheduleReconnect() {
    if (this._closed || !this._running) return;
    this._clearReconnect();
    const delay = Math.min(
      this._timings.reconnectMinMs * 2 ** this._reconnectAttempt,
      this._timings.reconnectMaxMs,
    );
    this._reconnectAttempt += 1;
    this._log(`Scheduling reconnect in ${delay}ms (attempt ${this._reconnectAttempt})`);
    this._reconnectTimer = this._setTimeout(() => {
      this._reconnectTimer = null;
      this._connect().catch((error) => this._log('Reconnect failed', error));
    }, delay);
  }

  /** @private */
  _clearReconnect() {
    if (!this._reconnectTimer) return;
    this._clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
  }

  /**
   * Drops subscriptions and the peripheral. Safe when it already disconnected.
   * @private
   */
  async _drop() {
    const peripheral = this._peripheral;
    const subscribed = this._subscribed;
    this._peripheral = null;
    this._characteristics = {};
    this._subscribed = [];
    await Promise.all(subscribed.map((characteristic) => (
      characteristic.unsubscribeFromNotifications().catch(noop)
    )));
    if (peripheral) await peripheral.disconnect().catch(noop);
  }

}

module.exports = {
  DEFAULT_TIMINGS,
  FAILURES_BEFORE_UNAVAILABLE,
  BirdieBLESession,
};
