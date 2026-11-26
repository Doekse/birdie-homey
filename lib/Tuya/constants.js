'use strict';

/**
 * Podium device and Tuya LAN protocol facts. Values match ha-birdie
 * (purifier/model.py, lan/device.py, lan/discovery.py) so Homey and
 * Home Assistant stay aligned.
 */

/** @type {ReadonlySet<string>} Product keys accepted in LAN broadcasts. */
const PRODUCT_KEYS = Object.freeze(new Set(['a2zf7q0zxcutn5dy']));

const MODEL_NAME = 'Podium';

/** Data point ids (rw = send and report, ro = report only). */
const DPS = Object.freeze({
  SWITCH: '1', // bool, rw
  PM25: '2', // value 0-500 µg/m³, ro
  MODE: '3', // enum auto/sleep/manual1-4, rw
  AIR_QUALITY: '21', // enum, ro
  FILTER_TOTAL_MINUTES: '105', // value 0-129600 min, ro
  FILTER_USED_MINUTES: '106', // value 0-129600 min, ro
  FILTER_STATUS: '107', // bool, ro
  RESET_FILTER: '108', // bool, rw
  FILTER_COVER: '109', // bool, ro
  HW_VERSION: '110', // string, ro
  DEVICE_ERROR: '111', // enum normal/fan/pm25/ocp, ro
});

/** DPs only this purifier reports (used by the Podium check). */
const PODIUM_ONLY_DPS = Object.freeze([
  DPS.FILTER_TOTAL_MINUTES,
  DPS.FILTER_USED_MINUTES,
  DPS.HW_VERSION,
  DPS.DEVICE_ERROR,
]);

const MODE_AUTO = 'auto';
const MODE_SLEEP = 'sleep';
const MODE_MANUAL = 'manual';
const PRESET_MODES = Object.freeze([MODE_AUTO, MODE_SLEEP]);
const FAN_SPEED_MIN = 1;
const FAN_SPEED_MAX = 4;

const AIR_QUALITY_LEVELS = Object.freeze(['good', 'moderate', 'poor', 'very_poor']);

/** @type {Readonly<Record<string, string>>} Device error DP value → fault. */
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

const DEFAULT_PORT = 6668;
const PROTOCOL_AUTO = 'auto';
const PROTOCOL_VERSIONS = Object.freeze(['3.1', '3.2', '3.3', '3.4', '3.5']);
/** 3.2 answers a probe with a burst of requests, so auto mode skips it. */
const AUTO_PROTOCOL_ORDER = Object.freeze(['3.3', '3.5', '3.4', '3.1']);
const LOCAL_KEY_LENGTH = 16;

/** Listen for unsolicited announcements. */
const BROADCAST_PORTS = Object.freeze([6666, 6667]);
/** Some 3.5 units only answer a request on this port. */
const REQUEST_PORT = 7000;
const REQUEST_HOST = '255.255.255.255';
/** Discovery request opcode. tuyapi's public encoder only accepts opcodes it lists. */
const REQUEST_COMMAND = 0x25;

module.exports = {
  PRODUCT_KEYS,
  MODEL_NAME,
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
  DEFAULT_PORT,
  PROTOCOL_AUTO,
  PROTOCOL_VERSIONS,
  AUTO_PROTOCOL_ORDER,
  LOCAL_KEY_LENGTH,
  BROADCAST_PORTS,
  REQUEST_PORT,
  REQUEST_HOST,
  REQUEST_COMMAND,
};
