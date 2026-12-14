const db = require('../config/db');
const notifications = require('./notificationService');
const liveUpdates = require('./liveUpdateService');
const backgroundEmail = require('./backgroundEmailQueue');

const EVENT_TYPES = new Set([
  'EMERGENCY', 'VITALS_ALERT', 'PATIENT_ADMITTED', 'APPOINTMENT_REQUEST',
  'RESOURCE_REQUEST', 'GENERAL'
]);
const PRIORITIES = new Set(['LOW', 'NORMAL', 'HIGH', 'URGENT', 'CRITICAL']);
const ROLE_MAP = {
  EMERGENCY: ['ADMIN', 'EMERGENCY_STAFF', 'DOCTOR'],
  VITALS_ALERT: ['ADMIN', 'DOCTOR', 'NURSE'],
  PATIENT_ADMITTED: ['ADMIN', 'DOCTOR', 'NURSE', 'RECEPTIONIST'],
  APPOINTMENT_REQUEST: ['ADMIN', 'RECEPTIONIST', 'DOCTOR'],
  RESOURCE_REQUEST: ['ADMIN', 'NURSE'],
  GENERAL: ['ADMIN'],
  PATIENT_REGISTERED: ['ADMIN', 'RECEPTIONIST'],
  DOCTOR_ASSIGNED: ['ADMIN', 'RECEPTIONIST', 'NURSE', 'DOCTOR'],
  WARD_ASSIGNED: ['ADMIN', 'RECEPTIONIST', 'NURSE', 'DOCTOR'],
  BED_ASSIGNED: ['ADMIN', 'RECEPTIONIST', 'NURSE', 'DOCTOR'],
  EMERGENCY_REGISTERED: ['ADMIN', 'RECEPTIONIST', 'NURSE', 'EMERGENCY_STAFF', 'DOCTOR'],
  BLOOD_TEST_REQUESTED: ['ADMIN', 'DOCTOR', 'NURSE'],
  SAMPLE_COLLECTED: ['ADMIN', 'DOCTOR', 'NURSE'],
  TEST_PROCESSING: ['ADMIN', 'DOCTOR', 'NURSE'],
  RESULT_AVAILABLE: ['ADMIN', 'DOCTOR', 'NURSE']
};
Object.assign(ROLE_MAP, {
  PATIENT_DETAILS_UPDATED: ['ADMIN', 'RECEPTIONIST'],
  VIP_PATIENT_REGISTERED: ['ADMIN', 'RECEPTIONIST'],
  PATIENT_CATEGORY_UPDATED: ['ADMIN', 'RECEPTIONIST'],
  APPOINTMENT_REQUESTED: ['ADMIN', 'RECEPTIONIST', 'DOCTOR'],
  VIP_APPOINTMENT_REQUESTED: ['ADMIN', 'RECEPTIONIST', 'DOCTOR'],
  APPOINTMENT_PRIORITY_ASSIGNED: ['ADMIN', 'RECEPTIONIST', 'DOCTOR'],
  APPOINTMENT_SCHEDULED: ['ADMIN', 'RECEPTIONIST', 'DOCTOR'],
  BED_VACATING_RECORDED: ['ADMIN', 'NURSE', 'RECEPTIONIST', 'DOCTOR'],
  PATIENT_DISCHARGE_RECORDED: ['ADMIN', 'NURSE', 'RECEPTIONIST', 'DOCTOR'],
  BED_CLEANING_REQUIRED: ['ADMIN', 'NURSE', 'RECEPTIONIST'],
  BED_AVAILABLE: ['ADMIN', 'NURSE', 'RECEPTIONIST'],
  CONSULTATION_RECORDED: ['ADMIN', 'DOCTOR'],
  FOLLOW_UP_SCHEDULED: ['ADMIN', 'DOCTOR', 'RECEPTIONIST'],
  APPOINTMENT_RESCHEDULED: ['ADMIN', 'DOCTOR', 'RECEPTIONIST'],
  APPOINTMENT_CANCELLED: ['ADMIN', 'DOCTOR', 'RECEPTIONIST'],
  APPOINTMENT_REMINDER_DUE: ['ADMIN', 'DOCTOR', 'RECEPTIONIST'],
  APPOINTMENT_REMINDER_SENT: ['ADMIN', 'DOCTOR', 'RECEPTIONIST'],
  APPOINTMENT_REMINDER_FAILED: ['ADMIN', 'DOCTOR', 'RECEPTIONIST'],
  BLOOD_REQUEST_CREATED: ['ADMIN', 'DOCTOR', 'NURSE', 'BLOOD_BANK_STAFF'],
  BLOOD_REQUEST_ACKNOWLEDGED: ['ADMIN', 'DOCTOR', 'NURSE', 'BLOOD_BANK_STAFF'],
  BLOOD_SAMPLE_COLLECTION_DUE: ['ADMIN', 'NURSE'],
  BLOOD_SAMPLE_COLLECTED: ['ADMIN', 'NURSE', 'BLOOD_BANK_STAFF'],
  BLOOD_SAMPLE_DISPATCHED: ['ADMIN', 'NURSE', 'BLOOD_BANK_STAFF'],
  BLOOD_SAMPLE_RECEIVED: ['ADMIN', 'DOCTOR', 'NURSE', 'BLOOD_BANK_STAFF'],
  BLOOD_SAMPLE_REJECTED: ['ADMIN', 'DOCTOR', 'NURSE', 'BLOOD_BANK_STAFF'],
  BLOOD_TEST_STARTED: ['ADMIN', 'DOCTOR', 'BLOOD_BANK_STAFF'],
  BLOOD_TEST_RESULT_READY: ['ADMIN', 'DOCTOR', 'BLOOD_BANK_STAFF'],
  BLOOD_TEST_RESULT_PUBLISHED: ['ADMIN', 'DOCTOR', 'BLOOD_BANK_STAFF'],
  BLOOD_REQUEST_OVERDUE: ['ADMIN', 'DOCTOR', 'NURSE', 'BLOOD_BANK_STAFF'],
  BLOOD_STOCK_LOW: ['ADMIN', 'BLOOD_BANK_STAFF'],
  BLOOD_UNIT_EXPIRING: ['ADMIN', 'BLOOD_BANK_STAFF'],
  BLOOD_UNIT_EXPIRED: ['ADMIN', 'BLOOD_BANK_STAFF'],
  BLOOD_UNIT_RESERVED: ['ADMIN', 'BLOOD_BANK_STAFF', 'DOCTOR'],
  BLOOD_UNIT_ISSUED: ['ADMIN', 'BLOOD_BANK_STAFF', 'DOCTOR', 'NURSE'],
  OUTPATIENT_ALLOCATED: ['ADMIN', 'RECEPTIONIST', 'DOCTOR'],
  INPATIENT_ADMITTED: ['ADMIN', 'RECEPTIONIST', 'DOCTOR', 'NURSE'],
  NURSE_ASSIGNMENT_CHANGED: ['ADMIN', 'NURSE']
});
const ASSIGNED_DOCTOR_EVENTS = new Set([
  'DOCTOR_ASSIGNED', 'WARD_ASSIGNED', 'BED_ASSIGNED', 'EMERGENCY_REGISTERED',
  'BLOOD_TEST_REQUESTED', 'SAMPLE_COLLECTED', 'TEST_PROCESSING', 'RESULT_AVAILABLE',
  'BED_VACATING_RECORDED', 'PATIENT_DISCHARGE_RECORDED',
  'BED_CLEANING_REQUIRED', 'BED_AVAILABLE',
  'CONSULTATION_RECORDED', 'FOLLOW_UP_SCHEDULED', 'APPOINTMENT_RESCHEDULED',
  'APPOINTMENT_REQUESTED', 'VIP_APPOINTMENT_REQUESTED',
  'APPOINTMENT_PRIORITY_ASSIGNED', 'APPOINTMENT_SCHEDULED',
  'APPOINTMENT_CANCELLED', 'APPOINTMENT_REMINDER_DUE', 'APPOINTMENT_REMINDER_SENT',
  'APPOINTMENT_REMINDER_FAILED',
  'BLOOD_REQUEST_CREATED', 'BLOOD_REQUEST_ACKNOWLEDGED', 'BLOOD_SAMPLE_RECEIVED',
  'BLOOD_SAMPLE_REJECTED', 'BLOOD_TEST_STARTED', 'BLOOD_TEST_RESULT_READY',
  'BLOOD_TEST_RESULT_PUBLISHED', 'BLOOD_UNIT_RESERVED', 'BLOOD_UNIT_ISSUED',
  'OUTPATIENT_ALLOCATED', 'INPATIENT_ADMITTED'
]);

