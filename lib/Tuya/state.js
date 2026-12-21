'use strict';

/**
 * Podium status report → Homey capability values. No I/O and no Homey imports.
 */

const { DPS, MODE_MANUAL, FAN_SPEED_MIN } = require('./constants');

const FAN_SPEED_MAX = 4;
const AIR_QUALITY_LEVELS = Object.freeze(['good', 'moderate', 'poor', 'very_poor']);
const DEVICE_ERRORS = Object.freeze(['normal', 'fan', 'pm25', 'ocp']);
const MINUTES_PER_DAY = 24 * 60;

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function toInt(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
}

/**
 * Python 3 `round`: ties go to the even integer, so filter life matches Home Assistant.
 * `Math.round` would be 1% higher on an exact .5.
 * @param {number} value
 * @returns {number}
 */
function roundHalfEven(value) {
  const truncated = Math.trunc(value);
  const fraction = Math.abs(value - truncated);
  if (fraction !== 0.5) return Math.round(value);
  return truncated % 2 === 0 ? truncated : truncated + Math.sign(value);
}

/**
 * Auto and Sleep become fan_mode. manual1-4 also sets fan_speed, so Auto and
 * Sleep keep the last slider value. Anything else sets neither.
 * @param {unknown} value
 * @returns {Record<string, string | number>}
 */
function decodeMode(value) {
  if (value === 'auto' || value === 'sleep') return { fan_mode: value };
  const speed = Number(/^manual(\d)$/.exec(String(value))?.[1]);
  if (speed >= FAN_SPEED_MIN && speed <= FAN_SPEED_MAX) return { fan_mode: MODE_MANUAL, fan_speed: speed };
  return {};
}

/**
 * Homey capability values in a status report. DPs that are missing, or whose
 * type or value is unexpected, set nothing.
 * @param {Record<string, unknown>} dps
 * @returns {Record<string, boolean | number | string>}
 */
function capabilityUpdates(dps) {
  const updates = decodeMode(dps[DPS.MODE]);
  if (typeof dps[DPS.SWITCH] === 'boolean') updates.onoff = dps[DPS.SWITCH];

  const error = dps[DPS.DEVICE_ERROR];
  if (DEVICE_ERRORS.includes(error)) updates.alarm_problem = error !== 'normal';
  // A broken PM2.5 sensor still reports a value; hide both readings instead of showing junk.
  if (error !== 'pm25') {
    const pm25 = toInt(dps[DPS.PM25]);
    if (pm25 !== null) updates.measure_pm25 = pm25;
    if (AIR_QUALITY_LEVELS.includes(dps[DPS.AIR_QUALITY])) updates.level_aqi = dps[DPS.AIR_QUALITY];
  }

  const total = toInt(dps[DPS.FILTER_TOTAL_MINUTES]);
  const used = toInt(dps[DPS.FILTER_USED_MINUTES]);
  if (total !== null && used !== null) {
    const remaining = Math.max(0, total - used);
    // A partial day does not count as one more day.
    updates.measure_hepa_filter_time = Math.floor(remaining / MINUTES_PER_DAY);
    if (total > 0) updates.measure_hepa_filter = roundHalfEven(Math.min(100, (remaining * 100) / total));
  }

  if (typeof dps[DPS.FILTER_STATUS] === 'boolean') updates.alarm_filter_replacement = dps[DPS.FILTER_STATUS];
  if (typeof dps[DPS.FILTER_COVER] === 'boolean') updates.alarm_filter_contact = !dps[DPS.FILTER_COVER];

  return updates;
}

module.exports = {
  capabilityUpdates,
};
