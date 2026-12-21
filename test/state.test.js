'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { capabilityUpdates } = require('../lib/Tuya/state');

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

describe('capabilityUpdates', () => {
  it('maps a full synthetic status report', () => {
    assert.deepEqual(capabilityUpdates(PURIFIER_DPS), {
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

  it('keeps PM2.5 and air quality when the sensor is healthy', () => {
    const updates = capabilityUpdates(WORKING_SENSOR_DPS);
    assert.equal(updates.measure_pm25, 1);
    assert.equal(updates.level_aqi, 'good');
    assert.equal(updates.alarm_problem, false);
    assert.equal(updates.measure_hepa_filter, 99);
  });

  it('hides PM2.5 and air quality when the sensor is broken', () => {
    assert.deepEqual(capabilityUpdates(REAL_DEVICE_DPS), {
      onoff: true,
      fan_mode: 'auto',
      measure_hepa_filter: 90,
      measure_hepa_filter_time: 80,
      alarm_filter_replacement: false,
      alarm_filter_contact: false,
      alarm_problem: true,
    });
  });
});

describe('mode decoding', () => {
  const cases = [
    ['auto', 'auto', undefined],
    ['sleep', 'sleep', undefined],
    ['manual1', 'manual', 1],
    ['manual4', 'manual', 4],
    ['manual5', undefined, undefined],
    ['manual', undefined, undefined],
    ['manual-1', undefined, undefined],
    ['turbo', undefined, undefined],
    [3, undefined, undefined],
    [null, undefined, undefined],
  ];

  for (const [value, mode, speed] of cases) {
    it(`maps ${JSON.stringify(value)} to fan_mode=${mode} fan_speed=${speed}`, () => {
      const updates = capabilityUpdates({ 3: value });
      assert.deepEqual([updates.fan_mode, updates.fan_speed], [mode, speed]);
    });
  }
});

describe('filter lifetime', () => {
  const cases = [
    [{ 105: 1000, 106: 0 }, 100, 0],
    [{ 105: 1000, 106: 1000 }, 0, 0],
    [{ 105: 1000, 106: 1500 }, 0, 0],
    [{ 105: 0, 106: 0 }, undefined, 0],
    [{ 105: 1000 }, undefined, undefined],
    [{ 105: '1000', 106: 0 }, undefined, undefined],
    // Whole days only: a partial day does not count as one more.
    [{ 105: 129600, 106: 129600 - 1439 }, 1, 0],
    [{ 105: 129600, 106: 129600 - 1440 }, 1, 1],
    // Real filter total, exact .5% — Python half-to-even, not Math.round.
    [{ 105: 129600, 106: 129600 - 648 }, 0, 0],
    [{ 105: 129600, 106: 129600 - 1944 }, 2, 1],
    [{ 105: 129600, 106: 129600 - 3240 }, 2, 2],
  ];

  for (const [dps, life, days] of cases) {
    it(`life=${life} days=${days} for ${JSON.stringify(dps)}`, () => {
      const updates = capabilityUpdates(dps);
      assert.deepEqual([updates.measure_hepa_filter, updates.measure_hepa_filter_time], [life, days]);
    });
  }
});

describe('unexpected values', () => {
  const cases = [
    ['1', 'true', 'onoff', undefined],
    ['1', 1, 'onoff', undefined],
    ['2', true, 'measure_pm25', undefined],
    ['2', 35.0, 'measure_pm25', 35],
    ['21', 'excellent', 'level_aqi', undefined],
    ['107', true, 'alarm_filter_replacement', true],
    ['109', false, 'alarm_filter_contact', true],
    ['109', true, 'alarm_filter_contact', false],
    ['111', 'ocp', 'alarm_problem', true],
    ['111', 'smoke', 'alarm_problem', undefined],
    ['111', ['fan'], 'alarm_problem', undefined],
  ];

  for (const [dp, value, capability, expected] of cases) {
    it(`DP ${dp}=${JSON.stringify(value)} → ${capability}=${JSON.stringify(expected)}`, () => {
      const dps = {};
      dps[dp] = value;
      assert.equal(capabilityUpdates(dps)[capability], expected);
    });
  }
});
