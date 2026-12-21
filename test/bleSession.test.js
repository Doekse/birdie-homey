'use strict';

const { EventEmitter } = require('events');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { SERVICES, CHARACTERISTICS } = require('../lib/BLE/constants');
const { BirdieBLESession, FAILURES_BEFORE_UNAVAILABLE } = require('../lib/BLE/session');

const PERIPHERAL_UUID = 'aa:bb:cc:dd:ee:ff';

/**
 * Controllable stand-in for a Homey BLE characteristic.
 */
class FakeCharacteristic {
  constructor(uuid, value) {
    this.uuid = uuid.toUpperCase();
    this.value = value;
    this.writes = [];
    this.listener = null;
    this.unsubscribed = false;
  }

  async read() {
    return this.value;
  }

  async write(data) {
    this.writes.push(data);
  }

  async subscribeToNotifications(listener) {
    this.listener = listener;
  }

  async unsubscribeFromNotifications() {
    this.unsubscribed = true;
    this.listener = null;
  }

  push(value) {
    this.listener(value);
  }
}

/**
 * A fresh peripheral per connect, with every characteristic the device reads.
 */
function createBle() {
  const ble = {
    connectCount: 0,
    failNext: 0,
    peripherals: [],
    chars: {},
    async find(uuid) {
      assert.equal(uuid, PERIPHERAL_UUID);
      return {
        connect: async () => {
          ble.connectCount += 1;
          if (ble.failNext > 0) {
            ble.failNext -= 1;
            throw new Error('Connection timed out');
          }
          return ble.createPeripheral();
        },
      };
    },
    createPeripheral() {
      ble.chars = {
        env: [
          new FakeCharacteristic(CHARACTERISTICS.CO2, Buffer.from([0x20, 0x03])),
          new FakeCharacteristic(CHARACTERISTICS.TEMPERATURE, Buffer.from([0x10, 0x52])),
        ],
        config: [
          new FakeCharacteristic(CHARACTERISTICS.IAQ_THRESHOLD, Buffer.from([0xe8, 0x03])),
        ],
        time: [new FakeCharacteristic(CHARACTERISTICS.CURRENT_TIME, Buffer.alloc(4))],
        log: [
          new FakeCharacteristic(CHARACTERISTICS.LOG_DATA, Buffer.alloc(14)),
          new FakeCharacteristic(CHARACTERISTICS.LOG_INDEX, Buffer.alloc(2)),
        ],
      };
      const peripheral = new EventEmitter();
      peripheral.disconnected = false;
      peripheral.discoverServices = async () => [
        { uuid: SERVICES.ENVIRONMENTAL.toUpperCase(), discoverCharacteristics: async () => ble.chars.env },
        { uuid: SERVICES.CONFIGURATION, discoverCharacteristics: async () => ble.chars.config },
        { uuid: SERVICES.CURRENT_TIME, discoverCharacteristics: async () => ble.chars.time },
        { uuid: SERVICES.DATA_LOG, discoverCharacteristics: async () => ble.chars.log },
      ];
      peripheral.disconnect = async () => {
        peripheral.disconnected = true;
      };
      ble.peripherals.push(peripheral);
      return peripheral;
    },
    char(uuid) {
      return Object.values(ble.chars).flat().find((c) => c.uuid.toLowerCase() === uuid);
    },
  };
  return ble;
}

function createSession(ble, { onReport, onAvailability, translate } = {}) {
  return new BirdieBLESession(PERIPHERAL_UUID, {
    ble,
    notify: [CHARACTERISTICS.CO2, CHARACTERISTICS.TEMPERATURE],
    read: [CHARACTERISTICS.CO2, CHARACTERISTICS.TEMPERATURE, CHARACTERISTICS.IAQ_THRESHOLD],
    onReport,
    onAvailability,
    translate,
    timings: { reconnectMinMs: 5, reconnectMaxMs: 20 },
    now: () => 1_700_000_000_000,
  });
}

async function waitFor(predicate, timeoutMs = 500) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => {
      setTimeout(resolve, 2);
    });
  }
}

