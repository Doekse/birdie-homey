'use strict';

const Homey = require('homey');

const { widgetState } = require('./widgets');

/** The folders in widgets/. */
const WIDGET_IDS = Object.freeze(['room-health', 'co2', 'temperature', 'humidity', 'mold-risk']);

/**
 * Capabilities with a custom "<capability> is on" condition card of the same id.
 * The Birdie Pro has the mold risk and room health alarms, the Podium the two filter alarms.
 */
const ALARM_CONDITION_CARDS = Object.freeze([
  'alarm_mold_risk',
  'alarm_room_health',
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
    this.registerWidgets();
    this.log('BirdieApp has been initialized');
  }

  /** The dashboard widgets let the user pick one of the Birdie Pros of this app. */
  registerWidgets() {
    // Widgets do not run on Homey Cloud
    if (this.homey.platform === 'cloud') return;

    for (const id of WIDGET_IDS) {
      this.homey.dashboards.getWidget(id).registerSettingAutocompleteListener('device', (query) => {
        const needle = query.toLowerCase();
        return this.getBirdieProDevices()
          .filter((device) => device.getName().toLowerCase().includes(needle))
          .map((device) => ({ name: device.getName(), id: device.getData().id }));
      });
    }
  }

  /** @returns {import('homey').Device[]} */
  getBirdieProDevices() {
    return this.homey.drivers.getDriver('birdie-pro').getDevices();
  }

  /**
   * What a widget shows for the Birdie Pro it was set up with.
   * @param {string | undefined} deviceId The `data.id` of the device
   * @returns {ReturnType<typeof widgetState>}
   */
  getWidgetState(deviceId) {
    const device = this.getBirdieProDevices().find((candidate) => candidate.getData().id === deviceId);
    if (!device) return widgetState(null);
    const roomHealthOverview = device.climate?.roomHealthOverview();
    return widgetState({
      available: device.getAvailable(),
      co2: device.getCapabilityValue('measure_co2'),
      temperature: device.getCapabilityValue('measure_temperature'),
      humidity: device.getCapabilityValue('measure_humidity'),
      birdieState: device.getBirdieState(),
      alarmCo2: device.getCapabilityValue('alarm_co2'),
      roomHealth: roomHealthOverview?.now?.score,
      roomHealthLevel: device.getCapabilityValue('level_room_health'),
      roomHealthOverview,
      moldMushrooms: device.getMoldMushrooms(),
      updatedAt: device.getLastReportAt(),
    });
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
