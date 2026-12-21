'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { BIRDIE_STATE } = require('../lib/BLE/constants');
const widgets = require('../lib/widgets');

test('temperature zones follow the 20–24 °C ideal range with a 2 degree margin', () => {
  const zone = (c) => widgets.temperatureView(c).zone;
  assert.equal(zone(17.9), 'out_low');
  assert.equal(zone(18), 'ok_low');
  assert.equal(zone(19.9), 'ok_low');
  assert.equal(zone(20), 'ideal');
  assert.equal(zone(24), 'ideal');
  assert.equal(zone(24.1), 'ok_high');
  assert.equal(zone(26), 'ok_high');
  assert.equal(zone(26.1), 'out_high');
});

test('the thermometer fills to temperature / 40 and stays inside the container', () => {
  assert.equal(widgets.temperatureView(22).fill, 55);
  assert.equal(widgets.temperatureView(-5).fill, 0);
  assert.equal(widgets.temperatureView(55).fill, 100);
  assert.equal(widgets.temperatureView(22).color, '#00FF00');
});

test('humidity zones follow the 40–60 % ideal range with a 5 point margin', () => {
  const zone = (rh) => widgets.humidityView(rh).zone;
  assert.equal(zone(34), 'out_low');
  assert.equal(zone(35), 'ok_low');
  assert.equal(zone(40), 'ideal');
  assert.equal(zone(60), 'ideal');
  assert.equal(zone(65), 'ok_high');
  assert.equal(zone(66), 'out_high');
  assert.equal(widgets.humidityView(48).fill, 48);
});

test('missing readings give no view', () => {
  assert.equal(widgets.temperatureView(null), null);
  assert.equal(widgets.humidityView(undefined), null);
  assert.equal(widgets.co2View(NaN, BIRDIE_STATE.UP), null);
  assert.equal(widgets.roomHealthView(null, null), null);
});

test('CO2 headline follows the reading while the bird is up', () => {
  assert.equal(widgets.co2View(642, BIRDIE_STATE.UP).headline, 'keep_calm');
  assert.equal(widgets.co2View(799, BIRDIE_STATE.UP).headline, 'keep_calm');
  assert.equal(widgets.co2View(800, BIRDIE_STATE.UP).headline, 'getting_stuffy');
  assert.equal(widgets.co2View(999, BIRDIE_STATE.UP).headline, 'getting_stuffy');
  assert.equal(widgets.co2View(1000, BIRDIE_STATE.UP).headline, 'open_windows');
});

test('a bird that is down always says to open the windows', () => {
  const view = widgets.co2View(700, BIRDIE_STATE.DOWN);
  assert.equal(view.bird, 'down');
  assert.equal(view.headline, 'open_windows');
});

test('the cool-down bird keeps the headline of the reading', () => {
  const view = widgets.co2View(812, BIRDIE_STATE.COOLDOWN);
  assert.equal(view.bird, 'cooldown');
  assert.equal(view.headline, 'getting_stuffy');
});

test('an unknown bird state is shown as up', () => {
  assert.equal(widgets.co2View(500, null).bird, 'up');
});

test('the CO2 marker sits on the 400–1600 ppm bar', () => {
  assert.equal(widgets.co2View(400, 0).position, 0);
  assert.equal(widgets.co2View(1000, 0).position, 50);
  assert.ok(Math.abs(widgets.co2View(642, 0).position - 20.1666) < 0.01);
  assert.equal(widgets.co2View(3000, 1).position, 100);
  assert.equal(widgets.co2View(100, 0).position, 0);
});

test('room health bands: green from 75, yellow from 50, orange below', () => {
  assert.equal(widgets.roomHealthView(75, 'pretty_good').band, 'good');
  assert.equal(widgets.roomHealthView(74.6, 'pretty_good').band, 'ok');
  assert.equal(widgets.roomHealthView(50, 'not_great').band, 'ok');
  assert.equal(widgets.roomHealthView(49, 'act_now').band, 'poor');
  assert.equal(widgets.roomHealthView(77.6, 'pretty_good').score, 78);
});

test('widgetState of an unknown device says it was not found', () => {
  const state = widgets.widgetState(null);
  assert.equal(state.found, false);
  assert.equal(state.co2, null);
});

test('a device that is not connected shows no readings but keeps the room health', () => {
  const state = widgets.widgetState({
    available: false, co2: 600, temperature: 21, humidity: 50, birdieState: 0, roomHealth: 80, roomHealthLevel: 'pretty_good',
  });
  assert.equal(state.found, true);
  assert.equal(state.available, false);
  assert.equal(state.co2, null);
  assert.equal(state.temperature, null);
  assert.equal(state.humidity, null);
  assert.equal(state.roomHealth.score, 80);
});

