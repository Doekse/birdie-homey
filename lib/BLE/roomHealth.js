'use strict';

/*
 * Room health, as the Birdie app calculates it (birdie/experimental, Dec 2026):
 * hooks/roomHealthScore.ts, hooks/roomHealthWeekly.ts and utils/comfortRanges.ts.
 *
 * Every reading gets a score from 0 to 100 from CO₂ (40 %), temperature (30 %)
 * and humidity (30 %), capped at the worst sub-score + 25. The room health is the
 * average over the last 7 days, where a reading's weight halves every 48 hours.
 * Keep the numbers identical to the app.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const WINDOW_DAYS = 7;
const HALF_LIFE_HOURS = 48;

/** Score at the outer edge of the ok zone. */
const SCORE_AT_OK_EDGE = 60;

const TEMPERATURE = Object.freeze({
  idealLow: 20, idealHigh: 24, okMargin: 2, zeroLow: 16, zeroHigh: 28,
});
const HUMIDITY = Object.freeze({
  idealLow: 40, idealHigh: 60, okMargin: 5, zeroLow: 25, zeroHigh: 80,
});

/**
 * @param {{ idealLow: number, idealHigh: number, okMargin: number, zeroLow: number, zeroHigh: number }} r
 * @returns {[number, number][]}
 */
function twoSidedCurve(r) {
  return [
    [r.zeroLow, 0],
    [r.idealLow - r.okMargin, SCORE_AT_OK_EDGE],
    [r.idealLow, 100],
    [r.idealHigh, 100],
    [r.idealHigh + r.okMargin, SCORE_AT_OK_EDGE],
    [r.zeroHigh, 0],
  ];
}

const CURVES = Object.freeze({
  co2: [[800, 100], [1000, 60], [1400, 20], [2000, 0]],
  temp: twoSidedCurve(TEMPERATURE),
  hum: twoSidedCurve(HUMIDITY),
});

const WEIGHTS = Object.freeze({ co2: 0.4, temp: 0.3, hum: 0.3 });
const WEAKEST_LINK_MARGIN = 25;

/** Label ids, from best to worst; the level_room_health capability has their titles. */
const LABEL_IDS = Object.freeze({
  EXCELLENT: 'excellent',
  PRETTY_GOOD: 'pretty_good',
  NOT_GREAT: 'not_great',
  ACT_NOW: 'act_now',
});

/** Worst last, so a level meets a threshold when it comes at or after it. */
const LEVEL_ORDER = Object.values(LABEL_IDS);

/** The level shown until there is a reading; it is not a Flow card choice. */
const CALCULATING_ID = 'calculating';

/**
 * Piecewise-linear curve: points are [input, score], sorted by input.
 * @param {[number, number][]} points
 * @param {number} x
 * @returns {number}
 */
function curve(points, x) {
  if (x <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1];
    const [x1, y1] = points[i];
    if (x <= x1) return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
  }
  return points[points.length - 1][1];
}

/**
 * @param {{ co2: number, temp: number, hum: number }} r
 * @returns {{ co2: number, temp: number, hum: number }}
 */
function subScoresFor(r) {
  return {
    co2: curve(CURVES.co2, r.co2),
    temp: curve(CURVES.temp, r.temp),
    hum: curve(CURVES.hum, r.hum),
  };
}

/**
 * Unrounded score for one reading's sub-scores.
 * @param {{ co2: number, temp: number, hum: number }} s
 * @returns {number}
 */
function rawTotal(s) {
  const weighted = WEIGHTS.co2 * s.co2 + WEIGHTS.temp * s.temp + WEIGHTS.hum * s.hum;
  const cap = Math.min(s.co2, s.temp, s.hum) + WEAKEST_LINK_MARGIN;
  return Math.min(weighted, cap);
}

/**
 * Score (0–100) for a single reading.
 * @param {{ co2: number, temp: number, hum: number }} r
 * @returns {number}
 */
function scoreForReading(r) {
  return Math.round(rawTotal(subScoresFor(r)));
}

/**
 * @param {number} score
 * @returns {string}
 */
function labelFor(score) {
  if (score >= 90) return LABEL_IDS.EXCELLENT;
  if (score >= 75) return LABEL_IDS.PRETTY_GOOD;
  if (score >= 50) return LABEL_IDS.NOT_GREAT;
  return LABEL_IDS.ACT_NOW;
}

/**
 * Room health at `at` with what drives it: the weighted averages of the three
 * sub-scores and of the readings themselves, over the same 7 days, as the Birdie
 * app's weeklyRoomHealth does. The room health widget names the weakest of the three.
 *
 * @param {{ t: number, co2: number, temp: number, hum: number }[]} samples
 * @param {number} [at]
 * @returns {{
 *   score: number, labelId: string,
 *   subScores: { co2: number, temp: number, hum: number },
 *   averages: { co2: number, temp: number, hum: number },
 * } | null}
 */
function roomHealthDetailsAt(samples, at = Date.now()) {
  const from = at - WINDOW_DAYS * DAY_MS;
  let weightSum = 0;
  let scoreSum = 0;
  const subSums = { co2: 0, temp: 0, hum: 0 };
  const readingSums = { co2: 0, temp: 0, hum: 0 };
  for (const s of samples) {
    if (s.t > at || s.t <= from) continue;
    const w = 0.5 ** ((at - s.t) / HOUR_MS / HALF_LIFE_HOURS);
    const subs = subScoresFor(s);
    weightSum += w;
    scoreSum += w * rawTotal(subs);
    for (const key of Object.keys(subSums)) {
      subSums[key] += w * subs[key];
      readingSums[key] += w * s[key];
    }
  }
  if (weightSum === 0) return null;
  const mean = (sums) => ({ co2: sums.co2 / weightSum, temp: sums.temp / weightSum, hum: sums.hum / weightSum });
  const score = Math.round(scoreSum / weightSum);
  return {
    score,
    labelId: labelFor(score),
    subScores: mean(subSums),
    averages: mean(readingSums),
  };
}

/**
 * Room health at `at` from the readings of the 7 days before it, or null when
 * there are none.
 *
 * @param {{ t: number, co2: number, temp: number, hum: number }[]} samples
 * @param {number} [at]
 * @returns {{ score: number, labelId: string } | null}
 */
function roomHealthAt(samples, at = Date.now()) {
  const details = roomHealthDetailsAt(samples, at);
  return details && { score: details.score, labelId: details.labelId };
}

/**
 * Whether the level is the threshold or worse. `calculating` never is.
 *
 * @param {string} levelId
 * @param {string} thresholdId - `pretty_good` | `not_great` | `act_now`
 * @returns {boolean}
 */
function isRoomHealthAlarmActive(levelId, thresholdId) {
  const level = LEVEL_ORDER.indexOf(levelId);
  const threshold = LEVEL_ORDER.indexOf(thresholdId);
  return level !== -1 && threshold !== -1 && level >= threshold;
}

module.exports = {
  LABEL_IDS,
  CALCULATING_ID,
  subScoresFor,
  scoreForReading,
  labelFor,
  roomHealthAt,
  roomHealthDetailsAt,
  isRoomHealthAlarmActive,
  WEIGHTS,
  TEMPERATURE,
  HUMIDITY,
};
