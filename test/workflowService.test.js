const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const db = require('../backend/config/db');
const emailService = require('../backend/services/emailService');

let sentPatientCredentials;
const originalPatientCredentialsEmail = emailService.sendPatientCredentialsEmail;
let patientEmailHandler = async credentials => {
  sentPatientCredentials = credentials;
};
emailService.sendPatientCredentialsEmail = credentials => patientEmailHandler(credentials);
const workflow = require('../backend/services/workflowService');
const patientCredentials = require('../backend/services/patientCredentialService');
const notificationService = require('../backend/services/notificationService');

function mockConnection(handler) {
  const calls = [];
  return {
    calls,
    async beginTransaction() { calls.push(['begin']); },
    async commit() { calls.push(['commit']); },
    async rollback() { calls.push(['rollback']); },
    release() { calls.push(['release']); },
    async execute(sql, params) {
      calls.push([sql, params]);
      return handler(sql, params);
    }
  };
}

test('patient registration stores a generated credential and queues its routed event', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;
  let eventId = 30;
  const connection = mockConnection(sql => {
    if (sql.startsWith('INSERT INTO patients')) return [{ insertId: 1 }];
    if (sql.startsWith('UPDATE patients SET patient_code')) return [{ affectedRows: 1 }];
    if (sql.startsWith('INSERT INTO events')) return [{ insertId: eventId }];
    throw new Error(`Unexpected workflow query: ${sql}`);
  });
  db.getConnection = async () => connection;
  db.execute = async () => [{ affectedRows: 1 }];
  sentPatientCredentials = null;
  try {
    const result = await workflow.registerPatient({
      name: 'Patient A',
      email: 'patient-a@test.invalid',
      mobileNumber: '+91 98765 43210',
      address: '10 Test Road',
      dateOfBirth: '1990-05-12',
      gender: 'FEMALE'
    }, { type: 'STAFF', id: 4 });

    assert.equal(result.id, 1);
    assert.equal(result.patientCode, 'HEM001001');
    assert.equal(result.credentialDelivery, 'QUEUED');
    assert.equal(Object.hasOwn(result, 'password'), false);
    await patientCredentials.whenIdle();
    assert.equal(sentPatientCredentials.to, 'patient-a@test.invalid');
    assert.equal(sentPatientCredentials.patientCode, result.patientCode);
    assert.match(sentPatientCredentials.password, /^[A-HJ-NP-Za-hj-km-np-z2-9]{8}$/);
    assert.match(sentPatientCredentials.password, /[A-Za-z]/);
    assert.match(sentPatientCredentials.password, /[2-9]/);
    const patientInsert = connection.calls.find(([sql]) => typeof sql === 'string' && sql.startsWith('INSERT INTO patients'));
    assert.equal(await bcrypt.compare(sentPatientCredentials.password, patientInsert[1][8]), true);
    assert.equal(patientInsert[1][10], 'NORMAL');
    assert.equal(patientInsert[1].includes(sentPatientCredentials.password), false);
    const codeUpdate = connection.calls.find(([sql]) => typeof sql === 'string' && sql.startsWith('UPDATE patients SET patient_code'));
    assert.deepEqual(codeUpdate[1], ['HEM001001', 1]);
    const eventInsert = connection.calls.find(([sql]) => typeof sql === 'string' && sql.startsWith('INSERT INTO events'));
    assert.equal(eventInsert[1][0], 'PATIENT_REGISTERED');
    assert.equal(eventInsert[1][2], 'NORMAL');
    assert.equal(eventInsert[1][3], 'PENDING');
    assert.equal(connection.calls.some(([sql]) => sql === 'commit'), true);
  } finally {
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
  }
});