describe('BirdieBLESession', () => {
  it('connects, syncs the clock, reads every value, and reports available', async () => {
    const ble = createBle();
    const reports = [];
    const availability = [];
    const session = createSession(ble, {
      onReport: (uuid, buf) => reports.push([uuid, buf]),
      onAvailability: (up) => availability.push(up),
    });

    session.start();
    await waitFor(() => availability.length === 1);

    assert.equal(session.connected, true);
    assert.deepEqual(availability, [true]);
    assert.deepEqual(
      reports.map(([uuid]) => uuid).sort(),
      [CHARACTERISTICS.CO2, CHARACTERISTICS.TEMPERATURE, CHARACTERISTICS.IAQ_THRESHOLD].sort(),
    );
    const [time] = ble.char(CHARACTERISTICS.CURRENT_TIME).writes;
    assert.equal(time.readUInt32LE(0), 1_700_000_000);

    await session.close();
  });

  it('reports pushed notifications', async () => {
    const ble = createBle();
    const reports = [];
    const session = createSession(ble, { onReport: (uuid, buf) => reports.push([uuid, buf]) });
    session.start();
    await waitFor(() => session.connected && reports.length === 3);

    ble.char(CHARACTERISTICS.CO2).push(Buffer.from([0x58, 0x02]));
    await waitFor(() => reports.length === 4);
    assert.deepEqual(reports[3], [CHARACTERISTICS.CO2, Buffer.from([0x58, 0x02])]);

    await session.close();
  });

  it('writes to a discovered characteristic and refuses while disconnected', async () => {
    const ble = createBle();
    const session = createSession(ble);

    await assert.rejects(() => session.write(CHARACTERISTICS.IAQ_THRESHOLD, Buffer.from([1, 0])));

    session.start();
    await waitFor(() => session.connected);
    await session.write(CHARACTERISTICS.IAQ_THRESHOLD, Buffer.from([1, 0]));
    assert.deepEqual(ble.char(CHARACTERISTICS.IAQ_THRESHOLD).writes, [Buffer.from([1, 0])]);

    await session.close();
  });

  it('reads a value on request, and rejects while disconnected or without an answer in time', async () => {
    const ble = createBle();
    const session = new BirdieBLESession(PERIPHERAL_UUID, { ble, timings: { readTimeoutMs: 10 } });

    await assert.rejects(() => session.read(CHARACTERISTICS.CO2), /not connected/);

    session.start();
    await waitFor(() => session.connected);
    assert.deepEqual(await session.read(CHARACTERISTICS.CO2), Buffer.from([0x20, 0x03]));

    ble.char(CHARACTERISTICS.CO2).read = () => new Promise(() => {});
    await assert.rejects(() => session.read(CHARACTERISTICS.CO2), /No answer within 10 ms/);

    await session.close();
  });

  it('runs reads and writes one at a time, in the order asked', async () => {
    const ble = createBle();
    const session = createSession(ble);
    session.start();
    await waitFor(() => session.connected);

    let inFlight = 0;
    let most = 0;
    const order = [];
    const slow = (char, name, op) => {
      const original = char[op].bind(char);
      char[op] = async (...args) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        order.push(name);
        await new Promise((resolve) => {
          setTimeout(resolve, 5);
        });
        inFlight -= 1;
        return original(...args);
      };
    };
    slow(ble.char(CHARACTERISTICS.CO2), 'read co2', 'read');
    slow(ble.char(CHARACTERISTICS.IAQ_THRESHOLD), 'write threshold', 'write');
    slow(ble.char(CHARACTERISTICS.TEMPERATURE), 'read temp', 'read');

    await Promise.all([
      session.read(CHARACTERISTICS.CO2),
      session.write(CHARACTERISTICS.IAQ_THRESHOLD, Buffer.from([1, 0])),
      session.read(CHARACTERISTICS.TEMPERATURE),
    ]);
    assert.equal(most, 1);
    assert.deepEqual(order, ['read co2', 'write threshold', 'read temp']);

    ble.char(CHARACTERISTICS.CO2).read = async () => {
      throw new Error('boom');
    };
    await assert.rejects(() => session.read(CHARACTERISTICS.CO2), /boom/);
    assert.deepEqual(await session.read(CHARACTERISTICS.TEMPERATURE), Buffer.from([0x10, 0x52]));

    await session.close();
  });

  describe('stream', () => {
    const { LOG_DATA, LOG_INDEX } = CHARACTERISTICS;
    const startSession = async () => {
      const ble = createBle();
      const session = new BirdieBLESession(PERIPHERAL_UUID, { ble, timings: { silenceMs: 30 } });
      session.start();
      await waitFor(() => session.connected);
      return { ble, session };
    };
    /** Makes writing the index start a stream of these packets, one per 2 ms. */
    const streams = (ble, packets) => {
      ble.char(LOG_INDEX).write = async (data) => {
        ble.char(LOG_INDEX).writes.push(data);
        packets.forEach((packet, i) => setTimeout(() => ble.char(LOG_DATA).listener?.(packet), 2 * (i + 1)));
      };
    };

    it('subscribes, writes the index, and hands over packets until told to stop', async () => {
      const { ble, session } = await startSession();
      streams(ble, [Buffer.from([1]), Buffer.from([2]), Buffer.from([3]), Buffer.from([4])]);
      const got = [];

      await session.stream(LOG_DATA, LOG_INDEX, Buffer.from([0, 0]), (packet) => {
        got.push(packet[0]);
        return packet[0] === 3;
      });

      assert.deepEqual(got, [1, 2, 3]);
      assert.deepEqual(ble.char(LOG_INDEX).writes, [Buffer.from([0, 0])]);
      assert.equal(ble.char(LOG_DATA).unsubscribed, true);
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      assert.deepEqual(got, [1, 2, 3]); // the fourth, after the end, is not handed over
      await session.close();
    });

    it('ends when the Birdie goes quiet, also when it never says anything', async () => {
      const { ble, session } = await startSession();
      streams(ble, [Buffer.from([1]), Buffer.from([2])]);
      const got = [];
      await session.stream(LOG_DATA, LOG_INDEX, Buffer.from([0, 0]), (packet) => got.push(packet[0]) && false);
      assert.deepEqual(got, [1, 2]);

      streams(ble, []);
      await session.stream(LOG_DATA, LOG_INDEX, Buffer.from([0, 0]), () => assert.fail('no packet expected'));
      await session.close();
    });

    it('rejects while disconnected, or when the Birdie drops out during it', async () => {
      const { ble, session } = await startSession();
      streams(ble, [Buffer.from([1])]);
      const during = session.stream(LOG_DATA, LOG_INDEX, Buffer.from([0, 0]), () => {
        ble.peripherals[0].emit('disconnect');
        return true;
      });
      await assert.rejects(during, /disconnected during the stream/);

      await assert.rejects(() => session.stream(LOG_DATA, LOG_INDEX, Buffer.from([0, 0]), () => true), /not connected/);
      await session.close();
    });

    it('keeps a read asked for meanwhile waiting until the stream is over', async () => {
      const { ble, session } = await startSession();
      streams(ble, [Buffer.from([1]), Buffer.from([2])]);
      const order = [];
      const stream = session.stream(LOG_DATA, LOG_INDEX, Buffer.from([0, 0]), (packet) => {
        order.push(`packet ${packet[0]}`);
        return packet[0] === 2;
      }).then(() => order.push('stream over'));
      const read = session.read(CHARACTERISTICS.CO2).then(() => order.push('read'));
      await Promise.all([stream, read]);
      assert.deepEqual(order, ['packet 1', 'packet 2', 'stream over', 'read']);
      await session.close();
    });
  });

  it('reconnects after the peripheral disconnects, staying available', async () => {
    const ble = createBle();
    const availability = [];
    const session = createSession(ble, { onAvailability: (up) => availability.push(up) });
    session.start();
    await waitFor(() => session.connected);

    const co2 = ble.char(CHARACTERISTICS.CO2);
    ble.peripherals[0].emit('disconnect');
    assert.equal(co2.unsubscribed, true);
    await waitFor(() => ble.connectCount === 2 && session.connected);
    assert.deepEqual(availability, [true]);

    await session.close();
  });

  it(`reports unavailable only after ${FAILURES_BEFORE_UNAVAILABLE} failed connects in a row`, async () => {
    const ble = createBle();
    ble.failNext = FAILURES_BEFORE_UNAVAILABLE;
    const availability = [];
    const session = createSession(ble, { onAvailability: (up, error) => availability.push([up, error]) });
    session.start();

    await waitFor(() => ble.connectCount === FAILURES_BEFORE_UNAVAILABLE);
    await waitFor(() => availability.length === 1);
    assert.equal(availability[0][0], false);
    assert.match(availability[0][1].message, /timed out/);

    await waitFor(() => session.connected);
    assert.equal(availability[1][0], true);

    await session.close();
  });

  it('close disconnects, stops reconnecting, and silences callbacks', async () => {
    const ble = createBle();
    const availability = [];
    const session = createSession(ble, { onAvailability: (up) => availability.push(up) });
    session.start();
    await waitFor(() => session.connected);

    await session.close();
    await session.close();
    assert.equal(session.closed, true);
    assert.equal(session.connected, false);
    assert.equal(ble.peripherals[0].disconnected, true);

    ble.peripherals[0].emit('disconnect');
    await new Promise((resolve) => {
      setTimeout(resolve, 40);
    });
    assert.equal(ble.connectCount, 1);
    assert.deepEqual(availability, [true]);
  });

  it('translates errors it hands out, keeping the original as the cause', async () => {
    const ble = createBle();
    ble.failNext = FAILURES_BEFORE_UNAVAILABLE;
    const availability = [];
    const session = createSession(ble, {
      translate: (key) => `t:${key}`,
      onAvailability: (up, error) => availability.push([up, error]),
    });

    await assert.rejects(() => session.write(CHARACTERISTICS.IAQ_THRESHOLD, Buffer.from([1, 0])), (error) => {
      assert.equal(error.message, 't:errors.birdie_pro_connect_failed');
      assert.match(error.cause.message, /not connected/);
      return true;
    });

    session.start();
    await waitFor(() => availability.length === 1);
    assert.equal(availability[0][1].message, 't:errors.birdie_pro_connect_failed');
    assert.match(availability[0][1].cause.message, /timed out/);
    await session.close();
  });
});
