'use strict';

/*
 * What the dashboard widgets show, worked out here so the widgets only draw it.
 * The zones, colours and headlines are the Birdie app's (birdie/experimental,
 * Dec 2026): utils/comfortRanges.ts and the CO₂, temperature and humidity screens.
 */

const { BIRDIE_STATE } = require('./BLE/constants');
const {
  LABEL_IDS, WEIGHTS, TEMPERATURE, HUMIDITY,
} = require('./BLE/roomHealth');

/** Thermometer height is temperature / THERMOMETER_MAX_C of the container. */
const THERMOMETER_MAX_C = 40;

/** Left and right ends of the CO₂ zone bar, in ppm. */
const CO2_BAR = Object.freeze({ min: 400, max: 1600 });
const CO2_OK_PPM = 800;
const CO2_HIGH_PPM = 1000;

const ZONE_COLORS = Object.freeze({
  temperature: {
    out_low: '#00B8E6', ok_low: '#488EFF', ideal: '#00FF00', ok_high: '#FFBD1A', out_high: '#FF761A',
  },
  humidity: {
    out_low: '#FF761A', ok_low: '#FFBD1A', ideal: '#00FF00', ok_high: '#FFBD1A', out_high: '#FF761A',
  },
});

const ROOM_HEALTH_COLORS = Object.freeze({ good: '#00FF00', ok: '#F7CC45', poor: '#FF6A3D' });

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * @param {number} value
 * @param {{ idealLow: number, idealHigh: number, okMargin: number }} range
 * @returns {'out_low' | 'ok_low' | 'ideal' | 'ok_high' | 'out_high'}
 */
function zoneFor(value, range) {
  if (value < range.idealLow - range.okMargin) return 'out_low';
  if (value < range.idealLow) return 'ok_low';
  if (value <= range.idealHigh) return 'ideal';
  if (value <= range.idealHigh + range.okMargin) return 'ok_high';
  return 'out_high';
}

/**
 * @param {number | null} celsius
 * @returns {{ value: number, zone: string, color: string, fill: number } | null}
 */
function temperatureView(celsius) {
  if (!isNumber(celsius)) return null;
  const zone = zoneFor(celsius, TEMPERATURE);
  return {
    value: celsius,
    zone,
    color: ZONE_COLORS.temperature[zone],
    fill: clamp((celsius * 100) / THERMOMETER_MAX_C, 0, 100),
  };
}

/**
 * @param {number | null} percent
 * @returns {{ value: number, zone: string, color: string, fill: number } | null}
 */
function humidityView(percent) {
  if (!isNumber(percent)) return null;
  const zone = zoneFor(percent, HUMIDITY);
  return {
    value: percent,
    zone,
    color: ZONE_COLORS.humidity[zone],
    fill: clamp(percent, 0, 100),
  };
}

/**
 * The bird and headline. The sensor decides whether the bird is down (its CO₂
 * threshold, 1000 ppm by default); the reading decides the headline, except that
 * a bird that is down always says to open the windows.
 *
 * @param {number | null} ppm
 * @param {number | null} birdieState One of BIRDIE_STATE, or null when not known
 * @returns {{ value: number, bird: 'up' | 'down' | 'cooldown', headline: string, position: number } | null}
 */
function co2View(ppm, birdieState) {
  if (!isNumber(ppm)) return null;
  const down = birdieState === BIRDIE_STATE.DOWN;
  let zone = 'out_high';
  if (ppm < CO2_OK_PPM) zone = 'ideal';
  else if (ppm < CO2_HIGH_PPM) zone = 'ok_high';

  let headline = 'open_windows';
  if (!down && zone === 'ideal') headline = 'keep_calm';
  else if (!down && zone === 'ok_high') headline = 'getting_stuffy';

  let bird = 'up';
  if (down) bird = 'down';
  else if (birdieState === BIRDIE_STATE.COOLDOWN) bird = 'cooldown';

  return {
    value: ppm,
    bird,
    headline,
    position: clamp(((ppm - CO2_BAR.min) * 100) / (CO2_BAR.max - CO2_BAR.min), 0, 100),
  };
}

/** A weakest sub-score less than this far from perfect, in weighted points, is not worth advice. */
const ADVICE_MIN_GAP = 3;

/**
 * What the app tells the user to work on, from the 7 day averages: the sub-score
 * that costs the most points (its weight times its distance from 100). Nothing is
 * singled out at 90 or more, or when even the weakest costs less than 3 points.
 *
 * @param {{ labelId: string, subScores: object, averages: object } | null} details
 * @returns {{ kicker: string, title: string } | null} ids under widgets.room_health.advice
 */
