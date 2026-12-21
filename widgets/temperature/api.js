'use strict';

module.exports = {
  async getState({ homey, query }) {
    return homey.app.getWidgetState(query.deviceId);
  },
};
