'use strict';

const { LOCAL_KEY_LENGTH, MODEL_NAME } = require('./constants');
const { BirdieTuyaSession, isUnreachableError } = require('./session');
const { looksLikePodium } = require('./state');
const { addressesToSearch, findDevice } = require('./search');

const MANUAL_ID = 'manual';
/** Shorter than a normal connect, like ha-birdie's search attempts. */
const SEARCH_TIMINGS = Object.freeze({ connectTimeoutMs: 3_000 });

/**
 * The key for this attempt. An empty repair field uses the key already saved
 * on the device. Nothing is written back until the Podium accepts the connection.
 * @param {unknown} typed
 * @param {string} stored
 * @param {boolean} required
 * @returns {string}
 */
function resolveLocalKey(typed, stored, required) {
  const localKey = String(typed || '').trim();
  const saved = typeof stored === 'string' ? stored : '';
  if (!localKey) {
    if (required || !saved) {
      const error = new Error('Local key is required');
      error.code = 'local_key_required';
      throw error;
    }
    return saved;
  }
  if (localKey.length !== LOCAL_KEY_LENGTH) {
    const error = new Error('Local key length');
    error.code = 'local_key_length';
    throw error;
  }
  return localKey;
}

/**
 * One pair or repair wizard session. Discarded when the Homey session ends.
 */
class BirdieTuyaPairing {
  /**
   * @param {import('../BirdieTuyaDriver')} driver
   */
  constructor(driver) {
    this._driver = driver;
    /** @type {import('homey').PairSession | null} */
    this._session = null;
    /** @type {import('../BirdieTuyaDevice') | null} */
    this._device = null;

    /** @type {Record<string, unknown> | null} */
    this.selected = null;
    this._manual = false;
    /** @type {string | null} */
    this.deviceId = null;
    /** @type {string | null} */
    this.host = null;
    /** @type {string | null} */
    this.localKey = null;
    /** Version to try first: from the broadcast, or the one the device last used. */
    /** @type {string | null} */
    this.versionHint = null;
    /** Version the successful probe used. */
    /** @type {string | null} */
    this.protocolVersion = null;
    /** @type {Record<string, unknown> | null} */
    this.mappedDevice = null;
  }

  /**
   * Wire pair views: list → loading → details → create.
   * @param {import('homey').PairSession} session
   * @returns {Promise<void>}
   */
  async pair(session) {
    this._session = session;
    session.setHandler('list_devices', this._onListDevices.bind(this));
    session.setHandler('list_devices_selection', this._onListDevicesSelection.bind(this));
    session.setHandler('showView', this._onPairShowView.bind(this));
    session.setHandler('get_connection', this._pairConnectionValues.bind(this));
    session.setHandler('configure_manual', this._onPairConfigureManual.bind(this));
    session.setHandler('get_device', this._onGetDevice.bind(this));
  }

  /**
   * Wire repair views: maintenance hub, then address and an optional new key.
   * @param {import('homey').PairSession} session
   * @param {import('../BirdieTuyaDevice')} device
   * @returns {Promise<void>}
   */
  async repair(session, device) {
    this._session = session;
    this._device = device;
    const connection = device.getConnection();
    this.deviceId = connection.deviceId;
    this.host = connection.host;
    this.versionHint = device.getVersionHint();

    session.setHandler('get_connection', this._repairConnectionValues.bind(this));
    session.setHandler('showView', this._onRepairShowView.bind(this));
    session.setHandler('configure_manual', this._onRepairConfigureManual.bind(this));
  }

  /**
   * @param {string} key
   * @returns {string}
   */
  _t(key) {
    return this._driver.homey.__(key);
  }

  /**
   * @returns {import('homey').PairSession}
   */
  _requireSession() {
    if (!this._session) {
      throw new Error(this._t('errors.device_not_prepared'));
    }
    return this._session;
  }

