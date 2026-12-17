'use strict';

const Homey = require('homey');
const {
  SERVICES,
  CHARACTERISTICS,
  SETTINGS,
  BLE_RECONNECT_BASE_DELAY_MS,
  BLE_RECONNECT_MAX_DELAY_MS,
  CONSECUTIVE_FAILURES,
} = require('./constants');
const moldRisk = require('./Utils/moldRisk');
const roomHealth = require('./Utils/roomHealth');
const readingHistory = require('./Utils/readingHistory');
const firmware = require('./Utils/firmware');
const createNotification = require('./Utils/createNotification');
const { formatThreeByteVersion } = require('./Utils/formatVersion');
const { parseCo2, parseTemperature, parseHumidity } = require('./Utils/sensorValues');

/** First reading two minutes after start, so the first BLE values have arrived. */
const FIRST_TICK_DELAY_MS = 120_000;
/** A reading for the history must be read from the Birdie within this time. */
const READING_TIMEOUT_MS = 20_000;

module.exports = class BirdieDevice extends Homey.Device {

  /**
   * Establishes a persistent BLE connection and subscribes to GATT
   * notifications so the device pushes values as they change.
   */
  async onInit() {
    this._peripheral = null;
    this._configChars = null;
    this._envChars = null;
    this._notificationCharacteristics = [];
    this._reconnectTimer = null;
    this._reconnectAttempt = 0;
    this._consecutiveConnectFailures = 0;
    this._destroyed = false;
    this._batteryRaw = null;
    this._firmwareVersion = null;
    this._history = readingHistory.fromStore(this.getStoreValue('readingHistory'));

    await this.ensureCapabilities();
    this._registerFlowTriggerCards();
    await this.registerClimateScores();

    this.connectAndSubscribe().catch((error) => {
      this.error('Initial connection failed', error);
    });
  }

  /**
   * Adds capabilities introduced after pairing so existing devices pick them up
   * on app update without requiring re-pair.
   */
  async ensureCapabilities() {
    for (const capabilityId of [
      'measure_mold_risk',
      'alarm_mold_risk',
      'measure_room_health',
      'room_health_label',
    ]) {
      if (!this.hasCapability(capabilityId)) {
        await this.addCapability(capabilityId);
      }
    }
  }

  /**
   * Shows mold risk and room health from the stored readings, then starts
   * recording readings every 10 minutes.
   */
  async registerClimateScores() {
    await this._migrateMoldRiskModel();
    const now = Date.now();
    await this._updateMoldRisk(now);
    await this._updateRoomHealth(now, { trigger: false });
    this.log(
      moldRisk.isCalculating(this.getStoreValue('readingHistoryStartedAt'))
        ? 'Mold risk is being calculated'
        : 'Mold risk active',
    );

    this.scheduleClimateScores();
  }

  /**
   * Once, on the first start after updating from the old mold risk model (0.3.0
   * and earlier): a device that already shows a risk keeps it, with its alarm,
   * until the new model has 24 hours of readings, instead of switching to
   * "Calculating…" and firing alarm Flows without anything having changed.
   *
   * @private
   */
  async _migrateMoldRiskModel() {
    if (this.getStoreValue('moldRiskModel') === 2) return;

    const hold = moldRisk.isRiskBand(this.getStoreValue('moldRiskBand'))
      && this.getStoreValue('readingHistoryStartedAt') == null;
    await this.setStoreValue('moldRiskHoldOldBand', hold);
    await this.setStoreValue('moldRiskModel', 2);
    if (hold) {
      this.log(`Keeping the old mold risk (${this.getStoreValue('moldRiskBand')}) until the new one is calculated`);
    }
  }

  /**
   * Binds device trigger cards once; new triggers are added here.
   *
   * @private
   */
  _registerFlowTriggerCards() {
    this._flowTriggerCards = {
      increased: this.homey.flow.getDeviceTriggerCard('measure_mold_risk_increased'),
      decreased: this.homey.flow.getDeviceTriggerCard('measure_mold_risk_decreased'),
    };
    this._roomHealthChangedCard = this.homey.flow.getDeviceTriggerCard('measure_room_health_changed');
  }

  scheduleClimateScores() {
    this.clearClimateScores();

    this._climateFirstTickTimer = this.homey.setTimeout(() => {
      this.updateClimateScores().catch((error) => {
        this.error('First mold risk and room health update failed', error);
      });
    }, FIRST_TICK_DELAY_MS);

    this._climateInterval = this.homey.setInterval(() => {
      this.updateClimateScores().catch((error) => {
        this.error('Mold risk and room health update failed', error);
      });
    }, readingHistory.SAMPLE_INTERVAL_MS);
  }

  clearClimateScores() {
    if (this._climateFirstTickTimer) {
      this.homey.clearTimeout(this._climateFirstTickTimer);
      this._climateFirstTickTimer = null;
    }
    if (this._climateInterval) {
      this.homey.clearInterval(this._climateInterval);
      this._climateInterval = null;
    }
  }

  /**
   * Stores the current reading while connected, then works out mold risk and
   * room health from the readings of the last 7 days, as the Birdie app does.
   * Runs while disconnected too, so the scores follow the readings as they age.
   */
  async updateClimateScores() {
    if (this._destroyed) return;
    const now = Date.now();

    await this._recordReading(now);
    await this._updateMoldRisk(now);
    await this._updateRoomHealth(now, { trigger: true });
  }

  /**
   * Reads CO₂, temperature and humidity from the Birdie and adds them to the
   * stored readings. They are read here rather than taken from the tiles, so a
   * link that has gone quiet without a disconnect never stores old values as
   * new readings: no answer, no reading.
   *
   * @param {number} now
   * @private
   */
  async _recordReading(now) {
    const envChars = this._envChars;
    if (!this._peripheral || !envChars) {
      this.log('No reading stored, Birdie is not connected');
      return;
    }

    let reading;
    try {
      reading = await this._withTimeout(this._readEnvironmental(envChars), READING_TIMEOUT_MS);
    } catch (error) {
      this.log('No reading stored, Birdie did not answer:', error?.message ?? error);
      return;
    }
    const { co2, temp, hum } = reading;
    if (![co2, temp, hum].every(readingHistory.isReading)) {
      this.log('No reading stored, waiting for sensor data');
      return;
    }
    // The tiles follow what was just read
    this.updateCapabilityIfPresent('measure_co2', co2);
    this.updateCapabilityIfPresent('measure_temperature', temp);
    this.updateCapabilityIfPresent('measure_humidity', hum);

    const { samples, added } = readingHistory.addSample(this._history, {
      t: now, co2, temp, hum,
    });
    this._history = samples;
    if (!added) return;

    await this.setStoreValue('readingHistory', readingHistory.toStore(samples));

    if (this.getStoreValue('readingHistoryStartedAt') == null) {
      await this.setStoreValue('readingHistoryStartedAt', now);
      // A device keeping its old risk does not show "Calculating…", so no notice
      if (this.getStoreValue('moldRiskHoldOldBand')) return;
      await createNotification.createTimelineNotificationOnce(
        this,
        this.homey,
        this.homey.__('mold_risk.notification.initializing'),
        'moldRiskCalculatingNotificationSent',
      ).catch(this.error);
    }
  }

  /**
   * @param {object} envChars
   * @returns {Promise<{ co2: number | null, temp: number | null, hum: number | null }>}
   * @private
   */
  async _readEnvironmental(envChars) {
    const read = async (uuid, parse) => {
      const characteristic = envChars[uuid];
      if (!characteristic) return null;
      return parse(await characteristic.read());
    };
    // One at a time: the BLE stack handles one request per connection
    const co2 = await read(CHARACTERISTICS.CO2, parseCo2);
    const temp = await read(CHARACTERISTICS.TEMPERATURE, parseTemperature);
    const hum = await read(CHARACTERISTICS.HUMIDITY, parseHumidity);
    return { co2, temp, hum };
  }

  /**
   * @template T
   * @param {Promise<T>} promise
   * @param {number} ms
   * @returns {Promise<T>}
   * @private
   */
  _withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = this.homey.setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => this.homey.clearTimeout(timer));
  }

  /**
   * @param {number} now
   * @private
   */
  async _updateMoldRisk(now) {
    if (!this.hasCapability('measure_mold_risk')) return;

    const prevBand = this.getStoreValue('moldRiskBand') ?? moldRisk.BAND_IDS.CALCULATING;
    const { bandId, mushrooms } = moldRisk.moldRiskAt(
      this._history,
      this.getStoreValue('readingHistoryStartedAt'),
      now,
    );

    if (this.getStoreValue('moldRiskHoldOldBand')) {
      if (bandId === moldRisk.BAND_IDS.CALCULATING) {
        // Keep the old risk and alarm (a changed threshold still applies)
        await this.setMoldRiskCapabilityValues(prevBand);
        return;
      }
      // From here a change from the old band to the new one is a real change
      await this.setStoreValue('moldRiskHoldOldBand', false);
    }

    if (bandId !== prevBand) {
      await this.setStoreValue('moldRiskBand', bandId);
    }
    await this.setMoldRiskCapabilityValues(bandId);

    if (bandId === moldRisk.BAND_IDS.CALCULATING) return;

    const label = this._getMoldRiskLabel(bandId);
    if (moldRisk.hasFinishedInitializing(prevBand, bandId)) {
      this.log(`Mold risk calculation complete: ${label} (${mushrooms} mushrooms)`);
      await createNotification.createTimelineNotificationOnce(
        this,
        this.homey,
        this.homey.__('mold_risk.notification.initialized'),
        'moldRiskCalculatedNotificationSent',
      ).catch(this.error);
    }

    const { increased, decreased } = moldRisk.compareRiskBands(prevBand, bandId);
    await this._triggerFlowCards({ increased, decreased }, { measure_mold_risk: label }, {});
  }

  /**
   * Room health from the stored readings; left empty until there is a reading.
   *
   * @param {number} now
   * @param {{ trigger: boolean }} options - Whether a change fires the Flow trigger
   * @private
   */
  async _updateRoomHealth(now, { trigger }) {
    if (!this.hasCapability('measure_room_health')) return;

    const health = roomHealth.roomHealthAt(this._history, now);
    const score = health?.score ?? null;
    const label = health ? this.homey.__(`room_health.${health.labelId}`) : null;

    const changed = this.getCapabilityValue('measure_room_health') !== score;
    if (changed) {
      await this.setCapabilityValue('measure_room_health', score).catch(this.error);
    }
    if (this.hasCapability('room_health_label')
      && this.getCapabilityValue('room_health_label') !== label) {
      await this.setCapabilityValue('room_health_label', label).catch(this.error);
    }

    if (trigger && changed && health && this._roomHealthChangedCard) {
      await this._roomHealthChangedCard
        .trigger(this, { score, label }, {})
        .catch(this.error);
    }
  }

  /**
   * Fires registered device trigger cards when the corresponding flag is true.
   *
   * @param {Record<string, boolean>} triggers
   * @param {object} tokens
   * @param {object} state
   * @private
   */
  async _triggerFlowCards(triggers, tokens, state) {
    const cards = this._flowTriggerCards;
    if (!cards) return;

    for (const [key, shouldTrigger] of Object.entries(triggers)) {
      if (!shouldTrigger) continue;
      const card = cards[key];
      if (card) {
        await card.trigger(this, tokens, state).catch(this.error);
      }
    }
  }

  /**
   * @param {string} bandId
   * @returns {string}
   */
  _getMoldRiskLabel(bandId) {
    return this.homey.__(`mold_risk.${bandId}`);
  }

  /**
   * Updates measure_mold_risk and alarm_mold_risk when values change; built-in Flow cards fire via setCapabilityValue.
   * The alarm is never on while the risk is being calculated.
   *
   * @param {string} bandId
   */
  async setMoldRiskCapabilityValues(bandId) {
    const label = this._getMoldRiskLabel(bandId);

    if (this.hasCapability('measure_mold_risk')) {
      const currentLabel = this.getCapabilityValue('measure_mold_risk');
      if (currentLabel !== label) {
        await this.setCapabilityValue('measure_mold_risk', label);
      }
    }

    if (this.hasCapability('alarm_mold_risk')) {
      const threshold = this.getSetting('mold_risk_threshold');
      const active = moldRisk.isMoldRiskAlarmActive(bandId, threshold);
      const current = this.getCapabilityValue('alarm_mold_risk');

      if (current !== active) {
        await this.setCapabilityValue('alarm_mold_risk', active);
      }
    }
  }

  /**
   * Tears down the BLE session and cancels any pending reconnect so the
   * app process does not retain references to a removed device.
   */
  async onDeleted() {
    await this.teardownConnection();
  }

  /**
   * Handles lifecycle shutdown so cloud instance recycling does not leave
   * open BLE resources or reconnect timers behind.
   */
  async onUninit() {
    await this.teardownConnection();
  }

  /**
   * Single entry point for the connect → discover → subscribe lifecycle.
   * On success the device stays connected and receives push updates; on
   * failure it schedules an automatic reconnect with exponential backoff.
   */
  async connectAndSubscribe() {
    if (this._destroyed) return;

    const peripheralUuid = this.getStoreValue('peripheralUuid') || this.getData()?.id;
    if (!peripheralUuid) {
      this.error('Missing peripheralUuid in store/data; cannot connect');
      return;
    }

    // The firmware may have been updated while disconnected, and it decides how
    // the battery byte is read: never keep a version not read on this connection.
    this._firmwareVersion = null;
    this._batteryRaw = null;

    try {
      this.log('Connecting to peripheral', peripheralUuid);
      const advertisement = await this.homey.ble.find(peripheralUuid);
      const peripheral = await advertisement.connect();
      this._peripheral = peripheral;
      this._reconnectAttempt = 0;
      this._consecutiveConnectFailures = 0;

      const services = await this.discoverServiceMap(peripheral);

      const envService = services[SERVICES.ENVIRONMENTAL];
      const envChars = envService
        ? await this.discoverCharacteristicMap(envService)
        : null;
      this._envChars = envChars;

      const batService = services[SERVICES.BATTERY];
      const batChars = batService
        ? await this.discoverCharacteristicMap(batService)
        : null;

      const configService = services[SERVICES.CONFIGURATION];
      const configChars = configService
        ? await this.discoverCharacteristicMap(configService)
        : null;
      this._configChars = configChars;

      const timeService = services[SERVICES.CURRENT_TIME];
      const timeChars = timeService
        ? await this.discoverCharacteristicMap(timeService)
        : null;

      if (envChars) await this.subscribeEnvironmental(envChars);
      if (batChars) await this.subscribeBattery(batChars);
      if (timeChars) await this.writeCurrentTime(timeChars);

      await this.pollAllData(envChars, batChars, configChars);

      this.setAvailable().catch(() => {});

      peripheral.once('disconnect', () => {
        this.log('Peripheral disconnected');
        const characteristics = this._notificationCharacteristics;
        this._notificationCharacteristics = [];
        Promise.all(
          characteristics.map((characteristic) => (
            characteristic.unsubscribeFromNotifications().catch(() => {})
          )),
        ).catch(this.error);
        this._peripheral = null;
        this._configChars = null;
        this._envChars = null;
        if (!this._destroyed) {
          this.scheduleReconnect();
        }
      });
    } catch (error) {
      this.error('Connection/subscription failed', error);
      await this.disconnectPeripheral();
      this._configChars = null;
      this._envChars = null;
      this._consecutiveConnectFailures += 1;
      if (this._consecutiveConnectFailures >= CONSECUTIVE_FAILURES) {
        await this.setUnavailable(this.homey.__('errors.birdie_pro_connect_failed')).catch(() => {});
      } else {
        this.log(
          `Connect failed (${this._consecutiveConnectFailures}/${CONSECUTIVE_FAILURES}); keeping device available while retrying`,
        );
      }
      this.scheduleReconnect();
    }
  }

  /** Subscribes to push notifications for all environmental characteristics. */
  async subscribeEnvironmental(chars) {
    await this.subscribeCharacteristic(chars, CHARACTERISTICS.CO2, (buf) => {
      this.updateCapabilityIfPresent('measure_co2', parseCo2(buf));
    });

    await this.subscribeCharacteristic(chars, CHARACTERISTICS.TEMPERATURE, (buf) => {
      this.updateCapabilityIfPresent('measure_temperature', parseTemperature(buf));
    });

    await this.subscribeCharacteristic(chars, CHARACTERISTICS.HUMIDITY, (buf) => {
      this.updateCapabilityIfPresent('measure_humidity', parseHumidity(buf));
    });

    await this.subscribeCharacteristic(chars, CHARACTERISTICS.BIRDIE_STATE, (buf) => {
      this.updateCapabilityIfPresent('alarm_co2', buf.readUInt8(0) === 1);
    });
  }

  /** Subscribes to battery level notifications. */
  async subscribeBattery(chars) {
    await this.subscribeCharacteristic(chars, CHARACTERISTICS.BATTERY_LEVEL, (buf) => {
      this._setBatteryRaw(buf.readUInt8(0));
    });
  }

  /**
   * Keeps the raw battery byte; its meaning depends on the firmware version.
   *
   * @param {number} raw
   * @private
   */
  _setBatteryRaw(raw) {
    this._batteryRaw = raw;
    this._applyBattery();
  }

  /**
   * @param {string | null} version
   * @private
   */
  async _setFirmwareVersion(version) {
    this._firmwareVersion = version;
    this._applyBattery();
    await this.syncReadOnlyDeviceSettings({ deviceSwVersion: version });
  }

  /**
   * Shows the battery once both the battery byte and the firmware version are
   * known on this connection. Until then the last known level stays; a byte that
   * cannot be read as a level (1.7.0+ sends 0 before its first measurement)
   * shows the battery as unknown.
   *
   * @private
   */
  _applyBattery() {
    if (this._batteryRaw == null || this._firmwareVersion == null) return;
    if (!this.hasCapability('measure_battery')) return;

    const pct = firmware.batteryPercent(this._batteryRaw, this._firmwareVersion);
    if (pct == null) {
      this.log(`Battery unknown: raw ${this._batteryRaw} on firmware ${this._firmwareVersion}`);
    }
    if (this.getCapabilityValue('measure_battery') === pct) return;
    this.setCapabilityValue('measure_battery', pct).catch((error) => {
      this.error('Failed to update measure_battery', error);
    });
  }

  /**
   * Enables GATT notifications for a single characteristic.
   * The initial value is read separately via pollAllData.
   */
  async subscribeCharacteristic(characteristicMap, uuid, onData) {
    const characteristic = characteristicMap[uuid];
    if (!characteristic) return;

    await characteristic.subscribeToNotifications((buf) => {
      try {
        onData(buf);
      } catch (error) {
        this.error(`Notification handler error for ${uuid}`, error);
      }
    });
    this._notificationCharacteristics.push(characteristic);
  }

  /**
   * Reads every known characteristic once to seed Homey with current values.
   * Called after subscriptions are set up so the device tile is populated
   * immediately, and can be re-invoked for an on-demand refresh.
   */
  async pollAllData(envChars, batChars, configChars) {
    const reads = [];

    if (envChars) {
      reads.push(this.readCharacteristic(envChars, CHARACTERISTICS.CO2, (buf) => {
        this.updateCapabilityIfPresent('measure_co2', parseCo2(buf));
      }));
      reads.push(this.readCharacteristic(envChars, CHARACTERISTICS.TEMPERATURE, (buf) => {
        this.updateCapabilityIfPresent('measure_temperature', parseTemperature(buf));
      }));
      reads.push(this.readCharacteristic(envChars, CHARACTERISTICS.HUMIDITY, (buf) => {
        this.updateCapabilityIfPresent('measure_humidity', parseHumidity(buf));
      }));
      reads.push(this.readCharacteristic(envChars, CHARACTERISTICS.BIRDIE_STATE, (buf) => {
        this.updateCapabilityIfPresent('alarm_co2', buf.readUInt8(0) === 1);
      }));
    }

    if (batChars) {
      reads.push(this.readCharacteristic(batChars, CHARACTERISTICS.BATTERY_LEVEL, (buf) => {
        this._setBatteryRaw(buf.readUInt8(0));
      }));
    }

    if (configChars) {
      reads.push(this.readCharacteristic(configChars, CHARACTERISTICS.IAQ_THRESHOLD, async (buf) => {
        await this.setSettings({ co2_threshold: buf.readUInt16LE(0) });
      }));
      reads.push(this.readCharacteristic(configChars, CHARACTERISTICS.COOL_DOWN_PERIOD, async (buf) => {
        await this.setSettings({ cool_down_period: buf.readUInt8(0) });
      }));
      reads.push(this._readFirmwareVersion(configChars));
      reads.push(this.readCharacteristic(configChars, CHARACTERISTICS.HARDWARE_VERSION, async (buf) => {
        await this.syncReadOnlyDeviceSettings({ deviceHwVersion: formatThreeByteVersion(buf) });
      }));
    }

    let failedReads = 0;
    await Promise.all(reads.map((read) => read.catch((error) => {
      failedReads += 1;
      this.error('Initial poll read failed', error);
    })));
    if (failedReads > 0) {
      this.error(`Initial poll: ${failedReads} read(s) failed`);
    }
  }

  /**
   * Reads the firmware version, and once more if the first read fails: it
   * decides how the battery byte is read, so one failed read would leave the
   * battery unknown for the whole connection.
   *
   * @private
   */
  async _readFirmwareVersion(configChars) {
    const read = () => this.readCharacteristic(configChars, CHARACTERISTICS.FIRMWARE_REVISION, async (buf) => {
      await this._setFirmwareVersion(formatThreeByteVersion(buf));
    });
    try {
      await read();
    } catch (error) {
      this.log('Firmware version read failed, trying once more', error?.message ?? error);
      await read();
    }
  }

  /** Reads a single characteristic and passes the buffer to a callback. */
  async readCharacteristic(characteristicMap, uuid, onData) {
    const characteristic = characteristicMap[uuid];
    if (!characteristic) return;

    const buf = await characteristic.read();
    await onData(buf);
  }

  /**
   * Keeps Homey settings and Birdie configuration in sync so automations can
   * adjust device behavior without a separate BLE management tool.
   */
  async onSettings({ newSettings, changedKeys }) {
    if (!changedKeys?.length) return;

    if (changedKeys.includes('mold_risk_threshold')) {
      const bandId = this.getStoreValue('moldRiskBand') ?? moldRisk.BAND_IDS.CALCULATING;
      // The new threshold is not in getSetting() until onSettings has returned
      this.homey.setTimeout(() => {
        this.setMoldRiskCapabilityValues(bandId).catch(this.error);
      }, 0);
    }

    const bleKeys = changedKeys.filter((key) => (
      key !== 'mold_risk_threshold' && !SETTINGS.includes(key)
    ));
    if (!bleKeys.length) return;
    if (!this._configChars) {
      throw new Error('Birdie is not connected over BLE');
    }

    for (const key of bleKeys) {
      if (key === 'co2_threshold') {
        const value = this.parseIntegerSetting(newSettings.co2_threshold, {
          min: 0,
          max: 65535,
          label: 'CO2 Threshold',
        });
        await this.writeUInt16Setting(CHARACTERISTICS.IAQ_THRESHOLD, value);
      }

      if (key === 'cool_down_period') {
        const value = this.parseIntegerSetting(newSettings.cool_down_period, {
          min: 0,
          max: 255,
          label: 'Cool Down Period',
        });
        await this.writeUInt8Setting(CHARACTERISTICS.COOL_DOWN_PERIOD, value);
      }
    }
  }

  /**
   * Validates numeric settings before writing to BLE so malformed input does
   * not leave Homey and device configuration out of sync.
   */
  parseIntegerSetting(value, { min, max, label }) {
    const numeric = Number(value);
    if (!Number.isInteger(numeric) || numeric < min || numeric > max) {
      throw new Error(`${label} must be an integer between ${min} and ${max}`);
    }
    return numeric;
  }

  async writeUInt16Setting(uuid, value) {
    const characteristic = this._configChars?.[uuid];
    if (!characteristic) {
      throw new Error(`Missing configuration characteristic: ${uuid}`);
    }

    const payload = Buffer.alloc(2);
    payload.writeUInt16LE(value, 0);
    await characteristic.write(payload);
  }

  async writeUInt8Setting(uuid, value) {
    const characteristic = this._configChars?.[uuid];
    if (!characteristic) {
      throw new Error(`Missing configuration characteristic: ${uuid}`);
    }

    const payload = Buffer.alloc(1);
    payload.writeUInt8(value, 0);
    await characteristic.write(payload);
  }

  /**
   * Updates read-only device information labels without echoing them back over BLE.
   *
   * @param {Record<string, string | null>} updates
   */
  async syncReadOnlyDeviceSettings(updates) {
    const current = this.getSettings();
    const filtered = {};

    for (const [key, value] of Object.entries(updates)) {
      if (!SETTINGS.includes(key) || value == null) {
        continue;
      }
      if (current[key] === value) {
        continue;
      }
      filtered[key] = value;
    }

    if (Object.keys(filtered).length === 0) {
      return;
    }

    await this.setSettings(filtered).catch(this.error);
  }

  /**
   * Writes a 4-byte LE Unix timestamp per the Birdie Pro BLE spec (§5.1).
   */
  async writeCurrentTime(chars) {
    const timeChar = chars[CHARACTERISTICS.CURRENT_TIME];
    if (!timeChar) return;

    const payload = Buffer.alloc(4);
    payload.writeUInt32LE(Math.floor(Date.now() / 1000), 0);
    await timeChar.write(payload);
  }

  /** Exponential backoff reconnect to handle transient BLE outages. */
  scheduleReconnect() {
    if (this._destroyed) return;
    this.clearReconnect();

    const delay = Math.min(
      BLE_RECONNECT_BASE_DELAY_MS * 2 ** this._reconnectAttempt,
      BLE_RECONNECT_MAX_DELAY_MS,
    );
    this._reconnectAttempt += 1;
    this.log(`Scheduling reconnect in ${delay}ms (attempt ${this._reconnectAttempt})`);

    this._reconnectTimer = this.homey.setTimeout(() => {
      this.connectAndSubscribe().catch((error) => {
        this.error('Reconnect failed', error);
      });
    }, delay);
  }

  clearReconnect() {
    if (this._reconnectTimer) {
      this.homey.clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  async disconnectPeripheral() {
    const characteristics = this._notificationCharacteristics;
    this._notificationCharacteristics = [];
    await Promise.all(
      characteristics.map((characteristic) => (
        characteristic.unsubscribeFromNotifications().catch(() => {})
      )),
    );

    if (this._peripheral) {
      await this._peripheral.disconnect().catch(() => {});
      this._peripheral = null;
    }
  }

  /**
   * Centralizes shutdown behavior to keep removal and uninit paths consistent.
   */
  async teardownConnection() {
    this._destroyed = true;
    this.clearReconnect();
    this.clearClimateScores();
    await this.disconnectPeripheral();
    this._configChars = null;
    this._envChars = null;
  }

  /**
   * Builds a case-insensitive service lookup to keep UUID format differences
   * from breaking characteristic reads.
   */
  async discoverServiceMap(peripheral) {
    const discovered = await peripheral.discoverServices();
    return discovered.reduce((map, service) => {
      if (service?.uuid) {
        map[service.uuid.toLowerCase()] = service;
      }
      return map;
    }, {});
  }

  async discoverCharacteristicMap(service) {
    const discovered = await service.discoverCharacteristics();
    return discovered.reduce((map, characteristic) => {
      if (characteristic?.uuid) {
        map[characteristic.uuid.toLowerCase()] = characteristic;
      }
      return map;
    }, {});
  }

  /**
   * Prevents capability errors when the driver manifest and runtime data
   * are temporarily out of sync during development.
   */
  updateCapabilityIfPresent(capabilityId, value) {
    if (value === null || value === undefined || !this.hasCapability(capabilityId)) {
      return;
    }

    this.setCapabilityValue(capabilityId, value).catch((error) => {
      this.error(`Failed to update ${capabilityId}`, error);
    });
  }

};
