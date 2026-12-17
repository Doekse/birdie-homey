'use strict';

const { BATTERY_LEVEL_MAP, BIRDIE_STATE } = require('./constants');

/**
 * Shared GATT conversions for Birdie Pro.
 * Notifications and the connect-time poll both use these so the two paths
 * cannot drift, while a missing characteristic still leaves prior Homey state.
 */

/**
 * Decoders return null for a payload too short to hold the value, which
 * leaves the previous Homey state. A Birdie can report an empty value,
 * for example right after it connects.
 */

/**
 * CO₂ concentration from a uint16 LE payload.
 *
 * @param {Buffer} buf
 * @returns {number | null} ppm
 */
function decodeCo2(buf) {
  if (buf.length < 2) return null;
  return buf.readUInt16LE(0);
}

/**
 * Temperature from an int16 LE payload. The wire unit is milli-°C.
 *
 * @param {Buffer} buf
 * @returns {number | null} degrees Celsius
 */
function decodeTemperature(buf) {
  if (buf.length < 2) return null;
  return buf.readInt16LE(0) / 1000;
}

/**
 * Relative humidity from a uint16 LE payload. The wire unit is milli-percent.
 *
 * @param {Buffer} buf
 * @returns {number | null} percent RH
 */
function decodeHumidity(buf) {
  if (buf.length < 2) return null;
  return buf.readUInt16LE(0) / 1000;
}

/**
 * Birdie state from a uint8 payload. Only DOWN is the CO₂ alarm.
 *
 * @param {Buffer} buf
 * @returns {boolean | null}
 */
function decodeBirdieState(buf) {
  if (buf.length < 1) return null;
  return buf.readUInt8(0) === BIRDIE_STATE.DOWN;
}

/**
 * Battery percentage from the discrete Birdie code.
 * Unmapped codes also return null so the previous percentage is kept.
 *
 * @param {Buffer} buf
 * @returns {number | null}
 */
function decodeBatteryLevel(buf) {
  if (buf.length < 1) return null;
  const encoded = buf.readUInt8(0);
  return BATTERY_LEVEL_MAP[encoded] ?? null;
}

/**
 * CO₂ threshold from a uint16 LE payload.
 *
 * @param {Buffer} buf
 * @returns {number | null} ppm
 */
function decodeCo2Threshold(buf) {
  if (buf.length < 2) return null;
  return buf.readUInt16LE(0);
}

/**
 * Cool-down period from a uint8 payload.
 *
 * @param {Buffer} buf
 * @returns {number | null} minutes
 */
function decodeCoolDownPeriod(buf) {
  if (buf.length < 1) return null;
  return buf.readUInt8(0);
}

/**
 * Version from a 3-byte major, minor, patch payload (firmware and hardware revision).
 *
 * @param {Buffer} buf
 * @returns {string | null} For example `1.2.3`
 */
function decodeVersion(buf) {
  if (!buf || buf.length < 3) return null;
  return `${buf.readUInt8(0)}.${buf.readUInt8(1)}.${buf.readUInt8(2)}`;
}

/**
 * CO₂ threshold as uint16 LE for the IAQ threshold characteristic.
 *
 * @param {number} ppm
 * @returns {Buffer}
 */
function encodeCo2Threshold(ppm) {
  const payload = Buffer.alloc(2);
  payload.writeUInt16LE(ppm, 0);
  return payload;
}

/**
 * Cool-down period as uint8 for the cool-down characteristic.
 *
 * @param {number} minutes
 * @returns {Buffer}
 */
function encodeCoolDownPeriod(minutes) {
  const payload = Buffer.alloc(1);
  payload.writeUInt8(minutes, 0);
  return payload;
}

/**
 * Unix time as uint32 LE seconds, matching Birdie Pro BLE spec §5.1.
 *
 * @param {number} unixSeconds
 * @returns {Buffer}
 */
function encodeCurrentTime(unixSeconds) {
  const payload = Buffer.alloc(4);
  payload.writeUInt32LE(unixSeconds, 0);
  return payload;
}

module.exports = {
  decodeCo2,
  decodeTemperature,
  decodeHumidity,
  decodeBirdieState,
  decodeBatteryLevel,
  decodeCo2Threshold,
  decodeCoolDownPeriod,
  decodeVersion,
  encodeCo2Threshold,
  encodeCoolDownPeriod,
  encodeCurrentTime,
};