function adviceFor(details) {
  if (!details) return null;
  let weakest = null;
  let largestGap = 0;
  for (const key of ['co2', 'temp', 'hum']) {
    const gap = WEIGHTS[key] * (100 - details.subScores[key]);
    if (gap > largestGap) {
      largestGap = gap;
      weakest = key;
    }
  }
  if (details.labelId === LABEL_IDS.EXCELLENT || largestGap < ADVICE_MIN_GAP) {
    return { kicker: 'on_track', title: 'on_track' };
  }
  if (weakest === 'co2') return { kicker: 'focus_co2', title: 'air_out_more' };
  if (weakest === 'temp') {
    return { kicker: 'focus_temperature', title: details.averages.temp > TEMPERATURE.idealHigh ? 'cooler' : 'warmer' };
  }
  return { kicker: 'focus_humidity', title: details.averages.hum > HUMIDITY.idealHigh ? 'air_out_cooking' : 'add_moisture' };
}

/**
 * @param {number | null} score 0–100
 * @param {string | null} level level_room_health id, or null
 * @param {{ now: object | null, yesterday: object | null } | undefined} [overview] roomHealthDetailsAt now and a day ago
 * @returns {{ score: number, level: string, band: 'good' | 'ok' | 'poor', color: string } | null}
 */
function roomHealthView(score, level, overview) {
  if (!isNumber(score)) return null;
  let band = 'poor';
  if (score >= 75) band = 'good';
  else if (score >= 50) band = 'ok';
  const yesterday = overview?.yesterday?.score;
  return {
    score: Math.round(score),
    level,
    band,
    color: ROOM_HEALTH_COLORS[band],
    // Points up or down since this time yesterday, as the app shows it
    change: isNumber(yesterday) ? Math.round(score) - yesterday : null,
    advice: adviceFor(overview?.now),
  };
}

/** Mushrooms at or below which the app says "no worries", and "moving in soon". */
const MOLD_NO_WORRIES_MAX = 3;
const MOLD_MOVING_IN_MAX = 6;
const MOLD_MUSHROOMS = 12;

/**
 * The mold risk as the app shows it: mushrooms out of 12 and a message for the range.
 * @param {number | null} mushrooms 1–12, or null while the risk is being calculated
 * @returns {{ mushrooms: number, total: number, message: 'no_worries' | 'moving_in' | 'dream_destination' } | null}
 */
function moldView(mushrooms) {
  if (!isNumber(mushrooms)) return null;
  const count = clamp(Math.round(mushrooms), 0, MOLD_MUSHROOMS);
  let message = 'dream_destination';
  if (count <= MOLD_NO_WORRIES_MAX) message = 'no_worries';
  else if (count <= MOLD_MOVING_IN_MAX) message = 'moving_in';
  return { mushrooms: count, total: MOLD_MUSHROOMS, message };
}

/**
 * Everything a widget needs from one Birdie Pro. A device that is not connected
 * gets no readings: its last values are old, and the widget says so instead.
 *
 * @param {{
 *   available: boolean, co2: number | null, temperature: number | null,
 *   humidity: number | null, birdieState: number | null, alarmCo2: boolean | null,
 *   roomHealth: number | null, roomHealthLevel: string | null,
 *   roomHealthOverview?: { now: object | null, yesterday: object | null },
 *   moldMushrooms: number | null, updatedAt: number | null,
 * } | null} snapshot
 * @returns {{
 *   found: boolean, available: boolean,
 *   co2: object | null, temperature: object | null, humidity: object | null, roomHealth: object | null,
 *   mold: object | null, updatedAt: number | null,
 * }}
 */
function widgetState(snapshot) {
  if (!snapshot) {
    return {
      found: false, available: false, co2: null, temperature: null, humidity: null, roomHealth: null, mold: null, updatedAt: null,
    };
  }
  const available = snapshot.available === true;
  // The exact state is only known once the Birdie has reported it; until then the alarm tells down from up
  const birdieState = snapshot.birdieState ?? (snapshot.alarmCo2 === true ? BIRDIE_STATE.DOWN : null);
  return {
    found: true,
    available,
    co2: available ? co2View(snapshot.co2, birdieState) : null,
    temperature: available ? temperatureView(snapshot.temperature) : null,
    humidity: available ? humidityView(snapshot.humidity) : null,
    // The score is calculated from stored readings, so it stays useful offline
    roomHealth: roomHealthView(snapshot.roomHealth, snapshot.roomHealthLevel, snapshot.roomHealthOverview),
    mold: moldView(snapshot.moldMushrooms),
    updatedAt: isNumber(snapshot.updatedAt) ? snapshot.updatedAt : null,
  };
}

module.exports = {
  temperatureView,
  humidityView,
  co2View,
  roomHealthView,
  adviceFor,
  moldView,
  widgetState,
};