function validateEvent(input) {
  input = input && typeof input === 'object' ? input : {};
  const eventType = String(input.eventType || '').trim().toUpperCase();
  const summary = String(input.summary || '').trim();
  const priority = String(input.priority || 'NORMAL').trim().toUpperCase();
  if (!EVENT_TYPES.has(eventType)) throw new Error('Choose a valid event type.');
  if (summary.length < 5 || summary.length > 500) {
    throw new Error('Summary must be between 5 and 500 characters.');
  }
  if (!PRIORITIES.has(priority)) throw new Error('Choose a valid priority.');
  const hasPatientId = input.patientId !== undefined && input.patientId !== null && input.patientId !== '';
  const patientId = hasPatientId ? Number(input.patientId) : null;
  if (patientId !== null && (!Number.isInteger(patientId) || patientId < 1)) {
    throw new Error('Patient ID must be a positive integer.');
  }
  return { eventType, summary, priority, patientId };
}

async function createEvent(input, creator, targetStaffId = null) {
  const event = validateEvent(input);
  let eventType = event.eventType;
  let priority = event.priority;
  if (event.patientId) {
    const [patients] = await db.execute(
      'SELECT id, assigned_doctor_id, ward_name, bed_name, patient_category FROM patients WHERE id = ? AND active = 1',
      [event.patientId]
    );
    if (!patients.length) throw new Error('Patient was not found.');
    const patient = patients[0];
    if (creator.type === 'STAFF' && creator.role === 'DOCTOR' &&
        Number(patient.assigned_doctor_id) !== Number(creator.id)) {
      throw new Error('Patient is not assigned to you.');
    }
    if (creator.type === 'STAFF' && creator.role === 'NURSE' &&
        !patient.ward_name && !patient.bed_name) {
      throw new Error('Patient has no ward assignment.');
    }
    if (creator.type === 'STAFF' && creator.role === 'EMERGENCY_STAFF') {
      const [emergencies] = await db.execute(
        "SELECT id FROM events WHERE patient_id = ? AND event_type = 'EMERGENCY_REGISTERED' LIMIT 1",
        [event.patientId]
      );
      if (!emergencies.length) throw new Error('Patient has no emergency registration.');
    }
    if (eventType === 'APPOINTMENT_REQUEST') {
      const isVip = patient.patient_category === 'VIP';
      eventType = isVip ? 'VIP_APPOINTMENT_REQUESTED' : 'APPOINTMENT_REQUESTED';
      priority = isVip ? 'HIGH' : 'NORMAL';
      targetStaffId = targetStaffId || patient.assigned_doctor_id;
    }
  }
  const [result] = await db.execute(
    `INSERT INTO events
      (event_type, summary, priority, patient_id, target_staff_id,
       created_by_type, created_by_id, related_entity_type, related_entity_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [eventType, event.summary, priority, event.patientId, targetStaffId,
      creator.type, creator.id, event.patientId ? 'PATIENT' : null, event.patientId]
  );
  return { id: result.insertId, ...event, eventType, priority, targetStaffId, status: 'PENDING' };
}

function rolesForEvent(role) {
  return Object.entries(ROLE_MAP)
    .filter(([, roles]) => roles.includes(role))
    .map(([type]) => type);
}

async function listForRole(role, isAdmin = false, staffId = null) {
  const types = isAdmin ? [] : rolesForEvent(role);
  const roleFilter = types.length ? `WHERE e.event_type IN (${types.map(() => '?').join(', ')})` : '';
  const doctorFilter = role === 'DOCTOR'
    ? ` ${types.length ? 'AND' : 'WHERE'} (e.event_type NOT IN (${[...ASSIGNED_DOCTOR_EVENTS].map(() => '?').join(', ')}) OR e.target_staff_id = ?)`
    : '';
  const nurseFilter = role === 'NURSE' && !isAdmin && staffId
    ? ` ${types.length || doctorFilter ? 'AND' : 'WHERE'} (
        e.target_nurse_id = ? OR (
          e.target_nurse_id IS NULL AND (
            e.patient_id IS NULL OR EXISTS (
              SELECT 1 FROM bed_assignments ba
              JOIN nurse_assignment_beds nab ON nab.bed_id = ba.bed_id AND nab.ended_at IS NULL
              JOIN nurse_assignments na ON na.id = nab.assignment_id AND na.status = 'ACTIVE'
              WHERE ba.patient_id = e.patient_id AND ba.cleared_at IS NULL
                AND na.nurse_staff_id = ?
            )
          )
        )
      )`
    : '';
  const where = `${roleFilter}${doctorFilter}${nurseFilter}`;
  const params = role === 'DOCTOR'
    ? [...types, ...ASSIGNED_DOCTOR_EVENTS, staffId]
    : role === 'NURSE' && !isAdmin && staffId
      ? [...types, staffId, staffId]
      : types;
  const [rows] = await db.execute(
    `SELECT e.id, e.event_type, e.summary, e.priority, e.status, e.patient_id,
            e.target_staff_id, e.target_nurse_id, e.created_by_type, e.created_at, e.updated_at,
            p.patient_code, p.name AS patient_name
     FROM events e LEFT JOIN patients p ON p.id = e.patient_id
     ${where} ORDER BY e.created_at DESC LIMIT 200`,
    params
  );
  return rows;
}

async function updateStatus(eventId, status, role, isAdmin = false, staffId = null) {
  const allowed = new Set(['ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED']);
  if (!allowed.has(status)) throw new Error('Choose a valid event status.');
  const types = isAdmin ? [] : rolesForEvent(role);
  const typeFilter = types.length ? `AND event_type IN (${types.map(() => '?').join(', ')})` : '';
  const doctorFilter = role === 'DOCTOR' && !isAdmin
    ? `AND (event_type NOT IN (${[...ASSIGNED_DOCTOR_EVENTS].map(() => '?').join(', ')}) OR target_staff_id = ?)`
    : '';
  const doctorParams = role === 'DOCTOR' && !isAdmin ? [...ASSIGNED_DOCTOR_EVENTS, staffId] : [];
  const nurseFilter = role === 'NURSE' && !isAdmin && staffId
    ? 'AND (target_nurse_id IS NULL OR target_nurse_id = ?)'
    : '';
  if (nurseFilter) doctorParams.push(staffId);
  const completionColumn = {
    ACKNOWLEDGED: 'acknowledged_at',
    IN_PROGRESS: 'in_progress_at',
    RESOLVED: 'workflow_completed_at'
  }[status];
  const [result] = await db.execute(
    `UPDATE events SET status = ?,
       ${completionColumn} = COALESCE(${completionColumn}, UTC_TIMESTAMP(3)),
       updated_at = CURRENT_TIMESTAMP
     WHERE id = ? ${typeFilter} ${doctorFilter} ${nurseFilter} AND status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS')`,
    [status, eventId, ...types, ...doctorParams]
  );
  if (!result.affectedRows) {
    const [events] = await db.execute(
      `SELECT status FROM events WHERE id = ? ${typeFilter} ${doctorFilter} ${nurseFilter}`,
      [eventId, ...types, ...doctorParams]
    );
    if (!events.length || events[0].status !== status) {
      throw new Error('Event not found or not assigned to your role.');
    }
  }
  const [updatedEvents] = await db.execute(
    'SELECT event_type, patient_id, target_staff_id, previous_staff_id FROM events WHERE id = ?',
    [eventId]
  );
  if (updatedEvents.length) {
    const event = updatedEvents[0];
    liveUpdates.publishUpdate({
      type: event.event_type,
      eventId,
      patientId: event.patient_id,
      targetStaffId: event.target_staff_id,
      previousStaffId: event.previous_staff_id,
      requiresAssignedDoctor: ASSIGNED_DOCTOR_EVENTS.has(event.event_type),
      roles: ROLE_MAP[event.event_type] || []
    });
  }
}

