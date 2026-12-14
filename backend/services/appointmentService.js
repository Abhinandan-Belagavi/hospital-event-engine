const db = require('../config/db');
const { sendNotificationEmail, isEmailConfigured } = require('./emailService');

const HOSPITAL_NAME = process.env.HOSPITAL_NAME || 'Hospital Event Engine';

function parseClock(value, fallback, label) {
  const text = value || fallback;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
  if (!match) throw new Error(`${label} must use HH:MM format.`);
  return Number(match[1]) * 60 + Number(match[2]);
}

function readSchedulingPolicy() {
  const workingDays = String(process.env.APPOINTMENT_WORKING_DAYS || '1,2,3,4,5')
    .split(',').map(value => Number(value.trim()));
  if (!workingDays.length || workingDays.some(day => !Number.isInteger(day) || day < 1 || day > 7)) {
    throw new Error('APPOINTMENT_WORKING_DAYS must contain ISO weekday numbers from 1 to 7.');
  }
  const opensAt = parseClock(process.env.APPOINTMENT_WORK_START, '09:00', 'APPOINTMENT_WORK_START');
  const closesAt = parseClock(process.env.APPOINTMENT_WORK_END, '17:00', 'APPOINTMENT_WORK_END');
  const durationMinutes = Number(process.env.APPOINTMENT_DURATION_MINUTES || 30);
  const normalAgingBusinessDays = Number(process.env.NORMAL_APPOINTMENT_AGING_BUSINESS_DAYS || 5);
  if (closesAt <= opensAt || !Number.isInteger(durationMinutes) || durationMinutes < 5 ||
      durationMinutes > 240 || (closesAt - opensAt) % durationMinutes !== 0) {
    throw new Error('Appointment working hours and duration must define whole, positive slots.');
  }
  if (!Number.isInteger(normalAgingBusinessDays) || normalAgingBusinessDays < 1 || normalAgingBusinessDays > 60) {
    throw new Error('NORMAL_APPOINTMENT_AGING_BUSINESS_DAYS must be between 1 and 60.');
  }
  return { workingDays: new Set(workingDays), opensAt, closesAt, durationMinutes, normalAgingBusinessDays };
}

const schedulingPolicy = readSchedulingPolicy();

function toUtcSqlFromIst(value, { allowPast = false, label = 'appointment' } = {}) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(value || '').trim());
  if (!match) throw new Error(`Provide a ${label} date and time in India Standard Time.`);
  const [, year, month, day, hour, minute, second = '0'] = match;
  const components = [Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)];
  const localAsUtc = new Date(Date.UTC(...components));
  if (localAsUtc.getUTCFullYear() !== components[0] ||
      localAsUtc.getUTCMonth() !== components[1] ||
      localAsUtc.getUTCDate() !== components[2] ||
      localAsUtc.getUTCHours() !== components[3] ||
      localAsUtc.getUTCMinutes() !== components[4] ||
      localAsUtc.getUTCSeconds() !== components[5]) {
    throw new Error(`Provide a valid ${label} date and time in India Standard Time.`);
  }
  const utcMillis = localAsUtc.getTime() - (5 * 60 + 30) * 60 * 1000;
  const date = new Date(utcMillis);
  if (Number.isNaN(utcMillis)) {
    throw new Error(`Provide a valid ${label} date and time in India Standard Time.`);
  }
  if (!allowPast && utcMillis <= Date.now()) throw new Error('Appointment date and time must be in the future.');
  return date.toISOString().slice(0, 23).replace('T', ' ');
}

function reminderTimeForAppointment(appointmentAt, now = new Date()) {
  const appointmentTime = toUtcDate(appointmentAt);
  const reminderTime = new Date(appointmentTime.getTime() - 24 * 60 * 60 * 1000);
  return reminderTime <= now ? now : reminderTime;
}

function formatAppointmentTime(value) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'long',
    timeStyle: 'short'
  }).format(toUtcDate(value));
}

function toUtcDate(value) {
  if (value instanceof Date) return value;
  const dateText = String(value);
  if (/[zZ]$|[+-]\d{2}:\d{2}$/.test(dateText)) return new Date(dateText);
  return new Date(`${dateText.replace(' ', 'T')}Z`);
}

