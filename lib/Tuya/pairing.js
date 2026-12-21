'use strict';

const { LOCAL_KEY_LENGTH, MODEL_NAME } = require('./constants');
const { BirdieTuyaSession } = require('./session');
const { DeviceUnreachableError } = require('./errors');
const { addressesToSearch, findDevice } = require('./search');

/** Data id of the "Add manually" row in the pair list. */
const MANUAL_ID = 'manual';
/** Shorter than a normal connect, like ha-birdie's search attempts. */
const SEARCH_TIMINGS = Object.freeze({ connectTimeoutMs: 3_000 });

/**
 * @typedef {{ deviceId: string, host: string, localKey: string, versionHint: string | null }} Attempt
 */

/**
 * Homey's own LAN IPv4 address, or null.
 * @param {{ cloud: { getLocalAddress(): Promise<string> } }} homey
 * @returns {Promise<string | null>}
 */
async function localIp(homey) {
  const address = await homey.cloud.getLocalAddress().catch(() => '');
  return String(address || '').split(':')[0] || null;
}

/**
 * Unpaired Podiums plus the manual row. A short scan runs first; Podiums the
 * driver's listener heard earlier are included, since protocol 3.3 Podiums
 * broadcast only every few seconds and can miss the scan.
 * @param {import('../BirdieTuyaDriver')} driver
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
async function listPodiums(driver) {
  const discovery = driver.getDiscovery();
  await discovery.scan().catch((error) => driver.error('Podium discovery scan failed', error));
  const paired = new Set(driver.getDevices().map((device) => device.getData().id));

  return [...discovery.devices.values()]
    .filter((podium) => !paired.has(podium.deviceId))
    .map((podium) => ({
      name: `${MODEL_NAME} (${podium.host})`,
      data: { id: podium.deviceId },
      store: { host: podium.host, versionHint: podium.protocolVersion },
      capabilities: [],
    }))
    .concat({
      name: driver.homey.__('pair.list.add_manually'),
      data: { id: MANUAL_ID },
      icon: '/icon-ip.svg',
      capabilities: [],
    });
}

/**
 * One connection try from the pair or repair form. Known values (the heard
 * Podium, or the device under repair) win over the form, and an empty key
 * field uses the saved key. Throws the message to show.
 * @param {import('../BirdieTuyaDriver')} driver
 * @param {{ device_id?: unknown, host?: unknown, local_key?: unknown }} data
 * @param {{ deviceId?: string, localKey?: string, versionHint?: string | null }} known
 * @returns {Attempt}
 */
function readForm(driver, data, known) {
  const deviceId = known.deviceId || String(data?.device_id || '').trim();
  if (!deviceId) throw new Error(driver.homey.__('errors.device_id_required'));

  const localKey = String(data?.local_key || '').trim() || known.localKey || '';
  if (!localKey) throw new Error(driver.homey.__('errors.local_key_required'));
  if (localKey.length !== LOCAL_KEY_LENGTH) throw new Error(driver.homey.__('errors.local_key_length'));

  return {
    deviceId,
    host: String(data?.host || '').trim(),
    localKey,
    versionHint: known.versionHint || null,
  };
}

/**
 * Connect once with these values, then close. The device accepts or rejects
 * the id and key itself. The protocol version is detected, starting with the
 * hint. Options replace the attempt's address and hint. An abort signal closes
 * the attempt early.
 * @param {import('../BirdieTuyaDriver')} driver
 * @param {Attempt} attempt
 * @param {{
 *   host?: string,
 *   versionHint?: string | null,
 *   timings?: { connectTimeoutMs?: number },
 *   signal?: AbortSignal,
 * }} [options]
 * @returns {Promise<string | null>} The protocol version that worked.
 */
async function probePodium(driver, attempt, options = {}) {
  const session = new BirdieTuyaSession({
    deviceId: attempt.deviceId,
    host: options.host || attempt.host,
    localKey: attempt.localKey,
  }, {
    versionHint: options.versionHint || attempt.versionHint,
    translate: (key) => driver.homey.__(key),
    timings: options.timings,
  });
  const abort = () => {
    session.close().catch(() => undefined);
  };
  options.signal?.addEventListener('abort', abort, { once: true });

  try {
    await session.connect();
    return session.protocolVersion;
  } finally {
    options.signal?.removeEventListener('abort', abort);
    await session.close().catch(() => undefined);
  }
}

/**
 * Try the id and key on every address in Homey's /24 that accepts connections
 * on the device port. Only the right Podium completes the handshake.
 * @param {import('../BirdieTuyaDriver')} driver
 * @param {Attempt} attempt
 * @returns {Promise<{ host: string, version: string | null } | null>}
 */
async function searchPodium(driver, attempt) {
  const log = (...args) => driver.log(...args);
  const local = await localIp(driver.homey);
  const addresses = addressesToSearch(local);
  if (addresses.length === 0) {
    log(`Network search skipped: no private IPv4 address (${local || 'none'})`);
    return null;
  }

  const found = await findDevice(addresses, async (host, signal) => {
    const version = await probePodium(driver, attempt, { host, timings: SEARCH_TIMINGS, signal });
    return { host, version };
  }, { log });
  log(found ? `Network search found the Podium at ${found.host}` : 'Network search did not find the Podium');
  return found;
}

/**
 * Connect at the typed address. Without one, find the Podium by its id and
 * key: a broadcast heard earlier, then a short scan, then a network search.
 * An unreachable Podium is logged with its cause.
 * @param {import('../BirdieTuyaDriver')} driver
 * @param {Attempt} attempt
 * @param {{ probe?: typeof probePodium, search?: typeof searchPodium }} [steps] Replaced in tests.
 * @returns {Promise<{ host: string, version: string | null }>}
 */
async function connectPodium(driver, attempt, { probe = probePodium, search = searchPodium } = {}) {
  try {
    if (attempt.host) {
      return { host: attempt.host, version: await probe(driver, attempt) };
    }

    const discovery = driver.getDiscovery();
    if (!discovery.devices.has(attempt.deviceId)) await discovery.scan().catch(() => undefined);
    const heard = discovery.devices.get(attempt.deviceId);
    if (heard) {
      try {
        const version = await probe(driver, attempt, {
          host: heard.host,
          versionHint: attempt.versionHint || heard.protocolVersion,
        });
        return { host: heard.host, version };
      } catch (error) {
        // A heard address can be stale, so search on. A rejected key is final.
        if (!(error instanceof DeviceUnreachableError)) throw error;
        driver.log(`Podium not reachable at ${heard.host}, searching the network`);
      }
    }

    const found = await search(driver, attempt);
    if (!found) throw new Error(driver.homey.__('errors.podium_not_found'));
    return found;
  } catch (error) {
    if (error instanceof DeviceUnreachableError) driver.error('Podium pair/repair connect failed', error);
    throw error;
  }
}

module.exports = {
  MANUAL_ID,
  localIp,
  listPodiums,
  readForm,
  connectPodium,
};
