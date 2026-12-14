/* Cross-role end-to-end audit for the isolated QA instance (port 3312 / hospital_event_engine_qa). */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRequire } = require('module');

const PROJECT = path.join(__dirname, '..');
const projectRequire = createRequire(path.join(PROJECT, 'package.json'));
projectRequire('dotenv').config({ path: path.join(PROJECT, '.env') });
const mysql = require(projectRequire.resolve('mysql2/promise'));

const BASE = 'http://127.0.0.1:3312';
const QA_DATABASE = 'hospital_event_engine_qa';
const MAIL_FILE = path.join(os.tmpdir(), 'qa-mail.jsonl');
const SUFFIX = Date.now().toString(36);
const results = [];
const timings = {};
const state = {};

function expect(condition, message) {
  if (!condition) throw new Error(message);
}
function equal(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
async function step(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, status: 'PASS', detail: detail === undefined ? '' : String(detail) });
    console.log(`PASS  ${name}${detail ? `  [${detail}]` : ''}`);
  } catch (error) {
    results.push({ name, status: 'FAIL', detail: error.message });
    console.log(`FAIL  ${name}  -> ${error.message}`);
  }
}

async function api(method, url, token, body) {
  const started = Date.now();
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(BASE + url, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, data, ms: Date.now() - started };
}

async function login(pathname, payload) {
  const result = await api('POST', pathname, null, payload);
  expect(result.status === 200 && result.data && result.data.token, `login ${pathname} failed: ${result.status} ${JSON.stringify(result.data)}`);
  return result.data;
}

async function waitFor(fn, label, timeout = 25000, interval = 500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  throw new Error(`Timed out: ${label}`);
}

function istPlus(hours) {
  return new Date(Date.now() + hours * 3600000 + 5.5 * 3600000).toISOString().slice(0, 16);
}

function mailRecipients() {
  try {
    return fs.readFileSync(MAIL_FILE, 'utf8').split('\n').filter(Boolean).map(line => {
      try { return JSON.stringify(JSON.parse(line).to || ''); } catch { return ''; }
    }).join('\n');
  } catch {
    return '';
  }
}

