const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const bcrypt = require('bcrypt');
process.env.JWT_SECRET = 'live-test-jwt-secret-that-is-longer-than-32-characters';

const db = require('../backend/config/db');
const authRoutes = require('../backend/routes/auth');
const liveRoutes = require('../backend/routes/live');
const patientRoutes = require('../backend/routes/patient');
const liveUpdates = require('../backend/services/liveUpdateService');
const { ROLE_MAP, ASSIGNED_DOCTOR_EVENTS } = require('../backend/services/eventService');

const staffAccounts = [
  { id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN' },
  { id: 2, name: 'Receptionist', email: 'reception@test.invalid', role: 'RECEPTIONIST' },
  { id: 3, name: 'Doctor A', email: 'doctor-a@test.invalid', role: 'DOCTOR' },
  { id: 4, name: 'Doctor B', email: 'doctor-b@test.invalid', role: 'DOCTOR' },
  { id: 5, name: 'Nurse', email: 'nurse@test.invalid', role: 'NURSE' },
  { id: 6, name: 'Emergency', email: 'emergency@test.invalid', role: 'EMERGENCY_STAFF' }
];
const patients = [
  { id: 20, patient_code: 'PAT-20', name: 'Patient A' },
  { id: 21, patient_code: 'PAT-21', name: 'Patient B' }
];

test('separate authenticated staff and patient tokens connect to live SSE', async () => {
  const originalExecute = db.execute;
  const passwordHash = await bcrypt.hash('TestPassword123!', 4);
  db.execute = async (sql, params = []) => {
    if (sql.startsWith('SELECT id, name, email, role, password_hash FROM staff')) {
      const account = staffAccounts.find(item => item.email === params[0]);
      return [[account ? { ...account, password_hash: passwordHash } : undefined].filter(Boolean)];
    }
    if (sql.startsWith('SELECT id, patient_code, name, password_hash FROM patients')) {
      const patient = patients.find(item => item.patient_code === params[0]);
      return [[patient ? { ...patient, password_hash: passwordHash } : undefined].filter(Boolean)];
    }
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      const account = staffAccounts.find(item => item.id === Number(params[0]));
      return [[account ? { ...account, active: 1 } : undefined].filter(Boolean)];
    }
    if (sql.startsWith('SELECT id, patient_code, name, active FROM patients')) {
      const patient = patients.find(item => item.id === Number(params[0]));
      return [[patient ? { ...patient, active: 1 } : undefined].filter(Boolean)];
    }
    throw new Error(`Unexpected database query in live-session test: ${sql}`);
  };

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/live', liveRoutes);
  app.use('/api/patient', patientRoutes);
  const server = app.listen(0);
  const readers = [];
  try {
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const credentials = [
      ...staffAccounts.map(account => ({
        endpoint: '/api/auth/staff/login',
        body: { email: account.email, password: 'TestPassword123!' }
      })),
      ...patients.map(patient => ({
        endpoint: '/api/auth/patient/login',
        body: { patientId: patient.patient_code, password: 'TestPassword123!' }
      }))
    ];
    const tokens = await Promise.all(credentials.map(async ({ endpoint, body }) => {
      const response = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('set-cookie'), null);
      return (await response.json()).token;
    }));
    assert.equal(new Set(tokens).size, credentials.length);

    const streams = await Promise.all(tokens.map((token, index) =>
      fetch(`${baseUrl}${index < staffAccounts.length ? '/api/live/staff' : '/api/live/patient'}`, {
        headers: { Authorization: `Bearer ${token}` }
      })
    ));
    assert.deepEqual(streams.map(stream => stream.status), Array(credentials.length).fill(200));
    const wrongPortal = await fetch(`${baseUrl}/api/live/staff`, {
      headers: { Authorization: `Bearer ${tokens[staffAccounts.length]}` }
    });
    assert.equal(wrongPortal.status, 403);
    for (const stream of streams) {
      const reader = stream.body.getReader();
      readers.push(reader);
      const connected = await reader.read();
      assert.match(new TextDecoder().decode(connected.value), /connected/);
    }
    const reads = readers.map(reader => reader.read());
    liveUpdates.publishUpdate({
      type: 'PATIENT_REGISTERED',
      eventId: 91,
      patientId: 20,
      roles: ['ADMIN', 'RECEPTIONIST']
    });
    const expectedRecipients = new Set([0, 1, 6]);
    for (let index = 0; index < reads.length; index += 1) {
      const event = await Promise.race([
        reads[index],
        new Promise(resolve => setTimeout(() => resolve(null), 80))
      ]);
      if (expectedRecipients.has(index)) {
        assert.ok(event?.value, `SSE stream ${index} receives its authorized update`);
        assert.match(new TextDecoder().decode(event.value), /PATIENT_REGISTERED/);
      } else {
        assert.equal(event, null, `SSE stream ${index} does not receive another role or patient's update`);
      }
    }
    readers.forEach((reader, index) => {
      if (!expectedRecipients.has(index)) reader.cancel();
    });
  } finally {
    await Promise.all(readers.map(reader => reader.cancel()));
    server.close();
    await once(server, 'close');
    db.execute = originalExecute;
  }
});

