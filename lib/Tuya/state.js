'use strict';

/**
 * Podium data-point decode/encode. No I/O and no Homey imports — mirrors
 * ha-birdie's purifier model so Homey and Home Assistant stay aligned.
 */

const {
  DPS,
  PODIUM_ONLY_DPS,
  MODE_AUTO,
  MODE_SLEEP,
  MODE_MANUAL,
  PRESET_MODES,
  FAN_SPEED_MIN,
  FAN_SPEED_MAX,
  AIR_QUALITY_LEVELS,
  FAULTS_BY_DP,
  FAULT_NONE,
  FAULT_PM25_SENSOR,
  FILTER_STATUS_REPLACE_VALUE,
  FILTER_COVER_OPEN_VALUE,
  RESET_FILTER_VALUE,
} = require('./constants');

/**
 * @param {string} message
 * @returns {Error}
 */
function commandError(message) {
  const error = new Error(message);
  error.name = 'CommandError';
  return error;
}

/**
 * Shallow-copy DP maps without object spread (eslint Node 8 baseline).
 * @param {...Record<string, unknown>} parts
 * @returns {Record<string, unknown>}
 */
function mergeDps(...parts) {
  const out = {};
  for (const part of parts) {
    for (const key of Object.keys(part)) {
      out[key] = part[key];
    }
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {boolean | null}
 */
function toBool(value) {
  return typeof value === 'boolean' ? value : null;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function toInt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.trunc(value);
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
 * @param {unknown} value
 * @param {ReadonlyArray<string> | ReadonlySet<string>} options
 * @returns {string | null}
 */
function known(value, options) {
  if (typeof value !== 'string') return null;
  if (Array.isArray(options) ? !options.includes(value) : !options.has(value)) return null;
  return value;
}

/**
 * @param {unknown} value
 * @param {boolean} trueMeans
 * @returns {boolean | null}
 */
function flag(value, trueMeans) {
  const bool = toBool(value);
  return bool === null ? null : bool === trueMeans;
}

/**
 * @param {unknown} value
 * @returns {{ mode: string | null, fanSpeed: number | null }}
 */
function decodeMode(value) {
  if (value === MODE_AUTO || value === MODE_SLEEP) {
    return { mode: value, fanSpeed: null };
  }
  if (typeof value === 'string' && value.startsWith(MODE_MANUAL)) {
    const suffix = value.slice(MODE_MANUAL.length);
    if (/^\d+$/.test(suffix)) {
      const speed = Number(suffix);
      if (speed >= FAN_SPEED_MIN && speed <= FAN_SPEED_MAX) {
        return { mode: MODE_MANUAL, fanSpeed: speed };
      }
    }
  }
  return { mode: null, fanSpeed: null };
}

/**
 * Decoded purifier state. Unexpected DP types or values become null.
 */
class BirdieTuyaState {
  /**
   * @param {{
   *   power?: boolean | null,
   *   mode?: string | null,
   *   fanSpeed?: number | null,
   *   pm25?: number | null,
   *   airQuality?: string | null,
   *   filterLifePercent?: number | null,
   *   filterRemainingMinutes?: number | null,
   *   filterReplaceNeeded?: boolean | null,
   *   filterCoverOpen?: boolean | null,
   *   hardwareVersion?: string | null,
   *   fault?: string | null,
   *   dps?: Record<string, unknown>,
   * }} [fields]
   */
  constructor(fields = {}) {
    this.power = fields.power ?? null;
    this.mode = fields.mode ?? null;
    this.fanSpeed = fields.fanSpeed ?? null;
    this.pm25 = fields.pm25 ?? null;
    this.airQuality = fields.airQuality ?? null;
    this.filterLifePercent = fields.filterLifePercent ?? null;
    this.filterRemainingMinutes = fields.filterRemainingMinutes ?? null;
    this.filterReplaceNeeded = fields.filterReplaceNeeded ?? null;
    this.filterCoverOpen = fields.filterCoverOpen ?? null;
    this.hardwareVersion = fields.hardwareVersion ?? null;
    this.fault = fields.fault ?? null;
    /** @type {Record<string, unknown>} */
    this.dps = fields.dps ? mergeDps(fields.dps) : {};
  }

  /**
   * Decode DP values; unexpected types or values become null.
   * @param {Record<string, unknown>} dps
   * @returns {BirdieTuyaState}
   */
  static fromDps(dps) {
    const { mode, fanSpeed } = decodeMode(dps[DPS.MODE]);
    const total = toInt(dps[DPS.FILTER_TOTAL_MINUTES]);
    const used = toInt(dps[DPS.FILTER_USED_MINUTES]);
    const remaining = total !== null && used !== null ? Math.max(0, total - used) : null;
    const life = total !== null && total > 0 && remaining !== null
      ? roundHalfEven(Math.min(100, (remaining * 100) / total))
      : null;

    const error = dps[DPS.DEVICE_ERROR];
    const fault = typeof error === 'string' ? (FAULTS_BY_DP[error] ?? null) : null;
    const hardware = dps[DPS.HW_VERSION];
    // Broken PM2.5 still reports a value; hide both readings instead of showing junk.
    const sensorOk = fault !== FAULT_PM25_SENSOR;

    return new BirdieTuyaState({
      power: toBool(dps[DPS.SWITCH]),
      mode,
      fanSpeed,
      pm25: sensorOk ? toInt(dps[DPS.PM25]) : null,
      airQuality: sensorOk ? known(dps[DPS.AIR_QUALITY], AIR_QUALITY_LEVELS) : null,
      filterLifePercent: life,
      filterRemainingMinutes: remaining,
      filterReplaceNeeded: flag(dps[DPS.FILTER_STATUS], FILTER_STATUS_REPLACE_VALUE),
      filterCoverOpen: flag(dps[DPS.FILTER_COVER], FILTER_COVER_OPEN_VALUE),
      hardwareVersion: typeof hardware === 'string' && hardware ? hardware : null,
      fault,
      dps,
    });
  }

  /**
   * True if the device has reported all of these DPs.
   * @param {...string} dpIds
   * @returns {boolean}
   */
  reported(...dpIds) {
    return dpIds.every((dpId) => Object.prototype.hasOwnProperty.call(this.dps, dpId));
  }

  /**
   * Whether a known fault other than none is present.
   * @returns {boolean | null}
   */
  get hasFault() {
    if (this.fault === null) return null;
    return this.fault !== FAULT_NONE;
  }
}

/**
 * Whether a status report looks like a Podium's.
 * An empty report says nothing either way and counts as a Podium. Otherwise
 * the report needs power, a known mode, and at least one Podium-only DP.
 * @param {Record<string, unknown>} dps
 * @returns {boolean}
 */
function looksLikePodium(dps) {
  if (Object.keys(dps).length === 0) return true;
  const { mode } = decodeMode(dps[DPS.MODE]);
  return (
    typeof dps[DPS.SWITCH] === 'boolean'
    && mode !== null
    && PODIUM_ONLY_DPS.some((dpId) => Object.prototype.hasOwnProperty.call(dps, dpId))
  );
}

/**
 * @param {boolean} on
 * @returns {Record<string, boolean>}
 */
function powerDps(on) {
  return { [DPS.SWITCH]: Boolean(on) };
}

/**
 * @param {string} mode
 * @returns {Record<string, string>}
 */
function modeDps(mode) {
  if (!PRESET_MODES.includes(mode)) {
    throw commandError(`mode expects one of ${JSON.stringify(PRESET_MODES.slice())}`);
  }
  return { [DPS.MODE]: mode };
}

/**
 * @param {number} speed
 * @returns {Record<string, string>}
 */
function fanSpeedDps(speed) {
  if (typeof speed !== 'number' || !Number.isInteger(speed)) {
    throw commandError('fan speed must be an integer');
  }
  if (speed < FAN_SPEED_MIN || speed > FAN_SPEED_MAX) {
    throw commandError(`fan speed expects ${FAN_SPEED_MIN} to ${FAN_SPEED_MAX}`);
  }
  return { [DPS.MODE]: `${MODE_MANUAL}${speed}` };
}

/**
 * @returns {Record<string, boolean>}
 */
function resetFilterDps() {
  return { [DPS.RESET_FILTER]: RESET_FILTER_VALUE };
}

const MINUTES_PER_DAY = 24 * 60;

/**
 * Whole days of filter life left. A partial day does not count as one more day.
 * @param {number | null | undefined} remainingMinutes
 * @returns {number | null}
 */
function filterRemainingDays(remainingMinutes) {
  if (typeof remainingMinutes !== 'number' || !Number.isFinite(remainingMinutes)) {
    return null;
  }
  return Math.max(0, Math.floor(remainingMinutes / MINUTES_PER_DAY));
}

/**
 * Homey capability writes implied by a decoded state.
 * Omits PM2.5 and AQI when the sensor is broken (null), and fan_speed when the
 * report has no manual speed so Auto/Sleep keep the last slider value.
 * A known fault other than none sets alarm_problem.
 * @param {BirdieTuyaState} state
 * @returns {Record<string, boolean | number | string>}
 */
function capabilityUpdatesFromState(state) {
  /** @type {Record<string, boolean | number | string>} */
  const updates = {};

  if (state.power !== null) updates.onoff = state.power;
  if (state.mode !== null) updates.fan_mode = state.mode;
  if (state.fanSpeed !== null) updates.fan_speed = state.fanSpeed;
  if (state.pm25 !== null) updates.measure_pm25 = state.pm25;
  if (state.airQuality !== null) updates.level_aqi = state.airQuality;
  if (state.filterLifePercent !== null) updates.measure_hepa_filter = state.filterLifePercent;

  const days = filterRemainingDays(state.filterRemainingMinutes);
  if (days !== null) updates.measure_hepa_filter_time = days;

  if (state.filterReplaceNeeded !== null) updates.alarm_filter_replacement = state.filterReplaceNeeded;
  if (state.filterCoverOpen !== null) updates.alarm_filter_contact = state.filterCoverOpen;
  if (state.hasFault !== null) updates.alarm_problem = state.hasFault;

  return updates;
}

module.exports = {
  BirdieTuyaState,
  looksLikePodium,
  powerDps,
  modeDps,
  fanSpeedDps,
  resetFilterDps,
  filterRemainingDays,
  capabilityUpdatesFromState,
};
