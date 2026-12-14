/*
 * Room-wise individual bed management verification against the isolated QA
 * instance (port 3312 / hospital_event_engine_qa). Uses real HTTP endpoints and
 * the real MySQL data set only.
 */
const path = require('path');
const projectRequire = require('module').createRequire(path.join(__dirname, '..', 'package.json'));
projectRequire('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mysql = projectRequire('mysql2/promise');

const BASE = 'http://127.0.0.1:3312';
const DB = 'hospital_event_engine_qa';
const stamp = Date.now();
const wardName = `General Ward QA ${stamp}`;
const room201 = '201';
const room202 = '202';
const results = [];

function expect(condition, message) {
  if (!condition) throw new Error(message);
}
function equal(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
async function step(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, status: 'PASS', detail: detail || '' });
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
async function roomBeds(roomId) {
  const result = await api('GET', `/api/resources/beds?roomId=${roomId}`, admin.token);
  equal(result.status, 200, 'beds list');
  return result.data.beds;
}
async function roomById(roomId) {
  const result = await api('GET', `/api/resources/rooms`, admin.token);
  equal(result.status, 200, 'rooms list');
  return result.data.rooms.find(room => Number(room.id) === Number(roomId));
}
function labels(beds) {
  return beds.map(bed => bed.bed_number);
}

let admin;
let reception;
let nurse;
let doctorId;
let ward;
let roomA;
let roomB;
let bedB3;
let patients;

async function main() {
  db = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: DB
  });
  admin = await login('/api/auth/staff/login', {
    email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD
  });
  reception = await login('/api/auth/staff/login', {
    email: 'reception@hospital.local', password: 'ReceptionPass123!'
  });
  nurse = await login('/api/auth/staff/login', {
    email: 'nurse@hospital.local', password: 'NursePass123!'
  });
  const { doctors } = (await api('GET', '/api/receptionist/doctors', reception.token)).data;
  expect(doctors.length > 0, 'No active doctor exists in QA.');
  doctorId = doctors[0].id;
  patients = await q(
    `SELECT p.id, p.name, p.patient_code
     FROM patients p
     WHERE p.active = 1 AND NOT EXISTS (
       SELECT 1 FROM bed_assignments ba WHERE ba.patient_id = p.id AND ba.cleared_at IS NULL
     ) ORDER BY p.id LIMIT 3`
  );
  expect(patients.length === 3, `Need three free QA patients, found ${patients.length}.`);
  console.log(`Room-bed QA run ${stamp}; ward "${wardName}"; patients ${patients.map(p => p.id).join(', ')}`);

  await step('1. Create a General Ward', async () => {
    const result = await api('POST', '/api/resources/wards', admin.token, {
      name: wardName, wardType: 'GENERAL', description: 'Room-wise bed QA ward'
    });
    equal(result.status, 201, `create ward: ${result.status} ${JSON.stringify(result.data)}`);
    ward = result.data;
    equal(ward.status, 'ACTIVE', 'ward status');
    const wards = (await api('GET', '/api/resources/wards', admin.token)).data.wards;
    expect(wards.some(item => item.id === ward.wardId && item.name === wardName), 'ward persists');
    return `ward #${ward.wardId}`;
  });

  await step('2. Create Room 201 with capacity 10 and generate B1-B10', async () => {
    const result = await api('POST', '/api/resources/rooms', admin.token, {
      wardId: ward.wardId, roomNumber: room201, roomType: 'GENERAL', bedCapacity: 10
    });
    equal(result.status, 201, `create room 201: ${result.status} ${JSON.stringify(result.data)}`);
    roomA = result.data;
    equal(roomA.bedCapacity, 10, 'room 201 capacity');
    equal(roomA.bedCount, 10, 'room 201 generated bed count');
    equal(roomA.generatedBeds.join(','), 'B1,B2,B3,B4,B5,B6,B7,B8,B9,B10', 'generated labels');
    return `room #${roomA.roomId}`;
  });

  await step('3. Verify Room 201 contains exactly B1-B10', async () => {
    const beds = await roomBeds(roomA.roomId);
    equal(beds.length, 10, 'room 201 bed count');
    equal(labels(beds).join(','), 'B1,B2,B3,B4,B5,B6,B7,B8,B9,B10', 'natural label order');
    expect(beds.every(bed => bed.room_id === roomA.roomId && bed.ward_id === ward.wardId),
      'every bed is linked to room 201 and the ward');
    expect(beds.every(bed => bed.status === 'AVAILABLE'), 'new beds start available');
    expect(new Set(beds.map(bed => bed.id)).size === 10, 'ten distinct bed records');
    const room = await roomById(roomA.roomId);
    equal(room.bed_capacity, 10, 'room 201 stored capacity');
    equal(room.bed_count, 10, 'room 201 stored bed count');
    bedB3 = beds.find(bed => bed.bed_number === 'B3');
    expect(bedB3, 'B3 exists');
    return 'B1..B10 available';
  });

  await step('4. Create Room 202 with capacity 5 and generate B1-B5', async () => {
    const result = await api('POST', '/api/resources/rooms', admin.token, {
      wardId: ward.wardId, roomNumber: room202, roomType: 'GENERAL', bedCapacity: 5
    });
    equal(result.status, 201, `create room 202: ${result.status} ${JSON.stringify(result.data)}`);
    roomB = result.data;
    equal(roomB.bedCapacity, 5, 'room 202 capacity');
    equal(roomB.bedCount, 5, 'room 202 generated bed count');
    equal(roomB.generatedBeds.join(','), 'B1,B2,B3,B4,B5', 'room 202 generated labels');
    const beds = await roomBeds(roomB.roomId);
    equal(beds.length, 5, 'room 202 bed count');
    equal(labels(beds).join(','), 'B1,B2,B3,B4,B5', 'room 202 label order');
    return `room #${roomB.roomId}`;
  });

  await step('5. Room 201 and Room 202 display and count their beds independently', async () => {
    const bedsA = await roomBeds(roomA.roomId);
    const bedsB = await roomBeds(roomB.roomId);
    equal(bedsA.length, 10, 'room 201 still has ten beds');
    equal(bedsB.length, 5, 'room 202 has five beds');
    expect(bedsB.every(bed => bed.room_id === roomB.roomId), 'room 202 beds scoped to 202');
    const rooms = (await api('GET', `/api/resources/rooms?wardId=${ward.wardId}`, admin.token)).data.rooms;
    equal(rooms.length, 2, 'ward has two rooms');
    equal(Number(rooms.find(room => room.id === roomA.roomId).bed_count), 10, 'room 201 summary count');
    equal(Number(rooms.find(room => room.id === roomB.roomId).bed_count), 5, 'room 202 summary count');
    return '10 + 5 beds, independent lists';
  });

  await step('6. B1 in Room 201 and B1 in Room 202 are separate records', async () => {
    const [rowA] = await q(
      'SELECT id, room_id, bed_number FROM beds WHERE room_id = ? AND bed_number = ?',
      [roomA.roomId, 'B1']
    );
    const [rowB] = await q(
      'SELECT id, room_id, bed_number FROM beds WHERE room_id = ? AND bed_number = ?',
      [roomB.roomId, 'B1']
    );
    expect(rowA && rowB, 'both B1 rows exist');
    expect(rowA.id !== rowB.id, 'B1 records have different IDs');
    equal(rowA.room_id, roomA.roomId, 'B1 room 201 link');
    equal(rowB.room_id, roomB.roomId, 'B1 room 202 link');
    const duplicateInRoom = await api('POST', '/api/resources/beds', admin.token, {
      roomId: roomA.roomId, bedNumber: 'B1'
    });
    equal(duplicateInRoom.status, 409, 'duplicate B1 inside room 201 rejected');
    const sameLabelOtherRoom = await api('POST', '/api/resources/beds', admin.token, {
      roomId: roomB.roomId, bedNumber: 'B1'
    });
    equal(sameLabelOtherRoom.status, 409, 'existing B1 in room 202 also protected');
    return `room 201 B1=#${rowA.id}, room 202 B1=#${rowB.id}`;
  });

  await step('7. Assign a patient to Room 201 B3 and observe occupancy', async () => {
    const allocation = await api('POST', '/api/receptionist/allocations', reception.token, {
      patientId: patients[0].id, careType: 'INPATIENT', doctorId,
      wardId: ward.wardId, roomId: roomA.roomId, bedId: bedB3.id, notes: 'QA room-wise B3'
    });
    equal(allocation.status, 201, `allocate B3: ${allocation.status} ${JSON.stringify(allocation.data)}`);
    equal(allocation.data.roomNumber, room201, 'allocation room number');
    const beds = await roomBeds(roomA.roomId);
    const b3 = beds.find(bed => bed.id === bedB3.id);
    equal(b3.status, 'OCCUPIED', 'B3 status occupied');
    equal(b3.patient_name, patients[0].name, 'B3 shows the patient');
    const [row] = await q('SELECT status, patient_id, room_id FROM beds WHERE id = ?', [bedB3.id]);
    equal(row.status, 'OCCUPIED', 'database B3 status');
    equal(Number(row.patient_id), Number(patients[0].id), 'database patient link');
    equal(row.room_id, roomA.roomId, 'database room link');
    const [assignment] = await q(
      'SELECT bed_id, patient_id FROM bed_assignments WHERE bed_id = ? AND cleared_at IS NULL', [bedB3.id]);
    expect(assignment, 'active bed assignment created');
    const [patientRow] = await q('SELECT bed_name, ward_name FROM patients WHERE id = ?', [patients[0].id]);
    equal(patientRow.bed_name, 'B3', 'patient record bed');
    equal(patientRow.ward_name, wardName, 'patient record ward');
    const room = await roomById(roomA.roomId);
    equal(room.occupied_beds, 1, 'room 201 occupied count');
    expect(room.available_beds === 9, 'room 201 available count decreased');
    return `patient ${patients[0].id} in Room 201 B3`;
  });

  await step('8. A second assignment to Room 201 B3 is rejected', async () => {
    const before = await q(
      'SELECT COUNT(*) AS n FROM bed_assignments WHERE bed_id = ? AND cleared_at IS NULL', [bedB3.id]);
    const second = await api('POST', '/api/receptionist/allocations', reception.token, {
      patientId: patients[1].id, careType: 'INPATIENT', doctorId,
      wardId: ward.wardId, roomId: roomA.roomId, bedId: bedB3.id, notes: 'QA duplicate B3'
    });
    equal(second.status, 409, `double booking rejected: ${second.status} ${JSON.stringify(second.data)}`);
    const after = await q(
      'SELECT COUNT(*) AS n FROM bed_assignments WHERE bed_id = ? AND cleared_at IS NULL', [bedB3.id]);
    equal(Number(after[0].n), Number(before[0].n), 'no extra active assignment');
    const [patientRow] = await q('SELECT bed_name FROM patients WHERE id = ?', [patients[1].id]);
    expect(patientRow.bed_name !== 'B3', 'second patient did not inherit B3');
    return '409 duplicate bed assignment';
  });

  await step('9. Capacity increase adds only the missing beds without touching B3', async () => {
    const before = await roomBeds(roomA.roomId);
    const occupied = before.find(bed => bed.id === bedB3.id);
    const result = await api('PATCH', `/api/resources/rooms/${roomA.roomId}`, admin.token, { bedCapacity: 12 });
    equal(result.status, 200, `increase capacity: ${result.status} ${JSON.stringify(result.data)}`);
    equal(result.data.generatedBeds.join(','), 'B11,B12', 'only missing beds generated');
    equal(result.data.bedCapacity, 12, 'capacity response');
    const after = await roomBeds(roomA.roomId);
    equal(after.length, 12, 'twelve beds after increase');
    equal(labels(after).join(','), 'B1,B2,B3,B4,B5,B6,B7,B8,B9,B10,B11,B12', 'labels after increase');
    expect(before.every(old => after.some(item => item.id === old.id)),
      'existing bed records were reused, not regenerated');
    const stillB3 = after.find(bed => bed.id === bedB3.id);
    equal(stillB3.status, 'OCCUPIED', 'occupied B3 untouched by capacity increase');
    equal(stillB3.patient_name, occupied.patient_name, 'B3 patient unchanged');
    return 'generated B11, B12 only';
  });

  await step('10. Unsafe capacity reduction is rejected; safe reduction removes only unused beds', async () => {
    const blocked = await api('PATCH', `/api/resources/rooms/${roomA.roomId}`, admin.token, { bedCapacity: 2 });
    equal(blocked.status, 409, `unsafe reduction blocked: ${blocked.status} ${JSON.stringify(blocked.data)}`);
    const rooms = (await api('GET', '/api/resources/rooms', admin.token)).data.rooms;
    equal(Number(rooms.find(room => room.id === roomA.roomId).bed_capacity), 12,
      'capacity unchanged after rejected reduction');
    const afterBlock = await roomBeds(roomA.roomId);
    equal(afterBlock.length, 12, 'no beds deleted by rejected reduction');
    expect(afterBlock.some(bed => bed.id === bedB3.id && bed.status === 'OCCUPIED'), 'B3 still present');

    const safe = await api('PATCH', `/api/resources/rooms/${roomA.roomId}`, admin.token, { bedCapacity: 11 });
    equal(safe.status, 200, `safe reduction: ${safe.status} ${JSON.stringify(safe.data)}`);
    equal(safe.data.removedBeds.join(','), 'B12', 'only unused B12 removed');
    const afterSafe = await roomBeds(roomA.roomId);
    equal(afterSafe.length, 11, 'eleven beds after safe reduction');
    expect(!afterSafe.some(bed => bed.bed_number === 'B12'), 'B12 removed');
    expect(afterSafe.some(bed => bed.id === bedB3.id && bed.status === 'OCCUPIED'), 'B3 retained');

    const [historyCheck] = await q(
      `SELECT COUNT(*) AS n FROM bed_assignments ba
       JOIN beds b ON b.id = ba.bed_id
       WHERE b.room_id = ?`, [roomA.roomId]);
    expect(Number(historyCheck.n) >= 1, 'allocation history retained');
    return '409 for capacity 2, safe removal of B12';
  });

  await step('11. Repeated room opens and fetches never regenerate or duplicate beds', async () => {
    const first = await roomBeds(roomA.roomId);
    const second = await roomBeds(roomA.roomId);
    equal(first.length, second.length, 'bed count stable across reloads');
    equal(first.map(bed => bed.id).join(','), second.map(bed => bed.id).join(','), 'same bed IDs');
    equal(first.map(bed => bed.created_at).join(','), second.map(bed => bed.created_at).join(','),
      'bed records not recreated');
    await roomById(roomA.roomId);
    const third = await roomBeds(roomA.roomId);
    equal(third.length, first.length, 'count stable after room open');
    return `${first.length} stable bed records`;
  });

  await step('12. Discharge frees B3 and preserves allocation history', async () => {
    const roomBedsNow = await roomBeds(roomA.roomId);
    const b5 = roomBedsNow.find(bed => bed.bed_number === 'B5');
    expect(b5, 'B5 exists for nurse coverage');
    const assign = await api('POST', '/api/admin/nurse-assignments', admin.token, {
      nurseStaffId: nurse.user.id, ward: wardName, roomNumber: room201,
      scope: 'BEDS', bedIds: [bedB3.id, b5.id], notes: 'QA room-wise bed discharge'
    });
    equal(assign.status === 201 || assign.status === 200, true,
      `nurse assignment: ${assign.status} ${JSON.stringify(assign.data)}`);
    const vacate = await api('POST', `/api/nurse/beds/${bedB3.id}/vacate`, nurse.token,
      { discharge: true, notes: 'QA room-wise discharge' });
    equal(vacate.status, 200, `vacate: ${vacate.status} ${JSON.stringify(vacate.data)}`);
    equal((await q('SELECT status FROM beds WHERE id = ?', [bedB3.id]))[0].status,
      'DISCHARGE_PENDING', 'B3 discharge pending');
    const cleaning = await api('POST', `/api/nurse/beds/${bedB3.id}/cleaning`, nurse.token, { notes: 'QA cleaning' });
    equal(cleaning.status, 200, 'B3 cleaning step');
    const available = await api('POST', `/api/nurse/beds/${bedB3.id}/available`, nurse.token, { notes: 'QA cleared' });
    equal(available.status, 200, 'B3 available step');
    const [bed] = await q('SELECT status, patient_id FROM beds WHERE id = ?', [bedB3.id]);
    equal(bed.status, 'AVAILABLE', 'B3 available after discharge workflow');
    expect(bed.patient_id === null, 'B3 patient released');
    const history = await q(
      'SELECT id, cleared_at, discharge_status FROM bed_assignments WHERE bed_id = ? ORDER BY id', [bedB3.id]);
    expect(history.length >= 1, 'B3 allocation history retained');
    expect(history.every(item => item.cleared_at), 'B3 assignments cleared');
    const [patientRow] = await q('SELECT bed_name, ward_name FROM patients WHERE id = ?', [patients[0].id]);
    expect(patientRow.bed_name === null && patientRow.ward_name === null, 'patient location released');
    const beds = await roomBeds(roomA.roomId);
    equal(beds.find(item => item.id === bedB3.id).status, 'AVAILABLE', 'admin view shows B3 available');
    return 'DISCHARGE_PENDING -> CLEANING_REQUIRED -> AVAILABLE';
  });

  await step('13. Transfer updates both rooms and the previous bed can be cleared', async () => {
    const bedsA = await roomBeds(roomA.roomId);
    const source = bedsA.find(bed => bed.bed_number === 'B5');
    expect(source && source.status === 'AVAILABLE', 'B5 available for transfer source');
    const allocation = await api('POST', '/api/receptionist/allocations', reception.token, {
      patientId: patients[1].id, careType: 'INPATIENT', doctorId,
      wardId: ward.wardId, roomId: roomA.roomId, bedId: source.id, notes: 'QA transfer source'
    });
    equal(allocation.status, 201, `allocate B5: ${allocation.status} ${JSON.stringify(allocation.data)}`);
    const bedsB = await roomBeds(roomB.roomId);
    const destination = bedsB.find(bed => bed.bed_number === 'B4');
    expect(destination, 'Room 202 B4 exists');
    const transfer = await api('POST', `/api/receptionist/patients/${patients[1].id}/transfer`, reception.token, {
      wardId: ward.wardId, roomId: roomB.roomId, bedId: destination.id, notes: 'QA room-to-room transfer'
    });
    equal(transfer.status, 201, `transfer: ${transfer.status} ${JSON.stringify(transfer.data)}`);
    equal((await q('SELECT status FROM beds WHERE id = ?', [source.id]))[0].status,
      'CLEANING_REQUIRED', 'source bed awaiting cleaning after transfer');
    equal((await q('SELECT status FROM beds WHERE id = ?', [destination.id]))[0].status,
      'OCCUPIED', 'destination bed occupied after transfer');
    const available = await api('POST', `/api/nurse/beds/${source.id}/available`, nurse.token, { notes: 'QA transfer cleared' });
    equal(available.status, 200, `source available step: ${available.status} ${JSON.stringify(available.data)}`);
    equal((await q('SELECT status FROM beds WHERE id = ?', [source.id]))[0].status,
      'AVAILABLE', 'source bed available again');
    const [assignment] = await q(
      `SELECT b.room_number, b.bed_number
       FROM bed_assignments ba JOIN beds b ON b.id = ba.bed_id
       WHERE ba.bed_id = ? AND ba.cleared_at IS NULL`,
      [destination.id]);
    expect(assignment, 'destination assignment is active');
    equal(assignment.room_number, room202, 'assignment destination room');
    equal(assignment.bed_number, 'B4', 'assignment destination bed');
    return 'Room 201 B5 -> Room 202 B4, source cleared';
  });
}

main()
  .catch(error => {
    console.error('FATAL', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (db) await db.end();
    const failed = results.filter(item => item.status === 'FAIL');
    console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
    if (failed.length) {
      console.log('Failed checks:');
      for (const item of failed) console.log(`- ${item.name}: ${item.detail}`);
      process.exitCode = 1;
    }
  });
