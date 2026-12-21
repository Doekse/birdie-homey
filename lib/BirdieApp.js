'use strict';

const Homey = require('homey');

/**
 * Capabilities with a custom "<capability> is on" condition card of the same id.
 * The Birdie Pro has the mold risk alarm, the Podium the two filter alarms.
 */
const ALARM_CONDITION_CARDS = Object.freeze([
  'alarm_mold_risk',
  'alarm_filter_replacement',
  'alarm_filter_contact',
]);

/**
 * App wrapper for logic shared by both drivers. It registers every Flow card
 * listener, so the cards of the Birdie Pro and the Podium are in one place.
 */
module.exports = class BirdieApp extends Homey.App {
  /**
   * Registers the Flow cards and logs app startup.
   */
  async onInit() {
    this.registerActionFlowCards();
    this.registerConditionFlowCards();
    this.registerTriggerFlowCards();
    this.log('BirdieApp has been initialized');
  }

  /**
   * Flow cards are app-level, so their listeners live here and call the
   * device's own methods instead of reading its store.
   */
  registerActionFlowCards() {
    this.homey.flow.getActionCard('reset_filter').registerRunListener(async (args) => {
      await args.device.resetFilter();
    });
  }

  /** Condition cards run on the device the Flow picked. */
  registerConditionFlowCards() {
    const { flow } = this.homey;

    // The "is not" form is inverted here, by the run listener.
    for (const capabilityId of ALARM_CONDITION_CARDS) {
      flow.getConditionCard(capabilityId).registerRunListener(async (args, state) => {
        const active = args.device.getCapabilityValue(capabilityId) === true;
        return state.inverted ? !active : active;
      });
    }

    flow.getConditionCard('measure_mold_risk_is').registerRunListener(
      (args) => args.device.getMoldRiskBand() === args.band,
    );

    flow.getConditionCard('level_room_health_is').registerRunListener(
      (args) => args.device.getCapabilityValue('level_room_health') === args.level,
    );

    // Unknown room health (no readings yet) is not below any score.
    flow.getConditionCard('measure_room_health_below').registerRunListener((args) => {
      const score = args.device.getCapabilityValue('measure_room_health');
      return typeof score === 'number' && score < args.score;
    });
  }

  /**
   * The app fetches the trigger cards a device fires itself once, and devices
   * reach them through `this.homey.app.triggers`. Only a card with an argument
   * needs a run listener.
   */
  registerTriggerFlowCards() {
    const { flow } = this.homey;

    this.triggers = {
      moldRiskIncreased: flow.getDeviceTriggerCard('measure_mold_risk_increased'),
      moldRiskDecreased: flow.getDeviceTriggerCard('measure_mold_risk_decreased'),
      roomHealthLevelChanged: flow.getDeviceTriggerCard('level_room_health_changed'),
    };

    // "Changed to [level]" fires only the Flows set to the new level.
    this.triggers.roomHealthLevelChanged.registerRunListener((args, state) => args.level === state.level);
  }

  /**
   * Explicitly handles app teardown to keep cloud lifecycle transitions visible.
   */
  async onUninit() {
    this.log('BirdieApp is being uninitialized');
  }
};
