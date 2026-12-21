'use strict';

/**
 * Podium facts used by more than one file. Values match ha-birdie
 * (purifier/model.py, lan/device.py).
 */

const MODEL_NAME = 'Podium';

/** Data point ids (rw = send and report, ro = report only). */
const DPS = Object.freeze({
  SWITCH: '1', // bool, rw
  PM25: '2', // value 0-500 µg/m³, ro
  MODE: '3', // enum auto/sleep/manual1-4, rw
  AIR_QUALITY: '21', // enum, ro
  FILTER_TOTAL_MINUTES: '105', // value 0-129600 min, ro
  FILTER_USED_MINUTES: '106', // value 0-129600 min, ro
  FILTER_STATUS: '107', // bool (true = replace), ro
  RESET_FILTER: '108', // bool, rw
  FILTER_COVER: '109', // bool (false = open), ro
  HW_VERSION: '110', // string, ro
  DEVICE_ERROR: '111', // enum normal/fan/pm25/ocp, ro
});

const MODE_MANUAL = 'manual';
const FAN_SPEED_MIN = 1;

const DEFAULT_PORT = 6668;
const LOCAL_KEY_LENGTH = 16;

module.exports = {
  MODEL_NAME,
  DPS,
  MODE_MANUAL,
  FAN_SPEED_MIN,
  DEFAULT_PORT,
  LOCAL_KEY_LENGTH,
};