test('patient workflow APIs always scope data to the authenticated patient token', async () => {
  const originalExecute = db.execute;
  const passwordHash = await bcrypt.hash('TestPassword123!', 4);
  const queryIds = [];
  db.execute = async (sql, params = []) => {
    if (sql.startsWith('SELECT id, patient_code, name, password_hash FROM patients')) {
      return [[{ ...patients[0], password_hash: passwordHash }]];
    }
    if (sql.startsWith('SELECT id, patient_code, name, active FROM patients')) {
      return [[{ ...patients[0], active: 1 }]];
    }
    if (sql.startsWith('SELECT p.id, p.patient_code, p.name, p.ward_name')) {
      queryIds.push(params[0]);
      return [[{ id: params[0], patient_code: 'PAT-20', name: 'Patient A', doctor_name: 'Dr. A' }]];
    }
    if (sql.startsWith('SELECT id, test_name, status, result_text, created_at, updated_at')) {
      queryIds.push(params[0]);
      return [[{ id: 1, test_name: 'CBC', status: 'RESULT_AVAILABLE', result_text: 'Ready' }]];
    }
    if (sql.startsWith('SELECT id, event_type, summary, priority, status, created_at, updated_at')) {
      queryIds.push(params[0]);
      return [[{ id: 2, event_type: 'DOCTOR_ASSIGNED', summary: 'Assigned', status: 'OPEN' }]];
    }
    if (sql.startsWith('SELECT id, event_id, title, message, is_read, created_at')) {
      queryIds.push(params[0]);
      return [[{ id: 3, event_id: 2, title: 'Assigned', message: 'Care update', is_read: 0 }]];
    }
    if (sql.startsWith('UPDATE patient_notifications SET is_read')) {
      queryIds.push(params[1]);
      return [{ affectedRows: 1 }];
    }
    throw new Error(`Unexpected patient isolation test query: ${sql}`);
  };

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/patient', patientRoutes);
  const server = app.listen(0);
  try {
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const login = await fetch(`${baseUrl}/api/auth/patient/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patientId: 'PAT-20', password: 'TestPassword123!' })
    });
    const { token } = await login.json();
    const response = await fetch(`${baseUrl}/api/patient/workflow?patient_id=21`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.patient.id, 20);
    assert.deepEqual(queryIds, [20, 20]);

    await fetch(`${baseUrl}/api/patient/events?patient_id=21`, { headers: { Authorization: `Bearer ${token}` } });
    await fetch(`${baseUrl}/api/patient/notifications?patient_id=21`, { headers: { Authorization: `Bearer ${token}` } });
    await fetch(`${baseUrl}/api/patient/notifications/3/read?patient_id=21`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.deepEqual(queryIds, [20, 20, 20, 20, 20]);
  } finally {
    server.close();
    await once(server, 'close');
    db.execute = originalExecute;
  }
});

test('updates are role-targeted and patient updates stay within the authenticated patient', () => {
  const received = new Map();
  const subscriptions = [];
  const subscribe = (key, kind, id, role) => {
    const response = {
      write(chunk) {
        received.set(key, [...(received.get(key) || []), chunk]);
      },
      destroy(error) {
        throw error;
      }
    };
    subscriptions.push(liveUpdates.subscribe({ kind, id, role, response }));
  };
  try {
    for (const account of staffAccounts) subscribe(account.email, 'staff', account.id, account.role);
    subscribe('patient-a', 'patient', 20);
    subscribe('patient-b', 'patient', 21);

    liveUpdates.publishUpdate({
      type: 'PATIENT_REGISTERED',
      eventId: 50,
      patientId: 20,
      roles: ROLE_MAP.PATIENT_REGISTERED
    });
    assert.deepEqual([...received.keys()].sort(), [
      'admin@test.invalid', 'patient-a', 'reception@test.invalid'
    ]);
    assert.equal(received.get('patient-a')[0].includes('patientId'), false);

    received.clear();
    liveUpdates.publishUpdate({
      type: 'DOCTOR_ASSIGNED',
      eventId: 51,
      patientId: 20,
      targetStaffId: 4,
      previousStaffId: 3,
      requiresAssignedDoctor: ASSIGNED_DOCTOR_EVENTS.has('DOCTOR_ASSIGNED'),
      roles: ROLE_MAP.DOCTOR_ASSIGNED
    });
    assert.deepEqual([...received.keys()].sort(), [
      'admin@test.invalid', 'doctor-a@test.invalid', 'doctor-b@test.invalid',
      'nurse@test.invalid', 'patient-a', 'reception@test.invalid'
    ]);
    assert.equal(received.has('emergency@test.invalid'), false);
    assert.equal(received.has('patient-b'), false);

    for (const type of ['EMERGENCY_REGISTERED', 'BLOOD_TEST_REQUESTED', 'SAMPLE_COLLECTED', 'TEST_PROCESSING', 'RESULT_AVAILABLE']) {
      received.clear();
      liveUpdates.publishUpdate({
        type,
        eventId: 52,
        patientId: 20,
        targetStaffId: 3,
        requiresAssignedDoctor: ASSIGNED_DOCTOR_EVENTS.has(type),
        roles: ROLE_MAP[type]
      });
      assert.equal(received.has('admin@test.invalid'), true, `${type} reaches Admin`);
      assert.equal(received.has('doctor-a@test.invalid'), true, `${type} reaches the assigned doctor`);
      assert.equal(received.has('nurse@test.invalid'), true, `${type} reaches Nurse`);
      assert.equal(received.has('patient-a'), true, `${type} reaches the affected patient`);
      assert.equal(received.has('patient-b'), false, `${type} does not reach another patient`);
      assert.equal(received.has('doctor-b@test.invalid'), false, `${type} does not reach another doctor`);
      assert.equal(received.has('emergency@test.invalid'), type === 'EMERGENCY_REGISTERED');
    }
  } finally {
    subscriptions.forEach(unsubscribe => unsubscribe());
  }
});
