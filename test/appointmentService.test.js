const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../backend/config/db');
const emailService = require('../backend/services/emailService');

const originalSendEmail = emailService.sendNotificationEmail;
const originalSmtpValues = {
  SMTP_HOST: process.env.SMTP_HOST,
  SMTP_PORT: process.env.SMTP_PORT,
  SMTP_USER: process.env.SMTP_USER,
  SMTP_PASSWORD: process.env.SMTP_PASSWORD
};
let sentEmails = [];
let emailFailure = null;
emailService.sendNotificationEmail = async message => {
  sentEmails.push(message);
  if (emailFailure) throw emailFailure;
};
process.env.SMTP_HOST = 'smtp.test.invalid';
process.env.SMTP_PORT = '587';
process.env.SMTP_USER = 'test-user';
process.env.SMTP_PASSWORD = 'test-password';
const appointments = require('../backend/services/appointmentService');
emailService.sendNotificationEmail = originalSendEmail;

test('IST appointments convert to UTC and reminders are scheduled exactly one day before', () => {
  assert.equal(
    appointments.toUtcSqlFromIst('2099-11-20T10:00'),
    '2099-11-20 04:30:00.000'
  );
  assert.equal(
    appointments.reminderTimeForAppointment('2099-11-20 04:30:00.000').toISOString(),
    '2099-11-19T04:30:00.000Z'
  );
  assert.throws(() => appointments.toUtcSqlFromIst('2099-02-30T10:00'), /valid appointment/);
});

test('appointments created with less than 24 hours notice get an immediate reminder due time', () => {
  const now = new Date();
  const appointmentAt = new Date(now.getTime() + 2 * 60 * 60 * 1000);
  assert.equal(
    appointments.reminderTimeForAppointment(appointmentAt.toISOString().slice(0, 23), now).getTime(),
    now.getTime()
  );
});

test('VIP requests are high priority and normal requests age by business days', () => {
  const monday = '2026-01-05 04:30:00';
  assert.equal(appointments.priorityForRequest('VIP', monday, new Date('2026-01-06T04:30:00.000Z')), 'HIGH');
  assert.equal(appointments.priorityForRequest('NORMAL', monday, new Date('2026-01-09T04:30:00.000Z')), 'STANDARD');
  assert.equal(appointments.priorityForRequest('NORMAL', monday, new Date('2026-01-12T04:30:00.000Z')), 'HIGH');
});

test('consultation and follow-up appointment persist atomically with a single scheduled reminder', async () => {
  const originalGetConnection = db.getConnection;
  const calls = [];
  let nextEventId = 100;
  const connection = {
    async beginTransaction() { calls.push(['begin']); },
    async commit() { calls.push(['commit']); },
    async rollback() { calls.push(['rollback']); },
    release() {},
    async execute(sql, params) {
      calls.push([sql, params]);
      if (sql.startsWith("SELECT id, name FROM staff WHERE id = ?")) {
        return [[{ id: 3, name: 'Doctor A' }]];
      }
      if (sql.startsWith('SELECT id, name, patient_category FROM patients')) {
        return [[{ id: 7, name: 'Patient A', patient_category: 'NORMAL' }]];
      }
      if (sql.startsWith('SELECT id FROM appointments')) return [[]];
      if (sql.startsWith('INSERT INTO consultations')) return [{ insertId: 40 }];
      if (sql.startsWith('INSERT INTO appointments')) return [{ insertId: 50 }];
      if (sql.startsWith('INSERT INTO events')) return [{ insertId: nextEventId++ }];
      if (sql.startsWith('INSERT INTO appointment_reminders')) return [{ insertId: 60 }];
      throw new Error(`Unexpected appointment query: ${sql}`);
    }
  };
  db.getConnection = async () => connection;
  try {
    const result = await appointments.createConsultation(7, { id: 3 }, {
      notes: 'Doctor-entered consultation notes',
      observations: 'Observation entered by doctor',
      diagnosis: 'Doctor-entered diagnosis',
      treatmentInstructions: 'Doctor-entered care instructions',
      followUpRequired: true,
      appointmentAt: '2099-11-20T10:00',
      instructions: 'Bring the requested records'
    });
    assert.deepEqual(result, {
      consultationId: 40, eventId: 100, appointmentId: 50, appointmentEventId: 101
    });
    const reminder = calls.find(([sql]) => sql.startsWith('INSERT INTO appointment_reminders'));
    assert.deepEqual(reminder[1], [50, 1, '2099-11-19 04:30:00.000']);
    assert.equal(calls.some(([sql]) => sql === 'commit'), true);
    assert.equal(calls.some(([sql]) => sql === 'rollback'), false);
  } finally {
    db.getConnection = originalGetConnection;
  }
});