async function main() {
  const pool = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: QA_DATABASE,
    timezone: 'Z',
    dateStrings: true,
    connectionLimit: 4
  });
  const q = async (sql, params = []) => {
    const [rows] = await pool.execute(sql, params);
    return rows;
  };

  try {
    /* ---------------------------------- boot & auth ---------------------------------- */
    await step('QA instance reachable and serving assets', async () => {
      const root = await api('GET', '/');
      equal(root.status, 200, 'GET /');
      const html = await fetch(`${BASE}/admin.html`);
      equal(html.status, 200, 'GET /admin.html');
    });

    const adminEmail = (process.env.ADMIN_EMAIL || 'admin@hospital.local').trim().toLowerCase();
    const adminPassword = process.env.ADMIN_PASSWORD || 'AdminPass123!';
    const logins = {};
    await step('All six staff roles sign in with correct redirects', async () => {
      const specs = [
        ['admin', { email: adminEmail, password: adminPassword }, '/admin.html'],
        ['doctor', { email: 'doctor@hospital.local', password: 'DoctorPass123!' }, '/doctor.html'],
        ['nurse', { email: 'nurse@hospital.local', password: 'NursePass123!' }, '/nurse.html'],
        ['emergency', { email: 'emergency@hospital.local', password: 'EmergencyPass123!' }, '/emergency.html'],
        ['reception', { email: 'reception@hospital.local', password: 'ReceptionPass123!' }, '/receptionist.html'],
        ['bloodbank', { email: 'bloodbank@hospital.local', password: 'BloodPass123!' }, '/blood-bank.html']
      ];
      for (const [key, payload, redirect] of specs) {
        const data = await login('/api/auth/staff/login', payload);
        equal(data.redirect, redirect, `${key} redirect`);
        logins[key] = data;
      }
      return '6 roles';
    });
    const admin = logins.admin;
    let doctor = logins.doctor;
    let nurse = logins.nurse;
    const emergency = logins.emergency;
    const reception = logins.reception;
    const bloodbank = logins.bloodbank;

    await step('Wrong credentials and missing fields are rejected', async () => {
      const wrong = await api('POST', '/api/auth/staff/login', null, { email: 'doctor@hospital.local', password: 'wrong-password' });
      equal(wrong.status, 401, 'wrong password');
      const missing = await api('POST', '/api/auth/staff/login', null, { email: 'doctor@hospital.local' });
      equal(missing.status, 400, 'missing password');
    });

    /* ---------------------------------- A. staff accounts ---------------------------------- */
    let newStaffId;
    const newStaffEmail = `qa.staff.${SUFFIX}@example.test`;

    await step('Admin rejects invalid staff payload', async () => {
      const badEmail = await api('POST', '/api/admin/staff', admin.token, { name: 'QA Staff', email: 'not-an-email', role: 'NURSE' });
      equal(badEmail.status, 400, 'invalid email');
      const badRole = await api('POST', '/api/admin/staff', admin.token, { name: 'QA Staff', email: newStaffEmail, role: 'WIZARD' });
      equal(badRole.status, 400, 'invalid role');
    });

    await step('Admin creates staff; password is generated server-side, hashed, emailed, never returned', async () => {
      const created = await api('POST', '/api/admin/staff', admin.token, { name: 'QA Night Nurse', email: newStaffEmail, role: 'NURSE' });
      equal(created.status, 201, 'create staff');
      const payload = created.data;
      expect(payload.staff && payload.staff.id, 'staff id returned');
      newStaffId = payload.staff.id;
      equal(payload.emailDelivery.status, 'QUEUED', 'credential email accepted');
      expect(!JSON.stringify(payload.staff).includes('password'), 'staff object has no password');
      const [row] = await q('SELECT role, active, password_hash, temporary_password_email_status, created_by_staff_id FROM staff WHERE id = ?', [newStaffId]);
      expect(row, 'staff row exists');
      equal(row.role, 'NURSE', 'role');
      equal(row.active, 1, 'active');
      expect(/^\$2[aby]\$12\$/.test(row.password_hash), 'bcrypt cost 12 hash');
      const delivered = await waitFor(async () => {
        const [statusRow] = await q('SELECT temporary_password_email_status AS status FROM staff WHERE id = ?', [newStaffId]);
        return statusRow && ['SENT', 'FAILED'].includes(statusRow.status) ? statusRow : null;
      }, 'staff credential email reached a terminal delivery status', 15000);
      equal(delivered.status, 'SENT', 'email status in DB');
      equal(Number(row.created_by_staff_id), admin.user.id, 'created_by audit');
      await waitFor(() => mailRecipients().includes(newStaffEmail) || null, 'credential email delivered to SMTP sink', 15000);
      const audit = await q("SELECT COUNT(*) AS total FROM admin_audit_logs WHERE action = 'STAFF_CREATED' AND target_staff_id = ?", [newStaffId]);
      expect(Number(audit[0].total) >= 1, 'STAFF_CREATED audit row');
      return '201, bcrypt cost 12, email queued then SENT';
    });

    await step('Duplicate staff email is rejected with 409 and stored once', async () => {
      const duplicate = await api('POST', '/api/admin/staff', admin.token, { name: 'QA Duplicate', email: newStaffEmail, role: 'NURSE' });
      equal(duplicate.status, 409, 'duplicate email');
      const count = await q('SELECT COUNT(*) AS total FROM staff WHERE email = ?', [newStaffEmail]);
      equal(Number(count[0].total), 1, 'only one staff row');
    });

    await step('Deactivation invalidates existing session; reactivation restores login', async () => {
      const nurseId = nurse.user.id;
      const fresh = await login('/api/auth/staff/login', { email: 'nurse@hospital.local', password: 'NursePass123!' });
      const off = await api('PATCH', `/api/admin/staff/${nurseId}/active`, admin.token, { active: false });
      equal(off.status, 200, 'deactivate');
      const used = await api('GET', '/api/nurse/patients', fresh.token);
      equal(used.status, 401, 'existing token rejected');
      const blocked = await api('POST', '/api/auth/staff/login', null, { email: 'nurse@hospital.local', password: 'NursePass123!' });
      equal(blocked.status, 401, 'login blocked while inactive');
      const on = await api('PATCH', `/api/admin/staff/${nurseId}/active`, admin.token, { active: true });
      equal(on.status, 200, 'reactivate');
      nurse = await login('/api/auth/staff/login', { email: 'nurse@hospital.local', password: 'NursePass123!' });
    });

    await step('Admin cannot deactivate own account', async () => {
      const denied = await api('PATCH', `/api/admin/staff/${admin.user.id}/active`, admin.token, { active: false });
      equal(denied.status, 400, 'self deactivate');
    });

    await step('Role change is persisted and reversible', async () => {
      const toDoctor = await api('PATCH', `/api/admin/staff/${newStaffId}/role`, admin.token, { role: 'DOCTOR' });
      equal(toDoctor.status, 200, 'role change');
      const [row] = await q('SELECT role FROM staff WHERE id = ?', [newStaffId]);
      equal(row.role, 'DOCTOR', 'role in DB');
      const back = await api('PATCH', `/api/admin/staff/${newStaffId}/role`, admin.token, { role: 'NURSE' });
      equal(back.status, 200, 'role restored');
    });

    await step('Staff without ADMIN role cannot create staff', async () => {
      const denied = await api('POST', '/api/admin/staff', reception.token, { name: 'X', email: `x.${SUFFIX}@example.test`, role: 'NURSE' });
      equal(denied.status, 403, 'receptionist denied');
    });

    await step('Admin endpoints (summary, health, analytics, audit, events, staff search) respond', async () => {
      for (const endpoint of ['/api/admin/summary', '/api/admin/system-health', '/api/admin/analytics', '/api/admin/audit?limit=5', '/api/admin/events?limit=5', `/api/admin/staff?search=${encodeURIComponent(newStaffEmail)}&page=1`]) {
        const response = await api('GET', endpoint, admin.token);
        equal(response.status, 200, endpoint);
      }
    });

    /* ------------------------------- event lifecycle helpers ------------------------------- */
    await step('Admin retry endpoint guards processed and unknown events, retries failed ones', async () => {
      const missing = await api('POST', '/api/admin/events/99999999/retry', admin.token, {});
      equal(missing.status, 404, 'unknown event');
      const [processed] = await q("SELECT id FROM events WHERE processing_status = 'PROCESSED' ORDER BY id DESC LIMIT 1");
      const processedRetry = await api('POST', `/api/admin/events/${processed.id}/retry`, admin.token, {});
      equal(processedRetry.status, 409, 'processed event cannot retry');
      const inserted = await q(
        `INSERT INTO events (event_type, summary, priority, status, processing_status, processing_attempts,
           created_by_type, created_by_id, processing_error, created_at)
         VALUES ('GENERAL', ?, 'NORMAL', 'PENDING', 'FAILED', 1, 'STAFF', ?, 'QA injected processing failure', UTC_TIMESTAMP(3))`,
        [`QA retry probe ${SUFFIX}`, admin.user.id]
      );
      const retry = await api('POST', `/api/admin/events/${inserted.insertId}/retry`, admin.token, {});
      equal(retry.status, 200, 'failed PENDING event retried');
      await waitFor(async () => {
        const [row] = await q('SELECT processing_status, status FROM events WHERE id = ?', [inserted.insertId]);
        return row.processing_status === 'PROCESSED' && row.status === 'OPEN' ? row : null;
      }, 'retried event processed', 15000);
    });

    /* ---------------------------------- B. reception ---------------------------------- */
    await step('Reception lists doctors and beds', async () => {
      const doctors = await api('GET', '/api/receptionist/doctors', reception.token);
      equal(doctors.status, 200, 'doctors');
      expect(Array.isArray(doctors.data.doctors) && doctors.data.doctors.length >= 1, 'doctor list');
      state.doctorId = doctors.data.doctors[0].id;
      const beds = await api('GET', '/api/receptionist/beds', reception.token);
      equal(beds.status, 200, 'beds');
      expect(Array.isArray(beds.data.beds) && beds.data.beds.length >= 2, 'bed list');
    });

    await step('Admin provisions clearly labelled QA beds', async () => {
      const ward = `QA Audit Ward ${SUFFIX}`;
      const roomNumber = 'QA-ROOM';
      state.qaWard = ward;
      state.qaRoom = roomNumber;
      const wardResult = await api('POST', '/api/resources/wards', admin.token, {
        name: ward, wardType: 'GENERAL'
      });
      equal(wardResult.status, 201, `create ward: ${JSON.stringify(wardResult.data)}`);
      const roomResult = await api('POST', '/api/resources/rooms', admin.token, {
        wardId: wardResult.data.wardId, roomNumber, roomType: 'GENERAL'
      });
      equal(roomResult.status, 201, `create room: ${JSON.stringify(roomResult.data)}`);
      for (const letter of ['A', 'B']) {
        const response = await api('POST', '/api/resources/beds', admin.token, {
          bedNumber: `QA-${SUFFIX}-${letter}`, roomId: roomResult.data.roomId, bedType: 'GENERAL'
        });
        equal(response.status, 201, `create bed ${letter}`);
      }
      const assignment = await api('POST', '/api/admin/nurse-assignments', admin.token, {
        nurseStaffId: nurse.user.id, ward, roomNumber, scope: 'ROOM', notes: 'QA regression nurse scope'
      });
      equal(assignment.status, 201, `assign nurse to room: ${JSON.stringify(assignment.data)}`);
      state.qaNurseAssignmentId = assignment.data.assignmentId;
      const beds = await api('GET', '/api/receptionist/beds', reception.token);
      const available = beds.data.beds.filter(b => b.status === 'AVAILABLE' && !b.patient_id && b.ward === ward);
      expect(available.length >= 2, `two assignable beds (${available.length})`);
    });

    let patient;
    const patientEmail = `qa.patient.${SUFFIX}@example.test`;
    const registrationPayload = () => ({
      name: `QA Patient ${SUFFIX}`,
      email: patientEmail,
      mobileNumber: '9876543210',
      address: "12 O'Brien Test Lane, Bengaluru",
      dateOfBirth: '1990-05-17',
      gender: 'FEMALE',
      bloodGroup: 'A_POSITIVE',
      emergencyContact: '9876500000',
      doctorId: state.doctorId
    });

    await step('Reception registers a patient with unique ID and queued credential email', async () => {
      const started = Date.now();
      const created = await api('POST', '/api/receptionist/patients', reception.token, registrationPayload());
      timings.registrationMs = Date.now() - started;
      equal(created.status, 201, 'register patient');
      patient = created.data.patient;
      expect(patient && patient.id && patient.patientCode, 'patient id/code');
      expect(/^HEM\d{6}$/.test(patient.patientCode), `patient code format: ${patient.patientCode}`);
      expect(!JSON.stringify(patient).includes('password'), 'no password returned');
      const [row] = await q('SELECT patient_code, email, password_hash FROM patients WHERE id = ?', [patient.id]);
      expect(/^\$2[aby]\$12\$/.test(row.password_hash), 'patient bcrypt hash');
      equal(row.email, patientEmail, 'email stored');
      const sent = await waitFor(async () => {
        const [status] = await q('SELECT temporary_password_email_status FROM patients WHERE id = ?', [patient.id]);
        return status.temporary_password_email_status === 'SENT' ? status : null;
      }, 'patient credential email status SENT', 15000);
      equal(sent.temporary_password_email_status, 'SENT', 'credential email sent');
      await waitFor(() => mailRecipients().includes(patientEmail) || null, 'patient credential email in SMTP sink', 15000);
      return `id ${patient.patientCode}, ${timings.registrationMs} ms`;
    });

    await step('Duplicate patient registration is blocked and stored once', async () => {
      const duplicate = await api('POST', '/api/receptionist/patients', reception.token, registrationPayload());
      equal(duplicate.status, 409, 'duplicate email');
      const rows = await q('SELECT COUNT(*) AS total FROM patients WHERE email = ?', [patientEmail]);
      equal(Number(rows[0].total), 1, 'single patient row');
    });

    await step('Concurrent registrations produce unique sequential patient IDs', async () => {
      const started = Date.now();
      const responses = await Promise.all(Array.from({ length: 4 }, (_, index) => api('POST', '/api/receptionist/patients', reception.token, {
        name: `QA Concurrent ${index} ${SUFFIX}`,
        email: `qa.concurrent.${index}.${SUFFIX}@example.test`,
        mobileNumber: `98765${String(index).padStart(5, '0')}`,
        address: 'Concurrency Lane, Bengaluru',
        dateOfBirth: '1991-01-01',
        gender: 'MALE',
        doctorId: state.doctorId
      })));
      timings.concurrentRegistrationMs = Date.now() - started;
      equal(responses.filter(r => r.status === 201).length, 4, 'all registered');
      const codes = responses.map(r => r.data.patient.patientCode);
      equal(new Set(codes).size, 4, 'unique patient codes');
      state.extraPatients = responses.map(r => r.data.patient);
      const dbCodes = await q('SELECT COUNT(*) AS total FROM patients WHERE patient_code IN (?, ?, ?, ?)', codes);
      equal(Number(dbCodes[0].total), 4, 'codes persisted');
      return `${timings.concurrentRegistrationMs} ms for 4`;
    });

    await step('Concurrent duplicate email yields exactly one success', async () => {
      const email = `qa.race.${SUFFIX}@example.test`;
      const payload = { ...registrationPayload(), email, name: `QA Race ${SUFFIX}` };
      const responses = await Promise.all([
        api('POST', '/api/receptionist/patients', reception.token, payload),
        api('POST', '/api/receptionist/patients', reception.token, payload)
      ]);
      const statuses = responses.map(r => r.status).sort();
      equal(statuses[0], 201, 'one success');
      equal(statuses[1], 409, 'one conflict');
      const rows = await q('SELECT COUNT(*) AS total FROM patients WHERE email = ?', [email]);
      equal(Number(rows[0].total), 1, 'single row');
    });

    await step('Patient record is searchable, updatable, and changes are reflected', async () => {
      const list = await api('GET', '/api/receptionist/patients', reception.token);
      equal(list.status, 200, 'list');
      const found = list.data.patients.find(p => p.id === patient.id);
      expect(found, 'registered patient present');
      equal(found.name, `QA Patient ${SUFFIX}`, 'list name');
      const update = await api('PATCH', `/api/receptionist/patients/${patient.id}`, reception.token, {
        ...registrationPayload(), mobileNumber: '9812345678', address: '99 Updated Street, Bengaluru'
      });
      equal(update.status, 200, 'update demographics');
      const [row] = await q('SELECT mobile_number, address FROM patients WHERE id = ?', [patient.id]);
      equal(row.mobile_number, '9812345678', 'mobile updated');
      equal(row.address, '99 Updated Street, Bengaluru', 'address updated');
      const again = await api('GET', '/api/receptionist/patients', reception.token);
      equal(again.data.patients.find(p => p.id === patient.id).mobile_number, '9812345678', 'list reflects update');
    });

    await step('Reception assigns a bed and patient/ward state stays consistent', async () => {
      const beds = await api('GET', '/api/receptionist/beds', reception.token);
      const free = beds.data.beds.find(b => b.status === 'AVAILABLE' && !b.patient_id && b.ward === state.qaWard);
      expect(free, 'available bed');
      state.bed = free;
      const assigned = await api('POST', '/api/receptionist/allocations', reception.token, {
        patientId: patient.id, careType: 'INPATIENT', doctorId: state.doctorId, bedId: free.id, notes: 'QA assignment'
      });
      equal(assigned.status, 201, 'assign bed');
      equal(assigned.data.careType, 'INPATIENT', 'care type');
      equal(Number(assigned.data.responsibleNurseId), nurse.user.id, 'responsible nurse scoped');
      const [row] = await q('SELECT ward_name, bed_name FROM patients WHERE id = ?', [patient.id]);
      equal(row.ward_name, free.ward, 'patient ward');
      equal(row.bed_name, free.bed_number, 'patient bed');
      const refreshed = await api('GET', '/api/receptionist/beds', reception.token);
      const bed = refreshed.data.beds.find(b => b.id === free.id);
      equal(bed.status, 'OCCUPIED', 'bed occupied');
      equal(Number(bed.patient_id), patient.id, 'bed points to patient');
      const forbidden = await api('PATCH', `/api/receptionist/patients/${patient.id}/assignments`, reception.token, { ward: 'X', bed: 'Y' });
      equal(forbidden.status, 400, 'ward/bed shortcut rejected');
    });

    await step('Two simultaneous bed assignments cannot double-book a bed', async () => {
      const beds = await api('GET', '/api/receptionist/beds', reception.token);
      const free = beds.data.beds.find(b => b.status === 'AVAILABLE' && !b.patient_id && b.ward === state.qaWard);
      expect(free, 'second free bed');
      const [a, b] = state.extraPatients;
      const responses = await Promise.all([
        api('POST', '/api/receptionist/allocations', reception.token, { patientId: a.id, careType: 'INPATIENT', doctorId: state.doctorId, bedId: free.id, notes: 'race A' }),
        api('POST', '/api/receptionist/allocations', reception.token, { patientId: b.id, careType: 'INPATIENT', doctorId: state.doctorId, bedId: free.id, notes: 'race B' })
      ]);
      const statuses = responses.map(r => r.status).sort();
      equal(statuses[0], 201, 'one assignment');
      expect([400, 409].includes(statuses[1]), `other rejected (${statuses[1]})`);
      const active = await q('SELECT COUNT(*) AS total FROM bed_assignments WHERE bed_id = ? AND cleared_at IS NULL', [free.id]);
      equal(Number(active[0].total), 1, 'single active assignment');
      state.raceBed = free;
      state.racePatientId = responses.find(r => r.status === 201).data.patientId;
    });

    /* ---------------------------------- C. doctor ---------------------------------- */
    await step('Doctor sees only assigned patients and records a consultation + follow-up', async () => {
      const list = await api('GET', '/api/doctor/patients', doctor.token);
      equal(list.status, 200, 'doctor patients');
      const assigned = list.data.patients.find(p => p.id === patient.id);
      expect(assigned, 'assigned patient visible');
      const future = istPlus(48);
      const consultation = await api('POST', `/api/doctor/patients/${patient.id}/consultations`, doctor.token, {
        notes: `QA consultation ${SUFFIX}`, observations: 'Stable', diagnosis: 'Observation', treatmentInstructions: 'Hydration',
        followUpRequired: true, appointmentAt: future, instructions: 'Review blood results'
      });
      equal(consultation.status, 201, 'consultation');
      state.appointmentId = consultation.data.appointmentId;
      expect(state.appointmentId, 'follow-up appointment created');
      const history = await api('GET', `/api/doctor/patients/${patient.id}/consultations`, doctor.token);
      equal(history.status, 200, 'consultation history');
      expect(history.data.consultations.some(c => c.notes.includes(SUFFIX)), 'consultation persisted');
      const [appointment] = await q('SELECT appointment_at, doctor_staff_id, status FROM appointments WHERE id = ?', [state.appointmentId]);
      equal(appointment.status, 'SCHEDULED', 'appointment scheduled');
      const expectedUtc = new Date(new Date(`${future}:00Z`).getTime() - 5.5 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
      expect(String(appointment.appointment_at).startsWith(expectedUtc), `IST to UTC conversion ${appointment.appointment_at} vs ${expectedUtc}`);
    });

    await step('Doctor scoping blocks unassigned patients', async () => {
      const seeded = (await q("SELECT id FROM patients WHERE patient_code = 'PAT-1001'"))[0];
      if (!seeded) return 'no unassigned seed patient';
      const denied = await api('POST', `/api/doctor/patients/${seeded.id}/consultations`, doctor.token, { notes: 'Should fail' });
      expect([400, 404].includes(denied.status), `unassigned consultation ${denied.status}`);
    });

    await step('Appointment reschedule and cancellation update status', async () => {
      const rescheduled = await api('PATCH', `/api/doctor/appointments/${state.appointmentId}`, doctor.token, {
        appointmentAt: istPlus(72), instructions: 'Rescheduled review'
      });
      equal(rescheduled.status, 200, 'reschedule');
      const [row] = await q('SELECT status, reminder_version FROM appointments WHERE id = ?', [state.appointmentId]);
      equal(row.status, 'RESCHEDULED', 'status');
      expect(Number(row.reminder_version) >= 2, 'reminder version incremented');
      const extra = await api('POST', `/api/doctor/patients/${patient.id}/appointments`, doctor.token, { appointmentAt: istPlus(96), instructions: 'Second follow-up' });
      equal(extra.status, 201, 'second appointment');
      const cancel = await api('POST', `/api/doctor/appointments/${extra.data.appointmentId}/cancel`, doctor.token, {});
      equal(cancel.status, 200, 'cancel');
      const [cancelled] = await q('SELECT status FROM appointments WHERE id = ?', [extra.data.appointmentId]);
      equal(cancelled.status, 'CANCELLED', 'cancelled status');
    });

    await step('Near-term appointment triggers the reminder pipeline', async () => {
      const near = await api('POST', `/api/doctor/patients/${patient.id}/appointments`, doctor.token, { appointmentAt: istPlus(2), instructions: 'Near-term reminder test' });
      equal(near.status, 201, 'near-term appointment');
      const [reminder] = await waitFor(async () => {
        const rows = await q('SELECT id, status FROM appointment_reminders WHERE appointment_id = ?', [near.data.appointmentId]);
        return rows.length && ['SENT', 'FAILED', 'CANCELLED'].includes(rows[0].status) ? rows : null;
      }, 'reminder processed', 25000);
      expect(['SENT', 'FAILED'].includes(reminder.status), `reminder terminal status ${reminder.status}`);
    });

    let bloodTestId;
    await step('Doctor requests a blood test and sees it in the queue', async () => {
      const created = await api('POST', `/api/doctor/patients/${patient.id}/blood-tests`, doctor.token, { testName: `QA CBC ${SUFFIX}` });
      equal(created.status, 201, 'request test');
      bloodTestId = created.data.testId;
      const queue = await api('GET', '/api/doctor/blood-tests', doctor.token);
      equal(queue.status, 200, 'doctor test queue');
      expect(queue.data.tests.some(t => t.id === bloodTestId), 'test visible to doctor');
    });

    let bloodRequest;
    let bloodRequest2;
    await step('Doctor creates blood requests with validation', async () => {
      const invalid = await api('POST', `/api/doctor/patients/${patient.id}/blood-requests`, doctor.token, {
        bloodGroup: 'Z_POSITIVE', componentType: 'WHOLE_BLOOD', quantity: 1, reason: 'QA'
      });
      equal(invalid.status, 400, 'invalid group');
      const created = await api('POST', `/api/doctor/patients/${patient.id}/blood-requests`, doctor.token, {
        bloodGroup: 'A_POSITIVE', componentType: 'WHOLE_BLOOD', quantity: 2, urgency: 'URGENT', reason: `QA request ${SUFFIX}`
      });
      equal(created.status, 201, 'create request');
      bloodRequest = created.data;
      equal(bloodRequest.status, 'AWAITING_COLLECTION', 'initial status');
      const second = await api('POST', `/api/doctor/patients/${patient.id}/blood-requests`, doctor.token, {
        bloodGroup: 'A_POSITIVE', componentType: 'PACKED_RED_BLOOD_CELLS', quantity: 1, urgency: 'ROUTINE', reason: `QA rejection path ${SUFFIX}`
      });
      equal(second.status, 201, 'second request');
      bloodRequest2 = second.data;
      const list = await api('GET', '/api/doctor/blood-requests', doctor.token);
      equal(list.status, 200, 'doctor blood requests');
      expect(list.data.requests.some(r => r.id === bloodRequest.requestId), 'request visible to doctor');
    });

    /* ---------------------------------- D. nurse workflows ---------------------------------- */
    await step('Nurse sees patient, blood test, and blood request tasks', async () => {
      const patients = await api('GET', '/api/nurse/patients', nurse.token);
      equal(patients.status, 200, 'nurse patients');
      expect(patients.data.patients.some(p => p.id === patient.id), 'patient visible');
      const tests = await api('GET', '/api/nurse/blood-tests', nurse.token);
      equal(tests.status, 200, 'test queue');
      const test = tests.data.tests.find(t => t.id === bloodTestId);
      expect(test, 'test visible to nurse');
      equal(test.status, 'REQUESTED', 'test initial status');
      const requests = await api('GET', '/api/nurse/blood-requests', nurse.token);
      equal(requests.status, 200, 'blood request queue');
      expect(requests.data.requests.some(r => r.id === bloodRequest.requestId), 'request visible');
    });

    await step('Nurse completes blood test lifecycle and rejects invalid transitions', async () => {
      const first = await api('PATCH', `/api/nurse/blood-tests/${bloodTestId}`, nurse.token, { status: 'SAMPLE_COLLECTED' });
      equal(first.status, 200, 'collect');
      const skip = await api('PATCH', `/api/nurse/blood-tests/${bloodTestId}`, nurse.token, { status: 'RESULT_AVAILABLE', result: 'x' });
      expect([400, 404].includes(skip.status), `skip rejected (${skip.status})`);
      const processing = await api('PATCH', `/api/nurse/blood-tests/${bloodTestId}`, nurse.token, { status: 'PROCESSING' });
      equal(processing.status, 200, 'processing');
      const resulted = await api('PATCH', `/api/nurse/blood-tests/${bloodTestId}`, nurse.token, { status: 'RESULT_AVAILABLE', result: 'Hemoglobin 12.4 g/dL' });
      equal(resulted.status, 200, 'result');
      const [row] = await q('SELECT status, result_text FROM blood_tests WHERE id = ?', [bloodTestId]);
      equal(row.status, 'RESULT_AVAILABLE', 'final status');
      expect(row.result_text.includes('12.4'), 'result stored');
    });

    await step('Nurse sample collection and dispatch follow the state machine', async () => {
      const start = await api('POST', `/api/nurse/blood-requests/${bloodRequest.requestId}/start-collection`, nurse.token, { notes: 'QA start' });
      equal(start.status, 200, 'start collection');
      const again = await api('POST', `/api/nurse/blood-requests/${bloodRequest.requestId}/start-collection`, nurse.token, {});
      equal(again.status, 400, 'double start rejected');
      const collect = await api('POST', `/api/nurse/blood-requests/${bloodRequest.requestId}/collect`, nurse.token, { notes: 'QA collected' });
      equal(collect.status, 200, 'collect');
      state.sampleBarcode = collect.data.sampleBarcode;
      expect(state.sampleBarcode, 'barcode');
      const prematureReceipt = await api('POST', `/api/blood-bank/requests/${bloodRequest.requestId}/receive`, bloodbank.token, { accepted: true });
      equal(prematureReceipt.status, 400, 'receipt before nurse dispatch rejected');
      const [stillCollected] = await q('SELECT status FROM blood_requests WHERE id = ?', [bloodRequest.requestId]);
      equal(stillCollected.status, 'SAMPLE_COLLECTED', 'status unchanged by rejected receipt');
      const [prematureEvent] = await q("SELECT id FROM events WHERE event_type = 'BLOOD_SAMPLE_RECEIVED' AND related_entity_id = ?", [bloodRequest.requestId]);
      expect(!prematureEvent, 'no receipt event emitted before dispatch');
      const dispatch = await api('POST', `/api/nurse/blood-requests/${bloodRequest.requestId}/dispatch`, nurse.token, {});
      equal(dispatch.status, 200, 'dispatch');
      const repeat = await api('POST', `/api/nurse/blood-requests/${bloodRequest.requestId}/dispatch`, nurse.token, {});
      expect([400, 404].includes(repeat.status), `double dispatch ${repeat.status}`);
      const startTransit = await api('POST', `/api/nurse/blood-requests/${bloodRequest.requestId}/start-collection`, nurse.token, {});
      equal(startTransit.status, 400, 'start in transit rejected');
    });

    await step('Nurse bed lifecycle: vacate, cleaning, available', async () => {
      const bedId = state.raceBed.id;
      const history = await api('GET', `/api/nurse/patients/${state.racePatientId}/bed-history`, nurse.token);
      equal(history.status, 200, 'bed history while admitted');
      expect(history.data.history.assignments.length >= 1, 'assignment history');
      const vacate = await api('POST', `/api/nurse/beds/${bedId}/vacate`, nurse.token, { discharge: true, notes: 'QA discharge' });
      equal(vacate.status, 200, 'vacate');
      let beds = await api('GET', '/api/nurse/beds', nurse.token);
      equal(beds.data.beds.find(b => b.id === bedId).status, 'DISCHARGE_PENDING', 'discharge pending');
      const cleaning = await api('POST', `/api/nurse/beds/${bedId}/cleaning`, nurse.token, { notes: 'cleaning' });
      equal(cleaning.status, 200, 'cleaning after vacate');
      beds = await api('GET', '/api/nurse/beds', nurse.token);
      equal(beds.data.beds.find(b => b.id === bedId).status, 'CLEANING_REQUIRED', 'cleaning required');
      const available = await api('POST', `/api/nurse/beds/${bedId}/available`, nurse.token, { notes: 'cleared' });
      equal(available.status, 200, 'mark available');
      beds = await api('GET', '/api/nurse/beds', nurse.token);
      equal(beds.data.beds.find(b => b.id === bedId).status, 'AVAILABLE', 'available');
      const [cleared] = await q('SELECT cleared_at FROM bed_assignments WHERE bed_id = ? ORDER BY id DESC LIMIT 1', [bedId]);
      expect(cleared.cleared_at, 'assignment cleared in DB');
      const blocked = await api('GET', `/api/nurse/patients/${state.racePatientId}/bed-history`, nurse.token);
      equal(blocked.status, 403, 'discharged patient leaves nurse scope');
      const invalid = await api('POST', `/api/nurse/beds/${bedId}/cleaning`, nurse.token, { notes: 'not vacating' });
      equal(invalid.status, 400, 'cleaning without vacate rejected');
    });

    /* ---------------------------------- E. blood bank ---------------------------------- */
    await step('Blood bank overview matches real inventory and request records', async () => {
      const overview = await api('GET', '/api/blood-bank/overview', bloodbank.token);
      equal(overview.status, 200, 'overview endpoint');
      const data = overview.data;
      expect(data.requests && data.inventory, 'overview shape');
      expect(Array.isArray(data.byBloodGroup) && data.byBloodGroup.length === 8, 'all eight blood groups');
      expect(Array.isArray(data.recentActivity), 'recent activity list');

      const [dbAvailable] = await q(
        "SELECT COUNT(*) AS available FROM blood_inventory_units WHERE status = 'AVAILABLE' AND expiry_date > UTC_TIMESTAMP()"
      );
      equal(Number(data.inventory.totals.available), Number(dbAvailable.available), 'available units match DB');
      const [dbRequests] = await q('SELECT COUNT(*) AS total FROM blood_requests');
      equal(Number(data.requests.total), Number(dbRequests.total), 'request total matches DB');

      const groupRows = await q(
        `SELECT blood_group, COUNT(*) AS available FROM blood_inventory_units
         WHERE status = 'AVAILABLE' AND expiry_date > UTC_TIMESTAMP() GROUP BY blood_group`
      );
      for (const group of data.byBloodGroup) {
        const dbGroup = groupRows.find(row => row.blood_group === group.blood_group);
        equal(Number(group.available), Number(dbGroup ? dbGroup.available : 0), `group ${group.blood_group} available matches DB`);
      }

      const paged = await api('GET', '/api/blood-bank/inventory?limit=2', bloodbank.token);
      equal(paged.status, 200, 'paged inventory');
      expect(paged.data.units.length <= 2, 'inventory respects limit');
    });

    await step('Blood bank lifecycle: receipt, testing, publish, doctor review', async () => {
      const queue = await api('GET', '/api/blood-bank/requests', bloodbank.token);
      equal(queue.status, 200, 'blood bank queue');
      const requestRow = queue.data.requests.find(r => r.id === bloodRequest.requestId);
      expect(requestRow, 'request visible');
      equal(requestRow.status, 'IN_TRANSIT', 'in transit');
      const early = await api('POST', `/api/blood-bank/requests/${bloodRequest.requestId}/start-test`, bloodbank.token, {});
      equal(early.status, 400, 'testing before receipt rejected');
      const received = await api('POST', `/api/blood-bank/requests/${bloodRequest.requestId}/receive`, bloodbank.token, { accepted: true });
      equal(received.status, 200, 'receive');
      equal(received.data.status, 'RECEIVED_BY_BLOOD_BANK', 'received status');
      const receivedAgain = await api('POST', `/api/blood-bank/requests/${bloodRequest.requestId}/receive`, bloodbank.token, { accepted: true });
      equal(receivedAgain.status, 400, 'duplicate receipt rejected');
      const started = await api('POST', `/api/blood-bank/requests/${bloodRequest.requestId}/start-test`, bloodbank.token, {});
      equal(started.status, 200, 'start test');
      const draft = await api('POST', `/api/blood-bank/requests/${bloodRequest.requestId}/draft-result`, bloodbank.token, {
        bloodGroupConfirmed: 'A_POSITIVE', rhFactorConfirmed: 'POSITIVE', crossmatchResult: 'COMPATIBLE',
        antibodyScreen: 'NEGATIVE', observations: 'Draft QA', recommendation: 'Transfuse'
      });
      equal(draft.status, 200, 'draft');
      const invalidPublish = await api('POST', `/api/blood-bank/requests/${bloodRequest.requestId}/publish-result`, bloodbank.token, {
        bloodGroupConfirmed: 'NOPE', rhFactorConfirmed: 'POSITIVE', crossmatchResult: 'COMPATIBLE', antibodyScreen: 'NEGATIVE', observations: 'x'
      });
      equal(invalidPublish.status, 400, 'invalid group publish');
      const published = await api('POST', `/api/blood-bank/requests/${bloodRequest.requestId}/publish-result`, bloodbank.token, {
        bloodGroupConfirmed: 'A_POSITIVE', rhFactorConfirmed: 'POSITIVE', crossmatchResult: 'COMPATIBLE',
        antibodyScreen: 'NEGATIVE', observations: 'Hemolysis absent; suitable for transfusion', recommendation: 'Transfuse 2 units'
      });
      equal(published.status, 200, 'publish');
      equal(published.data.status, 'RESULT_READY', 'result ready');
      const publishedAgain = await api('POST', `/api/blood-bank/requests/${bloodRequest.requestId}/publish-result`, bloodbank.token, {
        bloodGroupConfirmed: 'A_POSITIVE', rhFactorConfirmed: 'POSITIVE', crossmatchResult: 'COMPATIBLE',
        antibodyScreen: 'NEGATIVE', observations: 'Duplicate publication attempt', recommendation: 'Transfuse'
      });
      equal(publishedAgain.status, 400, 'duplicate result publication rejected');
      const review = await api('POST', `/api/doctor/blood-requests/${bloodRequest.requestId}/review`, doctor.token, { notes: 'QA doctor review' });
      equal(review.status, 200, 'doctor review');
      equal(review.data.status, 'REVIEWED_BY_DOCTOR', 'reviewed');
      const reviewAgain = await api('POST', `/api/doctor/blood-requests/${bloodRequest.requestId}/review`, doctor.token, {});
      equal(reviewAgain.status, 400, 'double review rejected');
      const [dbRow] = await q('SELECT status, blood_group_confirmed, crossmatch_result FROM blood_requests WHERE id = ?', [bloodRequest.requestId]);
      equal(dbRow.status, 'REVIEWED_BY_DOCTOR', 'DB status');
      equal(dbRow.blood_group_confirmed, 'A_POSITIVE', 'confirmed group stored');
    });

    await step('Rejected sample requires a reason and allows recollection', async () => {
      const start = await api('POST', `/api/nurse/blood-requests/${bloodRequest2.requestId}/start-collection`, nurse.token, {});
      equal(start.status, 200, 'start second');
      const collect = await api('POST', `/api/nurse/blood-requests/${bloodRequest2.requestId}/collect`, nurse.token, {});
      equal(collect.status, 200, 'collect second');
      const dispatch = await api('POST', `/api/nurse/blood-requests/${bloodRequest2.requestId}/dispatch`, nurse.token, {});
      equal(dispatch.status, 200, 'dispatch second');
      const shortReason = await api('POST', `/api/blood-bank/requests/${bloodRequest2.requestId}/receive`, bloodbank.token, { accepted: false, rejectionReason: 'bad' });
      equal(shortReason.status, 400, 'short rejection reason');
      const rejected = await api('POST', `/api/blood-bank/requests/${bloodRequest2.requestId}/receive`, bloodbank.token, { accepted: false, rejectionReason: 'Hemolyzed sample, recollection required' });
      equal(rejected.status, 200, 'reject');
      equal(rejected.data.status, 'REJECTED', 'rejected status');
      const [eventRow] = await q("SELECT id FROM events WHERE event_type = 'BLOOD_SAMPLE_REJECTED' AND related_entity_id = ? ORDER BY id DESC LIMIT 1", [bloodRequest2.requestId]);
      expect(eventRow, 'rejection event');
      const recollect = await api('POST', `/api/nurse/blood-requests/${bloodRequest2.requestId}/collect`, nurse.token, { notes: 'Recollected' });
      equal(recollect.status, 200, 'recollect after rejection');
      const redispatch = await api('POST', `/api/nurse/blood-requests/${bloodRequest2.requestId}/dispatch`, nurse.token, {});
      equal(redispatch.status, 200, 'redispatch');
      const received = await api('POST', `/api/blood-bank/requests/${bloodRequest2.requestId}/receive`, bloodbank.token, { accepted: true });
      equal(received.status, 200, 'receive recollected');
    });

    let inventoryUnit;
    let lowStockCombo;
    await step('Inventory add, duplicate code, storage move, reserve, release, issue', async () => {
      lowStockCombo = (await q(
        `SELECT g.blood_group, c.component_type, COALESCE(x.available, 0) AS available
         FROM (SELECT 'A_POSITIVE' AS blood_group UNION SELECT 'A_NEGATIVE' UNION SELECT 'B_POSITIVE' UNION SELECT 'B_NEGATIVE'
               UNION SELECT 'AB_POSITIVE' UNION SELECT 'AB_NEGATIVE' UNION SELECT 'O_POSITIVE' UNION SELECT 'O_NEGATIVE') g
         CROSS JOIN (SELECT 'WHOLE_BLOOD' AS component_type UNION SELECT 'PACKED_RED_BLOOD_CELLS'
                     UNION SELECT 'FRESH_FROZEN_PLASMA' UNION SELECT 'PLATELETS') c
         LEFT JOIN (SELECT blood_group, component_type, COUNT(*) AS available FROM blood_inventory_units
                    WHERE status = 'AVAILABLE' GROUP BY blood_group, component_type) x
           ON x.blood_group = g.blood_group AND x.component_type = c.component_type
         ORDER BY available ASC LIMIT 1`
      ))[0];
      const expiry = new Date(Date.now() + 10 * 86400000).toISOString();
      const created = await api('POST', '/api/blood-bank/inventory', bloodbank.token, {
        bloodGroup: 'A_POSITIVE', componentType: 'WHOLE_BLOOD', quantity: 1,
        collectionDate: new Date().toISOString().slice(0, 10), expiryDate: expiry, storageLocation: 'QA Fridge'
      });
      equal(created.status, 201, 'add unit');
      inventoryUnit = created.data;
      expect(inventoryUnit.unitId && inventoryUnit.unitCode, 'unit id/code');
      const duplicate = await api('POST', '/api/blood-bank/inventory', bloodbank.token, {
        bloodGroup: 'A_POSITIVE', componentType: 'WHOLE_BLOOD', quantity: 1, unitCode: inventoryUnit.unitCode,
        collectionDate: new Date().toISOString().slice(0, 10), expiryDate: expiry, storageLocation: 'QA Fridge'
      });
      expect([400, 409].includes(duplicate.status), `duplicate unit code ${duplicate.status}`);
      const moved = await api('PATCH', `/api/blood-bank/inventory/${inventoryUnit.unitId}`, bloodbank.token, { storageLocation: 'QA Fridge B', notes: 'QA move' });
      equal(moved.status, 200, 'move storage');
      const reserved = await api('POST', `/api/blood-bank/inventory/${inventoryUnit.unitId}/reserve`, bloodbank.token, { requestId: bloodRequest.requestId, notes: 'QA reserve' });
      equal(reserved.status, 200, 'reserve');
      const doubleReserve = await api('POST', `/api/blood-bank/inventory/${inventoryUnit.unitId}/reserve`, bloodbank.token, { requestId: bloodRequest.requestId });
      equal(doubleReserve.status, 400, 'double reserve');
      const released = await api('POST', `/api/blood-bank/inventory/${inventoryUnit.unitId}/release-reservation`, bloodbank.token, { notes: 'QA release' });
      equal(released.status, 200, 'release');
      const reservedAgain = await api('POST', `/api/blood-bank/inventory/${inventoryUnit.unitId}/reserve`, bloodbank.token, { requestId: bloodRequest.requestId });
      equal(reservedAgain.status, 200, 'reserve again');
      const issued = await api('POST', `/api/blood-bank/inventory/${inventoryUnit.unitId}/issue`, bloodbank.token, { patientId: patient.id, requestId: bloodRequest.requestId, notes: 'QA issue' });
      equal(issued.status, 200, 'issue');
      const [requestRow] = await q('SELECT status FROM blood_requests WHERE id = ?', [bloodRequest.requestId]);
      equal(requestRow.status, 'COMPLETED', 'request completed');
      const [unitRow] = await q('SELECT status, issued_to_patient_id FROM blood_inventory_units WHERE id = ?', [inventoryUnit.unitId]);
      equal(unitRow.status, 'ISSUED', 'unit issued');
      equal(Number(unitRow.issued_to_patient_id), patient.id, 'issued to patient');
      const transactions = await api('GET', `/api/blood-bank/inventory/transactions?unitId=${inventoryUnit.unitId}`, bloodbank.token);
      equal(transactions.status, 200, 'transactions');
      const types = new Set(transactions.data.transactions.map(t => t.transaction_type));
      for (const type of ['ADDED', 'STORAGE_UPDATED', 'RESERVED', 'RELEASED_RESERVATION', 'ISSUED']) expect(types.has(type), `transaction ${type}`);
      const issueAgain = await api('POST', `/api/blood-bank/inventory/${inventoryUnit.unitId}/issue`, bloodbank.token, { patientId: patient.id });
      equal(issueAgain.status, 400, 'double issue rejected');
      const missing = await api('POST', '/api/blood-bank/inventory/99999999/reserve', bloodbank.token, { requestId: bloodRequest.requestId });
      equal(missing.status, 404, 'unknown unit 404');
    });

    await step('Doctor cancellation releases reserved units and records the transition', async () => {
      const createdReq = await api('POST', `/api/doctor/patients/${patient.id}/blood-requests`, doctor.token, {
        bloodGroup: 'A_POSITIVE', componentType: 'WHOLE_BLOOD', quantity: 1, urgency: 'ROUTINE', reason: `QA cancellation ${SUFFIX}`
      });
      equal(createdReq.status, 201, 'create cancellable request');
      const requestId = createdReq.data.requestId;
      const unit = await api('POST', '/api/blood-bank/inventory', bloodbank.token, {
        bloodGroup: 'A_POSITIVE', componentType: 'WHOLE_BLOOD', quantity: 1,
        collectionDate: new Date().toISOString().slice(0, 10),
        expiryDate: new Date(Date.now() + 9 * 86400000).toISOString(), storageLocation: 'QA Cancellation Fridge'
      });
      equal(unit.status, 201, 'add unit for cancellation');
      const reserved = await api('POST', `/api/blood-bank/inventory/${unit.data.unitId}/reserve`, bloodbank.token, { requestId });
      equal(reserved.status, 200, 'reserve for cancellation');
      const cancelled = await api('POST', `/api/doctor/blood-requests/${requestId}/cancel`, doctor.token, { reason: 'QA cancellation coverage' });
      equal(cancelled.status, 200, 'cancel request');
      equal(cancelled.data.status, 'CANCELLED', 'cancelled status');
      equal(Number(cancelled.data.releasedUnits), 1, 'reservation released');
      const [unitRow] = await q('SELECT status, reserved_for_request_id FROM blood_inventory_units WHERE id = ?', [unit.data.unitId]);
      equal(unitRow.status, 'AVAILABLE', 'unit returned to available stock');
      expect(!unitRow.reserved_for_request_id, 'reservation link cleared');
      const [releaseTx] = await q("SELECT id FROM blood_inventory_transactions WHERE unit_id = ? AND transaction_type = 'RELEASED_RESERVATION'", [unit.data.unitId]);
      expect(releaseTx, 'release transaction recorded');
      const cancelAgain = await api('POST', `/api/doctor/blood-requests/${requestId}/cancel`, doctor.token, {});
      equal(cancelAgain.status, 400, 'double cancel rejected');
    });

    await step('Low-stock alert emitted when stock drops below threshold', async () => {
      const combo = lowStockCombo;
      expect(combo, 'combo chosen');
      const created = await api('POST', '/api/blood-bank/inventory', bloodbank.token, {
        bloodGroup: combo.blood_group, componentType: combo.component_type, quantity: 1,
        collectionDate: new Date().toISOString().slice(0, 10),
        expiryDate: new Date(Date.now() + 7 * 86400000).toISOString(), storageLocation: 'QA Fridge C'
      });
      equal(created.status, 201, 'add low-stock unit');
      const issued = await api('POST', `/api/blood-bank/inventory/${created.data.unitId}/issue`, bloodbank.token, { patientId: patient.id });
      equal(issued.status, 200, 'issue low-stock unit');
      expect(Number(issued.data.remainingAvailable) < 3, 'remaining below threshold');
      const [eventRow] = await q("SELECT id, priority FROM events WHERE event_type = 'BLOOD_STOCK_LOW' AND related_entity_type = 'BLOOD_INVENTORY' ORDER BY id DESC LIMIT 1");
      expect(eventRow, 'BLOOD_STOCK_LOW event');
      equal(eventRow.priority, 'HIGH', 'alert priority');
      return `${combo.blood_group}/${combo.component_type}`;
    });

    await step('Expired unit is quarantined automatically with an alert event', async () => {
      const created = await api('POST', '/api/blood-bank/inventory', bloodbank.token, {
        bloodGroup: 'B_NEGATIVE', componentType: 'WHOLE_BLOOD', quantity: 1,
        collectionDate: new Date().toISOString().slice(0, 10),
        expiryDate: new Date(Date.now() + 2500).toISOString(), storageLocation: 'QA Expiry Fridge'
      });
      equal(created.status, 201, 'add expiring unit');
      const row = await waitFor(async () => {
        const [unit] = await q('SELECT status FROM blood_inventory_units WHERE id = ?', [created.data.unitId]);
        return unit.status === 'EXPIRED' ? unit : null;
      }, 'unit expires', 20000);
      equal(row.status, 'EXPIRED', 'expired status');
      const [eventRow] = await q("SELECT id FROM events WHERE event_type = 'BLOOD_UNIT_EXPIRED' AND related_entity_id = ?", [created.data.unitId]);
      expect(eventRow, 'expiry event');
      const issue = await api('POST', `/api/blood-bank/inventory/${created.data.unitId}/issue`, bloodbank.token, { patientId: patient.id });
      equal(issue.status, 400, 'expired unit cannot be issued');
      const invalidAction = await api('POST', '/api/blood-bank/inventory/1/discard', bloodbank.token, { action: 'DESTROY', notes: 'x' });
      equal(invalidAction.status, 400, 'invalid discard action');
    });

    await step('Unit nearing expiry raises exactly one BLOOD_UNIT_EXPIRING alert', async () => {
      const created = await api('POST', '/api/blood-bank/inventory', bloodbank.token, {
        bloodGroup: 'AB_NEGATIVE', componentType: 'FRESH_FROZEN_PLASMA', quantity: 1,
        collectionDate: new Date().toISOString().slice(0, 10),
        expiryDate: new Date(Date.now() + 12 * 3600000).toISOString(), storageLocation: 'QA Pre-Expiry Fridge'
      });
      equal(created.status, 201, 'add pre-expiry unit');
      await waitFor(async () => {
        const rows = await q("SELECT id FROM events WHERE event_type = 'BLOOD_UNIT_EXPIRING' AND related_entity_type = 'BLOOD_UNIT' AND related_entity_id = ?", [created.data.unitId]);
        return rows.length ? rows : null;
      }, 'pre-expiry alert', 25000, 1000);
      await new Promise(resolve => setTimeout(resolve, 11000));
      const [count] = await q("SELECT COUNT(*) AS total FROM events WHERE event_type = 'BLOOD_UNIT_EXPIRING' AND related_entity_type = 'BLOOD_UNIT' AND related_entity_id = ?", [created.data.unitId]);
      equal(Number(count.total), 1, 'pre-expiry alert is not duplicated by the 10s monitor');
    });

    await step('Inventory summary, search, aggregate consistency, and collations are safe', async () => {
      const summary = await api('GET', '/api/blood-bank/inventory/summary', bloodbank.token);
      equal(summary.status, 200, 'summary');
      expect(summary.data.totals && Array.isArray(summary.data.stockByGroup), 'summary shape');
      const search = await api('GET', `/api/blood-bank/inventory?search=${encodeURIComponent("%' OR '1'='1")}`, bloodbank.token);
      equal(search.status, 200, 'quote search does not error');
      expect(Array.isArray(search.data.units), 'units array');
      const mismatches = await q(
        `SELECT COUNT(*) AS mismatches FROM blood_inventory bi
         LEFT JOIN (SELECT blood_group, COUNT(*) AS available FROM blood_inventory_units
                    WHERE status = 'AVAILABLE' GROUP BY blood_group) u
           ON u.blood_group = bi.blood_group COLLATE utf8mb4_unicode_ci
         WHERE COALESCE(u.available, 0) <> bi.units_available`
      );
      equal(Number(mismatches[0].mismatches), 0, 'aggregate matches available units');
      const collations = await q(
        `SELECT table_name, table_collation FROM information_schema.tables
         WHERE table_schema = ? AND table_name IN ('blood_inventory','blood_inventory_units','patients','staff','events')`,
        [QA_DATABASE]
      );
      expect(collations.length === 5 && collations.every(row => String(row.TABLE_COLLATION || row.table_collation).startsWith('utf8mb4')), 'utf8mb4 collations');
    });

    /* ---------------------------------- F. emergency ---------------------------------- */
    let emergencyPatient;
    await step('Emergency registers a patient; event is critical and targeted to doctor', async () => {
      const created = await api('POST', '/api/emergency/patients', emergency.token, {
        name: `QA Emergency ${SUFFIX}`, email: `qa.emergency.${SUFFIX}@example.test`,
        mobileNumber: '9900112233', address: 'Emergency Wing, Bengaluru',
        dateOfBirth: '1985-03-03', gender: 'MALE', bloodGroup: 'O_POSITIVE',
        emergencyContact: '9900112244', doctorId: state.doctorId
      });
      equal(created.status, 201, 'emergency register');
      emergencyPatient = created.data.patient;
      const queue = await api('GET', '/api/emergency/events', emergency.token);
      equal(queue.status, 200, 'emergency queue');
      const events = await q(
        "SELECT id, event_type, priority, status, target_staff_id FROM events WHERE patient_id = ? AND event_type = 'EMERGENCY_REGISTERED'",
        [emergencyPatient.id]
      );
      expect(events.length === 1, 'one emergency event');
      equal(events[0].priority, 'CRITICAL', 'critical priority');
      equal(Number(events[0].target_staff_id), state.doctorId, 'targeted doctor');
      const processed = await waitFor(async () => {
        const [row] = await q('SELECT status, processing_status FROM events WHERE id = ?', [events[0].id]);
        return row.processing_status === 'PROCESSED' ? row : null;
      }, 'emergency event processed', 15000);
      equal(processed.status, 'OPEN', 'event opened');
      const receptionView = await api('GET', '/api/receptionist/emergency-patients', reception.token);
      expect(receptionView.data.patients.some(p => p.id === emergencyPatient.id), 'visible to reception');
      state.emergencyEventId = events[0].id;
    });

    await step('Emergency acknowledges, progresses, and resolves its event', async () => {
      const ack = await api('PATCH', `/api/emergency/events/${state.emergencyEventId}/status`, emergency.token, { status: 'ACKNOWLEDGED' });
      equal(ack.status, 200, 'ack');
      const progress = await api('PATCH', `/api/emergency/events/${state.emergencyEventId}/status`, emergency.token, { status: 'IN_PROGRESS' });
      equal(progress.status, 200, 'in progress');
      const resolve = await api('PATCH', `/api/emergency/events/${state.emergencyEventId}/status`, emergency.token, { status: 'RESOLVED' });
      equal(resolve.status, 200, 'resolved');
      const [row] = await q('SELECT status, acknowledged_at, workflow_completed_at FROM events WHERE id = ?', [state.emergencyEventId]);
      equal(row.status, 'RESOLVED', 'resolved status');
      expect(row.acknowledged_at && row.workflow_completed_at, 'timestamps stored');
    });

    await step('SLA overdue alert and escalation are recorded and closed', async () => {
      const [rule] = await q("SELECT * FROM event_sla_rules WHERE event_type = 'EMERGENCY_REGISTERED' AND enabled = 1 LIMIT 1");
      expect(rule, 'SLA rule');
      const inserted = await q(
        `INSERT INTO events (event_type, summary, priority, status, processing_status,
           created_by_type, created_by_id, created_at)
         VALUES ('EMERGENCY_REGISTERED', ?, 'HIGH', 'OPEN', 'PROCESSED', 'STAFF', ?,
           DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? MINUTE))`,
        [`QA SLA probe ${SUFFIX}`, admin.user.id, Number(rule.time_limit_minutes) + Number(rule.first_alert_delay_minutes) + 5]
      );
      const eventId = inserted.insertId;
      const alert = await waitFor(async () => {
        const row = (await q('SELECT id, escalated_at FROM event_sla_alerts WHERE event_id = ?', [eventId]))[0];
        return row || null;
      }, 'SLA initial alert', 20000);
      const history = await q('SELECT alert_type, recipient_role FROM event_sla_alert_history WHERE alert_id = ? ORDER BY sequence_number', [alert.id]);
      expect(history.some(row => row.alert_type === 'OVERDUE'), 'overdue alert recorded');
      const notified = await q(
        `SELECT COUNT(*) AS total FROM notifications n JOIN staff s ON s.id = n.staff_id
         WHERE n.event_id = ? AND s.role = ?`, [eventId, rule.responsible_role]
      );
      expect(Number(notified[0].total) >= 1, 'responsible role notified');
      await q('UPDATE event_sla_alerts SET reminders_sent = ?, alert_count = ?, next_alert_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 MINUTE) WHERE id = ?',
        [Number(rule.max_reminders), Number(rule.max_reminders), alert.id]);
      const escalated = await waitFor(async () => {
        const row = (await q('SELECT escalated_at FROM event_sla_alerts WHERE id = ?', [alert.id]))[0];
        return row.escalated_at ? row : null;
      }, 'SLA escalation', 20000);
      expect(escalated.escalated_at, 'escalated timestamp');
      const escalationHistory = await q("SELECT recipient_role FROM event_sla_alert_history WHERE alert_id = ? AND alert_type = 'ESCALATION'", [alert.id]);
      expect(escalationHistory.length === 1, 'escalation history');
      equal(escalationHistory[0].recipient_role, rule.escalation_role, 'escalation recipient');
      const ack = await api('PATCH', `/api/events/${eventId}/status`, admin.token, { status: 'ACKNOWLEDGED' });
      equal(ack.status, 200, 'admin acknowledges SLA probe event');
      const resolved = await api('PATCH', `/api/events/${eventId}/status`, admin.token, { status: 'RESOLVED' });
      equal(resolved.status, 200, 'admin resolves SLA probe event');
      const closed = await waitFor(async () => {
        const row = (await q('SELECT closed_at FROM event_sla_alerts WHERE id = ?', [alert.id]))[0];
        return row.closed_at ? row : null;
      }, 'SLA alert closed', 20000);
      expect(closed.closed_at, 'closed timestamp');
    });

    /* ---------------------------------- G. patient portal ---------------------------------- */
    await step('Seeded patient signs in and sees only own portal data', async () => {
      const data = await login('/api/auth/patient/login', { patientId: 'PAT-1001', password: 'PatientPass123!' });
      equal(data.user.patientCode, 'PAT-1001', 'patient code');
      const profile = await api('GET', '/api/patient/profile', data.token);
      equal(profile.status, 200, 'profile');
      equal(profile.data.profile.patient_code, 'PAT-1001', 'own profile');
      const withOtherId = await api('GET', `/api/patient/profile?patientId=${emergencyPatient.id}`, data.token);
      equal(withOtherId.data.profile.patient_code, 'PAT-1001', 'query cannot switch patient');
      const ownEvents = await api('GET', '/api/patient/events', data.token);
      equal(ownEvents.status, 200, 'patient events');
      const [selfRow] = await q("SELECT id FROM patients WHERE patient_code = 'PAT-1001'");
      expect(selfRow, 'seeded patient row');
      const ids = ownEvents.data.events.map(event => event.id);
      if (ids.length) {
        const marks = ids.map(() => '?').join(', ');
        const [owned] = await q(`SELECT COUNT(*) AS total FROM events WHERE id IN (${marks}) AND patient_id = ?`, [...ids, selfRow.id]);
        equal(Number(owned.total), ids.length, 'every portal event belongs to the signed-in patient');
      }
      const appointments = await api('GET', '/api/patient/appointments', data.token);
      equal(appointments.status, 200, 'patient appointments');
      const notifications = await api('GET', '/api/patient/notifications', data.token);
      equal(notifications.status, 200, 'patient notifications');
      const denied = await api('GET', '/api/doctor/patients', data.token);
      equal(denied.status, 403, 'staff API denied');
      state.patientToken = data.token;
    });

    await step('Newly registered patient account exists with active status and hashed credential', async () => {
      const [row] = await q('SELECT active, password_hash, temporary_password_email_status FROM patients WHERE id = ?', [patient.id]);
      equal(row.active, 1, 'active');
      expect(/^\$2[aby]\$12\$/.test(row.password_hash), 'hashed credential');
      equal(row.temporary_password_email_status, 'SENT', 'credential email status');
    });

    /* ---------------------------------- H. RBAC matrix ---------------------------------- */
    await step('Cross-role access matrix denies mismatched roles and anonymous callers', async () => {
      const endpoints = [
        ['admin', '/api/admin/staff'],
        ['doctor', '/api/doctor/patients'],
        ['nurse', '/api/nurse/patients'],
        ['reception', '/api/receptionist/patients'],
        ['emergency', '/api/emergency/doctors'],
        ['bloodbank', '/api/blood-bank/requests'],
        ['patient', '/api/patient/profile']
      ];
      const tokens = {
        admin: admin.token, doctor: doctor.token, nurse: nurse.token,
        emergency: emergency.token, reception: reception.token,
        bloodbank: bloodbank.token, patient: state.patientToken
      };
      const problems = [];
      const adminShared = endpoint => endpoint === '/api/blood-bank/requests';
      for (const [owner, endpoint] of endpoints) {
        const anonymous = await api('GET', endpoint);
        if (anonymous.status !== 401) problems.push(`${endpoint} anonymous=${anonymous.status}`);
        for (const role of Object.keys(tokens)) {
          const response = await api('GET', endpoint, tokens[role]);
          const expected = role === owner || (role === 'admin' && adminShared(endpoint)) ? 200 : 403;
          if (response.status !== expected) problems.push(`${role}->${endpoint}=${response.status} (want ${expected})`);
        }
      }
      expect(problems.length === 0, problems.join('; '));
      return '7 endpoints x 8 callers';
    });

    await step('Notifications are per-recipient and read state persists', async () => {
      const list = await api('GET', '/api/notifications', nurse.token);
      equal(list.status, 200, 'notifications');
      expect(Array.isArray(list.data.notifications), 'array');
      if (list.data.notifications.length) {
        const target = list.data.notifications.find(n => !n.is_read) || list.data.notifications[0];
        const mark = await api('PATCH', `/api/notifications/${target.id}/read`, nurse.token, {});
        equal(mark.status, 200, 'mark read');
        const [row] = await q('SELECT is_read FROM notifications WHERE id = ? AND staff_id = ?', [target.id, nurse.user.id]);
        equal(Number(row.is_read), 1, 'read persisted');
        const other = await api('PATCH', `/api/notifications/${target.id}/read`, doctor.token, {});
        equal(other.status, 404, 'other staff cannot mark it');
      }
    });

    /* ---------------------------------- I. event pipeline and DB integrity ---------------------------------- */
    await step('All workflow events are processed once with role-correct routing', async () => {
      await waitFor(async () => {
        const rows = await q("SELECT COUNT(*) AS total FROM events WHERE processing_status IN ('PENDING','PROCESSING') AND status = 'PENDING'");
        return Number(rows[0].total) === 0 ? rows : null;
      }, 'event queue drained', 20000, 500);
      const duplicates = await q('SELECT staff_id, event_id, COUNT(*) AS total FROM notifications GROUP BY staff_id, event_id HAVING total > 1');
      expect(duplicates.length === 0, 'duplicate staff notifications');
      const patientDuplicates = await q('SELECT patient_id, event_id, COUNT(*) AS total FROM patient_notifications GROUP BY patient_id, event_id HAVING total > 1');
      expect(patientDuplicates.length === 0, 'duplicate patient notifications');
      const [requestEvent] = await q("SELECT id, target_staff_id FROM events WHERE event_type = 'BLOOD_REQUEST_CREATED' AND related_entity_id = ?", [bloodRequest.requestId]);
      expect(requestEvent, 'request event');
      const recipients = await q(
        `SELECT s.role, COUNT(*) AS total FROM notifications n JOIN staff s ON s.id = n.staff_id
         WHERE n.event_id = ? GROUP BY s.role`, [requestEvent.id]
      );
      const roles = new Set(recipients.map(r => r.role));
      for (const role of ['ADMIN', 'DOCTOR', 'NURSE', 'BLOOD_BANK_STAFF']) expect(roles.has(role), `role recipient ${role}`);
      for (const role of ['RECEPTIONIST', 'EMERGENCY_STAFF']) expect(!roles.has(role), `unrelated role ${role}`);
      const doctorNotifications = await q(
        `SELECT COUNT(*) AS total FROM notifications n JOIN staff s ON s.id = n.staff_id
         WHERE n.event_id = ? AND s.role = 'DOCTOR' AND s.id <> ?`, [requestEvent.id, state.doctorId]
      );
      equal(Number(doctorNotifications[0].total), 0, 'other doctors not notified');
      const attempts = await q('SELECT COUNT(*) AS total FROM event_processing_attempts WHERE status = ? AND event_id = ?', ['PROCESSED', requestEvent.id]);
      equal(Number(attempts[0].total), 1, 'single processing attempt for request event');
      const doctorQueue = await api('GET', '/api/doctor/events', doctor.token);
      expect(!doctorQueue.data.events.some(e => e.event_type === 'BLOOD_STOCK_LOW'), 'doctor queue excludes stock alert');
      const bankQueue = await api('GET', '/api/blood-bank/events', bloodbank.token);
      equal(bankQueue.status, 200, 'blood bank queue');
      expect(!bankQueue.data.events.some(e => e.event_type === 'PATIENT_REGISTERED'), 'bank queue excludes registration');
      expect(!bankQueue.data.events.some(e => e.event_type === 'CONSULTATION_RECORDED'), 'bank queue excludes consultation');
    });

    await step('Database integrity: foreign keys, orphans, enums, unique IDs', async () => {
      const fks = await q('SELECT COUNT(*) AS total FROM information_schema.referential_constraints WHERE constraint_schema = ?', [QA_DATABASE]);
      expect(Number(fks[0].total) >= 25, `FK count ${fks[0].total}`);
      const orphanPatients = await q('SELECT COUNT(*) AS total FROM patients p LEFT JOIN staff s ON s.id = p.assigned_doctor_id WHERE p.assigned_doctor_id IS NOT NULL AND s.id IS NULL');
      equal(Number(orphanPatients[0].total), 0, 'patient doctor orphans');
      const orphanEvents = await q('SELECT COUNT(*) AS total FROM events e LEFT JOIN patients p ON p.id = e.patient_id WHERE e.patient_id IS NOT NULL AND p.id IS NULL');
      equal(Number(orphanEvents[0].total), 0, 'event patient orphans');
      const orphanNotifications = await q('SELECT COUNT(*) AS total FROM notifications n LEFT JOIN staff s ON s.id = n.staff_id LEFT JOIN events e ON e.id = n.event_id WHERE s.id IS NULL OR e.id IS NULL');
      equal(Number(orphanNotifications[0].total), 0, 'notification orphans');
      const badCodes = await q("SELECT COUNT(*) AS total FROM patients WHERE patient_code NOT REGEXP '^(HEM[0-9]{6}|PAT-[0-9]+)$'");
      equal(Number(badCodes[0].total), 0, 'patient code formats');
      const duplicateCodes = await q('SELECT patient_code, COUNT(*) AS total FROM patients GROUP BY patient_code HAVING total > 1');
      equal(duplicateCodes.length, 0, 'duplicate patient codes');
      const badInventory = await q("SELECT COUNT(*) AS total FROM blood_inventory_units WHERE status NOT IN ('AVAILABLE','RESERVED','ISSUED','QUARANTINED','EXPIRED','DISCARDED')");
      equal(Number(badInventory[0].total), 0, 'inventory statuses');
      const failedEvents = await q("SELECT COUNT(*) AS total FROM events WHERE processing_status = 'FAILED'");
      equal(Number(failedEvents[0].total), 0, 'no failed events after retry');
    });

    await step('Performance: registration and list endpoints respond within budget', async () => {
      expect(timings.registrationMs <= 5000, `registration took ${timings.registrationMs} ms`);
      expect(timings.concurrentRegistrationMs <= 12000, `concurrent registrations took ${timings.concurrentRegistrationMs} ms`);
      const listTimings = {};
      for (const [name, endpoint, token] of [
        ['receptionPatients', '/api/receptionist/patients', reception.token],
        ['bloodRequests', '/api/blood-bank/requests', bloodbank.token],
        ['inventory', '/api/blood-bank/inventory', bloodbank.token],
        ['doctorAppointments', '/api/doctor/appointments', doctor.token],
        ['patientEvents', '/api/patient/events', state.patientToken]
      ]) {
        const response = await api('GET', endpoint, token);
        equal(response.status, 200, `${name} status`);
        listTimings[name] = response.ms;
        expect(response.ms < 3000, `${name} took ${response.ms} ms`);
      }
      timings.lists = listTimings;
      return `registration ${timings.registrationMs} ms; lists ${Object.values(listTimings).join('/')} ms`;
    });
  } finally {
    await pool.end();
  }

  const failed = results.filter(r => r.status === 'FAIL');
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed, ${failed.length} failed`);
  fs.writeFileSync(path.join(os.tmpdir(), 'qa-e2e-results.json'), JSON.stringify({ results, timings, suffix: SUFFIX }, null, 2));
  if (failed.length) process.exitCode = 1;
}

main().catch(error => {
  console.error('FATAL:', error.stack || error.message);
  process.exitCode = 2;
});
