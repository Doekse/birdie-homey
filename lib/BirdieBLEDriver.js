'use strict';

const Homey = require('homey');

const { BIRDIE_NAME_PREFIX } = require('./BLE/constants');
const { registerAlarmCondition } = require('./Utils/flow');

module.exports = class BirdieBLEDriver extends Homey.Driver {

  async onInit() {
    this.homey.flow.getConditionCard('measure_mold_risk_is').registerRunListener(
      (args) => args.device.getStoreValue('moldRiskBand') === args.band,
    );
    registerAlarmCondition(this.homey, 'alarm_mold_risk');
  }

  /**
   * Matches devices by advertised local name because the Birdie Pro does not
   * include service UUIDs in its advertisement packets.
   */
  async onPairListDevices() {
    const advertisements = await this.homey.ble.discover();
    const byUuid = new Map();

    for (const advertisement of advertisements) {
      const name = advertisement?.localName?.trim() || '';
      if (advertisement?.uuid && name.startsWith(BIRDIE_NAME_PREFIX) && !byUuid.has(advertisement.uuid)) {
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
