'use strict';

const Homey = require('homey');

const { CHARACTERISTICS } = require('./BLE/constants');
const { BirdieBLESession } = require('./BLE/session');
const { ClimateTracker } = require('./BLE/climateTracker');
const {
  decodeBatteryLevel,
  decodeBirdieState,
  decodeCo2,
  decodeCo2Threshold,
  decodeCoolDownPeriod,
  decodeHumidity,
  decodeTemperature,
  decodeVersion,
  encodeCo2Threshold,
  encodeCoolDownPeriod,
  encodeLogIndex,
} = require('./BLE/gatt');

/**
 * Sensors the Birdie pushes. A decoded null leaves the capability as it was.
 * Decoders get the firmware version too: it decides how the battery is read.
 */
const SENSORS = Object.freeze({
  [CHARACTERISTICS.CO2]: { capability: 'measure_co2', decode: decodeCo2 },
  [CHARACTERISTICS.TEMPERATURE]: { capability: 'measure_temperature', decode: decodeTemperature },
  [CHARACTERISTICS.HUMIDITY]: { capability: 'measure_humidity', decode: decodeHumidity },
  [CHARACTERISTICS.BIRDIE_STATE]: { capability: 'alarm_co2', decode: decodeBirdieState },
  [CHARACTERISTICS.BATTERY_LEVEL]: { capability: 'measure_battery', decode: decodeBatteryLevel },
});

/** The characteristics whose reports count as "the Birdie was heard from". */
const CLIMATE_UUIDS = Object.freeze([CHARACTERISTICS.CO2, CHARACTERISTICS.TEMPERATURE, CHARACTERISTICS.HUMIDITY]);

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
  deviceSwVersion: { uuid: CHARACTERISTICS.FIRMWARE_REVISION, decode: decodeVersion },
  deviceHwVersion: { uuid: CHARACTERISTICS.HARDWARE_VERSION, decode: decodeVersion },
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
    this.climate = new ClimateTracker(this, () => this.readSensors(), (onPacket) => this.streamLog(onPacket));
    await this.climate.start();

    const peripheralUuid = this.getStoreValue('peripheralUuid') || this.getData().id;
    this._session = new BirdieBLESession(peripheralUuid, {
      ble: this.homey.ble,
      notify: Object.keys(SENSORS),
      read: [...Object.keys(SENSORS), ...Object.keys(SETTING_BY_UUID)],
      onReport: (uuid, buf) => this.onReport(uuid, buf),
      onConnected: () => this.climate.backfill(),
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
   * The mushrooms (1–12) of the mold risk, or null while it is being calculated.
   * @returns {number | null}
   */
  getMoldMushrooms() {
    return this.getStoreValue('moldRiskMushrooms') ?? null;
  }

  /**
   * When the Birdie last reported CO₂, temperature or humidity, or after a restart
   * the time of the newest stored reading.
   * @returns {number | null} Epoch ms
   */
  getLastReportAt() {
    return this._lastReportAt ?? this.climate?.lastSampleAt() ?? null;
  }

  /**
   * The Birdie's state (up, down or cool-down) as last reported, for the CO₂ widget.
   * @returns {number | null} One of BIRDIE_STATE
   */
  getBirdieState() {
    return this._birdieState ?? null;
  }

  /**
   * Reads CO₂, temperature and humidity from the Birdie now, and shows them.
   * Rejects when it is not connected or does not answer.
   * @returns {Promise<{ co2: number | null, temp: number | null, hum: number | null }>}
   */
  async readSensors() {
    const read = async (uuid) => this.onReport(uuid, await this._session.read(uuid));
    // One at a time: the BLE stack handles one request per connection
    const co2 = await read(CHARACTERISTICS.CO2);
    const temp = await read(CHARACTERISTICS.TEMPERATURE);
    const hum = await read(CHARACTERISTICS.HUMIDITY);
    return { co2, temp, hum };
  }

  /**
   * Starts the Birdie's data log stream, newest reading first, and gives each
   * packet to `onPacket` until it returns true or the stream goes quiet.
   * @param {(packet: Buffer) => boolean} onPacket
   * @returns {Promise<void>}
   */
  streamLog(onPacket) {
    return this._session.stream(CHARACTERISTICS.LOG_DATA, CHARACTERISTICS.LOG_INDEX, encodeLogIndex(0), onPacket);
  }

  /**
   * One characteristic value, from a notification, the connect-time read, or readSensors.
   * @param {string} uuid
   * @param {Buffer} buf
   * @returns {Promise<number | boolean | null | undefined>} The decoded sensor value, null when it was ignored
   */
  async onReport(uuid, buf) {
    const sensor = SENSORS[uuid];
    if (sensor) {
      // Kept so a firmware version read later can decode it again
      if (uuid === CHARACTERISTICS.BATTERY_LEVEL) this._batteryReport = buf;
      if (CLIMATE_UUIDS.includes(uuid)) this._lastReportAt = Date.now();
      // alarm_co2 only knows down or not; the CO₂ widget also shows the cool-down
      if (uuid === CHARACTERISTICS.BIRDIE_STATE && buf.length > 0) this._birdieState = buf.readUInt8(0);
      const value = sensor.decode(buf, this.getSetting('deviceSwVersion'));
      if (value === null) {
        this.log(`Ignored ${sensor.capability} report 0x${buf.toString('hex')}`);
        return null;
      }
      await this.setCapabilityValue(sensor.capability, value);
      return value;
    }

    const key = SETTING_BY_UUID[uuid];
    const value = key && SETTINGS[key].decode(buf);
    if (value != null && this.getSetting(key) !== value) {
      await this.setSettings({ [key]: value });
      if (key === 'deviceSwVersion' && this._batteryReport) {
        await this.onReport(CHARACTERISTICS.BATTERY_LEVEL, this._batteryReport);
      }
    }
    return undefined;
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
      await this.climate.sync(newSettings.mold_risk_threshold);
    }
    if (changedKeys.includes('room_health_threshold')) {
      await this.climate.syncRoomHealthAlarm(newSettings.room_health_threshold);
    }
  }

  /**
   * Homey calls this on removal and on app shutdown, so no BLE resource or
   * timer outlives the device.
   */
  async onUninit() {
    this.climate?.stop();
    await this._session?.close();
  }

};