async function processPendingEvents() {
  const claimConnection = await db.getConnection();
  let event;
  let attemptNumber;
  try {
    await claimConnection.beginTransaction();
    const [events] = await claimConnection.query(
      `SELECT id, event_type, summary,
          CASE
            WHEN event_type IN ('APPOINTMENT_REQUESTED', 'VIP_APPOINTMENT_REQUESTED')
              AND priority = 'NORMAL'
              AND DATEDIFF(DATE(CONVERT_TZ(UTC_TIMESTAMP(3), '+00:00', '+05:30')),
                           DATE(CONVERT_TZ(created_at, '+00:00', '+05:30'))) >= 7
            THEN 'HIGH'
            ELSE priority
          END AS priority,
          patient_id, target_staff_id,
          target_nurse_id, previous_staff_id, processing_attempts
       FROM events
       WHERE status = 'PENDING' AND processing_status = 'PENDING'
       ORDER BY FIELD(
         CASE
           WHEN event_type IN ('APPOINTMENT_REQUESTED', 'VIP_APPOINTMENT_REQUESTED')
             AND priority = 'NORMAL'
             AND DATEDIFF(DATE(CONVERT_TZ(UTC_TIMESTAMP(3), '+00:00', '+05:30')),
                          DATE(CONVERT_TZ(created_at, '+00:00', '+05:30'))) >= 7
           THEN 'HIGH'
           ELSE priority
         END,
         'CRITICAL', 'URGENT', 'HIGH', 'NORMAL', 'LOW'
       ),
         created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`
    );
    if (!events.length) {
      await claimConnection.commit();
      return false;
    }
    event = events[0];
    attemptNumber = Number(event.processing_attempts) + 1;
    await claimConnection.execute(
      `UPDATE events SET processing_status = 'PROCESSING', processing_attempts = ?,
         processing_error = NULL, processing_completed_at = NULL, processing_duration_ms = NULL
       WHERE id = ?`,
      [attemptNumber, event.id]
    );
    await claimConnection.execute(
      `INSERT INTO event_processing_attempts (event_id, attempt_number, status)
       VALUES (?, ?, 'PROCESSING')`,
      [event.id, attemptNumber]
    );
    await claimConnection.commit();
  } catch (error) {
    await claimConnection.rollback();
    throw error;
  } finally {
    claimConnection.release();
  }

  liveUpdates.publishUpdate({
    type: event.event_type,
    eventId: event.id,
    patientId: event.patient_id,
    targetStaffId: event.target_staff_id,
    targetNurseId: event.target_nurse_id,
    previousStaffId: event.previous_staff_id,
    requiresAssignedDoctor: ASSIGNED_DOCTOR_EVENTS.has(event.event_type),
    roles: ROLE_MAP[event.event_type] || []
  });

  let connection;
  let recipientUsers = [];
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    recipientUsers = await notifications.createForEvent(connection, event, ROLE_MAP[event.event_type] || []);
    await connection.execute(
      `UPDATE event_processing_attempts
       SET status = 'PROCESSED', completed_at = UTC_TIMESTAMP(3),
           duration_ms = TIMESTAMPDIFF(MICROSECOND, started_at, UTC_TIMESTAMP(3)) DIV 1000
       WHERE event_id = ? AND attempt_number = ?`,
      [event.id, attemptNumber]
    );
    const [processed] = await connection.execute(
      `UPDATE events SET status = 'OPEN', opened_at = COALESCE(opened_at, UTC_TIMESTAMP(3)),
         processing_status = 'PROCESSED',
         processing_completed_at = UTC_TIMESTAMP(3),
         processing_duration_ms = (
           SELECT duration_ms FROM event_processing_attempts
           WHERE event_id = ? AND attempt_number = ?
         ), processing_error = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND processing_status = 'PROCESSING'`,
      [event.id, attemptNumber, event.id]
    );
    if (!processed.affectedRows) throw new Error('Event processing state changed before completion.');
    await connection.commit();
  } catch (error) {
    if (connection) await connection.rollback();
    const detail = `${error.code ? `${error.code}: ` : ''}${error.message}`.slice(0, 2000);
    const failureConnection = await db.getConnection();
    try {
      await failureConnection.beginTransaction();
      await failureConnection.execute(
        `UPDATE event_processing_attempts
         SET status = 'FAILED', completed_at = UTC_TIMESTAMP(3),
             duration_ms = TIMESTAMPDIFF(MICROSECOND, started_at, UTC_TIMESTAMP(3)) DIV 1000,
             error_message = ?
         WHERE event_id = ? AND attempt_number = ?`,
        [detail, event.id, attemptNumber]
      );
      await failureConnection.execute(
        `UPDATE events SET processing_status = 'FAILED', processing_completed_at = UTC_TIMESTAMP(3),
           processing_duration_ms = (
             SELECT duration_ms FROM event_processing_attempts
             WHERE event_id = ? AND attempt_number = ?
           ), processing_error = ?
         WHERE id = ? AND processing_status = 'PROCESSING'`,
        [event.id, attemptNumber, detail, event.id]
      );
      await failureConnection.commit();
    } catch (failureError) {
      await failureConnection.rollback();
      throw failureError;
    } finally {
      failureConnection.release();
    }
    liveUpdates.publishUpdate({
      type: event.event_type,
      eventId: event.id,
      patientId: event.patient_id,
      targetStaffId: event.target_staff_id,
      targetNurseId: event.target_nurse_id,
      previousStaffId: event.previous_staff_id,
      requiresAssignedDoctor: ASSIGNED_DOCTOR_EVENTS.has(event.event_type),
      roles: ROLE_MAP[event.event_type] || []
    });
    throw error;
  } finally {
    if (connection) connection.release();
  }
  liveUpdates.publishUpdate({
    type: event.event_type,
    eventId: event.id,
    patientId: event.patient_id,
    targetStaffId: event.target_staff_id,
    targetNurseId: event.target_nurse_id,
    previousStaffId: event.previous_staff_id,
    requiresAssignedDoctor: ASSIGNED_DOCTOR_EVENTS.has(event.event_type),
    roles: ROLE_MAP[event.event_type] || []
  });
  // Notification email is non-critical follow-up work: queue it so the event
  // worker is free to claim the next pending event while SMTP is in flight.
  backgroundEmail.enqueue(() => notifications.emailUsers(recipientUsers, event));
  return true;
}

