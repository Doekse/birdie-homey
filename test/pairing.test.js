'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { resolveLocalKey } = require('../lib/Tuya/pairing');

const SAVED = '0123456789abcdef';

describe('resolveLocalKey', () => {
  it('requires a key when pairing', () => {
    assert.throws(() => resolveLocalKey('', '', true), { code: 'local_key_required' });
  });

  it('uses the key saved on the device when the repair field is empty', () => {
    assert.equal(resolveLocalKey('', SAVED, false), SAVED);
  });

  it('uses a typed key for this attempt', () => {
    assert.equal(resolveLocalKey('abcdef0123456789', SAVED, false), 'abcdef0123456789');
  });

  it('rejects a key that is not 16 characters', () => {
    assert.throws(() => resolveLocalKey('short', SAVED, false), { code: 'local_key_length' });
  });
});
