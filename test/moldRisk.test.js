'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  BAND_IDS,
  BASELINE_SCORE,
  MAX_SCORE,
  CALCULATING_MS,
  humidityChange,
  coldBonus,
  mushroomsFromScore,
  moldScoreAt,
  riskBandFromMushrooms,
  isCalculating,
  moldRiskAt,
  compareRiskBands,
  hasFinishedInitializing,
  isMoldRiskAlarmActive,
} = require('../lib/Utils/moldRisk');

const HOUR = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 9, 29, 0, 0, 0);

// A reading every 10 minutes, like the Birdie's log
function series(fromHour, hours, hum, temp = 21) {
  return Array.from({ length: hours * 6 }, (_, i) => ({
    t: T0 + fromHour * HOUR + i * 10 * 60 * 1000,
    temp,
    hum,
    co2: 600,
  }));
}

// The score after `hours` hours of the same air, starting from the baseline
const scoreAfter = (hours, hum, temp) => moldScoreAt(series(0, hours, hum, temp), T0 + hours * HOUR);

describe('mold risk (same cases as the Birdie app)', () => {
  it('falls in a normal room, whatever the CO2', () => {
    const samples = series(0, 24, 45).map(({ t, temp, hum }) => ({
      t, temp, hum, co2: 1800,
    }));
    const score = moldScoreAt(samples, T0 + 24 * HOUR);
    assert.equal(score, 0);
    assert.equal(mushroomsFromScore(score), 1);
  });

  it('stays put at 55–65 % humidity', () => {
    assert.equal(scoreAfter(48, 60), BASELINE_SCORE);
  });

  it('builds up with humidity alone', () => {
    // Two days at 72 %: from 2 to 12 mushrooms
    assert.equal(mushroomsFromScore(scoreAfter(48, 72)), 12);
  });

  it('is worse in a cold, damp room', () => {
    assert.ok(scoreAfter(24, 66, 16) > scoreAfter(24, 66, 21));
    assert.equal(coldBonus(16, 66), 1);
    assert.equal(coldBonus(16, 50), 0);
  });

  it('is capped, so airing out brings it down within a few days', () => {
    const wet = series(0, 160, 85);
    assert.equal(moldScoreAt(wet, T0 + 160 * HOUR), MAX_SCORE);
    // Dry air (below 45 %): 2 days to zero
    const dried = [...series(0, 120, 85), ...series(120, 48, 40)];
    assert.equal(moldScoreAt(dried, T0 + 168 * HOUR), 0);
  });

  it('moves once per clock hour, not per reading', () => {
    const samples = [
      { t: T0, temp: 21, hum: 85 },
      { t: T0 + 10 * 60 * 1000, temp: 21, hum: 85 },
    ];
    assert.equal(moldScoreAt(samples, T0 + HOUR), BASELINE_SCORE + 3);
  });

  it('maps humidity to the hourly change', () => {
    assert.deepEqual([40, 50, 60, 66, 75, 85].map(humidityChange), [-2, -1, 0, 1, 2, 3]);
  });

  it('only looks at the last 7 days', () => {
    const recent = series(10 * 24, 24, 60);
    const withOldWet = [...series(0, 48, 90), ...recent];
    const at = T0 + 11 * 24 * HOUR;
    assert.equal(moldScoreAt(withOldWet, at), moldScoreAt(recent, at));
    assert.equal(moldScoreAt(recent, at), BASELINE_SCORE);
  });

  it('counts each clock hour once, however many readings it has', () => {
    const dense = series(0, 10, 75);
    const sparse = dense.filter((_, i) => i % 6 === 0);
    assert.equal(moldScoreAt(dense, T0 + 10 * HOUR), moldScoreAt(sparse, T0 + 10 * HOUR));
  });
});

describe('mushroomsFromScore', () => {
  it('matches the app table', () => {
    assert.equal(mushroomsFromScore(0), 1);
    assert.equal(mushroomsFromScore(8), 1);
    assert.equal(mushroomsFromScore(9), 2);
    assert.equal(mushroomsFromScore(24), 3);
    assert.equal(mushroomsFromScore(25), 4);
    assert.equal(mushroomsFromScore(48), 6);
    assert.equal(mushroomsFromScore(88), 11);
    assert.equal(mushroomsFromScore(89), 12);
    assert.equal(mushroomsFromScore(96), 12);
  });
});

