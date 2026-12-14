/*
 * Cross-role integration test for the isolated QA instance (port 3312 / hospital_event_engine_qa).
 * Covers PART 1-5 scenarios: outpatient allocation, inpatient admission with responsible
 * nurse, consultation/follow-up separation, nurse task scoping, and the full blood
 * request chain through the blood bank and doctor review.
 */
const path = require('path');
const projectRequire = require('module').createRequire(path.join(__dirname, '..', 'package.json'));
projectRequire('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mysql = projectRequire('mysql2/promise');
const bcrypt = projectRequire('bcrypt');

const BASE = 'http://127.0.0.1:3312';
const DB = 'hospital_event_engine_qa';
const stamp = Date.now();
const ward = `QA Integration Ward ${stamp}`;
const results = [];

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

let db;
async function q(sql, params = []) {
  const [rows] = await db.execute(sql, params);
  return rows;
}
async function api(method, url, token, body) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(BASE + url, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, data };
}
async function login(pathname, payload) {
  const result = await api('POST', pathname, null, payload);
  expect(result.status === 200 && result.data && result.data.token,
    `login ${pathname} failed: ${result.status} ${JSON.stringify(result.data)}`);
  return result.data;
}
function istInput(daysFromNow, hour = 10, minute = 30) {
  const date = new Date(Date.now() + daysFromNow * 86400000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date);
  const get = type => parts.find(part => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}
async function waitForEvent(eventId, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const rows = await q('SELECT id, event_type, status, processing_status, processing_error FROM events WHERE id = ?', [eventId]);
    if (rows.length && ['PROCESSED', 'FAILED'].includes(rows[0].processing_status)) return rows[0];
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  throw new Error(`event ${eventId} did not finish processing in time`);
}
async function notificationRoles(eventId) {
  return q(
    `SELECT s.id, s.role, COUNT(*) AS total
     FROM notifications n JOIN staff s ON s.id = n.staff_id
     WHERE n.event_id = ? GROUP BY s.id, s.role ORDER BY s.role`,
    [eventId]
  );
}
async function registerPatient(receptionist, tag) {
  const result = await api('POST', '/api/receptionist/patients', receptionist.token, {
    name: `QA Integration ${tag} ${stamp}`,
    email: `qa.integration.${tag}.${stamp}@example.test`,
    mobileNumber: `9${String(stamp).slice(-9)}`,
    address: `QA Integration Address ${stamp}`,
    dateOfBirth: '1990-05-12',
    gender: 'OTHER',
    bloodGroup: 'B_POSITIVE'
  });
  expect(result.status === 201, `register ${tag}: ${result.status} ${JSON.stringify(result.data)}`);
  return result.data.patient;
}

async function main() {
  db = await mysql.createConnection({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: DB
  });

  let admin, receptionist, doctor, nurse, nurse2, bloodBank;
  let doctorId, nurseId, nurse2Id;
  let beds = { room207: [], room208: [] };
  let assignmentA, assignmentB;
  const patientA = { id: null };
  const patientB = { id: null };
  const patientC = { id: null };

  await step('Log in all roles and resolve active staff', async () => {
    admin = await login('/api/auth/staff/login', {
      email: (process.env.ADMIN_EMAIL || 'admin@hospital.local').trim().toLowerCase(),
      password: process.env.ADMIN_PASSWORD || 'AdminPass123!'
    });
    receptionist = await login('/api/auth/staff/login', { email: 'reception@hospital.local', password: 'ReceptionPass123!' });
    doctor = await login('/api/auth/staff/login', { email: 'doctor@hospital.local', password: 'DoctorPass123!' });
    nurse = await login('/api/auth/staff/login', { email: 'nurse@hospital.local', password: 'NursePass123!' });
    bloodBank = await login('/api/auth/staff/login', { email: 'bloodbank@hospital.local', password: 'BloodPass123!' });
    doctorId = doctor.user.id;
    nurseId = nurse.user.id;
    equal(doctor.user.role, 'DOCTOR', 'doctor role');
    equal(nurse.user.role, 'NURSE', 'primary nurse role');
    return `doctor #${doctorId}, nurse #${nurseId}`;
  });

  await step('Admin creates an additional nurse account for scoping tests', async () => {
    const email = `qa.integration.nurse.${stamp}@example.test`;
    const created = await api('POST', '/api/admin/staff', admin.token, {
      name: `QA Integration Nurse ${stamp}`, email, role: 'NURSE'
    });
    expect(created.status === 201, `create nurse: ${created.status} ${JSON.stringify(created.data)}`);
    nurse2Id = created.data.staff.id;
    const hash = await bcrypt.hash('QaNursePass123!', 12);
    await db.execute('UPDATE staff SET password_hash = ? WHERE id = ?', [hash, nurse2Id]);
    nurse2 = await login('/api/auth/staff/login', { email, password: 'QaNursePass123!' });
    return `nurse #${nurse2Id}`;
  });

  await step('Admin creates room-aware beds (ward -> room -> bed)', async () => {
    const specs = [
      ['205', '1'], ['205', '2'], ['205', '3'], ['206', '1'], ['206', '2']
    ];
    const wardResult = await api('POST', '/api/resources/wards', admin.token, {
      name: ward, wardType: 'GENERAL'
    });
    expect(wardResult.status === 201, `create ward: ${wardResult.status} ${JSON.stringify(wardResult.data)}`);
    const roomIds = {};
    for (const room of ['205', '206']) {
      const roomResult = await api('POST', '/api/resources/rooms', admin.token, {
        wardId: wardResult.data.wardId, roomNumber: room, roomType: 'GENERAL'
      });
      expect(roomResult.status === 201, `create room ${room}: ${roomResult.status} ${JSON.stringify(roomResult.data)}`);
      roomIds[room] = roomResult.data.roomId;
    }
    for (const [room, number] of specs) {
      const result = await api('POST', '/api/resources/beds', admin.token, {
        bedNumber: `E2E-${stamp}-${room}-${number}`,
        roomId: roomIds[room],
        bedType: 'GENERAL'
      });
      expect(result.status === 201, `create bed ${room}/${number}: ${result.status} ${JSON.stringify(result.data)}`);
    }
    const all = await api('GET', '/api/resources/beds', admin.token);
    expect(all.status === 200, 'list beds');
    beds.room207 = all.data.beds.filter(bed => bed.ward === ward && bed.room_number === '205').sort((a, b) => a.bed_number.localeCompare(b.bed_number));
    beds.room208 = all.data.beds.filter(bed => bed.ward === ward && bed.room_number === '206').sort((a, b) => a.bed_number.localeCompare(b.bed_number));
    equal(beds.room207.length, 3, 'room 205 bed count');
    equal(beds.room208.length, 2, 'room 206 bed count');
    return `${beds.room207.length + beds.room208.length} beds`;
  });

  await step('Admin assigns nurse to a bed range within a room; conflicts are rejected', async () => {
    const options = await api('GET', '/api/admin/nurse-assignments/options', admin.token);
    expect(options.status === 200, 'assignment options');
    expect(options.data.nurses.some(item => item.id === nurseId), 'primary nurse listed');
    const created = await api('POST', '/api/admin/nurse-assignments', admin.token, {
      nurseStaffId: nurseId, ward, roomNumber: '205', scope: 'RANGE',
      bedRangeStart: '1', bedRangeEnd: '2', notes: 'E2E range assignment'
    });
    expect(created.status === 201, `create assignment: ${created.status} ${JSON.stringify(created.data)}`);
    equal(created.data.beds.length, 2, 'range bed count');
    assignmentA = created.data;

    const conflict = await api('POST', '/api/admin/nurse-assignments', admin.token, {
      nurseStaffId: nurse2Id, ward, roomNumber: '205', scope: 'ROOM'
    });
    equal(conflict.status, 409, 'conflicting assignment rejected');

    const updated = await api('PATCH', `/api/admin/nurse-assignments/${assignmentA.assignmentId}`, admin.token, {
      nurseStaffId: nurseId, ward, roomNumber: '205', scope: 'BEDS',
      bedIds: [beds.room207[0].id, beds.room207[2].id], notes: 'E2E selected beds'
    });
    expect(updated.status === 200, `update assignment: ${updated.status} ${JSON.stringify(updated.data)}`);
    equal(updated.data.beds.length, 2, 'updated bed count');
    const ended = await q('SELECT status FROM nurse_assignments WHERE id = ?', [assignmentA.assignmentId]);
    equal(ended[0].status, 'ENDED', 'previous assignment ended');
    const active = await q('SELECT id FROM nurse_assignments WHERE nurse_staff_id = ? AND status = \'ACTIVE\' AND ward = ?', [nurseId, ward]);
    equal(active.length, 1, 'one active assignment after update');

    const assignmentBResult = await api('POST', '/api/admin/nurse-assignments', admin.token, {
      nurseStaffId: nurse2Id, ward, roomNumber: '206', scope: 'ROOM', notes: 'E2E whole room'
    });
    expect(assignmentBResult.status === 201, `second assignment: ${assignmentBResult.status} ${JSON.stringify(assignmentBResult.data)}`);
    assignmentB = assignmentBResult.data;
    equal(assignmentB.beds.length, 2, 'whole room bed count');
    return `assignments #${updated.data.assignmentId} and #${assignmentB.assignmentId}`;
  });

  // ---------- Scenario A: outpatient, no bed ----------
  await step('Scenario A: register patient and allocate outpatient consultation (no bed)', async () => {
    const patient = await registerPatient(receptionist, 'A');
    patientA.id = patient.id;
    const allocation = await api('POST', '/api/receptionist/allocations', receptionist.token, {
      patientId: patient.id, careType: 'OUTPATIENT', doctorId,
      consultationRoom: '207', notes: 'E2E outpatient consultation'
    });
    expect(allocation.status === 201, `allocate outpatient: ${allocation.status} ${JSON.stringify(allocation.data)}`);
    equal(allocation.data.careType, 'OUTPATIENT', 'care type');
    equal(allocation.data.consultationRoom, '207', 'consultation room');

    const [row] = await q(
      `SELECT care_type, consultation_room, consultation_status, assigned_doctor_id, ward_name, bed_name
       FROM patients WHERE id = ?`, [patient.id]);
    equal(row.care_type, 'OUTPATIENT', 'patient care type');
    equal(row.consultation_room, '207', 'patient consultation room');
    equal(row.consultation_status, 'WAITING_FOR_DOCTOR', 'consultation status');
    equal(Number(row.assigned_doctor_id), doctorId, 'assigned doctor');
    equal(row.ward_name, null, 'no ward');
    const bedRows = await q('SELECT id FROM bed_assignments WHERE patient_id = ? AND cleared_at IS NULL', [patient.id]);
    equal(bedRows.length, 0, 'outpatient has no bed assignment');
    return `patient #${patient.id}`;
  });

  await step('Scenario A: doctor sees the outpatient and authorized details', async () => {
    const list = await api('GET', '/api/doctor/patients', doctor.token);
    expect(list.status === 200, 'doctor patient list');
    const entry = list.data.patients.find(item => item.id === patientA.id);
    expect(entry, 'outpatient present in doctor list');
    equal(entry.care_type, 'OUTPATIENT', 'listed care type');
    const details = await api('GET', `/api/doctor/patients/${patientA.id}`, doctor.token);
    expect(details.status === 200, `doctor details: ${details.status}`);
    equal(details.data.patient.consultation_room, '207', 'details consultation room');
    return `care setting ${entry.care_type}`;
  });

  await step('Scenario A: consultation saves all clinical fields and is idempotent', async () => {
    const key = `cons-A-${stamp}`;
    const payload = {
      consultationAt: istInput(0, 11, 15),
      symptoms: 'E2E fever and fatigue',
      observations: 'E2E stable vitals',
      clinicalFindings: 'E2E mild dehydration',
      diagnosis: 'E2E viral syndrome',
      treatmentInstructions: 'E2E oral hydration',
      prescribedMedication: 'E2E paracetamol as directed',
      notes: 'E2E outpatient consultation note',
      idempotencyKey: key
    };
    const created = await api('POST', `/api/doctor/patients/${patientA.id}/consultations`, doctor.token, payload);
    expect(created.status === 201, `consultation: ${created.status} ${JSON.stringify(created.data)}`);
    const again = await api('POST', `/api/doctor/patients/${patientA.id}/consultations`, doctor.token, payload);
    expect(again.status === 201, 'idempotent consultation response');
    equal(again.data.consultationId, created.data.consultationId, 'same consultation id');
    equal(again.data.duplicate, true, 'duplicate flag');
    const rows = await q('SELECT id FROM consultations WHERE idempotency_key = ?', [key]);
    equal(rows.length, 1, 'one persisted consultation');
    const [saved] = await q(
      `SELECT symptoms, clinical_findings, prescribed_medication, consultation_at
       FROM consultations WHERE id = ?`, [created.data.consultationId]);
    equal(saved.symptoms, payload.symptoms, 'symptoms persisted');
    equal(saved.clinical_findings, payload.clinicalFindings, 'clinical findings persisted');
    equal(saved.prescribed_medication, payload.prescribedMedication, 'medication persisted');
    expect(saved.consultation_at, 'consultation date/time persisted');
    const history = await api('GET', `/api/doctor/patients/${patientA.id}/consultations`, doctor.token);
    expect(history.data.consultations.some(item => item.id === created.data.consultationId), 'consultation in history');
    return `consultation #${created.data.consultationId}`;
  });

  let appointmentId;
  await step('Scenario A: dedicated follow-up appointment, reschedule, and cancel', async () => {
    const key = `appt-A-${stamp}`;
    const firstAt = istInput(3, 10, 0);
    const created = await api('POST', `/api/doctor/patients/${patientA.id}/appointments`, doctor.token, {
      appointmentAt: firstAt, instructions: 'E2E follow-up instructions', idempotencyKey: key
    });
    expect(created.status === 201, `appointment: ${created.status} ${JSON.stringify(created.data)}`);
    appointmentId = created.data.appointmentId;
    const again = await api('POST', `/api/doctor/patients/${patientA.id}/appointments`, doctor.token, {
      appointmentAt: firstAt, instructions: 'E2E follow-up instructions', idempotencyKey: key
    });
    equal(again.data.appointmentId, appointmentId, 'same appointment id');
    equal(again.data.duplicate, true, 'duplicate appointment flag');
    const reminderRows = await q('SELECT status, schedule_version FROM appointment_reminders WHERE appointment_id = ?', [appointmentId]);
    equal(reminderRows.length, 1, 'one initial reminder');
    equal(reminderRows[0].status, 'PENDING', 'initial reminder pending');

    const rescheduled = await api('PATCH', `/api/doctor/appointments/${appointmentId}`, doctor.token, {
      appointmentAt: istInput(4, 10, 0), instructions: 'E2E rescheduled follow-up'
    });
    expect(rescheduled.status === 200, `reschedule: ${rescheduled.status} ${JSON.stringify(rescheduled.data)}`);
    const afterReschedule = await q(
      `SELECT status, reminder_version FROM appointments WHERE id = ?`, [appointmentId]);
    equal(afterReschedule[0].status, 'RESCHEDULED', 'rescheduled status');
    equal(Number(afterReschedule[0].reminder_version), 2, 'reminder version');
    const reminders = await q(
      `SELECT status FROM appointment_reminders WHERE appointment_id = ? ORDER BY schedule_version`, [appointmentId]);
    equal(reminders.filter(item => item.status === 'CANCELLED').length, 1, 'old reminder cancelled');
    equal(reminders.filter(item => item.status === 'PENDING').length, 1, 'new reminder pending');
    equal(reminders.length, 2, 'two reminder versions');

    const cancelled = await api('POST', `/api/doctor/appointments/${appointmentId}/cancel`, doctor.token);
    expect(cancelled.status === 200, `cancel: ${cancelled.status} ${JSON.stringify(cancelled.data)}`);
    const [final] = await q('SELECT status FROM appointments WHERE id = ?', [appointmentId]);
    equal(final.status, 'CANCELLED', 'cancelled status');
    const pending = await q(
      `SELECT id FROM appointment_reminders WHERE appointment_id = ? AND status = 'PENDING'`, [appointmentId]);
    equal(pending.length, 0, 'no pending reminders after cancel');
    const list = await api('GET', '/api/doctor/appointments', doctor.token);
    expect(list.data.appointments.some(item => item.id === appointmentId && item.status === 'CANCELLED'), 'cancelled appointment in history');
    return `appointment #${appointmentId}`;
  });

  // ---------- Scenario B: inpatient with responsible nurse ----------
  await step('Scenario B: register patient and admit to a room bed with a responsible nurse', async () => {
    const patient = await registerPatient(receptionist, 'B');
    patientB.id = patient.id;
    const bed = beds.room207[0];
    const allocation = await api('POST', '/api/receptionist/allocations', receptionist.token, {
      patientId: patient.id, careType: 'INPATIENT', doctorId,
      ward, roomNumber: '205', bedId: bed.id, notes: 'E2E inpatient admission'
    });
    expect(allocation.status === 201, `allocate inpatient: ${allocation.status} ${JSON.stringify(allocation.data)}`);
    equal(allocation.data.careType, 'INPATIENT', 'inpatient care type');
    equal(allocation.data.roomNumber, '205', 'inpatient room');
    equal(Number(allocation.data.responsibleNurseId), nurseId, 'responsible nurse id');

    const [bedRow] = await q('SELECT status, patient_id, room_number, ward FROM beds WHERE id = ?', [bed.id]);
    equal(bedRow.status, 'OCCUPIED', 'bed occupied');
    equal(Number(bedRow.patient_id), patient.id, 'bed patient');
    equal(bedRow.room_number, '205', 'bed room');
    const [patientRow] = await q(
      `SELECT care_type, ward_name, bed_name, assigned_doctor_id FROM patients WHERE id = ?`, [patient.id]);
    equal(patientRow.care_type, 'INPATIENT', 'patient inpatient');
    equal(patientRow.ward_name, ward, 'patient ward');
    equal(patientRow.bed_name, bed.bed_number, 'patient bed');
    const [assignmentRow] = await q(
      `SELECT responsible_nurse_id FROM bed_assignments WHERE patient_id = ? AND cleared_at IS NULL`, [patient.id]);
    equal(Number(assignmentRow.responsible_nurse_id), nurseId, 'assignment responsible nurse');
    return `patient #${patient.id} bed #${bed.id}`;
  });

  await step('Scenario B: occupied bed cannot be reassigned and double admission is rejected', async () => {
    const bed = beds.room207[0];
    const other = await registerPatient(receptionist, 'B2');
    const conflict = await api('POST', '/api/receptionist/allocations', receptionist.token, {
      patientId: other.id, careType: 'INPATIENT', doctorId,
      ward, roomNumber: '205', bedId: bed.id
    });
    equal(conflict.status, 409, 'occupied bed rejected');
    const again = await api('POST', '/api/receptionist/allocations', receptionist.token, {
      patientId: patientB.id, careType: 'INPATIENT', doctorId,
      ward, roomNumber: '205', bedId: beds.room207[2].id
    });
    equal(again.status, 409, 'patient with active bed rejected');
    const [bedRow] = await q('SELECT patient_id FROM beds WHERE id = ?', [bed.id]);
    equal(Number(bedRow.patient_id), patientB.id, 'bed ownership unchanged');
    return 'conflicts rejected';
  });

  await step('Scenario B: doctor and assigned nurse see the inpatient; other nurse does not', async () => {
    const doctorList = await api('GET', '/api/doctor/patients', doctor.token);
    const entry = doctorList.data.patients.find(item => item.id === patientB.id);
    expect(entry, 'inpatient in doctor list');
    equal(entry.room_number, '205', 'doctor list room');
    const doctorDetails = await api('GET', `/api/doctor/patients/${patientB.id}`, doctor.token);
    expect(doctorDetails.status === 200, 'doctor details for inpatient');

    const nurseList = await api('GET', '/api/nurse/patients', nurse.token);
    const nurseEntry = nurseList.data.patients.find(item => item.id === patientB.id);
    expect(nurseEntry, 'inpatient in assigned nurse list');
    equal(Number(nurseEntry.responsible_nurse_id), nurseId, 'nurse responsibility');
    const nurseDetails = await api('GET', `/api/nurse/patients/${patientB.id}`, nurse.token);
    expect(nurseDetails.status === 200, 'nurse details');
    equal(nurseDetails.data.patient.bed_ward, ward, 'nurse details ward');

    const nurseBeds = await api('GET', '/api/nurse/beds', nurse.token);
    expect(nurseBeds.data.beds.some(bed => bed.id === beds.room207[0].id), 'occupied bed scoped to nurse');
    expect(!nurseBeds.data.beds.some(bed => bed.ward === ward && bed.room_number === '206'), 'room 206 hidden from nurse');

    const otherNurseList = await api('GET', '/api/nurse/patients', nurse2.token);
    expect(!otherNurseList.data.patients.some(item => item.id === patientB.id), 'other nurse cannot list patient');
    const denied = await api('GET', `/api/nurse/patients/${patientB.id}`, nurse2.token);
    equal(denied.status, 403, 'other nurse details denied');
    return `nurse #${nurseId} scoped`;
  });

  await step('Scenario B: second inpatient in another room is scoped to the second nurse', async () => {
    const patient = await registerPatient(receptionist, 'C');
    patientC.id = patient.id;
    const bed = beds.room208[0];
    const allocation = await api('POST', '/api/receptionist/allocations', receptionist.token, {
      patientId: patient.id, careType: 'INPATIENT', doctorId,
      ward, roomNumber: '206', bedId: bed.id, notes: 'E2E second nurse inpatient'
    });
    expect(allocation.status === 201, `allocate second inpatient: ${allocation.status} ${JSON.stringify(allocation.data)}`);
    equal(Number(allocation.data.responsibleNurseId), nurse2Id, 'second responsible nurse');

    const nurse2List = await api('GET', '/api/nurse/patients', nurse2.token);
    expect(nurse2List.data.patients.some(item => item.id === patient.id), 'second nurse sees patient');
    expect(!nurse2List.data.patients.some(item => item.id === patientB.id), 'second nurse cannot see first patient');
    const denied = await api('GET', `/api/nurse/patients/${patient.id}`, nurse.token);
    equal(denied.status, 403, 'first nurse denied for second patient');
    return `patient #${patient.id} -> nurse #${nurse2Id}`;
  });

  await step('Scenario B: assigned nurse completes vacate, cleaning, and clearance lifecycle', async () => {
    const bed = beds.room208[0];
    const vacate = await api('POST', `/api/nurse/beds/${bed.id}/vacate`, nurse2.token, {
      discharge: true, notes: 'E2E discharge handover'
    });
    expect(vacate.status === 200, `vacate: ${vacate.status} ${JSON.stringify(vacate.data)}`);
    const cleaning = await api('POST', `/api/nurse/beds/${bed.id}/cleaning`, nurse2.token, {});
    expect(cleaning.status === 200, `cleaning: ${cleaning.status}`);
    const available = await api('POST', `/api/nurse/beds/${bed.id}/available`, nurse2.token, {});
    expect(available.status === 200, `available: ${available.status}`);
    const [row] = await q('SELECT status, patient_id FROM beds WHERE id = ?', [bed.id]);
    equal(row.status, 'AVAILABLE', 'bed available');
    equal(row.patient_id, null, 'bed cleared');
    const history = await q(
      'SELECT status FROM bed_status_history WHERE bed_id = ? ORDER BY id DESC LIMIT 3', [bed.id]);
    const statuses = history.map(item => item.status);
    expect(statuses.includes('CLEANING_REQUIRED') && statuses.includes('AVAILABLE'), 'bed status history recorded');
    return 'DISCHARGE_PENDING -> CLEANING_REQUIRED -> AVAILABLE';
  });

  // ---------- Scenario C: blood test and transfusion request ----------
  await step('Scenario C: doctor requests a blood test for the assigned inpatient', async () => {
    const key = `bt-B-${stamp}`;
    const created = await api('POST', `/api/doctor/patients/${patientB.id}/blood-tests`, doctor.token, {
      testName: 'E2E Complete Blood Count', idempotencyKey: key
    });
    expect(created.status === 201, `blood test: ${created.status} ${JSON.stringify(created.data)}`);
    equal(Number(created.data.assignedNurseId), nurseId, 'blood test routed to responsible nurse');
    const again = await api('POST', `/api/doctor/patients/${patientB.id}/blood-tests`, doctor.token, {
      testName: 'E2E Complete Blood Count', idempotencyKey: key
    });
    equal(again.data.testId, created.data.testId, 'same blood test id');
    equal(again.data.duplicate, true, 'duplicate blood test flag');

    const nurseTests = await api('GET', '/api/nurse/blood-tests', nurse.token);
    expect(nurseTests.data.tests.some(test => test.id === created.data.testId), 'assigned nurse sees test');
    const otherTests = await api('GET', '/api/nurse/blood-tests', nurse2.token);
    expect(!otherTests.data.tests.some(test => test.id === created.data.testId), 'other nurse cannot see test');
    const denied = await api('PATCH', `/api/nurse/blood-tests/${created.data.testId}`, nurse2.token, {
      status: 'SAMPLE_COLLECTED'
    });
    equal(denied.status, 403, 'other nurse transition rejected');
    return `test #${created.data.testId}`;
  });

  let bloodTestId;
  await step('Scenario C: assigned nurse advances the blood test to a published result', async () => {
    const list = await api('GET', '/api/nurse/blood-tests', nurse.token);
    const test = list.data.tests.find(item => item.test_name === 'E2E Complete Blood Count' && item.patient_id === patientB.id);
    expect(test, 'test visible');
    bloodTestId = test.id;
    for (const [status, body] of [
      ['SAMPLE_COLLECTED', {}],
      ['PROCESSING', {}],
      ['RESULT_AVAILABLE', { result: 'E2E haemoglobin within range' }]
    ]) {
      const update = await api('PATCH', `/api/nurse/blood-tests/${bloodTestId}`, nurse.token, { status, ...body });
      expect(update.status === 200, `transition ${status}: ${update.status} ${JSON.stringify(update.data)}`);
    }
    const [row] = await q('SELECT status, result_text FROM blood_tests WHERE id = ?', [bloodTestId]);
    equal(row.status, 'RESULT_AVAILABLE', 'test result available');
    equal(row.result_text, 'E2E haemoglobin within range', 'result persisted');
    const doctorTests = await api('GET', '/api/doctor/blood-tests', doctor.token);
    const doctorView = doctorTests.data.tests.find(item => item.id === bloodTestId);
    expect(doctorView && doctorView.status === 'RESULT_AVAILABLE', 'doctor sees result');
    return `test #${bloodTestId}`;
  });

  let bloodRequestId;
  await step('Scenario C: doctor creates a transfusion request routed to the responsible nurse', async () => {
    const key = `br-B-${stamp}`;
    const payload = {
      bloodGroup: 'B_POSITIVE', componentType: 'PACKED_RED_BLOOD_CELLS',
      quantity: 1, urgency: 'URGENT', reason: 'E2E transfusion requirement',
      idempotencyKey: key
    };
    const created = await api('POST', `/api/doctor/patients/${patientB.id}/blood-requests`, doctor.token, payload);
    expect(created.status === 201, `blood request: ${created.status} ${JSON.stringify(created.data)}`);
    bloodRequestId = created.data.requestId;
    equal(Number(created.data.assignedNurseId), nurseId, 'request routed to nurse');
    const again = await api('POST', `/api/doctor/patients/${patientB.id}/blood-requests`, doctor.token, payload);
    equal(again.data.requestId, bloodRequestId, 'same request id');
    equal(again.data.duplicate, true, 'duplicate request flag');
    const [row] = await q('SELECT assigned_nurse_id, status FROM blood_requests WHERE id = ?', [bloodRequestId]);
    equal(Number(row.assigned_nurse_id), nurseId, 'assigned nurse persisted');
    equal(row.status, 'AWAITING_COLLECTION', 'initial request status');

    const nurseList = await api('GET', '/api/nurse/blood-requests', nurse.token);
    expect(nurseList.data.requests.some(item => item.id === bloodRequestId), 'assigned nurse sees request');
    const otherList = await api('GET', '/api/nurse/blood-requests', nurse2.token);
    expect(!otherList.data.requests.some(item => item.id === bloodRequestId), 'other nurse cannot see request');
    return `request #${bloodRequestId}`;
  });

  await step('Scenario C: nurse acknowledges collection, records sample, and dispatches; blood bank receives', async () => {
    const denied = await api('POST', `/api/nurse/blood-requests/${bloodRequestId}/start-collection`, nurse2.token);
    equal(denied.status, 403, 'other nurse start denied');
    const start = await api('POST', `/api/nurse/blood-requests/${bloodRequestId}/start-collection`, nurse.token);
    expect(start.status === 200, `start collection: ${start.status} ${JSON.stringify(start.data)}`);
    const premature = await api('POST', `/api/nurse/blood-requests/${bloodRequestId}/dispatch`, nurse.token);
    equal(premature.status, 400, 'dispatch before collection rejected');
    const collect = await api('POST', `/api/nurse/blood-requests/${bloodRequestId}/collect`, nurse.token, {
      sampleBarcode: `E2E-SMP-${stamp}`, notes: 'E2E left arm collection'
    });
    expect(collect.status === 200, `collect: ${collect.status} ${JSON.stringify(collect.data)}`);
    const dispatch = await api('POST', `/api/nurse/blood-requests/${bloodRequestId}/dispatch`, nurse.token);
    expect(dispatch.status === 200, `dispatch: ${dispatch.status} ${JSON.stringify(dispatch.data)}`);
    const [row] = await q(
      `SELECT status, sample_barcode, collected_by_staff_id, dispatched_by_staff_id,
              sample_collected_at, sample_dispatched_at
       FROM blood_requests WHERE id = ?`, [bloodRequestId]);
    equal(row.status, 'IN_TRANSIT', 'in transit');
    equal(row.sample_barcode, `E2E-SMP-${stamp}`, 'barcode persisted');
    equal(Number(row.collected_by_staff_id), nurseId, 'collector recorded');
    equal(Number(row.dispatched_by_staff_id), nurseId, 'dispatcher recorded');
    expect(row.sample_collected_at && row.sample_dispatched_at, 'collection and dispatch timestamps');
    const repeatDispatch = await api('POST', `/api/nurse/blood-requests/${bloodRequestId}/dispatch`, nurse.token);
    equal(repeatDispatch.status, 400, 'repeat dispatch rejected');

    const nurseReceive = await api('POST', `/api/blood-bank/requests/${bloodRequestId}/receive`, nurse.token, { accepted: true });
    equal(nurseReceive.status, 403, 'nurse cannot mark blood bank receipt');
    const bankList = await api('GET', '/api/blood-bank/requests', bloodBank.token);
    expect(bankList.data.requests.some(item => item.id === bloodRequestId && item.status === 'IN_TRANSIT'), 'blood bank sees dispatched sample');
    const receive = await api('POST', `/api/blood-bank/requests/${bloodRequestId}/receive`, bloodBank.token, { accepted: true });
    expect(receive.status === 200, `receive: ${receive.status} ${JSON.stringify(receive.data)}`);
    equal(receive.data.status, 'RECEIVED_BY_BLOOD_BANK', 'received status');
    return `request #${bloodRequestId}`;
  });

  await step('Scenario C: blood bank tests, publishes result, and doctor reviews it', async () => {
    const startTest = await api('POST', `/api/blood-bank/requests/${bloodRequestId}/start-test`, bloodBank.token);
    expect(startTest.status === 200, `start test: ${startTest.status} ${JSON.stringify(startTest.data)}`);
    const publish = await api('POST', `/api/blood-bank/requests/${bloodRequestId}/publish-result`, bloodBank.token, {
      bloodGroupConfirmed: 'B_POSITIVE', rhFactorConfirmed: 'POSITIVE',
      crossmatchResult: 'COMPATIBLE', antibodyScreen: 'NEGATIVE',
      observations: 'E2E compatibility confirmed', recommendation: 'Transfuse one unit'
    });
    expect(publish.status === 200, `publish: ${publish.status} ${JSON.stringify(publish.data)}`);
    equal(publish.data.status, 'RESULT_READY', 'result ready');

    const doctorList = await api('GET', '/api/doctor/blood-requests', doctor.token);
    const entry = doctorList.data.requests.find(item => item.id === bloodRequestId);
    expect(entry && entry.status === 'RESULT_READY', 'doctor sees published result');
    const review = await api('POST', `/api/doctor/blood-requests/${bloodRequestId}/review`, doctor.token, {
      notes: 'E2E result reviewed and acknowledged'
    });
    expect(review.status === 200, `review: ${review.status} ${JSON.stringify(review.data)}`);
    equal(review.data.status, 'REVIEWED_BY_DOCTOR', 'reviewed status');
    const [row] = await q('SELECT status, doctor_reviewed_at FROM blood_requests WHERE id = ?', [bloodRequestId]);
    equal(row.status, 'REVIEWED_BY_DOCTOR', 'review persisted');
    expect(row.doctor_reviewed_at, 'review timestamp persisted');
    return `request #${bloodRequestId}`;
  });

  await step('Event pipeline persists every stage and notifies only correct recipients', async () => {
    const eventIds = await q(
      `SELECT id, event_type, processing_status FROM events WHERE patient_id IN (?, ?)
       ORDER BY id DESC LIMIT 80`, [patientA.id, patientB.id]);
    expect(eventIds.length > 0, 'events recorded');
    const failed = eventIds.filter(item => item.processing_status === 'FAILED');
    equal(failed.length, 0, `failed events: ${failed.map(item => item.id).join(',') || 'none'}`);

    const allocated = await q(
      `SELECT id FROM events WHERE patient_id = ? AND event_type = 'OUTPATIENT_ALLOCATED' ORDER BY id DESC LIMIT 1`, [patientA.id]);
    const outpatientEvent = await waitForEvent(allocated[0].id);
    equal(outpatientEvent.processing_status, 'PROCESSED', 'outpatient event processed');
    const outpatientRoles = await notificationRoles(allocated[0].id);
    expect(outpatientRoles.some(item => item.role === 'ADMIN'), 'admin notified');
    expect(outpatientRoles.some(item => item.role === 'RECEPTIONIST'), 'receptionist notified');
    expect(outpatientRoles.some(item => item.role === 'DOCTOR' && item.id === doctorId), 'assigned doctor notified');
    expect(!outpatientRoles.some(item => item.role === 'NURSE'), 'no nurse notified for outpatient');

    const admitted = await q(
      `SELECT id FROM events WHERE patient_id = ? AND event_type = 'INPATIENT_ADMITTED' ORDER BY id DESC LIMIT 1`, [patientB.id]);
    const admittedEvent = await waitForEvent(admitted[0].id);
    equal(admittedEvent.processing_status, 'PROCESSED', 'inpatient event processed');
    const admittedRoles = await notificationRoles(admitted[0].id);
    expect(admittedRoles.some(item => item.role === 'DOCTOR' && item.id === doctorId), 'doctor notified of admission');
    const admittedNurses = admittedRoles.filter(item => item.role === 'NURSE').map(item => item.id);
    equal(admittedNurses.length, 1, 'one nurse notified');
    equal(admittedNurses[0], nurseId, 'responsible nurse notified');
    expect(!admittedNurses.includes(nurse2Id), 'other nurse not notified');

    const assignmentEvents = await q(
      `SELECT id FROM events WHERE event_type = 'NURSE_ASSIGNMENT_CHANGED' AND target_nurse_id = ?
       ORDER BY id DESC LIMIT 2`, [nurseId]);
    for (const row of assignmentEvents) {
      const processed = await waitForEvent(row.id);
      equal(processed.processing_status, 'PROCESSED', `assignment event ${row.id} processed`);
      const roles = await notificationRoles(row.id);
      const nurses = roles.filter(item => item.role === 'NURSE').map(item => item.id);
      expect(nurses.length === 1 && nurses[0] === nurseId, 'assignment notification limited to target nurse');
    }

    const bloodCreated = await q(
      `SELECT id FROM events WHERE patient_id = ? AND event_type = 'BLOOD_REQUEST_CREATED' ORDER BY id DESC LIMIT 1`, [patientB.id]);
    const bloodEvent = await waitForEvent(bloodCreated[0].id);
    equal(bloodEvent.processing_status, 'PROCESSED', 'blood request event processed');
    const bloodRoles = await notificationRoles(bloodCreated[0].id);
    const bloodNurses = bloodRoles.filter(item => item.role === 'NURSE').map(item => item.id);
    expect(bloodNurses.length === 1 && bloodNurses[0] === nurseId, 'blood request notified only responsible nurse');
    expect(bloodRoles.some(item => item.role === 'BLOOD_BANK_STAFF'), 'blood bank notified of request');

    const published = await q(
      `SELECT id FROM events WHERE patient_id = ? AND event_type = 'BLOOD_TEST_RESULT_PUBLISHED' ORDER BY id DESC LIMIT 1`, [patientB.id]);
    const publishedEvent = await waitForEvent(published[0].id);
    equal(publishedEvent.processing_status, 'PROCESSED', 'published result event processed');
    const publishedRoles = await notificationRoles(published[0].id);
    expect(publishedRoles.some(item => item.role === 'DOCTOR' && item.id === doctorId), 'doctor notified of published result');
    expect(publishedRoles.some(item => item.role === 'BLOOD_BANK_STAFF'), 'blood bank notified of published result');
    return `${eventIds.length} patient events processed`;
  });

  await step('Audit trail records nurse assignment changes', async () => {
    const rows = await q(
      `SELECT action, details FROM admin_audit_logs
       WHERE action IN ('NURSE_ASSIGNMENT_CREATED', 'NURSE_ASSIGNMENT_ENDED')
         AND details LIKE ? ORDER BY id DESC LIMIT 10`, [`%${ward}%`]);
    expect(rows.some(item => item.action === 'NURSE_ASSIGNMENT_CREATED'), 'assignment creation audited');
    expect(rows.some(item => item.action === 'NURSE_ASSIGNMENT_ENDED'), 'assignment ending audited');
    return `${rows.length} audit rows`;
  });

  const passed = results.filter(item => item.status === 'PASS').length;
  const failed = results.filter(item => item.status === 'FAIL');
  console.log(`\nSUMMARY ${passed}/${results.length} passed, ${failed.length} failed`);
  for (const item of failed) console.log(` - ${item.name}: ${item.detail}`);
  if (failed.length) process.exitCode = 1;
}

main()
  .catch(error => {
    console.error('E2E aborted:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (db) await db.end().catch(() => {});
  });
