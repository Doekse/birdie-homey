'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  LABEL_IDS, subScoresFor, scoreForReading, labelFor, roomHealthAt, isRoomHealthAlarmActive,
} = require('../lib/BLE/roomHealth');

const NOW = Date.UTC(2026, 9, 28, 12, 0, 0);
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

// One sample every 10 minutes, `daysAgoFrom` → `daysAgoTo` (as in the app's tests)
function samples(daysAgoFrom, daysAgoTo, readings) {
  const out = [];
  for (let t = NOW - daysAgoFrom * DAY; t <= NOW - daysAgoTo * DAY; t += 10 * MIN) {
    out.push({
      t, co2: readings.co2, temp: readings.temp, hum: readings.hum,
    });
  }
  return out;
}

const SCORE_50 = { co2: 1350, temp: 21, hum: 40 };
const SCORE_90 = { co2: 925, temp: 21, hum: 40 };

// The four states from the app's design canvas (hooks/roomHealthScore.ts)
const APP_CASES = [
  [850, 21.5, 44, 96, 'excellent'],
  [1180, 23.1, 49, 67, 'not_great'],
  [950, 22.5, 78, 33, 'act_now'],
  [1700, 19.0, 32, 35, 'act_now'],
];

describe('room health per reading (same cases as the Birdie app)', () => {
  for (const [co2, temp, hum, score, label] of APP_CASES) {
    it(`${co2} ppm / ${temp} °C / ${hum} % → ${score}`, () => {
      const result = scoreForReading({ co2, temp, hum });
      assert.equal(result, score);
      assert.equal(labelFor(result), label);
    });
  }

  it('follows the comfort zones: full marks when ideal, 60 at the edge of ok', () => {
    const at = (temp, hum) => {
      const { temp: t, hum: h } = subScoresFor({ co2: 600, temp, hum });
      return [t, h];
    };
    assert.deepEqual(at(20, 40), [100, 100]);
    assert.deepEqual(at(24, 60), [100, 100]);
    assert.deepEqual(at(18, 35), [60, 60]);
    assert.deepEqual(at(26, 65), [60, 60]);
    assert.deepEqual(at(16, 25), [0, 0]);
    assert.deepEqual(at(28, 80), [0, 0]);
  });

  it('caps the total at the weakest sub-score + 25', () => {
    assert.equal(scoreForReading({ co2: 600, temp: 21, hum: 85 }), 25);
  });

  it('counts CO2 as good air only up to about 1100 ppm when the rest is perfect', () => {
    assert.equal(scoreForReading({ co2: 1000, temp: 22, hum: 50 }), 84);
    assert.equal(scoreForReading({ co2: 1100, temp: 22, hum: 50 }), 75);
    assert.equal(scoreForReading({ co2: 1150, temp: 22, hum: 50 }), 70);
  });

  it('uses the app\'s label boundaries', () => {
    assert.equal(labelFor(90), LABEL_IDS.EXCELLENT);
    assert.equal(labelFor(89), LABEL_IDS.PRETTY_GOOD);
    assert.equal(labelFor(75), LABEL_IDS.PRETTY_GOOD);
    assert.equal(labelFor(74), LABEL_IDS.NOT_GREAT);
    assert.equal(labelFor(50), LABEL_IDS.NOT_GREAT);
    assert.equal(labelFor(49), LABEL_IDS.ACT_NOW);
  });
});

describe('room health over 7 days (same cases as the Birdie app)', () => {
  it('is null without any readings', () => {
    assert.equal(roomHealthAt([], NOW), null);
  });

  it('matches the single-reading score when every reading is the same', () => {
    const r = { co2: 1180, temp: 23.1, hum: 49 };
    assert.equal(roomHealthAt(samples(7, 0, r), NOW).score, scoreForReading(r));
  });

  it('checks the 50 and 90 reference readings', () => {
    assert.equal(scoreForReading(SCORE_50), 50);
    assert.equal(scoreForReading(SCORE_90), 90);
  });

  for (const [goodDays, expected] of [[1, 63], [2, 72], [3, 79]]) {
    it(`a 50-week turned 90 shows ~${expected} after ${goodDays} good day(s)`, () => {
      const data = [
        ...samples(8, goodDays + 1 / 144, SCORE_50),
        ...samples(goodDays, 0, SCORE_90),
      ];
      assert.ok(Math.abs(roomHealthAt(data, NOW).score - expected) <= 1);
    });
  }

  it('ignores readings older than 7 days', () => {
    const data = [...samples(20, 7.01, SCORE_50), ...samples(7, 0, SCORE_90)];
    assert.deepEqual(roomHealthAt(data, NOW), { score: 90, labelId: LABEL_IDS.EXCELLENT });
  });
});

describe('isRoomHealthAlarmActive', () => {
  it('is active at the threshold status or worse', () => {
    assert.equal(isRoomHealthAlarmActive(LABEL_IDS.NOT_GREAT, LABEL_IDS.NOT_GREAT), true);
    assert.equal(isRoomHealthAlarmActive(LABEL_IDS.ACT_NOW, LABEL_IDS.PRETTY_GOOD), true);
    assert.equal(isRoomHealthAlarmActive(LABEL_IDS.PRETTY_GOOD, LABEL_IDS.NOT_GREAT), false);
  });

  it('is inactive while calculating or for an unknown threshold', () => {
    assert.equal(isRoomHealthAlarmActive('calculating', LABEL_IDS.PRETTY_GOOD), false);
    assert.equal(isRoomHealthAlarmActive(LABEL_IDS.ACT_NOW, 'high'), false);
  });
});
