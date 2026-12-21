'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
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
} = require('../lib/BLE/gatt');

describe('decodeCo2', () => {
  it('reads uint16 LE ppm', () => {
    assert.equal(decodeCo2(Buffer.from([0xE8, 0x03])), 1000);
  });

  it('returns null when the buffer is shorter than 2 bytes', () => {
    assert.equal(decodeCo2(Buffer.from([0xE8])), null);
  });
});

describe('decodeTemperature', () => {
  it('scales int16 LE milli-°C to Celsius', () => {
    const buf = Buffer.alloc(2);
    buf.writeInt16LE(21500, 0);
    assert.equal(decodeTemperature(buf), 21.5);
  });

  it('preserves a negative temperature', () => {
    const buf = Buffer.alloc(2);
    buf.writeInt16LE(-1500, 0);
    assert.equal(decodeTemperature(buf), -1.5);
  });

  it('returns null when the buffer is shorter than 2 bytes', () => {
    assert.equal(decodeTemperature(Buffer.from([0x01])), null);
    assert.equal(decodeTemperature(Buffer.alloc(0)), null);
  });
});

describe('decodeHumidity', () => {
  it('scales uint16 LE milli-percent to percent RH', () => {
    const buf = Buffer.alloc(2);
    buf.writeUInt16LE(45500, 0);
    assert.equal(decodeHumidity(buf), 45.5);
  });

  it('returns null when the buffer is shorter than 2 bytes', () => {
    assert.equal(decodeHumidity(Buffer.from([0x01])), null);
    assert.equal(decodeHumidity(Buffer.alloc(0)), null);
  });
});

describe('decodeBirdieState', () => {
  it('is true only when the uint8 equals 1', () => {
    assert.equal(decodeBirdieState(Buffer.from([1])), true);
    assert.equal(decodeBirdieState(Buffer.from([0])), false);
    assert.equal(decodeBirdieState(Buffer.from([2])), false);
  });

  it('returns null when the buffer is empty', () => {
    assert.equal(decodeBirdieState(Buffer.alloc(0)), null);
  });
});

describe('decodeBatteryLevel', () => {
  it('maps the known discrete codes to percentages', () => {
    assert.equal(decodeBatteryLevel(Buffer.from([0])), 100);
    assert.equal(decodeBatteryLevel(Buffer.from([1])), 75);
    assert.equal(decodeBatteryLevel(Buffer.from([2])), 50);
    assert.equal(decodeBatteryLevel(Buffer.from([3])), 25);
    assert.equal(decodeBatteryLevel(Buffer.from([4])), 0);
  });

  it('returns null for an unmapped code', () => {
    assert.equal(decodeBatteryLevel(Buffer.from([5])), null);
  });

  it('returns null when the buffer is empty', () => {
    assert.equal(decodeBatteryLevel(Buffer.alloc(0)), null);
  });
});

describe('configuration values', () => {
  it('round-trips the CO₂ threshold as uint16 LE', () => {
    const encoded = encodeCo2Threshold(1000);
    assert.deepEqual(encoded, Buffer.from([0xE8, 0x03]));
    assert.equal(decodeCo2Threshold(encoded), 1000);
  });

  it('returns null when a CO₂ threshold payload is short', () => {
    assert.equal(decodeCo2Threshold(Buffer.alloc(1)), null);
  });

  it('round-trips the cool-down period as uint8 minutes', () => {
    const encoded = encodeCoolDownPeriod(5);
    assert.deepEqual(encoded, Buffer.from([5]));
    assert.equal(decodeCoolDownPeriod(encoded), 5);
  });

  it('returns null when a cool-down payload is empty', () => {
    assert.equal(decodeCoolDownPeriod(Buffer.alloc(0)), null);
  });
});

describe('decodeVersion', () => {
  it('formats major.minor.patch', () => {
    assert.equal(decodeVersion(Buffer.from([1, 2, 3])), '1.2.3');
  });

  it('returns null for a short or missing payload', () => {
    assert.equal(decodeVersion(Buffer.from([1, 2])), null);
    assert.equal(decodeVersion(null), null);
  });
});

describe('encodeCurrentTime', () => {
  it('writes uint32 LE Unix seconds', () => {
    assert.deepEqual(encodeCurrentTime(0x01020304), Buffer.from([0x04, 0x03, 0x02, 0x01]));
  });
});