test('VIP appointment requests persist high priority and use the VIP event type', async () => {
  const originalGetConnection = db.getConnection;
  const calls = [];
  let savedAppointment = null;
  let eventInserts = 0;
  const connection = {
    async beginTransaction() { calls.push(['begin']); },
    async commit() { calls.push(['commit']); },
    async rollback() { calls.push(['rollback']); },
    release() {},
    async execute(sql, params) {
      calls.push([sql, params]);
      if (sql.startsWith('SELECT id, patient_id, doctor_staff_id, status, priority_level')) {
        return [savedAppointment ? [savedAppointment] : []];
      }
      if (sql.startsWith('SELECT id, name FROM staff')) return [[{ id: 3, name: 'Doctor A' }]];
      if (sql.startsWith('SELECT id, name, patient_category, assigned_doctor_id')) {
        return [[{ id: 7, name: 'VIP Patient', patient_category: 'VIP', assigned_doctor_id: 3 }]];
      }
      if (sql.startsWith('SELECT id FROM events')) return [[]];
      if (sql.startsWith('SELECT appointment_at FROM appointments')) return [[]];
      if (sql.startsWith('INSERT INTO appointments')) {
        savedAppointment = {
          id: 42, patient_id: 7, doctor_staff_id: 3, status: 'PENDING', priority_level: 'HIGH'
        };
        return [{ insertId: 42 }];
      }
      if (sql.startsWith('INSERT INTO events')) {
        eventInserts += 1;
        return [{ insertId: 43 }];
      }
      throw new Error(`Unexpected appointment request query: ${sql}`);
    }
  };
  db.getConnection = async () => connection;
  try {
    const result = await appointments.requestAppointment(7, {
      id: 4, name: 'Receptionist A', role: 'RECEPTIONIST'
    }, {
      doctorId: 3,
      appointmentAt: '2099-11-20T10:00',
      idempotencyKey: 'vip-request-1'
    });
    const appointmentInsert = calls.find(([sql]) => sql.startsWith('INSERT INTO appointments'));
    const eventInsert = calls.find(([sql]) => sql.startsWith('INSERT INTO events'));
    assert.equal(result.priorityLevel, 'HIGH');
    assert.equal(result.status, 'PENDING');
    assert.equal(appointmentInsert[1][3], 'HIGH');
    assert.equal(eventInsert[1][0], 'VIP_APPOINTMENT_REQUESTED');
    assert.equal(eventInsert[1][2], 'HIGH');
    const duplicate = await appointments.requestAppointment(7, {
      id: 4, name: 'Receptionist A', role: 'RECEPTIONIST'
    }, {
      doctorId: 3,
      appointmentAt: '2099-11-20T10:00',
      idempotencyKey: 'vip-request-1'
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal(eventInserts, 1);
  } finally {
    db.getConnection = originalGetConnection;
  }
});

test('pending appointment scheduling assigns the earlier slot to a VIP ahead of an older normal request', async () => {
  const originalGetConnection = db.getConnection;
  const createdAt = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const pending = [
    {
      id: 8, patient_id: 80, doctor_staff_id: 3,
      appointment_at: '2099-11-20 03:30:00', priority_level: 'STANDARD',
      created_at: createdAt, patient_name: 'Normal Patient',
      patient_category: 'NORMAL', assigned_doctor_id: 3,
      created_by_staff_id: 4, created_by_name: 'Receptionist A', doctor_name: 'Doctor A'
    },
    {
      id: 9, patient_id: 90, doctor_staff_id: 3,
      appointment_at: '2099-11-20 03:30:00', priority_level: 'HIGH',
      created_at: createdAt, patient_name: 'VIP Patient',
      patient_category: 'VIP', assigned_doctor_id: 3,
      created_by_staff_id: 4, created_by_name: 'Receptionist A', doctor_name: 'Doctor A'
    }
  ];
  const calls = [];
  const connection = {
    async beginTransaction() { calls.push(['begin']); },
    async commit() { calls.push(['commit']); },
    async rollback() { calls.push(['rollback']); },
    release() {},
    async execute(sql, params) {
      calls.push([sql, params]);
      if (sql.startsWith('SELECT a.id, a.patient_id')) {
        return params ? [pending] : [pending];
      }
      if (sql.startsWith('SELECT id, name FROM staff')) return [[{ id: 3, name: 'Doctor A' }]];
      if (sql.startsWith('SELECT appointment_at FROM appointments')) return [[]];
      if (sql.startsWith('UPDATE appointments')) return [{ affectedRows: 1 }];
      if (sql.startsWith('INSERT INTO appointment_reminders')) return [{ insertId: 1 }];
      if (sql.startsWith('INSERT INTO events')) return [{ insertId: 2 }];
      throw new Error(`Unexpected scheduler query: ${sql}`);
    }
  };
  db.getConnection = async () => connection;
  try {
    assert.equal(await appointments.processPendingAppointments(), true);
    const scheduled = calls.find(([sql]) => sql.startsWith('UPDATE appointments'));
    assert.equal(scheduled[1][2], 9);
    assert.equal(scheduled[1][1], 'HIGH');
    assert.equal(scheduled[1][0], '2099-11-20 03:30:00.000');
  } finally {
    db.getConnection = originalGetConnection;
  }
});

test('due reminder persists in-app before sending and is not sent again after a restart-like repeat', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;
  let reminderStatus = 'PENDING';
  let emailStatus = 'NOT_ATTEMPTED';
  let attempts = 0;
  let eventInserts = 0;
  let inAppInserts = 0;
  sentEmails = [];
  const reminder = {
    id: 5, appointment_id: 9, schedule_version: 1, reminder_version: 1,
    appointment_status: 'SCHEDULED', appointment_at: '2099-11-20 04:30:00.000',
    patient_id: 7, doctor_staff_id: 3, instructions: 'Bring records',
    patient_name: 'Patient A', email: 'patient@test.invalid', doctor_name: 'Doctor A'
  };
  db.getConnection = async () => ({
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params) {
      if (sql.startsWith('SELECT r.id, r.appointment_id')) {
        return reminderStatus === 'PENDING' ? [[reminder]] : [[]];
      }
      if (sql.startsWith('INSERT INTO events')) {
        eventInserts += 1;
        return [{ insertId: 100 + eventInserts }];
      }
      if (sql.startsWith('INSERT IGNORE INTO patient_notifications')) {
        inAppInserts += 1;
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith("UPDATE appointment_reminders SET status = 'SENDING'")) {
        reminderStatus = 'SENDING';
        attempts += 1;
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith("UPDATE appointment_reminders SET status = 'SENT'")) {
        reminderStatus = 'SENT';
        emailStatus = 'SENT';
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE appointment_reminders SET result_event_id = ?')) {
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected reminder transaction query: ${sql}`);
    }
  });
  db.execute = async sql => {
    if (sql.startsWith('SELECT r.id FROM appointment_reminders')) {
      return reminderStatus === 'SENDING' ? [[{ id: 5 }]] : [[]];
    }
    if (sql.startsWith("UPDATE appointment_reminders SET status = 'SENT'")) {
      reminderStatus = 'SENT';
      emailStatus = 'SENT';
      return [{ affectedRows: 1 }];
    }
    throw new Error(`Unexpected reminder query: ${sql}`);
  };
  try {
    assert.equal(await appointments.monitorAppointmentReminders(), 1);
    assert.equal(reminderStatus, 'SENT');
    assert.equal(emailStatus, 'SENT');
    assert.equal(attempts, 1);
    assert.equal(inAppInserts, 1);
    assert.equal(sentEmails.length, 1);
    assert.match(sentEmails[0].text, /Doctor A/);
    assert.match(sentEmails[0].text, /20 November 2099/);
    assert.equal(await appointments.monitorAppointmentReminders(), 0);
    assert.equal(attempts, 1);
    assert.equal(sentEmails.length, 1);
    assert.equal(inAppInserts, 1);
  } finally {
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
  }
});

test('restart recovery records uncertain email delivery without resending the in-app reminder', async () => {
  const originalGetConnection = db.getConnection;
  let reminderStatus = 'SENDING';
  let recoveryEvents = 0;
  const connection = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql) {
      if (sql.startsWith('SELECT r.id, r.event_id')) {
        return reminderStatus === 'SENDING' ? [[{
          id: 8, event_id: 101, patient_id: 7, doctor_staff_id: 3,
          doctor_name: 'Doctor A', patient_name: 'Patient A'
        }]] : [[]];
      }
      if (sql.startsWith('INSERT INTO events')) {
        recoveryEvents += 1;
        return [{ insertId: 200 }];
      }
      if (sql.startsWith("UPDATE appointment_reminders SET status = 'SENT'")) {
        reminderStatus = 'SENT';
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected recovery query: ${sql}`);
    }
  };
  db.getConnection = async () => connection;
  try {
    await appointments.recoverInterruptedReminders();
    await appointments.recoverInterruptedReminders();
    assert.equal(reminderStatus, 'SENT');
    assert.equal(recoveryEvents, 1);
  } finally {
    db.getConnection = originalGetConnection;
  }
});

test('rescheduling cancels the previous reminder and creates a versioned replacement', async () => {
  const originalGetConnection = db.getConnection;
  const calls = [];
  const connection = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params) {
      calls.push([sql, params]);
      if (sql.startsWith("SELECT id, name FROM staff WHERE id = ?")) {
        return [[{ id: 3, name: 'Doctor A' }]];
      }
      if (sql.startsWith('SELECT id FROM appointments')) return [[]];
      if (sql.startsWith('SELECT a.id, a.patient_id, a.status')) {
        return [[{
          id: 21, patient_id: 7, status: 'SCHEDULED',
          reminder_version: 1, name: 'Patient A', patient_category: 'NORMAL'
        }]];
      }
      if (sql.startsWith('INSERT INTO appointment_reminders')) return [{ insertId: 80 }];
      if (sql.startsWith('INSERT INTO events')) return [{ insertId: 201 }];
      return [{ affectedRows: 1 }];
    }
  };
  db.getConnection = async () => connection;
  try {
    const result = await appointments.rescheduleAppointment(
      21, { id: 3, name: 'Doctor A' },
      { appointmentAt: '2099-11-23T10:00', instructions: 'Bring records' }
    );
    assert.equal(result.appointmentId, 21);
    assert.ok(calls.some(([sql]) => sql.startsWith("UPDATE appointment_reminders SET status = 'CANCELLED'")));
    assert.deepEqual(
      calls.find(([sql]) => sql.startsWith('INSERT INTO appointment_reminders'))[1],
      [21, 2, '2099-11-22 04:30:00.000']
    );
    await appointments.cancelAppointment(21, { id: 3, name: 'Doctor A' });
    assert.ok(calls.some(([sql]) => sql.startsWith("UPDATE appointments SET status = 'CANCELLED'")));
    assert.ok(calls.filter(([sql]) => sql.startsWith("UPDATE appointment_reminders SET status = 'CANCELLED'")).length >= 2);
  } finally {
    db.getConnection = originalGetConnection;
  }
});

