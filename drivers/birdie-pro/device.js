'use strict';

const BirdieBLEDevice = require('../../lib/BirdieBLEDevice');

module.exports = class MyDevice extends BirdieBLEDevice {
  /**
   * onInit is called when the driver is initialized.
   */
  async onInit() {
    await super.onInit();
    this.log('Birdie Pro Device has been initialized');
  }
};
