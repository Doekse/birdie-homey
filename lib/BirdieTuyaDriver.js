'use strict';

const Homey = require('homey');

const { BirdieTuyaDiscovery } = require('./Tuya/discovery');
const { BirdieTuyaPairing } = require('./Tuya/pairing');
const { registerAlarmCondition } = require('./Utils/flow');

/**
 * Podium driver: owns the shared UDP listener and creates pair/repair sessions.
 * It does not own a purifier TCP connection.
 */
module.exports = class BirdieTuyaDriver extends Homey.Driver {

  async onInit() {
    this._registerFlowCards();

    this._discovery = new BirdieTuyaDiscovery({
      log: (...args) => this.log(...args),
    });
    this._onDiscovered = this._onDiscovered.bind(this);
    this._discovery.on('device', this._onDiscovered);

    try {
      await this._discovery.start();
    } catch (error) {
      this.error('Failed to start Podium discovery', error);
    }
  }

  /**
   * Custom alarm wording and the filter-reset action; system cards cover the rest.
   * @private
   */
  _registerFlowCards() {
    this.homey.flow.getActionCard('reset_filter').registerRunListener(async (args) => {
      await args.device.resetFilter();
    });

    registerAlarmCondition(this.homey, 'alarm_filter_replacement');
    registerAlarmCondition(this.homey, 'alarm_filter_contact');
  }

  /**
   * @returns {BirdieTuyaDiscovery}
   */
  getDiscovery() {
    return this._discovery;
  }

  /**
   * @param {import('homey').PairSession} session
   * @returns {Promise<void>}
   */
  async onPair(session) {
    const pairing = new BirdieTuyaPairing(this);
    await pairing.pair(session);
  }

  /**
   * @param {import('homey').PairSession} session
   * @param {import('./BirdieTuyaDevice')} device
   * @returns {Promise<void>}
   */
  async onRepair(session, device) {
    const pairing = new BirdieTuyaPairing(this);
    await pairing.repair(session, device);
  }

  /**
   * Forward a new IP from LAN broadcasts to the matching paired device.
   * Broadcasts repeat, so an unchanged address does nothing.
   * @param {import('./Tuya/discovery').DiscoveredDevice} discovered
   * @private
   */
  _onDiscovered({ deviceId, host }) {
    const device = this.getDevices().find((candidate) => candidate.getData().id === deviceId);
    if (!device || !host || host === device.getConnection().host) return;

    // The session owns availability; marking the device down here could stick
    // while the session stays connected and never reports up again.
    device.setConnection({ host }).catch((error) => {
      this.error(`Failed to apply discovery update for ${deviceId}`, error);
    });
  }

  async onUninit() {
    if (this._discovery) {
      this._discovery.off('device', this._onDiscovered);
      await this._discovery.stop();
    }
    this.log('BirdieTuyaDriver is being uninitialized');
  }

};
