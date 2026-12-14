const db = require('../config/db');

const MAX_BEDS_PER_ROOM = 10;

function accessError(message, statusCode = 403) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function assertNursePatientAccess(nurseId, patientId, connection = db) {
  const id = Number(patientId);
  if (!Number.isInteger(id) || id < 1) throw accessError('Provide a valid patient ID.', 400);
  const [rows] = await connection.execute(
    `SELECT p.id
     FROM patients p
     JOIN bed_assignments ba ON ba.patient_id = p.id AND ba.cleared_at IS NULL
     JOIN nurse_assignment_beds nab ON nab.bed_id = ba.bed_id AND nab.ended_at IS NULL
     JOIN nurse_assignments na ON na.id = nab.assignment_id
     WHERE p.id = ? AND p.active = 1 AND na.status = 'ACTIVE' AND na.nurse_staff_id = ?
     LIMIT 1`,
    [id, nurseId]
  );
  if (!rows.length) {
    throw accessError('Patient is not within your assigned ward, room, or beds.');
  }
}

async function assertNurseBedAccess(nurseId, bedId, connection = db) {
  const id = Number(bedId);
  if (!Number.isInteger(id) || id < 1) throw accessError('Provide a valid bed ID.', 400);
  const [rows] = await connection.execute(
    `SELECT nab.bed_id
     FROM nurse_assignment_beds nab
     JOIN nurse_assignments na ON na.id = nab.assignment_id
     WHERE nab.bed_id = ? AND nab.ended_at IS NULL
       AND na.status = 'ACTIVE' AND na.nurse_staff_id = ?
     LIMIT 1`,
    [id, nurseId]
  );
  if (!rows.length) {
    throw accessError('Bed is not within your assigned ward, room, or beds.');
  }
}

async function responsibleNurseForBed(bedId, connection = db) {
  const [rows] = await connection.execute(
    `SELECT na.nurse_staff_id, s.name AS nurse_name
     FROM nurse_assignment_beds nab
     JOIN nurse_assignments na ON na.id = nab.assignment_id
     JOIN staff s ON s.id = na.nurse_staff_id
     WHERE nab.bed_id = ? AND nab.ended_at IS NULL AND na.status = 'ACTIVE'
     ORDER BY na.started_at DESC LIMIT 1`,
    [bedId]
  );
  return rows.length ? rows[0] : null;
}

async function responsibleNurseForPatient(patientId, connection = db) {
  const [rows] = await connection.execute(
    `SELECT COALESCE(
        ba.responsible_nurse_id,
        (SELECT na.nurse_staff_id
         FROM nurse_assignment_beds nab
         JOIN nurse_assignments na ON na.id = nab.assignment_id
         WHERE nab.bed_id = ba.bed_id AND nab.ended_at IS NULL AND na.status = 'ACTIVE'
         ORDER BY na.started_at DESC LIMIT 1)
      ) AS nurse_staff_id
     FROM bed_assignments ba
     WHERE ba.patient_id = ? AND ba.cleared_at IS NULL
     ORDER BY ba.assigned_at DESC LIMIT 1`,
    [patientId]
  );
  if (!rows.length || !rows[0].nurse_staff_id) return null;
  const nurseId = rows[0].nurse_staff_id;
  const [nurses] = await connection.execute(
    'SELECT id, name FROM staff WHERE id = ? AND role = \'NURSE\' AND active = 1',
    [nurseId]
  );
  return nurses.length ? { nurse_staff_id: nurses[0].id, nurse_name: nurses[0].name } : null;
}

async function listPatientsForNurse(nurseId) {
  const [rows] = await db.execute(
    `SELECT DISTINCT p.id, p.patient_code, p.name, p.mobile_number, p.address,
            p.date_of_birth, p.gender, p.blood_group, p.patient_category, p.emergency_contact,
            p.ward_name, p.bed_name, p.care_type, p.consultation_room, p.consultation_status,
            p.assigned_doctor_id, doc.name AS doctor_name,
            b.id AS bed_id, b.room_number, b.bed_type,
            ba.assigned_at, ba.admission_at, ba.handover_notes, ba.responsible_nurse_id
     FROM patients p
     JOIN bed_assignments ba ON ba.patient_id = p.id AND ba.cleared_at IS NULL
     JOIN beds b ON b.id = ba.bed_id
     JOIN nurse_assignment_beds nab ON nab.bed_id = b.id AND nab.ended_at IS NULL
     JOIN nurse_assignments na ON na.id = nab.assignment_id AND na.status = 'ACTIVE'
     LEFT JOIN staff doc ON doc.id = p.assigned_doctor_id
     WHERE p.active = 1 AND na.nurse_staff_id = ?
     ORDER BY b.ward, b.room_number, b.bed_number`,
    [nurseId]
  );
  return rows;
}

