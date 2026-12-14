const { randomInt } = require('crypto');
const bcrypt = require('bcrypt');
const db = require('../config/db');
const patientCredentials = require('./patientCredentialService');
const nurseAccess = require('./nurseAccessService');
const { ASSIGNED_DOCTOR_EVENTS } = require('./eventService');

const TEMPORARY_PASSWORD_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz';
const TEMPORARY_PASSWORD_DIGITS = '23456789';
const TEMPORARY_PASSWORD_CHARACTERS = `${TEMPORARY_PASSWORD_LETTERS}${TEMPORARY_PASSWORD_DIGITS}`;
const GENDERS = new Set(['FEMALE', 'MALE', 'OTHER', 'PREFER_NOT_TO_SAY']);
const BLOOD_GROUPS = new Set([
  'A_POSITIVE', 'A_NEGATIVE', 'B_POSITIVE', 'B_NEGATIVE',
  'AB_POSITIVE', 'AB_NEGATIVE', 'O_POSITIVE', 'O_NEGATIVE'
]);

function normalizeText(value, label, maximumLength) {
  const result = String(value || '').trim();
  if (!result || result.length > maximumLength) {
    throw new Error(`${label} is required and must be no more than ${maximumLength} characters.`);
  }
  return result;
}

function normalizeMobile(value, label, optional = false) {
  const mobile = String(value || '').trim();
  if (optional && !mobile) return null;
  if (!/^\+?[0-9][0-9\s()-]{7,18}$/.test(mobile) ||
      mobile.replace(/\D/g, '').length < 10 || mobile.replace(/\D/g, '').length > 15) {
    throw new Error(`${label} must be a valid phone number.`);
  }
  return mobile;
}

function normalizeDateOfBirth(value) {
  const date = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      Number.isNaN(Date.parse(`${date}T00:00:00Z`)) ||
      new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date ||
      date > new Date().toISOString().slice(0, 10)) {
    throw new Error('Provide a valid date of birth that is not in the future.');
  }
  return date;
}

function generateTemporaryPassword() {
  const characters = [
    TEMPORARY_PASSWORD_LETTERS[randomInt(TEMPORARY_PASSWORD_LETTERS.length)],
    TEMPORARY_PASSWORD_DIGITS[randomInt(TEMPORARY_PASSWORD_DIGITS.length)],
    ...Array.from({ length: 6 }, () =>
      TEMPORARY_PASSWORD_CHARACTERS[randomInt(TEMPORARY_PASSWORD_CHARACTERS.length)])
  ];
  for (let index = characters.length - 1; index > 0; index -= 1) {
    const swapIndex = randomInt(index + 1);
    [characters[index], characters[swapIndex]] = [characters[swapIndex], characters[index]];
  }
  return characters.join('');
}

function patientCodeForId(id) {
  const codeNumber = BigInt(id) + 1000n;
  if (codeNumber > 999999n) {
    throw new Error('Patient ID sequence has reached its six-digit limit.');
  }
  return `HEM${codeNumber.toString().padStart(6, '0')}`;
}