  /**
   * @returns {import('../BirdieTuyaDevice')}
   */
  _requireDevice() {
    if (!this._device) throw new Error(this._t('errors.device_not_prepared'));
    return this._device;
  }

  /**
   * Short UDP listen, then list Podiums plus the manual row.
   * Protocol 3.3 Podiums only broadcast every few seconds and can miss the
   * scan window, so Podiums the driver's listener already heard are included.
   * @returns {Promise<Array<Record<string, unknown>>>}
   */
  async _onListDevices() {
    const discovery = this._driver.getDiscovery();
    // Without discovery the list still offers Podiums heard earlier and the manual row.
    const scanned = await discovery.scan().catch((error) => {
      this._driver.error('Podium discovery scan failed', error);
      return [];
    });
    /** @type {Map<string, import('./discovery').DiscoveredDevice>} */
    const byId = new Map();
    // Fresh scan results win over older cached ones for the same device.
    for (const device of [...discovery.podiumDevices(), ...scanned]) {
      byId.set(device.deviceId, device);
    }
    const found = [...byId.values()];
    const pairedIds = new Set(
      this._driver.getDevices().map((device) => String(device.getData().id || '')),
    );

    /** @type {Array<Record<string, unknown>>} */
    const devices = found
      .filter((device) => !pairedIds.has(device.deviceId))
      .map((device) => ({
        name: `${MODEL_NAME} (${device.host})`,
        data: { id: device.deviceId },
        store: {
          host: device.host,
          versionHint: device.protocolVersion,
        },
        capabilities: [],
      }));

    devices.push({
      name: this._t('pair.list.add_manually'),
      data: { id: MANUAL_ID },
      icon: '/icon-ip.svg',
      capabilities: [],
    });

    return devices;
  }

  /**
   * @param {Array<Record<string, unknown>>} devices
   * @returns {Promise<void>}
   */
  async _onListDevicesSelection(devices) {
    if (!devices || devices.length === 0) {
      throw new Error(this._t('errors.no_device_selected'));
    }

    this.selected = devices[0];
    this.mappedDevice = null;
    this.localKey = null;

    const selectedId = String(
      /** @type {{ data?: { id?: unknown } }} */ (this.selected).data?.id || '',
    );
    const store = /** @type {{ store?: Record<string, unknown> }} */ (this.selected).store || {};
    this._manual = selectedId === MANUAL_ID;

    if (this._manual) {
      this.deviceId = null;
      this.host = null;
      this.versionHint = null;
      return;
    }

    this.deviceId = selectedId;
    this.host = typeof store.host === 'string' ? store.host : null;
    this.versionHint = typeof store.versionHint === 'string' && store.versionHint
      ? store.versionHint
      : null;
  }

  /**
   * The key is required before the first connection, so loading always opens
   * the same form. A discovered Podium already fills in the id and address.
   * @param {string} viewId
   * @returns {Promise<void>}
   */
  async _onPairShowView(viewId) {
    const session = this._requireSession();
    if (viewId === 'configure_manual') {
      await session.emit('prefill', await this._pairConnectionValues());
      return;
    }
    if (viewId !== 'loading') return;
    if (this.selected == null) {
      throw new Error(this._t('errors.no_device_selected'));
    }
    await session.showView('configure_manual');
  }

  /**
   * @returns {Promise<{ device_id: string, host: string }>}
   */
  async _pairConnectionValues() {
    return {
      device_id: this.deviceId || '',
      host: this.host || '',
    };
  }

  /**
   * @param {{ device_id?: unknown, host?: unknown, local_key?: unknown }} data
   * @returns {Promise<string>}
   */
  async _onPairConfigureManual(data) {
    const attempt = this._attempt(data, true);
    return this._withConnectErrors(async () => {
      const { host, version } = await this._connect(attempt);
      this.deviceId = attempt.deviceId;
      this.host = host;
      this.localKey = attempt.localKey;
      this.protocolVersion = version;
      this.mappedDevice = this._mapPairPayload();
      return 'add_device';
    });
  }