test('VIP registration persists the category, records the actor, and routes the VIP event', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;
  const connection = mockConnection(sql => {
    if (sql.startsWith('INSERT INTO patients')) return [{ insertId: 5 }];
    if (sql.startsWith('UPDATE patients SET patient_code')) return [{ affectedRows: 1 }];
    if (sql.startsWith('INSERT INTO events')) return [{ insertId: 35 }];
    if (sql.startsWith('INSERT INTO patient_category_history')) return [{ insertId: 1 }];
    throw new Error(`Unexpected workflow query: ${sql}`);
  });
  db.getConnection = async () => connection;
  db.execute = async () => [{ affectedRows: 1 }];
  try {
    const result = await workflow.registerPatient({
      name: 'VIP Patient',
      email: 'vip-patient@test.invalid',
      mobileNumber: '9876543210',
      address: '10 Test Road',
      dateOfBirth: '1990-05-12',
      gender: 'FEMALE',
      patientCategory: 'VIP'
    }, { type: 'STAFF', id: 4, name: 'Receptionist A', role: 'RECEPTIONIST' });
    await patientCredentials.whenIdle();
    const patientInsert = connection.calls.find(([sql]) => sql.startsWith('INSERT INTO patients'));
    const eventInsert = connection.calls.find(([sql]) => sql.startsWith('INSERT INTO events'));
    const historyInsert = connection.calls.find(([sql]) => sql.startsWith('INSERT INTO patient_category_history'));
    assert.equal(result.patientCategory, 'VIP');
    assert.equal(patientInsert[1][10], 'VIP');
    assert.equal(eventInsert[1][0], 'VIP_PATIENT_REGISTERED');
    assert.equal(eventInsert[1][2], 'HIGH');
    assert.deepEqual(historyInsert[1], [5, 4, 'Receptionist A', 35]);
  } finally {
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
  }
});

test('patients and doctors cannot assign VIP status', async () => {
  await assert.rejects(
    workflow.registerPatient({
      name: 'Patient A',
      email: 'patient-a@test.invalid',
      mobileNumber: '9876543210',
      address: '10 Test Road',
      dateOfBirth: '1990-05-12',
      gender: 'FEMALE',
      patientCategory: 'VIP'
    }, { type: 'PATIENT', id: 1 }),
    /Only receptionists and administrators/
  );
  await assert.rejects(
    workflow.updatePatientCategory(1, 'VIP', { type: 'STAFF', id: 3, role: 'DOCTOR' }),
    /Only receptionists and administrators/
  );
});

test('patient demographic edits validate fields and record an audit event transactionally', async () => {
  const originalGetConnection = db.getConnection;
  let eventValues;
  const connection = mockConnection((sql, params) => {
    if (sql.startsWith('SELECT id, name FROM patients')) return [[{ id: 1, name: 'Patient A' }]];
    if (sql.startsWith('UPDATE patients SET name')) return [{ affectedRows: 1 }];
    if (sql.startsWith('INSERT INTO events')) {
      eventValues = params;
      return [{ insertId: 52 }];
    }
    throw new Error(`Unexpected workflow query: ${sql}`);
  });
  db.getConnection = async () => connection;
  try {
    const result = await workflow.updatePatientDemographics(1, {
      name: 'Patient Updated',
      email: 'updated@test.invalid',
      mobileNumber: '+91 98765 43210',
      address: '12 Updated Road',
      dateOfBirth: '1990-05-12',
      gender: 'FEMALE',
      bloodGroup: 'O_POSITIVE',
      emergencyContact: '+91 98765 43211'
    }, { type: 'STAFF', id: 4 });
    assert.deepEqual(result, { patientId: 1, eventId: 52 });
    assert.deepEqual(eventValues.slice(0, 1), ['PATIENT_DETAILS_UPDATED']);
    assert.equal(connection.calls.some(([sql]) => sql === 'commit'), true);
    assert.equal(connection.calls.some(([sql]) => sql === 'rollback'), false);
  } finally {
    db.getConnection = originalGetConnection;
  }
});

