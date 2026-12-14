const db = require('../config/db');
const liveUpdates = require('./liveUpdateService');
const nurseAccess = require('./nurseAccessService');

const BLOOD_GROUPS = new Set([
  'A_POSITIVE', 'A_NEGATIVE', 'B_POSITIVE', 'B_NEGATIVE',
  'AB_POSITIVE', 'AB_NEGATIVE', 'O_POSITIVE', 'O_NEGATIVE'
]);

const COMPONENT_TYPES = new Set([
  'WHOLE_BLOOD', 'PACKED_RED_BLOOD_CELLS', 'FRESH_FROZEN_PLASMA', 'PLATELETS'
]);

const REQUEST_STATUSES = new Set([
  'AWAITING_COLLECTION', 'COLLECTION_IN_PROGRESS', 'SAMPLE_COLLECTED',
  'IN_TRANSIT', 'RECEIVED_BY_BLOOD_BANK', 'REJECTED',
  'TESTING_IN_PROGRESS', 'RESULT_READY', 'REVIEWED_BY_DOCTOR',
  'COMPLETED', 'CANCELLED'
]);

const INVENTORY_STATUSES = new Set([
  'AVAILABLE', 'RESERVED', 'ISSUED', 'QUARANTINED', 'EXPIRED', 'DISCARDED'
]);

const LOW_STOCK_THRESHOLD = 3;

const INVENTORY_ALERT_ERROR_LOG_INTERVAL_MS = 5 * 60 * 1000;
let lastInventoryAlertError = null;
let lastInventoryAlertErrorAt = 0;
let suppressedInventoryAlertErrors = 0;

function normalizeText(value, label, max = 500) {
  const result = String(value || '').trim();
  if (!result || result.length > max) {
    throw new Error(`${label} is required and must be between 1 and ${max} characters.`);
  }
  return result;
}

function generateCode(prefix) {
  const time = Date.now().toString().slice(-6);
  const rand = Math.floor(100 + Math.random() * 900);
  return `${prefix}-${time}-${rand}`;
}

function optionalEnum(value, allowed, label) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const normalized = String(value).trim().toUpperCase();
  if (!allowed.has(normalized)) throw new Error(`Choose a valid ${label}.`);
  return normalized;
}

async function insertEvent(connection, event, creator) {
  // Workflow status must stay PENDING until the event worker processes it;
  // otherwise the worker never claims the event and no notification is routed.
  const [result] = await connection.execute(
    `INSERT INTO events
      (event_type, summary, priority, status, patient_id, target_staff_id,
       previous_staff_id, created_by_type, created_by_id, related_entity_type, related_entity_id,
       target_nurse_id)
     VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [event.type, event.summary, event.priority || 'NORMAL', event.patientId || null,
      event.targetStaffId || null, event.previousStaffId || null, creator.type, creator.id,
      event.entityType || 'BLOOD_REQUEST', event.entityId || null,
      event.targetNurseId || null]
  );
  return result.insertId;
}

async function recordRequestStatusHistory(connection, requestId, status, previousStatus, staff, notes = null) {
  await connection.execute(
    `INSERT INTO blood_request_status_history
      (request_id, status, previous_status, changed_by_staff_id, changed_by_name, notes)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [requestId, status, previousStatus || null, staff.id, staff.name || 'System Staff', notes || null]
  );
}

async function syncAggregateBloodInventory(connection) {
  // Units past their expiry are not usable stock even if the 10s expiry monitor
  // has not flipped their status yet, so they must never inflate the aggregate.
  await connection.query(
    `INSERT INTO blood_inventory (blood_group, units_available)
     SELECT blood_group, COUNT(*) FROM blood_inventory_units
     WHERE status = 'AVAILABLE' AND expiry_date > UTC_TIMESTAMP() GROUP BY blood_group
     ON DUPLICATE KEY UPDATE units_available = VALUES(units_available)`
  );
  // Ensure groups with 0 available units are set to 0.
  // blood_inventory and blood_inventory_units may carry different collations on
  // databases created by older setups; coerce both sides so the comparison is
  // independent of each table's collation.
  await connection.query(
    `UPDATE blood_inventory bi SET units_available = (
       SELECT COUNT(*) FROM blood_inventory_units u
       WHERE u.blood_group COLLATE utf8mb4_unicode_ci = bi.blood_group COLLATE utf8mb4_unicode_ci
         AND u.status = 'AVAILABLE' AND u.expiry_date > UTC_TIMESTAMP()
     )`
  );
}

// ----------------- DOCTOR: BLOOD REQUEST -----------------

