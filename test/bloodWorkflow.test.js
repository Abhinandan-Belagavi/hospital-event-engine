const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');

process.env.JWT_SECRET = 'blood-workflow-test-jwt-secret-minimum-32-chars';

const db = require('../backend/config/db');
const { createAccessToken } = require('../backend/middleware/auth');
const bloodService = require('../backend/services/bloodService');
const notificationService = require('../backend/services/notificationService');
const emailService = require('../backend/services/emailService');

const doctor = { id: 5, role: 'DOCTOR', name: 'Dr. Smith' };
const nurse = { id: 8, role: 'NURSE', name: 'Nurse Sarah' };
const labTech = { id: 20, role: 'BLOOD_BANK_STAFF', name: 'Lab Tech Bob' };

function mockConnection(handler) {
  const calls = [];
  const run = (sql, params) => {
    calls.push([sql, params]);
    return handler(sql, params);
  };
  return {
    calls,
    async beginTransaction() { calls.push(['begin']); },
    async commit() { calls.push(['commit']); },
    async rollback() { calls.push(['rollback']); },
    release() { calls.push(['release']); },
    async execute(sql, params) { return run(sql, params); },
    async query(sql, params) { return run(sql, params); }
  };
}

function requestRow(overrides = {}) {
  return {
    id: 42,
    request_code: 'BR-20261026-0042',
    patient_id: 10,
    patient_name: 'John Doe',
    patient_code: 'HEM001010',
    assigned_doctor_id: 5,
    requested_by_staff_id: 5,
    blood_group: 'O_POSITIVE',
    component_type: 'PACKED_RED_BLOOD_CELLS',
    sample_barcode: 'SMP-20261026-001',
    sample_dispatched_at: '2026-10-26 10:30:00',
    stage_event_id: null,
    status: 'AWAITING_COLLECTION',
    ...overrides
  };
}