test('concurrent patient registrations map distinct auto-increment IDs to distinct patient codes', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;
  let nextPatientId = 1;
  let nextEventId = 50;
  db.getConnection = async () => mockConnection(sql => {
    if (sql.startsWith('INSERT INTO patients')) return [{ insertId: nextPatientId++ }];
    if (sql.startsWith('UPDATE patients SET patient_code')) return [{ affectedRows: 1 }];
    if (sql.startsWith('INSERT INTO events')) return [{ insertId: nextEventId++ }];
    throw new Error(`Unexpected workflow query: ${sql}`);
  });
  db.execute = async () => [{ affectedRows: 1 }];
  try {
    const registered = await Promise.all(Array.from({ length: 5 }, (_, index) =>
      workflow.registerPatient({
        name: `Concurrent Patient ${index}`,
        email: `concurrent-${index}@test.invalid`,
        mobileNumber: `9876543${String(index).padStart(3, '0')}`,
        address: '10 Test Road',
        dateOfBirth: '1990-05-12',
        gender: 'OTHER'
      }, { type: 'STAFF', id: 4 })
    ));
    await patientCredentials.whenIdle();
    const codes = registered.map(patient => patient.patientCode).sort();
    assert.deepEqual(codes, [
      'HEM001001', 'HEM001002', 'HEM001003', 'HEM001004', 'HEM001005'
    ]);
    assert.equal(new Set(codes).size, registered.length);
  } finally {
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
  }
});

test('emergency registration records CRITICAL priority and the assigned doctor', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;
  const connection = mockConnection(sql => {
    if (sql.startsWith('INSERT INTO patients')) return [{ insertId: 2 }];
    if (sql.startsWith('UPDATE patients SET patient_code')) return [{ affectedRows: 1 }];
    if (sql.startsWith('INSERT INTO events')) return [{ insertId: 31 }];
    throw new Error(`Unexpected workflow query: ${sql}`);
  });
  db.getConnection = async () => connection;
  db.execute = async sql => {
    if (sql.startsWith('SELECT id FROM staff')) return [[{ id: 3 }]];
    return [{ affectedRows: 1 }];
  };
  sentPatientCredentials = null;
  try {
    const patient = await workflow.registerPatient({
      name: 'Emergency Patient',
      email: 'emergency-patient@test.invalid',
      mobileNumber: '9876543210',
      address: '11 Emergency Road',
      dateOfBirth: '1980-03-14',
      gender: 'MALE',
      doctorId: 3,
      emergency: true
    }, { type: 'STAFF', id: 6 });
    await patientCredentials.whenIdle();
    assert.equal(patient.patientCode, 'HEM001002');
    assert.equal(sentPatientCredentials.patientCode, 'HEM001002');
    assert.equal(sentPatientCredentials.password.length, 8);
    const eventInsert = connection.calls.find(([sql]) => typeof sql === 'string' && sql.startsWith('INSERT INTO events'));
    assert.equal(eventInsert[1][0], 'EMERGENCY_REGISTERED');
    assert.equal(eventInsert[1][2], 'CRITICAL');
    assert.equal(eventInsert[1][5], 3);
  } finally {
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
  }
});

test('doctor assignment and test workflow enforce the authenticated doctor relationship', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;
  let testStatus = 'REQUESTED';
  let stageEventId = null;
  let eventId = 40;
  const connection = mockConnection((sql, params) => {
    if (sql.startsWith('SELECT id, name, assigned_doctor_id FROM patients')) {
      return [[{ id: 12, name: 'Patient B', assigned_doctor_id: 3 }]];
    }
    if (sql.startsWith('SELECT COALESCE(')) return [[]];
    if (sql.startsWith('SELECT p.id')) return [[{ id: 12 }]];
    if (sql.startsWith('SELECT bt.id')) {
      return [[{
        id: 15, patient_id: 12, test_name: 'CBC',
        status: testStatus, patient_name: 'Patient B', assigned_doctor_id: 3,
        stage_event_id: stageEventId
      }]];
    }
    if (sql.startsWith('INSERT INTO blood_tests')) return [{ insertId: 15 }];
    if (sql.startsWith('UPDATE blood_tests SET status')) {
      testStatus = params[0];
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE blood_tests SET stage_event_id')) {
      stageEventId = params[0];
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE events SET stage_completed_at')) return [{ affectedRows: 1 }];
    if (sql.startsWith('INSERT INTO events')) return [{ insertId: eventId++ }];
    throw new Error(`Unexpected workflow query: ${sql}`);
  });
  db.getConnection = async () => connection;
  try {
    await workflow.requestBloodTest(12, { id: 3, role: 'DOCTOR' }, { testName: 'CBC' });
    assert.equal(connection.calls.some(([sql]) => typeof sql === 'string' && sql.startsWith('INSERT INTO blood_tests')), true);
    await assert.rejects(
      workflow.requestBloodTest(12, { id: 9, role: 'DOCTOR' }, { testName: 'CBC' }),
      /not assigned to you/
    );

    await workflow.updateBloodTest(15, { id: 5, role: 'NURSE' }, 'SAMPLE_COLLECTED');
    await workflow.updateBloodTest(15, { id: 5, role: 'NURSE' }, 'PROCESSING');
    await workflow.updateBloodTest(15, { id: 5, role: 'NURSE' }, 'RESULT_AVAILABLE', 'Within expected range.');
    assert.equal(testStatus, 'RESULT_AVAILABLE');
    await assert.rejects(
      workflow.updateBloodTest(15, { id: 5, role: 'NURSE' }, 'PROCESSING'),
      /workflow has already changed/
    );
  } finally {
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
  }
});

