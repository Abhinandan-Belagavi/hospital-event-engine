const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizePortal, validatePassword } = require('../backend/services/passwordService');

test('normalizes the supported account portals', () => {
  assert.equal(normalizePortal(' staff '), 'STAFF');
  assert.equal(normalizePortal('patient'), 'PATIENT');
  assert.throws(() => normalizePortal('ADMIN'), /valid account portal/);
});

test('enforces the password length required by bcrypt', () => {
  assert.doesNotThrow(() => validatePassword('Password123!'));
  assert.throws(() => validatePassword('short'), /at least 8 characters/);
  assert.throws(() => validatePassword('😀'.repeat(19)), /72 UTF-8 bytes/);
});
