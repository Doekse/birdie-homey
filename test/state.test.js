'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  BirdieTuyaState,
  looksLikePodium,
  powerDps,
  modeDps,
  fanSpeedDps,
  resetFilterDps,
  filterRemainingDays,
  capabilityUpdatesFromState,
} = require('../lib/Tuya/state');

/** Synthetic full status report (matches ha-birdie PURIFIER_DPS). */
const PURIFIER_DPS = {
  1: true,
  2: 12,
  3: 'auto',
  21: 'good',
  105: 129600,
  106: 32400,
  107: false,
  109: true,
  110: '1.2',
  111: 'normal',
};

/** Real unit with a broken PM2.5 sensor. */
const REAL_DEVICE_DPS = {
  1: true,
  2: 1,
  3: 'auto',
  21: 'good',
  105: 129600,
  106: 13311,
  107: false,
  109: true,
  110: 'HW1.0.0',
  111: 'pm25',
};

/** Real unit with a working PM2.5 sensor. */
const WORKING_SENSOR_DPS = {
  1: true,
  2: 1,
  3: 'auto',
  21: 'good',
  105: 129600,
  106: 1748,
  107: false,
  109: true,
  110: '1.0.0',
  111: 'normal',
};

const MANUAL2_OFF_DPS = {
  1: false,
  2: 1,
  3: 'manual2',
  21: 'good',
  105: 129600,
  106: 13311,
  107: false,
  109: true,
  110: 'HW1.0.0',
  111: 'pm25',
};

const TURBO_MODE_DPS = {
  1: true,
  2: 1,
  3: 'turbo',
  21: 'good',
  105: 129600,
  106: 13311,
  107: false,
  109: true,
  110: 'HW1.0.0',
  111: 'pm25',
};

const NON_BOOL_SWITCH_DPS = {
  1: 1,
  2: 1,
  3: 'auto',
  21: 'good',
  105: 129600,
  106: 13311,
  107: false,
  109: true,
  110: 'HW1.0.0',
  111: 'pm25',
};

const WITH_UNKNOWN_DP = {
  1: true,
  2: 12,
  3: 'auto',
  21: 'good',
  105: 129600,
  106: 32400,
  107: false,
  109: true,
  110: '1.2',
  111: 'normal',
  150: 7,
};

const LIGHT_DPS = {
  20: true, 21: 'white', 22: 1000, 23: 0, 24: '000003e803e8',
};
const OLD_LIGHT_DPS = {
  1: true, 2: 'white', 3: 255, 4: 0,
};
const PLUG_DPS = {
  1: true, 9: 0, 18: 0, 19: 0, 20: 2301,
};
const OTHER_FAN_DPS = {
  1: true, 3: 'auto', 4: '1',
};

/**
 * @param {() => unknown} fn
 */
function assertCommandError(fn) {
  assert.throws(fn, (error) => error instanceof Error && error.name === 'CommandError');
}

describe('BirdieTuyaState.fromDps', () => {
  it('decodes a full synthetic status report', () => {
    const state = BirdieTuyaState.fromDps(PURIFIER_DPS);
    assert.equal(state.power, true);
    assert.equal(state.mode, 'auto');
    assert.equal(state.fanSpeed, null);
    assert.equal(state.pm25, 12);
    assert.equal(state.airQuality, 'good');
    assert.equal(state.filterLifePercent, 75);
    assert.equal(state.filterRemainingMinutes, 97200);
    assert.equal(state.filterReplaceNeeded, false);
    assert.equal(state.filterCoverOpen, false);
    assert.equal(state.hardwareVersion, '1.2');
    assert.equal(state.fault, 'none');
    assert.equal(state.hasFault, false);
    assert.equal(state.reported('1', '3'), true);
    assert.equal(state.reported('999'), false);
  });

  it('keeps PM2.5 and air quality when the sensor is healthy', () => {
    const state = BirdieTuyaState.fromDps(WORKING_SENSOR_DPS);
    assert.equal(state.pm25, 1);
    assert.equal(state.airQuality, 'good');
    assert.equal(state.fault, 'none');
    assert.equal(state.filterLifePercent, 99);
  });

  it('hides PM2.5 and air quality when the sensor is broken', () => {
    const state = BirdieTuyaState.fromDps(REAL_DEVICE_DPS);
    assert.equal(state.power, true);
    assert.equal(state.mode, 'auto');
    assert.equal(state.pm25, null);
    assert.equal(state.airQuality, null);
    assert.equal(state.filterLifePercent, 90);
    assert.equal(state.filterRemainingMinutes, 116289);
    assert.equal(state.filterReplaceNeeded, false);
    assert.equal(state.filterCoverOpen, false);
    assert.equal(state.hardwareVersion, 'HW1.0.0');
    assert.equal(state.fault, 'pm25_sensor');
    assert.equal(state.reported('108'), false);
  });

  it('keeps unknown DPs as reported', () => {
    const state = BirdieTuyaState.fromDps(WITH_UNKNOWN_DP);
    assert.equal(state.dps['150'], 7);
  });
});

describe('mode decoding', () => {
  const cases = [
    ['auto', 'auto', null],
    ['sleep', 'sleep', null],
    ['manual1', 'manual', 1],
    ['manual4', 'manual', 4],
    ['manual5', null, null],
    ['manual', null, null],
    ['manual-1', null, null],
    ['turbo', null, null],
    [3, null, null],
    [null, null, null],
  ];

  for (const [value, mode, speed] of cases) {
    it(`maps ${JSON.stringify(value)} to mode=${mode} speed=${speed}`, () => {
      const state = BirdieTuyaState.fromDps({ 3: value });
      assert.deepEqual([state.mode, state.fanSpeed], [mode, speed]);
    });
  }
});

