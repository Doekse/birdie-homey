'use strict';

/*
 * Environmental values as the Birdie Pro sends them. Temperature and humidity
 * are 4-byte signed integers in thousandths (°C and %), as in the firmware's GATT
 * configuration and the Birdie app; a 2-byte value is still read for safety.
 * Reading only 2 of the 4 bytes would turn 72 % into about 6.5 %.
 */

/**
 * @param {Buffer} buf
 * @returns {number | null}
 */
function thousandths(buf) {
  if (!buf || buf.length < 2) return null;
  return (buf.length >= 4 ? buf.readInt32LE(0) : buf.readInt16LE(0)) / 1000;
}

/** @param {Buffer} buf @returns {number | null} ppm */
function parseCo2(buf) {
  if (!buf || buf.length < 2) return null;
  return buf.readUInt16LE(0);
}

/** @param {Buffer} buf @returns {number | null} °C */
function parseTemperature(buf) {
  return thousandths(buf);
}

/** @param {Buffer} buf @returns {number | null} % relative humidity */
function parseHumidity(buf) {
  if (!buf || buf.length < 2) return null;
  return buf.length >= 4 ? buf.readInt32LE(0) / 1000 : buf.readUInt16LE(0) / 1000;
}

module.exports = {
  parseCo2,
  parseTemperature,
  parseHumidity,
};