async function getPatientDetailsForNurse(nurseId, patientId) {
  await assertNursePatientAccess(nurseId, patientId);
  const [rows] = await db.execute(
    `SELECT p.id, p.patient_code, p.name, p.mobile_number, p.address,
            p.date_of_birth, p.gender, p.blood_group, p.patient_category, p.emergency_contact,
            p.ward_name, p.bed_name, p.care_type, p.consultation_room, p.consultation_status,
            p.assigned_doctor_id, doc.name AS doctor_name,
            b.id AS bed_id, b.bed_number, b.ward AS bed_ward, b.room_number, b.bed_type,
            ba.assigned_at, ba.admission_at, ba.handover_notes,
            ba.responsible_nurse_id, nurse.name AS nurse_name
     FROM patients p
     LEFT JOIN staff doc ON doc.id = p.assigned_doctor_id
     JOIN bed_assignments ba ON ba.patient_id = p.id AND ba.cleared_at IS NULL
     JOIN beds b ON b.id = ba.bed_id
     LEFT JOIN staff nurse ON nurse.id = ba.responsible_nurse_id
     WHERE p.id = ? AND p.active = 1
     ORDER BY ba.assigned_at DESC LIMIT 1`,
    [Number(patientId)]
  );
  if (!rows.length) throw accessError('Patient was not found.', 404);
  return rows[0];
}

async function listBedsForNurse(nurseId) {
  const [rows] = await db.execute(
    `SELECT b.id, b.bed_number, b.ward, b.room_number, b.bed_type, b.status, b.patient_id,
            p.patient_code, p.name AS patient_name, p.assigned_doctor_id,
            doc.name AS doctor_name,
            ba.id AS assignment_id, ba.assigned_at, ba.admission_at,
            ba.handover_notes, ba.discharge_status
     FROM nurse_assignment_beds nab
     JOIN nurse_assignments na ON na.id = nab.assignment_id AND na.status = 'ACTIVE'
     JOIN beds b ON b.id = nab.bed_id
     LEFT JOIN bed_assignments ba ON ba.bed_id = b.id AND ba.cleared_at IS NULL
     LEFT JOIN patients p ON p.id = ba.patient_id
     LEFT JOIN staff doc ON doc.id = p.assigned_doctor_id
     WHERE nab.ended_at IS NULL AND na.nurse_staff_id = ?
     ORDER BY b.ward, b.room_number, b.bed_number`,
    [nurseId]
  );
  return rows;
}

async function listAssignmentsForNurse(nurseId) {
  const [rows] = await db.execute(
    `SELECT na.id, na.ward, na.room_number, na.scope, na.bed_range_start,
            na.bed_range_end, na.status, na.started_at, na.ended_at,
            na.assigned_by_name, na.notes,
            (SELECT COUNT(*) FROM nurse_assignment_beds nab
             WHERE nab.assignment_id = na.id AND nab.ended_at IS NULL) AS bed_count,
            (SELECT COUNT(*) FROM nurse_assignment_beds nab
             JOIN bed_assignments ba ON ba.bed_id = nab.bed_id AND ba.cleared_at IS NULL
             WHERE nab.assignment_id = na.id AND nab.ended_at IS NULL) AS occupied_bed_count
     FROM nurse_assignments na
     WHERE na.nurse_staff_id = ?
     ORDER BY na.status = 'ACTIVE' DESC, na.started_at DESC LIMIT 100`,
    [nurseId]
  );
  return rows;
}