describe('filter lifetime', () => {
  const cases = [
    [{ 105: 1000, 106: 0 }, 100, 1000],
    [{ 105: 1000, 106: 1000 }, 0, 0],
    [{ 105: 1000, 106: 1500 }, 0, 0],
    [{ 105: 0, 106: 0 }, null, 0],
    [{ 105: 1000 }, null, null],
    [{ 105: '1000', 106: 0 }, null, null],
    // Real filter total, exact .5% — Python half-to-even, not Math.round.
    [{ 105: 129600, 106: 129600 - 648 }, 0, 648],
    [{ 105: 129600, 106: 129600 - 1944 }, 2, 1944],
    [{ 105: 129600, 106: 129600 - 3240 }, 2, 3240],
  ];

  for (const [dps, life, remaining] of cases) {
    it(`life=${life} remaining=${remaining} for ${JSON.stringify(dps)}`, () => {
      const state = BirdieTuyaState.fromDps(dps);
      assert.deepEqual(
        [state.filterLifePercent, state.filterRemainingMinutes],
        [life, remaining],
      );
    });
  }
});

describe('unexpected values', () => {
  const cases = [
    ['1', 'true', 'power', null],
    ['1', 1, 'power', null],
    ['2', true, 'pm25', null],
    ['2', 35.0, 'pm25', 35],
    ['21', 'excellent', 'airQuality', null],
    ['107', true, 'filterReplaceNeeded', true],
    ['109', false, 'filterCoverOpen', true],
    ['109', true, 'filterCoverOpen', false],
    ['110', '', 'hardwareVersion', null],
    ['111', 'ocp', 'fault', 'overcurrent'],
    ['111', 'smoke', 'fault', null],
    ['111', ['fan'], 'fault', null],
  ];

  for (const [dp, value, field, expected] of cases) {
    it(`DP ${dp}=${JSON.stringify(value)} → ${field}=${JSON.stringify(expected)}`, () => {
      const dps = {};
      dps[dp] = value;
      assert.equal(BirdieTuyaState.fromDps(dps)[field], expected);
    });
  }
});

describe('commands', () => {
  it('builds power, mode, fan speed, and filter reset DPS', () => {
    assert.deepEqual(powerDps(false), { 1: false });
    assert.deepEqual(modeDps('sleep'), { 3: 'sleep' });
    assert.deepEqual(fanSpeedDps(3), { 3: 'manual3' });
    assert.deepEqual(resetFilterDps(), { 108: true });
  });

  it('rejects invalid mode values', () => {
    for (const bad of ['manual', 'manual2', 'turbo']) {
      assertCommandError(() => modeDps(bad));
    }
  });

  it('rejects invalid fan speeds', () => {
    for (const bad of [0, 5, true, 2.5]) {
      assertCommandError(() => fanSpeedDps(/** @type {number} */ (bad)));
    }
  });
});

describe('looksLikePodium', () => {
  const cases = [
    [PURIFIER_DPS, true],
    [REAL_DEVICE_DPS, true],
    [WORKING_SENSOR_DPS, true],
    [MANUAL2_OFF_DPS, true],
    [{}, true],
    [LIGHT_DPS, false],
    [OLD_LIGHT_DPS, false],
    [PLUG_DPS, false],
    [OTHER_FAN_DPS, false],
    [TURBO_MODE_DPS, false],
    [NON_BOOL_SWITCH_DPS, false],
  ];

  for (const [dps, expected] of cases) {
    it(`${expected ? 'accepts' : 'refuses'} ${JSON.stringify(dps)}`, () => {
      assert.equal(looksLikePodium(dps), expected);
    });
  }
});

describe('filterRemainingDays', () => {
  it('converts minutes to whole days without rounding up', () => {
    assert.equal(filterRemainingDays(97200), 67);
    assert.equal(filterRemainingDays(1439), 0);
    assert.equal(filterRemainingDays(1440), 1);
    assert.equal(filterRemainingDays(null), null);
  });
});

describe('capabilityUpdatesFromState', () => {
  it('maps a healthy report onto Homey capability ids', () => {
    const updates = capabilityUpdatesFromState(BirdieTuyaState.fromDps(PURIFIER_DPS));
    assert.deepEqual(updates, {
      onoff: true,
      fan_mode: 'auto',
      measure_pm25: 12,
      level_aqi: 'good',
      measure_hepa_filter: 75,
      measure_hepa_filter_time: 67,
      alarm_filter_replacement: false,
      alarm_filter_contact: false,
      alarm_problem: false,
    });
  });

  it('omits PM2.5, AQI, and fan_speed when those readings are absent', () => {
    const updates = capabilityUpdatesFromState(BirdieTuyaState.fromDps(REAL_DEVICE_DPS));
    assert.equal(Object.prototype.hasOwnProperty.call(updates, 'measure_pm25'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(updates, 'level_aqi'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(updates, 'fan_speed'), false);
    assert.equal(updates.alarm_problem, true);
    assert.equal(updates.measure_hepa_filter_time, 80);
  });

  it('includes fan_speed only for a manual mode report', () => {
    const dps = {};
    for (const key of Object.keys(PURIFIER_DPS)) {
      dps[key] = PURIFIER_DPS[key];
    }
    dps['3'] = 'manual2';
    const updates = capabilityUpdatesFromState(BirdieTuyaState.fromDps(dps));
    assert.equal(updates.fan_mode, 'manual');
    assert.equal(updates.fan_speed, 2);
  });
});