test('email delivery failure keeps the in-app reminder and records the failure outcome', async () => {
  const originalGetConnection = db.getConnection;
  const originalExecute = db.execute;
  let reminderStatus = 'PENDING';
  let emailStatus;
  let inAppInserts = 0;
  let resultEvents = 0;
  sentEmails = [];
  emailFailure = Object.assign(new Error('SMTP unavailable'), { code: 'ECONNREFUSED' });
  const reminder = {
    id: 6, appointment_id: 10, schedule_version: 1, reminder_version: 1,
    appointment_status: 'SCHEDULED', appointment_at: '2099-11-20 04:30:00.000',
    patient_id: 7, doctor_staff_id: 3, instructions: null,
    patient_name: 'Patient A', email: 'patient@test.invalid', doctor_name: 'Doctor A'
  };
  db.getConnection = async () => ({
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params) {
      if (sql.startsWith('SELECT r.id, r.appointment_id')) {
        return reminderStatus === 'PENDING' ? [[reminder]] : [[]];
      }
      if (sql.startsWith('INSERT INTO events')) {
        if (params[0] === 'APPOINTMENT_REMINDER_FAILED') resultEvents += 1;
        return [{ insertId: 301 + resultEvents }];
      }
      if (sql.startsWith('INSERT IGNORE INTO patient_notifications')) {
        inAppInserts += 1;
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith("UPDATE appointment_reminders SET status = 'SENDING'")) {
        reminderStatus = 'SENDING';
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith("UPDATE appointment_reminders SET status = 'SENT'")) {
        reminderStatus = 'SENT';
        emailStatus = 'FAILED';
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE appointment_reminders SET result_event_id = ?')) {
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected failure-path query: ${sql}`);
    }
  });
  db.execute = async sql => {
    if (sql.startsWith('SELECT r.id FROM appointment_reminders')) return [[{ id: 6 }]];
    throw new Error(`Unexpected failure-path query: ${sql}`);
  };
  try {
    assert.equal(await appointments.monitorAppointmentReminders(), 1);
    assert.equal(reminderStatus, 'SENT');
    assert.equal(emailStatus, 'FAILED');
    assert.equal(inAppInserts, 1);
    assert.equal(sentEmails.length, 1);
    assert.equal(resultEvents, 1);
  } finally {
    db.getConnection = originalGetConnection;
    db.execute = originalExecute;
    emailFailure = null;
  }
});

test('appointment ownership filters bind patient ID and exclude cancelled or past appointments', async () => {
  const originalExecute = db.execute;
  let query;
  db.execute = async (sql, params) => {
    query = [sql, params];
    return [[]];
  };
  try {
    assert.deepEqual(await appointments.listForPatient(77), []);
    assert.equal(query[1][1], 77);
    assert.match(query[0], /a\.patient_id = \?/);
    assert.match(query[0], /a\.appointment_at >= UTC_TIMESTAMP/);
    assert.match(query[0], /a\.status IN \('PENDING', 'SCHEDULED', 'RESCHEDULED'\)/);
  } finally {
    db.execute = originalExecute;
  }
});

test.after(() => {
  emailService.sendNotificationEmail = originalSendEmail;
  for (const [name, value] of Object.entries(originalSmtpValues)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
