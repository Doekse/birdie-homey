'use strict';

const moldRisk = require('./moldRisk');

/**
 * Mold risk for one Birdie Pro: reads its sensor capabilities on an hourly tick,
 * keeps the score in the device store, and reports through measure_mold_risk,
 * alarm_mold_risk, Flow triggers, and timeline notifications.
 * The math lives in ./moldRisk; this class only binds it to Homey.
 */
class MoldRiskTracker {

  /**
   * @param {import('homey').Device} device
   */
  constructor(device) {
    this._device = device;
    this._homey = device.homey;
    this._firstTickTimer = null;
    this._interval = null;
    this._triggers = {
      increased: this._homey.flow.getDeviceTriggerCard('measure_mold_risk_increased'),
      decreased: this._homey.flow.getDeviceTriggerCard('measure_mold_risk_decreased'),
    };
  }

  /**
   * Seeds the store, sets the initial tile, and starts the deferred first tick
   * plus the hourly schedule.
   */
  async start() {
    const device = this._device;
    for (const capabilityId of ['measure_mold_risk', 'alarm_mold_risk']) {
      if (!device.hasCapability(capabilityId)) await device.addCapability(capabilityId);
    }
    if (device.getStoreValue('moldRiskInitializationStartedAt') == null) {
      await device.setStoreValue(
        'moldRiskInitializationStartedAt',
        device.getStoreValue('moldRiskStartedAt') ?? Date.now(),
      );
    }
    if (device.getStoreValue('moldRiskScore') == null) {
      await device.setStoreValue('moldRiskScore', 0);
    }

    const { isInitializing } = this.getState();
    await this.sync();
    device.log(isInitializing ? 'Mold risk needs to be calculated' : 'Mold risk initialized and active');
    if (isInitializing) await this._notifyOnce('initializing', 'moldRiskInitializingNotificationSent');

    this.stop();
    this._firstTickTimer = this._homey.setTimeout(() => this._tick('first'), moldRisk.FIRST_TICK_DELAY_MS);
    this._interval = this._homey.setInterval(() => this._tick('hourly'), moldRisk.TICK_INTERVAL_MS);
  }

  /**
   * Reads the current environment, calculates the next state, and reports it.
   * Skips the tick until every sensor has reported once.
   */
  async update() {
    const device = this._device;
    const inputs = {
      temp: device.getCapabilityValue('measure_temperature'),
      rh: device.getCapabilityValue('measure_humidity'),
      co2: device.getCapabilityValue('measure_co2'),
    };
    if (Object.values(inputs).some((value) => value == null || Number.isNaN(Number(value)))) {
      device.log('Mold risk skipped, waiting for sensor data');
      return;
    }

    const { prevScore, prevBand, isInitializing } = this.getState();
    const { score, bandId } = moldRisk.nextMoldRisk({ prevScore, isInitializing }, inputs);

    if (!isInitializing) await device.setStoreValue('moldRiskScore', score);
    await device.setStoreValue('moldRiskBand', bandId);
    await this.sync();
    if (isInitializing) return;

    const label = this._homey.__(`mold_risk.${bandId}`);
    device.log(
      prevBand === moldRisk.BAND_IDS.CALCULATING
        ? `Mold risk calculation complete: ${label}`
        : `Mold risk update successful: ${label}`,
    );

    if (moldRisk.hasFinishedInitializing(prevBand, bandId)) {
      await this._notifyOnce('initialized', 'moldRiskInitializedNotificationSent');
    }

    const { increased, decreased } = moldRisk.compareRiskBands(prevBand, bandId);
    const tokens = { measure_mold_risk: label };
    if (increased) await this._triggers.increased.trigger(device, tokens, {}).catch(device.error);
    if (decreased) await this._triggers.decreased.trigger(device, tokens, {}).catch(device.error);
  }

  /**
   * @returns {{ prevScore: number, prevBand: string, isInitializing: boolean }}
   */
  getState() {
    const device = this._device;
    const startedAt = device.getStoreValue('moldRiskInitializationStartedAt')
      ?? device.getStoreValue('moldRiskStartedAt')
      ?? Date.now();
    return {
      prevScore: device.getStoreValue('moldRiskScore') ?? 0,
      prevBand: device.getStoreValue('moldRiskBand') ?? moldRisk.BAND_IDS.CALCULATING,
      isInitializing: moldRisk.isInitializing(startedAt),
    };
  }

  /**
   * Writes measure_mold_risk and alarm_mold_risk from the stored band.
   * Capability Flow cards fire from setCapabilityValue.
   * @param {string} [threshold] Pass the new value from onSettings, which Homey has not stored yet.
   */
  async sync(threshold = this._device.getSetting('mold_risk_threshold')) {
    const { prevBand: bandId, isInitializing } = this.getState();
    await this._device.setCapabilityValue('measure_mold_risk', this._homey.__(`mold_risk.${bandId}`));
    await this._device.setCapabilityValue(
      'alarm_mold_risk',
      !isInitializing && moldRisk.isMoldRiskAlarmActive(bandId, threshold),
    );
  }

  /**
   * @param {string} which
   * @private
   */
  _tick(which) {
    this.update().catch((error) => this._device.error(`Mold risk ${which} update failed`, error));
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
      if (await device.getStoreValue(storeKey)) return;
      await this._homey.notifications.createNotification({
        excerpt: this._homey.__(`mold_risk.notification.${key}`),
      });
      await device.setStoreValue(storeKey, true);
    } catch (error) {
      device.error(error);
    }
  }

  stop() {
    if (this._firstTickTimer) this._homey.clearTimeout(this._firstTickTimer);
    if (this._interval) this._homey.clearInterval(this._interval);
    this._firstTickTimer = null;
    this._interval = null;
  }

}

module.exports = { MoldRiskTracker };
