'use strict';

const moldRisk = require('./moldRisk');
const roomHealth = require('./roomHealth');
const readingHistory = require('./readingHistory');
const dataLog = require('./dataLog');

/** First reading two minutes after start, so the first BLE values have arrived. */
const FIRST_TICK_DELAY_MS = 120_000;

/** Mold risk model in the store: 2 is the one from the Birdie app. */
const MOLD_RISK_MODEL = 2;

/**
 * Mold risk and room health for one Birdie Pro. Every 10 minutes it reads CO₂,
 * temperature and humidity from the Birdie, keeps 7 days of readings in the
 * device store, and works out both scores from them as the Birdie app does.
 * It reports through capabilities, Flow triggers, and timeline notifications.
 * The math lives in ./moldRisk and ./roomHealth; this class only binds it to Homey.
 */
class ClimateTracker {

  /**
   * @param {import('homey').Device} device
   * @param {() => Promise<{ co2: number | null, temp: number | null, hum: number | null }>} readSensors
   *   Reads the current values from the Birdie. Rejects when it is not connected or does not answer.
   * @param {(onPacket: (packet: Buffer) => boolean) => Promise<void>} streamLog
   *   Streams the Birdie's own log, newest first, until `onPacket` returns true or it goes quiet.
   */
  constructor(device, readSensors, streamLog) {
    this._device = device;
    this._homey = device.homey;
    this._readSensors = readSensors;
    this._streamLog = streamLog;
    this._backfilling = Promise.resolve();
    this._history = readingHistory.fromStore(device.getStoreValue('readingHistory'));
    this._firstTickTimer = null;
    this._interval = null;
  }

  /**
   * Adds missing capabilities, shows both scores from the stored readings,
   * and starts reading every 10 minutes.
   */
  async start() {
    const device = this._device;
    for (const capabilityId of ['measure_mold_risk', 'alarm_mold_risk', 'level_room_health', 'alarm_room_health']) {
      if (!device.hasCapability(capabilityId)) await device.addCapability(capabilityId);
    }
    // The score only feeds the widget now
    if (device.hasCapability('measure_room_health')) await device.removeCapability('measure_room_health');
    await this._migrateMoldRiskModel();

    const now = Date.now();
    await this._updateMoldRisk(now);
    await this._updateRoomHealth(now, false);
    device.log(moldRisk.isCalculating(device.getStoreValue('readingHistoryStartedAt'), now)
      ? 'Mold risk is being calculated'
      : 'Mold risk active');

    this.stop();
    this._firstTickTimer = this._homey.setTimeout(() => this._tick('first'), FIRST_TICK_DELAY_MS);
    this._interval = this._homey.setInterval(() => this._tick('scheduled'), readingHistory.SAMPLE_INTERVAL_MS);
  }

  /**
   * Stores a reading while connected, then works out both scores from the
   * readings of the last 7 days. Runs while disconnected too, so the scores
   * follow the readings as they age.
   */
  async update() {
    await this._backfilling; // one request at a time on the connection
    const now = Date.now();
    await this._recordReading(now);
    await this._updateMoldRisk(now);
    await this._updateRoomHealth(now, true);
  }

  /**
   * Adds what the Birdie logged itself since the last stored reading (or the
   * last 7 days), so a new device, or one that was out of reach, has its history
   * at once, as the Birdie app does. Runs on every connect; it never rejects.
   * @returns {Promise<void>}
   */
  backfill() {
    this._backfilling = this._backfill().catch((error) => this._device.log('Data log not used:', error?.message ?? error));
    return this._backfilling;
  }

  /**
   * Room health now and a day ago with what drives it, for the room health widget.
   * @param {number} [now]
   * @returns {{ now: object | null, yesterday: object | null }}
   */
  roomHealthOverview(now = Date.now()) {
    return {
      now: roomHealth.roomHealthDetailsAt(this._history, now),
      yesterday: roomHealth.roomHealthDetailsAt(this._history, now - 24 * 60 * 60 * 1000),
    };
  }

  /**
   * When the newest stored reading was taken.
   * @returns {number | null} Epoch ms
   */
  lastSampleAt() {
    return this._history[this._history.length - 1]?.t ?? null;
  }

