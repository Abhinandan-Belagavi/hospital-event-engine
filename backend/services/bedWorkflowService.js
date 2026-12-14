const db = require('../config/db');

async function insertEvent(connection, eventType, summary, patientId, staff, assignmentId) {
  const [result] = await connection.execute(
    `INSERT INTO events
      (event_type, summary, patient_id, target_staff_id, created_by_type, created_by_id,
       related_entity_type, related_entity_id)
     VALUES (?, ?, ?, ?, 'STAFF', ?, 'BED_ASSIGNMENT', ?)`,
    [eventType, summary, patientId, staff.targetStaffId || (staff.role === 'DOCTOR' ? staff.id : null),
      staff.id, assignmentId]
  );
  return result.insertId;
}

async function recordBedStatus(connection, bed, assignmentId, nextStatus, notes, staff) {
  await connection.execute(
    `INSERT INTO bed_status_history
      (bed_id, assignment_id, previous_status, status, notes,
       updated_by_staff_id, updated_by_name)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [bed.id, assignmentId, bed.status, nextStatus, notes || null, staff.id, staff.name]
  );
}

async function listBeds() {
  const [beds] = await db.execute(
    `SELECT b.id, b.bed_number, b.ward, b.room_number, b.bed_type, b.status, b.patient_id,
            p.patient_code, p.name AS patient_name, a.admission_at, a.assigned_at,
            a.vacated_at, a.discharged_at, a.handover_notes
     FROM beds b
     LEFT JOIN patients p ON p.id = b.patient_id
     LEFT JOIN bed_assignments a ON a.bed_id = b.id AND a.cleared_at IS NULL
     ORDER BY b.ward, b.room_number, b.bed_number`
  );
  return beds;
}

async function listPatientBedHistory(patientId) {
  const [assignments] = await db.execute(
    `SELECT ba.id, p.patient_code, ba.admission_at, ba.assigned_at, ba.vacated_at,
            ba.discharged_at, ba.cleared_at, ba.discharge_status,
            ba.handover_notes, b.bed_number, b.ward,
            COALESCE(w.name, b.ward) AS ward_name,
            COALESCE(r.room_number, b.room_number) AS room_number,
            COALESCE(s.name, ba.updated_by_name) AS updated_by
     FROM bed_assignments ba
     JOIN beds b ON b.id = ba.bed_id
     JOIN patients p ON p.id = ba.patient_id
     LEFT JOIN wards w ON w.id = b.ward_id
     LEFT JOIN rooms r ON r.id = b.room_id AND r.ward_id = b.ward_id
     LEFT JOIN staff s ON s.id = ba.updated_by_staff_id
     WHERE ba.patient_id = ? ORDER BY ba.assigned_at DESC`,
    [patientId]
  );
  const [statusHistory] = await db.execute(
    `SELECT h.id, h.status, h.previous_status, h.notes, h.created_at,
            h.updated_by_staff_id, COALESCE(s.name, h.updated_by_name) AS updated_by,
            b.bed_number, b.ward
     FROM bed_status_history h
     JOIN beds b ON b.id = h.bed_id
     LEFT JOIN staff s ON s.id = h.updated_by_staff_id
     JOIN bed_assignments ba ON ba.id = h.assignment_id
     WHERE ba.patient_id = ? ORDER BY h.created_at DESC`,
    [patientId]
  );
  return { assignments, statusHistory };
}

async function assignBed(bedId, patientId, staff, notes = '') {
  const bedKey = Number(bedId);
  const patientKey = Number(patientId);
  if (!Number.isInteger(bedKey) || bedKey < 1 || !Number.isInteger(patientKey) || patientKey < 1) {
    throw new Error('Choose a valid patient and bed.');
  }
  const handoverNotes = String(notes || '').trim();
  if (handoverNotes.length > 1000) throw new Error('Handover notes must be no more than 1000 characters.');
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [beds] = await connection.execute(
      'SELECT id, bed_number, ward, status, patient_id FROM beds WHERE id = ? FOR UPDATE',
      [bedKey]
    );
    const [patients] = await connection.execute(
      'SELECT id, name, assigned_doctor_id, ward_name, bed_name FROM patients WHERE id = ? AND active = 1 FOR UPDATE',
      [patientKey]
    );
    if (!beds.length) throw new Error('Bed was not found.');
    if (!patients.length) throw new Error('Patient was not found.');
    const bed = beds[0];
    const patient = patients[0];
    if (bed.status !== 'AVAILABLE' || bed.patient_id) throw new Error('That bed is not available.');
    if (patient.ward_name || patient.bed_name) {
      throw new Error('Vacate and clear the patient’s current bed before assigning another bed.');
    }
    const [existing] = await connection.execute(
      'SELECT id FROM bed_assignments WHERE bed_id = ? AND cleared_at IS NULL LIMIT 1 FOR UPDATE',
      [bedKey]
    );
    if (existing.length) throw new Error('That bed already has an active assignment.');
    const [assignmentResult] = await connection.execute(
      `INSERT INTO bed_assignments
        (bed_id, patient_id, admission_at, assigned_at, handover_notes,
         updated_by_staff_id, updated_by_name)
       VALUES (?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), ?, ?, ?)`,
      [bedKey, patientKey, handoverNotes || null, staff.id, staff.name]
    );
    const assignmentId = assignmentResult.insertId;
    await connection.execute(
      `UPDATE beds SET status = 'OCCUPIED', patient_id = ? WHERE id = ? AND status = 'AVAILABLE'`,
      [patientKey, bedKey]
    );
    await connection.execute(
      'UPDATE patients SET ward_name = ?, bed_name = ? WHERE id = ?',
      [bed.ward, bed.bed_number, patientKey]
    );
    await recordBedStatus(connection, bed, assignmentId, 'OCCUPIED', handoverNotes, staff);
    const eventId = await insertEvent(
      connection, 'BED_ASSIGNED',
      `${patient.name} assigned to ${bed.ward}, bed ${bed.bed_number}.`,
      patientKey, { ...staff, targetStaffId: patient.assigned_doctor_id }, assignmentId
    );
    await connection.commit();
    return { assignmentId, eventId, bedId: bedKey, patientId: patientKey };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function vacateBed(bedId, staff, { discharge = true, notes = '' } = {}) {
  const id = Number(bedId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid bed ID.');
  const handoverNotes = String(notes || '').trim();
  if (handoverNotes.length > 1000) throw new Error('Handover notes must be no more than 1000 characters.');
  if (typeof discharge !== 'boolean') throw new Error('Discharge status must be true or false.');
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [beds] = await connection.execute(
      `SELECT b.id, b.bed_number, b.ward, b.status, b.patient_id, p.name AS patient_name,
              p.assigned_doctor_id, ba.id AS assignment_id
       FROM beds b
       JOIN patients p ON p.id = b.patient_id
       JOIN bed_assignments ba ON ba.bed_id = b.id AND ba.cleared_at IS NULL
       WHERE b.id = ? FOR UPDATE`,
      [id]
    );
    if (!beds.length || beds[0].status !== 'OCCUPIED') {
      throw new Error('Only an occupied bed can be recorded as vacating.');
    }
    const bed = beds[0];
    await connection.execute(
      `UPDATE beds SET status = 'DISCHARGE_PENDING' WHERE id = ?`,
      [id]
    );
    await connection.execute(
      `UPDATE bed_assignments SET vacated_at = UTC_TIMESTAMP(3),
         discharged_at = IF(?, UTC_TIMESTAMP(3), NULL),
         discharge_status = 'DISCHARGE_PENDING', handover_notes = ?,
         updated_by_staff_id = ?, updated_by_name = ?, updated_at = UTC_TIMESTAMP(3)
       WHERE id = ? AND cleared_at IS NULL`,
      [discharge, handoverNotes || null, staff.id, staff.name, bed.assignment_id]
    );
    await recordBedStatus(connection, bed, bed.assignment_id, 'DISCHARGE_PENDING', handoverNotes, staff);
    const eventIds = [await insertEvent(
      connection, 'BED_VACATING_RECORDED',
      `${bed.patient_name} recorded as vacating ${bed.ward}, bed ${bed.bed_number}.`,
      bed.patient_id, { ...staff, targetStaffId: bed.assigned_doctor_id }, bed.assignment_id
    )];
    if (discharge) {
      eventIds.push(await insertEvent(
        connection, 'PATIENT_DISCHARGE_RECORDED',
        `Discharge recorded for ${bed.patient_name}; bed clearance is still required.`,
        bed.patient_id, { ...staff, targetStaffId: bed.assigned_doctor_id }, bed.assignment_id
      ));
    }
    await connection.commit();
    return { bedId: id, eventIds, status: 'DISCHARGE_PENDING' };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function requireCleaning(bedId, staff, notes = '') {
  const id = Number(bedId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid bed ID.');
  const detail = String(notes || '').trim();
  if (detail.length > 1000) throw new Error('Notes must be no more than 1000 characters.');
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [beds] = await connection.execute(
      `SELECT b.id, b.bed_number, b.ward, b.status, b.patient_id,
              p.name AS patient_name, p.assigned_doctor_id, ba.id AS assignment_id
       FROM beds b LEFT JOIN patients p ON p.id = b.patient_id
       LEFT JOIN bed_assignments ba ON ba.bed_id = b.id AND ba.cleared_at IS NULL
       WHERE b.id = ? FOR UPDATE`,
      [id]
    );
    if (!beds.length || beds[0].status !== 'DISCHARGE_PENDING') {
      throw new Error('Only a vacating bed can be marked as requiring cleaning.');
    }
    const bed = beds[0];
    await connection.execute("UPDATE beds SET status = 'CLEANING_REQUIRED' WHERE id = ?", [id]);
    await recordBedStatus(connection, bed, bed.assignment_id, 'CLEANING_REQUIRED', detail, staff);
    const eventId = await insertEvent(
      connection, 'BED_CLEANING_REQUIRED',
      `Cleaning required for ${bed.ward}, bed ${bed.bed_number}.`,
      null, { ...staff, targetStaffId: bed.assigned_doctor_id }, bed.assignment_id
    );
    await connection.commit();
    return { bedId: id, eventId, status: 'CLEANING_REQUIRED' };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function markAvailable(bedId, staff, notes = '') {
  const id = Number(bedId);
  if (!Number.isInteger(id) || id < 1) throw new Error('Provide a valid bed ID.');
  const detail = String(notes || '').trim();
  if (detail.length > 1000) throw new Error('Notes must be no more than 1000 characters.');
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [beds] = await connection.execute(
      `SELECT b.id, b.bed_number, b.ward, b.status, b.patient_id,
              p.name AS patient_name, p.assigned_doctor_id, ba.id AS assignment_id
       FROM beds b LEFT JOIN patients p ON p.id = b.patient_id
       LEFT JOIN bed_assignments ba ON ba.bed_id = b.id AND ba.cleared_at IS NULL
       WHERE b.id = ? FOR UPDATE`,
      [id]
    );
    if (!beds.length || beds[0].status !== 'CLEANING_REQUIRED') {
      throw new Error('Bed must complete the cleaning clearance before it can become available.');
    }
    const bed = beds[0];
    if (bed.assignment_id) {
      await connection.execute(
        `UPDATE bed_assignments SET cleared_at = UTC_TIMESTAMP(3),
           discharge_status = IF(discharged_at IS NULL, 'VACATED', 'DISCHARGED'),
           updated_by_staff_id = ?, updated_by_name = ?, updated_at = UTC_TIMESTAMP(3)
         WHERE id = ? AND cleared_at IS NULL`,
        [staff.id, staff.name, bed.assignment_id]
      );
    }
    await connection.execute(
      "UPDATE beds SET status = 'AVAILABLE', patient_id = NULL WHERE id = ?",
      [id]
    );
    if (bed.patient_id) {
      await connection.execute(
        'UPDATE patients SET ward_name = NULL, bed_name = NULL WHERE id = ?',
        [bed.patient_id]
      );
    }
    await recordBedStatus(connection, bed, bed.assignment_id, 'AVAILABLE', detail, staff);
    const eventId = await insertEvent(
      connection, 'BED_AVAILABLE',
      `${bed.ward}, bed ${bed.bed_number} completed clearance and is available.`,
      null, { ...staff, targetStaffId: bed.assigned_doctor_id }, bed.assignment_id
    );
    await connection.commit();
    return { bedId: id, eventId, status: 'AVAILABLE' };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

module.exports = { listBeds, listPatientBedHistory, assignBed, vacateBed, requireCleaning, markAvailable };
