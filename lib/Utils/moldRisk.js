'use strict';

/*
 * Mold risk, as the Birdie app calculates it (hooks/moldRiskScore.ts on
 * birdie/experimental, Dec 2026).
 *
 * Mold risk builds up over time from humidity, which is what mold needs; cold
 * rooms make it worse (cold walls get damp even when the air is only 60–65 %).
 * CO₂ is not part of it. Every clock hour the score moves by humidityChange plus
 * coldBonus, kept between 0 and MAX_SCORE (12 mushrooms). The score is replayed
 * from BASELINE_SCORE over the readings of the last 7 days, so the same readings
 * always give the same answer.
 */

const HOUR_MS = 60 * 60 * 1000;

const BASELINE_SCORE = 15;
const MAX_SCORE = 96;
const WINDOW_MS = 7 * 24 * HOUR_MS;

/** Homey shows "Calculating…" until it has collected readings for this long. */
const CALCULATING_MS = 24 * HOUR_MS;

const BAND_IDS = Object.freeze({
  CALCULATING: 'calculating',
  LOW: 'low',
  MODERATE: 'moderate',
  HIGH: 'high',
  VERY_HIGH: 'very_high',
});

/** Ordered risk bands for increase/decrease Flow triggers (excludes calculating). */
const RISK_BAND_ORDER = Object.freeze([
  BAND_IDS.LOW,
  BAND_IDS.MODERATE,
  BAND_IDS.HIGH,
  BAND_IDS.VERY_HIGH,
]);

/**
 * Score change per hour from the relative humidity: dry air lets the risk fall again.
 * @param {number} rh - Relative humidity (%)
 * @returns {number}
 */
function humidityChange(rh) {
  if (rh >= 80) return 3;
  if (rh >= 70) return 2;
  if (rh >= 65) return 1;
  if (rh >= 55) return 0;
  if (rh >= 45) return -1;
  return -2;
}

/**
 * Cold and damp: condensation on walls and windows.
 * @param {number} celsius
 * @param {number} rh
 * @returns {number}
 */
function coldBonus(celsius, rh) {
  return celsius < 18 && rh >= 60 ? 1 : 0;
}

/**
 * Mushrooms (1–12) from the score, as the app shows them.
 * @param {number} score
 * @returns {number}
 */
function mushroomsFromScore(score) {
  if (score <= 8) return 1;
  return Math.min(12, Math.ceil(score / 8));
}

/**
 * The score at `at`, replayed from the baseline over the readings of the 7 days
 * before it, one step per clock hour (the first reading of each hour counts).
 *
 * @param {{ t: number, temp: number, hum: number }[]} samples - Sorted by time
 * @param {number} at - Epoch ms
 * @returns {number}
 */
function moldScoreAt(samples, at) {
  const from = at - WINDOW_MS;
  let score = BASELINE_SCORE;
  let lastHour = -Infinity;
  for (const s of samples) {
    if (s.t <= from) continue;
    if (s.t > at) break;
    const hour = Math.floor(s.t / HOUR_MS);
    if (hour <= lastHour) continue;
    lastHour = hour;
    const change = humidityChange(s.hum) + coldBonus(s.temp, s.hum);
    score = Math.min(MAX_SCORE, Math.max(0, score + change));
  }
  return score;
}

/**
 * Homey risk band from mushrooms. The app says "No worries" up to 3 mushrooms and
 * "Mold could be moving in soon" up to 6; Homey splits the rest in two.
 *
 * @param {number} mushrooms - 1–12
 * @returns {'low' | 'moderate' | 'high' | 'very_high'}
 */
function riskBandFromMushrooms(mushrooms) {
  if (mushrooms <= 3) return BAND_IDS.LOW;
  if (mushrooms <= 6) return BAND_IDS.MODERATE;
  if (mushrooms <= 9) return BAND_IDS.HIGH;
  return BAND_IDS.VERY_HIGH;
}

/**
 * Whether Homey has collected readings for too short a time to show a risk.
 * @param {number | null | undefined} historyStartedAt - Epoch ms of the first stored reading
 * @param {number} [nowMs]
 * @returns {boolean}
 */
function isCalculating(historyStartedAt, nowMs = Date.now()) {
  return historyStartedAt == null || nowMs - historyStartedAt < CALCULATING_MS;
}

/**
 * Mold risk band at `at`, or `calculating` while there is too little history.
 * @param {{ t: number, temp: number, hum: number }[]} samples
 * @param {number | null | undefined} historyStartedAt
 * @param {number} [at]
 * @returns {{ bandId: string, mushrooms: number | null }}
 */
function moldRiskAt(samples, historyStartedAt, at = Date.now()) {
  if (isCalculating(historyStartedAt, at) || samples.length === 0) {
    return { bandId: BAND_IDS.CALCULATING, mushrooms: null };
  }
  const mushrooms = mushroomsFromScore(moldScoreAt(samples, at));
  return { bandId: riskBandFromMushrooms(mushrooms), mushrooms };
}

/**
 * Whether a band id is a settled risk level (not `calculating`).
 * @param {string} bandId
 * @returns {boolean}
 */
function isRiskBand(bandId) {
  return RISK_BAND_ORDER.includes(bandId);
}

/**
 * Detects band step up/down for measure_mold_risk_increased/decreased triggers.
 * Ignores transitions involving `calculating` or unknown ids.
 *
 * @param {string} prevBandId
 * @param {string} nextBandId
 * @returns {{ increased: boolean, decreased: boolean }}
 */
function compareRiskBands(prevBandId, nextBandId) {
  if (!isRiskBand(prevBandId) || !isRiskBand(nextBandId)) {
    return { increased: false, decreased: false };
  }
  const prevIdx = RISK_BAND_ORDER.indexOf(prevBandId);
  const nextIdx = RISK_BAND_ORDER.indexOf(nextBandId);
  return {
    increased: nextIdx > prevIdx,
    decreased: nextIdx < prevIdx,
  };
}

/**
 * Whether the device left the calculating period and reported a settled risk band.
 * @param {string} prevBandId
 * @param {string} nextBandId
 * @returns {boolean}
 */
function hasFinishedInitializing(prevBandId, nextBandId) {
  return prevBandId === BAND_IDS.CALCULATING && isRiskBand(nextBandId);
}

/**
 * Whether the current band meets or exceeds the user-selected threshold.
 * Unsettled bands (e.g. `calculating`) never trigger the alarm.
 *
 * @param {string} bandId
 * @param {string} thresholdBandId - `moderate` | `high` | `very_high`
 * @returns {boolean}
 */
function isMoldRiskAlarmActive(bandId, thresholdBandId) {
  if (!isRiskBand(bandId) || !isRiskBand(thresholdBandId)) {
    return false;
  }
  return RISK_BAND_ORDER.indexOf(bandId) >= RISK_BAND_ORDER.indexOf(thresholdBandId);
}

module.exports = {
  BASELINE_SCORE,
  MAX_SCORE,
  WINDOW_MS,
  CALCULATING_MS,
  BAND_IDS,
  humidityChange,
  coldBonus,
  mushroomsFromScore,
  moldScoreAt,
  riskBandFromMushrooms,
  isCalculating,
  moldRiskAt,
  isRiskBand,
  compareRiskBands,
  hasFinishedInitializing,
  isMoldRiskAlarmActive,
};
