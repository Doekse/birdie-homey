'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  versionTuple, batteryPercent, isFullMacName, isBirdieProName, displayName,
} = require('../lib/Utils/firmware');

describe('versionTuple', () => {
  it('reads major.minor.patch and nothing else', () => {
    assert.deepEqual(versionTuple('1.7.0'), [1, 7, 0]);
    assert.deepEqual(versionTuple('1.10.2'), [1, 10, 2]);
    assert.equal(versionTuple(null), null);
    assert.equal(versionTuple(''), null);
    assert.equal(versionTuple('1.7'), null);
    assert.equal(versionTuple('1.7.x'), null);
  });
});

describe('batteryPercent', () => {
  it('reads 0–100 % from firmware 1.7.0', () => {
    for (const fw of ['1.7.0', '1.7.4', '1.10.0', '2.0.0']) {
      for (const raw of [1, 4, 50, 61, 100]) {
        assert.equal(batteryPercent(raw, fw), raw);
      }
    }
  });

  it('is unknown on 1.7.0+ for 0 (not measured yet) and above 100', () => {
    assert.equal(batteryPercent(0, '1.7.0'), null);
    assert.equal(batteryPercent(101, '1.7.0'), null);
    assert.equal(batteryPercent(255, '1.7.4'), null);
  });

  it('reads five stages below 1.7.0', () => {
    for (const fw of ['1.6.9', '1.5.0', '0.9.12']) {
      assert.deepEqual([0, 1, 2, 3, 4].map((raw) => batteryPercent(raw, fw)), [100, 75, 50, 25, 0]);
      assert.equal(batteryPercent(5, fw), null);
      assert.equal(batteryPercent(50, fw), null);
    }
  });

  it('is unknown without a firmware version or a raw value', () => {
    assert.equal(batteryPercent(3, null), null);
    assert.equal(batteryPercent(3, 'garbage'), null);
    assert.equal(batteryPercent(null, '1.7.0'), null);
  });
});

describe('Birdie Pro names', () => {
  it('recognises the old and the 1.7.0+ names', () => {
    assert.equal(isBirdieProName('Birdie Pro-E5:F6'), true);
    assert.equal(isBirdieProName('Pro-A1B2C3D4E5F6'), true);
    assert.equal(isBirdieProName('Pro-a1b2c3d4e5f6'), true);
    assert.equal(isBirdieProName(' Pro-A1B2C3D4E5F6 '), true);
  });

  it('does not take other "Pro-" devices', () => {
    assert.equal(isFullMacName('Pro-A1B2C3'), false);
    assert.equal(isFullMacName('Pro-A1B2C3D4E5F6G'), false);
    assert.equal(isFullMacName('Pro-A1B2C3D4E5FZ'), false);
    assert.equal(isBirdieProName('Pro Controller'), false);
    assert.equal(isBirdieProName('Birdie Go-AB:CD'), false);
    assert.equal(isBirdieProName(''), false);
    assert.equal(isBirdieProName(undefined), false);
  });

  it('shows the 1.7.0+ name as Birdie Pro-XX:XX from the last two MAC bytes', () => {
    assert.equal(displayName('Pro-A1B2C3D4E5F6'), 'Birdie Pro-E5:F6');
    assert.equal(displayName('Pro-a1b2c3d4e5f6'), 'Birdie Pro-E5:F6');
  });

  it('keeps the old name as it is', () => {
    assert.equal(displayName(' Birdie Pro-E5:F6 '), 'Birdie Pro-E5:F6');
  });
});
