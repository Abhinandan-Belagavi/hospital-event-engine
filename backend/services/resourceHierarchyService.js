const db = require('../config/db');
const liveUpdates = require('./liveUpdateService');

const BED_TYPES = ['GENERAL', 'ICU', 'EMERGENCY', 'PRIVATE'];
const EDITABLE_BED_STATUSES = ['AVAILABLE', 'RESERVED', 'MAINTENANCE'];
const ACTIVE_ALLOCATION_STATUSES = ['OCCUPIED', 'DISCHARGE_PENDING', 'CLEANING_REQUIRED'];
const MAX_BEDS_PER_ROOM = 200;

function validationError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function parseId(value, message) {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1) throw validationError(message);
  return id;
}

function requiredText(value, field, maxLength) {
  const text = String(value ?? '').trim();
  if (!text || text.length > maxLength) {
    throw validationError(`Provide a valid ${field} (up to ${maxLength} characters).`);
  }
  return text;
}

function optionalText(value, field, maxLength) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (text.length > maxLength) {
    throw validationError(`${field} must be no more than ${maxLength} characters.`);
  }
  return text || null;
}

function typeText(value, field) {
  return requiredText(value, field, 60);
}

function statusValue(value, label) {
  const status = String(value ?? '').trim().toUpperCase();
  if (!['ACTIVE', 'INACTIVE'].includes(status)) {
    throw validationError(`Choose a valid ${label} status.`);
  }
  return status;
}

function bedTypeValue(value) {
  const bedType = String(value ?? 'GENERAL').trim().toUpperCase();
  if (!BED_TYPES.includes(bedType)) {
    throw validationError('Choose a supported bed type.');
  }
  return bedType;
}

function numberOrZero(value) {
  return Number(value || 0);
}

function capacityValue(value) {
  const capacity = Number(value);
  if (!Number.isInteger(capacity) || capacity < 0 || capacity > MAX_BEDS_PER_ROOM) {
    throw validationError(`Bed capacity must be a whole number between 0 and ${MAX_BEDS_PER_ROOM}.`);
  }
  return capacity;
}

function bedTypeForRoom(roomType) {
  const type = String(roomType || '').trim().toUpperCase();
  return BED_TYPES.includes(type) ? type : 'GENERAL';
}

function bedLabelSuffix(bedNumber) {
  const match = String(bedNumber || '').match(/(\d+)\s*$/);
  return match ? Number(match[1]) : -1;
}

function publishResourceUpdate() {
  liveUpdates.publishUpdate({
    type: 'RESOURCE_UPDATED',
    roles: ['ADMIN', 'DOCTOR', 'NURSE', 'EMERGENCY_STAFF', 'RECEPTIONIST']
  });
}

async function writeAudit(connection, actorId, action, details) {
  await connection.execute(
    `INSERT INTO admin_audit_logs (actor_staff_id, action, details)
     VALUES (?, ?, ?)`,
    [actorId, action, String(details || '').slice(0, 255)]
  );
}

async function listWards() {
  const [wards] = await db.execute(
    `SELECT w.id, w.name, w.ward_type, w.description, w.status,
            w.created_at, w.updated_at,
            (SELECT COUNT(*) FROM rooms r WHERE r.ward_id = w.id) AS room_count,
            (SELECT COUNT(*) FROM beds b WHERE b.ward_id = w.id) AS bed_count,
            (SELECT COUNT(*) FROM beds b WHERE b.ward_id = w.id AND b.status = 'AVAILABLE') AS available_beds,
            (SELECT COUNT(*) FROM beds b WHERE b.ward_id = w.id AND b.status = 'OCCUPIED') AS occupied_beds,
            (SELECT COUNT(*) FROM beds b
              WHERE b.ward_id = w.id AND b.status IN ('RESERVED', 'MAINTENANCE')) AS unavailable_beds
     FROM wards w
     ORDER BY w.name`
  );
  return wards.map(ward => ({
    ...ward,
    room_count: numberOrZero(ward.room_count),
    bed_count: numberOrZero(ward.bed_count),
    available_beds: numberOrZero(ward.available_beds),
    occupied_beds: numberOrZero(ward.occupied_beds),
    unavailable_beds: numberOrZero(ward.unavailable_beds)
  }));
}

