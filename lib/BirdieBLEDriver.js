'use strict';

const Homey = require('homey');

const { decodeName } = require('./BLE/gatt');

module.exports = class BirdieBLEDriver extends Homey.Driver {

  /**
   * Matches devices by advertised local name because the Birdie Pro does not
   * include service UUIDs in its advertisement packets. Firmware 1.7.0+ advertises
   * "Pro-" + its full MAC address; it is listed as "Birdie Pro-XX:XX" like before.
   */
  async onPairListDevices() {
    const advertisements = await this.homey.ble.discover();
    const byUuid = new Map();

    for (const advertisement of advertisements) {
      const name = decodeName(advertisement?.localName);
      if (advertisement?.uuid && name && !byUuid.has(advertisement.uuid)) {
        byUuid.set(advertisement.uuid, {
          name,
          data: { id: advertisement.uuid },
          store: { peripheralUuid: advertisement.uuid },
        });
      }
    }

    this.log(`Found ${byUuid.size} Birdie Pro in ${advertisements.length} advertisement(s)`);
    return [...byUuid.values()];
  }

};
