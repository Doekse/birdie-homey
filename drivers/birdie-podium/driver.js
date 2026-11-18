'use strict';

const BirdieTuyaDriver = require('../../lib/BirdieTuyaDriver');

module.exports = class MyDriver extends BirdieTuyaDriver {
  /**
   * onInit is called when the driver is initialized.
   */
  async onInit() {
    await super.onInit();
    this.log('Birdie Podium Driver has been initialized');
  }
};