  /**
   * @returns {Promise<Record<string, unknown>>}
   */
  async _onGetDevice() {
    if (this.mappedDevice == null) {
      throw new Error(this._t('errors.device_not_prepared'));
    }
    return this.mappedDevice;
  }

  /**
   * @param {string} viewId
   * @returns {Promise<void>}
   */
  async _onRepairShowView(viewId) {
    if (viewId !== 'configure_manual') return;
    await this._requireSession().emit('prefill', await this._repairConnectionValues());
  }

  /**
   * @returns {Promise<{ device_id: string, host: string }>}
   */
  async _repairConnectionValues() {
    const connection = this._requireDevice().getConnection();
    return {
      device_id: connection.deviceId,
      host: connection.host,
    };
  }

  /**
   * @param {{ device_id?: unknown, host?: unknown }} data
   * @returns {Promise<string | null>}
   */
  async _onRepairConfigureManual(data) {
    const attempt = this._attempt(data, false);
    const device = this._requireDevice();
    return this._withConnectErrors(async () => {
      const { host, version } = await this._connect(attempt);
      await device.setConnection({
        host,
        localKey: attempt.localKey,
        protocolVersion: version,
      });
      return null;
    });
  }

  /**
   * Form values for one connection try. The saved key is read from the device
   * when the field is empty, and this session is unchanged until the try works.
   * @param {{ device_id?: unknown, host?: unknown, local_key?: unknown }} data
   * @param {boolean} requireKey
   * @returns {{ deviceId: string, host: string, localKey: string, versionHint: string | null }}
   */
  _attempt(data, requireKey) {
    const { deviceId, host } = this._parseManualConnection(data, { requireDeviceId: requireKey });
    const saved = this._device ? this._device.getConnection() : null;
    let localKey;
    try {
      localKey = resolveLocalKey(data && data.local_key, saved ? saved.localKey : '', requireKey);
    } catch (error) {
      const code = error && error.code;
      if (code === 'local_key_length') throw new Error(this._t('errors.local_key_length'));
      throw new Error(this._t('errors.local_key_required'));
    }

    // A hint only belongs to the Podium it came from.
    const versionHint = requireKey && (this._manual || deviceId !== this.deviceId)
      ? null
      : this.versionHint;

    return {
      deviceId,
      host,
      localKey,
      versionHint,
    };
  }

  /**
   * Connect at the typed address. Without one, find the Podium by its id and
   * key: a broadcast heard earlier, then a short scan, then a network search.
   * @param {{ deviceId: string, host: string, localKey: string, versionHint: string | null }} attempt
   * @returns {Promise<{ host: string, version: string | null }>}
   */
  async _connect(attempt) {
    if (attempt.host) {
      const { version } = await this._probe(attempt);
      return { host: attempt.host, version };
    }

    const discovery = this._driver.getDiscovery();
    const heard = discovery.devices.get(attempt.deviceId)
      || (await discovery.scan().catch(() => []))
        .find((device) => device.deviceId === attempt.deviceId);
    if (heard) {
      try {
        const { version } = await this._probe({
          deviceId: attempt.deviceId,
          host: heard.host,
          localKey: attempt.localKey,
          versionHint: attempt.versionHint || heard.protocolVersion,
        });
        return { host: heard.host, version };
      } catch (error) {
        // A heard address can be stale, so search on. A rejected key is final.
        if (!isUnreachableError(error)) throw error;
        this._driver.log(`Podium not reachable at ${heard.host}, searching the network`);
      }
    }

    const found = await this._search(attempt);
    if (!found) throw new Error(this._t('errors.podium_not_found'));
    return found;
  }