async function listRooms(wardId = null) {
  const params = [];
  let where = '';
  if (wardId !== null && wardId !== undefined && wardId !== '') {
    where = 'WHERE r.ward_id = ?';
    params.push(parseId(wardId, 'Provide a valid ward ID.'));
  }
  const [rooms] = await db.execute(
    `SELECT r.id, r.ward_id, w.name AS ward_name, r.room_number, r.room_type,
            r.description, r.bed_capacity, r.status, r.created_at, r.updated_at,
            (SELECT COUNT(*) FROM beds b WHERE b.room_id = r.id) AS bed_count,
            (SELECT COUNT(*) FROM beds b WHERE b.room_id = r.id AND b.status = 'AVAILABLE') AS available_beds,
            (SELECT COUNT(*) FROM beds b WHERE b.room_id = r.id AND b.status = 'OCCUPIED') AS occupied_beds,
            (SELECT COUNT(*) FROM beds b
              WHERE b.room_id = r.id AND b.status IN ('RESERVED', 'MAINTENANCE')) AS unavailable_beds
     FROM rooms r
     JOIN wards w ON w.id = r.ward_id
     ${where}
     ORDER BY w.name, r.room_number`,
    params
  );
  return rooms.map(room => ({
    ...room,
    bed_capacity: numberOrZero(room.bed_capacity),
    bed_count: numberOrZero(room.bed_count),
    available_beds: numberOrZero(room.available_beds),
    occupied_beds: numberOrZero(room.occupied_beds),
    unavailable_beds: numberOrZero(room.unavailable_beds)
  }));
}

async function listBeds({ wardId = null, roomId = null } = {}) {
  const filters = [];
  const params = [];
  if (wardId !== null && wardId !== undefined && wardId !== '') {
    filters.push('b.ward_id = ?');
    params.push(parseId(wardId, 'Provide a valid ward ID.'));
  }
  if (roomId !== null && roomId !== undefined && roomId !== '') {
    filters.push('b.room_id = ?');
    params.push(parseId(roomId, 'Provide a valid room ID.'));
  }
  const [beds] = await db.execute(
    `SELECT b.id, b.bed_number, b.ward, b.room_number, b.ward_id, b.room_id,
            b.bed_type, b.status, b.patient_id, b.created_at, b.updated_at,
            rm.bed_capacity AS room_bed_capacity,
            p.patient_code, p.name AS patient_name,
            COALESCE(
              ba.responsible_nurse_id,
              (SELECT na.nurse_staff_id
               FROM nurse_assignment_beds nab
               JOIN nurse_assignments na ON na.id = nab.assignment_id
               WHERE nab.bed_id = b.id AND nab.ended_at IS NULL AND na.status = 'ACTIVE'
               ORDER BY na.started_at DESC LIMIT 1)
            ) AS responsible_nurse_id,
            (SELECT s.name FROM staff s
              WHERE s.id = COALESCE(
                ba.responsible_nurse_id,
                (SELECT na.nurse_staff_id
                 FROM nurse_assignment_beds nab
                 JOIN nurse_assignments na ON na.id = nab.assignment_id
                 WHERE nab.bed_id = b.id AND nab.ended_at IS NULL AND na.status = 'ACTIVE'
                 ORDER BY na.started_at DESC LIMIT 1)
              )) AS responsible_nurse_name
     FROM beds b
     LEFT JOIN rooms rm ON rm.id = b.room_id
     LEFT JOIN patients p ON p.id = b.patient_id
     LEFT JOIN bed_assignments ba ON ba.bed_id = b.id AND ba.cleared_at IS NULL
     ${filters.length ? `WHERE ${filters.join(' AND ')}` : ''}
     ORDER BY b.ward, b.room_number, b.id`,
    params
  );
  return beds
    .map(bed => ({
      ...bed,
      room_bed_capacity: bed.room_bed_capacity === null
        ? null : numberOrZero(bed.room_bed_capacity)
    }))
    .sort((left, right) =>
      String(left.ward || '').localeCompare(String(right.ward || ''), undefined, { numeric: true })
      || String(left.room_number || '').localeCompare(String(right.room_number || ''), undefined, { numeric: true })
      || (Number(left.room_id || 0) - Number(right.room_id || 0))
      || String(left.bed_number).localeCompare(String(right.bed_number), undefined, { numeric: true }));
}

