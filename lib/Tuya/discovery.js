'use strict';

const dgram = require('dgram');
const { EventEmitter } = require('events');

const { MessageParser } = require('tuyapi/lib/message-parser');
const { UDP_KEY } = require('tuyapi/lib/config');

const {
  PRODUCT_KEYS,
  BROADCAST_PORTS,
  REQUEST_PORT,
  REQUEST_HOST,
  REQUEST_COMMAND,
} = require('./constants');

const REQUEST_INTERVAL_MS = 6_000;
/** Same search window as ha-birdie (`PURIFIER_DISCOVERY_SECONDS`). */
const DEFAULT_SCAN_MS = 6_000;

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => {
    // Bounded pair-time wait only; not a recurring app timer.
    // eslint-disable-next-line homey-app/global-timers
    setTimeout(resolve, ms);
  });
}

/**
 * @typedef {{
 *   deviceId: string,
 *   host: string,
 *   protocolVersion: string | null,
 *   productKey: string | null,
 *   seenAt: number,
 * }} DiscoveredDevice
 */

/**
 * @param {unknown} payload
 * @returns {Record<string, unknown> | null}
 */
function asObject(payload) {
  if (!payload) return null;
  if (typeof payload === 'object' && !Buffer.isBuffer(payload)) {
    return /** @type {Record<string, unknown>} */ (payload);
  }

  let text = Buffer.isBuffer(payload)
    ? payload.toString('utf8')
    : String(payload);
  text = text.replace(/\0+$/g, '');
  const start = text.indexOf('{');
  if (start < 0) return null;
  try {
    const parsed = JSON.parse(text.slice(start));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

/**
 * Decode one UDP datagram into a device announcement, or null.
 * @param {Buffer} data
 * @param {string} sourceIp
 * @returns {DiscoveredDevice | null}
 */
function parseBroadcast(data, sourceIp) {
  if (!Buffer.isBuffer(data) || data.length < 24) return null;

  let prefix;
  try {
    prefix = data.readUInt32BE(0);
  } catch (_) {
    return null;
  }

  const versions = prefix === 0x00006699
    ? ['3.5']
    : ['3.3', '3.1', '3.4'];

  for (const version of versions) {
    try {
      const packets = new MessageParser({ key: UDP_KEY, version }).parse(data);
      const packet = packets && packets[0];
      if (!packet) continue;

      const payload = asObject(packet.payload);
      if (!payload || payload.from === 'app') continue;

      const deviceId = payload.gwId || payload.id;
      if (typeof deviceId !== 'string' || !deviceId) continue;

      const { ip, version: versionValue, productKey } = payload;

      return {
        deviceId,
        host: typeof ip === 'string' && ip ? ip : sourceIp,
        protocolVersion: versionValue != null ? String(versionValue) : null,
        productKey: typeof productKey === 'string' && productKey ? productKey : null,
        seenAt: Date.now(),
      };
    } catch (_) {
      // Foreign or corrupt datagrams are expected on these ports.
    }
  }

  return null;
}

/**
 * Build the encrypted discovery request some 3.5 units need on port 7000.
 * @param {string | null} [sourceIp]
 * @returns {Buffer}
 */
function requestPayload(sourceIp = null) {
  /** @type {Record<string, string>} */
  const body = { from: 'app' };
  if (sourceIp) body.ip = sourceIp;

  const parser = new MessageParser({ key: UDP_KEY, version: '3.5' });
  // encode() refuses this opcode. _encode35 is the same framing, without that list.
  return parser._encode35({
    data: Buffer.from(JSON.stringify(body)),
    commandByte: REQUEST_COMMAND,
    encrypted: true,
    sequenceN: 0,
  });
}

/**
 * Address a discovery request must name. Some 3.5 units ignore a request
 * that does not include the sender. A UDP connect only selects the route.
 * Linux refuses a connect to the broadcast address unless the socket has the
 * broadcast flag, so the socket is bound and flagged first.
 * Null when this host has no IPv4 route; the request is still sent.
 * @returns {Promise<string | null>}
 */
function lanSourceAddress() {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;
    /** @param {string | null} address */
    const finish = (address) => {
      if (settled) return;
      settled = true;
      try {
        socket.close();
      } catch (_) {
        // Already closed.
      }
      resolve(address);
    };
    socket.once('error', () => finish(null));
    socket.bind(() => {
      try {
        socket.setBroadcast(true);
      } catch (_) {
        finish(null);
        return;
      }
      socket.connect(REQUEST_PORT, REQUEST_HOST, (error) => {
        if (error) {
          finish(null);
          return;
        }
        const { address } = socket.address();
        finish(address && address !== '0.0.0.0' ? address : null);
      });
    });
  });
}

/**
 * Shared UDP discovery for Podium broadcasts. The driver owns one instance.
 */
class BirdieTuyaDiscovery extends EventEmitter {
  /**
   * @param {{ log?: (...args: unknown[]) => void }} [options]
   */
  constructor(options = {}) {
    super();
    this._log = options.log || (() => undefined);

    /** @type {Map<string, DiscoveredDevice>} */
    this._devices = new Map();
    /** @type {import('dgram').Socket[]} */
    this._sockets = [];
    this._started = false;
  }

