'use strict';

const Homey = require('homey');

const { FAN_SPEED_MIN, MODE_MANUAL, PROTOCOL_AUTO } = require('./Tuya/constants');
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
      translate: (key) => this.homey.__(key),
      setTimeout: (fn, ms) => this.homey.setTimeout(fn, ms),
      clearTimeout: (timer) => this.homey.clearTimeout(timer),
    });
    this._session.start();
  }

  /**
   * The local key stays in the store. The address is the settings label.
   * @returns {{ deviceId: string, host: string, localKey: string, protocolVersion: string }}
   */
  getConnection() {
    return {
      deviceId: String(this.getData().id || ''),
      host: String(this.getSetting('host') || '').trim(),
      localKey: String(this.getStoreValue('localKey') || '').trim(),
      protocolVersion: String(this.getSetting('protocolVersion') || PROTOCOL_AUTO),
    };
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
   * Protocol version is the only editable setting. Homey stores the new value
   * only after this resolves, so the session gets it directly.
   * @param {{ newSettings: Record<string, unknown>, changedKeys: string[] }} event
   * @returns {Promise<void>}
   */
  async onSettings({ newSettings, changedKeys }) {
    if (!changedKeys.includes('protocolVersion')) return;
    await this._session.reconfigure({ protocolVersion: String(newSettings.protocolVersion || PROTOCOL_AUTO) });
  }

  /**
   * Persist address/key/version from repair after a successful probe, then
   * reconnect with the new values.
   * @param {{ host?: string, localKey?: string, protocolVersion?: string }} changes
   * @returns {Promise<void>}
   */
  async setConnection({ host, localKey, protocolVersion }) {
    if (localKey) await this.setStoreValue('localKey', localKey);

    const settings = {};
    if (host) settings.host = host;
    if (protocolVersion) settings.protocolVersion = protocolVersion;
    if (Object.keys(settings).length > 0) await this.setSettings(settings);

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
