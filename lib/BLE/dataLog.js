'use strict';

const { LOG_ENTRY_BYTES, decodeLogEntry } = require('./gatt');

/*
 * The Birdie's own log (BLE spec §6), read as the Birdie app reads it: subscribe
 * to the log channel, write index 0 once, and the Birdie streams its readings,
 * newest first, as notifications of 14-byte entries. Like the app, this drops
 * entries with timestamp 0 or in the future, does not check the order, and
 * dedupes by timestamp. The stream ends after 3 packets in a row without a
 * wanted reading, or after 5 seconds of silence (the session's call).
 */

const EMPTY_PACKETS_TO_END = 3;

/**
 * @param {number} sinceMs - Only readings after this are kept
 * @param {number} nowMs - Readings stamped later than this are dropped
 * @returns {{
 *   add: (packet: Buffer) => boolean,
 *   samples: () => { t: number, co2: number, temp: number, hum: number }[],
 * }} `add` takes one notification and says whether the log has ended
 */
function createCollector(sinceMs, nowMs) {
  const byTime = new Map();
  let seen = false;
  let emptyRun = 0;
  return {
    add(packet) {
      let wanted = 0;
      for (let at = 0; at + LOG_ENTRY_BYTES <= packet.length; at += LOG_ENTRY_BYTES) {
        const entry = decodeLogEntry(packet.subarray(at, at + LOG_ENTRY_BYTES));
        if (!entry || entry.t > nowMs) continue;
        seen = true;
        if (entry.t <= sinceMs) continue;
        byTime.set(entry.t, entry);
        wanted += 1;
      }
      emptyRun = wanted || !seen ? 0 : emptyRun + 1;
      return emptyRun >= EMPTY_PACKETS_TO_END;
    },
    samples: () => [...byTime.values()].sort((a, b) => a.t - b.t),
  };
}

module.exports = { createCollector };