  /**
   * Try the id and key on every address in Homey's /24 that accepts connections
   * on the device port. Only the right Podium completes the handshake.
   * @param {{ deviceId: string, localKey: string, versionHint: string | null }} attempt
   * @returns {Promise<{ host: string, version: string | null } | null>}
   */
  async _search(attempt) {
    const log = (...args) => this._driver.log(...args);
    const local = await this._driver.homey.cloud.getLocalAddress().catch(() => '');
    const addresses = addressesToSearch(String(local).split(':')[0]);
    if (addresses.length === 0) {
      log(`Network search skipped: no private IPv4 address (${local || 'none'})`);
      return null;
    }

    const found = await findDevice(addresses, async (host, signal) => {
      const { version } = await this._probe({
        deviceId: attempt.deviceId,
        host,
        localKey: attempt.localKey,
        versionHint: attempt.versionHint,
      }, { timings: SEARCH_TIMINGS, signal });
      return { host, version };
    }, { log });
    log(found ? `Network search found the Podium at ${found.host}` : 'Network search did not find the Podium');
    return found;
  }

  /**
   * Connect once with these values, require a Podium status report, then close.
   * The device accepts or rejects the id and key itself. The status report does
   * not repeat the id. The protocol version is detected, starting with the hint.
   * An abort signal closes the attempt early.
   * @param {{ deviceId: string, host: string, localKey: string, versionHint: string | null }} attempt
   * @param {{ timings?: { connectTimeoutMs?: number }, signal?: AbortSignal }} [options]
   * @returns {Promise<{ dps: Record<string, unknown>, version: string | null }>}
   */
  async _probe(attempt, options = {}) {
    const session = new BirdieTuyaSession({
      deviceId: attempt.deviceId,
      host: attempt.host,
      localKey: attempt.localKey,
    }, {
      versionHint: attempt.versionHint,
      translate: (key) => this._t(key),
      timings: options.timings,
    });
    const { signal } = options;
    const abort = () => {
      session.close().catch(() => undefined);
    };
    if (signal) signal.addEventListener('abort', abort, { once: true });

    try {
      const dps = await session.connect();
      if (!looksLikePodium(dps)) {
        throw new Error(this._t('errors.not_podium'));
      }
      return { dps, version: session.protocolVersion };
    } finally {
      if (signal) signal.removeEventListener('abort', abort);
      await session.close().catch(() => undefined);
    }
  }

  /**
   * @returns {Record<string, unknown>}
   */
  _mapPairPayload() {
    const {
      deviceId,
      host,
      localKey,
      protocolVersion,
    } = this;
    if (!deviceId || !host || !localKey) {
      throw new Error(this._t('errors.device_not_prepared'));
    }

    /** @type {Record<string, string>} */
    const store = { localKey };
    if (protocolVersion) store.protocolVersion = protocolVersion;

    return {
      name: MODEL_NAME,
      data: { id: deviceId },
      store,
      settings: {
        deviceId,
        host,
      },
    };
  }

  /**
   * An empty address is allowed: the Podium is then searched for.
   * @param {{ device_id?: unknown, host?: unknown }} data
   * @param {{ requireDeviceId: boolean }} options
   * @returns {{ deviceId: string, host: string }}
   */
  _parseManualConnection(data, options) {
    const host = String(data?.host || '').trim();

    const fromForm = String(data?.device_id || '').trim();
    const deviceId = options.requireDeviceId
      ? fromForm
      : (this.deviceId || fromForm);
    if (!deviceId) throw new Error(this._t('errors.device_id_required'));

    return { deviceId, host };
  }

  /**
   * Errors become the wizard alert as they are: the probe session already
   * translated its own. An unreachable Podium is also logged with its cause.
   * @template T
   * @param {() => Promise<T>} run
   * @returns {Promise<T>}
   */
  async _withConnectErrors(run) {
    try {
      return await run();
    } catch (error) {
      if (isUnreachableError(error)) {
        this._driver.error('Podium pair/repair connect failed', error);
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
  }
}

module.exports = {
  resolveLocalKey,
  BirdieTuyaPairing,
};