test('patient assignments reserve an available bed and create assignment events', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;
  const connection = mockConnection(sql => {
    if (sql.startsWith('SELECT id, name, assigned_doctor_id, ward_name, bed_name')) {
      return [[{
        id: 25, name: 'Patient C', assigned_doctor_id: null,
        ward_name: null, bed_name: null
      }]];
    }
    if (sql.startsWith('SELECT id, quantity FROM resources')) {
      return [[{ id: 40, quantity: 2 }]];
    }
    if (sql.startsWith('SELECT id FROM patients')) return [[]];
    if (sql.startsWith('UPDATE resources SET quantity = quantity - 1')) return [{ affectedRows: 1 }];
    if (sql.startsWith('UPDATE patients SET')) return [{ affectedRows: 1 }];
    if (sql.startsWith('INSERT INTO events')) return [{ insertId: 60 + connection.calls.length }];
    throw new Error(`Unexpected assignment query: ${sql}`);
  });
  db.getConnection = async () => connection;
  db.execute = async sql => sql.startsWith('SELECT id FROM staff')
    ? [[{ id: 3 }]]
    : [{ affectedRows: 1 }];
  try {
    const result = await workflow.assignPatient(25, {
      doctorId: 3,
      ward: 'General Ward',
      bed: 'G-102'
    }, { type: 'STAFF', id: 2 });

    assert.equal(result.patientId, 25);
    assert.equal(result.resourcesUpdated, true);
    const insertedEvents = connection.calls.filter(([sql]) =>
      typeof sql === 'string' && sql.startsWith('INSERT INTO events')
    );
    assert.deepEqual(insertedEvents.map(([, params]) => params[0]), [
      'DOCTOR_ASSIGNED', 'WARD_ASSIGNED', 'BED_ASSIGNED'
    ]);
    assert.equal(connection.calls.some(([sql, params]) =>
      typeof sql === 'string' && sql.startsWith('UPDATE resources SET quantity = quantity - 1') &&
      params[0] === 40
    ), true);
    assert.equal(connection.calls.some(([sql]) => sql === 'commit'), true);
  } finally {
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
  }
});

test('notification persistence uses the event target and patient ID', async () => {
  const calls = [];
  const connection = {
    async execute(sql, params) {
      calls.push([sql, params]);
      if (sql.startsWith('SELECT id, email, name FROM staff')) {
        return [[
          { id: 3, email: 'doctor@test.invalid', name: 'Doctor A' },
          { id: 4, email: 'former-doctor@test.invalid', name: 'Former Doctor' },
          { id: 5, email: 'nurse@test.invalid', name: 'Nurse' }
        ]];
      }
      return [{ affectedRows: 1 }];
    }
  };
  const users = await notificationService.createForEvent(connection, {
    id: 80,
    event_type: 'DOCTOR_ASSIGNED',
    summary: 'Doctor assigned',
    patient_id: 20,
    target_staff_id: 3,
    previous_staff_id: 4
  }, ['ADMIN', 'DOCTOR', 'NURSE']);

  assert.deepEqual(users.map(user => user.id), [3, 4, 5]);
  assert.equal(calls.filter(([sql]) => sql.startsWith('INSERT IGNORE INTO notifications')).length, 3);
  const select = calls.find(([sql]) => sql.startsWith('SELECT id, email, name FROM staff'));
  assert.equal(select[1].at(-2), 3);
  assert.equal(select[1].at(-1), 4);
  assert.equal(calls.some(([sql, params]) =>
    sql.startsWith('INSERT IGNORE INTO patient_notifications') && params[0] === 20
  ), true);
});