  /**
   * Writes measure_mold_risk and alarm_mold_risk from the stored band. The alarm
   * is never on while the risk is being calculated. Capability Flow cards fire
   * from setCapabilityValue.
   * @param {string} [threshold] Pass the new value from onSettings, which Homey has not stored yet.
   */
  async sync(threshold = this._device.getSetting('mold_risk_threshold')) {
    const bandId = this._device.getStoreValue('moldRiskBand') ?? moldRisk.BAND_IDS.CALCULATING;
    await this._device.setCapabilityValue('measure_mold_risk', this._homey.__(`mold_risk.${bandId}`));
    await this._device.setCapabilityValue('alarm_mold_risk', moldRisk.isMoldRiskAlarmActive(bandId, threshold));
  }

  /**
   * Writes alarm_room_health from the level: on at the threshold status or worse,
   * and never while it is being calculated.
   * @param {string} [threshold] Pass the new value from onSettings, which Homey has not stored yet.
   */
  async syncRoomHealthAlarm(threshold = this._device.getSetting('room_health_threshold')) {
    const level = this._device.getCapabilityValue('level_room_health');
    await this._device.setCapabilityValue('alarm_room_health', roomHealth.isRoomHealthAlarmActive(level, threshold));
  }

  stop() {
    if (this._firstTickTimer) this._homey.clearTimeout(this._firstTickTimer);
    if (this._interval) this._homey.clearInterval(this._interval);
    this._firstTickTimer = null;
    this._interval = null;
  }

  /**
   * Once, on the first start after updating from the old mold risk model
   * (1.0.0 and earlier): a device that already shows a risk keeps it, with its
   * alarm, until the new model has 24 hours of readings, instead of switching
   * to "Calculating…" and firing alarm Flows without anything having changed.
   * @private
   */
  async _migrateMoldRiskModel() {
    const device = this._device;
    if (device.getStoreValue('moldRiskModel') === MOLD_RISK_MODEL) return;

    const hold = moldRisk.isRiskBand(device.getStoreValue('moldRiskBand'))
      && device.getStoreValue('readingHistoryStartedAt') == null;
    await device.setStoreValue('moldRiskHoldOldBand', hold);
    await device.setStoreValue('moldRiskModel', MOLD_RISK_MODEL);
    if (hold) device.log(`Keeping the old mold risk (${device.getStoreValue('moldRiskBand')}) until the new one is calculated`);
  }

  /**
   * Streams the Birdie's log: the last 7 days, or once that has been done in
   * full, only what is newer than the newest stored reading.
   * @private
   */
  async _backfill() {
    const device = this._device;
    const now = Date.now();
    const last = this._history[this._history.length - 1];
    const since = Math.max(device.getStoreValue('dataLogReadInFull') ? last?.t ?? 0 : 0, now - readingHistory.KEEP_MS);
    device.log(`Reading the Birdie's data log back to ${new Date(since).toISOString()}`);

    const collector = dataLog.createCollector(since, now);
    await this._streamLog((packet) => collector.add(packet));
    const entries = collector.samples();
    device.log(entries.length
      ? `Data log: ${entries.length} readings, ${new Date(entries[0].t).toISOString()} to ${new Date(entries[entries.length - 1].t).toISOString()}`
      : 'Data log: nothing new');
    await device.setStoreValue('dataLogReadInFull', true);

    if (entries.length) {
      this._history = readingHistory.merge(this._history, entries, now);
      await device.setStoreValue('readingHistory', readingHistory.toStore(this._history));
      // Only when the Birdie has less than 24 hours logged does the wait begin here
      await this._noteHistoryStart(entries[0].t, now);
      await this._updateMoldRisk(now);
      await this._updateRoomHealth(now, true);
    }
  }

  /**
   * Reads a reading from the Birdie and adds it to the stored readings. It is
   * read rather than taken from the tiles, so a link that has gone quiet without
   * a disconnect never stores old values as new readings: no answer, no reading.
   * @param {number} now
   * @private
   */
  async _recordReading(now) {
    const device = this._device;
    let reading;
    try {
      reading = await this._readSensors();
    } catch (error) {
      device.log('No reading stored:', error?.message ?? error);
      return;
    }
    const { co2, temp, hum } = reading;
    if (![co2, temp, hum].every(readingHistory.isReading)) {
      device.log('No reading stored, waiting for sensor data');
      return;
    }

    const { samples, added } = readingHistory.addSample(this._history, {
      t: now, co2, temp, hum,
    });
    this._history = samples;
    if (!added) return;
    await device.setStoreValue('readingHistory', readingHistory.toStore(samples));
    await this._noteHistoryStart(now, now);
  }