async function assignmentOptions() {
  const [nurses] = await db.execute(
    `SELECT s.id, s.name, s.email,
        (SELECT COUNT(*) FROM nurse_assignments na
         WHERE na.nurse_staff_id = s.id AND na.status = 'ACTIVE') AS active_assignment_count,
        (SELECT GROUP_CONCAT(CONCAT(na.ward, ' / Room ', na.room_number)
           ORDER BY na.started_at DESC SEPARATOR '; ')
         FROM nurse_assignments na
         WHERE na.nurse_staff_id = s.id AND na.status = 'ACTIVE') AS active_assignment_summary
     FROM staff s
     WHERE s.role = 'NURSE' AND s.active = 1
     ORDER BY s.name`
  );
  const [beds] = await db.execute(
    `SELECT b.id, b.bed_number, b.ward, b.room_number, b.bed_type, b.status,
            b.patient_id, p.patient_code, p.name AS patient_name,
            (SELECT na.nurse_staff_id
             FROM nurse_assignment_beds nab
             JOIN nurse_assignments na ON na.id = nab.assignment_id AND na.status = 'ACTIVE'
             WHERE nab.bed_id = b.id AND nab.ended_at IS NULL
             ORDER BY na.started_at DESC LIMIT 1) AS assigned_nurse_id,
            (SELECT s.name
             FROM nurse_assignment_beds nab
             JOIN nurse_assignments na ON na.id = nab.assignment_id AND na.status = 'ACTIVE'
             JOIN staff s ON s.id = na.nurse_staff_id
             WHERE nab.bed_id = b.id AND nab.ended_at IS NULL
             ORDER BY na.started_at DESC LIMIT 1) AS assigned_nurse_name
     FROM beds b
     LEFT JOIN patients p ON p.id = b.patient_id
     WHERE b.room_number IS NOT NULL AND b.room_number <> ''
     ORDER BY b.ward, b.room_number, b.bed_number`
  );
  return {
    nurses,
    beds,
    hasNurses: nurses.length > 0,
    hasLocatedBeds: beds.length > 0
  };
}

async function listAssignments(status = null) {
  const params = [];
  let where = '';
  if (status === 'ACTIVE' || status === 'ENDED') {
    where = 'WHERE na.status = ?';
    params.push(status);
  }
  const [rows] = await db.execute(
    `SELECT na.id, na.nurse_staff_id, s.name AS nurse_name, s.email AS nurse_email,
            na.ward, na.room_number, na.scope, na.bed_range_start, na.bed_range_end,
            na.status, na.assigned_by_name, na.started_at, na.ended_at,
            na.end_reason, na.notes,
            (SELECT COUNT(*) FROM nurse_assignment_beds nab
             WHERE nab.assignment_id = na.id AND nab.ended_at IS NULL) AS bed_count
     FROM nurse_assignments na
     JOIN staff s ON s.id = na.nurse_staff_id
     ${where}
     ORDER BY na.status = 'ACTIVE' DESC, na.started_at DESC LIMIT 300`,
    params
  );
  const assignmentIds = rows.map(row => row.id);
  let beds = [];
  if (assignmentIds.length) {
    [beds] = await db.execute(
      `SELECT nab.assignment_id, nab.bed_id, b.bed_number, b.ward, b.room_number, nab.ended_at
       FROM nurse_assignment_beds nab
       JOIN beds b ON b.id = nab.bed_id
       WHERE nab.assignment_id IN (${assignmentIds.map(() => '?').join(', ')})
       ORDER BY b.bed_number`,
      assignmentIds
    );
  }
  const bedsByAssignment = new Map();
  for (const bed of beds) {
    const key = String(bed.assignment_id);
    if (!bedsByAssignment.has(key)) bedsByAssignment.set(key, []);
    bedsByAssignment.get(key).push(bed);
  }
  return rows.map(row => ({ ...row, beds: bedsByAssignment.get(String(row.id)) || [] }));
}

function numericBedSuffix(bedNumber) {
  const match = String(bedNumber || '').match(/(\d+)\s*$/);
  return match ? Number(match[1]) : null;
}

