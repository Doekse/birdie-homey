'use strict';

const { BATTERY_LEVEL_MAP, BIRDIE_STATE, BIRDIE_NAME_PREFIX } = require('./constants');

/**
 * Shared GATT conversions for Birdie Pro, and its advertised name.
 * Notifications and the connect-time poll both use these so the two paths
 * cannot drift, while a missing characteristic still leaves prior Homey state.
 */

/** Firmware 1.7.0 and later advertises "Pro-" + its full MAC address. */
const FULL_MAC_NAME = /^Pro-[0-9A-F]{12}$/i;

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
 * Temperature from an int32 LE payload, as the Birdie sends it; a 2-byte
 * payload is still read. The wire unit is milli-°C.
 *
 * @param {Buffer} buf
 * @returns {number | null} degrees Celsius
 */
function decodeTemperature(buf) {
  if (buf.length < 2) return null;
  return (buf.length >= 4 ? buf.readInt32LE(0) : buf.readInt16LE(0)) / 1000;
}

/**
 * Relative humidity from an int32 LE payload, as the Birdie sends it; a 2-byte
 * payload is still read. Reading 2 of the 4 bytes would turn 72 % into about 6.5 %.
 * The wire unit is milli-percent.
 *
 * @param {Buffer} buf
 * @returns {number | null} percent RH
 */
function decodeHumidity(buf) {
  if (buf.length < 2) return null;
  return (buf.length >= 4 ? buf.readInt32LE(0) : buf.readUInt16LE(0)) / 1000;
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
 * Battery percentage. Firmware 1.7.0 and later sends 0–100 %, where 0 means
 * not measured yet (a Birdie with an empty battery switches itself off).
 * Older firmware sends five stages. The same byte means different levels in
 * the two formats, so without a known firmware version the level is unknown.
 * Null keeps the previous percentage.
 *
 * @param {Buffer} buf
 * @param {string | null | undefined} firmwareVersion For example `1.7.0`
 * @returns {number | null}
 */
function decodeBatteryLevel(buf, firmwareVersion) {
  if (buf.length < 1) return null;
  const raw = buf.readUInt8(0);
  const version = /^(\d+)\.(\d+)\.\d+$/.exec(firmwareVersion || '');
  if (!version) return null;
  const [major, minor] = [Number(version[1]), Number(version[2])];
  if (major > 1 || (major === 1 && minor >= 7)) return raw > 0 && raw <= 100 ? raw : null;
  return BATTERY_LEVEL_MAP[raw] ?? null;
}

/** The CO₂ threshold is a uint16 LE ppm value, like the CO₂ reading. */
const decodeCo2Threshold = decodeCo2;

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
 * The name Homey shows for an advertised local name, or null when it is not a
 * Birdie Pro. "Pro-A1B2C3D4E5F6" (firmware 1.7.0+) becomes "Birdie Pro-E5:F6",
 * the name it advertised before: the last two bytes of its MAC address.
 *
 * @param {string | null | undefined} localName
 * @returns {string | null}
 */
function decodeName(localName) {
  const name = (localName || '').trim();
  if (name.startsWith(BIRDIE_NAME_PREFIX)) return name;
  if (!FULL_MAC_NAME.test(name)) return null;
  const mac = name.slice(-4).toUpperCase();
  return `${BIRDIE_NAME_PREFIX}-${mac.slice(0, 2)}:${mac.slice(2)}`;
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

/** Size of one data log entry. */
const LOG_ENTRY_BYTES = 14;

/**
 * A data log entry (spec §6.3): CO₂ uint16, temperature and humidity int32 in
 * milli-units, Unix time uint32, all LE. Null for an unused slot or a short payload.
 *
 * @param {Buffer} buf
 * @returns {{ t: number, co2: number, temp: number, hum: number } | null}
 */
function decodeLogEntry(buf) {
  if (buf.length < LOG_ENTRY_BYTES) return null;
  const seconds = buf.readUInt32LE(10);
  if (seconds === 0) return null;
  return {
    t: seconds * 1000,
    co2: buf.readUInt16LE(0),
    temp: buf.readInt32LE(2) / 1000,
    hum: buf.readInt32LE(6) / 1000,
  };
}

/**
 * @param {number} index
 * @returns {Buffer}
 */
function encodeLogIndex(index) {
  const payload = Buffer.alloc(2);
  payload.writeUInt16LE(index, 0);
  return payload;
}

module.exports = {
  LOG_ENTRY_BYTES,
  decodeLogEntry,
  encodeLogIndex,
  decodeCo2,
  decodeTemperature,
  decodeHumidity,
  decodeBirdieState,
  decodeBatteryLevel,
  decodeCo2Threshold,
  decodeCoolDownPeriod,
  decodeVersion,
  decodeName,
  encodeCo2Threshold,
  encodeCoolDownPeriod,
  encodeCurrentTime,
};
