const db = require('../config/db');
const liveUpdates = require('./liveUpdateService');
const nurseAccess = require('./nurseAccessService');

function validationError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function insertEvent(connection, {
  type, summary, priority = 'NORMAL', patientId = null, targetStaffId = null,
  targetNurseId = null, entityType = 'PATIENT', entityId = null, actorId
}) {
  const [result] = await connection.execute(
    `INSERT INTO events
      (event_type, summary, priority, status, patient_id, target_staff_id,
       target_nurse_id, created_by_type, created_by_id, related_entity_type, related_entity_id)
     VALUES (?, ?, ?, 'PENDING', ?, ?, ?, 'STAFF', ?, ?, ?)`,
    [type, summary, priority, patientId, targetStaffId, targetNurseId,
      actorId, entityType, entityId || patientId]
  );
  return result.insertId;
}

async function listAllocationOptions() {
  const [doctors] = await db.execute(
    "SELECT id, name FROM staff WHERE role = 'DOCTOR' AND active = 1 ORDER BY name"
  );
  const [wards] = await db.execute(
    `SELECT w.id, w.name, w.ward_type
     FROM wards w WHERE w.status = 'ACTIVE' ORDER BY w.name`
  );
  const [rooms] = await db.execute(
    `SELECT r.id, r.ward_id, r.room_number, r.room_type
     FROM rooms r JOIN wards w ON w.id = r.ward_id
     WHERE r.status = 'ACTIVE' AND w.status = 'ACTIVE'
     ORDER BY r.room_number`
  );
  const [beds] = await db.execute(
    `SELECT b.id, b.bed_number, b.ward, b.room_number, b.ward_id, b.room_id,
            b.bed_type, b.status, b.patient_id,
            p.patient_code, p.name AS patient_name
     FROM beds b
     JOIN wards w ON w.id = b.ward_id AND w.status = 'ACTIVE'
     JOIN rooms r ON r.id = b.room_id AND r.ward_id = w.id AND r.status = 'ACTIVE'
     LEFT JOIN patients p ON p.id = b.patient_id
     ORDER BY w.name, r.room_number, LENGTH(b.bed_number), b.bed_number`
  );
  return {
    doctors,
    wards: wards.map(ward => ({
      ...ward,
      rooms: rooms.filter(room => Number(room.ward_id) === Number(ward.id))
    })),
    rooms,
    beds
  };
}

function assertActiveHierarchy(bed, input = {}) {
  if (!bed.ward_id || !bed.room_id || !bed.ward_name || bed.room_number === null || bed.room_number === undefined) {
    throw validationError(
      'That bed is not linked to a configured ward and room. Ask the Admin to complete the ward hierarchy.',
      409
    );
  }
  if (bed.ward_status !== 'ACTIVE' || bed.room_status !== 'ACTIVE') {
    throw validationError('That bed belongs to an inactive ward or room.', 409);
  }
  if (input.wardId !== undefined && Number(input.wardId) !== Number(bed.ward_id)) {
    throw validationError('The selected bed does not belong to the chosen ward.');
  }
  if (input.roomId !== undefined && Number(input.roomId) !== Number(bed.room_id)) {
    throw validationError('The selected bed does not belong to the chosen room.');
  }
  if (input.ward !== undefined && String(input.ward).trim() !== bed.ward_name) {
    throw validationError('The selected bed does not belong to the chosen ward.');
  }
  if (input.roomNumber !== undefined && String(input.roomNumber).trim() !== String(bed.room_number)) {
    throw validationError('The selected bed does not belong to the chosen room.');
  }
}

