'use strict';

const Homey = require('homey');

const { DPS, FAN_SPEED_MIN, MODE_MANUAL } = require('./Tuya/constants');
const { capabilityUpdates } = require('./Tuya/state');
const { BirdieTuyaSession } = require('./Tuya/session');
const { InvalidLocalKeyError } = require('./Tuya/errors');

/** Rejected-key streak after which Homey asks the user to repair. */
const KEY_FAILURES_BEFORE_REPAIR = 3;

/** Store key of the protocol version that last worked, tried first on the next connect. */
const DETECTED_VERSION_KEY = 'protocolVersion';

/**
 * Paired Podium: Homey capabilities, settings, availability, and one LAN session.
 * The session owns the socket and reconnect. This class maps that session onto Homey.
 */
module.exports = class BirdieTuyaDevice extends Homey.Device {

  async onInit() {
    this._keyFailures = 0;

    this.registerCapabilityListener('onoff', (value) => this.setPower(value));
    this.registerCapabilityListener('fan_speed', (value) => this.setFanSpeed(value));
    this.registerCapabilityListener('fan_mode', (value) => this.setFanMode(value));
    this.registerCapabilityListener('button.reset_filter', () => this.resetFilter());

    this._startSession();
  }

  /**
   * The local key stays in the store. The address is the settings label.
   * The protocol version is always detected, so it is not part of the connection.
   * @returns {{ deviceId: string, host: string, localKey: string }}
   */
  getConnection() {
    return {
      deviceId: String(this.getData().id || ''),
      host: String(this.getSetting('host') || '').trim(),
      localKey: String(this.getStoreValue('localKey') || '').trim(),
    };
  }

  /**
   * The protocol version that last worked, tried first on the next connect.
   * @returns {string | null}
   */
  getVersionHint() {
    return this.getStoreValue(DETECTED_VERSION_KEY) || null;
  }

  /**
   * Up resets the key-failure streak. Down shows the session's reason, and
   * after several rejected keys in a row asks for a repair.
   * @param {boolean} available
   * @param {Error | null} error
   * @returns {Promise<void>}
   */
  async onAvailability(available, error) {
    if (available) {
      this._keyFailures = 0;
      await this.setAvailable();
      await this._rememberVersion(this._session.protocolVersion);
      return;
    }

    if (error instanceof InvalidLocalKeyError) {
      this._keyFailures += 1;
      this.error(`Local key rejected (${this._keyFailures}/${KEY_FAILURES_BEFORE_REPAIR})`, error);
    } else {
      this._keyFailures = 0;
    }
    // The session already translated the reason; only the repair hint is ours.
    await this.setUnavailable(this._keyFailures >= KEY_FAILURES_BEFORE_REPAIR
      ? this.homey.__('errors.local_key_repair')
      : error.message);
  }

  /**
   * A status report from the purifier, with every DP reported so far.
   * @param {Record<string, unknown>} dps
   * @returns {Promise<void>}
   */
  async onPurifierState(dps) {
    const hardware = dps[DPS.HW_VERSION];
    for (const [capabilityId, value] of Object.entries(capabilityUpdates(dps))) {
      await this.setCapabilityValue(capabilityId, value);
    }
    if (typeof hardware === 'string' && hardware && this.getSetting('deviceHwVersion') !== hardware) {
      await this.setSettings({ deviceHwVersion: hardware });
    }
  }

  /**
   * @param {boolean} on
   * @returns {Promise<void>}
   */
  async setPower(on) {
    await this._session.setDps({ [DPS.SWITCH]: Boolean(on) });
  }

  /**
   * Setting a speed while off also turns the purifier on.
   * @param {number} speed
   * @returns {Promise<void>}
   */
  async setFanSpeed(speed) {
    await this._session.setDps(this._withPower({ [DPS.MODE]: `${MODE_MANUAL}${speed}` }));
  }

  /**
   * Auto/Sleep write the mode DP. Manual has no DP of its own, so it re-sends
   * the last slider speed. Setting a mode while off also turns the purifier on.
   * @param {string} mode
   * @returns {Promise<void>}
   */
  async setFanMode(mode) {
    const value = mode === MODE_MANUAL
      ? `${MODE_MANUAL}${this.getCapabilityValue('fan_speed') ?? FAN_SPEED_MIN}`
      : mode;
    await this._session.setDps(this._withPower({ [DPS.MODE]: value }));
  }

  /**
   * Reset the filter counter after a filter change. Also run by the Flow action.
   * @returns {Promise<void>}
   */
  async resetFilter() {
    await this._session.setDps({ [DPS.RESET_FILTER]: true });
  }

  /**
   * Speed and mode imply "run", so also power on when Homey still shows off.
   * @param {Record<string, unknown>} dps
   * @returns {Record<string, unknown>}
   * @private
   */
  _withPower(dps) {
    if (this.getCapabilityValue('onoff') !== true) dps[DPS.SWITCH] = true;
    return dps;
  }

  /**
   * Save the version a connection used, so the next connect tries it first.
   * @param {string | null | undefined} version
   * @returns {Promise<void>}
   * @private
   */
  async _rememberVersion(version) {
    if (!version || version === this.getStoreValue(DETECTED_VERSION_KEY)) return;
    await this.setStoreValue(DETECTED_VERSION_KEY, version);
  }

  /**
   * Replace the session with one for the saved connection details. The old
   * session goes silent at once. Unusable details still get a session: it
   * reports itself down and refuses commands until repair fixes them.
   * @private
   */
  _startSession() {
    if (this._session) this._session.close().catch(this.error);
    this._session = new BirdieTuyaSession(this.getConnection(), {
      onStatus: (dps) => {
        this.onPurifierState(dps).catch(this.error);
      },
      onAvailability: (available, error) => {
        this.onAvailability(available, error).catch(this.error);
      },
      versionHint: this.getVersionHint(),
      translate: (key) => this.homey.__(key),
      setTimeout: (fn, ms) => this.homey.setTimeout(fn, ms),
      clearTimeout: (timer) => this.homey.clearTimeout(timer),
    });
    this._session.start();
  }

  /**
   * Persist the address, key, and detected version from repair after a
   * successful probe, then reconnect with the new values.
   * @param {{ host?: string, localKey?: string, protocolVersion?: string | null }} changes
   * @returns {Promise<void>}
   */
  async setConnection({ host, localKey, protocolVersion }) {
    if (localKey) await this.setStoreValue('localKey', localKey);
    await this._rememberVersion(protocolVersion);
    if (host) await this.setSettings({ host });

    this._keyFailures = 0;
    // Before onInit there is no session yet; onInit starts one with the saved values.
    if (this._session) this._startSession();
  }

  /**
   * Homey calls this on removal and on app shutdown, so no LAN session outlives the device.
   */
  async onUninit() {
    await this._session?.close();
  }

};