async function getAvailabilityOverview() {
  const [totals] = await db.execute(
    `SELECT
       (SELECT COUNT(*) FROM wards) AS ward_count,
       (SELECT COUNT(*) FROM wards WHERE status = 'ACTIVE') AS active_ward_count,
       (SELECT COUNT(*) FROM rooms) AS room_count,
       (SELECT COUNT(*) FROM rooms WHERE status = 'ACTIVE') AS active_room_count,
       (SELECT COUNT(*) FROM beds) AS bed_count,
       (SELECT COUNT(*) FROM beds WHERE status = 'AVAILABLE') AS available_beds,
       (SELECT COUNT(*) FROM beds WHERE status = 'OCCUPIED') AS occupied_beds,
       (SELECT COUNT(*) FROM beds WHERE status IN ('RESERVED', 'MAINTENANCE')) AS unavailable_beds,
       (SELECT COUNT(*) FROM beds
         WHERE status IN ('DISCHARGE_PENDING', 'CLEANING_REQUIRED')) AS cleaning_beds,
       (SELECT COUNT(*) FROM beds WHERE ward_id IS NULL OR room_id IS NULL) AS unlinked_beds`
  );
  const wardRows = await listWards();
  return {
    totals: Object.fromEntries(
      Object.entries(totals[0]).map(([key, value]) => [key, numberOrZero(value)])
    ),
    wards: wardRows
  };
}

