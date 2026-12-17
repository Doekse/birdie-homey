'use strict';

const Homey = require('homey');

const { CHARACTERISTICS } = require('./BLE/constants');
const { BirdieBLESession } = require('./BLE/session');
const { MoldRiskTracker } = require('./BLE/moldRiskTracker');
const { formatThreeByteVersion } = require('./Utils/formatVersion');
const {
  decodeBatteryLevel,
  decodeBirdieState,
  decodeCo2,
  decodeCo2Threshold,
  decodeCoolDownPeriod,
  decodeHumidity,
  decodeTemperature,
  encodeCo2Threshold,
  encodeCoolDownPeriod,
} = require('./BLE/gatt');

/**
 * Sensors the Birdie pushes, with their payload size in bytes.
 * A decoded null leaves the capability as it was.
 */
const SENSORS = Object.freeze({
  [CHARACTERISTICS.CO2]: { capability: 'measure_co2', bytes: 2, decode: decodeCo2 },
  [CHARACTERISTICS.TEMPERATURE]: { capability: 'measure_temperature', bytes: 2, decode: decodeTemperature },
  [CHARACTERISTICS.HUMIDITY]: { capability: 'measure_humidity', bytes: 2, decode: decodeHumidity },
  [CHARACTERISTICS.BIRDIE_STATE]: { capability: 'alarm_co2', bytes: 1, decode: decodeBirdieState },
  [CHARACTERISTICS.BATTERY_LEVEL]: { capability: 'measure_battery', bytes: 1, decode: decodeBatteryLevel },
});

/**
 * Settings mirrored from the Birdie. Those with `encode` are writable from Homey;
 * their ranges come from the settings manifest.
 */
const SETTINGS = Object.freeze({
  co2_threshold: {
    uuid: CHARACTERISTICS.IAQ_THRESHOLD,
    decode: decodeCo2Threshold,
    encode: encodeCo2Threshold,
  },
  cool_down_period: {
    uuid: CHARACTERISTICS.COOL_DOWN_PERIOD,
    decode: decodeCoolDownPeriod,
    encode: encodeCoolDownPeriod,
  },
  deviceSwVersion: { uuid: CHARACTERISTICS.FIRMWARE_REVISION, decode: formatThreeByteVersion },
  deviceHwVersion: { uuid: CHARACTERISTICS.HARDWARE_VERSION, decode: formatThreeByteVersion },
});

const SETTING_BY_UUID = Object.freeze(Object.keys(SETTINGS).reduce((map, key) => {
  map[SETTINGS[key].uuid] = key;
  return map;
}, {}));

/**
 * Paired Birdie Pro: Homey capabilities, settings, availability, and one BLE session.
 * The session owns the connection and reconnect. This class maps it onto Homey.
 */
module.exports = class BirdieBLEDevice extends Homey.Device {

  async onInit() {
    this.moldRisk = new MoldRiskTracker(this);
    await this.moldRisk.start();

    const peripheralUuid = this.getStoreValue('peripheralUuid') || this.getData().id;
    this._session = new BirdieBLESession(peripheralUuid, {
      ble: this.homey.ble,
      notify: Object.keys(SENSORS),
      read: [...Object.keys(SENSORS), ...Object.keys(SETTING_BY_UUID)],
      onReport: (uuid, buf) => this.onReport(uuid, buf),
      onAvailability: (available, error) => {
        this.onAvailability(available, error).catch(this.error);
      },
      translate: (key) => this.homey.__(key),
      log: (...args) => this.log(...args),
      setTimeout: (fn, ms) => this.homey.setTimeout(fn, ms),
      clearTimeout: (timer) => this.homey.clearTimeout(timer),
    });
    this._session.start();
  }

  /**
   * The stored mold risk band, for the "mold risk is" Flow card.
   * @returns {string | null}
   */
  getMoldRiskBand() {
    return this.getStoreValue('moldRiskBand');
  }

  /**
   * One characteristic value, from a notification or the connect-time read.
   * @param {string} uuid
   * @param {Buffer} buf
   * @returns {Promise<void>}
   */
  async onReport(uuid, buf) {
    const sensor = SENSORS[uuid];
    if (sensor) {
      const value = sensor.decode(buf);
      if (value === null) {
        const reason = buf.length < sensor.bytes
          ? `expected ${sensor.bytes} bytes, got ${buf.length}`
          : 'unknown value';
        this.log(`Ignored ${sensor.capability} report 0x${buf.toString('hex')}: ${reason}`);
        return;
      }
      await this.setCapabilityValue(sensor.capability, value);
      return;
    }

    const key = SETTING_BY_UUID[uuid];
    const value = key && SETTINGS[key].decode(buf);
    if (value != null && this.getSetting(key) !== value) {
      await this.setSettings({ [key]: value });
    }
  }

  /**
   * The session reports down only after several failed connects in a row,
   * with a reason it already translated.
   * @param {boolean} available
   * @param {Error | null} error
   * @returns {Promise<void>}
   */
  async onAvailability(available, error) {
    if (available) {
      await this.setAvailable();
      return;
    }
    await this.setUnavailable(error?.message || this.homey.__('errors.birdie_pro_connect_failed'));
  }

  /**
   * Writable settings go to the Birdie first, so a failed write rejects the save
   * and Homey keeps the old value. Homey stores new values only after this resolves.
   */
  async onSettings({ newSettings, changedKeys }) {
    for (const key of changedKeys.filter((changed) => SETTINGS[changed]?.encode)) {
      // The manifest step is only a hint, and the encoders truncate decimals silently.
      const value = Number(newSettings[key]);
      if (!Number.isInteger(value)) throw new Error(this.homey.__('errors.setting_whole_number'));
      await this._session.write(SETTINGS[key].uuid, SETTINGS[key].encode(value));
    }

    if (changedKeys.includes('mold_risk_threshold')) {
      await this.moldRisk.sync(newSettings.mold_risk_threshold);
    }
  }

  /**
   * Homey calls this on removal and on app shutdown, so no BLE resource or
   * timer outlives the device.
   */
  async onUninit() {
    this.moldRisk?.stop();
    await this._session?.close();
  }

};