test('Admin can create BLOOD_BANK_STAFF with 8-char secure temp password without plaintext exposure', async () => {
  const adminRoutes = require('../backend/routes/admin');
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRoutes);
  const server = app.listen(0);
  const port = server.address().port;

  let sentEmail;
  const originalSendStaffCredentials = emailService.sendStaffCredentialsEmail;
  emailService.sendStaffCredentialsEmail = async credentials => {
    sentEmail = credentials;
  };

  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;

  db.execute = async (sql) => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@hospital.local', role: 'ADMIN', active: 1 }]];
    }
    return [[]];
  };

  const connection = mockConnection((sql) => {
    if (sql.startsWith('INSERT INTO staff')) return [{ insertId: 99 }];
    if (sql.startsWith('INSERT INTO audit_logs')) return [{ insertId: 101 }];
    return [{ affectedRows: 1 }];
  });
  db.getConnection = async () => connection;

  const adminToken = createAccessToken({ id: 1, role: 'ADMIN' }, 'STAFF');

  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/admin/staff`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({
        name: 'Blood Bank Tech',
        email: 'bloodtech@hospital.local',
        role: 'BLOOD_BANK_STAFF'
      })
    });

    const data = await response.json();
    assert.equal(response.status, 201);
    assert.equal(data.staff.role, 'BLOOD_BANK_STAFF');
    assert.equal(Object.hasOwn(data.staff, 'password'), false);
    assert.ok(sentEmail, 'Credential email must be dispatched');
    assert.equal(sentEmail.to, 'bloodtech@hospital.local');
    assert.equal(sentEmail.password.length, 8, 'Temporary password must be exactly 8 characters');
    assert.match(sentEmail.password, /^[A-HJ-NP-Za-hj-km-np-z2-9]{8}$/);
  } finally {
    emailService.sendStaffCredentialsEmail = originalSendStaffCredentials;
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
    server.close();
    await once(server, 'close');
  }
});

test('Doctor creates blood request with validation, unique request code, and event emission', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;

  const connection = mockConnection((sql) => {
    if (sql.startsWith('SELECT id, name, patient_code, assigned_doctor_id')) {
      return [[{ id: 10, name: 'John Doe', patient_code: 'HEM001010', assigned_doctor_id: 5, ward_name: 'ICU', bed_name: 'B-1' }]];
    }
    if (sql.startsWith('INSERT INTO blood_requests')) return [{ insertId: 42 }];
    if (sql.startsWith('INSERT INTO blood_request_status_history')) return [{ insertId: 1 }];
    if (sql.startsWith('INSERT INTO events')) return [{ insertId: 500 }];
    if (sql.startsWith('UPDATE blood_requests SET stage_event_id')) return [{ affectedRows: 1 }];
    return [{ affectedRows: 1 }];
  });

  db.getConnection = async () => connection;
  db.execute = async () => [[]];

  try {
    const result = await bloodService.createBloodRequest(10, doctor, {
      bloodGroup: 'O_POSITIVE',
      componentType: 'PACKED_RED_BLOOD_CELLS',
      quantity: 2,
      urgency: 'URGENT',
      reason: 'Emergency laparotomy preparation'
    });

    assert.equal(result.requestId, 42);
    assert.match(result.requestCode, /^BR-\d{6}-\d{3}$/);
    assert.equal(result.status, 'AWAITING_COLLECTION');
    assert.equal(result.eventId, 500);

    const eventInsert = connection.calls.find(c => c[0] && c[0].startsWith('INSERT INTO events'));
    assert.ok(eventInsert, 'Event must be inserted into events table');
    assert.match(eventInsert[0], /VALUES \(\?, \?, \?, 'PENDING'/,
      'Workflow status must stay PENDING so the event worker can claim it');
    assert.equal(eventInsert[1][0], 'BLOOD_REQUEST_CREATED');
    assert.equal(eventInsert[1][2], 'URGENT');
  } finally {
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
  }
});

test('Nurse starts collection, records sample barcode, and dispatches to blood bank', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;

  let currentStatus = 'AWAITING_COLLECTION';

  const connection = mockConnection((sql) => {
    if (sql.startsWith('SELECT br.id, br.status')) {
      return [[requestRow({ status: currentStatus })]];
    }
    if (sql.startsWith('SELECT p.id')) return [[{ id: 10 }]];
    if (sql.startsWith('UPDATE blood_requests')) return [{ affectedRows: 1 }];
    if (sql.startsWith('INSERT INTO blood_request_status_history')) return [{ insertId: 2 }];
    if (sql.startsWith('INSERT INTO events')) return [{ insertId: 501 }];
    return [{ affectedRows: 1 }];
  });

  db.getConnection = async () => connection;
  db.execute = async () => [[]];

  try {
    const startRes = await bloodService.nurseStartCollection(42, nurse, 'Nurse began venepuncture');
    assert.ok(startRes.eventId, 'Start collection must emit an event');
    currentStatus = 'COLLECTION_IN_PROGRESS';

    const collectRes = await bloodService.nurseRecordCollection(42, nurse, {
      sampleBarcode: 'SMP-20261026-001',
      notes: 'Collected 2 EDTA tubes from left arm.'
    });
    assert.equal(collectRes.sampleBarcode, 'SMP-20261026-001');
    currentStatus = 'SAMPLE_COLLECTED';

    const dispatchRes = await bloodService.nurseDispatchSample(42, nurse);
    assert.ok(dispatchRes.eventId, 'Dispatch must emit an event');

    const eventTypes = connection.calls
      .filter(c => c[0] && c[0].startsWith('INSERT INTO events'))
      .map(c => c[1][0]);
    assert.deepEqual(eventTypes, [
      'BLOOD_REQUEST_ACKNOWLEDGED',
      'BLOOD_SAMPLE_COLLECTED',
      'BLOOD_SAMPLE_DISPATCHED'
    ]);
  } finally {
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
  }
});

test('Blood bank staff receipt: sample rejection requires reason and emits rejection event', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;

  const connection = mockConnection((sql) => {
    if (sql.startsWith('SELECT br.id, br.status')) {
      return [[requestRow({ status: 'IN_TRANSIT' })]];
    }
    if (sql.startsWith('UPDATE blood_requests')) return [{ affectedRows: 1 }];
    if (sql.startsWith('INSERT INTO blood_request_status_history')) return [{ insertId: 3 }];
    if (sql.startsWith('INSERT INTO events')) return [{ insertId: 502 }];
    return [{ affectedRows: 1 }];
  });

  db.getConnection = async () => connection;
  db.execute = async () => [[]];

  try {
    await assert.rejects(
      bloodService.bloodBankReceiveSample(42, labTech, { accepted: false, rejectionReason: '' }),
      /rejection reason of at least 5 characters/i
    );

    const rejectRes = await bloodService.bloodBankReceiveSample(42, labTech, {
      accepted: false,
      rejectionReason: 'Specimen hemolyzed and insufficiently labelled'
    });

    assert.equal(rejectRes.status, 'REJECTED');

    const rejectEvent = connection.calls.find(c => c[0] && c[0].startsWith('INSERT INTO events') && c[1][0] === 'BLOOD_SAMPLE_REJECTED');
    assert.ok(rejectEvent, 'BLOOD_SAMPLE_REJECTED event must be emitted');
  } finally {
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
  }
});

test('Blood bank staff receipt acceptance, testing start, draft saving, and result publication', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;

  let currentStatus = 'IN_TRANSIT';

  const connection = mockConnection((sql) => {
    if (sql.startsWith('SELECT br.id, br.status')) {
      return [[requestRow({ status: currentStatus })]];
    }
    if (sql.startsWith('UPDATE blood_requests')) return [{ affectedRows: 1 }];
    if (sql.startsWith('INSERT INTO blood_request_status_history')) return [{ insertId: 4 }];
    if (sql.startsWith('INSERT INTO events')) return [{ insertId: 503 }];
    return [{ affectedRows: 1 }];
  });

  db.getConnection = async () => connection;
  db.execute = async (sql) => {
    if (sql.startsWith('SELECT id, status FROM blood_requests')) {
      return [[{ id: 42, status: currentStatus }]];
    }
    return [[]];
  };

  try {
    const receiveRes = await bloodService.bloodBankReceiveSample(42, labTech, {
      accepted: true,
      notes: 'Sample intact, cold chain verified.'
    });
    assert.equal(receiveRes.status, 'RECEIVED_BY_BLOOD_BANK');
    currentStatus = 'RECEIVED_BY_BLOOD_BANK';

    const testStartRes = await bloodService.bloodBankStartTesting(42, labTech);
    assert.equal(testStartRes.status, 'TESTING_IN_PROGRESS');
    currentStatus = 'TESTING_IN_PROGRESS';

    const draftRes = await bloodService.bloodBankSaveDraftResult(42, labTech, {
      bloodGroupConfirmed: 'O_POSITIVE',
      rhFactorConfirmed: 'POSITIVE',
      crossmatchResult: 'COMPATIBLE',
      antibodyScreen: 'NEGATIVE',
      observations: 'Initial agglutination testing in progress'
    });
    assert.equal(draftRes.message, 'Result draft saved.');

    const publishRes = await bloodService.bloodBankPublishResult(42, labTech, {
      bloodGroupConfirmed: 'O_POSITIVE',
      rhFactorConfirmed: 'POSITIVE',
      crossmatchResult: 'COMPATIBLE',
      antibodyScreen: 'NEGATIVE',
      observations: 'Confirmed O Rh(D) Positive. Crossmatch compatible with Donor Unit BU-1002.'
    });

    assert.equal(publishRes.status, 'RESULT_READY');

    const pubEvent = connection.calls.find(c => c[0] && c[0].startsWith('INSERT INTO events') && c[1][0] === 'BLOOD_TEST_RESULT_PUBLISHED');
    assert.ok(pubEvent, 'BLOOD_TEST_RESULT_PUBLISHED event must be emitted');
    assert.equal(pubEvent[1][4], 5, 'Published result must target the assigned doctor');

    currentStatus = 'RESULT_READY';

    const doctorReviewRes = await bloodService.doctorReviewResult(42, doctor, {
      notes: 'Reviewed and compatible for surgical release.'
    });
    assert.equal(doctorReviewRes.status, 'REVIEWED_BY_DOCTOR');
  } finally {
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
  }
});

test('Blood bank cannot receive an undispatched sample or receipt the same sample twice', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;

  let currentRow = requestRow({ status: 'SAMPLE_COLLECTED', sample_dispatched_at: null });
  const connection = mockConnection((sql) => {
    if (sql.startsWith('SELECT br.id, br.status')) return [[{ ...currentRow }]];
    if (sql.startsWith('UPDATE blood_requests')) return [{ affectedRows: 1 }];
    if (sql.startsWith('INSERT INTO blood_request_status_history')) return [{ insertId: 5 }];
    if (sql.startsWith('INSERT INTO events')) return [{ insertId: 505 }];
    return [{ affectedRows: 1 }];
  });

  db.getConnection = async () => connection;
  db.execute = async () => [[]];

  try {
    await assert.rejects(
      bloodService.bloodBankReceiveSample(42, labTech, { accepted: true }),
      /has not dispatched this sample/
    );

    currentRow = requestRow({ status: 'IN_TRANSIT' });
    const accepted = await bloodService.bloodBankReceiveSample(42, labTech, { accepted: true });
    assert.equal(accepted.status, 'RECEIVED_BY_BLOOD_BANK');

    currentRow = requestRow({ status: 'RECEIVED_BY_BLOOD_BANK' });
    await assert.rejects(
      bloodService.bloodBankReceiveSample(42, labTech, { accepted: true }),
      /current status is RECEIVED_BY_BLOOD_BANK/
    );
  } finally {
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
  }
});

test('Inventory summary counts only unexpired available units and reports all eight groups', async () => {
  const originalQuery = db.query;
  db.query = async () => [[{
    blood_group: 'A_POSITIVE',
    component_type: 'WHOLE_BLOOD',
    total_units: 5,
    available: 2,
    reserved: 1,
    issued: 0,
    quarantined: 0,
    expired: 2,
    discarded: 0,
    expiring_soon: 1
  }]];

  try {
    const summary = await bloodService.getInventorySummary();
    assert.equal(summary.totals.available, 2);
    assert.equal(summary.totals.reserved, 1);
    assert.equal(summary.totals.expired, 2);
    assert.equal(summary.totals.expiring_soon, 1);
    assert.equal(summary.byBloodGroup.length, 8, 'All eight blood groups must be reported');
    const group = summary.byBloodGroup.find(item => item.blood_group === 'A_POSITIVE');
    assert.equal(group.available, 2);
    assert.equal(summary.lowStock.length, 1, 'Two available units is below the threshold of three');
  } finally {
    db.query = originalQuery;
  }
});

test('Blood bank inventory management: add unit, update storage, reserve, and issue with safety checks', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;

  const unit = {
    id: 101,
    unit_code: 'BU-20261026-001',
    blood_group: 'B_POSITIVE',
    component_type: 'WHOLE_BLOOD',
    quantity: 1,
    status: 'AVAILABLE',
    expiry_date: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' '),
    storage_location: 'Main Fridge Shelf A',
    compatibility_status: 'TESTED_SAFE',
    reserved_for_request_id: null
  };

  const connection = mockConnection((sql) => {
    if (sql.startsWith('SELECT id FROM blood_inventory_units WHERE unit_code')) return [[]];
    if (sql.startsWith('SELECT id, unit_code, storage_location, status FROM blood_inventory_units')) return [[{ ...unit }]];
    if (sql.startsWith('SELECT id, unit_code, status, reserved_for_request_id FROM blood_inventory_units')) {
      return [[{ ...unit }]];
    }
    if (sql.startsWith('SELECT id, unit_code, blood_group, component_type, status, expiry_date')) return [[{ ...unit }]];
    if (sql.startsWith('SELECT id, name, patient_code FROM patients')) {
      return [[{ id: 10, name: 'John Doe', patient_code: 'HEM001010' }]];
    }
    if (sql.startsWith('SELECT id, request_code, patient_id')) {
      return [[{ id: 42, request_code: 'BR-20261026-0042', patient_id: 10, blood_group: 'B_POSITIVE', component_type: 'WHOLE_BLOOD', status: 'AWAITING_COLLECTION' }]];
    }
    if (sql.startsWith('SELECT COUNT(*) AS available')) return [[{ available: 2 }]];
    if (sql.startsWith('INSERT INTO blood_inventory_units')) return [{ insertId: 101 }];
    if (sql.startsWith('INSERT INTO blood_inventory_transactions')) return [{ insertId: 201 }];
    if (sql.startsWith('INSERT INTO events')) return [{ insertId: 504 }];
    return [{ affectedRows: 1 }];
  });

  db.getConnection = async () => connection;
  db.execute = async () => [[]];

  try {
    const newUnit = await bloodService.addInventoryUnit(labTech, {
      unitCode: 'BU-20261026-001',
      bloodGroup: 'B_POSITIVE',
      componentType: 'WHOLE_BLOOD',
      quantity: 1,
      collectionDate: new Date().toISOString().slice(0, 10),
      expiryDate: unit.expiry_date,
      storageLocation: 'Main Fridge Shelf A'
    });

    assert.equal(newUnit.unitId, 101);
    assert.equal(newUnit.status, 'AVAILABLE');

    const updatedStorage = await bloodService.updateInventoryStorage(101, labTech, {
      storageLocation: 'Cold Room 2, Rack 4',
      notes: 'Relocated during inventory cycle count'
    });
    assert.equal(updatedStorage.message, 'Storage location updated.');

    const reserveRes = await bloodService.reserveInventoryUnit(101, labTech, {
      requestId: 42,
      notes: 'Crossmatched for surgery'
    });
    assert.equal(reserveRes.status, 'RESERVED');
    unit.status = 'RESERVED';

    const releaseRes = await bloodService.releaseReservation(101, labTech);
    assert.equal(releaseRes.message, 'Unit reservation released. Unit is now available.');
    unit.status = 'AVAILABLE';

    const issueRes = await bloodService.issueInventoryUnit(101, labTech, {
      patientId: 10,
      requestId: 42,
      notes: 'Issued to ICU patient Doe'
    });
    assert.match(issueRes.message, /issued successfully/);
    unit.status = 'ISSUED';

    unit.status = 'EXPIRED';
    await assert.rejects(
      bloodService.issueInventoryUnit(101, labTech, { patientId: 10 }),
      /Unit cannot be issued; current status is EXPIRED/
    );

    unit.status = 'QUARANTINED';
    await assert.rejects(
      bloodService.issueInventoryUnit(101, labTech, { patientId: 10 }),
      /Unit cannot be issued; current status is QUARANTINED/
    );
  } finally {
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
  }
});

test('RBAC enforcement: Unauthorized roles denied access to blood bank operational routes', async () => {
  const bloodBankRoutes = require('../backend/routes/bloodBank');
  const app = express();
  app.use(express.json());
  app.use('/api/blood-bank', bloodBankRoutes);
  const server = app.listen(0);
  const port = server.address().port;

  const originalExecute = db.execute;
  db.execute = async (sql, params) => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff WHERE id = ?')) {
      const id = Number(params?.[0]);
      if (id === 10) return [[{ id: 10, name: 'Doctor Smith', email: 'doctor@hospital.local', role: 'DOCTOR', active: 1 }]];
      if (id === 11) return [[{ id: 11, name: 'Nurse Jane', email: 'nurse@hospital.local', role: 'NURSE', active: 1 }]];
    }
    return [[]];
  };

  const doctorToken = createAccessToken({ id: 10, role: 'DOCTOR' }, 'STAFF');
  const nurseToken = createAccessToken({ id: 11, role: 'NURSE' }, 'STAFF');

  try {
    const docRes = await fetch(`http://127.0.0.1:${port}/api/blood-bank/inventory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${doctorToken}` },
      body: JSON.stringify({
        unitCode: 'TEST', bloodGroup: 'A_POSITIVE', componentType: 'WHOLE_BLOOD',
        collectionDate: '2026-10-01', expiryDate: '2026-11-01', storageLocation: 'Fridge A'
      })
    });
    assert.equal(docRes.status, 403, 'Doctor must be forbidden from blood-bank inventory management');

    const nurseRes = await fetch(`http://127.0.0.1:${port}/api/blood-bank/requests/1/publish-result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${nurseToken}` },
      body: JSON.stringify({ bloodGroupConfirmed: 'A_POSITIVE', rhFactorConfirmed: 'POSITIVE' })
    });
    assert.equal(nurseRes.status, 403, 'Nurse must be forbidden from publishing blood bank results');
  } finally {
    db.execute = originalExecute;
    server.close();
    await once(server, 'close');
  }
});

