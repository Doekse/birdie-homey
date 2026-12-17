'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  KEEP_MS, SAMPLE_INTERVAL_MS, fromStore, toStore, addSample,
} = require('../lib/Utils/readingHistory');

const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const at = (t) => ({
  t, co2: 600, temp: 21, hum: 50,
});

describe('readingHistory', () => {
  it('round-trips through the store, oldest first', () => {
    const samples = [at(T0 + 2), at(T0 + 1)];
    assert.deepEqual(fromStore(toStore(samples)), [at(T0 + 1), at(T0 + 2)]);
  });

  it('drops malformed rows from the store', () => {
    assert.deepEqual(fromStore(null), []);
    assert.deepEqual(fromStore('x'), []);
    assert.deepEqual(fromStore([[T0, 600, 21], [T0, null, 21, 50], [T0, 600, 21, 50]]), [at(T0)]);
  });

  it('adds one reading per 10 minutes', () => {
    let { samples, added } = addSample([], at(T0));
    assert.equal(added, true);
    ({ samples, added } = addSample(samples, at(T0 + 60 * 1000)));
    assert.equal(added, false);
    assert.equal(samples.length, 1);
    ({ samples, added } = addSample(samples, at(T0 + SAMPLE_INTERVAL_MS)));
    assert.equal(added, true);
    assert.equal(samples.length, 2);
  });

  it('drops readings stamped while the clock was ahead, so they never block new ones', () => {
    const yearAhead = T0 + 365 * 24 * 60 * 60 * 1000;
    const { samples, added } = addSample([at(T0 - SAMPLE_INTERVAL_MS), at(yearAhead)], at(T0));
    assert.equal(added, true);
    assert.deepEqual(samples.map((s) => s.t), [T0 - SAMPLE_INTERVAL_MS, T0]);
  });

  it('still keeps one reading per 10 minutes after a clock correction', () => {
    const { samples, added } = addSample([at(T0 - 60 * 1000), at(T0 + 60 * 1000)], at(T0));
    assert.equal(added, false);
    assert.deepEqual(samples.map((s) => s.t), [T0 - 60 * 1000]);
  });

  it('keeps 7 days and an hour', () => {
    const { samples } = addSample([at(T0), at(T0 + 2 * 60 * 60 * 1000)], at(T0 + KEEP_MS + 1));
    assert.deepEqual(samples.map((s) => s.t), [T0 + 2 * 60 * 60 * 1000, T0 + KEEP_MS + 1]);
  });
});