  /**
   * Keeps the time of the oldest reading, which the 24 hour wait for the mold
   * risk counts from. Where that wait begins, the user gets a notice, except
   * a device keeping its old risk, which does not show "Calculating…".
   * @param {number} firstAt Epoch ms of a stored reading
   * @param {number} now
   * @private
   */
  async _noteHistoryStart(firstAt, now) {
    const device = this._device;
    const startedAt = device.getStoreValue('readingHistoryStartedAt');
    if (startedAt != null && startedAt <= firstAt) return;
    await device.setStoreValue('readingHistoryStartedAt', firstAt);
    if (moldRisk.isCalculating(firstAt, now) && !device.getStoreValue('moldRiskHoldOldBand')) {
      await this._notifyOnce('initializing', 'moldRiskCalculatingNotificationSent');
    }
  }

  /**
   * @param {number} now
   * @private
   */
  async _updateMoldRisk(now) {
    const device = this._device;
    const prevBand = device.getStoreValue('moldRiskBand') ?? moldRisk.BAND_IDS.CALCULATING;
    const { bandId, mushrooms } = moldRisk.moldRiskAt(
      this._history,
      device.getStoreValue('readingHistoryStartedAt'),
      now,
    );
    // Kept for the mold risk widget, which shows the mushrooms the Birdie app shows
    if (mushrooms !== device.getStoreValue('moldRiskMushrooms')) await device.setStoreValue('moldRiskMushrooms', mushrooms);

    if (device.getStoreValue('moldRiskHoldOldBand')) {
      if (bandId === moldRisk.BAND_IDS.CALCULATING) {
        // Keep the old risk and alarm (a changed threshold still applies)
        await this.sync();
        return;
      }
      // From here a change from the old band to the new one is a real change
      await device.setStoreValue('moldRiskHoldOldBand', false);
    }

    if (bandId !== prevBand) await device.setStoreValue('moldRiskBand', bandId);
    await this.sync();
    if (bandId === moldRisk.BAND_IDS.CALCULATING) return;

    const label = this._homey.__(`mold_risk.${bandId}`);
    if (moldRisk.hasFinishedInitializing(prevBand, bandId)) {
      device.log(`Mold risk calculation complete: ${label} (${mushrooms} mushrooms)`);
      await this._notifyOnce('initialized', 'moldRiskCalculatedNotificationSent');
    }

    const { increased, decreased } = moldRisk.compareRiskBands(prevBand, bandId);
    const tokens = { measure_mold_risk: label };
    if (increased) await this._homey.app.triggers.moldRiskIncreased.trigger(device, tokens, {}).catch(device.error);
    if (decreased) await this._homey.app.triggers.moldRiskDecreased.trigger(device, tokens, {}).catch(device.error);
  }

  /**
   * Room health level and its alarm from the stored readings; the level is
   * "Calculating…" until there is a reading. Only a change to a real level fires
   * the Flow trigger.
   * @param {number} now
   * @param {boolean} trigger Whether a change fires the Flow trigger
   * @private
   */
  async _updateRoomHealth(now, trigger) {
    const device = this._device;
    const health = roomHealth.roomHealthAt(this._history, now);
    const level = health?.labelId ?? roomHealth.CALCULATING_ID;

    const changed = device.getCapabilityValue('level_room_health') !== level;
    await device.setCapabilityValue('level_room_health', level);
    await this.syncRoomHealthAlarm();
    if (changed && trigger && health) {
      await this._homey.app.triggers.roomHealthLevelChanged.trigger(device, {}, { level }).catch(device.error);
    }
  }

  /**
   * @param {string} which
   * @private
   */
  _tick(which) {
    this.update().catch((error) => this._device.error(`Mold risk and room health ${which} update failed`, error));
  }

  /**
   * Posts a timeline notification at most once per device. The store flag
   * is set only after Homey accepted the notification, so a failed post is retried.
   * @param {'initializing' | 'initialized'} key
   * @param {string} storeKey
   * @private
   */
  async _notifyOnce(key, storeKey) {
    const device = this._device;
    try {
      if (device.getStoreValue(storeKey)) return;
      await this._homey.notifications.createNotification({
        excerpt: this._homey.__(`mold_risk.notification.${key}`),
      });
      await device.setStoreValue(storeKey, true);
    } catch (error) {
      device.error(error);
    }
  }

}

module.exports = { ClimateTracker };