function addCalendarDays(value, days) {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function isoWeekday(dateValue) {
  const [year, month, day] = dateValue.split('-').map(Number);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return weekday === 0 ? 7 : weekday;
}

function istDate(value) {
  return new Date(toUtcDate(value).getTime() + 330 * 60 * 1000).toISOString().slice(0, 10);
}

function businessDaysWaiting(createdAt, now = new Date()) {
  const createdDate = istDate(createdAt);
  const today = istDate(now);
  let waiting = 0;
  for (let date = addCalendarDays(createdDate, 1); date <= today; date = addCalendarDays(date, 1)) {
    if (schedulingPolicy.workingDays.has(isoWeekday(date))) waiting += 1;
  }
  return waiting;
}

function priorityForRequest(patientCategory, createdAt, now = new Date()) {
  return patientCategory === 'VIP' ||
    businessDaysWaiting(createdAt, now) >= schedulingPolicy.normalAgingBusinessDays
    ? 'HIGH' : 'STANDARD';
}

function isWithinWorkingHours(value) {
  const local = new Date(toUtcDate(value).getTime() + 330 * 60 * 1000);
  const localDate = local.toISOString().slice(0, 10);
  const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  return schedulingPolicy.workingDays.has(isoWeekday(localDate)) &&
    minute >= schedulingPolicy.opensAt &&
    minute + schedulingPolicy.durationMinutes <= schedulingPolicy.closesAt &&
    (minute - schedulingPolicy.opensAt) % schedulingPolicy.durationMinutes === 0 &&
    local.getUTCSeconds() === 0;
}

function validateAppointmentSlot(value) {
  const appointmentAt = toUtcSqlFromIst(value);
  if (!isWithinWorkingHours(appointmentAt)) {
    throw new Error('Choose a future appointment slot during the doctor working hours, aligned to the configured slot duration.');
  }
  return appointmentAt;
}

async function findAvailableSlots(connection, doctorId, fromValue, maxSlots = 5) {
  const fromSql = toUtcSqlFromIst(fromValue, { allowPast: true });
  const fromUtc = toUtcDate(fromSql);
  const firstDate = istDate(fromUtc);
  const searchDays = 30;
  const rangeStart = toUtcSqlFromIst(`${firstDate}T${String(Math.floor(schedulingPolicy.opensAt / 60)).padStart(2, '0')}:${String(schedulingPolicy.opensAt % 60).padStart(2, '0')}`, { allowPast: true });
  const lastDate = addCalendarDays(firstDate, searchDays);
  const rangeEnd = toUtcSqlFromIst(`${lastDate}T${String(Math.floor(schedulingPolicy.closesAt / 60)).padStart(2, '0')}:${String(schedulingPolicy.closesAt % 60).padStart(2, '0')}`, { allowPast: true });
  const [booked] = await connection.execute(
    `SELECT appointment_at FROM appointments
     WHERE doctor_staff_id = ? AND status IN ('SCHEDULED', 'RESCHEDULED')
       AND appointment_at >= ? AND appointment_at < ?
     ORDER BY appointment_at`,
    [doctorId, rangeStart, rangeEnd]
  );
  const bookedDates = booked.map(row => toUtcDate(row.appointment_at));
  const slots = [];
  const now = Date.now();
  for (let day = 0; day < searchDays && slots.length < maxSlots; day += 1) {
    const date = addCalendarDays(firstDate, day);
    if (!schedulingPolicy.workingDays.has(isoWeekday(date))) continue;
    for (let minute = schedulingPolicy.opensAt;
      minute + schedulingPolicy.durationMinutes <= schedulingPolicy.closesAt && slots.length < maxSlots;
      minute += schedulingPolicy.durationMinutes) {
      const localTime = `${date}T${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
      const slotSql = toUtcSqlFromIst(localTime, { allowPast: true });
      const slotStart = toUtcDate(slotSql);
      if (slotStart < fromUtc || slotStart.getTime() <= now) continue;
      const slotEnd = slotStart.getTime() + schedulingPolicy.durationMinutes * 60 * 1000;
      const overlaps = bookedDates.some(bookedAt => {
        const bookedStart = bookedAt.getTime();
        return bookedStart < slotEnd &&
          bookedStart + schedulingPolicy.durationMinutes * 60 * 1000 > slotStart.getTime();
      });
      if (!overlaps) slots.push({ appointmentAt: localTime, priorityLevel: null });
    }
  }
  return slots;
}

async function lockDoctor(connection, doctorId) {
  const [doctors] = await connection.execute(
    "SELECT id, name FROM staff WHERE id = ? AND role = 'DOCTOR' AND active = 1 FOR UPDATE",
    [doctorId]
  );
  if (!doctors.length) throw new Error('The selected doctor is not active.');
  return doctors[0];
}

async function assertSlotAvailable(connection, doctorId, appointmentAt, exceptAppointmentId = null) {
  const start = toUtcDate(appointmentAt);
  const duration = schedulingPolicy.durationMinutes * 60 * 1000;
  const rangeStart = new Date(start.getTime() - duration).toISOString().slice(0, 23).replace('T', ' ');
  const rangeEnd = new Date(start.getTime() + duration).toISOString().slice(0, 23).replace('T', ' ');
  const [appointments] = await connection.execute(
    `SELECT id FROM appointments
     WHERE doctor_staff_id = ? AND status IN ('SCHEDULED', 'RESCHEDULED')
       AND appointment_at > ? AND appointment_at < ?
       ${exceptAppointmentId ? 'AND id <> ?' : ''}
     LIMIT 1`,
    exceptAppointmentId
      ? [doctorId, rangeStart, rangeEnd, exceptAppointmentId]
      : [doctorId, rangeStart, rangeEnd]
  );
  if (appointments.length) {
    throw new Error('That doctor already has an appointment during the selected slot.');
  }
}

function normalizeInstructions(value) {
  const instructions = String(value || '').trim();
  if (instructions.length > 1000) throw new Error('Appointment instructions must be no more than 1000 characters.');
  return instructions || null;
}

async function insertEvent(connection, {
  type, summary, patientId, doctorId, actorId, entityType = 'APPOINTMENT', entityId,
  priority = 'NORMAL'
}) {
  const [result] = await connection.execute(
    `INSERT INTO events
      (event_type, summary, priority, patient_id, target_staff_id, created_by_type, created_by_id,
       related_entity_type, related_entity_id)
     VALUES (?, ?, ?, ?, ?, 'STAFF', ?, ?, ?)`,
    [type, summary, priority, patientId, doctorId, actorId, entityType, entityId || patientId]
  );
  return result.insertId;
}

async function insertReminder(connection, appointmentId, version, appointmentAt) {
  const reminderAt = reminderTimeForAppointment(appointmentAt);
  await connection.execute(
    `INSERT INTO appointment_reminders
      (appointment_id, schedule_version, scheduled_at, status)
     VALUES (?, ?, ?, 'PENDING')`,
    [appointmentId, version, reminderAt.toISOString().slice(0, 23).replace('T', ' ')]
  );
}

async function createConsultation(patientId, doctor, input) {
  const id = Number(patientId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid patient ID.');
  const notes = String(input.notes || '').trim();
  if (!notes || notes.length > 5000) throw new Error('Consultation notes are required and must be no more than 5000 characters.');
  const observations = String(input.observations || '').trim();
  const diagnosis = String(input.diagnosis || '').trim();
  const treatment = String(input.treatmentInstructions || '').trim();
  const symptoms = String(input.symptoms || '').trim();
  const clinicalFindings = String(input.clinicalFindings || '').trim();
  const prescribedMedication = String(input.prescribedMedication || '').trim();
  if ([observations, diagnosis, treatment, symptoms, clinicalFindings, prescribedMedication]
    .some(value => value.length > 3000)) {
    throw new Error('Consultation clinical fields must be no more than 3000 characters each.');
  }
  const idempotencyKey = input.idempotencyKey ? String(input.idempotencyKey).trim() : null;
  if (idempotencyKey && idempotencyKey.length > 64) {
    throw new Error('The consultation request identifier is invalid.');
  }
  const consultationAt = input.consultationAt
    ? toUtcSqlFromIst(input.consultationAt, { allowPast: true, label: 'consultation' })
    : new Date().toISOString().slice(0, 23).replace('T', ' ');
  let followUpAt = null;
  let followUpInstructions = null;
  if (input.followUpRequired === true) {
    followUpAt = validateAppointmentSlot(input.appointmentAt);
    followUpInstructions = normalizeInstructions(input.instructions);
  } else if (input.followUpRequired !== undefined && input.followUpRequired !== false) {
    throw new Error('Follow-up appointment selection must be true or false.');
  }
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    if (followUpAt) await lockDoctor(connection, doctor.id);
    const [patients] = await connection.execute(
      'SELECT id, name, patient_category FROM patients WHERE id = ? AND active = 1 AND assigned_doctor_id = ? FOR UPDATE',
      [id, doctor.id]
    );
    if (!patients.length) throw new Error('Patient was not found or is not assigned to you.');
    if (idempotencyKey) {
      const [existing] = await connection.execute(
        `SELECT c.id, a.id AS appointment_id
         FROM consultations c
         LEFT JOIN appointments a ON a.consultation_id = c.id
         WHERE c.idempotency_key = ? AND c.doctor_staff_id = ?
         LIMIT 1`,
        [idempotencyKey, doctor.id]
      );
      if (existing.length) {
        await connection.commit();
        return {
          consultationId: existing[0].id, eventId: null,
          appointmentId: existing[0].appointment_id || null,
          appointmentEventId: null, duplicate: true
        };
      }
    }
    if (followUpAt) await assertSlotAvailable(connection, doctor.id, followUpAt);
    const [result] = await connection.execute(
      `INSERT INTO consultations
        (patient_id, doctor_staff_id, doctor_name_snapshot, notes,
         observations, diagnosis, treatment_instructions,
         consultation_at, symptoms, clinical_findings, prescribed_medication, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, doctor.id, doctor.name, notes, observations || null, diagnosis || null, treatment || null,
        consultationAt, symptoms || null, clinicalFindings || null, prescribedMedication || null,
        idempotencyKey]
    );
    const eventId = await insertEvent(connection, {
      type: 'CONSULTATION_RECORDED',
      summary: `Consultation recorded for ${patients[0].name}.`,
      patientId: id, doctorId: doctor.id, actorId: doctor.id,
      entityType: 'CONSULTATION', entityId: result.insertId
    });
    let appointmentId = null;
    let appointmentEventId = null;
    if (followUpAt) {
      const [appointment] = await connection.execute(
        `INSERT INTO appointments
          (patient_id, doctor_staff_id, consultation_id, appointment_at,
           doctor_name_snapshot, instructions, priority_level, created_by_staff_id, created_by_name,
           updated_by_staff_id, updated_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, doctor.id, result.insertId, followUpAt, doctor.name,
          followUpInstructions, patients[0].patient_category === 'VIP' ? 'HIGH' : 'STANDARD',
          doctor.id, doctor.name, doctor.id, doctor.name]
      );
      appointmentId = appointment.insertId;
      await insertReminder(connection, appointmentId, 1, followUpAt);
      appointmentEventId = await insertEvent(connection, {
        type: 'APPOINTMENT_SCHEDULED',
        summary: `Follow-up appointment scheduled for ${patients[0].name}.`,
        patientId: id, doctorId: doctor.id, actorId: doctor.id,
        entityId: appointmentId,
        priority: patients[0].patient_category === 'VIP' ? 'HIGH' : 'NORMAL'
      });
    }
    await connection.commit();
    return { consultationId: result.insertId, eventId, appointmentId, appointmentEventId };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function listConsultations(patientId, doctorId) {
  const id = Number(patientId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid patient ID.');
  const [patients] = await db.execute(
    'SELECT id FROM patients WHERE id = ? AND active = 1 AND assigned_doctor_id = ?',
    [id, doctorId]
  );
  if (!patients.length) throw new Error('Patient was not found or is not assigned to you.');
  const [consultations] = await db.execute(
    `SELECT c.id, c.notes, c.observations, c.diagnosis, c.treatment_instructions,
            c.consultation_at, c.symptoms, c.clinical_findings, c.prescribed_medication,
            c.created_at, c.updated_at,
            COALESCE(s.name, c.doctor_name_snapshot) AS doctor_name
     FROM consultations c LEFT JOIN staff s ON s.id = c.doctor_staff_id
     WHERE c.patient_id = ?
     ORDER BY COALESCE(c.consultation_at, c.created_at) DESC`,
    [id]
  );
  return consultations;
}

async function createAppointment(patientId, doctor, input) {
  const id = Number(patientId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid patient ID.');
  const appointmentAt = validateAppointmentSlot(input.appointmentAt);
  const instructions = normalizeInstructions(input.instructions);
  const consultationId = input.consultationId ? Number(input.consultationId) : null;
  if (consultationId !== null && (!Number.isInteger(consultationId) || consultationId < 1)) {
    throw new Error('Choose a valid consultation.');
  }
  const idempotencyKey = input.idempotencyKey ? String(input.idempotencyKey).trim() : null;
  if (idempotencyKey && idempotencyKey.length > 64) {
    throw new Error('The appointment request identifier is invalid.');
  }
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    await lockDoctor(connection, doctor.id);
    const [patients] = await connection.execute(
      'SELECT id, name, patient_category FROM patients WHERE id = ? AND active = 1 AND assigned_doctor_id = ? FOR UPDATE',
      [id, doctor.id]
    );
    if (!patients.length) throw new Error('Patient was not found or is not assigned to you.');
    if (consultationId) {
      const [consultations] = await connection.execute(
        'SELECT id FROM consultations WHERE id = ? AND patient_id = ? AND doctor_staff_id = ?',
        [consultationId, id, doctor.id]
      );
      if (!consultations.length) throw new Error('Consultation was not found for this patient.');
    }
    if (idempotencyKey) {
      const [existing] = await connection.execute(
        'SELECT id FROM appointments WHERE idempotency_key = ? AND doctor_staff_id = ? LIMIT 1',
        [idempotencyKey, doctor.id]
      );
      if (existing.length) {
        await connection.commit();
        return { appointmentId: existing[0].id, eventId: null, duplicate: true };
      }
    }
    const [duplicates] = await connection.execute(
      `SELECT id FROM appointments
       WHERE patient_id = ? AND doctor_staff_id = ? AND appointment_at = ?
         AND status IN ('SCHEDULED', 'RESCHEDULED')
       LIMIT 1`,
      [id, doctor.id, appointmentAt]
    );
    if (duplicates.length) {
      throw new Error('An active appointment already exists at that date and time for this patient.');
    }
    await assertSlotAvailable(connection, doctor.id, appointmentAt);
    const [result] = await connection.execute(
      `INSERT INTO appointments
        (patient_id, doctor_staff_id, consultation_id, appointment_at,
         doctor_name_snapshot, instructions, priority_level, created_by_staff_id, created_by_name,
         updated_by_staff_id, updated_by_name, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, doctor.id, consultationId, appointmentAt, doctor.name,
        instructions, patients[0].patient_category === 'VIP' ? 'HIGH' : 'STANDARD',
        doctor.id, doctor.name, doctor.id, doctor.name, idempotencyKey]
    );
    await insertReminder(connection, result.insertId, 1, appointmentAt);
    const eventId = await insertEvent(connection, {
      type: 'APPOINTMENT_SCHEDULED',
      summary: `Follow-up appointment scheduled for ${patients[0].name}.`,
      patientId: id, doctorId: doctor.id, actorId: doctor.id,
      entityId: result.insertId,
      priority: patients[0].patient_category === 'VIP' ? 'HIGH' : 'NORMAL'
    });
    await connection.commit();
    return { appointmentId: result.insertId, eventId, reminderPolicy: '24 hours before; due immediately if scheduled with less than 24 hours notice.' };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

function dateTimeLocal(value) {
  const date = toUtcDate(value);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date);
  const part = type => parts.find(item => item.type === type)?.value || '00';
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}`;
}

async function listAvailableSlots(doctorId, fromValue) {
  const id = Number(doctorId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Choose a valid doctor.');
  const [doctors] = await db.execute(
    "SELECT id FROM staff WHERE id = ? AND role = 'DOCTOR' AND active = 1",
    [id]
  );
  if (!doctors.length) throw new Error('The selected doctor is not active.');
  return findAvailableSlots(db, id, fromValue, 5);
}

async function requestAppointment(patientId, receptionist, input) {
  const id = Number(patientId);
  const doctorId = Number(input.doctorId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid patient ID.');
  if (!Number.isInteger(doctorId) || doctorId < 1) throw new Error('Choose a valid doctor.');
  if (receptionist.role !== 'RECEPTIONIST' && receptionist.role !== 'ADMIN') {
    throw new Error('Only receptionists and administrators can schedule appointments.');
  }
  const idempotencyKey = String(input.idempotencyKey || '').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(idempotencyKey)) {
    throw new Error('The appointment request identifier is invalid.');
  }
  const preferredAt = toUtcSqlFromIst(input.appointmentAt, { label: 'preferred appointment' });
  const instructions = normalizeInstructions(input.instructions);
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [existing] = await connection.execute(
      'SELECT id, patient_id, doctor_staff_id, status, priority_level FROM appointments WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
      [idempotencyKey]
    );
    if (existing.length) {
      if (Number(existing[0].patient_id) !== id || Number(existing[0].doctor_staff_id) !== doctorId) {
        throw new Error('The appointment request identifier has already been used.');
      }
      await connection.commit();
      return {
        appointmentId: existing[0].id,
        status: existing[0].status,
        priorityLevel: existing[0].priority_level,
        duplicate: true
      };
    }

    const doctor = await lockDoctor(connection, doctorId);
    const [patients] = await connection.execute(
      `SELECT id, name, patient_category, assigned_doctor_id
       FROM patients WHERE id = ? AND active = 1 FOR UPDATE`,
      [id]
    );
    if (!patients.length) throw new Error('Patient was not found.');
    const patient = patients[0];
    if (Number(patient.assigned_doctor_id) !== doctorId) {
      throw new Error('Assign the selected doctor to this patient before scheduling.');
    }
    const [emergencies] = await connection.execute(
      `SELECT id FROM events
       WHERE patient_id = ? AND event_type IN ('EMERGENCY', 'EMERGENCY_REGISTERED')
         AND status <> 'RESOLVED' LIMIT 1`,
      [id]
    );
    if (emergencies.length) {
      throw new Error('This patient has an active emergency and must be handled through the emergency workflow.');
    }
    const slots = await findAvailableSlots(connection, doctorId, dateTimeLocal(preferredAt), 1);
    if (!slots.length) throw new Error('No suitable appointment slot is available in the next 30 days.');
    const priorityLevel = patient.patient_category === 'VIP' ? 'HIGH' : 'STANDARD';
    const [result] = await connection.execute(
      `INSERT INTO appointments
        (patient_id, doctor_staff_id, appointment_at, status, priority_level,
         doctor_name_snapshot, instructions, created_by_staff_id, created_by_name,
         updated_by_staff_id, updated_by_name, idempotency_key)
       VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, doctorId, preferredAt, priorityLevel, doctor.name,
        instructions, receptionist.id, receptionist.name, receptionist.id, receptionist.name,
        idempotencyKey]
    );
    const requestEventId = await insertEvent(connection, {
      type: patient.patient_category === 'VIP' ? 'VIP_APPOINTMENT_REQUESTED' : 'APPOINTMENT_REQUESTED',
      summary: `${patient.patient_category === 'VIP' ? 'VIP ' : ''}appointment requested for ${patient.name}.`,
      patientId: id,
      doctorId,
      actorId: receptionist.id,
      entityId: result.insertId,
      priority: patient.patient_category === 'VIP' ? 'HIGH' : 'NORMAL'
    });
    await connection.commit();
    return {
      appointmentId: result.insertId,
      eventId: requestEventId,
      status: 'PENDING',
      priorityLevel,
      duplicate: false
    };
  } catch (error) {
    await connection.rollback();
    if (error.code === 'ER_DUP_ENTRY') {
      const [duplicates] = await db.execute(
        'SELECT id, patient_id, doctor_staff_id, status, priority_level FROM appointments WHERE idempotency_key = ? LIMIT 1',
        [idempotencyKey]
      );
      if (duplicates.length && Number(duplicates[0].patient_id) === id &&
          Number(duplicates[0].doctor_staff_id) === doctorId) {
        return {
          appointmentId: duplicates[0].id,
          status: duplicates[0].status,
          priorityLevel: duplicates[0].priority_level,
          duplicate: true
        };
      }
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function processPendingAppointments() {
  const connection = await db.getConnection();
  try {
    const [pending] = await connection.execute(
      `SELECT a.id, a.patient_id, a.doctor_staff_id, a.appointment_at,
              a.priority_level, a.created_at, p.name AS patient_name,
              p.patient_category, p.assigned_doctor_id, a.created_by_staff_id,
              COALESCE(d.name, a.doctor_name_snapshot) AS doctor_name
       FROM appointments a
       JOIN patients p ON p.id = a.patient_id
       JOIN staff d ON d.id = a.doctor_staff_id AND d.role = 'DOCTOR' AND d.active = 1
       WHERE a.status = 'PENDING'
       ORDER BY a.created_at, a.id
       LIMIT 500`
    );
    if (!pending.length) return false;
    const now = new Date();
    pending.sort((left, right) => {
      const leftPriority = left.priority_level === 'HIGH' ||
        priorityForRequest(left.patient_category, left.created_at, now) === 'HIGH' ? 0 : 1;
      const rightPriority = right.priority_level === 'HIGH' ||
        priorityForRequest(right.patient_category, right.created_at, now) === 'HIGH' ? 0 : 1;
      return leftPriority - rightPriority ||
        toUtcDate(left.created_at).getTime() - toUtcDate(right.created_at).getTime() ||
        Number(left.id) - Number(right.id);
    });

    let selectedDoctorId = null;
    for (const request of pending) {
      if (!request.doctor_staff_id ||
          Number(request.assigned_doctor_id) !== Number(request.doctor_staff_id)) continue;
      const slots = await findAvailableSlots(
        connection, request.doctor_staff_id, dateTimeLocal(request.appointment_at), 1
      );
      if (slots.length) {
        selectedDoctorId = request.doctor_staff_id;
        break;
      }
    }
    if (!selectedDoctorId) return false;

    await connection.beginTransaction();
    await lockDoctor(connection, selectedDoctorId);
    const [doctorRequests] = await connection.execute(
      `SELECT a.id, a.patient_id, a.doctor_staff_id, a.appointment_at,
              a.priority_level, a.created_at, p.name AS patient_name,
              p.patient_category, p.assigned_doctor_id, a.created_by_staff_id,
              a.created_by_name, COALESCE(d.name, a.doctor_name_snapshot) AS doctor_name
       FROM appointments a
       JOIN patients p ON p.id = a.patient_id
       JOIN staff d ON d.id = a.doctor_staff_id AND d.role = 'DOCTOR' AND d.active = 1
       WHERE a.status = 'PENDING' AND a.doctor_staff_id = ?
         AND p.assigned_doctor_id = a.doctor_staff_id
       ORDER BY a.created_at, a.id FOR UPDATE`,
      [selectedDoctorId]
    );
    doctorRequests.sort((left, right) => {
      const leftPriority = left.priority_level === 'HIGH' ||
        priorityForRequest(left.patient_category, left.created_at, now) === 'HIGH' ? 0 : 1;
      const rightPriority = right.priority_level === 'HIGH' ||
        priorityForRequest(right.patient_category, right.created_at, now) === 'HIGH' ? 0 : 1;
      return leftPriority - rightPriority ||
        toUtcDate(left.created_at).getTime() - toUtcDate(right.created_at).getTime() ||
        Number(left.id) - Number(right.id);
    });

    for (const request of doctorRequests) {
      const slots = await findAvailableSlots(
        connection, selectedDoctorId, dateTimeLocal(request.appointment_at), 1
      );
      if (!slots.length) continue;
      const priorityLevel = request.priority_level === 'HIGH' ||
        priorityForRequest(request.patient_category, request.created_at, now) === 'HIGH'
        ? 'HIGH' : 'STANDARD';
      const appointmentAt = toUtcSqlFromIst(slots[0].appointmentAt, { allowPast: true });
      const [updated] = await connection.execute(
        `UPDATE appointments
         SET appointment_at = ?, status = 'SCHEDULED', priority_level = ?,
             updated_by_staff_id = created_by_staff_id,
             updated_by_name = created_by_name, updated_at = UTC_TIMESTAMP(3)
         WHERE id = ? AND status = 'PENDING'`,
        [appointmentAt, priorityLevel, request.id]
      );
      if (!updated.affectedRows) continue;
      await insertReminder(connection, request.id, 1, appointmentAt);
      await insertEvent(connection, {
        type: 'APPOINTMENT_SCHEDULED',
        summary: `Appointment scheduled for ${request.patient_name} with Dr. ${request.doctor_name}.`,
        patientId: request.patient_id,
        doctorId: selectedDoctorId,
        actorId: request.created_by_staff_id || selectedDoctorId,
        entityId: request.id,
        priority: priorityLevel === 'HIGH' ? 'HIGH' : 'NORMAL'
      });
      await connection.commit();
      return true;
    }
    await connection.commit();
    return false;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function rescheduleAppointment(appointmentId, doctor, input) {
  const id = Number(appointmentId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid appointment ID.');
  const appointmentAt = validateAppointmentSlot(input.appointmentAt);
  const instructions = normalizeInstructions(input.instructions);
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    await lockDoctor(connection, doctor.id);
    const [appointments] = await connection.execute(
      `SELECT a.id, a.patient_id, a.status, a.reminder_version, p.name, p.patient_category
       FROM appointments a JOIN patients p ON p.id = a.patient_id
       WHERE a.id = ? AND a.doctor_staff_id = ? AND p.assigned_doctor_id = ? FOR UPDATE`,
      [id, doctor.id, doctor.id]
    );
    if (!appointments.length) throw new Error('Appointment was not found or is not assigned to you.');
    const appointment = appointments[0];
    if (!['SCHEDULED', 'RESCHEDULED'].includes(appointment.status)) {
      throw new Error('Only an active appointment can be rescheduled.');
    }
    await assertSlotAvailable(connection, doctor.id, appointmentAt, id);
    const version = Number(appointment.reminder_version) + 1;
    await connection.execute(
      `UPDATE appointment_reminders SET status = 'CANCELLED', updated_at = UTC_TIMESTAMP(3)
       WHERE appointment_id = ? AND status IN ('PENDING', 'SENDING')`,
      [id]
    );
    await connection.execute(
      `UPDATE appointments SET appointment_at = ?, instructions = ?, status = 'RESCHEDULED',
         priority_level = ?, reminder_version = ?, updated_by_staff_id = ?, updated_by_name = ? WHERE id = ?`,
      [appointmentAt, instructions, appointment.patient_category === 'VIP' ? 'HIGH' : 'STANDARD',
        version, doctor.id, doctor.name, id]
    );
    await insertReminder(connection, id, version, appointmentAt);
    const eventId = await insertEvent(connection, {
      type: 'APPOINTMENT_RESCHEDULED',
      summary: `Follow-up appointment rescheduled for ${appointment.name}.`,
      patientId: appointment.patient_id, doctorId: doctor.id, actorId: doctor.id,
      entityId: id,
      priority: appointment.patient_category === 'VIP' ? 'HIGH' : 'NORMAL'
    });
    await connection.commit();
    return { appointmentId: id, eventId, reminderPolicy: '24 hours before; due immediately if rescheduled with less than 24 hours notice.' };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function cancelAppointment(appointmentId, doctor) {
  const id = Number(appointmentId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid appointment ID.');
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [appointments] = await connection.execute(
      `SELECT a.id, a.patient_id, a.status, p.name
       FROM appointments a JOIN patients p ON p.id = a.patient_id
       WHERE a.id = ? AND a.doctor_staff_id = ? AND p.assigned_doctor_id = ? FOR UPDATE`,
      [id, doctor.id, doctor.id]
    );
    if (!appointments.length) throw new Error('Appointment was not found or is not assigned to you.');
    const appointment = appointments[0];
    if (!['SCHEDULED', 'RESCHEDULED'].includes(appointment.status)) {
      throw new Error('Only an active appointment can be cancelled.');
    }
    await connection.execute(
      `UPDATE appointments SET status = 'CANCELLED',
         updated_by_staff_id = ?, updated_by_name = ? WHERE id = ?`,
      [doctor.id, doctor.name, id]
    );
    await connection.execute(
      `UPDATE appointment_reminders SET status = 'CANCELLED', updated_at = UTC_TIMESTAMP(3)
       WHERE appointment_id = ? AND status IN ('PENDING', 'SENDING')`,
      [id]
    );
    const eventId = await insertEvent(connection, {
      type: 'APPOINTMENT_CANCELLED',
      summary: `Follow-up appointment cancelled for ${appointment.name}.`,
      patientId: appointment.patient_id, doctorId: doctor.id, actorId: doctor.id,
      entityId: id
    });
    await connection.commit();
    return { appointmentId: id, eventId };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

const appointmentSelect = `
  SELECT a.id, a.patient_id, p.patient_code, p.name AS patient_name,
         p.patient_category, a.priority_level,
         a.doctor_staff_id, COALESCE(d.name, a.doctor_name_snapshot) AS doctor_name,
         a.appointment_at, a.status,
         a.instructions, a.created_at, a.updated_at, r.status AS reminder_status,
         r.email_status AS reminder_email_status, r.scheduled_at AS reminder_scheduled_at,
         r.attempt_count AS reminder_attempt_count, r.last_error AS reminder_error
  FROM appointments a
  JOIN patients p ON p.id = a.patient_id
  LEFT JOIN staff d ON d.id = a.doctor_staff_id
  LEFT JOIN appointment_reminders r
    ON r.appointment_id = a.id AND r.schedule_version = a.reminder_version`;

async function listForDoctor(doctorId) {
  const [appointments] = await db.execute(
    `${appointmentSelect}
     WHERE a.doctor_staff_id = ? AND p.assigned_doctor_id = ?
     ORDER BY CASE WHEN a.status = 'PENDING' THEN 0 ELSE 1 END,
       CASE WHEN a.priority_level = 'HIGH' THEN 0 ELSE 1 END,
       a.appointment_at ASC LIMIT 500`,
    [doctorId, doctorId]
  );
  return appointments;
}

async function listForReception() {
  const [appointments] = await db.execute(
    `${appointmentSelect}
     ORDER BY CASE WHEN a.status = 'PENDING' THEN 0 ELSE 1 END,
       CASE WHEN a.priority_level = 'HIGH' THEN 0 ELSE 1 END,
       a.appointment_at ASC LIMIT 500`
  );
  return appointments;
}

async function listForPatient(patientId) {
  const [appointments] = await db.execute(
    `SELECT a.id, a.appointment_at, a.status, a.instructions,
            COALESCE(d.name, a.doctor_name_snapshot) AS doctor_name, ? AS hospital_name,
            r.status AS reminder_status, r.scheduled_at AS reminder_scheduled_at,
            r.email_status AS reminder_email_status
     FROM appointments a
     LEFT JOIN staff d ON d.id = a.doctor_staff_id
     LEFT JOIN appointment_reminders r
       ON r.appointment_id = a.id AND r.schedule_version = a.reminder_version
     WHERE a.patient_id = ? AND a.appointment_at >= UTC_TIMESTAMP(3)
      AND a.status IN ('PENDING', 'SCHEDULED', 'RESCHEDULED')
     ORDER BY a.appointment_at`,
    [HOSPITAL_NAME, patientId]
  );
  return appointments;
}

async function processOneDueReminder() {
  const connection = await db.getConnection();
  let reminder;
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      `SELECT r.id, r.appointment_id, r.schedule_version, r.status AS reminder_status,
              a.reminder_version, a.status AS appointment_status, a.appointment_at,
              a.patient_id, a.doctor_staff_id, a.instructions, p.name AS patient_name, p.email,
              COALESCE(d.name, a.doctor_name_snapshot) AS doctor_name
       FROM appointment_reminders r
       JOIN appointments a ON a.id = r.appointment_id
       JOIN patients p ON p.id = a.patient_id
       LEFT JOIN staff d ON d.id = a.doctor_staff_id
       WHERE r.status = 'PENDING' AND r.scheduled_at <= UTC_TIMESTAMP(3)
       ORDER BY r.scheduled_at, r.id LIMIT 1 FOR UPDATE SKIP LOCKED`
    );
    if (!rows.length) {
      await connection.commit();
      return false;
    }
    reminder = rows[0];
    if (!['SCHEDULED', 'RESCHEDULED'].includes(reminder.appointment_status) ||
        Number(reminder.schedule_version) !== Number(reminder.reminder_version)) {
      await connection.execute(
        "UPDATE appointment_reminders SET status = 'CANCELLED' WHERE id = ? AND status = 'PENDING'",
        [reminder.id]
      );
      await connection.commit();
      return true;
    }
    const eventId = await insertEvent(connection, {
      type: 'APPOINTMENT_REMINDER_DUE',
      summary: `Appointment reminder due for ${reminder.patient_name} on ${formatAppointmentTime(reminder.appointment_at)}.`,
      patientId: reminder.patient_id,
      doctorId: reminder.doctor_staff_id,
      actorId: reminder.doctor_staff_id,
      entityType: 'APPOINTMENT_REMINDER',
      entityId: reminder.id
    });
    await connection.execute(
      `INSERT IGNORE INTO patient_notifications (patient_id, event_id, title, message)
       VALUES (?, ?, 'Appointment reminder',
         CONCAT('Your appointment with Dr. ', ?, ' is scheduled for ', ?, ' at ', ?,
           '. ', COALESCE(?, '')))`,
      [reminder.patient_id, eventId, reminder.doctor_name,
        formatAppointmentTime(reminder.appointment_at), HOSPITAL_NAME,
        reminder.instructions || null]
    );
    await connection.execute(
      `UPDATE appointment_reminders SET status = 'SENDING', attempt_count = attempt_count + 1,
         last_attempt_at = UTC_TIMESTAMP(3), event_id = ?, email_status = 'NOT_ATTEMPTED',
         last_error = NULL WHERE id = ? AND status = 'PENDING'`,
      [eventId, reminder.id]
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }

  let emailStatus = 'NOT_CONFIGURED';
  let emailError = null;
  if (isEmailConfigured() && reminder.email) {
    const [eligible] = await db.execute(
      `SELECT r.id FROM appointment_reminders r
       JOIN appointments a ON a.id = r.appointment_id
       WHERE r.id = ? AND r.status = 'SENDING'
         AND a.status IN ('SCHEDULED', 'RESCHEDULED')
         AND r.schedule_version = a.reminder_version`,
      [reminder.id]
    );
    if (!eligible.length) return true;
    try {
      await sendNotificationEmail({
        to: reminder.email,
        subject: `Appointment reminder - ${HOSPITAL_NAME}`,
        text: `Hello ${reminder.patient_name},\n\nThis is a reminder of your appointment with Dr. ${reminder.doctor_name} at ${HOSPITAL_NAME} on ${formatAppointmentTime(reminder.appointment_at)}.\n${reminder.instructions ? `Instructions: ${reminder.instructions}\n` : ''}\nPlease contact the hospital if you need assistance.`
      });
      emailStatus = 'SENT';
    } catch (error) {
      emailStatus = 'FAILED';
      emailError = `Email delivery failed${error.code ? ` (${String(error.code).slice(0, 80)})` : ''}. An in-app reminder was saved.`;
    }
  } else {
    emailError = reminder.email
      ? 'Email is not configured; the in-app reminder was saved.'
      : 'Patient email is unavailable; the in-app reminder was saved.';
  }

  const statusEvent = emailStatus === 'FAILED'
    ? 'APPOINTMENT_REMINDER_FAILED'
    : 'APPOINTMENT_REMINDER_SENT';
  const statusEventSummary = emailStatus === 'FAILED'
    ? `Appointment reminder email failed for ${reminder.patient_name}; an in-app reminder was saved.`
    : `Appointment reminder sent in-app${emailStatus === 'SENT' ? ' and by email' : ''} for ${reminder.patient_name}.`;
  const resultConnection = await db.getConnection();
  try {
    await resultConnection.beginTransaction();
    const [updated] = await resultConnection.execute(
      `UPDATE appointment_reminders SET status = 'SENT', email_status = ?,
         sent_at = UTC_TIMESTAMP(3), last_error = ? WHERE id = ? AND status = 'SENDING'`,
      [emailStatus, emailError, reminder.id]
    );
    if (updated.affectedRows) {
      const [eventResult] = await resultConnection.execute(
        `INSERT INTO events
          (event_type, summary, patient_id, target_staff_id, created_by_type, created_by_id,
           related_entity_type, related_entity_id)
         VALUES (?, ?, ?, ?, 'STAFF', ?, 'APPOINTMENT_REMINDER', ?)`,
        [statusEvent, statusEventSummary, reminder.patient_id,
          reminder.doctor_staff_id, reminder.doctor_staff_id, reminder.id]
      );
      await resultConnection.execute(
        'UPDATE appointment_reminders SET result_event_id = ? WHERE id = ?',
        [eventResult.insertId, reminder.id]
      );
    }
    await resultConnection.commit();
  } catch (error) {
    await resultConnection.rollback();
    throw error;
  } finally {
    resultConnection.release();
  }
  return true;
}

async function monitorAppointmentReminders() {
  let processed = 0;
  while (processed < 50 && await processOneDueReminder()) processed += 1;
  return processed;
}

async function recoverInterruptedReminders() {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      `SELECT r.id, r.event_id, a.patient_id, a.doctor_staff_id,
              COALESCE(d.name, a.doctor_name_snapshot) AS doctor_name,
              p.name AS patient_name
       FROM appointment_reminders r
       JOIN appointments a ON a.id = r.appointment_id
       JOIN patients p ON p.id = a.patient_id
       LEFT JOIN staff d ON d.id = a.doctor_staff_id
       WHERE r.status = 'SENDING' FOR UPDATE`
    );
    for (const reminder of rows) {
      if (!reminder.event_id || !reminder.doctor_staff_id) {
        await connection.execute(
          `UPDATE appointment_reminders SET status = 'FAILED',
             last_error = 'Reminder was interrupted before delivery could be confirmed.'
           WHERE id = ? AND status = 'SENDING'`,
          [reminder.id]
        );
        continue;
      }
      const statusEvent = 'APPOINTMENT_REMINDER_FAILED';
      const statusSummary = `Appointment reminder email outcome could not be confirmed after restart for ${reminder.patient_name}; an in-app reminder was saved.`;
      const [eventResult] = await connection.execute(
        `INSERT INTO events
          (event_type, summary, patient_id, target_staff_id, created_by_type, created_by_id,
           related_entity_type, related_entity_id)
         VALUES (?, ?, ?, ?, 'STAFF', ?, 'APPOINTMENT_REMINDER', ?)`,
        [statusEvent, statusSummary, reminder.patient_id, reminder.doctor_staff_id,
          reminder.doctor_staff_id, reminder.id]
      );
      await connection.execute(
        `UPDATE appointment_reminders SET status = 'SENT',
           email_status = IF(email_status = 'NOT_ATTEMPTED', 'FAILED', email_status),
           sent_at = COALESCE(sent_at, last_attempt_at), result_event_id = ?,
           last_error = COALESCE(last_error,
             'In-app reminder was saved; email delivery outcome could not be confirmed after restart.')
         WHERE id = ? AND status = 'SENDING'`,
        [eventResult.insertId, reminder.id]
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

module.exports = {
  toUtcSqlFromIst, reminderTimeForAppointment, formatAppointmentTime,
  createConsultation, listConsultations, createAppointment, requestAppointment,
  listAvailableSlots, processPendingAppointments, businessDaysWaiting, priorityForRequest,
  rescheduleAppointment, cancelAppointment, listForDoctor,
  listForReception, listForPatient, monitorAppointmentReminders,
  recoverInterruptedReminders, HOSPITAL_NAME
};