function resolveAssignmentBeds(roomBeds, scope, input) {
  if (scope === 'ROOM') return roomBeds;
  if (scope === 'RANGE') {
    const start = numericBedSuffix(input.bedRangeStart);
    const end = numericBedSuffix(input.bedRangeEnd);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) {
      throw accessError('Enter a valid numeric bed range (for example Bed 1 through Bed 10).', 400);
    }
    const selected = roomBeds.filter(bed => {
      const value = numericBedSuffix(bed.bed_number);
      return Number.isInteger(value) && value >= start && value <= end;
    });
    if (!selected.length) {
      throw accessError('No configured beds in this room fall within the selected range.', 400);
    }
    return selected;
  }
  const ids = [...new Set((Array.isArray(input.bedIds) ? input.bedIds : []).map(Number))];
  if (!ids.length) throw accessError('Select at least one bed.', 400);
  const selected = roomBeds.filter(bed => ids.includes(Number(bed.id)));
  if (selected.length !== ids.length) {
    throw accessError('Every selected bed must belong to the chosen ward and room.', 400);
  }
  return selected;
}

async function insertAssignmentEvent(connection, { summary, nurseId, actorId, entityId }) {
  const [result] = await connection.execute(
    `INSERT INTO events
      (event_type, summary, priority, status, patient_id, target_nurse_id,
       created_by_type, created_by_id, related_entity_type, related_entity_id)
     VALUES ('NURSE_ASSIGNMENT_CHANGED', ?, 'NORMAL', 'PENDING', NULL, ?,
       'STAFF', ?, 'NURSE_ASSIGNMENT', ?)`,
    [summary, nurseId, actorId, entityId]
  );
  return result.insertId;
}

