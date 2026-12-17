/* eslint-disable max-classes-per-file */

'use strict';

/**
 * Errors a Podium session reports. Callers tell them apart with instanceof;
 * the original error, if any, is kept as the cause.
 */
class PodiumError extends Error {
  /**
   * @param {string} message
   * @param {unknown} [cause]
   */
  constructor(message, cause) {
    super(message);
    this.name = this.constructor.name;
    if (cause !== undefined) this.cause = cause;
  }
}

/** The Podium rejected the local key. */
class InvalidLocalKeyError extends PodiumError {}

/** The Podium cannot be reached, or the connection failed or was closed. */
class DeviceUnreachableError extends PodiumError {}

module.exports = {
  InvalidLocalKeyError,
  DeviceUnreachableError,
};
