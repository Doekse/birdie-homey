'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { ClimateTracker } = require('../lib/BLE/climateTracker');

const STEP = 10 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

/** One log entry as the 14 bytes of the spec. */
function logPacket(t) {
  const buf = Buffer.alloc(14);
  buf.writeUInt16LE(700, 0);
  buf.writeInt32LE(21000, 2);
  buf.writeInt32LE(50000, 6);
  buf.writeUInt32LE(Math.floor(t / 1000), 10);
  return buf;
}

/**
 * Birdie log stand-in: `count` readings every 10 minutes, newest first, one per
 * packet. After the last one it just stops, as the Birdie does.
 */
function fakeLog(count) {
  const state = {
    count, packets: 0, failAfter: Infinity, end: Date.now() - HOUR,
  };
  state.stream = async (onPacket) => {
    for (let i = 0; i < state.count; i++) {
      state.packets += 1;
      if (state.packets > state.failAfter) throw new Error('disconnected');
      if (onPacket(logPacket(state.end - i * STEP))) return;
    }
  };
  return state;
}

/** Just enough of a Homey device, with everything it was asked to do recorded. */
function fakeDevice() {
  const store = {};
  const capabilities = {};
  const sent = { notifications: [], healthTriggers: [] };
  const device = {
    sent,
    store,
    capabilities,
    log: () => {},
    error: () => {},
    getStoreValue: (key) => store[key] ?? null,
    setStoreValue: async (key, value) => {
      store[key] = value;
    },
    getCapabilityValue: (id) => capabilities[id] ?? null,
    setCapabilityValue: async (id, value) => {
      capabilities[id] = value;
    },
    getSetting: (key) => ({ mold_risk_threshold: 'high', room_health_threshold: 'not_great' })[key],
    homey: {
      __: (key) => key,
      notifications: {
        createNotification: async ({ excerpt }) => sent.notifications.push(excerpt),
      },
      app: {
        triggers: {
          moldRiskIncreased: { trigger: async () => {} },
          moldRiskDecreased: { trigger: async () => {} },
          roomHealthLevelChanged: { trigger: async (d, tokens, state) => sent.healthTriggers.push(state.level) },
        },
      },
    },
  };
  return device;
}

function trackerWith(log) {
  const device = fakeDevice();
  const noLiveReading = async () => {
    throw new Error('no live reading');
  };
  const tracker = new ClimateTracker(device, noLiveReading, log.stream);
  return { device, tracker };
}

describe('ClimateTracker.backfill', () => {
  it('reads the week in one stream, and shows both scores', async () => {
    const log = fakeLog(2000);
    const { device, tracker } = trackerWith(log);

    await tracker.backfill();

    assert.ok(tracker._history.length > 1000 && tracker._history.length <= 1014);
    assert.ok(log.packets < 1030, `${log.packets} packets`); // it stops after the week, not the whole log
    assert.ok(Date.now() - device.store.readingHistoryStartedAt > 7 * 24 * HOUR - 2 * HOUR);
    assert.equal(device.store.dataLogReadInFull, true);
    assert.notEqual(device.capabilities.measure_mold_risk, 'mold_risk.calculating');
    assert.notEqual(device.capabilities.level_room_health, 'calculating');
    // Calculated in one go, so only the "calculated" notification
    assert.deepEqual(device.sent.notifications, ['mold_risk.notification.initialized']);
  });

  it('keeps calculating, and says so once, when the Birdie has logged less than 24 hours', async () => {
    const { device, tracker } = trackerWith(fakeLog(18));
    await tracker.backfill();
    await tracker.backfill();

    assert.equal(device.capabilities.measure_mold_risk, 'mold_risk.calculating');
    assert.notEqual(device.capabilities.level_room_health, 'calculating');
    assert.deepEqual(device.sent.notifications, ['mold_risk.notification.initializing']);
  });

  it('reads the whole week again after a dropped connection, then only the gap', async () => {
    const log = fakeLog(2000);
    const { device, tracker } = trackerWith(log);

    log.failAfter = 400;
    await tracker.backfill();
    assert.notEqual(device.store.dataLogReadInFull, true);
    assert.equal(tracker._history.length, 0);

    log.failAfter = Infinity;
    log.packets = 0;
    await tracker.backfill();
    assert.equal(device.store.dataLogReadInFull, true);
    const before = tracker._history.length;
    assert.ok(before > 1000);

    log.packets = 0;
    log.end += 2 * STEP; // two readings logged while away
    log.count += 2;
    await tracker.backfill();
    assert.ok(log.packets < 10, `${log.packets} packets`);
    assert.equal(tracker._history[tracker._history.length - 1].t, Math.floor(log.end / 1000) * 1000);
    assert.ok(tracker._history.length >= before);
  });

  it('uses a log with duplicate, odd and future stamps', async () => {
    const end = Date.now() - 5 * 60 * 1000;
    const stamps = [end + 2 * HOUR, end, end, end - STEP, end - 3 * STEP, end - 2 * STEP, end - 4 * STEP];
    const stream = async (onPacket) => stamps.some((t) => onPacket(logPacket(t)));
    const { device, tracker } = trackerWith({ stream });
    await tracker.backfill();

    const times = tracker._history.map((s) => s.t);
    assert.equal(times.length, 5);
    assert.deepEqual(times, [...times].sort((a, b) => a - b));
    assert.ok(times.every((t) => t <= Date.now()));
    assert.equal(device.store.dataLogReadInFull, true);
    assert.notEqual(device.capabilities.level_room_health, 'calculating');
  });
});

describe('ClimateTracker room health', () => {
  it('shows "calculating" without readings and triggers only for a real level', async () => {
    const { device, tracker } = trackerWith(fakeLog(100));

    await tracker._updateRoomHealth(Date.now(), true);
    assert.equal(device.capabilities.level_room_health, 'calculating');
    assert.equal(device.capabilities.alarm_room_health, false);
    assert.deepEqual(device.sent.healthTriggers, []);

    await tracker.backfill();
    assert.notEqual(device.capabilities.level_room_health, 'calculating');
    assert.equal(device.sent.healthTriggers.length, 1);
  });

  it('turns the alarm on from the threshold status, and follows a changed threshold', async () => {
    const { device, tracker } = trackerWith(fakeLog(100));
    await tracker.backfill();
    const level = device.capabilities.level_room_health;
    const worst = ['excellent', 'pretty_good', 'not_great', 'act_now'];

    await tracker.syncRoomHealthAlarm('not_great');
    assert.equal(device.capabilities.alarm_room_health, worst.indexOf(level) >= 2);
    await tracker.syncRoomHealthAlarm('pretty_good');
    assert.equal(device.capabilities.alarm_room_health, level !== 'excellent');
  });
});
