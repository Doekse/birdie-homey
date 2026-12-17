'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { parseCo2, parseTemperature, parseHumidity } = require('../lib/Utils/sensorValues');

const int32 = (v) => {
  const b = Buffer.alloc(4);
  b.writeInt32LE(v, 0);
  return b;
};

describe('sensor values', () => {
  it('reads humidity above 65.5 % from the 4 bytes the Birdie sends', () => {
    assert.equal(parseHumidity(int32(72000)), 72);
    assert.equal(parseHumidity(int32(99500)), 99.5);
    assert.equal(parseHumidity(int32(41230)), 41.23);
  });

  it('reads temperature from 4 bytes, below zero and above 32.7 °C too', () => {
    assert.equal(parseTemperature(int32(23100)), 23.1);
    assert.equal(parseTemperature(int32(-4500)), -4.5);
    assert.equal(parseTemperature(int32(35200)), 35.2);
  });

  it('still reads a 2-byte value', () => {
    assert.equal(parseHumidity(Buffer.from([0x10, 0xa4])), 42);
    assert.equal(parseTemperature(Buffer.from([0x3c, 0x5a])), 23.1);
  });

  it('reads CO2 as 2 bytes in ppm', () => {
    assert.equal(parseCo2(Buffer.from([0x9c, 0x04])), 1180);
  });

  it('is unknown for an empty or too short value', () => {
    assert.equal(parseHumidity(Buffer.alloc(0)), null);
    assert.equal(parseTemperature(Buffer.alloc(1)), null);
    assert.equal(parseCo2(null), null);
  });
});