test('a connected device shows everything', () => {
  const state = widgets.widgetState({
    available: true, co2: 600, temperature: 21, humidity: 50, birdieState: 0, roomHealth: 80, roomHealthLevel: 'pretty_good',
  });
  assert.equal(state.co2.headline, 'keep_calm');
  assert.equal(state.temperature.zone, 'ideal');
  assert.equal(state.humidity.zone, 'ideal');
  assert.equal(state.roomHealth.band, 'good');
});

test('before the bird state is known, the CO2 alarm decides between down and up', () => {
  const bird = (alarmCo2, birdieState = null) => widgets.widgetState({
    available: true, co2: 700, temperature: 21, humidity: 50, birdieState, alarmCo2, roomHealth: null, roomHealthLevel: null,
  }).co2.bird;
  assert.equal(bird(true), 'down');
  assert.equal(bird(false), 'up');
  assert.equal(bird(true, BIRDIE_STATE.COOLDOWN), 'cooldown');
});

test('mold risk shows mushrooms out of 12 with the app message for the range', () => {
  assert.equal(widgets.moldView(1).message, 'no_worries');
  assert.equal(widgets.moldView(3).message, 'no_worries');
  assert.equal(widgets.moldView(4).message, 'moving_in');
  assert.equal(widgets.moldView(6).message, 'moving_in');
  assert.equal(widgets.moldView(7).message, 'dream_destination');
  assert.equal(widgets.moldView(12).mushrooms, 12);
  assert.equal(widgets.moldView(12).total, 12);
  assert.equal(widgets.moldView(40).mushrooms, 12);
  assert.equal(widgets.moldView(null), null);
});

test('the mold risk and update time stay available when the sensor is not connected', () => {
  const state = widgets.widgetState({
    available: false, co2: 600, temperature: 21, humidity: 50, birdieState: 0, alarmCo2: false, roomHealth: 80, roomHealthLevel: 'pretty_good', moldMushrooms: 5, updatedAt: 1700000000000,
  });
  assert.equal(state.mold.mushrooms, 5);
  assert.equal(state.updatedAt, 1700000000000);
  assert.equal(state.co2, null);
});

const roomHealth = require('../lib/BLE/roomHealth');

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);

/** Eight days of hourly readings that never change. */
function steady(co2, temp, hum) {
  const rows = [];
  for (let t = NOW - 8 * 24 * HOUR; t <= NOW; t += HOUR) {
    rows.push({
      t, co2, temp, hum,
    });
  }
  return rows;
}

const adviceFor = (co2, temp, hum) => widgets.adviceFor(roomHealth.roomHealthDetailsAt(steady(co2, temp, hum), NOW));

test('the advice names the sub-score that costs the most points', () => {
  assert.deepEqual(adviceFor(1500, 22, 50), { kicker: 'focus_co2', title: 'air_out_more' });
  assert.deepEqual(adviceFor(600, 15, 50), { kicker: 'focus_temperature', title: 'warmer' });
  assert.deepEqual(adviceFor(600, 27, 50), { kicker: 'focus_temperature', title: 'cooler' });
  assert.deepEqual(adviceFor(600, 22, 30), { kicker: 'focus_humidity', title: 'add_moisture' });
  assert.deepEqual(adviceFor(600, 22, 78), { kicker: 'focus_humidity', title: 'air_out_cooking' });
});

test('nothing is singled out when all three are on track', () => {
  assert.deepEqual(adviceFor(600, 22, 50), { kicker: 'on_track', title: 'on_track' });
});

test('there is no advice without readings', () => {
  assert.equal(widgets.adviceFor(null), null);
  assert.equal(roomHealth.roomHealthDetailsAt([], NOW), null);
});

test('the change since yesterday is in points, and unknown without yesterday', () => {
  const overview = { now: null, yesterday: { score: 77 } };
  assert.equal(widgets.roomHealthView(80, 'pretty_good', overview).change, 3);
  assert.equal(widgets.roomHealthView(75, 'pretty_good', overview).change, -2);
  assert.equal(widgets.roomHealthView(77, 'pretty_good', overview).change, 0);
  assert.equal(widgets.roomHealthView(80, 'pretty_good', { now: null, yesterday: null }).change, null);
  assert.equal(widgets.roomHealthView(80, 'pretty_good').change, null);
});
