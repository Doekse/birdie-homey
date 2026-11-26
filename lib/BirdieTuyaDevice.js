'use strict';

const Homey = require('homey');

const { FAN_SPEED_MIN, MODE_MANUAL, PROTOCOL_VERSIONS } = require('./Tuya/constants');
const {
  BirdieTuyaState,
  powerDps,
  modeDps,
  fanSpeedDps,
  resetFilterDps,
  capabilityUpdatesFromState,
} = require('./Tuya/state');
const {
  BirdieTuyaSession,
  isInvalidKeyError,
} = require('./Tuya/session');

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
    await this._fillDeviceInformation();

    this.registerCapabilityListener('onoff', (value) => this.setPower(value));
    this.registerCapabilityListener('fan_speed', (value) => this.setFanSpeed(value));
    this.registerCapabilityListener('fan_mode', (value) => this.setFanMode(value));
    this.registerCapabilityListener('button.reset_filter', () => this.resetFilter());

    // Unusable connection details still get a session: it reports itself down
    // and refuses commands until repair fixes them.
    this._session = new BirdieTuyaSession(this.getConnection(), {
      onStatus: (dps) => {
        this.onPurifierState(BirdieTuyaState.fromDps(dps)).catch(this.error);
      },
      onAvailability: (available, error) => {
        this.onAvailability(available, error).catch(this.error);
      },
      onError: (error) => this.onSessionError(error),
      versionHint: this.getVersionHint(),
      translate: (key) => this.homey.__(key),
      setTimeout: (fn, ms) => this.homey.setTimeout(fn, ms),
      clearTimeout: (timer) => this.homey.clearTimeout(timer),
    });
    this._session.start();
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
   * The protocol version that last worked. Devices paired before detection was
   * stored fall back to the version once picked in their settings.
   * @returns {string | null}
   */
  getVersionHint() {
    for (const value of [this.getStoreValue(DETECTED_VERSION_KEY), this.getSetting('protocolVersion')]) {
      if (typeof value === 'string' && PROTOCOL_VERSIONS.includes(value)) return value;
    }
    return null;
  }

  /**
   * Devices paired before the Device Information group have no device ID label yet.
   * @returns {Promise<void>}
   * @private
   */
  async _fillDeviceInformation() {
    const deviceId = String(this.getData().id || '');
    if (deviceId && this.getSetting('deviceId') !== deviceId) {
      await this.setSettings({ deviceId }).catch(this.error);
    }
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

    // The session already translated the reason; only the repair hint is ours.
    const needsRepair = isInvalidKeyError(error) && this._keyFailures >= KEY_FAILURES_BEFORE_REPAIR;
    await this.setUnavailable(needsRepair
      ? this.homey.__('errors.local_key_repair')
      : error?.message || this.homey.__('errors.cannot_connect'));
  }

  /**
   * Counts rejected keys. Availability stays down across key failures and the
   * session only reports it when it flips, so each rejection refreshes the reason.
   * @param {Error} error
   */
  onSessionError(error) {
    if (!isInvalidKeyError(error)) {
      this._keyFailures = 0;
      return;
    }
    this._keyFailures += 1;
    this.error(`Local key rejected (${this._keyFailures}/${KEY_FAILURES_BEFORE_REPAIR})`, error);
    this.onAvailability(false, error).catch(this.error);
  }

  /**
   * A status report from the purifier. Absent readings are already omitted.
   * @param {BirdieTuyaState} state
   * @returns {Promise<void>}
   */
  async onPurifierState(state) {
    for (const [capabilityId, value] of Object.entries(capabilityUpdatesFromState(state))) {
      await this.setCapabilityValue(capabilityId, value);
    }
    if (state.hardwareVersion !== null && this.getSetting('deviceHwVersion') !== state.hardwareVersion) {
      await this.setSettings({ deviceHwVersion: state.hardwareVersion });
    }
  }

  /**
   * @param {boolean} on
   * @returns {Promise<void>}
   */
  async setPower(on) {
    await this._session.setDps(powerDps(Boolean(on)));
  }

  /**
   * Setting a speed while off also turns the purifier on.
   * @param {number} speed
   * @returns {Promise<void>}
   */
  async setFanSpeed(speed) {
    await this._session.setDps(this._withPower(fanSpeedDps(speed)));
  }

  /**
   * Auto/Sleep write the mode DP. Manual has no DP of its own, so it re-sends
   * the last slider speed. Setting a mode while off also turns the purifier on.
   * @param {string} mode
   * @returns {Promise<void>}
   */
  async setFanMode(mode) {
    const dps = mode === MODE_MANUAL
      ? fanSpeedDps(this.getCapabilityValue('fan_speed') ?? FAN_SPEED_MIN)
      : modeDps(mode);
    await this._session.setDps(this._withPower(dps));
  }

  /**
   * Reset the filter counter after a filter change. Also run by the Flow action.
   * @returns {Promise<void>}
   */
  async resetFilter() {
    await this._session.setDps(resetFilterDps());
  }

  /**
   * Speed and mode imply "run", so also power on when Homey still shows off.
   * @param {Record<string, unknown>} dps
   * @returns {Record<string, unknown>}
   * @private
   */
  _withPower(dps) {
    if (this.getCapabilityValue('onoff') === true) return dps;
    return Object.assign(dps, powerDps(true));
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
    // Before onInit there is no session yet; it reads the saved values when created.
    await this._session?.reconfigure(this.getConnection());
  }

  /**
   * Homey calls this on removal and on app shutdown, so no LAN session outlives the device.
   */
  async onUninit() {
    await this._session?.close();
  }

};
