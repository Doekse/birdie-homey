'use strict';

const BirdieTuyaDevice = require('../../lib/BirdieTuyaDevice');

module.exports = class MyDevice extends BirdieTuyaDevice {
  /**
   * onInit is called when the device is initialized.
   */
  async onInit() {
    await super.onInit();
    this.log('Birdie Podium Device has been initialized');
  }
};
