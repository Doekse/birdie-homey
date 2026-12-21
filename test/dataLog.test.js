'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createCollector } = require('../lib/BLE/dataLog');
const { decodeLogEntry, encodeLogIndex } = require('../lib/BLE/gatt');
const { merge, SAMPLE_INTERVAL_MS } = require('../lib/BLE/readingHistory');

const T0 = Date.UTC(2026, 11, 1);
const STEP = SAMPLE_INTERVAL_MS;
const entry = (n) => ({
  t: T0 + n * STEP, co2: 600 + (n % 100), temp: 21, hum: 50,
});

/** The 14 bytes of the spec for readings n; a stamp of 0 makes an unused slot. */
const packet = (...ns) => Buffer.concat(ns.map((n) => {
  const buf = Buffer.alloc(14);
  buf.writeUInt16LE(600 + (n % 100), 0);
  buf.writeInt32LE(21000, 2);
  buf.writeInt32LE(50000, 6);
  buf.writeUInt32LE(n === 0 ? 0 : (T0 + n * STEP) / 1000, 10);
  return buf;
}));

describe('dataLog collector', () => {
  it('keeps the readings after the since time, sorted, and dedupes by timestamp', () => {
    const c = createCollector(entry(2).t, entry(20).t);
    assert.equal(c.add(packet(9, 8, 7)), false);
    assert.equal(c.add(packet(7, 6, 2)), false); // 7 again, and 2 is not after since
    assert.deepEqual(c.samples().map((s) => s.t), [6, 7, 8, 9].map((n) => entry(n).t));
    assert.deepEqual(c.samples()[0], entry(6));
  });

  it('drops the unused slots and readings from the future, and does not check the order', () => {
    const c = createCollector(entry(0).t - 1, entry(10).t);
    c.add(packet(11, 5, 0, 8));
    c.add(packet(2, 9));
    assert.deepEqual(c.samples().map((s) => s.t), [2, 5, 8, 9].map((n) => entry(n).t));
  });

  it('ends after 3 packets in a row without a wanted reading, once a reading was seen', () => {
    const c = createCollector(entry(5).t, entry(20).t);
    assert.equal(c.add(packet(0)), false); // nothing seen yet: empty packets do not count
    assert.equal(c.add(packet(0)), false);
    assert.equal(c.add(packet(0)), false);
    assert.equal(c.add(packet(9)), false);
    assert.equal(c.add(packet(4)), false); // old
    assert.equal(c.add(packet(0)), false);
    assert.equal(c.add(packet(3)), true);
    assert.deepEqual(c.samples().map((s) => s.t), [entry(9).t]);
  });

  it('one odd packet does not end it', () => {
    const c = createCollector(entry(5).t, entry(20).t);
    assert.equal(c.add(packet(9)), false);
    assert.equal(c.add(packet(1)), false);
    assert.equal(c.add(packet(8)), false);
    assert.equal(c.add(packet(1)), false);
    assert.equal(c.add(packet(1)), false);
    assert.equal(c.add(packet(7)), false);
    assert.equal(c.samples().length, 3);
  });

  it('ignores trailing bytes that are not a whole entry', () => {
    const c = createCollector(0, entry(20).t);
    c.add(Buffer.concat([packet(5), Buffer.from([1, 2, 3])]));
    assert.deepEqual(c.samples(), [entry(5)]);
  });
});

describe('decodeLogEntry', () => {
  it('decodes the 14 bytes of the spec', () => {
    const buf = Buffer.alloc(14);
    buf.writeUInt16LE(812, 0);
    buf.writeInt32LE(21500, 2);
    buf.writeInt32LE(47250, 6);
    buf.writeUInt32LE(1_800_000_000, 10);
    assert.deepEqual(decodeLogEntry(buf), {
      t: 1_800_000_000_000, co2: 812, temp: 21.5, hum: 47.25,
    });
  });

  it('gives null for an empty slot or a short payload', () => {
    assert.equal(decodeLogEntry(Buffer.alloc(14)), null);
    assert.equal(decodeLogEntry(Buffer.alloc(4)), null);
  });

  it('writes the index as uint16 LE', () => {
    assert.deepEqual(encodeLogIndex(8157), Buffer.from([0xdd, 0x1f]));
  });
});

describe('readingHistory.merge', () => {
  it('sorts, drops duplicates within 5 minutes, and trims to the window', () => {
    const live = [Object.assign(entry(10), { t: entry(10).t + 60_000 })];
    const merged = merge(live, [entry(9), entry(10), entry(11)], entry(11).t);
    assert.deepEqual(merged.map((s) => s.t), [entry(9).t, entry(10).t, entry(11).t]);
    assert.equal(merged[1].t, entry(10).t);
    assert.deepEqual(merge([], [entry(0)], entry(0).t + 8 * 24 * 3600 * 1000), []);
  });
});
