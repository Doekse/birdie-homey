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
 * 9 minutes after the last one is not added.
 *
 * Stored readings later than the new one are dropped first: they were stamped
 * while the clock was ahead, and kept they would block every reading until real
 * time caught up with them.
 *
 * @param {Sample[]} samples - Oldest first
 * @param {Sample} sample - The reading taken now
 * @returns {{ samples: Sample[], added: boolean }}
 */
function addSample(samples, sample) {
  const from = sample.t - KEEP_MS;
  const kept = samples.filter((s) => s.t > from && s.t < sample.t);
  const last = kept[kept.length - 1];
  const added = !last || sample.t - last.t >= SAMPLE_INTERVAL_MS - 60 * 1000;
  return { samples: added ? [...kept, sample] : kept, added };
}

/**
 * Adds readings from elsewhere (the Birdie's log) and drops those older than
 * KEEP_MS or later than `now`. Of two readings less than 5 minutes apart only
 * the earlier is kept, so a log reading never doubles a live one.
 *
 * @param {Sample[]} samples
 * @param {Sample[]} incoming
 * @param {number} now
 * @returns {Sample[]} Oldest first
 */
function merge(samples, incoming, now) {
  const merged = [];
  const all = [...samples, ...incoming].filter((s) => s.t > now - KEEP_MS && s.t <= now);
  for (const s of all.sort((a, b) => a.t - b.t)) {
    const last = merged[merged.length - 1];
    if (!last || s.t - last.t >= SAMPLE_INTERVAL_MS / 2) merged.push(s);
  }
  return merged;
}

module.exports = {
  merge,
  SAMPLE_INTERVAL_MS,
  KEEP_MS,
  isReading,
  fromStore,
  toStore,
  addSample,
};
