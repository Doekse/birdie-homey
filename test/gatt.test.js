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
  decodeName,
  encodeCo2Threshold,
  encodeCoolDownPeriod,
  encodeCurrentTime,
} = require('../lib/BLE/gatt');

/** A value as the Birdie sends temperature and humidity: int32 LE thousandths. */
function int32(value) {
  const buf = Buffer.alloc(4);
  buf.writeInt32LE(value, 0);
  return buf;
}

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

  it('reads the 4 bytes the Birdie sends, below zero and above 32.7 °C too', () => {
    assert.equal(decodeTemperature(int32(23100)), 23.1);
    assert.equal(decodeTemperature(int32(-4500)), -4.5);
    assert.equal(decodeTemperature(int32(35200)), 35.2);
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
  it('reads humidity above 65.5 % from the 4 bytes the Birdie sends', () => {
    assert.equal(decodeHumidity(int32(72000)), 72);
    assert.equal(decodeHumidity(int32(99500)), 99.5);
    assert.equal(decodeHumidity(int32(41230)), 41.23);
  });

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
  it('reads 0–100 % from firmware 1.7.0', () => {
    for (const firmware of ['1.7.0', '1.7.4', '1.10.0', '2.0.0']) {
      for (const raw of [1, 4, 50, 61, 100]) {
        assert.equal(decodeBatteryLevel(Buffer.from([raw]), firmware), raw);
      }
    }
  });

  it('is unknown on 1.7.0+ for 0 (not measured yet) and above 100', () => {
    assert.equal(decodeBatteryLevel(Buffer.from([0]), '1.7.0'), null);
    assert.equal(decodeBatteryLevel(Buffer.from([101]), '1.7.0'), null);
    assert.equal(decodeBatteryLevel(Buffer.from([255]), '1.7.4'), null);
  });

  it('maps the five stages below 1.7.0 to percentages', () => {
    for (const firmware of ['1.6.9', '1.5.0', '0.9.12']) {
      assert.deepEqual(
        [0, 1, 2, 3, 4].map((raw) => decodeBatteryLevel(Buffer.from([raw]), firmware)),
        [100, 75, 50, 25, 0],
      );
      assert.equal(decodeBatteryLevel(Buffer.from([5]), firmware), null);
      assert.equal(decodeBatteryLevel(Buffer.from([50]), firmware), null);
    }
  });

  it('is unknown without a firmware version', () => {
    assert.equal(decodeBatteryLevel(Buffer.from([3]), null), null);
    assert.equal(decodeBatteryLevel(Buffer.from([3]), '1.7'), null);
    assert.equal(decodeBatteryLevel(Buffer.from([3]), 'garbage'), null);
  });

  it('returns null when the buffer is empty', () => {
    assert.equal(decodeBatteryLevel(Buffer.alloc(0), '1.7.0'), null);
  });
});

describe('decodeName', () => {
  it('keeps the old name as it is', () => {
    assert.equal(decodeName(' Birdie Pro-E5:F6 '), 'Birdie Pro-E5:F6');
  });

  it('shows the 1.7.0+ name as Birdie Pro-XX:XX from the last two MAC bytes', () => {
    assert.equal(decodeName('Pro-A1B2C3D4E5F6'), 'Birdie Pro-E5:F6');
    assert.equal(decodeName(' Pro-a1b2c3d4e5f6 '), 'Birdie Pro-E5:F6');
  });

  it('does not take other devices', () => {
    for (const name of ['Pro-A1B2C3', 'Pro-A1B2C3D4E5F6G', 'Pro-A1B2C3D4E5FZ', 'Pro Controller', 'Birdie Go-AB:CD', '', undefined]) {
      assert.equal(decodeName(name), null, name);
    }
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
