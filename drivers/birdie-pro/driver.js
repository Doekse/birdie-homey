'use strict';

const BirdieBLEDriver = require('../../lib/BirdieBLEDriver');

module.exports = class MyDriver extends BirdieBLEDriver {
  /**
   * onInit is called when the driver is initialized.
   */
  async onInit() {
    await super.onInit();
    this.log('Birdie Pro Driver has been initialized');
  }
};
