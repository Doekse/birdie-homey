'use strict';

const Homey = require('homey');

const { BirdieTuyaDiscovery } = require('./Tuya/discovery');
const { BirdieTuyaPairing } = require('./Tuya/pairing');

/**
 * Podium driver: owns the shared UDP listener and creates pair/repair sessions.
 * It does not own a purifier TCP connection.
 */
module.exports = class BirdieTuyaDriver extends Homey.Driver {

  async onInit() {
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
   * @param {import('./Tuya/discovery').DiscoveredDevice} discovered
   * @private
   */
  _onDiscovered(discovered) {
    const device = this.getDevices().find(
      (candidate) => String(candidate.getData().id || '') === discovered.deviceId,
    );
    if (!device || typeof device.onDiscoveryAddress !== 'function') return;

    device.onDiscoveryAddress(discovered).catch(async (error) => {
      this.error(`Failed to apply discovery update for ${discovered.deviceId}`, error);
      try {
        await device.setUnavailable(this.homey.__('errors.discovery_ip_update_failed'));
      } catch (_) {
        // Device may already be deleted.
      }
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