async function recoverInterruptedProcessing() {
  const connection = await db.getConnection();
  let interruptedEvents;
  try {
    await connection.beginTransaction();
    const [events] = await connection.execute(
      `SELECT id, event_type, patient_id, target_staff_id, target_nurse_id, previous_staff_id, processing_attempts
       FROM events WHERE status = 'PENDING' AND processing_status = 'PROCESSING'
       FOR UPDATE`
    );
    interruptedEvents = events;
    for (const event of interruptedEvents) {
      const detail = 'Processing was interrupted by an application restart.';
      await connection.execute(
        `UPDATE event_processing_attempts
         SET status = 'FAILED', completed_at = UTC_TIMESTAMP(3),
             duration_ms = TIMESTAMPDIFF(MICROSECOND, started_at, UTC_TIMESTAMP(3)) DIV 1000,
             error_message = ?
         WHERE event_id = ? AND attempt_number = ? AND status = 'PROCESSING'`,
        [detail, event.id, event.processing_attempts]
      );
      await connection.execute(
        `UPDATE events SET processing_status = 'FAILED', processing_completed_at = UTC_TIMESTAMP(3),
           processing_duration_ms = (
             SELECT duration_ms FROM event_processing_attempts
             WHERE event_id = ? AND attempt_number = ?
           ), processing_error = ?
         WHERE id = ? AND processing_status = 'PROCESSING'`,
        [event.id, event.processing_attempts, detail, event.id]
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  for (const event of interruptedEvents) {
    liveUpdates.publishUpdate({
      type: event.event_type,
      eventId: event.id,
      patientId: event.patient_id,
      targetStaffId: event.target_staff_id,
      targetNurseId: event.target_nurse_id,
      previousStaffId: event.previous_staff_id,
      requiresAssignedDoctor: ASSIGNED_DOCTOR_EVENTS.has(event.event_type),
      roles: ROLE_MAP[event.event_type] || []
    });
  }
  return interruptedEvents.length;
}

module.exports = {
  EVENT_TYPES, PRIORITIES, ROLE_MAP, ASSIGNED_DOCTOR_EVENTS,
  validateEvent, createEvent, listForRole, updateStatus, processPendingEvents,
  recoverInterruptedProcessing
};