test('doctor unassignment notifies the previous doctor instead of broadcasting to every doctor', async () => {
  const calls = [];
  const connection = {
    async execute(sql, params) {
      calls.push([sql, params]);
      if (sql.startsWith('SELECT id, email, name FROM staff')) {
        return [[{ id: 4, email: 'former-doctor@test.invalid', name: 'Former Doctor' }]];
      }
      return [{ affectedRows: 1 }];
    }
  };
  await notificationService.createForEvent(connection, {
    id: 81,
    event_type: 'DOCTOR_ASSIGNED',
    summary: 'Doctor assignment cleared',
    patient_id: 20,
    target_staff_id: null,
    previous_staff_id: 4
  }, ['ADMIN', 'DOCTOR', 'NURSE']);
  const select = calls.find(([sql]) => sql.startsWith('SELECT id, email, name FROM staff'));
  assert.equal(select[1].includes('DOCTOR'), true);
  assert.deepEqual(select[1].slice(-2), [0, 4]);
});

function registrationConnection(handler) {
  return mockConnection(sql => {
    if (sql.startsWith('INSERT INTO patients')) return [{ insertId: 7 }];
    if (sql.startsWith('UPDATE patients SET patient_code')) return [{ affectedRows: 1 }];
    if (sql.startsWith('INSERT INTO events')) return [{ insertId: 90 }];
    if (handler) return handler(sql);
    throw new Error(`Unexpected workflow query: ${sql}`);
  });
}

test('registration completes before a slow credentials email is delivered', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;
  const originalHandler = patientEmailHandler;
  let releaseEmail;
  let markEmailStarted;
  let emailFinished = false;
  const emailStarted = new Promise(resolve => { markEmailStarted = resolve; });
  const emailGate = new Promise(resolve => { releaseEmail = resolve; });
  patientEmailHandler = async () => {
    markEmailStarted();
    await emailGate;
    emailFinished = true;
  };
  db.getConnection = async () => registrationConnection();
  db.execute = async () => [{ affectedRows: 1 }];
  try {
    const result = await workflow.registerPatient({
      name: 'Patient Slow Email',
      email: 'slow-email@test.invalid',
      mobileNumber: '9876543210',
      address: '14 Test Road',
      dateOfBirth: '1990-05-12',
      gender: 'MALE'
    }, { type: 'STAFF', id: 4 });
    assert.equal(result.credentialDelivery, 'QUEUED');
    await emailStarted;
    assert.equal(emailFinished, false);
    releaseEmail();
    await patientCredentials.whenIdle();
    assert.equal(emailFinished, true);
  } finally {
    releaseEmail?.();
    await patientCredentials.whenIdle();
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
    patientEmailHandler = originalHandler;
  }
});

test('failed credentials delivery keeps the patient and records a FAILED status', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;
  const originalHandler = patientEmailHandler;
  let attempts = 0;
  patientEmailHandler = async () => {
    attempts += 1;
    throw new Error('SMTP is unavailable.');
  };
  const connection = registrationConnection();
  const statusUpdates = [];
  db.getConnection = async () => connection;
  db.execute = async (sql, params) => {
    if (sql.startsWith('UPDATE patients SET temporary_password_email_status')) {
      statusUpdates.push([sql, params]);
    }
    return [{ affectedRows: 1 }];
  };
  try {
    const result = await workflow.registerPatient({
      name: 'Patient Retry',
      email: 'retry@test.invalid',
      mobileNumber: '9876543210',
      address: '15 Test Road',
      dateOfBirth: '1990-05-12',
      gender: 'FEMALE'
    }, { type: 'STAFF', id: 4 });
    assert.equal(result.credentialDelivery, 'QUEUED');
    await patientCredentials.whenIdle();
    assert.equal(attempts, 2);
    assert.equal(statusUpdates.at(-1)[1][0], 'FAILED');
    assert.equal(connection.calls.some(([sql]) =>
      typeof sql === 'string' && sql.startsWith('DELETE FROM')), false);
    assert.equal(connection.calls.some(([sql]) => sql === 'rollback'), false);
  } finally {
    await patientCredentials.whenIdle();
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
    patientEmailHandler = originalHandler;
  }
});

