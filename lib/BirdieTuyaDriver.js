'use strict';

const Homey = require('homey');

const { MODEL_NAME } = require('./Tuya/constants');
const { BirdieTuyaDiscovery } = require('./Tuya/discovery');
const {
  MANUAL_ID, localIp, listPodiums, readForm, connectPodium,
} = require('./Tuya/pairing');

/**
 * Podium driver: owns the shared UDP listener and the pair and repair views.
 * It does not own a purifier TCP connection.
 */
module.exports = class BirdieTuyaDriver extends Homey.Driver {

  async onInit() {
    this._discovery = new BirdieTuyaDiscovery({
      log: (...args) => this.log(...args),
      localIp: () => localIp(this.homey),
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
   * List → loading → configure_manual → add_device. The key is needed before
   * the first connection, so every row opens the same form; a heard Podium
   * fills in its id and address.
   * @param {import('homey').PairSession} session
   * @returns {Promise<void>}
   */
  async onPair(session) {
    /** The chosen row: a heard Podium, or nothing known for the manual row. */
    let selected = {};
    /** The device to create, once the Podium accepted the id and key. */
    let paired = null;

    session.setHandler('list_devices', () => listPodiums(this));
    session.setHandler('list_devices_selection', async ([row]) => {
      selected = row.data.id === MANUAL_ID
        ? {}
        : { deviceId: row.data.id, host: row.store.host, versionHint: row.store.versionHint };
    });
    session.setHandler('showView', async (viewId) => {
      if (viewId === 'loading') await session.showView('configure_manual');
    });
    session.setHandler('get_connection', async () => ({
      device_id: selected.deviceId || '',
      host: selected.host || '',
    }));
    session.setHandler('configure_manual', async (data) => {
      const attempt = readForm(this, data, selected);
      const { host, version } = await connectPodium(this, attempt);
      paired = {
        name: MODEL_NAME,
        data: { id: attempt.deviceId },
        store: { localKey: attempt.localKey, protocolVersion: version },
        settings: { deviceId: attempt.deviceId, host },
      };
      return 'add_device';
    });
    session.setHandler('get_device', async () => paired);
  }

  /**
   * Maintenance → configure_manual: a new address, and a new key only if it changed.
   * @param {import('homey').PairSession} session
   * @param {import('./BirdieTuyaDevice')} device
   * @returns {Promise<void>}
   */
  async onRepair(session, device) {
    session.setHandler('get_connection', async () => {
      const { deviceId, host } = device.getConnection();
      return { device_id: deviceId, host };
    });
    session.setHandler('configure_manual', async (data) => {
      const known = Object.assign(device.getConnection(), { versionHint: device.getVersionHint() });
      const attempt = readForm(this, data, known);
      const { host, version } = await connectPodium(this, attempt);
      await device.setConnection({ host, localKey: attempt.localKey, protocolVersion: version });
      return null;
    });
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
