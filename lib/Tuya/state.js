'use strict';

/**
 * Podium data-point decode/encode. No I/O and no Homey imports — mirrors
 * ha-birdie's purifier model so Homey and Home Assistant stay aligned.
 */

/** @type {ReadonlySet<string>} Product keys accepted in LAN broadcasts. */
const PRODUCT_KEYS = Object.freeze(new Set(['a2zf7q0zxcutn5dy']));

const MODEL_NAME = 'Podium';

const DP_SWITCH = '1';
const DP_PM25 = '2';
const DP_MODE = '3';
const DP_AIR_QUALITY = '21';
const DP_FILTER_TOTAL_MINUTES = '105';
const DP_FILTER_USED_MINUTES = '106';
const DP_FILTER_STATUS = '107';
const DP_RESET_FILTER = '108';
const DP_FILTER_COVER = '109';
const DP_HW_VERSION = '110';
const DP_DEVICE_ERROR = '111';

const MODE_AUTO = 'auto';
const MODE_SLEEP = 'sleep';
const MODE_MANUAL = 'manual';
const PRESET_MODES = Object.freeze([MODE_AUTO, MODE_SLEEP]);
const FAN_SPEED_MIN = 1;
const FAN_SPEED_MAX = 4;

const AIR_QUALITY_LEVELS = Object.freeze(['good', 'moderate', 'poor', 'very_poor']);

/** @type {Readonly<Record<string, string>>} */
const FAULTS_BY_DP = Object.freeze({
  normal: 'none',
  fan: 'fan',
  pm25: 'pm25_sensor',
  ocp: 'overcurrent',
});

const FAULT_NONE = 'none';
const FAULT_PM25_SENSOR = 'pm25_sensor';

const FILTER_STATUS_REPLACE_VALUE = true;
const FILTER_COVER_OPEN_VALUE = false;
const RESET_FILTER_VALUE = true;

/** DPs only this purifier reports (used by the Podium check). */
const PODIUM_ONLY_DPS = Object.freeze([
  DP_FILTER_TOTAL_MINUTES,
  DP_FILTER_USED_MINUTES,
  DP_HW_VERSION,
  DP_DEVICE_ERROR,
]);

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
    const { mode, fanSpeed } = decodeMode(dps[DP_MODE]);
    const total = toInt(dps[DP_FILTER_TOTAL_MINUTES]);
    const used = toInt(dps[DP_FILTER_USED_MINUTES]);
    const remaining = total !== null && used !== null ? Math.max(0, total - used) : null;
    const life = total !== null && total > 0 && remaining !== null
      ? roundHalfEven(Math.min(100, (remaining * 100) / total))
      : null;

    const error = dps[DP_DEVICE_ERROR];
    const fault = typeof error === 'string' ? (FAULTS_BY_DP[error] ?? null) : null;
    const hardware = dps[DP_HW_VERSION];
    // Broken PM2.5 still reports a value; hide both readings instead of showing junk.
    const sensorOk = fault !== FAULT_PM25_SENSOR;

    return new BirdieTuyaState({
      power: toBool(dps[DP_SWITCH]),
      mode,
      fanSpeed,
      pm25: sensorOk ? toInt(dps[DP_PM25]) : null,
      airQuality: sensorOk ? known(dps[DP_AIR_QUALITY], AIR_QUALITY_LEVELS) : null,
      filterLifePercent: life,
      filterRemainingMinutes: remaining,
      filterReplaceNeeded: flag(dps[DP_FILTER_STATUS], FILTER_STATUS_REPLACE_VALUE),
      filterCoverOpen: flag(dps[DP_FILTER_COVER], FILTER_COVER_OPEN_VALUE),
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
  const { mode } = decodeMode(dps[DP_MODE]);
  return (
    typeof dps[DP_SWITCH] === 'boolean'
    && mode !== null
    && PODIUM_ONLY_DPS.some((dpId) => Object.prototype.hasOwnProperty.call(dps, dpId))
  );
}

/**
 * @param {boolean} on
 * @returns {Record<string, boolean>}
 */
function powerDps(on) {
  return { [DP_SWITCH]: Boolean(on) };
}

/**
 * @param {string} mode
 * @returns {Record<string, string>}
 */
function modeDps(mode) {
  if (!PRESET_MODES.includes(mode)) {
    throw commandError(`mode expects one of ${JSON.stringify(PRESET_MODES.slice())}`);
  }
  return { [DP_MODE]: mode };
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
  return { [DP_MODE]: `${MODE_MANUAL}${speed}` };
}

/**
 * @returns {Record<string, boolean>}
 */
function resetFilterDps() {
  return { [DP_RESET_FILTER]: RESET_FILTER_VALUE };
}

/**
 * The state the DP writes are expected to produce (optimistic update).
 * @param {BirdieTuyaState} state
 * @param {Record<string, unknown>} dps
 * @returns {BirdieTuyaState}
 */
function applyDps(state, dps) {
  const written = {};
  for (const [key, value] of Object.entries(dps)) {
    if (key !== DP_RESET_FILTER) written[key] = value;
  }
  return BirdieTuyaState.fromDps(mergeDps(state.dps, written));
}

module.exports = {
  PRODUCT_KEYS,
  MODEL_NAME,
  DP_SWITCH,
  DP_PM25,
  DP_MODE,
  DP_AIR_QUALITY,
  DP_FILTER_TOTAL_MINUTES,
  DP_FILTER_USED_MINUTES,
  DP_FILTER_STATUS,
  DP_RESET_FILTER,
  DP_FILTER_COVER,
  DP_HW_VERSION,
  DP_DEVICE_ERROR,
  MODE_AUTO,
  MODE_SLEEP,
  MODE_MANUAL,
  PRESET_MODES,
  FAN_SPEED_MIN,
  FAN_SPEED_MAX,
  AIR_QUALITY_LEVELS,
  FAULT_NONE,
  FAULT_PM25_SENSOR,
  BirdieTuyaState,
  looksLikePodium,
  powerDps,
  modeDps,
  fanSpeedDps,
  resetFilterDps,
  applyDps,
};
