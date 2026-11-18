'use strict';

const Homey = require('homey');

/**
 * Paired Podium. Capability mapping lands in a later change; this class already
 * owns connection settings so pair/repair and discovery IP updates can persist.
 */
module.exports = class BirdieTuyaDevice extends Homey.Device {

  async onInit() {
    this.log('BirdieTuyaDevice has been initialized');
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
      protocolVersion: String(this.getSetting('protocolVersion') || 'auto'),
    };
  }

  /**
   * Persist address/key/version from repair after a successful probe.
   * @param {{
   *   host?: string,
   *   localKey?: string,
   *   protocolVersion?: string,
   * }} changes
   * @returns {Promise<void>}
   */
  async applyConnection(changes = {}) {
    /** @type {Record<string, string>} */
    const settings = {};

    if (typeof changes.host === 'string' && changes.host) {
      settings.host = changes.host;
    }

    if (typeof changes.localKey === 'string' && changes.localKey) {
      await this.setStoreValue('localKey', changes.localKey);
    }

    if (typeof changes.protocolVersion === 'string' && changes.protocolVersion) {
      settings.protocolVersion = changes.protocolVersion;
    }

    if (Object.keys(settings).length > 0) {
      await this.setSettings(settings);
    }
  }

  /**
   * Update the stored host when a broadcast announces a new IP.
   * @param {{ host: string }} discovered
   * @returns {Promise<void>}
   */
  async onDiscoveryAddress(discovered) {
    const host = typeof discovered.host === 'string' ? discovered.host.trim() : '';
    if (!host || host === this.getConnection().host) return;
    await this.applyConnection({ host });
  }

};