async function createWard(input, actor) {
  const name = requiredText(input.name, 'ward name', 120);
  const wardType = typeText(input.wardType || 'GENERAL', 'ward type');
  const description = optionalText(input.description, 'Ward description', 255);
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [existing] = await connection.execute(
      'SELECT id FROM wards WHERE name = ? LIMIT 1 FOR UPDATE',
      [name]
    );
    if (existing.length) throw validationError('A ward with that name already exists.', 409);
    const [result] = await connection.execute(
      `INSERT INTO wards (name, ward_type, description, status)
       VALUES (?, ?, ?, 'ACTIVE')`,
      [name, wardType, description]
    );
    await writeAudit(connection, actor.id, 'WARD_CREATED',
      `${name} (${wardType}) created with ward ID ${result.insertId}`);
    await connection.commit();
    publishResourceUpdate();
    return { wardId: result.insertId, name, wardType, description, status: 'ACTIVE' };
  } catch (error) {
    await connection.rollback();
    if (error.code === 'ER_DUP_ENTRY') {
      throw validationError('A ward with that name already exists.', 409);
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function assertWardCanDeactivate(connection, wardId, wardName) {
  const [beds] = await connection.execute(
    `SELECT b.bed_number, b.status
     FROM beds b
     WHERE b.ward_id = ? AND (
       b.status IN (${ACTIVE_ALLOCATION_STATUSES.map(() => '?').join(', ')})
       OR b.patient_id IS NOT NULL
       OR EXISTS (SELECT 1 FROM bed_assignments ba
                  WHERE ba.bed_id = b.id AND ba.cleared_at IS NULL)
     ) LIMIT 1`,
    [wardId, ...ACTIVE_ALLOCATION_STATUSES]
  );
  if (beds.length) {
    throw validationError(
      `Ward cannot be deactivated while bed ${beds[0].bed_number} is occupied or awaiting clearance.`,
      409
    );
  }
  const [nurses] = await connection.execute(
    `SELECT na.id FROM nurse_assignments na
     WHERE na.status = 'ACTIVE' AND na.ward = ? LIMIT 1`,
    [wardName]
  );
  if (nurses.length) {
    throw validationError('Ward cannot be deactivated while nurses have active ward assignments there.', 409);
  }
}

async function updateWard(wardId, input, actor) {
  const id = parseId(wardId, 'Provide a valid ward ID.');
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [wards] = await connection.execute(
      'SELECT id, name, ward_type, description, status FROM wards WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!wards.length) throw validationError('Ward was not found.', 404);
    const ward = wards[0];
    const name = input.name === undefined ? ward.name : requiredText(input.name, 'ward name', 120);
    const wardType = input.wardType === undefined ? ward.ward_type : typeText(input.wardType, 'ward type');
    const description = input.description === undefined
      ? ward.description : optionalText(input.description, 'Ward description', 255);
    const status = input.status === undefined ? ward.status : statusValue(input.status, 'ward');

    if (name !== ward.name) {
      const [existing] = await connection.execute(
        'SELECT id FROM wards WHERE name = ? AND id <> ? LIMIT 1 FOR UPDATE',
        [name, id]
      );
      if (existing.length) throw validationError('A ward with that name already exists.', 409);
    }
    if (status === 'INACTIVE') {
      await assertWardCanDeactivate(connection, id, ward.name);
    }

    await connection.execute(
      'UPDATE wards SET name = ?, ward_type = ?, description = ?, status = ? WHERE id = ?',
      [name, wardType, description, status, id]
    );
    if (name !== ward.name) {
      await connection.execute('UPDATE beds SET ward = ? WHERE ward_id = ?', [name, id]);
      await connection.execute(
        `UPDATE patients p
         JOIN bed_assignments ba ON ba.patient_id = p.id AND ba.cleared_at IS NULL
         JOIN beds b ON b.id = ba.bed_id
         SET p.ward_name = ?
         WHERE b.ward_id = ?`,
        [name, id]
      );
      await connection.execute(
        `UPDATE nurse_assignments SET ward = ?
         WHERE status = 'ACTIVE' AND ward = ?`,
        [name, ward.name]
      );
    }
    await writeAudit(connection, actor.id, 'WARD_UPDATED',
      `Ward #${id}: ${ward.name} (${ward.status}) to ${name} (${status})`);
    await connection.commit();
    publishResourceUpdate();
    return { wardId: id, name, wardType, description, status };
  } catch (error) {
    await connection.rollback();
    if (error.code === 'ER_DUP_ENTRY') {
      throw validationError('A ward with that name already exists.', 409);
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function generateRoomBeds(connection, room, needed) {
  if (needed <= 0) return [];
  const [existing] = await connection.execute(
    'SELECT bed_number FROM beds WHERE room_id = ? FOR UPDATE',
    [room.id]
  );
  const used = new Set(existing.map(row => String(row.bed_number)));
  const labels = [];
  for (let index = 1; labels.length < needed && index <= needed + used.size + 1; index += 1) {
    const label = `B${index}`;
    if (!used.has(label)) {
      labels.push(label);
      used.add(label);
    }
  }
  if (labels.length !== needed) {
    throw validationError('Unable to allocate unique bed labels for this room.', 409);
  }
  const bedType = bedTypeForRoom(room.room_type);
  for (const label of labels) {
    await connection.execute(
      `INSERT INTO beds
        (bed_number, ward, room_number, ward_id, room_id, bed_type, status)
       VALUES (?, ?, ?, ?, ?, ?, 'AVAILABLE')`,
      [label, room.ward_name, room.room_number, room.ward_id, room.id, bedType]
    );
  }
  return labels;
}

async function removeRoomBeds(connection, room, surplus, targetCapacity) {
  if (surplus <= 0) return [];
  const [beds] = await connection.execute(
    `SELECT b.id, b.bed_number, b.status, b.patient_id,
            EXISTS (SELECT 1 FROM bed_assignments ba WHERE ba.bed_id = b.id) AS has_assignment,
            EXISTS (SELECT 1 FROM bed_status_history h WHERE h.bed_id = b.id) AS has_history,
            EXISTS (SELECT 1 FROM nurse_assignment_beds nab WHERE nab.bed_id = b.id) AS has_nurse_link
     FROM beds b WHERE b.room_id = ?`,
    [room.id]
  );
  const ordered = beds.slice().sort((left, right) => {
    const suffixDiff = bedLabelSuffix(right.bed_number) - bedLabelSuffix(left.bed_number);
    return suffixDiff !== 0 ? suffixDiff : Number(right.id) - Number(left.id);
  });
  const selected = ordered.slice(0, surplus);
  const blocked = selected.filter(bed =>
    bed.status !== 'AVAILABLE' || bed.patient_id
    || Number(bed.has_assignment) || Number(bed.has_history) || Number(bed.has_nurse_link));
  if (blocked.length) {
    throw validationError(
      `Cannot reduce capacity to ${targetCapacity}: ${blocked
        .map(bed => bed.bed_number).join(', ')} still have occupancy or allocation history.`,
      409
    );
  }
  for (const bed of selected) {
    await connection.execute('DELETE FROM beds WHERE id = ?', [bed.id]);
  }
  return selected.map(bed => bed.bed_number);
}

async function applyRoomCapacity(connection, room, targetCapacity) {
  const [countRows] = await connection.execute(
    'SELECT COUNT(*) AS total FROM beds WHERE room_id = ?',
    [room.id]
  );
  const currentCount = numberOrZero(countRows[0].total);
  let generatedBeds = [];
  let removedBeds = [];
  if (targetCapacity > currentCount) {
    generatedBeds = await generateRoomBeds(connection, room, targetCapacity - currentCount);
  } else if (targetCapacity < currentCount) {
    removedBeds = await removeRoomBeds(
      connection, room, currentCount - targetCapacity, targetCapacity
    );
  }
  await connection.execute(
    'UPDATE rooms SET bed_capacity = ? WHERE id = ?',
    [targetCapacity, room.id]
  );
  return { bedCount: targetCapacity, generatedBeds, removedBeds };
}

async function createRoom(input, actor) {
  const wardId = parseId(input.wardId, 'Select a valid ward.');
  const roomNumber = requiredText(input.roomNumber, 'room number', 50);
  const roomType = typeText(input.roomType || 'GENERAL', 'room type');
  const description = optionalText(input.description, 'Room description', 255);
  const bedCapacity = capacityValue(input.bedCapacity ?? 0);
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [wards] = await connection.execute(
      'SELECT id, name, status FROM wards WHERE id = ? FOR UPDATE',
      [wardId]
    );
    if (!wards.length) throw validationError('Ward was not found.', 404);
    if (wards[0].status !== 'ACTIVE') {
      throw validationError('Rooms can only be added to an active ward.', 409);
    }
    const [existing] = await connection.execute(
      'SELECT id FROM rooms WHERE ward_id = ? AND room_number = ? LIMIT 1 FOR UPDATE',
      [wardId, roomNumber]
    );
    if (existing.length) {
      throw validationError('That room number already exists in the selected ward.', 409);
    }
    const [result] = await connection.execute(
      `INSERT INTO rooms (ward_id, room_number, room_type, description, bed_capacity, status)
       VALUES (?, ?, ?, ?, ?, 'ACTIVE')`,
      [wardId, roomNumber, roomType, description, bedCapacity]
    );
    const room = {
      id: result.insertId, ward_id: wardId, ward_name: wards[0].name,
      room_number: roomNumber, room_type: roomType
    };
    const generatedBeds = await generateRoomBeds(connection, room, bedCapacity);
    await writeAudit(connection, actor.id, 'ROOM_CREATED',
      `Room ${roomNumber} (${roomType}) created in ${wards[0].name} with ${bedCapacity} bed capacity`);
    if (generatedBeds.length) {
      await writeAudit(connection, actor.id, 'ROOM_BEDS_GENERATED',
        `Room ${roomNumber}: generated ${generatedBeds.join(', ')}`);
    }
    await connection.commit();
    publishResourceUpdate();
    return {
      roomId: result.insertId, wardId, wardName: wards[0].name,
      roomNumber, roomType, description, status: 'ACTIVE',
      bedCapacity, bedCount: generatedBeds.length, generatedBeds
    };
  } catch (error) {
    await connection.rollback();
    if (error.code === 'ER_DUP_ENTRY') {
      throw validationError('That room number already exists in the selected ward.', 409);
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function assertRoomCanDeactivate(connection, roomId, wardName, roomNumber) {
  const [beds] = await connection.execute(
    `SELECT b.bed_number, b.status
     FROM beds b
     WHERE b.room_id = ? AND (
       b.status IN (${ACTIVE_ALLOCATION_STATUSES.map(() => '?').join(', ')})
       OR b.patient_id IS NOT NULL
       OR EXISTS (SELECT 1 FROM bed_assignments ba
                  WHERE ba.bed_id = b.id AND ba.cleared_at IS NULL)
     ) LIMIT 1`,
    [roomId, ...ACTIVE_ALLOCATION_STATUSES]
  );
  if (beds.length) {
    throw validationError(
      `Room cannot be deactivated while bed ${beds[0].bed_number} is occupied or awaiting clearance.`,
      409
    );
  }
  const [nurses] = await connection.execute(
    `SELECT na.id FROM nurse_assignments na
     WHERE na.status = 'ACTIVE' AND na.ward = ? AND na.room_number = ? LIMIT 1`,
    [wardName, roomNumber]
  );
  if (nurses.length) {
    throw validationError('Room cannot be deactivated while nurses have active assignments there.', 409);
  }
}

async function updateRoom(roomId, input, actor) {
  const id = parseId(roomId, 'Provide a valid room ID.');
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [rooms] = await connection.execute(
      `SELECT r.id, r.ward_id, r.room_number, r.room_type, r.description,
              r.bed_capacity, r.status, w.name AS ward_name, w.status AS ward_status
       FROM rooms r JOIN wards w ON w.id = r.ward_id
       WHERE r.id = ? FOR UPDATE`,
      [id]
    );
    if (!rooms.length) throw validationError('Room was not found.', 404);
    const room = rooms[0];
    const wardId = input.wardId === undefined
      ? room.ward_id : parseId(input.wardId, 'Select a valid ward.');
    const roomNumber = input.roomNumber === undefined
      ? room.room_number : requiredText(input.roomNumber, 'room number', 50);
    const roomType = input.roomType === undefined
      ? room.room_type : typeText(input.roomType, 'room type');
    const description = input.description === undefined
      ? room.description : optionalText(input.description, 'Room description', 255);
    const status = input.status === undefined ? room.status : statusValue(input.status, 'room');
    const bedCapacity = input.bedCapacity === undefined
      ? numberOrZero(room.bed_capacity) : capacityValue(input.bedCapacity);

    let targetWard = { id: room.ward_id, name: room.ward_name, status: room.ward_status };
    if (wardId !== room.ward_id) {
      const [wards] = await connection.execute(
        'SELECT id, name, status FROM wards WHERE id = ? FOR UPDATE',
        [wardId]
      );
      if (!wards.length) throw validationError('Ward was not found.', 404);
      if (wards[0].status !== 'ACTIVE') {
        throw validationError('A room can only be moved to an active ward.', 409);
      }
      targetWard = wards[0];
      const [inUse] = await connection.execute(
        `SELECT b.bed_number
         FROM beds b
         WHERE b.room_id = ? AND (
           b.status <> 'AVAILABLE' OR b.patient_id IS NOT NULL
           OR EXISTS (SELECT 1 FROM bed_assignments ba WHERE ba.bed_id = b.id AND ba.cleared_at IS NULL)
         ) LIMIT 1`,
        [id]
      );
      if (inUse.length) {
        throw validationError(
          `Room cannot be moved while bed ${inUse[0].bed_number} is not available.`,
          409
        );
      }
      const [nurses] = await connection.execute(
        `SELECT na.id FROM nurse_assignments na
         WHERE na.status = 'ACTIVE' AND na.ward = ? AND na.room_number = ? LIMIT 1`,
        [room.ward_name, room.room_number]
      );
      if (nurses.length) {
        throw validationError('Room cannot be moved while nurses have active assignments there.', 409);
      }
    }
    if (status === 'INACTIVE') {
      await assertRoomCanDeactivate(connection, id, room.ward_name, room.room_number);
    }
    const [existing] = await connection.execute(
      'SELECT id FROM rooms WHERE ward_id = ? AND room_number = ? AND id <> ? LIMIT 1 FOR UPDATE',
      [wardId, roomNumber, id]
    );
    if (existing.length) {
      throw validationError('That room number already exists in the selected ward.', 409);
    }

    await connection.execute(
      `UPDATE rooms SET ward_id = ?, room_number = ?, room_type = ?, description = ?,
         bed_capacity = ?, status = ? WHERE id = ?`,
      [wardId, roomNumber, roomType, description, bedCapacity, status, id]
    );
    if (roomNumber !== room.room_number || wardId !== room.ward_id) {
      await connection.execute(
        'UPDATE beds SET ward_id = ?, room_number = ?, ward = ? WHERE room_id = ?',
        [wardId, roomNumber, targetWard.name, id]
      );
      await connection.execute(
        `UPDATE nurse_assignments SET ward = ?, room_number = ?
         WHERE status = 'ACTIVE' AND ward = ? AND room_number = ?`,
        [targetWard.name, roomNumber, room.ward_name, room.room_number]
      );
    }
    let capacityResult = { bedCount: null, generatedBeds: [], removedBeds: [] };
    if (input.bedCapacity !== undefined) {
      capacityResult = await applyRoomCapacity(connection, {
        id, ward_id: wardId, ward_name: targetWard.name,
        room_number: roomNumber, room_type: roomType
      }, bedCapacity);
      if (capacityResult.generatedBeds.length) {
        await writeAudit(connection, actor.id, 'ROOM_BEDS_GENERATED',
          `Room ${roomNumber}: generated ${capacityResult.generatedBeds.join(', ')}`);
      }
      if (capacityResult.removedBeds.length) {
        await writeAudit(connection, actor.id, 'ROOM_BEDS_REMOVED',
          `Room ${roomNumber}: removed ${capacityResult.removedBeds.join(', ')}`);
      }
      await writeAudit(connection, actor.id, 'ROOM_CAPACITY_UPDATED',
        `Room ${roomNumber}: capacity ${numberOrZero(room.bed_capacity)} to ${bedCapacity}`);
    }
    await writeAudit(connection, actor.id, 'ROOM_UPDATED',
      `Room #${id}: ${room.ward_name}/${room.room_number} to ${targetWard.name}/${roomNumber} (${status})`);
    const [countRows] = await connection.execute(
      'SELECT COUNT(*) AS total FROM beds WHERE room_id = ?',
      [id]
    );
    await connection.commit();
    publishResourceUpdate();
    return {
      roomId: id, wardId, wardName: targetWard.name, roomNumber,
      roomType, description, status, bedCapacity,
      bedCount: numberOrZero(countRows[0].total),
      generatedBeds: capacityResult.generatedBeds,
      removedBeds: capacityResult.removedBeds
    };
  } catch (error) {
    await connection.rollback();
    if (error.code === 'ER_DUP_ENTRY') {
      throw validationError('That room number already exists in the selected ward.', 409);
    }
    throw error;
  } finally {
    connection.release();
  }
}

function relocationRequested(input) {
  return input.wardId !== undefined || input.roomId !== undefined
    || input.ward !== undefined || input.roomNumber !== undefined;
}

async function resolveDestination(connection, input, fallback = null) {
  let roomId = input.roomId !== undefined ? parseId(input.roomId, 'Select a valid room.') : null;
  if (!roomId && fallback) roomId = fallback.room_id;
  let rooms = [];
  if (roomId) {
    [rooms] = await connection.execute(
      `SELECT r.id, r.ward_id, r.room_number, r.room_type, r.status,
              w.name AS ward_name, w.status AS ward_status
       FROM rooms r JOIN wards w ON w.id = r.ward_id
       WHERE r.id = ? LIMIT 1`,
      [roomId]
    );
  } else if (input.roomNumber !== undefined) {
    const requestedRoom = requiredText(input.roomNumber, 'room number', 50);
    if (input.wardId !== undefined) {
      [rooms] = await connection.execute(
        `SELECT r.id, r.ward_id, r.room_number, r.room_type, r.status,
                w.name AS ward_name, w.status AS ward_status
         FROM rooms r JOIN wards w ON w.id = r.ward_id
         WHERE r.room_number = ? AND r.ward_id = ? LIMIT 1`,
        [requestedRoom, parseId(input.wardId, 'Select a valid ward.')]
      );
    } else if (input.ward !== undefined) {
      [rooms] = await connection.execute(
        `SELECT r.id, r.ward_id, r.room_number, r.room_type, r.status,
                w.name AS ward_name, w.status AS ward_status
         FROM rooms r JOIN wards w ON w.id = r.ward_id
         WHERE r.room_number = ? AND w.name = ? LIMIT 1`,
        [requestedRoom, String(input.ward).trim()]
      );
    }
  }
  if (!rooms.length) throw validationError('Select a valid room.', 404);
  const room = rooms[0];
  let wardId = room.ward_id;
  if (input.wardId !== undefined && parseId(input.wardId, 'Select a valid ward.') !== room.ward_id) {
    throw validationError('The selected room does not belong to the chosen ward.');
  }
  if (input.ward !== undefined && String(input.ward).trim() !== room.ward_name) {
    throw validationError('The selected room does not belong to the chosen ward.');
  }
  if (input.roomNumber !== undefined && String(input.roomNumber).trim() !== String(room.room_number)) {
    throw validationError('The selected room does not match the chosen room number.');
  }
  if (room.status !== 'ACTIVE' || room.ward_status !== 'ACTIVE') {
    throw validationError('Beds can only be assigned to an active ward and room.', 409);
  }
  return { ...room, wardId };
}

async function createBed(input, actor) {
  const bedNumber = requiredText(input.bedNumber, 'bed identifier', 50);
  const bedType = bedTypeValue(input.bedType);
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const destination = await resolveDestination(connection, input);
    const [existing] = await connection.execute(
      'SELECT id FROM beds WHERE room_id = ? AND bed_number = ? LIMIT 1 FOR UPDATE',
      [destination.id, bedNumber]
    );
    if (existing.length) {
      throw validationError(`Bed ${bedNumber} already exists in Room ${destination.room_number}.`, 409);
    }
    const [result] = await connection.execute(
      `INSERT INTO beds
        (bed_number, ward, room_number, ward_id, room_id, bed_type, status)
       VALUES (?, ?, ?, ?, ?, ?, 'AVAILABLE')`,
      [bedNumber, destination.ward_name, destination.room_number,
        destination.wardId, destination.id, bedType]
    );
    await connection.execute(
      `UPDATE rooms
       SET bed_capacity = GREATEST(bed_capacity, (SELECT COUNT(*) FROM beds WHERE room_id = ?))
       WHERE id = ?`,
      [destination.id, destination.id]
    );
    await writeAudit(connection, actor.id, 'BED_INVENTORY_CREATED',
      `${bedNumber} in ${destination.ward_name} / Room ${destination.room_number} (${bedType})`);
    await connection.commit();
    publishResourceUpdate();
    return {
      bedId: result.insertId, bedNumber, bedType, status: 'AVAILABLE',
      wardId: destination.wardId, wardName: destination.ward_name,
      roomId: destination.id, roomNumber: destination.room_number
    };
  } catch (error) {
    await connection.rollback();
    if (error.code === 'ER_DUP_ENTRY') {
      throw validationError(`Bed ${bedNumber} already exists in that room.`, 409);
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function updateBed(bedId, input, actor) {
  const id = parseId(bedId, 'Provide a valid bed ID.');
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [beds] = await connection.execute(
      `SELECT id, bed_number, ward, room_number, ward_id, room_id, bed_type, status, patient_id
       FROM beds WHERE id = ? FOR UPDATE`,
      [id]
    );
    if (!beds.length) throw validationError('Bed was not found.', 404);
    const bed = beds[0];
    const [activeAssignments] = await connection.execute(
      'SELECT id FROM bed_assignments WHERE bed_id = ? AND cleared_at IS NULL LIMIT 1',
      [id]
    );
    const bedNumber = input.bedNumber === undefined
      ? bed.bed_number : requiredText(input.bedNumber, 'bed identifier', 50);
    const bedType = input.bedType === undefined ? bed.bed_type : bedTypeValue(input.bedType);
    const moving = relocationRequested(input) && (
      (input.roomId !== undefined && Number(input.roomId) !== Number(bed.room_id))
      || (input.wardId !== undefined && Number(input.wardId) !== Number(bed.ward_id))
      || (input.ward !== undefined && String(input.ward).trim() !== bed.ward)
      || (input.roomNumber !== undefined && String(input.roomNumber).trim() !== String(bed.room_number))
    );
    let destination = null;
    if (moving) {
      if (bed.status !== 'AVAILABLE' || bed.patient_id || activeAssignments.length) {
        throw validationError('A bed can only be moved while it is available and unoccupied.', 409);
      }
      const [nurses] = await connection.execute(
        `SELECT nab.id FROM nurse_assignment_beds nab
         JOIN nurse_assignments na ON na.id = nab.assignment_id
         WHERE nab.bed_id = ? AND nab.ended_at IS NULL AND na.status = 'ACTIVE' LIMIT 1`,
        [id]
      );
      if (nurses.length) {
        throw validationError('This bed cannot be moved while a nurse assignment is active.', 409);
      }
      destination = await resolveDestination(connection, input, bed);
    }
    let status = bed.status;
    if (input.status !== undefined) {
      status = String(input.status).trim().toUpperCase();
      if (!EDITABLE_BED_STATUSES.includes(status)) {
        throw validationError('Choose AVAILABLE, RESERVED, or MAINTENANCE for a direct status update.');
      }
      if (['OCCUPIED', 'DISCHARGE_PENDING', 'CLEANING_REQUIRED'].includes(bed.status)
          || bed.patient_id || activeAssignments.length) {
        throw validationError(
          'Occupied or uncleared beds must be released through the transfer, discharge, or nurse clearance workflow.',
          409
        );
      }
    }
    const targetRoomId = destination ? destination.id : bed.room_id;
    if (bedNumber !== bed.bed_number || Number(targetRoomId || 0) !== Number(bed.room_id || 0)) {
      const [existing] = await connection.execute(
        'SELECT id FROM beds WHERE room_id <=> ? AND bed_number = ? AND id <> ? LIMIT 1 FOR UPDATE',
        [targetRoomId, bedNumber, id]
      );
      if (existing.length) {
        throw validationError(`Bed ${bedNumber} already exists in that room.`, 409);
      }
    }

    const wardId = destination ? destination.wardId : bed.ward_id;
    const roomId = destination ? destination.id : bed.room_id;
    const wardName = destination ? destination.ward_name : bed.ward;
    const roomNumber = destination ? destination.room_number : bed.room_number;
    await connection.execute(
      `UPDATE beds SET bed_number = ?, bed_type = ?, status = ?,
         ward_id = ?, room_id = ?, ward = ?, room_number = ?
       WHERE id = ?`,
      [bedNumber, bedType, status, wardId, roomId, wardName, roomNumber, id]
    );
    if (roomId) {
      await connection.execute(
        `UPDATE rooms
         SET bed_capacity = GREATEST(bed_capacity, (SELECT COUNT(*) FROM beds WHERE room_id = ?))
         WHERE id = ?`,
        [roomId, roomId]
      );
    }
    await writeAudit(connection, actor.id, 'BED_INVENTORY_UPDATED',
      `${bed.bed_number} to ${bedNumber}; ${bed.ward}/${bed.room_number || 'no room'} to ${wardName}/${roomNumber || 'no room'} (${status})`);
    await connection.commit();
    publishResourceUpdate();
    return {
      bedId: id, bedNumber, bedType, status,
      wardId, wardName, roomId, roomNumber
    };
  } catch (error) {
    await connection.rollback();
    if (error.code === 'ER_DUP_ENTRY') {
      throw validationError('That bed identifier already exists.', 409);
    }
    throw error;
  } finally {
    connection.release();
  }
}

module.exports = {
  BED_TYPES,
  EDITABLE_BED_STATUSES,
  listWards,
  listRooms,
  listBeds,
  getAvailabilityOverview,
  createWard,
  updateWard,
  createRoom,
  updateRoom,
  createBed,
  updateBed
};