test('a failed credentials email is retried once before reporting success', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;
  const originalHandler = patientEmailHandler;
  let attempts = 0;
  patientEmailHandler = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('Transient SMTP failure.');
  };
  const statusUpdates = [];
  db.getConnection = async () => registrationConnection();
  db.execute = async (sql, params) => {
    if (sql.startsWith('UPDATE patients SET temporary_password_email_status')) {
      statusUpdates.push(params[0]);
    }
    return [{ affectedRows: 1 }];
  };
  try {
    await workflow.registerPatient({
      name: 'Patient Retry Success',
      email: 'retry-success@test.invalid',
      mobileNumber: '9876543210',
      address: '16 Test Road',
      dateOfBirth: '1990-05-12',
      gender: 'OTHER'
    }, { type: 'STAFF', id: 4 });
    await patientCredentials.whenIdle();
    assert.equal(attempts, 2);
    assert.equal(statusUpdates.at(-1), 'SENT');
  } finally {
    await patientCredentials.whenIdle();
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
    patientEmailHandler = originalHandler;
  }
});

test('doctor assignment can be cleared without creating a duplicate event', async () => {
  const originalGetConnection = db.getConnection;
  const connection = mockConnection((sql, params) => {
    if (sql.startsWith('SELECT id, name, assigned_doctor_id, ward_name, bed_name')) {
      return [[{
        id: 9, name: 'Patient D', assigned_doctor_id: 3, ward_name: null, bed_name: null
      }]];
    }
    if (sql.startsWith('UPDATE patients SET assigned_doctor_id')) return [{ affectedRows: 1 }];
    if (sql.startsWith('INSERT INTO events')) return [{ insertId: 70 }];
    throw new Error(`Unexpected assignment query: ${sql}`);
  });
  db.getConnection = async () => connection;
  try {
    const result = await workflow.assignPatient(9, { doctorId: '' }, { type: 'STAFF', id: 2 });
    assert.deepEqual(result, { patientId: 9, eventIds: [70], resourcesUpdated: false });
    const update = connection.calls.find(([sql]) => sql.startsWith('UPDATE patients SET assigned_doctor_id'));
    assert.deepEqual(update[1], [null, 9]);
    const eventInsert = connection.calls.find(([sql]) => sql.startsWith('INSERT INTO events'));
    assert.equal(eventInsert[1][0], 'DOCTOR_ASSIGNED');
    assert.equal(eventInsert[1][5], null);
    assert.equal(eventInsert[1][6], 3);
    assert.match(eventInsert[1][1], /doctor assignment cleared/);
    assert.equal(connection.calls.some(([sql]) => sql === 'commit'), true);
  } finally {
    db.getConnection = originalGetConnection;
  }
});

test('clearing an already unassigned doctor is a no-op', async () => {
  const originalGetConnection = db.getConnection;
  const connection = mockConnection(sql => {
    if (sql.startsWith('SELECT id, name, assigned_doctor_id, ward_name, bed_name')) {
      return [[{
        id: 10, name: 'Patient E', assigned_doctor_id: null, ward_name: null, bed_name: null
      }]];
    }
    throw new Error(`Unexpected assignment query: ${sql}`);
  });
  db.getConnection = async () => connection;
  try {
    const result = await workflow.assignPatient(10, { doctorId: '' }, { type: 'STAFF', id: 2 });
    assert.deepEqual(result, { patientId: 10, eventIds: [], resourcesUpdated: false });
    assert.equal(connection.calls.some(([sql]) => typeof sql === 'string' && sql.startsWith('INSERT INTO events')), false);
  } finally {
    db.getConnection = originalGetConnection;
  }
});
