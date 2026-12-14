const test = require('node:test');
const assert = require('node:assert/strict');
const { validateEvent } = require('../backend/services/eventService');

test('normalizes valid event data and optional patient ID', () => {
  assert.deepEqual(validateEvent({
    eventType: ' vitals_alert ',
    summary: 'Elevated reading needs review',
    priority: 'high',
    patientId: '12'
  }), {
    eventType: 'VITALS_ALERT',
    summary: 'Elevated reading needs review',
    priority: 'HIGH',
    patientId: 12
  });
});

test('defaults priority and patient ID for a valid request', () => {
  assert.deepEqual(validateEvent({
    eventType: 'GENERAL',
    summary: 'Equipment follow-up requested'
  }), {
    eventType: 'GENERAL',
    summary: 'Equipment follow-up requested',
    priority: 'NORMAL',
    patientId: null
  });
});

test('rejects unsupported event types, priorities, short summaries, and invalid patient IDs', () => {
  assert.throws(() => validateEvent({ eventType: 'UNKNOWN', summary: 'A valid length' }), /valid event type/);
  assert.throws(() => validateEvent({ eventType: 'GENERAL', summary: 'Short', priority: 'IMMEDIATE' }), /valid priority/);
  assert.equal(validateEvent({
    eventType: 'EMERGENCY',
    summary: 'Critical patient intake',
    priority: 'CRITICAL'
  }).priority, 'CRITICAL');
  assert.throws(() => validateEvent({
    eventType: 'PATIENT_REGISTERED',
    summary: 'Critical patient intake'
  }), /valid event type/);
  assert.throws(() => validateEvent({ eventType: 'GENERAL', summary: 'Nope' }), /between 5 and 500/);
  assert.throws(() => validateEvent({ eventType: 'GENERAL', summary: 'A valid summary', patientId: '-1' }), /positive integer/);
  assert.throws(() => validateEvent({ eventType: 'GENERAL', summary: 'A valid summary', patientId: 0 }), /positive integer/);
});