async function allocatePatient(patientId, input, actor) {
  const id = Number(patientId);
  if (!Number.isInteger(id) || id < 1) throw validationError('Provide a valid patient ID.');
  const rawCareType = String(input.careType || (input.bedRequired === true ? 'INPATIENT' : input.bedRequired === false ? 'OUTPATIENT' : '')).trim().toUpperCase();
  if (!['OUTPATIENT', 'INPATIENT'].includes(rawCareType)) {
    throw validationError('Choose whether the patient requires a bed (outpatient or inpatient).');
  }
  const doctorId = Number(input.doctorId);
  if (!Number.isInteger(doctorId) || doctorId < 1) throw validationError('Select an active doctor.');
  const notes = input.notes ? String(input.notes).trim().slice(0, 1000) : null;

  let consultationRoom = null;
  let bedId = null;
  if (rawCareType === 'OUTPATIENT') {
    consultationRoom = String(input.consultationRoom || '').trim();
    if (!consultationRoom || consultationRoom.length > 50) {
      throw validationError('Enter the doctor consultation room number (for example 207).');
    }
  } else {
    bedId = Number(input.bedId);
    if (!Number.isInteger(bedId) || bedId < 1) throw validationError('Select an available bed.');
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [patients] = await connection.execute(
      `SELECT id, name, patient_code, assigned_doctor_id, ward_name, bed_name, care_type
       FROM patients WHERE id = ? AND active = 1 FOR UPDATE`,
      [id]
    );
    if (!patients.length) throw validationError('Patient was not found.', 404);
    const patient = patients[0];

    const [doctors] = await connection.execute(
      "SELECT id, name FROM staff WHERE id = ? AND role = 'DOCTOR' AND active = 1 FOR UPDATE",
      [doctorId]
    );
    if (!doctors.length) throw validationError('The selected doctor is not active.');
    const doctor = doctors[0];

    const [activeAssignments] = await connection.execute(
      'SELECT id, bed_id FROM bed_assignments WHERE patient_id = ? AND cleared_at IS NULL FOR UPDATE',
      [id]
    );

    if (rawCareType === 'OUTPATIENT') {
      if (activeAssignments.length) {
        throw validationError('This patient currently occupies a bed. Record discharge or vacating before switching to outpatient consultation.', 409);
      }
      await connection.execute(
        `UPDATE patients SET assigned_doctor_id = ?, ward_name = NULL, bed_name = NULL,
           care_type = 'OUTPATIENT', consultation_room = ?, consultation_status = 'WAITING_FOR_DOCTOR'
         WHERE id = ?`,
        [doctorId, consultationRoom, id]
      );
      const eventId = await insertEvent(connection, {
        type: 'OUTPATIENT_ALLOCATED',
        summary: `${patient.name} allocated to ${doctor.name} for outpatient consultation in room ${consultationRoom}.`,
        patientId: id,
        targetStaffId: doctorId,
        entityType: 'PATIENT',
        entityId: id,
        actorId: actor.id
      });
      await connection.commit();
      liveUpdates.publishUpdate({
        type: 'OUTPATIENT_ALLOCATED',
        patientId: id,
        targetStaffId: doctorId,
        requiresAssignedDoctor: true,
        roles: ['ADMIN', 'RECEPTIONIST', 'DOCTOR']
      });
      return {
        patientId: id, patientCode: patient.patient_code, careType: 'OUTPATIENT',
        doctorId, doctorName: doctor.name, consultationRoom,
        consultationStatus: 'WAITING_FOR_DOCTOR', eventId
      };
    }

    if (activeAssignments.length) {
      throw validationError('This patient already has an active bed assignment.', 409);
    }

    const [beds] = await connection.execute(
      `SELECT b.id, b.bed_number, b.ward, b.bed_type, b.status, b.patient_id,
              w.id AS ward_id, w.name AS ward_name, w.status AS ward_status,
              r.id AS room_id, r.room_number, r.status AS room_status
       FROM beds b
       LEFT JOIN wards w ON w.id = b.ward_id
       LEFT JOIN rooms r ON r.id = b.room_id AND r.ward_id = w.id
       WHERE b.id = ? FOR UPDATE`,
      [bedId]
    );
    if (!beds.length) throw validationError('Bed was not found.', 404);
    const bed = beds[0];
    assertActiveHierarchy(bed, input);
    if (bed.status !== 'AVAILABLE' || bed.patient_id) {
      throw validationError('That bed is not available.', 409);
    }

    const responsibleNurse = await nurseAccess.responsibleNurseForBed(bed.id, connection);

    const [assignment] = await connection.execute(
      `INSERT INTO bed_assignments
        (bed_id, patient_id, admission_at, discharge_status, handover_notes,
         responsible_nurse_id, updated_by_staff_id, updated_by_name)
       VALUES (?, ?, UTC_TIMESTAMP(3), 'ADMITTED', ?, ?, ?, ?)`,
      [bed.id, id, notes, responsibleNurse ? responsibleNurse.nurse_staff_id : null,
        actor.id, actor.name || 'Receptionist']
    );

    const [bedUpdate] = await connection.execute(
      `UPDATE beds SET status = 'OCCUPIED', patient_id = ?
       WHERE id = ? AND status = 'AVAILABLE' AND patient_id IS NULL`,
      [id, bed.id]
    );
    if (!bedUpdate.affectedRows) throw validationError('That bed was just occupied by another patient.', 409);

    await connection.execute(
      `UPDATE patients SET assigned_doctor_id = ?, ward_name = ?, bed_name = ?,
         care_type = 'INPATIENT', consultation_room = NULL, consultation_status = NULL
       WHERE id = ?`,
      [doctorId, bed.ward_name, bed.bed_number, id]
    );

    await connection.execute(
      `INSERT INTO bed_status_history
        (bed_id, assignment_id, previous_status, status, notes, updated_by_staff_id, updated_by_name)
       VALUES (?, ?, 'AVAILABLE', 'OCCUPIED', ?, ?, ?)`,
      [bed.id, assignment.insertId, notes || 'Inpatient admission allocated by reception',
        actor.id, actor.name || 'Receptionist']
    );

    const nurseLabel = responsibleNurse ? `${responsibleNurse.nurse_name} (nurse)` : 'No nurse assigned yet';
    const eventId = await insertEvent(connection, {
      type: 'INPATIENT_ADMITTED',
      summary: `${patient.name} admitted to ${bed.ward_name} / Room ${bed.room_number} / Bed ${bed.bed_number} under ${doctor.name}. Responsible nurse: ${nurseLabel}.`,
      patientId: id,
      targetStaffId: doctorId,
      targetNurseId: responsibleNurse ? responsibleNurse.nurse_staff_id : null,
      entityType: 'BED_ASSIGNMENT',
      entityId: assignment.insertId,
      actorId: actor.id
    });

    await connection.commit();
    liveUpdates.publishUpdate({
      type: 'INPATIENT_ADMITTED',
      patientId: id,
      targetStaffId: doctorId,
      targetNurseId: responsibleNurse ? responsibleNurse.nurse_staff_id : null,
      requiresAssignedDoctor: true,
      roles: ['ADMIN', 'RECEPTIONIST', 'DOCTOR', 'NURSE']
    });

    return {
      patientId: id, patientCode: patient.patient_code, careType: 'INPATIENT',
      doctorId, doctorName: doctor.name,
      bedId: bed.id, bedNumber: bed.bed_number, wardId: bed.ward_id, roomId: bed.room_id,
      ward: bed.ward_name, roomNumber: bed.room_number,
      assignmentId: assignment.insertId,
      responsibleNurseId: responsibleNurse ? responsibleNurse.nurse_staff_id : null,
      responsibleNurseName: responsibleNurse ? responsibleNurse.nurse_name : null,
      eventId
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function transferPatient(patientId, input, actor) {
  const id = Number(patientId);
  if (!Number.isInteger(id) || id < 1) throw validationError('Provide a valid patient ID.');
  const bedId = Number(input.bedId);
  if (!Number.isInteger(bedId) || bedId < 1) throw validationError('Select an available destination bed.');
  const notes = input.notes ? String(input.notes).trim().slice(0, 1000) : null;

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [patients] = await connection.execute(
      `SELECT p.id, p.name, p.patient_code, p.assigned_doctor_id,
              doc.name AS doctor_name
       FROM patients p
       LEFT JOIN staff doc ON doc.id = p.assigned_doctor_id
       WHERE p.id = ? AND p.active = 1 FOR UPDATE`,
      [id]
    );
    if (!patients.length) throw validationError('Patient was not found.', 404);
    const patient = patients[0];

    const [current] = await connection.execute(
      `SELECT ba.id AS assignment_id, ba.bed_id, ba.admission_at,
              b.bed_number, b.status AS bed_status,
              w.name AS ward_name, r.room_number
       FROM bed_assignments ba
       JOIN beds b ON b.id = ba.bed_id
       LEFT JOIN wards w ON w.id = b.ward_id
       LEFT JOIN rooms r ON r.id = b.room_id AND r.ward_id = b.ward_id
       WHERE ba.patient_id = ? AND ba.cleared_at IS NULL
       FOR UPDATE`,
      [id]
    );
    if (!current.length) {
      throw validationError('This patient does not have an active bed assignment to transfer.', 409);
    }
    const oldBed = current[0];
    if (Number(oldBed.bed_id) === bedId) {
      throw validationError('Choose a different destination bed for the transfer.');
    }
    const oldNurse = await nurseAccess.responsibleNurseForPatient(id, connection);

    const [destinations] = await connection.execute(
      `SELECT b.id, b.bed_number, b.ward, b.bed_type, b.status, b.patient_id,
              w.id AS ward_id, w.name AS ward_name, w.status AS ward_status,
              r.id AS room_id, r.room_number, r.status AS room_status
       FROM beds b
       LEFT JOIN wards w ON w.id = b.ward_id
       LEFT JOIN rooms r ON r.id = b.room_id AND r.ward_id = w.id
       WHERE b.id = ? FOR UPDATE`,
      [bedId]
    );
    if (!destinations.length) throw validationError('Destination bed was not found.', 404);
    const destination = destinations[0];
    assertActiveHierarchy(destination, input);
    if (destination.status !== 'AVAILABLE' || destination.patient_id) {
      throw validationError('The destination bed is not available.', 409);
    }
    const destinationNurse = await nurseAccess.responsibleNurseForBed(destination.id, connection);
    const doctorId = patient.assigned_doctor_id ? Number(patient.assigned_doctor_id) : null;

    // The active-patient unique key allows only one open assignment, so the
    // previous assignment is released first. Any failure below rolls it back.
    const [oldBedUpdate] = await connection.execute(
      `UPDATE beds SET status = 'CLEANING_REQUIRED', patient_id = NULL
       WHERE id = ? AND patient_id = ?`,
      [oldBed.bed_id, id]
    );
    if (!oldBedUpdate.affectedRows) {
      throw validationError('The current bed assignment changed while the transfer was being prepared.', 409);
    }
    const [oldAssignmentUpdate] = await connection.execute(
      `UPDATE bed_assignments
       SET vacated_at = UTC_TIMESTAMP(3), cleared_at = UTC_TIMESTAMP(3),
           discharge_status = 'VACATED', updated_by_staff_id = ?,
           updated_by_name = ?, updated_at = UTC_TIMESTAMP(3)
       WHERE id = ? AND cleared_at IS NULL`,
      [actor.id, actor.name || 'Receptionist', oldBed.assignment_id]
    );
    if (!oldAssignmentUpdate.affectedRows) {
      throw validationError('The current bed assignment changed while the transfer was being prepared.', 409);
    }

    const [assignment] = await connection.execute(
      `INSERT INTO bed_assignments
        (bed_id, patient_id, admission_at, assigned_at, discharge_status, handover_notes,
         responsible_nurse_id, updated_by_staff_id, updated_by_name)
       VALUES (?, ?, COALESCE(?, UTC_TIMESTAMP(3)), UTC_TIMESTAMP(3), 'ADMITTED', ?, ?, ?, ?)`,
      [destination.id, id, oldBed.admission_at, notes,
        destinationNurse ? destinationNurse.nurse_staff_id : null,
        actor.id, actor.name || 'Receptionist']
    );
    const [bedUpdate] = await connection.execute(
      `UPDATE beds SET status = 'OCCUPIED', patient_id = ?
       WHERE id = ? AND status = 'AVAILABLE' AND patient_id IS NULL`,
      [id, destination.id]
    );
    if (!bedUpdate.affectedRows) {
      throw validationError('The destination bed was just occupied by another patient.', 409);
    }

    await connection.execute(
      `UPDATE patients SET ward_name = ?, bed_name = ?,
         care_type = 'INPATIENT', consultation_room = NULL, consultation_status = NULL
       WHERE id = ?`,
      [destination.ward_name, destination.bed_number, id]
    );

    await connection.execute(
      `INSERT INTO bed_status_history
        (bed_id, assignment_id, previous_status, status, notes, updated_by_staff_id, updated_by_name)
       VALUES (?, ?, ?, 'CLEANING_REQUIRED', ?, ?, ?)`,
      [oldBed.bed_id, oldBed.assignment_id, oldBed.bed_status,
        `Patient transferred to ${destination.ward_name} / Room ${destination.room_number} / Bed ${destination.bed_number}`,
        actor.id, actor.name || 'Receptionist']
    );
    await connection.execute(
      `INSERT INTO bed_status_history
        (bed_id, assignment_id, previous_status, status, notes, updated_by_staff_id, updated_by_name)
       VALUES (?, ?, 'AVAILABLE', 'OCCUPIED', ?, ?, ?)`,
      [destination.id, assignment.insertId,
        notes || 'Patient transferred into this bed from the previous location',
        actor.id, actor.name || 'Receptionist']
    );

    const oldLocation = `${oldBed.ward_name || 'Unassigned ward'} / Room ${oldBed.room_number || '—'} / Bed ${oldBed.bed_number}`;
    const newLocation = `${destination.ward_name} / Room ${destination.room_number} / Bed ${destination.bed_number}`;
    const nurseLabel = destinationNurse
      ? `${destinationNurse.nurse_name} (nurse)`
      : 'No nurse assigned to the destination room';
    const transferEventId = await insertEvent(connection, {
      type: 'BED_ASSIGNED',
      summary: `${patient.name} transferred from ${oldLocation} to ${newLocation}. Responsible nurse: ${nurseLabel}.`,
      patientId: id,
      targetStaffId: doctorId,
      targetNurseId: destinationNurse ? destinationNurse.nurse_staff_id : null,
      entityType: 'BED_ASSIGNMENT',
      entityId: assignment.insertId,
      actorId: actor.id
    });
    const cleaningEventId = await insertEvent(connection, {
      type: 'BED_CLEANING_REQUIRED',
      summary: `${oldLocation} requires cleaning after ${patient.name} transferred to ${newLocation}.`,
      patientId: id,
      targetStaffId: doctorId,
      targetNurseId: oldNurse ? oldNurse.nurse_staff_id : null,
      entityType: 'BED_ASSIGNMENT',
      entityId: oldBed.assignment_id,
      actorId: actor.id
    });
    await connection.execute(
      `INSERT INTO admin_audit_logs (actor_staff_id, action, details)
       VALUES (?, 'PATIENT_TRANSFERRED', ?)`,
      [actor.id, `${patient.patient_code}: ${oldLocation} to ${newLocation}`.slice(0, 255)]
    );

    await connection.commit();
    liveUpdates.publishUpdate({
      type: 'PATIENT_TRANSFERRED',
      patientId: id,
      targetStaffId: doctorId,
      targetNurseId: destinationNurse ? destinationNurse.nurse_staff_id : null,
      requiresAssignedDoctor: true,
      requiresAssignedNurse: !destinationNurse,
      roles: ['ADMIN', 'RECEPTIONIST', 'DOCTOR', 'NURSE']
    });

    return {
      patientId: id,
      patientCode: patient.patient_code,
      assignmentId: assignment.insertId,
      transferEventId,
      cleaningEventId,
      from: {
        bedId: Number(oldBed.bed_id), bedNumber: oldBed.bed_number,
        ward: oldBed.ward_name, roomNumber: oldBed.room_number,
        status: 'CLEANING_REQUIRED'
      },
      to: {
        bedId: destination.id, bedNumber: destination.bed_number,
        wardId: destination.ward_id, roomId: destination.room_id,
        ward: destination.ward_name, roomNumber: destination.room_number,
        status: 'OCCUPIED'
      },
      responsibleNurseId: destinationNurse ? destinationNurse.nurse_staff_id : null,
      responsibleNurseName: destinationNurse ? destinationNurse.nurse_name : null,
      requiresNurseAssignment: !destinationNurse
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

module.exports = { listAllocationOptions, allocatePatient, transferPatient };
