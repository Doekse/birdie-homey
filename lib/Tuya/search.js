'use strict';

const net = require('net');

const { DEFAULT_PORT } = require('./constants');

/** Same limits as ha-birdie's network search (`lan/search.py`). */
const PORT_TIMEOUT_MS = 1_000;
const PORT_CONCURRENCY = 64;
const TRY_CONCURRENCY = 8;

/**
 * @param {number[]} octets
 * @returns {boolean}
 */
function isPrivate([a, b]) {
  return a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

/**
 * The /24 around Homey's own private IPv4 address, without that address.
 * Empty when the address is missing, not IPv4, or not private.
 * @param {string | null | undefined} ownAddress
 * @returns {string[]}
 */
function addressesToSearch(ownAddress) {
  const own = String(ownAddress || '').trim();
  const octets = own.split('.').map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (octets.length !== 4 || octets.some((octet) => !(octet >= 0 && octet <= 255))) return [];
  if (!isPrivate(octets)) return [];

  const prefix = octets.slice(0, 3).join('.');
  const addresses = [];
  for (let last = 1; last <= 254; last += 1) {
    const address = `${prefix}.${last}`;
    if (address !== own) addresses.push(address);
  }
  return addresses;
}

/**
 * Whether the address accepts a TCP connection. Nothing is sent.
 * @param {string} host
 * @param {number} port
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
function acceptsConnection(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    /** @param {boolean} accepted */
    const finish = (accepted) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(accepted);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/**
 * Run `work` over `items`, at most `limit` at a time, until `stop()` is true.
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<void>} work
 * @param {() => boolean} [stop]
 * @returns {Promise<void>}
 */
async function eachLimited(items, limit, work, stop = () => false) {
  let next = 0;
  const worker = async () => {
    while (next < items.length && !stop()) {
      const item = items[next];
      next += 1;
      // eslint-disable-next-line no-await-in-loop
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * Find a device that does not announce itself: list the addresses that accept
 * connections on the device port, then let `tryAddress` attempt each one.
 * `tryAddress` resolves a result for the right device and null otherwise.
 * The first result wins; attempts still running get an abort signal.
 * @template T
 * @param {string[]} addresses
 * @param {(host: string, signal: AbortSignal) => Promise<T | null>} tryAddress
 * @param {{ port?: number, log?: (...args: unknown[]) => void }} [options]
 * @returns {Promise<T | null>}
 */
async function findDevice(addresses, tryAddress, options = {}) {
  const port = options.port ?? DEFAULT_PORT;
  const log = options.log || (() => undefined);

  /** @type {string[]} */
  const candidates = [];
  await eachLimited(addresses, PORT_CONCURRENCY, async (host) => {
    if (await acceptsConnection(host, port, PORT_TIMEOUT_MS)) candidates.push(host);
  });
  log(`Network search: ${candidates.length} of ${addresses.length} addresses accept connections on ${port}`);

  const controller = new AbortController();
  /** @type {T | null} */
  let found = null;
  await eachLimited(candidates, TRY_CONCURRENCY, async (host) => {
    const result = await tryAddress(host, controller.signal).catch(() => null);
    if (result != null && found == null) {
      found = result;
      controller.abort();
    }
  }, () => found != null);
  return found;
}

module.exports = {
  addressesToSearch,
  findDevice,
};