  /** @returns {ReadonlyMap<string, DiscoveredDevice>} */
  get devices() {
    return this._devices;
  }

  /**
   * Bind the announcement ports. Ports that fail to bind are skipped.
   * Throws when every port fails so callers can retry later.
   * @returns {Promise<void>}
   */
  async start() {
    if (this._started) return;

    for (const port of BROADCAST_PORTS) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const socket = await this._bind(port);
        this._sockets.push(socket);
      } catch (error) {
        this._log(`Cannot listen for Podium broadcasts on UDP ${port}:`, error);
      }
    }

    if (this._sockets.length === 0) {
      throw new Error('Podium UDP discovery could not bind any port');
    }

    this._started = true;
  }

  /**
   * Close every socket and drop listeners owned by this discovery.
   * @returns {Promise<void>}
   */
  async stop() {
    this._started = false;
    const sockets = this._sockets.splice(0, this._sockets.length);
    await Promise.all(sockets.map((socket) => new Promise((resolve) => {
      socket.removeAllListeners();
      socket.close(() => resolve());
    })));
  }

  /**
   * Broadcast one discovery request so quiet 3.5 units announce themselves.
   * The payload names this host, matching ha-birdie's request.
   * @returns {Promise<void>}
   */
  async request() {
    if (this._sockets.length === 0) return;

    const payload = requestPayload(await lanSourceAddress());
    await new Promise((resolve) => {
      const socket = dgram.createSocket('udp4');
      socket.once('error', (error) => {
        this._log('Discovery request socket error:', error);
        socket.close();
        resolve();
      });
      socket.bind(() => {
        try {
          socket.setBroadcast(true);
          socket.send(payload, REQUEST_PORT, REQUEST_HOST, (error) => {
            if (error) this._log('Discovery request send failed:', error);
            socket.close();
            resolve();
          });
        } catch (error) {
          this._log('Discovery request broadcast failed:', error);
          socket.close();
          resolve();
        }
      });
    });
  }

  /**
   * Collect announcements for a short window, broadcasting a request each pass.
   * A listener this call started is closed again; the driver's listener stays up.
   * @param {number} [ms]
   * @returns {Promise<DiscoveredDevice[]>}
   */
  async scan(ms = DEFAULT_SCAN_MS) {
    const startedHere = !this._started;
    if (startedHere) await this.start();

    /** @type {Map<string, DiscoveredDevice>} */
    const heard = new Map();
    /** @param {DiscoveredDevice} device */
    const onDevice = (device) => {
      heard.set(device.deviceId, device);
    };
    this.on('device', onDevice);

    try {
      const deadline = Date.now() + Math.max(0, ms);
      while (Date.now() < deadline) {
        // eslint-disable-next-line no-await-in-loop
        await this.request();
        const remaining = Math.max(0, deadline - Date.now());
        if (remaining === 0) break;
        // eslint-disable-next-line no-await-in-loop
        await sleep(Math.min(REQUEST_INTERVAL_MS, remaining));
      }
    } finally {
      this.off('device', onDevice);
      if (startedHere) await this.stop();
    }

    return [...heard.values()];
  }

  /**
   * Latest Podium announcements only.
   * @returns {DiscoveredDevice[]}
   */
  podiumDevices() {
    return [...this._devices.values()].filter((device) => this._accepts(device));
  }

  /**
   * @param {DiscoveredDevice} device
   * @returns {boolean}
   */
  _accepts(device) {
    return Boolean(device.productKey && PRODUCT_KEYS.has(device.productKey));
  }

  /**
   * @param {Buffer} data
   * @param {string} sourceIp
   */
  _onMessage(data, sourceIp) {
    const device = parseBroadcast(data, sourceIp);
    if (!device || !this._accepts(device)) return;

    this._devices.set(device.deviceId, device);
    this.emit('device', device);
  }

  /**
   * @param {number} port
   * @returns {Promise<import('dgram').Socket>}
   */
  _bind(port) {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

      socket.once('error', (error) => {
        socket.close();
        reject(error);
      });

      socket.on('message', (msg, rinfo) => {
        this._onMessage(msg, rinfo.address);
      });

      socket.bind(port, () => {
        try {
          socket.setBroadcast(true);
        } catch (_) {
          // Binding succeeded; broadcast flag is best-effort.
        }
        socket.removeAllListeners('error');
        socket.on('error', (error) => {
          this._log(`Discovery socket error on ${port}:`, error);
          this._dropSocket(socket);
        });
        resolve(socket);
      });
    });
  }

  /**
   * Remove a dead socket so a later start() can rebind.
   * @param {import('dgram').Socket} socket
   */
  _dropSocket(socket) {
    const index = this._sockets.indexOf(socket);
    if (index >= 0) this._sockets.splice(index, 1);
    try {
      socket.removeAllListeners();
      socket.close();
    } catch (_) {
      // Already closed.
    }
    if (this._sockets.length === 0) this._started = false;
  }
}

module.exports = {
  parseBroadcast,
  requestPayload,
  BirdieTuyaDiscovery,
};