async function createBloodRequest(patientId, staff, input) {
  const id = Number(patientId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid patient ID.');
  
  const bloodGroup = String(input.bloodGroup || '').trim().toUpperCase();
  if (!BLOOD_GROUPS.has(bloodGroup)) throw new Error('Choose a valid blood group.');

  const componentType = String(input.componentType || '').trim().toUpperCase();
  if (!COMPONENT_TYPES.has(componentType)) throw new Error('Choose a valid blood component.');

  const quantity = Number(input.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 50) {
    throw new Error('Quantity must be between 1 and 50 units.');
  }

  const unitOfMeasure = String(input.unitOfMeasure || 'UNITS').trim().toUpperCase();
  const urgency = String(input.urgency || 'ROUTINE').trim().toUpperCase();
  if (!['ROUTINE', 'URGENT', 'STAT'].includes(urgency)) {
    throw new Error('Choose a valid urgency (ROUTINE, URGENT, or STAT).');
  }

  const reason = normalizeText(input.reason, 'Reason for blood request', 500);

  const idempotencyKey = input.idempotencyKey ? String(input.idempotencyKey).trim() : null;
  if (idempotencyKey && idempotencyKey.length > 64) {
    throw new Error('The blood request identifier is invalid.');
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    if (idempotencyKey) {
      const [existing] = await connection.execute(
        'SELECT id, request_code, status, stage_event_id FROM blood_requests WHERE idempotency_key = ? AND requested_by_staff_id = ? LIMIT 1',
        [idempotencyKey, staff.id]
      );
      if (existing.length) {
        await connection.commit();
        return {
          requestId: existing[0].id, requestCode: existing[0].request_code,
          eventId: existing[0].stage_event_id, status: existing[0].status, duplicate: true
        };
      }
    }

    const [patients] = await connection.execute(
      'SELECT id, name, patient_code, assigned_doctor_id, ward_name, bed_name FROM patients WHERE id = ? AND active = 1 FOR UPDATE',
      [id]
    );
    if (!patients.length) throw new Error('Patient was not found.');
    const patient = patients[0];

    if (staff.role === 'DOCTOR' && Number(patient.assigned_doctor_id) !== Number(staff.id)) {
      throw new Error('Patient is not assigned to you.');
    }

    const responsibleNurse = await nurseAccess.responsibleNurseForPatient(id, connection);
    const assignedNurseId = responsibleNurse ? responsibleNurse.nurse_staff_id : null;

    const requestCode = generateCode('BR');
    const priority = urgency === 'STAT' ? 'CRITICAL' : urgency === 'URGENT' ? 'URGENT' : 'NORMAL';

    const [result] = await connection.execute(
      `INSERT INTO blood_requests
        (request_code, patient_id, requested_by_staff_id, blood_group, component_type,
         quantity, unit_of_measure, urgency, reason, status, assigned_nurse_id, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'AWAITING_COLLECTION', ?, ?)`,
      [requestCode, id, staff.id, bloodGroup, componentType, quantity, unitOfMeasure, urgency, reason,
        assignedNurseId, idempotencyKey]
    );
    const requestId = result.insertId;

    await recordRequestStatusHistory(connection, requestId, 'AWAITING_COLLECTION', null, staff,
      assignedNurseId
        ? `Request submitted by doctor; routed to ${responsibleNurse.nurse_name} for sample collection`
        : 'Request submitted by doctor');

    const eventId = await insertEvent(connection, {
      type: 'BLOOD_REQUEST_CREATED',
      summary: `Blood Request #${requestCode} created for ${patient.name}: ${quantity} ${unitOfMeasure} of ${componentType.replaceAll('_', ' ')} (${bloodGroup.replace('_', ' ')}). Urgency: ${urgency}.${responsibleNurse ? ` Assigned to Nurse ${responsibleNurse.nurse_name}.` : ''}`,
      priority,
      patientId: id,
      targetStaffId: staff.id,
      targetNurseId: assignedNurseId,
      entityType: 'BLOOD_REQUEST',
      entityId: requestId
    }, { type: 'STAFF', id: staff.id });

    await connection.execute('UPDATE blood_requests SET stage_event_id = ? WHERE id = ?', [eventId, requestId]);

    await connection.commit();

    liveUpdates.publishUpdate({
      type: 'BLOOD_REQUEST_CREATED',
      requestId,
      requestCode,
      patientId: id,
      targetNurseId: assignedNurseId,
      roles: ['DOCTOR', 'NURSE', 'BLOOD_BANK_STAFF', 'ADMIN']
    });

    return {
      requestId, requestCode, eventId, status: 'AWAITING_COLLECTION',
      assignedNurseId, assignedNurseName: responsibleNurse ? responsibleNurse.nurse_name : null
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function listBloodRequests(role, staffId, filters = {}) {
  let where = 'WHERE 1=1';
  const params = [];

  if (role === 'DOCTOR') {
    where += ' AND (br.requested_by_staff_id = ? OR p.assigned_doctor_id = ?)';
    params.push(staffId, staffId);
  }

  if (role === 'NURSE') {
    where += ` AND (br.assigned_nurse_id = ? OR (br.assigned_nurse_id IS NULL AND EXISTS (
      SELECT 1 FROM bed_assignments ba
      JOIN nurse_assignment_beds nab ON nab.bed_id = ba.bed_id AND nab.ended_at IS NULL
      JOIN nurse_assignments na ON na.id = nab.assignment_id AND na.status = 'ACTIVE'
      WHERE ba.patient_id = br.patient_id AND ba.cleared_at IS NULL AND na.nurse_staff_id = ?
    )))`;
    params.push(staffId, staffId);
  }

  if (filters.status) {
    where += ' AND br.status = ?';
    params.push(filters.status);
  }
  if (filters.patientId) {
    where += ' AND br.patient_id = ?';
    params.push(filters.patientId);
  }
  if (filters.bloodGroup) {
    where += ' AND br.blood_group = ?';
    params.push(filters.bloodGroup);
  }
  if (filters.componentType) {
    where += ' AND br.component_type = ?';
    params.push(filters.componentType);
  }
  if (filters.urgency) {
    where += ' AND br.urgency = ?';
    params.push(filters.urgency);
  }

  const limit = Math.min(Math.max(Number(filters.limit) || 500, 1), 500);
  const offset = Math.max(Number(filters.offset) || 0, 0);

  const [rows] = await db.execute(
    `SELECT br.id, br.request_code, br.patient_id, p.patient_code, p.name AS patient_name,
            p.ward_name, p.bed_name, br.requested_by_staff_id, doc.name AS doctor_name,
            br.blood_group, br.component_type, br.quantity, br.unit_of_measure,
            br.urgency, br.reason, br.status, br.sample_barcode,
            br.assigned_nurse_id, assigned_nurse.name AS assigned_nurse_name,
            br.sample_collected_at, br.collected_by_staff_id, nurse.name AS nurse_name,
            br.collection_notes, br.sample_dispatched_at, br.dispatched_by_staff_id,
            dispatcher.name AS dispatcher_name, br.sample_received_at,
            br.received_by_staff_id, receiver.name AS receiver_name, br.rejection_reason,
            br.test_started_at, br.test_completed_at, br.result_ready_at, br.result_status,
            br.test_observations, br.blood_group_confirmed, br.rh_factor_confirmed,
            br.crossmatch_result, br.antibody_screen, br.transfusion_recommendation,
            br.resulted_by_staff_id, tester.name AS tester_name,
            br.published_at, br.doctor_reviewed_at, br.doctor_notes,
            br.completed_at, br.stage_event_id, br.created_at, br.updated_at
     FROM blood_requests br
     JOIN patients p ON p.id = br.patient_id
     LEFT JOIN staff doc ON doc.id = br.requested_by_staff_id
     LEFT JOIN staff assigned_nurse ON assigned_nurse.id = br.assigned_nurse_id
     LEFT JOIN staff nurse ON nurse.id = br.collected_by_staff_id
     LEFT JOIN staff dispatcher ON dispatcher.id = br.dispatched_by_staff_id
     LEFT JOIN staff receiver ON receiver.id = br.received_by_staff_id
     LEFT JOIN staff tester ON tester.id = br.resulted_by_staff_id
     ${where}
     ORDER BY FIELD(br.urgency, 'STAT', 'URGENT', 'ROUTINE'), br.created_at DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return rows;
}

async function getBloodRequestDetails(requestId) {
  const id = Number(requestId);
  const [requests] = await db.execute(
    `SELECT br.*, p.patient_code, p.name AS patient_name, p.ward_name, p.bed_name,
            doc.name AS doctor_name, assigned_nurse.name AS assigned_nurse_name,
            nurse.name AS nurse_name, dispatcher.name AS dispatcher_name,
            receiver.name AS receiver_name, tester.name AS tester_name
     FROM blood_requests br
     JOIN patients p ON p.id = br.patient_id
     LEFT JOIN staff doc ON doc.id = br.requested_by_staff_id
     LEFT JOIN staff assigned_nurse ON assigned_nurse.id = br.assigned_nurse_id
     LEFT JOIN staff nurse ON nurse.id = br.collected_by_staff_id
     LEFT JOIN staff dispatcher ON dispatcher.id = br.dispatched_by_staff_id
     LEFT JOIN staff receiver ON receiver.id = br.received_by_staff_id
     LEFT JOIN staff tester ON tester.id = br.resulted_by_staff_id
     WHERE br.id = ?`,
    [id]
  );
  if (!requests.length) throw new Error('Blood request not found.');

  const [history] = await db.execute(
    `SELECT h.id, h.status, h.previous_status, h.changed_by_staff_id,
            h.changed_by_name, s.role AS changed_by_role, h.notes, h.created_at
     FROM blood_request_status_history h
     LEFT JOIN staff s ON s.id = h.changed_by_staff_id
     WHERE h.request_id = ? ORDER BY h.created_at ASC`,
    [id]
  );

  return { request: requests[0], history };
}

// ----------------- NURSE: SAMPLE COLLECTION & HANDOVER -----------------

async function nurseStartCollection(requestId, staff, notes = null) {
  const id = Number(requestId);
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      `SELECT br.id, br.status, br.request_code, br.patient_id, p.name AS patient_name,
              p.assigned_doctor_id, br.stage_event_id, br.assigned_nurse_id
       FROM blood_requests br JOIN patients p ON p.id = br.patient_id
       WHERE br.id = ? FOR UPDATE`,
      [id]
    );
    if (!rows.length) throw new Error('Blood request not found.');
    const req = rows[0];

    if (staff.role === 'NURSE') {
      if (req.assigned_nurse_id) {
        if (Number(req.assigned_nurse_id) !== Number(staff.id)) {
          const forbidden = new Error('This blood request is assigned to another nurse.');
          forbidden.statusCode = 403;
          throw forbidden;
        }
      } else {
        await nurseAccess.assertNursePatientAccess(staff.id, req.patient_id, connection);
      }
    }

    if (req.status !== 'AWAITING_COLLECTION') {
      throw new Error(`Cannot start collection; request is currently ${req.status}.`);
    }

    await connection.execute(
      'UPDATE blood_requests SET status = "COLLECTION_IN_PROGRESS", collected_by_staff_id = ? WHERE id = ?',
      [staff.id, id]
    );

    await recordRequestStatusHistory(connection, id, 'COLLECTION_IN_PROGRESS', req.status, staff, notes || 'Nurse began collection workflow');

    const eventId = await insertEvent(connection, {
      type: 'BLOOD_REQUEST_ACKNOWLEDGED',
      summary: `Sample collection started by Nurse ${staff.name} for Blood Request #${req.request_code} (${req.patient_name}).`,
      priority: 'NORMAL',
      patientId: req.patient_id,
      targetStaffId: req.assigned_doctor_id,
      entityType: 'BLOOD_REQUEST',
      entityId: id
    }, { type: 'STAFF', id: staff.id });

    if (req.stage_event_id) {
      await connection.execute(
        'UPDATE events SET stage_completed_at = UTC_TIMESTAMP(3) WHERE id = ? AND stage_completed_at IS NULL',
        [req.stage_event_id]
      );
    }
    await connection.execute('UPDATE blood_requests SET stage_event_id = ? WHERE id = ?', [eventId, id]);

    await connection.commit();

    liveUpdates.publishUpdate({
      type: 'BLOOD_REQUEST_ACKNOWLEDGED',
      requestId: id,
      roles: ['NURSE', 'DOCTOR', 'BLOOD_BANK_STAFF', 'ADMIN']
    });

    return { message: 'Sample collection marked in progress.', eventId };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function nurseRecordCollection(requestId, staff, input) {
  const id = Number(requestId);
  const notes = input.notes ? String(input.notes).trim() : null;
  const barcode = input.sampleBarcode ? String(input.sampleBarcode).trim().toUpperCase() : generateCode('SMP');

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      `SELECT br.id, br.status, br.request_code, br.patient_id, p.name AS patient_name,
              p.assigned_doctor_id, br.stage_event_id, br.assigned_nurse_id
       FROM blood_requests br JOIN patients p ON p.id = br.patient_id
       WHERE br.id = ? FOR UPDATE`,
      [id]
    );
    if (!rows.length) throw new Error('Blood request not found.');
    const req = rows[0];

    if (staff.role === 'NURSE') {
      if (req.assigned_nurse_id) {
        if (Number(req.assigned_nurse_id) !== Number(staff.id)) {
          const forbidden = new Error('This blood request is assigned to another nurse.');
          forbidden.statusCode = 403;
          throw forbidden;
        }
      } else {
        await nurseAccess.assertNursePatientAccess(staff.id, req.patient_id, connection);
      }
    }

    if (!['AWAITING_COLLECTION', 'COLLECTION_IN_PROGRESS', 'REJECTED'].includes(req.status)) {
      throw new Error(`Cannot collect sample; request is currently ${req.status}.`);
    }

    await connection.execute(
      `UPDATE blood_requests
       SET status = 'SAMPLE_COLLECTED', sample_barcode = ?, sample_collected_at = UTC_TIMESTAMP(3),
           collected_by_staff_id = ?, collection_notes = ?, rejection_reason = NULL,
           sample_dispatched_at = NULL, dispatched_by_staff_id = NULL,
           sample_received_at = NULL, received_by_staff_id = NULL
       WHERE id = ?`,
      [barcode, staff.id, notes, id]
    );

    await recordRequestStatusHistory(connection, id, 'SAMPLE_COLLECTED', req.status, staff, `Sample collected (Barcode: ${barcode})`);

    const eventId = await insertEvent(connection, {
      type: 'BLOOD_SAMPLE_COLLECTED',
      summary: `Blood sample (Barcode: ${barcode}) collected for Request #${req.request_code} (${req.patient_name}) by Nurse ${staff.name}.`,
      priority: 'NORMAL',
      patientId: req.patient_id,
      targetStaffId: req.assigned_doctor_id,
      entityType: 'BLOOD_REQUEST',
      entityId: id
    }, { type: 'STAFF', id: staff.id });

    if (req.stage_event_id) {
      await connection.execute(
        'UPDATE events SET stage_completed_at = UTC_TIMESTAMP(3) WHERE id = ? AND stage_completed_at IS NULL',
        [req.stage_event_id]
      );
    }
    await connection.execute('UPDATE blood_requests SET stage_event_id = ? WHERE id = ?', [eventId, id]);

    await connection.commit();

    liveUpdates.publishUpdate({
      type: 'BLOOD_SAMPLE_COLLECTED',
      requestId: id,
      sampleBarcode: barcode,
      roles: ['NURSE', 'BLOOD_BANK_STAFF', 'DOCTOR', 'ADMIN']
    });

    return { message: 'Sample recorded successfully.', sampleBarcode: barcode, eventId };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function nurseDispatchSample(requestId, staff) {
  const id = Number(requestId);
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      `SELECT br.id, br.status, br.request_code, br.patient_id, br.sample_barcode,
              p.name AS patient_name, p.assigned_doctor_id, br.stage_event_id, br.assigned_nurse_id
       FROM blood_requests br JOIN patients p ON p.id = br.patient_id
       WHERE br.id = ? FOR UPDATE`,
      [id]
    );
    if (!rows.length) throw new Error('Blood request not found.');
    const req = rows[0];

    if (staff.role === 'NURSE') {
      if (req.assigned_nurse_id) {
        if (Number(req.assigned_nurse_id) !== Number(staff.id)) {
          const forbidden = new Error('This blood request is assigned to another nurse.');
          forbidden.statusCode = 403;
          throw forbidden;
        }
      } else {
        await nurseAccess.assertNursePatientAccess(staff.id, req.patient_id, connection);
      }
    }

    if (req.status !== 'SAMPLE_COLLECTED') {
      throw new Error(`Sample cannot be dispatched; current status is ${req.status}.`);
    }

    const [dispatchUpdate] = await connection.execute(
      `UPDATE blood_requests
       SET status = 'IN_TRANSIT', sample_dispatched_at = UTC_TIMESTAMP(3),
           dispatched_by_staff_id = ?
       WHERE id = ? AND sample_dispatched_at IS NULL`,
      [staff.id, id]
    );
    if (!dispatchUpdate.affectedRows) {
      throw new Error('This sample has already been dispatched.');
    }

    await recordRequestStatusHistory(connection, id, 'IN_TRANSIT', req.status, staff, 'Sample handed over / dispatched to blood bank');

    const eventId = await insertEvent(connection, {
      type: 'BLOOD_SAMPLE_DISPATCHED',
      summary: `Blood sample ${req.sample_barcode || ''} for Request #${req.request_code} is now in transit to the blood bank.`,
      priority: 'NORMAL',
      patientId: req.patient_id,
      targetStaffId: req.assigned_doctor_id,
      entityType: 'BLOOD_REQUEST',
      entityId: id
    }, { type: 'STAFF', id: staff.id });

    if (req.stage_event_id) {
      await connection.execute(
        'UPDATE events SET stage_completed_at = UTC_TIMESTAMP(3) WHERE id = ? AND stage_completed_at IS NULL',
        [req.stage_event_id]
      );
    }
    await connection.execute('UPDATE blood_requests SET stage_event_id = ? WHERE id = ?', [eventId, id]);

    await connection.commit();

    liveUpdates.publishUpdate({
      type: 'BLOOD_SAMPLE_DISPATCHED',
      requestId: id,
      roles: ['NURSE', 'BLOOD_BANK_STAFF', 'ADMIN']
    });

    return { message: 'Sample dispatched to blood bank.', eventId };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

// ----------------- BLOOD BANK STAFF: RECEIPT & TESTING -----------------

async function bloodBankReceiveSample(requestId, staff, input) {
  const id = Number(requestId);
  const accepted = input.accepted === true || input.accepted === 'true' || input.accepted === 1;
  const rejectionReason = input.rejectionReason ? String(input.rejectionReason).trim() : null;

  if (!accepted && (!rejectionReason || rejectionReason.length < 5)) {
    throw new Error('A rejection reason of at least 5 characters is required when rejecting a sample.');
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      `SELECT br.id, br.status, br.request_code, br.patient_id, br.sample_barcode,
              br.sample_dispatched_at, p.name AS patient_name, p.assigned_doctor_id, br.stage_event_id
       FROM blood_requests br JOIN patients p ON p.id = br.patient_id
       WHERE br.id = ? FOR UPDATE`,
      [id]
    );
    if (!rows.length) throw new Error('Blood request not found.');
    const req = rows[0];

    // A sample only reaches the blood bank after the nurse dispatch step. This
    // guard also blocks duplicate receipts (the status has already advanced).
    if (req.status !== 'IN_TRANSIT' || !req.sample_dispatched_at) {
      const hint = req.status === 'SAMPLE_COLLECTED'
        ? ' The nurse has not dispatched this sample to the blood bank yet.'
        : '';
      throw new Error(`Sample cannot be received; current status is ${req.status}.${hint}`);
    }

    const nextStatus = accepted ? 'RECEIVED_BY_BLOOD_BANK' : 'REJECTED';
    const eventType = accepted ? 'BLOOD_SAMPLE_RECEIVED' : 'BLOOD_SAMPLE_REJECTED';
    const summary = accepted
      ? `Blood bank confirmed physical receipt of sample ${req.sample_barcode || ''} for Request #${req.request_code} (${req.patient_name}). Accepted for testing.`
      : `Sample ${req.sample_barcode || ''} for Request #${req.request_code} (${req.patient_name}) REJECTED by blood bank. Reason: ${rejectionReason}. Recollection required.`;

    await connection.execute(
      `UPDATE blood_requests
       SET status = ?, sample_received_at = UTC_TIMESTAMP(3), received_by_staff_id = ?,
           rejection_reason = ?
       WHERE id = ?`,
      [nextStatus, staff.id, accepted ? null : rejectionReason, id]
    );

    await recordRequestStatusHistory(
      connection, id, nextStatus, req.status, staff,
      accepted ? 'Physical receipt confirmed and sample accepted.' : `Sample rejected: ${rejectionReason}`
    );

    const eventId = await insertEvent(connection, {
      type: eventType,
      summary,
      priority: accepted ? 'NORMAL' : 'HIGH',
      patientId: req.patient_id,
      targetStaffId: req.assigned_doctor_id,
      entityType: 'BLOOD_REQUEST',
      entityId: id
    }, { type: 'STAFF', id: staff.id });

    if (req.stage_event_id) {
      await connection.execute(
        'UPDATE events SET stage_completed_at = UTC_TIMESTAMP(3) WHERE id = ? AND stage_completed_at IS NULL',
        [req.stage_event_id]
      );
    }
    await connection.execute('UPDATE blood_requests SET stage_event_id = ? WHERE id = ?', [eventId, id]);

    await connection.commit();

    liveUpdates.publishUpdate({
      type: eventType,
      requestId: id,
      accepted,
      rejectionReason,
      roles: ['BLOOD_BANK_STAFF', 'NURSE', 'DOCTOR', 'ADMIN']
    });

    return { message: accepted ? 'Sample received and accepted.' : 'Sample rejected and recollection requested.', status: nextStatus, eventId };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function bloodBankStartTesting(requestId, staff) {
  const id = Number(requestId);
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      `SELECT br.id, br.status, br.request_code, br.patient_id, br.sample_barcode,
              p.name AS patient_name, p.assigned_doctor_id, br.stage_event_id
       FROM blood_requests br JOIN patients p ON p.id = br.patient_id
       WHERE br.id = ? FOR UPDATE`,
      [id]
    );
    if (!rows.length) throw new Error('Blood request not found.');
    const req = rows[0];

    // CRITICAL: Do not allow testing before blood bank records receipt and confirms sample is acceptable!
    if (req.status !== 'RECEIVED_BY_BLOOD_BANK') {
      throw new Error(`Cannot start testing. Sample must be in 'RECEIVED_BY_BLOOD_BANK' state (current: ${req.status}).`);
    }

    await connection.execute(
      `UPDATE blood_requests
       SET status = 'TESTING_IN_PROGRESS', test_started_at = UTC_TIMESTAMP(3),
           test_started_by_staff_id = ?
       WHERE id = ?`,
      [staff.id, id]
    );

    await recordRequestStatusHistory(connection, id, 'TESTING_IN_PROGRESS', req.status, staff, 'Laboratory testing commenced');

    const eventId = await insertEvent(connection, {
      type: 'BLOOD_TEST_STARTED',
      summary: `Blood testing commenced for Request #${req.request_code} (${req.patient_name}) by ${staff.name}.`,
      priority: 'NORMAL',
      patientId: req.patient_id,
      targetStaffId: req.assigned_doctor_id,
      entityType: 'BLOOD_REQUEST',
      entityId: id
    }, { type: 'STAFF', id: staff.id });

    if (req.stage_event_id) {
      await connection.execute(
        'UPDATE events SET stage_completed_at = UTC_TIMESTAMP(3) WHERE id = ? AND stage_completed_at IS NULL',
        [req.stage_event_id]
      );
    }
    await connection.execute('UPDATE blood_requests SET stage_event_id = ? WHERE id = ?', [eventId, id]);

    await connection.commit();

    liveUpdates.publishUpdate({
      type: 'BLOOD_TEST_STARTED',
      requestId: id,
      roles: ['BLOOD_BANK_STAFF', 'DOCTOR', 'ADMIN']
    });

    return { message: 'Blood test started.', status: 'TESTING_IN_PROGRESS', eventId };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function bloodBankSaveDraftResult(requestId, staff, input) {
  const id = Number(requestId);
  const bloodGroupConfirmed = optionalEnum(input.bloodGroupConfirmed, BLOOD_GROUPS, 'confirmed blood group');
  const rhFactorConfirmed = optionalEnum(input.rhFactorConfirmed, new Set(['POSITIVE', 'NEGATIVE']), 'Rh factor');
  const crossmatchResult = optionalEnum(input.crossmatchResult, new Set(['COMPATIBLE', 'INCOMPATIBLE', 'NOT_APPLICABLE']), 'crossmatch compatibility result');
  const antibodyScreen = optionalEnum(input.antibodyScreen, new Set(['NEGATIVE', 'POSITIVE']), 'antibody screen result');
  const observations = input.observations ? String(input.observations).trim() : null;
  const recommendation = input.recommendation ? String(input.recommendation).trim() : null;

  const [reqs] = await db.execute('SELECT id, status FROM blood_requests WHERE id = ?', [id]);
  if (!reqs.length) throw new Error('Blood request not found.');
  if (reqs[0].status !== 'TESTING_IN_PROGRESS') {
    throw new Error('Can only save results for tests that are in progress.');
  }

  await db.execute(
    `UPDATE blood_requests
     SET blood_group_confirmed = ?, rh_factor_confirmed = ?, crossmatch_result = ?,
         antibody_screen = ?, test_observations = ?, transfusion_recommendation = ?,
         result_status = 'DRAFT'
     WHERE id = ? AND status = 'TESTING_IN_PROGRESS'`,
    [bloodGroupConfirmed, rhFactorConfirmed, crossmatchResult, antibodyScreen, observations, recommendation, id]
  );

  return { message: 'Result draft saved.' };
}

async function bloodBankPublishResult(requestId, staff, input) {
  const id = Number(requestId);
  const bloodGroupConfirmed = String(input.bloodGroupConfirmed || '').toUpperCase();
  if (!BLOOD_GROUPS.has(bloodGroupConfirmed)) throw new Error('Choose an authorized confirmed blood group.');

  const rhFactorConfirmed = String(input.rhFactorConfirmed || '').toUpperCase();
  if (!['POSITIVE', 'NEGATIVE'].includes(rhFactorConfirmed)) throw new Error('Choose an authorized Rh factor.');

  const crossmatchResult = String(input.crossmatchResult || '').toUpperCase();
  if (!['COMPATIBLE', 'INCOMPATIBLE', 'NOT_APPLICABLE'].includes(crossmatchResult)) {
    throw new Error('Choose a crossmatch compatibility result.');
  }

  const antibodyScreen = String(input.antibodyScreen || '').toUpperCase();
  if (!['NEGATIVE', 'POSITIVE'].includes(antibodyScreen)) throw new Error('Choose an antibody screen result.');

  const observations = normalizeText(input.observations, 'Laboratory observations', 2000);
  const recommendation = input.recommendation ? String(input.recommendation).trim() : null;

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      `SELECT br.id, br.status, br.request_code, br.patient_id, br.blood_group,
              br.component_type, p.name AS patient_name, p.assigned_doctor_id, br.stage_event_id
       FROM blood_requests br JOIN patients p ON p.id = br.patient_id
       WHERE br.id = ? FOR UPDATE`,
      [id]
    );
    if (!rows.length) throw new Error('Blood request not found.');
    const req = rows[0];

    if (req.status !== 'TESTING_IN_PROGRESS') {
      throw new Error(`Cannot publish result; current test status is ${req.status}.`);
    }

    await connection.execute(
      `UPDATE blood_requests
       SET status = 'RESULT_READY', result_status = 'PUBLISHED',
           blood_group_confirmed = ?, rh_factor_confirmed = ?, crossmatch_result = ?,
           antibody_screen = ?, test_observations = ?, transfusion_recommendation = ?,
           resulted_by_staff_id = ?, published_at = UTC_TIMESTAMP(3),
           test_completed_at = UTC_TIMESTAMP(3), result_ready_at = UTC_TIMESTAMP(3)
       WHERE id = ?`,
      [bloodGroupConfirmed, rhFactorConfirmed, crossmatchResult, antibodyScreen,
        observations, recommendation, staff.id, id]
    );

    await recordRequestStatusHistory(
      connection, id, 'RESULT_READY', req.status, staff,
      `Authorized test result published. Blood Group: ${bloodGroupConfirmed}, Rh: ${rhFactorConfirmed}, Compatibility: ${crossmatchResult}`
    );

    const eventId = await insertEvent(connection, {
      type: 'BLOOD_TEST_RESULT_PUBLISHED',
      summary: `Blood test results published for Request #${req.request_code} (${req.patient_name}): Group ${bloodGroupConfirmed} ${rhFactorConfirmed}, Crossmatch: ${crossmatchResult}. Ready for doctor review.`,
      priority: 'NORMAL',
      patientId: req.patient_id,
      targetStaffId: req.assigned_doctor_id,
      entityType: 'BLOOD_REQUEST',
      entityId: id
    }, { type: 'STAFF', id: staff.id });

    if (req.stage_event_id) {
      await connection.execute(
        'UPDATE events SET stage_completed_at = UTC_TIMESTAMP(3) WHERE id = ? AND stage_completed_at IS NULL',
        [req.stage_event_id]
      );
    }
    await connection.execute('UPDATE blood_requests SET stage_event_id = ? WHERE id = ?', [eventId, id]);

    await connection.commit();

    liveUpdates.publishUpdate({
      type: 'BLOOD_TEST_RESULT_PUBLISHED',
      requestId: id,
      patientId: req.patient_id,
      roles: ['DOCTOR', 'BLOOD_BANK_STAFF', 'ADMIN']
    });

    return { message: 'Test results validated and published. Doctor notified.', status: 'RESULT_READY', eventId };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function doctorReviewResult(requestId, staff, input) {
  const id = Number(requestId);
  const notes = input.notes ? String(input.notes).trim() : 'Reviewed by doctor';

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      `SELECT br.id, br.status, br.request_code, br.patient_id, br.requested_by_staff_id,
              p.name AS patient_name, br.stage_event_id
       FROM blood_requests br JOIN patients p ON p.id = br.patient_id
       WHERE br.id = ? FOR UPDATE`,
      [id]
    );
    if (!rows.length) throw new Error('Blood request not found.');
    const req = rows[0];

    if (staff.role === 'DOCTOR' && Number(req.requested_by_staff_id) !== Number(staff.id)) {
      throw new Error('This request was created by another doctor.');
    }

    if (req.status !== 'RESULT_READY') {
      throw new Error(`Cannot review result; current status is ${req.status}.`);
    }

    await connection.execute(
      `UPDATE blood_requests
       SET status = 'REVIEWED_BY_DOCTOR', doctor_reviewed_at = UTC_TIMESTAMP(3),
           doctor_notes = ?
       WHERE id = ?`,
      [notes, id]
    );

    await recordRequestStatusHistory(connection, id, 'REVIEWED_BY_DOCTOR', req.status, staff, `Doctor reviewed result: ${notes}`);

    if (req.stage_event_id) {
      await connection.execute(
        'UPDATE events SET stage_completed_at = UTC_TIMESTAMP(3) WHERE id = ? AND stage_completed_at IS NULL',
        [req.stage_event_id]
      );
    }

    await connection.commit();

    liveUpdates.publishUpdate({
      type: 'BLOOD_REQUEST_REVIEWED',
      requestId: id,
      roles: ['DOCTOR', 'BLOOD_BANK_STAFF', 'ADMIN']
    });

    return { message: 'Blood test result reviewed by doctor.', status: 'REVIEWED_BY_DOCTOR' };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

// ----------------- BLOOD INVENTORY MANAGEMENT -----------------

async function cancelBloodRequest(requestId, staff, input = {}) {
  const id = Number(requestId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid blood request ID.');

  const reasonInput = input.reason ? String(input.reason).trim() : '';
  if (reasonInput.length > 500) throw new Error('Cancellation reason must be 500 characters or fewer.');
  const reason = reasonInput || 'Cancelled before blood issue';

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      `SELECT br.id, br.status, br.request_code, br.patient_id, br.requested_by_staff_id, br.stage_event_id,
              p.name AS patient_name
       FROM blood_requests br JOIN patients p ON p.id = br.patient_id
       WHERE br.id = ? FOR UPDATE`,
      [id]
    );
    if (!rows.length) throw new Error('Blood request not found.');
    const req = rows[0];

    if (staff.role === 'DOCTOR' && Number(req.requested_by_staff_id) !== Number(staff.id)) {
      const forbidden = new Error('This request was created by another doctor.');
      forbidden.statusCode = 403;
      throw forbidden;
    }

    if (['CANCELLED', 'COMPLETED'].includes(req.status)) {
      throw new Error(`Blood request is already ${req.status}.`);
    }

    // Any units held for this request must return to general available stock.
    const [reservedUnits] = await connection.execute(
      'SELECT id, unit_code FROM blood_inventory_units WHERE reserved_for_request_id = ? FOR UPDATE',
      [id]
    );
    for (const unit of reservedUnits) {
      const [releaseUpdate] = await connection.execute(
        `UPDATE blood_inventory_units
         SET status = 'AVAILABLE', reserved_for_request_id = NULL, updated_by_staff_id = ?
         WHERE id = ? AND status = 'RESERVED'`,
        [staff.id, unit.id]
      );
      if (!releaseUpdate.affectedRows) continue;
      await connection.execute(
        `INSERT INTO blood_inventory_transactions
          (unit_id, transaction_type, previous_status, new_status, actor_staff_id, actor_name,
           related_request_id, related_patient_id, notes)
         VALUES (?, 'RELEASED_RESERVATION', 'RESERVED', 'AVAILABLE', ?, ?, ?, ?, ?)`,
        [unit.id, staff.id, staff.name, id, req.patient_id,
          `Reservation released because Request #${req.request_code} was cancelled`]
      );
    }

    await connection.execute('UPDATE blood_requests SET status = "CANCELLED" WHERE id = ?', [id]);
    await recordRequestStatusHistory(connection, id, 'CANCELLED', req.status, staff, reason);

    if (req.stage_event_id) {
      await connection.execute(
        'UPDATE events SET stage_completed_at = UTC_TIMESTAMP(3) WHERE id = ? AND stage_completed_at IS NULL',
        [req.stage_event_id]
      );
    }

    await syncAggregateBloodInventory(connection);
    await connection.commit();

    liveUpdates.publishUpdate({
      type: 'BLOOD_REQUEST_CANCELLED',
      requestId: id,
      roles: ['DOCTOR', 'NURSE', 'BLOOD_BANK_STAFF', 'ADMIN']
    });

    return { message: 'Blood request cancelled.', status: 'CANCELLED', releasedUnits: reservedUnits.length };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function listInventoryUnits(filters = {}) {
  let where = 'WHERE 1=1';
  const params = [];

  if (filters.bloodGroup) {
    where += ' AND u.blood_group = ?';
    params.push(filters.bloodGroup);
  }
  if (filters.componentType) {
    where += ' AND u.component_type = ?';
    params.push(filters.componentType);
  }
  if (filters.status) {
    where += ' AND u.status = ?';
    params.push(filters.status);
  }
  if (filters.storageLocation) {
    where += ' AND u.storage_location LIKE ?';
    params.push(`%${filters.storageLocation}%`);
  }
  if (filters.search) {
    where += ' AND (u.unit_code LIKE ? OR u.storage_location LIKE ?)';
    params.push(`%${filters.search}%`, `%${filters.search}%`);
  }
  if (filters.expiringSoon) {
    where += ' AND u.status = "AVAILABLE" AND u.expiry_date <= DATE_ADD(UTC_TIMESTAMP(), INTERVAL 48 HOUR)';
  }

  const limit = Math.min(Math.max(Number(filters.limit) || 500, 1), 500);
  const offset = Math.max(Number(filters.offset) || 0, 0);

  const [rows] = await db.execute(
    `SELECT u.id, u.unit_code, u.blood_group, u.component_type, u.quantity,
            u.unit_of_measure, u.collection_date, u.expiry_date, u.storage_location,
            u.status, u.compatibility_status, u.reserved_for_request_id,
            u.issued_to_patient_id, p.name AS patient_name,
            br.request_code, u.received_at, u.created_at, u.updated_at,
            creator.name AS created_by_name,
            (u.expiry_date <= UTC_TIMESTAMP()) AS is_expired,
            (u.expiry_date <= DATE_ADD(UTC_TIMESTAMP(), INTERVAL 48 HOUR) AND u.expiry_date > UTC_TIMESTAMP()) AS is_expiring_soon
     FROM blood_inventory_units u
     LEFT JOIN blood_requests br ON br.id = u.reserved_for_request_id
     LEFT JOIN patients p ON p.id = u.issued_to_patient_id
     LEFT JOIN staff creator ON creator.id = u.created_by_staff_id
     ${where}
     ORDER BY u.expiry_date ASC, u.id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return rows;
}

async function addInventoryUnit(staff, input) {
  const bloodGroup = String(input.bloodGroup || '').trim().toUpperCase();
  if (!BLOOD_GROUPS.has(bloodGroup)) throw new Error('Choose a valid blood group.');

  const componentType = String(input.componentType || '').trim().toUpperCase();
  if (!COMPONENT_TYPES.has(componentType)) throw new Error('Choose a valid blood component.');

  const quantity = Number(input.quantity || 1);
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Quantity must be greater than 0.');

  const unitOfMeasure = String(input.unitOfMeasure || 'UNITS').trim().toUpperCase();
  const storageLocation = normalizeText(input.storageLocation, 'Storage location', 120);

  if (!input.collectionDate) throw new Error('Collection date is required.');
  const collectionDate = String(input.collectionDate).slice(0, 10);
  const collectionAt = new Date(`${collectionDate}T00:00:00Z`);
  if (Number.isNaN(collectionAt.getTime())) throw new Error('Collection date is invalid.');

  if (!input.expiryDate) throw new Error('Expiry date/time is required.');
  const expiryDate = new Date(input.expiryDate);
  if (Number.isNaN(expiryDate.getTime()) || expiryDate.getTime() <= Date.now()) {
    throw new Error('Expiry date must be in the future.');
  }
  if (expiryDate.getTime() <= collectionAt.getTime()) {
    throw new Error('Expiry date must be after the collection date.');
  }

  const unitCode = input.unitCode ? String(input.unitCode).trim().toUpperCase() : generateCode('UNT');

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [existing] = await connection.execute(
      'SELECT id FROM blood_inventory_units WHERE unit_code = ?',
      [unitCode]
    );
    if (existing.length) throw new Error(`Unit code '${unitCode}' already exists.`);

    const [result] = await connection.execute(
      `INSERT INTO blood_inventory_units
        (unit_code, blood_group, component_type, quantity, unit_of_measure,
         collection_date, expiry_date, storage_location, status, compatibility_status,
         created_by_staff_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'AVAILABLE', 'TESTED_SAFE', ?)`,
      [unitCode, bloodGroup, componentType, quantity, unitOfMeasure,
        collectionDate, expiryDate.toISOString().slice(0, 19).replace('T', ' '),
        storageLocation, staff.id]
    );
    const unitId = result.insertId;

    await connection.execute(
      `INSERT INTO blood_inventory_transactions
        (unit_id, transaction_type, previous_status, new_status, actor_staff_id, actor_name, notes)
       VALUES (?, 'ADDED', NULL, 'AVAILABLE', ?, ?, ?)`,
      [unitId, staff.id, staff.name, `Unit registered in ${storageLocation}`]
    );

    await syncAggregateBloodInventory(connection);

    await connection.commit();

    liveUpdates.publishUpdate({
      type: 'BLOOD_INVENTORY_UPDATED',
      unitId,
      bloodGroup,
      roles: ['BLOOD_BANK_STAFF', 'ADMIN', 'DOCTOR', 'NURSE']
    });

    return { unitId, unitCode, status: 'AVAILABLE' };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function updateInventoryStorage(unitId, staff, input) {
  const id = Number(unitId);
  const location = normalizeText(input.storageLocation, 'Storage location', 120);
  const notes = input.notes ? String(input.notes).trim() : null;

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [units] = await connection.execute(
      'SELECT id, unit_code, storage_location, status FROM blood_inventory_units WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!units.length) throw new Error('Blood inventory unit not found.');
    const unit = units[0];

    const prevLocation = unit.storage_location;
    await connection.execute(
      'UPDATE blood_inventory_units SET storage_location = ?, updated_by_staff_id = ? WHERE id = ?',
      [location, staff.id, id]
    );

    await connection.execute(
      `INSERT INTO blood_inventory_transactions
        (unit_id, transaction_type, previous_status, new_status, actor_staff_id, actor_name, notes)
       VALUES (?, 'STORAGE_UPDATED', ?, ?, ?, ?, ?)`,
      [id, unit.status, unit.status, staff.id, staff.name,
        `Relocated from ${prevLocation} to ${location}. ${notes || ''}`.trim()]
    );

    await connection.commit();

    liveUpdates.publishUpdate({
      type: 'BLOOD_INVENTORY_UPDATED',
      unitId: id,
      roles: ['BLOOD_BANK_STAFF', 'ADMIN']
    });

    return { message: 'Storage location updated.' };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function reserveInventoryUnit(unitId, staff, input) {
  const id = Number(unitId);
  const requestId = Number(input.requestId);
  if (!Number.isInteger(requestId) || requestId < 1) throw new Error('Provide a valid blood request ID.');
  const notes = input.notes ? String(input.notes).trim() : null;

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [units] = await connection.execute(
      `SELECT id, unit_code, blood_group, component_type, status, expiry_date, compatibility_status
       FROM blood_inventory_units WHERE id = ? FOR UPDATE`,
      [id]
    );
    if (!units.length) throw new Error('Blood unit not found.');
    const unit = units[0];

    if (unit.status !== 'AVAILABLE') {
      throw new Error(`Unit cannot be reserved; current status is ${unit.status}.`);
    }

    if (new Date(unit.expiry_date).getTime() <= Date.now()) {
      throw new Error('Cannot reserve an expired blood unit.');
    }

    const [requests] = await connection.execute(
      `SELECT id, request_code, patient_id, requested_by_staff_id, blood_group, component_type, status
       FROM blood_requests WHERE id = ? FOR UPDATE`,
      [requestId]
    );
    if (!requests.length) throw new Error('Blood request not found.');
    const req = requests[0];

    if (['CANCELLED', 'COMPLETED'].includes(req.status)) {
      throw new Error(`Cannot reserve for a ${req.status} request.`);
    }
    if (req.blood_group !== unit.blood_group || req.component_type !== unit.component_type) {
      throw new Error(
        `Unit ${unit.unit_code} is ${unit.blood_group.replace('_', ' ')} ${unit.component_type.replaceAll('_', ' ')}, ` +
        `which does not match the requested ${req.blood_group.replace('_', ' ')} ${req.component_type.replaceAll('_', ' ')}.`
      );
    }

    await connection.execute(
      `UPDATE blood_inventory_units
       SET status = 'RESERVED', reserved_for_request_id = ?, updated_by_staff_id = ?
       WHERE id = ?`,
      [requestId, staff.id, id]
    );

    await connection.execute(
      `INSERT INTO blood_inventory_transactions
        (unit_id, transaction_type, previous_status, new_status, actor_staff_id, actor_name,
         related_request_id, related_patient_id, notes)
       VALUES (?, 'RESERVED', 'AVAILABLE', 'RESERVED', ?, ?, ?, ?, ?)`,
      [id, staff.id, staff.name, requestId, req.patient_id, notes || `Reserved for Request #${req.request_code}`]
    );

    await insertEvent(connection, {
      type: 'BLOOD_UNIT_RESERVED',
      summary: `Blood Unit ${unit.unit_code} (${unit.blood_group.replace('_', ' ')}) reserved for Request #${req.request_code} by ${staff.name}.`,
      priority: 'NORMAL',
      patientId: req.patient_id,
      targetStaffId: req.requested_by_staff_id,
      entityType: 'BLOOD_UNIT',
      entityId: id
    }, { type: 'STAFF', id: staff.id });

    await syncAggregateBloodInventory(connection);

    await connection.commit();

    liveUpdates.publishUpdate({
      type: 'BLOOD_UNIT_RESERVED',
      unitId: id,
      requestId,
      roles: ['BLOOD_BANK_STAFF', 'DOCTOR', 'ADMIN']
    });

    return { message: 'Unit reserved for blood request.', status: 'RESERVED' };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function releaseReservation(unitId, staff, notes = null) {
  const id = Number(unitId);
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [units] = await connection.execute(
      'SELECT id, unit_code, status, reserved_for_request_id FROM blood_inventory_units WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!units.length) throw new Error('Blood unit not found.');
    const unit = units[0];

    if (unit.status !== 'RESERVED') {
      throw new Error(`Unit is not currently reserved (status: ${unit.status}).`);
    }

    const prevReqId = unit.reserved_for_request_id;
    await connection.execute(
      'UPDATE blood_inventory_units SET status = "AVAILABLE", reserved_for_request_id = NULL, updated_by_staff_id = ? WHERE id = ?',
      [staff.id, id]
    );

    await connection.execute(
      `INSERT INTO blood_inventory_transactions
        (unit_id, transaction_type, previous_status, new_status, actor_staff_id, actor_name,
         related_request_id, notes)
       VALUES (?, 'RELEASED_RESERVATION', 'RESERVED', 'AVAILABLE', ?, ?, ?, ?)`,
      [id, staff.id, staff.name, prevReqId, notes || 'Reservation released back to general available inventory']
    );

    await syncAggregateBloodInventory(connection);

    await connection.commit();

    liveUpdates.publishUpdate({
      type: 'BLOOD_INVENTORY_UPDATED',
      unitId: id,
      roles: ['BLOOD_BANK_STAFF', 'ADMIN', 'DOCTOR']
    });

    return { message: 'Unit reservation released. Unit is now available.' };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function issueInventoryUnit(unitId, staff, input) {
  const id = Number(unitId);
  const patientId = Number(input.patientId);
  if (!Number.isInteger(patientId) || patientId < 1) throw new Error('Provide a valid patient ID.');
  const requestId = input.requestId ? Number(input.requestId) : null;
  const notes = input.notes ? String(input.notes).trim() : null;

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [units] = await connection.execute(
      `SELECT id, unit_code, blood_group, component_type, status, expiry_date, compatibility_status,
              reserved_for_request_id
       FROM blood_inventory_units WHERE id = ? FOR UPDATE`,
      [id]
    );
    if (!units.length) throw new Error('Blood unit not found.');
    const unit = units[0];

    // Prevent expired, quarantined or unreleased units from being issued as available
    if (!['AVAILABLE', 'RESERVED'].includes(unit.status)) {
      throw new Error(`Unit cannot be issued; current status is ${unit.status}.`);
    }
    if (new Date(unit.expiry_date).getTime() <= Date.now()) {
      throw new Error('Expired blood units cannot be issued.');
    }
    if (unit.compatibility_status === 'QUARANTINED') {
      throw new Error('Quarantined blood units cannot be issued.');
    }

    // A unit reserved against a request may only be issued to that request and
    // its patient. When the caller omits requestId the reservation supplies it.
    let effectiveRequestId = requestId;
    if (unit.status === 'RESERVED' && unit.reserved_for_request_id) {
      if (effectiveRequestId && Number(effectiveRequestId) !== Number(unit.reserved_for_request_id)) {
        throw new Error(`Unit ${unit.unit_code} is reserved for a different blood request.`);
      }
      effectiveRequestId = Number(unit.reserved_for_request_id);
    }

    let request = null;
    if (effectiveRequestId) {
      const [requests] = await connection.execute(
        `SELECT id, request_code, patient_id, requested_by_staff_id, status
         FROM blood_requests WHERE id = ? FOR UPDATE`,
        [effectiveRequestId]
      );
      if (!requests.length) throw new Error('Blood request not found.');
      request = requests[0];
      if (['CANCELLED', 'COMPLETED'].includes(request.status)) {
        throw new Error(`Cannot issue against a ${request.status} blood request.`);
      }
      if (Number(request.patient_id) !== patientId) {
        throw new Error('The selected blood request does not belong to the selected patient.');
      }
    }

    const [patients] = await connection.execute(
      'SELECT id, name, patient_code FROM patients WHERE id = ? AND active = 1 FOR UPDATE',
      [patientId]
    );
    if (!patients.length) throw new Error('Patient was not found.');
    const patient = patients[0];

    const [issueUpdate] = await connection.execute(
      `UPDATE blood_inventory_units
       SET status = 'ISSUED', issued_to_patient_id = ?, reserved_for_request_id = NULL,
           updated_by_staff_id = ?
       WHERE id = ? AND status IN ('AVAILABLE', 'RESERVED')`,
      [patientId, staff.id, id]
    );
    if (!issueUpdate.affectedRows) {
      throw new Error('This blood unit was already issued or is no longer available.');
    }

    if (request) {
      await connection.execute(
        'UPDATE blood_requests SET status = "COMPLETED", completed_at = UTC_TIMESTAMP(3) WHERE id = ?',
        [request.id]
      );
      await recordRequestStatusHistory(
        connection, request.id, 'COMPLETED', request.status, staff,
        `Blood unit ${unit.unit_code} issued to ${patient.name} (${patient.patient_code})`
      );
    }

    await connection.execute(
      `INSERT INTO blood_inventory_transactions
        (unit_id, transaction_type, previous_status, new_status, actor_staff_id, actor_name,
         related_request_id, related_patient_id, notes)
       VALUES (?, 'ISSUED', ?, 'ISSUED', ?, ?, ?, ?, ?)`,
      [id, unit.status, staff.id, staff.name, request ? request.id : (effectiveRequestId || null), patientId,
        notes || `Unit issued to patient ${patient.name} (${patient.patient_code})`]
    );

    await insertEvent(connection, {
      type: 'BLOOD_UNIT_ISSUED',
      summary: `Blood Unit ${unit.unit_code} (${unit.blood_group.replace('_', ' ')}) issued for patient ${patient.name} by ${staff.name}.`,
      priority: 'NORMAL',
      patientId,
      targetStaffId: request ? request.requested_by_staff_id : null,
      entityType: 'BLOOD_UNIT',
      entityId: id
    }, { type: 'STAFF', id: staff.id });

    await syncAggregateBloodInventory(connection);

    // Check low stock
    const [availCount] = await connection.execute(
      `SELECT COUNT(*) AS available FROM blood_inventory_units
       WHERE blood_group = ? AND component_type = ? AND status = 'AVAILABLE'
         AND expiry_date > UTC_TIMESTAMP()`,
      [unit.blood_group, unit.component_type]
    );
    const remaining = Number(availCount[0].available);
    if (remaining < LOW_STOCK_THRESHOLD) {
      await insertEvent(connection, {
        type: 'BLOOD_STOCK_LOW',
        summary: `LOW STOCK ALERT: Only ${remaining} unit(s) of ${unit.blood_group.replace('_', ' ')} ${unit.component_type.replaceAll('_', ' ')} remaining in blood inventory.`,
        priority: 'HIGH',
        entityType: 'BLOOD_INVENTORY',
        entityId: id
      }, { type: 'STAFF', id: staff.id });
    }

    await connection.commit();

    liveUpdates.publishUpdate({
      type: 'BLOOD_UNIT_ISSUED',
      unitId: id,
      patientId,
      roles: ['BLOOD_BANK_STAFF', 'DOCTOR', 'NURSE', 'ADMIN']
    });

    return { message: `Blood unit ${unit.unit_code} issued successfully.`, remainingAvailable: remaining };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function discardOrQuarantineUnit(unitId, staff, input) {
  const id = Number(unitId);
  const action = String(input.action || '').toUpperCase();
  if (!['QUARANTINED', 'DISCARDED'].includes(action)) {
    throw new Error('Action must be QUARANTINED or DISCARDED.');
  }
  const notes = normalizeText(input.notes, 'Reason / notes', 500);

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [units] = await connection.execute(
      'SELECT id, unit_code, status FROM blood_inventory_units WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!units.length) throw new Error('Blood unit not found.');
    const unit = units[0];

    if (['ISSUED', 'DISCARDED'].includes(unit.status)) {
      throw new Error(`Unit cannot be ${action.toLowerCase()}; current status is ${unit.status}.`);
    }
    if (unit.status === action) {
      throw new Error(`Unit is already marked as ${action.toLowerCase()}.`);
    }
    if (action === 'QUARANTINED' && !['AVAILABLE', 'RESERVED'].includes(unit.status)) {
      throw new Error(`Only available or reserved units can be quarantined (current: ${unit.status}).`);
    }

    const prevStatus = unit.status;
    const [updateResult] = await connection.execute(
      `UPDATE blood_inventory_units
       SET status = ?, reserved_for_request_id = NULL, updated_by_staff_id = ?
       WHERE id = ? AND status = ?`,
      [action, staff.id, id, prevStatus]
    );
    if (!updateResult.affectedRows) {
      throw new Error('The blood unit status changed while the action was being applied. Reload and retry.');
    }

    await connection.execute(
      `INSERT INTO blood_inventory_transactions
        (unit_id, transaction_type, previous_status, new_status, actor_staff_id, actor_name, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, action, prevStatus, action, staff.id, staff.name, notes]
    );

    await syncAggregateBloodInventory(connection);

    await connection.commit();

    liveUpdates.publishUpdate({
      type: 'BLOOD_INVENTORY_UPDATED',
      unitId: id,
      roles: ['BLOOD_BANK_STAFF', 'ADMIN']
    });

    return { message: `Unit marked as ${action.toLowerCase()}.` };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function getInventorySummary() {
  // A single grouped scan keeps the overview totals consistent with the unit
  // list and avoids the previous full-table second pass. Units whose expiry has
  // passed are reported as expired even if the 10s monitor has not yet flipped
  // their status, and they are never counted as available or reserved stock.
  const [rows] = await db.query(
    `SELECT blood_group, component_type,
            COUNT(*) AS total_units,
            COALESCE(SUM(status = 'AVAILABLE' AND expiry_date > UTC_TIMESTAMP()), 0) AS available,
            COALESCE(SUM(status = 'RESERVED' AND expiry_date > UTC_TIMESTAMP()), 0) AS reserved,
            COALESCE(SUM(status = 'ISSUED'), 0) AS issued,
            COALESCE(SUM(status = 'QUARANTINED'), 0) AS quarantined,
            COALESCE(SUM(status = 'EXPIRED' OR (status IN ('AVAILABLE', 'RESERVED') AND expiry_date <= UTC_TIMESTAMP())), 0) AS expired,
            COALESCE(SUM(status = 'DISCARDED'), 0) AS discarded,
            COALESCE(SUM(status = 'AVAILABLE' AND expiry_date > UTC_TIMESTAMP()
              AND expiry_date <= DATE_ADD(UTC_TIMESTAMP(), INTERVAL 48 HOUR)), 0) AS expiring_soon
     FROM blood_inventory_units
     GROUP BY blood_group, component_type
     ORDER BY blood_group, component_type`
  );

  const numeric = ['total_units', 'available', 'reserved', 'issued', 'quarantined', 'expired', 'discarded', 'expiring_soon'];
  const stockByGroup = rows.map(row => {
    const item = { blood_group: row.blood_group, component_type: row.component_type };
    for (const key of numeric) item[key] = Number(row[key]) || 0;
    return item;
  });

  const totals = Object.fromEntries(numeric.map(key => [key, 0]));
  const byGroup = new Map([...BLOOD_GROUPS].map(group => [group, {
    blood_group: group, total_units: 0, available: 0, reserved: 0, issued: 0, expired: 0, expiring_soon: 0
  }]));
  for (const item of stockByGroup) {
    totals.total_units += item.total_units;
    for (const key of numeric) totals[key] += item[key];
    const group = byGroup.get(item.blood_group);
    if (!group) continue;
    group.total_units += item.total_units;
    group.available += item.available;
    group.reserved += item.reserved;
    group.issued += item.issued;
    group.expired += item.expired;
    group.expiring_soon += item.expiring_soon;
  }

  const lowStock = stockByGroup.filter(item => item.available < LOW_STOCK_THRESHOLD);

  return {
    totals,
    stockByGroup,
    byBloodGroup: [...BLOOD_GROUPS].map(group => byGroup.get(group)),
    lowStock
  };
}

async function getBloodBankOverview() {
  const [requestRows] = await db.query(
    `SELECT
       COALESCE(SUM(status IN ('AWAITING_COLLECTION', 'COLLECTION_IN_PROGRESS', 'SAMPLE_COLLECTED')), 0) AS pending_requests,
       COALESCE(SUM(status = 'IN_TRANSIT'), 0) AS awaiting_receipt,
       COALESCE(SUM(status IN ('RECEIVED_BY_BLOOD_BANK', 'TESTING_IN_PROGRESS', 'RESULT_READY', 'REVIEWED_BY_DOCTOR', 'COMPLETED')), 0) AS samples_received,
       COALESCE(SUM(status = 'RECEIVED_BY_BLOOD_BANK'), 0) AS awaiting_testing,
       COALESCE(SUM(status = 'TESTING_IN_PROGRESS'), 0) AS testing_in_progress,
       COALESCE(SUM(status = 'RESULT_READY'), 0) AS results_ready,
       COALESCE(SUM(status = 'REJECTED'), 0) AS rejected,
       COALESCE(SUM(status = 'COMPLETED' AND completed_at >= DATE_ADD(
         DATE(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE)), INTERVAL -330 MINUTE)), 0) AS completed_today,
       COUNT(*) AS total_requests
     FROM blood_requests`
  );
  const counts = requestRows[0] || {};

  const [recentActivity] = await db.query(
    `SELECT kind, activity_id, reference, status, previous_status, actor_name, notes, patient_name, created_at
     FROM (
       SELECT 'REQUEST' AS kind, h.id AS activity_id, br.request_code AS reference,
              h.status AS status, h.previous_status AS previous_status,
              h.changed_by_name AS actor_name, h.notes AS notes,
              p.name AS patient_name, h.created_at AS created_at
       FROM blood_request_status_history h
       JOIN blood_requests br ON br.id = h.request_id
       JOIN patients p ON p.id = br.patient_id
       UNION ALL
       SELECT 'INVENTORY' AS kind, t.id AS activity_id, u.unit_code AS reference,
              t.new_status AS status, t.previous_status AS previous_status,
              t.actor_name AS actor_name, t.notes AS notes,
              p2.name AS patient_name, t.created_at AS created_at
       FROM blood_inventory_transactions t
       JOIN blood_inventory_units u ON u.id = t.unit_id
       LEFT JOIN patients p2 ON p2.id = t.related_patient_id
     ) activity
     ORDER BY created_at DESC, activity_id DESC
     LIMIT 10`
  );

  const inventory = await getInventorySummary();

  return {
    requests: {
      pending: Number(counts.pending_requests) || 0,
      awaitingReceipt: Number(counts.awaiting_receipt) || 0,
      samplesReceived: Number(counts.samples_received) || 0,
      awaitingTesting: Number(counts.awaiting_testing) || 0,
      testingInProgress: Number(counts.testing_in_progress) || 0,
      resultsReady: Number(counts.results_ready) || 0,
      rejected: Number(counts.rejected) || 0,
      completedToday: Number(counts.completed_today) || 0,
      total: Number(counts.total_requests) || 0
    },
    inventory,
    byBloodGroup: inventory.byBloodGroup,
    lowStock: inventory.lowStock,
    recentActivity
  };
}

async function listInventoryTransactions(unitId = null) {
  let where = '';
  const params = [];
  if (unitId) {
    where = 'WHERE t.unit_id = ?';
    params.push(unitId);
  }

  const [rows] = await db.execute(
    `SELECT t.id, t.unit_id, u.unit_code, u.blood_group, u.component_type,
            t.transaction_type, t.previous_status, t.new_status,
            t.actor_staff_id, t.actor_name, s.role AS actor_role, t.related_request_id,
            t.related_patient_id, p.name AS patient_name,
            t.notes, t.created_at
     FROM blood_inventory_transactions t
     JOIN blood_inventory_units u ON u.id = t.unit_id
     LEFT JOIN staff s ON s.id = t.actor_staff_id
     LEFT JOIN patients p ON p.id = t.related_patient_id
     ${where}
     ORDER BY t.created_at DESC, t.id DESC
     LIMIT 300`,
    params
  );
  return rows;
}

// ----------------- AUTOMATED EXPIRY & LOW STOCK ALERTS -----------------

async function checkBloodInventoryAlerts() {
  const connection = await db.getConnection();
  let alertsCount = 0;
  try {
    await connection.beginTransaction();

    // 0. Warn once per unit that is due to expire within the next 24 hours
    const [expiringUnits] = await connection.execute(
      `SELECT u.id, u.unit_code, u.blood_group, u.component_type, u.expiry_date
       FROM blood_inventory_units u
       WHERE u.status IN ('AVAILABLE', 'RESERVED')
         AND u.expiry_date > UTC_TIMESTAMP()
         AND u.expiry_date <= DATE_ADD(UTC_TIMESTAMP(), INTERVAL 24 HOUR)
         AND NOT EXISTS (
           SELECT 1 FROM events e
           WHERE e.event_type = 'BLOOD_UNIT_EXPIRING'
             AND e.related_entity_type = 'BLOOD_UNIT' AND e.related_entity_id = u.id)
       FOR UPDATE`
    );

    for (const unit of expiringUnits) {
      await insertEvent(connection, {
        type: 'BLOOD_UNIT_EXPIRING',
        summary: `Blood Unit ${unit.unit_code} (${unit.blood_group.replace('_', ' ')} ${unit.component_type.replaceAll('_', ' ')}) expires within 24 hours; prioritise use or quarantine.`,
        priority: 'HIGH',
        entityType: 'BLOOD_UNIT',
        entityId: unit.id
      }, { type: 'STAFF', id: 1 });
      alertsCount += 1;
    }

    // 1. Mark expired units
    const [expiredUnits] = await connection.execute(
      `SELECT id, unit_code, blood_group, component_type, status, reserved_for_request_id
       FROM blood_inventory_units
       WHERE status IN ('AVAILABLE', 'RESERVED') AND expiry_date <= UTC_TIMESTAMP()
       FOR UPDATE`
    );

    for (const unit of expiredUnits) {
      const [expiryUpdate] = await connection.execute(
        `UPDATE blood_inventory_units
         SET status = 'EXPIRED', reserved_for_request_id = NULL
         WHERE id = ? AND status IN ('AVAILABLE', 'RESERVED')`,
        [unit.id]
      );
      if (!expiryUpdate.affectedRows) continue;
      await connection.execute(
        `INSERT INTO blood_inventory_transactions
          (unit_id, transaction_type, previous_status, new_status, actor_name, related_request_id, notes)
         VALUES (?, 'MARKED_EXPIRED', ?, 'EXPIRED', 'Automated Expiry Monitor', ?, 'Unit reached expiration datetime')`,
        [unit.id, unit.status, unit.reserved_for_request_id || null]
      );
      await insertEvent(connection, {
        type: 'BLOOD_UNIT_EXPIRED',
        summary: `Blood Unit ${unit.unit_code} (${unit.blood_group.replace('_', ' ')} ${unit.component_type.replaceAll('_', ' ')}) has expired and is quarantined from issue.`,
        priority: 'HIGH',
        entityType: 'BLOOD_UNIT',
        entityId: unit.id
      }, { type: 'STAFF', id: 1 });
      alertsCount += 1;
    }

    if (expiredUnits.length) {
      await syncAggregateBloodInventory(connection);
    }

    await connection.commit();
    lastInventoryAlertError = null;
    lastInventoryAlertErrorAt = 0;
    suppressedInventoryAlertErrors = 0;
  } catch (error) {
    await connection.rollback();
    // The worker runs every 10s; log the first failure in full, then suppress
    // identical repeats for a cooldown window instead of flooding the terminal.
    const signature = `${error.code || 'ERROR'}:${error.message}`;
    const now = Date.now();
    if (signature === lastInventoryAlertError && now - lastInventoryAlertErrorAt < INVENTORY_ALERT_ERROR_LOG_INTERVAL_MS) {
      suppressedInventoryAlertErrors += 1;
    } else {
      const repeatNote = suppressedInventoryAlertErrors
        ? ` (also failed ${suppressedInventoryAlertErrors} time(s) since the previous log)`
        : '';
      console.error(`Error in checkBloodInventoryAlerts${repeatNote}:`, error);
      lastInventoryAlertError = signature;
      lastInventoryAlertErrorAt = now;
      suppressedInventoryAlertErrors = 0;
    }
  } finally {
    connection.release();
  }
  return alertsCount;
}

module.exports = {
  BLOOD_GROUPS,
  COMPONENT_TYPES,
  REQUEST_STATUSES,
  INVENTORY_STATUSES,
  LOW_STOCK_THRESHOLD,
  createBloodRequest,
  listBloodRequests,
  getBloodRequestDetails,
  nurseStartCollection,
  nurseRecordCollection,
  nurseDispatchSample,
  bloodBankReceiveSample,
  bloodBankStartTesting,
  bloodBankSaveDraftResult,
  bloodBankPublishResult,
  doctorReviewResult,
  cancelBloodRequest,
  getBloodBankOverview,
  listInventoryUnits,
  addInventoryUnit,
  updateInventoryStorage,
  reserveInventoryUnit,
  releaseReservation,
  issueInventoryUnit,
  discardOrQuarantineUnit,
  getInventorySummary,
  listInventoryTransactions,
  checkBloodInventoryAlerts,
  syncAggregateBloodInventory
};