describe('riskBandFromMushrooms', () => {
  it('splits the app\'s "No worries" (≤3) and "could be moving in" (≤6) and the rest', () => {
    assert.equal(riskBandFromMushrooms(1), BAND_IDS.LOW);
    assert.equal(riskBandFromMushrooms(3), BAND_IDS.LOW);
    assert.equal(riskBandFromMushrooms(4), BAND_IDS.MODERATE);
    assert.equal(riskBandFromMushrooms(6), BAND_IDS.MODERATE);
    assert.equal(riskBandFromMushrooms(7), BAND_IDS.HIGH);
    assert.equal(riskBandFromMushrooms(9), BAND_IDS.HIGH);
    assert.equal(riskBandFromMushrooms(10), BAND_IDS.VERY_HIGH);
    assert.equal(riskBandFromMushrooms(12), BAND_IDS.VERY_HIGH);
  });
});

describe('moldRiskAt', () => {
  it('is calculating for the first 24 hours of readings', () => {
    const samples = series(0, 23, 85);
    assert.equal(isCalculating(T0, T0 + CALCULATING_MS - 1), true);
    assert.equal(moldRiskAt(samples, T0, T0 + 23 * HOUR).bandId, BAND_IDS.CALCULATING);
    assert.equal(moldRiskAt(samples, T0, T0 + 23 * HOUR).mushrooms, null);
  });

  it('is calculating without any readings', () => {
    assert.equal(isCalculating(null), true);
    assert.equal(moldRiskAt([], T0, T0 + 48 * HOUR).bandId, BAND_IDS.CALCULATING);
  });

  it('shows the risk from 24 hours on', () => {
    const samples = series(0, 24, 72);
    const result = moldRiskAt(samples, T0, T0 + 24 * HOUR);
    // 15 + 24 × 2 = 63 → 8 mushrooms → high
    assert.deepEqual(result, { bandId: BAND_IDS.HIGH, mushrooms: 8 });
  });
});

describe('compareRiskBands', () => {
  it('detects step up and step down between risk bands', () => {
    assert.deepEqual(compareRiskBands(BAND_IDS.LOW, BAND_IDS.MODERATE), { increased: true, decreased: false });
    assert.deepEqual(compareRiskBands(BAND_IDS.HIGH, BAND_IDS.MODERATE), { increased: false, decreased: true });
    assert.deepEqual(compareRiskBands(BAND_IDS.MODERATE, BAND_IDS.MODERATE), { increased: false, decreased: false });
  });

  it('ignores transitions involving calculating', () => {
    assert.deepEqual(compareRiskBands(BAND_IDS.CALCULATING, BAND_IDS.LOW), { increased: false, decreased: false });
    assert.deepEqual(compareRiskBands(BAND_IDS.LOW, BAND_IDS.CALCULATING), { increased: false, decreased: false });
  });
});

describe('hasFinishedInitializing', () => {
  it('is true only when leaving calculating for a settled band', () => {
    assert.equal(hasFinishedInitializing(BAND_IDS.CALCULATING, BAND_IDS.LOW), true);
    assert.equal(hasFinishedInitializing(BAND_IDS.LOW, BAND_IDS.MODERATE), false);
    assert.equal(hasFinishedInitializing(BAND_IDS.CALCULATING, BAND_IDS.CALCULATING), false);
  });
});

describe('isMoldRiskAlarmActive', () => {
  it('is active when the band meets or exceeds the threshold', () => {
    assert.equal(isMoldRiskAlarmActive(BAND_IDS.MODERATE, BAND_IDS.MODERATE), true);
    assert.equal(isMoldRiskAlarmActive(BAND_IDS.VERY_HIGH, BAND_IDS.HIGH), true);
    assert.equal(isMoldRiskAlarmActive(BAND_IDS.LOW, BAND_IDS.MODERATE), false);
  });

  it('is inactive while calculating or for invalid thresholds', () => {
    assert.equal(isMoldRiskAlarmActive(BAND_IDS.CALCULATING, BAND_IDS.MODERATE), false);
    assert.equal(isMoldRiskAlarmActive(BAND_IDS.HIGH, BAND_IDS.CALCULATING), false);
  });
});