test('Blood workflow events route correctly and do not leak internal inventory operational alerts to patients', async () => {
  const originalExecute = db.execute;
  const originalGetConnection = db.getConnection;

  const insertedPatientNotifications = [];
  const insertedStaffNotifications = [];

  const connection = mockConnection((sql, params) => {
    if (sql.startsWith('SELECT id, email, name FROM staff')) {
      return [[{ id: 36, email: 'lab@hospital.local', name: 'Lab Tech' }]];
    }
    if (sql.startsWith('INSERT IGNORE INTO notifications')) {
      insertedStaffNotifications.push(params);
      return [{ insertId: 701 }];
    }
    if (sql.startsWith('INSERT IGNORE INTO patient_notifications')) {
      insertedPatientNotifications.push(params);
      return [{ insertId: 801 }];
    }
    return [{ affectedRows: 1 }];
  });

  db.getConnection = async () => connection;
  db.execute = async () => [[]];

  try {
    const users = await notificationService.createForEvent({
      id: 901,
      event_type: 'BLOOD_STOCK_LOW',
      priority: 'HIGH',
      patient_id: 10,
      summary: 'Blood inventory low for group AB-',
      created_at: new Date()
    });

    assert.equal(insertedPatientNotifications.length, 0, 'Internal inventory alerts must NOT be sent to patient notifications');
    assert.ok(insertedStaffNotifications.length > 0, 'Internal inventory alerts must be delivered to staff');
    assert.deepEqual(users.map(user => user.id), [36]);
  } finally {
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
  }
});