async function createNurseAssignment(input, actor) {
  const nurseStaffId = Number(input.nurseStaffId);
  const ward = String(input.ward || '').trim();
  const roomNumber = String(input.roomNumber || '').trim();
  const scope = String(input.scope || 'ROOM').trim().toUpperCase();
  if (!Number.isInteger(nurseStaffId) || nurseStaffId < 1) {
    throw accessError('Select a valid nurse.', 400);
  }
  if (!ward || ward.length > 120 || !roomNumber || roomNumber.length > 50) {
    throw accessError('Select a ward and room.', 400);
  }
  if (!['ROOM', 'RANGE', 'BEDS'].includes(scope)) {
    throw accessError('Choose a valid assignment scope.', 400);
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [nurses] = await connection.execute(
      "SELECT id, name FROM staff WHERE id = ? AND role = 'NURSE' AND active = 1 FOR UPDATE",
      [nurseStaffId]
    );
    if (!nurses.length) throw accessError('The selected nurse is not active.', 400);

    const [roomBeds] = await connection.execute(
      `SELECT id, bed_number, ward, room_number
       FROM beds WHERE ward = ? AND room_number = ?
       ORDER BY bed_number FOR UPDATE`,
      [ward, roomNumber]
    );
    if (!roomBeds.length) {
      throw accessError('No configured beds exist for that ward and room.', 400);
    }

    const selectedBeds = resolveAssignmentBeds(roomBeds, scope, input);
    if (selectedBeds.length > MAX_BEDS_PER_ROOM) {
      throw accessError(`A nurse assignment can cover at most ${MAX_BEDS_PER_ROOM} beds.`, 400);
    }

    const placeholders = selectedBeds.map(() => '?').join(', ');
    const [conflicts] = await connection.execute(
      `SELECT b.bed_number, s.name AS nurse_name
       FROM nurse_assignment_beds nab
       JOIN nurse_assignments na ON na.id = nab.assignment_id AND na.status = 'ACTIVE'
       JOIN beds b ON b.id = nab.bed_id
       JOIN staff s ON s.id = na.nurse_staff_id
       WHERE nab.ended_at IS NULL AND nab.bed_id IN (${placeholders})`,
      selectedBeds.map(bed => bed.id)
    );
    if (conflicts.length) {
      const detail = conflicts
        .map(item => `${item.bed_number} (${item.nurse_name})`)
        .join(', ');
      throw accessError(`These beds already have an active nurse assignment: ${detail}.`, 409);
    }

    const [result] = await connection.execute(
      `INSERT INTO nurse_assignments
        (nurse_staff_id, ward, room_number, scope, bed_range_start, bed_range_end,
         status, assigned_by_staff_id, assigned_by_name, notes)
       VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
      [nurseStaffId, ward, roomNumber, scope,
        scope === 'RANGE' ? String(input.bedRangeStart || '').trim() : null,
        scope === 'RANGE' ? String(input.bedRangeEnd || '').trim() : null,
        actor.id, actor.name || 'Administrator',
        input.notes ? String(input.notes).trim().slice(0, 1000) : null]
    );
    const assignmentId = result.insertId;
    for (const bed of selectedBeds) {
      await connection.execute(
        'INSERT INTO nurse_assignment_beds (assignment_id, bed_id) VALUES (?, ?)',
        [assignmentId, bed.id]
      );
    }

    await connection.execute(
      `INSERT INTO admin_audit_logs (actor_staff_id, action, details)
       VALUES (?, 'NURSE_ASSIGNMENT_CREATED', ?)`,
      [actor.id, `Nurse #${nurseStaffId} assigned to ${ward} / Room ${roomNumber} (${selectedBeds.length} beds)`]
    );
    const eventId = await insertAssignmentEvent(connection, {
      summary: `Nursing responsibility assigned: ${nurses[0].name} covers ${ward} / Room ${roomNumber} (${selectedBeds.length} beds).`,
      nurseId: nurseStaffId,
      actorId: actor.id,
      entityId: assignmentId
    });

    await connection.commit();
    return {
      assignmentId, eventId, nurseStaffId, nurseName: nurses[0].name,
      ward, roomNumber, scope, beds: selectedBeds
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function endNurseAssignment(assignmentId, input, actor) {
  const id = Number(assignmentId);
  if (!Number.isInteger(id) || id < 1) throw accessError('Provide a valid assignment ID.', 400);
  const reason = input && input.reason ? String(input.reason).trim().slice(0, 500) : null;

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [assignments] = await connection.execute(
      `SELECT na.id, na.nurse_staff_id, na.ward, na.room_number, na.status, s.name AS nurse_name
       FROM nurse_assignments na JOIN staff s ON s.id = na.nurse_staff_id
       WHERE na.id = ? FOR UPDATE`,
      [id]
    );
    if (!assignments.length) throw accessError('Nurse assignment not found.', 404);
    const assignment = assignments[0];
    if (assignment.status !== 'ACTIVE') {
      throw accessError('This nurse assignment has already ended.', 409);
    }
    await connection.execute(
      `UPDATE nurse_assignments SET status = 'ENDED', ended_at = UTC_TIMESTAMP(3), end_reason = ?
       WHERE id = ?`,
      [reason, id]
    );
    await connection.execute(
      'UPDATE nurse_assignment_beds SET ended_at = UTC_TIMESTAMP(3) WHERE assignment_id = ? AND ended_at IS NULL',
      [id]
    );
    await connection.execute(
      `INSERT INTO admin_audit_logs (actor_staff_id, action, details)
       VALUES (?, 'NURSE_ASSIGNMENT_ENDED', ?)`,
      [actor.id, `Nurse #${assignment.nurse_staff_id} assignment #${id} ended${reason ? `: ${reason}` : ''}`]
    );
    const eventId = await insertAssignmentEvent(connection, {
      summary: `Nursing responsibility ended for ${assignment.nurse_name} in ${assignment.ward} / Room ${assignment.room_number}.`,
      nurseId: assignment.nurse_staff_id,
      actorId: actor.id,
      entityId: id
    });
    await connection.commit();
    return { assignmentId: id, status: 'ENDED', eventId };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function updateNurseAssignment(assignmentId, input, actor) {
  const ended = await endNurseAssignment(assignmentId, {
    reason: input.reason || `Superseded by an updated assignment for ${input.ward || ''} / Room ${input.roomNumber || ''}`
  }, actor);
  const created = await createNurseAssignment(input, actor);
  return { endedAssignmentId: ended.assignmentId, ...created };
}

module.exports = {
  MAX_BEDS_PER_ROOM,
  assertNursePatientAccess,
  assertNurseBedAccess,
  responsibleNurseForBed,
  responsibleNurseForPatient,
  listPatientsForNurse,
  getPatientDetailsForNurse,
  listBedsForNurse,
  listAssignmentsForNurse,
  assignmentOptions,
  listAssignments,
  createNurseAssignment,
  updateNurseAssignment,
  endNurseAssignment
};
