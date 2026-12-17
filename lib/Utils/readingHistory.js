'use strict';

/*
 * The readings Homey keeps itself, for mold risk and room health. The Birdie app
 * reads the same values from the Birdie's log, which has one reading every 10
 * minutes; Homey takes one from the live values every 10 minutes while connected.
 *
 * Stored compactly in the device store as [t, co2, temp, hum] rows.
 */

const HOUR_MS = 60 * 60 * 1000;

const SAMPLE_INTERVAL_MS = 10 * 60 * 1000;
/** 7 days for the calculations, plus an hour so the oldest hour is never cut short. */
const KEEP_MS = 7 * 24 * HOUR_MS + HOUR_MS;

/**
 * @typedef {{ t: number, co2: number, temp: number, hum: number }} Sample
 */

/**
 * Whether a value from Homey can be used as a reading.
 * @param {unknown} value
 * @returns {boolean}
 */
function isReading(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Rows from the store as samples, oldest first; malformed rows are dropped.
 * @param {unknown} rows
 * @returns {Sample[]}
 */
function fromStore(rows) {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((row) => Array.isArray(row) && row.length === 4 && row.every(isReading))
    .map(([t, co2, temp, hum]) => ({
      t, co2, temp, hum,
    }))
    .sort((a, b) => a.t - b.t);
}

/**
 * @param {Sample[]} samples
 * @returns {number[][]}
 */
function toStore(samples) {
  return samples.map((s) => [s.t, s.co2, s.temp, s.hum]);
}

/**
 * Adds a reading and drops readings older than KEEP_MS. A reading less than
 * 9 minutes after the last one, or not after it, is not added.
 *
 * @param {Sample[]} samples - Oldest first
 * @param {Sample} sample
 * @returns {{ samples: Sample[], added: boolean }}
 */
function addSample(samples, sample) {
  const last = samples[samples.length - 1];
  const added = !last || sample.t - last.t >= SAMPLE_INTERVAL_MS - 60 * 1000;
  const next = added ? [...samples, sample] : samples;
  const from = sample.t - KEEP_MS;
  return { samples: next.filter((s) => s.t > from), added };
}

module.exports = {
  SAMPLE_INTERVAL_MS,
  KEEP_MS,
  isReading,
  fromStore,
  toStore,
  addSample,
};