async function insertEvent(connection, event, creator) {
  const [result] = await connection.execute(
    `INSERT INTO events
      (event_type, summary, priority, status, patient_id, target_staff_id,
       previous_staff_id, created_by_type, created_by_id, related_entity_type,
       related_entity_id, target_nurse_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [event.type, event.summary, event.priority || 'NORMAL', event.status || 'PENDING', event.patientId,
      event.targetStaffId || null, event.previousStaffId || null, creator.type, creator.id,
      event.entityType || (event.patientId ? 'PATIENT' : null),
      event.entityId || event.patientId || null, event.targetNurseId || null]
  );
  return result.insertId;
}

async function registerPatient({
  name, email, mobileNumber, address, dateOfBirth, gender, bloodGroup = '',
  emergencyContact = '', doctorId = null, emergency = false, patientCategory = 'NORMAL'
}, creator) {
  name = normalizeText(name, 'Patient name', 120);
  mobileNumber = normalizeMobile(mobileNumber, 'Mobile number');
  address = normalizeText(address, 'Address', 500);
  dateOfBirth = normalizeDateOfBirth(dateOfBirth);
  gender = String(gender || '').trim().toUpperCase();
  if (!GENDERS.has(gender)) throw new Error('Choose a valid gender.');
  bloodGroup = String(bloodGroup || '').trim().toUpperCase();
  if (bloodGroup && !BLOOD_GROUPS.has(bloodGroup)) throw new Error('Choose a valid blood group.');
  emergencyContact = normalizeMobile(emergencyContact, 'Emergency contact', true);
  patientCategory = String(patientCategory || 'NORMAL').trim().toUpperCase();
  if (!['NORMAL', 'VIP'].includes(patientCategory)) {
    throw new Error('Choose a valid patient category.');
  }
  if (emergency && patientCategory === 'VIP') {
    throw new Error('Emergency registrations cannot assign VIP status.');
  }
  if (patientCategory === 'VIP' &&
      (creator.type !== 'STAFF' || !['ADMIN', 'RECEPTIONIST'].includes(creator.role))) {
    throw new Error('Only receptionists and administrators can assign VIP status.');
  }
  email = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new Error('Provide a valid patient email address.');
  }
  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await bcrypt.hash(temporaryPassword, 12);
  const eventType = emergency ? 'EMERGENCY_REGISTERED'
    : patientCategory === 'VIP' ? 'VIP_PATIENT_REGISTERED' : 'PATIENT_REGISTERED';
  const priority = emergency ? 'CRITICAL' : patientCategory === 'VIP' ? 'HIGH' : 'NORMAL';
  let assignedDoctorId = null;
  if (doctorId !== null && doctorId !== '') {
    assignedDoctorId = Number(doctorId);
    if (!Number.isInteger(assignedDoctorId) || assignedDoctorId < 1) throw new Error('Choose a valid doctor.');
    const [doctors] = await db.execute(
      "SELECT id FROM staff WHERE id = ? AND role = 'DOCTOR' AND active = 1",
      [assignedDoctorId]
    );
    if (!doctors.length) throw new Error('The selected doctor is not active.');
  }
  const connection = await db.getConnection();
  let patientId;
  let patientCode;
  let eventId;
  try {
    await connection.beginTransaction();
    const [result] = await connection.execute(
      `INSERT INTO patients
        (patient_code, name, email, mobile_number, address, date_of_birth, gender,
         blood_group, emergency_contact, password_hash, assigned_doctor_id,
         temporary_password_email_status, temporary_password_email_attempts,
         patient_category, category_updated_by_staff_id, category_updated_at)
       VALUES (CONCAT('P-', REPLACE(UUID(), '-', '')), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 0,
         ?, ?, UTC_TIMESTAMP(3))`,
      [name, email, mobileNumber, address, dateOfBirth, gender,
        bloodGroup || null, emergencyContact, passwordHash, assignedDoctorId,
        patientCategory, creator.id]
    );
    patientId = result.insertId;
    patientCode = patientCodeForId(patientId);
    await connection.execute(
      'UPDATE patients SET patient_code = ? WHERE id = ?',
      [patientCode, patientId]
    );
    eventId = await insertEvent(connection, {
      type: eventType,
      summary: `${name} registered${emergency ? ' for emergency care' : ''}.`,
      priority,
      patientId,
      targetStaffId: assignedDoctorId
    }, creator);
    if (patientCategory === 'VIP') {
      await connection.execute(
        `INSERT INTO patient_category_history
          (patient_id, previous_category, new_category, changed_by_staff_id, changed_by_name, event_id)
         VALUES (?, NULL, 'VIP', ?, ?, ?)`,
        [patientId, creator.id, creator.name || 'Staff', eventId]
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }

  patientCredentials.queuePatientCredentials({
    patientId, name, email, patientCode, password: temporaryPassword
  });
  return {
    id: patientId, patientCode, name, email, patientCategory, eventId,
    credentialDelivery: 'QUEUED'
  };
}

async function updatePatientCategory(patientId, category, creator) {
  const id = Number(patientId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid patient ID.');
  const patientCategory = String(category || '').trim().toUpperCase();
  if (!['NORMAL', 'VIP'].includes(patientCategory)) {
    throw new Error('Choose a valid patient category.');
  }
  if (creator.type !== 'STAFF' || !['ADMIN', 'RECEPTIONIST'].includes(creator.role)) {
    throw new Error('Only receptionists and administrators can change patient category.');
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [patients] = await connection.execute(
      'SELECT id, name, patient_category FROM patients WHERE id = ? AND active = 1 FOR UPDATE',
      [id]
    );
    if (!patients.length) throw new Error('Patient was not found.');
    const patient = patients[0];
    if (patient.patient_category === patientCategory) {
      await connection.commit();
      return { patientId: id, patientCategory, changed: false };
    }

    await connection.execute(
      `UPDATE patients
       SET patient_category = ?, category_updated_by_staff_id = ?, category_updated_at = UTC_TIMESTAMP(3)
       WHERE id = ?`,
      [patientCategory, creator.id, id]
    );
    const eventId = await insertEvent(connection, {
      type: 'PATIENT_CATEGORY_UPDATED',
      summary: `${patient.name} patient category changed from ${patient.patient_category} to ${patientCategory}.`,
      priority: patientCategory === 'VIP' ? 'HIGH' : 'NORMAL',
      patientId: id,
      entityType: 'PATIENT',
      entityId: id
    }, creator);
    await connection.execute(
      `INSERT INTO patient_category_history
        (patient_id, previous_category, new_category, changed_by_staff_id, changed_by_name, event_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, patient.patient_category, patientCategory, creator.id, creator.name || 'Staff', eventId]
    );
    await connection.commit();
    return { patientId: id, patientCategory, eventId, changed: true };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function getReceptionOverview(staffId) {
  const [counts] = await db.execute(
    `SELECT
       (SELECT COUNT(*) FROM patients WHERE active = 1) AS total_patients,
       (SELECT COUNT(*) FROM patients
        WHERE active = 1
          AND DATE(CONVERT_TZ(created_at, '+00:00', '+05:30')) =
              DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '+05:30'))) AS registrations_today,
       (SELECT COUNT(DISTINCT patient_id) FROM events
        WHERE event_type = 'EMERGENCY_REGISTERED' AND status <> 'RESOLVED'
          AND patient_id IS NOT NULL) AS active_emergencies`
  );
  const [recentActivities] = await db.execute(
    `SELECT e.id, e.event_type, e.summary, e.status, e.created_at,
            p.patient_code, p.name AS patient_name
     FROM events e LEFT JOIN patients p ON p.id = e.patient_id
     WHERE e.created_by_type = 'STAFF' AND e.created_by_id = ?
     ORDER BY e.created_at DESC LIMIT 10`,
    [staffId]
  );
  return { counts: counts[0], recentActivities };
}

async function listEmergencyPatientsForReception() {
  const [rows] = await db.execute(
    `SELECT e.id AS event_id, e.event_type, e.summary, e.priority, e.status, e.created_at,
            p.id, p.patient_code, p.name, p.email
     FROM events e JOIN patients p ON p.id = e.patient_id
     WHERE e.event_type = 'EMERGENCY_REGISTERED' AND e.status <> 'RESOLVED'
       AND p.active = 1
     ORDER BY e.created_at DESC LIMIT 500`
  );
  return rows;
}

async function listPatientsForReception() {
  const [rows] = await db.execute(
    `SELECT p.id, p.patient_code, p.name, p.email, p.mobile_number, p.address,
            p.date_of_birth, p.gender, p.blood_group, p.patient_category, p.emergency_contact,
            p.assigned_doctor_id, p.ward_name, p.bed_name, p.created_at,
            p.care_type, p.consultation_room, p.consultation_status,
            p.temporary_password_email_status, p.temporary_password_email_attempts,
            p.temporary_password_email_last_attempt_at,
            s.name AS doctor_name, b.room_number, b.id AS bed_id,
            ba.id AS assignment_id, ba.responsible_nurse_id, nurse.name AS nurse_name
     FROM patients p
     LEFT JOIN staff s ON s.id = p.assigned_doctor_id
     LEFT JOIN bed_assignments ba ON ba.patient_id = p.id AND ba.cleared_at IS NULL
     LEFT JOIN beds b ON b.id = ba.bed_id
     LEFT JOIN staff nurse ON nurse.id = ba.responsible_nurse_id
     WHERE p.active = 1 ORDER BY p.created_at DESC LIMIT 500`
  );
  return rows;
}

async function updatePatientDemographics(patientId, input, creator) {
  const id = Number(patientId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid patient ID.');
  const name = normalizeText(input.name, 'Patient name', 120);
  const email = String(input.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new Error('Provide a valid patient email address.');
  }
  const mobileNumber = normalizeMobile(input.mobileNumber, 'Mobile number');
  const address = normalizeText(input.address, 'Address', 500);
  const dateOfBirth = normalizeDateOfBirth(input.dateOfBirth);
  const gender = String(input.gender || '').trim().toUpperCase();
  if (!GENDERS.has(gender)) throw new Error('Choose a valid gender.');
  const bloodGroup = String(input.bloodGroup || '').trim().toUpperCase();
  if (bloodGroup && !BLOOD_GROUPS.has(bloodGroup)) throw new Error('Choose a valid blood group.');
  const emergencyContact = normalizeMobile(input.emergencyContact, 'Emergency contact', true);
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [patients] = await connection.execute(
      'SELECT id, name FROM patients WHERE id = ? AND active = 1 FOR UPDATE',
      [id]
    );
    if (!patients.length) throw new Error('Patient was not found.');
    await connection.execute(
      `UPDATE patients SET name = ?, email = ?, mobile_number = ?, address = ?,
       date_of_birth = ?, gender = ?, blood_group = ?, emergency_contact = ? WHERE id = ?`,
      [name, email, mobileNumber, address, dateOfBirth, gender,
        bloodGroup || null, emergencyContact, id]
    );
    const eventId = await insertEvent(connection, {
      type: 'PATIENT_DETAILS_UPDATED',
      summary: `Demographic or contact details updated for ${name}.`,
      patientId: id, entityType: 'PATIENT', entityId: id,
      targetStaffId: null
    }, creator);
    await connection.commit();
    return { patientId: id, eventId };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function listWardAvailability() {
  const [wards] = await db.execute(
    `SELECT location, name, quantity AS available
     FROM resources WHERE category = 'Beds' ORDER BY location, name`
  );
  return wards;
}

async function assignPatient(patientId, input, creator) {
  const id = Number(patientId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid patient ID.');
  const changes = [];
  if (Object.hasOwn(input, 'doctorId')) {
    const rawDoctorId = input.doctorId;
    if (rawDoctorId === '' || rawDoctorId === null || rawDoctorId === undefined) {
      changes.push({
        column: 'assigned_doctor_id', value: null, type: 'DOCTOR_ASSIGNED', detail: 'doctor assignment'
      });
    } else {
      const doctorId = Number(rawDoctorId);
      if (!Number.isInteger(doctorId) || doctorId < 1) throw new Error('Choose a valid doctor.');
      const [doctors] = await db.execute(
        "SELECT id FROM staff WHERE id = ? AND role = 'DOCTOR' AND active = 1",
        [doctorId]
      );
      if (!doctors.length) throw new Error('The selected doctor is not active.');
      changes.push({
        column: 'assigned_doctor_id', value: doctorId, type: 'DOCTOR_ASSIGNED', detail: 'doctor assignment'
      });
    }
  }
  if (Object.hasOwn(input, 'ward') && String(input.ward || '').trim()) {
    changes.push({
      column: 'ward_name', value: normalizeText(input.ward, 'Ward', 120),
      type: 'WARD_ASSIGNED', detail: 'ward assignment'
    });
  }
  if (Object.hasOwn(input, 'bed') && String(input.bed || '').trim()) {
    changes.push({
      column: 'bed_name', value: normalizeText(input.bed, 'Bed', 80),
      type: 'BED_ASSIGNED', detail: 'bed assignment'
    });
  }
  if (!changes.length) throw new Error('Provide at least one assignment to update.');

  const connection = await db.getConnection();
  let resourcesUpdated = false;
  try {
    await connection.beginTransaction();
    const [patients] = await connection.execute(
      'SELECT id, name, assigned_doctor_id, ward_name, bed_name FROM patients WHERE id = ? AND active = 1 FOR UPDATE',
      [id]
    );
    if (!patients.length) throw new Error('Patient was not found.');
    const patient = patients[0];
    const newWard = changes.find(change => change.column === 'ward_name')?.value || patient.ward_name;
    const newBed = changes.find(change => change.column === 'bed_name')?.value || patient.bed_name;
    if (newBed && !newWard) throw new Error('Assign a ward before assigning a bed.');
    const previousHasBed = patient.ward_name && patient.bed_name;
    const nextHasBed = newWard && newBed;
    if (nextHasBed && (newWard !== patient.ward_name || newBed !== patient.bed_name)) {
      if (previousHasBed) {
        await connection.execute(
          "UPDATE resources SET quantity = quantity + 1 WHERE category = 'Beds' AND location = ?",
          [patient.ward_name]
        );
      }
      const [inventory] = await connection.execute(
        "SELECT id, quantity FROM resources WHERE category = 'Beds' AND location = ? FOR UPDATE",
        [newWard]
      );
      if (!inventory.length || inventory[0].quantity < 1) {
        throw new Error(`No available bed inventory for ${newWard}.`);
      }
      const [occupied] = await connection.execute(
        `SELECT id FROM patients
         WHERE active = 1 AND id != ? AND ward_name = ? AND bed_name = ?
         LIMIT 1 FOR UPDATE`,
        [id, newWard, newBed]
      );
      if (occupied.length) throw new Error('That bed is already assigned to another patient.');
      const [allocation] = await connection.execute(
        "UPDATE resources SET quantity = quantity - 1 WHERE id = ? AND quantity > 0",
        [inventory[0].id]
      );
      if (!allocation.affectedRows) throw new Error(`No available bed inventory for ${newWard}.`);
      resourcesUpdated = true;
    }
    const events = [];
    for (const change of changes) {
      const prior = patient[change.column];
      if (String(prior ?? '') === String(change.value ?? '')) continue;
      await connection.execute(`UPDATE patients SET ${change.column} = ? WHERE id = ?`, [change.value, id]);
      const targetStaffId = change.column === 'assigned_doctor_id'
        ? change.value
        : patient.assigned_doctor_id;
      const eventId = await insertEvent(connection, {
        type: change.type,
        summary: change.value === null
          ? `${patient.name}: doctor assignment cleared.`
          : `${patient.name}: ${change.detail} updated.`,
        patientId: id,
        targetStaffId,
        previousStaffId: change.column === 'assigned_doctor_id' ? prior : null
      }, creator);
      events.push(eventId);
      patient[change.column] = change.value;
    }
    await connection.commit();
    return { patientId: id, eventIds: events, resourcesUpdated };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function listPatientsForDoctor(staffId) {
  const [rows] = await db.execute(
    `SELECT p.id, p.patient_code, p.name, p.mobile_number, p.address,
            p.date_of_birth, p.gender, p.blood_group, p.patient_category, p.emergency_contact,
            p.ward_name, p.bed_name, p.care_type, p.consultation_room,
            p.consultation_status, p.assigned_doctor_id,
            b.room_number, ba.responsible_nurse_id, nurse.name AS nurse_name,
            nurse.email AS nurse_email
     FROM patients p
     LEFT JOIN bed_assignments ba ON ba.patient_id = p.id AND ba.cleared_at IS NULL
     LEFT JOIN beds b ON b.id = ba.bed_id
     LEFT JOIN staff nurse ON nurse.id = ba.responsible_nurse_id
     WHERE p.active = 1 AND p.assigned_doctor_id = ?
     ORDER BY p.name`,
    [staffId]
  );
  return rows;
}

async function listPatientsForNurse(nurseId) {
  return nurseAccess.listPatientsForNurse(nurseId);
}

async function getPatientDetailsForDoctor(patientId, staffId) {
  const id = Number(patientId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid patient ID.');
  const [rows] = await db.execute(
    `SELECT p.id, p.patient_code, p.name, p.email, p.mobile_number, p.address,
            p.date_of_birth, p.gender, p.blood_group, p.patient_category, p.emergency_contact,
            p.ward_name, p.bed_name, p.care_type, p.consultation_room, p.consultation_status,
            p.assigned_doctor_id, p.created_at, doc.name AS doctor_name,
            b.id AS bed_id, b.bed_number, b.ward AS bed_ward, b.room_number, b.bed_type,
            ba.assigned_at, ba.admission_at, ba.handover_notes,
            ba.responsible_nurse_id, nurse.name AS nurse_name, nurse.email AS nurse_email
     FROM patients p
     LEFT JOIN staff doc ON doc.id = p.assigned_doctor_id
     LEFT JOIN bed_assignments ba ON ba.patient_id = p.id AND ba.cleared_at IS NULL
     LEFT JOIN beds b ON b.id = ba.bed_id
     LEFT JOIN staff nurse ON nurse.id = ba.responsible_nurse_id
     WHERE p.id = ? AND p.active = 1 AND p.assigned_doctor_id = ?`,
    [id, staffId]
  );
  if (!rows.length) throw new Error('Patient was not found or is not assigned to you.');
  return rows[0];
}

async function listPatientsAwaitingBed() {
  const [rows] = await db.execute(
    `SELECT id, patient_code, name, ward_name, bed_name
     FROM patients WHERE active = 1 AND ward_name IS NULL AND bed_name IS NULL
     ORDER BY created_at DESC LIMIT 500`
  );
  return rows;
}

async function listBloodTests(role, staffId) {
  const nurseScope = role === 'NURSE'
    ? `WHERE (bt.assigned_nurse_id = ? OR (bt.assigned_nurse_id IS NULL AND EXISTS (
         SELECT 1 FROM bed_assignments ba
         JOIN nurse_assignment_beds nab ON nab.bed_id = ba.bed_id AND nab.ended_at IS NULL
         JOIN nurse_assignments na ON na.id = nab.assignment_id AND na.status = 'ACTIVE'
         WHERE ba.patient_id = bt.patient_id AND ba.cleared_at IS NULL
           AND na.nurse_staff_id = ?
       )))`
    : '';
  const [rows] = await db.execute(
    `SELECT bt.id, bt.patient_id, p.patient_code, p.name AS patient_name,
            p.ward_name, p.bed_name, bt.test_name, bt.status, bt.result_text,
            bt.assigned_nurse_id, bt.created_at, bt.updated_at
     FROM blood_tests bt JOIN patients p ON p.id = bt.patient_id
     ${role === 'DOCTOR' ? 'WHERE p.assigned_doctor_id = ?' : nurseScope}
     ORDER BY bt.created_at DESC LIMIT 500`,
    role === 'DOCTOR' ? [staffId] : role === 'NURSE' ? [staffId, staffId] : []
  );
  return rows;
}

async function requestBloodTest(patientId, staff, input) {
  const id = Number(patientId);
  const testName = normalizeText(input.testName, 'Test name', 120);
  const idempotencyKey = input.idempotencyKey ? String(input.idempotencyKey).trim() : null;
  if (idempotencyKey && idempotencyKey.length > 64) {
    throw new Error('The request identifier is invalid.');
  }
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [patients] = await connection.execute(
      'SELECT id, name, assigned_doctor_id FROM patients WHERE id = ? AND active = 1 FOR UPDATE',
      [id]
    );
    if (!patients.length || Number(patients[0].assigned_doctor_id) !== Number(staff.id)) {
      throw new Error('Patient was not found or is not assigned to you.');
    }
    if (idempotencyKey) {
      const [existing] = await connection.execute(
        'SELECT id, stage_event_id FROM blood_tests WHERE idempotency_key = ? LIMIT 1',
        [idempotencyKey]
      );
      if (existing.length) {
        await connection.commit();
        return {
          testId: existing[0].id, eventId: existing[0].stage_event_id, duplicate: true
        };
      }
    }
    const nurse = await nurseAccess.responsibleNurseForPatient(id, connection);
    const [result] = await connection.execute(
      `INSERT INTO blood_tests
        (patient_id, requested_by_staff_id, test_name, assigned_nurse_id, idempotency_key)
       VALUES (?, ?, ?, ?, ?)`,
      [id, staff.id, testName, nurse ? nurse.nurse_staff_id : null, idempotencyKey]
    );
    const eventId = await insertEvent(connection, {
      type: 'BLOOD_TEST_REQUESTED',
      summary: `${testName} requested for ${patients[0].name}${nurse ? `; responsible nurse: ${nurse.nurse_name}` : ''}.`,
      patientId: id,
      targetStaffId: staff.id,
      targetNurseId: nurse ? nurse.nurse_staff_id : null,
      entityType: 'BLOOD_TEST',
      entityId: result.insertId
    }, { type: 'STAFF', id: staff.id });
    await connection.execute('UPDATE blood_tests SET stage_event_id = ? WHERE id = ?', [eventId, result.insertId]);
    await connection.commit();
    return {
      testId: result.insertId, eventId,
      assignedNurseId: nurse ? nurse.nurse_staff_id : null,
      assignedNurseName: nurse ? nurse.nurse_name : null
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function updateBloodTest(testId, staff, nextStatus, resultText = '') {
  const id = Number(testId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid blood test ID.');
  const transitions = {
    SAMPLE_COLLECTED: { from: 'REQUESTED', event: 'SAMPLE_COLLECTED', column: 'collected_by_staff_id' },
    PROCESSING: { from: 'SAMPLE_COLLECTED', event: 'TEST_PROCESSING', column: 'processed_by_staff_id' },
    RESULT_AVAILABLE: { from: 'PROCESSING', event: 'RESULT_AVAILABLE', column: 'resulted_by_staff_id' }
  };
  const transition = transitions[nextStatus];
  if (staff.role !== 'NURSE' || !transition) throw new Error('Choose a valid next blood test status.');
  if (nextStatus === 'RESULT_AVAILABLE') resultText = normalizeText(resultText, 'Result', 1000);

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [tests] = await connection.execute(
      `SELECT bt.id, bt.patient_id, bt.test_name, bt.status, p.name AS patient_name,
              p.assigned_doctor_id, bt.assigned_nurse_id, bt.stage_event_id
       FROM blood_tests bt JOIN patients p ON p.id = bt.patient_id
       WHERE bt.id = ? FOR UPDATE`,
      [id]
    );
    if (!tests.length || tests[0].status !== transition.from) {
      throw new Error('Blood test not found or the workflow has already changed.');
    }
    const current = tests[0];
    if (staff.role === 'DOCTOR' && Number(current.assigned_doctor_id) !== Number(staff.id)) {
      throw new Error('Blood test is not assigned to you.');
    }
    if (staff.role === 'NURSE' && current.assigned_nurse_id &&
        Number(current.assigned_nurse_id) !== Number(staff.id)) {
      const forbidden = new Error('Blood test is not assigned to you.');
      forbidden.statusCode = 403;
      throw forbidden;
    }
    if (staff.role === 'NURSE' && !current.assigned_nurse_id) {
      await nurseAccess.assertNursePatientAccess(staff.id, current.patient_id, connection);
    }
    await connection.execute(
      `UPDATE blood_tests SET status = ?, ${transition.column} = ?, result_text = ?
       WHERE id = ?`,
      [nextStatus, staff.id, nextStatus === 'RESULT_AVAILABLE' ? resultText : null, id]
    );
    const eventId = await insertEvent(connection, {
      type: transition.event,
      summary: `${current.test_name} for ${current.patient_name}: ${nextStatus.replaceAll('_', ' ').toLowerCase()}.`,
      patientId: current.patient_id,
      targetStaffId: current.assigned_doctor_id,
      targetNurseId: current.assigned_nurse_id || null,
      entityType: 'BLOOD_TEST',
      entityId: id
    }, { type: 'STAFF', id: staff.id });
    if (current.stage_event_id) {
      await connection.execute(
        'UPDATE events SET stage_completed_at = UTC_TIMESTAMP(3) WHERE id = ? AND stage_completed_at IS NULL',
        [current.stage_event_id]
      );
    }
    await connection.execute('UPDATE blood_tests SET stage_event_id = ? WHERE id = ?', [eventId, id]);
    await connection.commit();
    return { eventId };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function getPatientWorkflow(patientId) {
  const [rows] = await db.execute(
    `SELECT p.id, p.patient_code, p.name, p.ward_name, p.bed_name, s.name AS doctor_name
     FROM patients p LEFT JOIN staff s ON s.id = p.assigned_doctor_id
     WHERE p.id = ? AND p.active = 1`,
    [patientId]
  );
  if (!rows.length) throw new Error('Patient was not found.');
  const [tests] = await db.execute(
    `SELECT id, test_name, status, result_text, created_at, updated_at
     FROM blood_tests WHERE patient_id = ? ORDER BY created_at DESC`,
    [patientId]
  );
  return { patient: rows[0], tests };
}

module.exports = {
  registerPatient, getReceptionOverview, listEmergencyPatientsForReception,
  listPatientsForReception, updatePatientDemographics, updatePatientCategory,
  assignPatient, listPatientsForDoctor,
  getPatientDetailsForDoctor,
  listWardAvailability,
  listPatientsForNurse, listPatientsAwaitingBed,
  listBloodTests, requestBloodTest, updateBloodTest, getPatientWorkflow
};
