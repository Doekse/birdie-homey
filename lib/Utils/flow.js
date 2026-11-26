'use strict';

/**
 * Runs a "<capability> is on" condition card, honoring the inverted ("is not") form.
 * @param {import('homey/lib/Homey')} homey
 * @param {string} capabilityId Card id, same as the alarm capability it reads
 */
function registerAlarmCondition(homey, capabilityId) {
  homey.flow.getConditionCard(capabilityId).registerRunListener(async (args, state) => {
    const active = args.device.getCapabilityValue(capabilityId) === true;
    return state.inverted ? !active : active;
  });
}

module.exports = { registerAlarmCondition };
