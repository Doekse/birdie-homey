'use strict';

/*
 * Differences between Birdie Pro firmware versions.
 *
 * From firmware 1.7.0 the Birdie Pro sends the battery level as 0–100 % instead
 * of five stages, and advertises "Pro-" + its full MAC address (12 hex digits)
 * instead of "Birdie Pro-XX:XX". Homey keeps showing it as "Birdie Pro-XX:XX".
 */

const NAME_PREFIX = 'Birdie Pro';
const FULL_NAME_PATTERN = /^Pro-[0-9A-Fa-f]{12}$/;

/** From this firmware the battery level is one byte, 0–100 %. */
const BATTERY_PERCENT_FIRMWARE = Object.freeze([1, 7, 0]);

/** Firmware below 1.7.0 sends the battery level as five stages, 0 (full) to 4 (low). */
const BATTERY_STAGE_PERCENT = Object.freeze({
  0: 100,
  1: 75,
  2: 50,
  3: 25,
  4: 0,
});

/**
 * [major, minor, patch] from a version string, or null if it is not one.
 * @param {string | null | undefined} version
 * @returns {number[] | null}
 */
function versionTuple(version) {
  const parts = String(version ?? '').split('.');
  if (parts.length !== 3 || !parts.every((part) => /^\d+$/.test(part))) {
    return null;
  }
  return parts.map(Number);
}

/**
 * @param {number[]} a
 * @param {number[]} b
 * @returns {boolean}
 */
function isAtLeast(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

/**
 * Battery percentage from the raw battery byte and the firmware that sent it.
 *
 * The same byte means different levels in the two formats, so without a known
 * firmware version, or for a value outside the format, the level is unknown.
 * Firmware 1.7.0+ also sends 0 until it has measured the battery after power-on,
 * and a Birdie with an empty battery switches itself off, so 0 is unknown too.
 *
 * @param {number | null | undefined} raw
 * @param {string | null | undefined} firmwareVersion
 * @returns {number | null}
 */
function batteryPercent(raw, firmwareVersion) {
  const version = versionTuple(firmwareVersion);
  if (raw == null || version == null) return null;
  if (isAtLeast(version, BATTERY_PERCENT_FIRMWARE)) {
    return raw > 0 && raw <= 100 ? raw : null;
  }
  return BATTERY_STAGE_PERCENT[raw] ?? null;
}

/**
 * Whether the name is the one firmware 1.7.0+ advertises: "Pro-" + 12 hex digits.
 * @param {string | null | undefined} name
 * @returns {boolean}
 */
function isFullMacName(name) {
  return FULL_NAME_PATTERN.test(name ?? '');
}

/**
 * Whether an advertised name belongs to a Birdie Pro, on any firmware.
 * @param {string | null | undefined} name
 * @returns {boolean}
 */
function isBirdieProName(name) {
  const trimmed = (name ?? '').trim();
  return trimmed.startsWith(NAME_PREFIX) || isFullMacName(trimmed);
}

/**
 * Name to show in Homey. "Pro-A1B2C3D4E5F6" becomes "Birdie Pro-E5:F6", the
 * name the Birdie had before 1.7.0 (the last two bytes of its MAC address).
 *
 * @param {string} name
 * @returns {string}
 */
function displayName(name) {
  const trimmed = (name ?? '').trim();
  if (isFullMacName(trimmed)) {
    const mac = trimmed.slice(4).toUpperCase();
    return `${NAME_PREFIX}-${mac.slice(8, 10)}:${mac.slice(10, 12)}`;
  }
  return trimmed;
}

module.exports = {
  BATTERY_PERCENT_FIRMWARE,
  versionTuple,
  batteryPercent,
  isFullMacName,
  isBirdieProName,
  displayName,
};
