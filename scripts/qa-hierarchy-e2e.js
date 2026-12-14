/*
 * Ward -> Room -> Bed hierarchy, allocation, transfer, discharge and nurse-visibility
 * verification against the isolated QA instance (port 3312 / hospital_event_engine_qa).
 * Uses only real HTTP endpoints and the real MySQL data set.
 */
const path = require('path');
const projectRequire = require('module').createRequire(path.join(__dirname, '..', 'package.json'));
projectRequire('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mysql = projectRequire('mysql2/promise');

const BASE = 'http://127.0.0.1:3312';
const DB = 'hospital_event_engine_qa';
const stamp = Date.now();
const wardAName = `Hierarchy QA A ${stamp}`;
const wardBName = `Hierarchy QA B ${stamp}`;
const roomNumber = `R${String(stamp).slice(-6)}`;
const roomNumber2 = `${roomNumber}-2`;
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
async function totals() {
  const result = await api('GET', '/api/resources/availability', admin.token);
  expect(result.status === 200, `availability failed: ${result.status} ${JSON.stringify(result.data)}`);
  return result.data.totals;
}
async function bedRow(id) {
  const [row] = await q('SELECT * FROM beds WHERE id = ?', [id]);
  return row;
}

let admin;
let reception;
let nurse;
let doctorId;
let wardA;
let wardB;
let roomA1;
let roomA2;
let roomB1;
let bedA11;
let bedA12;
let bedA21;
let bedB11;
let patients;
let nursePatientId;

async function createWard(name, wardType, description) {
  const result = await api('POST', '/api/resources/wards', admin.token, { name, wardType, description });
  expect(result.status === 201, `create ward ${name}: ${result.status} ${JSON.stringify(result.data)}`);
  return result.data;
}
async function createRoom(wardId, number, roomType = 'GENERAL') {
  const result = await api('POST', '/api/resources/rooms', admin.token, { wardId, roomNumber: number, roomType });
  expect(result.status === 201, `create room ${number}: ${result.status} ${JSON.stringify(result.data)}`);
  return result.data;
}
async function createBed(roomId, wardId, bedNumber, bedType = 'GENERAL') {
  const result = await api('POST', '/api/resources/beds', admin.token, { roomId, wardId, bedNumber, bedType });
  expect(result.status === 201, `create bed ${bedNumber}: ${result.status} ${JSON.stringify(result.data)}`);
  return result.data;
}
async function assignNurseToRoom(nurseStaffId, ward, room, notes) {
  const result = await api('POST', '/api/admin/nurse-assignments', admin.token, {
    nurseStaffId, ward, roomNumber: room, scope: 'ROOM', notes
  });
  expect(result.status === 201 || result.status === 200,
    `nurse assignment ${ward}/${room}: ${result.status} ${JSON.stringify(result.data)}`);
  return result.data;
}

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
  reception = await login('/api/auth/staff/login', { email: 'reception@hospital.local', password: 'ReceptionPass123!' });
  nurse = await login('/api/auth/staff/login', { email: 'nurse@hospital.local', password: 'NursePass123!' });
  const { doctors } = (await api('GET', '/api/receptionist/doctors', reception.token)).data;
  expect(doctors.length > 0, 'No active doctor exists in QA.');
  doctorId = doctors[0].id;
  patients = await q(
    `SELECT p.id, p.name, p.patient_code
     FROM patients p
     WHERE p.active = 1 AND NOT EXISTS (
       SELECT 1 FROM bed_assignments ba WHERE ba.patient_id = p.id AND ba.cleared_at IS NULL
     ) ORDER BY p.id LIMIT 4`
  );
  expect(patients.length === 4, `Need four free QA patients, found ${patients.length}.`);
  console.log(`QA hierarchy run ${stamp}; nurse #${nurse.user.id}; doctor #${doctorId}; patients ${patients.map(p => p.id).join(', ')}`);

  await step('1. Ward/room/bed hierarchy is created, editable, validated, and persists', async () => {
    wardA = await createWard(wardAName, 'GENERAL', 'Hierarchy verification ward A');
    wardB = await createWard(wardBName, 'GENERAL', 'Hierarchy verification ward B');
    const duplicateWard = await api('POST', '/api/resources/wards', admin.token, { name: wardAName });
    equal(duplicateWard.status, 409, 'duplicate ward rejected');

    roomA1 = await createRoom(wardA.wardId, roomNumber, 'GENERAL');
    roomA2 = await createRoom(wardA.wardId, roomNumber2, 'ICU');
    const duplicateRoom = await api('POST', '/api/resources/rooms', admin.token,
      { wardId: wardA.wardId, roomNumber });
    equal(duplicateRoom.status, 409, 'duplicate room in same ward rejected');
    roomB1 = await createRoom(wardB.wardId, roomNumber, 'GENERAL');

    bedA11 = await createBed(roomA1.roomId, wardA.wardId, `HD-${stamp}-A11`);
    bedA12 = await createBed(roomA1.roomId, wardA.wardId, `HD-${stamp}-A12`);
    bedA21 = await createBed(roomA2.roomId, wardA.wardId, `HD-${stamp}-A21`);
    bedB11 = await createBed(roomB1.roomId, wardB.wardId, `HD-${stamp}-B11`);
    const duplicateBed = await api('POST', '/api/resources/beds', admin.token,
      { roomId: roomA1.roomId, bedNumber: `HD-${stamp}-A11` });
    equal(duplicateBed.status, 409, 'duplicate bed identifier rejected');

    const tempWard = await createWard(`Hierarchy QA Temp ${stamp}`, 'OTHER', 'temporary');
    const deactivate = await api('PATCH', `/api/resources/wards/${tempWard.wardId}`, admin.token, { status: 'INACTIVE' });
    equal(deactivate.status, 200, 'temp ward deactivated');
    const renamed = await api('PATCH', `/api/resources/wards/${tempWard.wardId}`, admin.token,
      { name: `Hierarchy QA Temp Renamed ${stamp}`, status: 'ACTIVE' });
    equal(renamed.status, 200, 'temp ward renamed and reactivated');
    equal(renamed.data.name, `Hierarchy QA Temp Renamed ${stamp}`, 'renamed ward name');

    const wards = (await api('GET', '/api/resources/wards', admin.token)).data.wards;
    const rooms = (await api('GET', `/api/resources/rooms?wardId=${wardA.wardId}`, admin.token)).data.rooms;
    const beds = (await api('GET', `/api/resources/beds?roomId=${roomA1.roomId}`, admin.token)).data.beds;
    expect(wards.some(item => item.id === wardA.wardId && item.name === wardAName), 'ward A persists after refetch');
    expect(wards.some(item => item.id === wardB.wardId && item.name === wardBName), 'ward B persists after refetch');
    expect(rooms.some(item => item.id === roomA1.roomId), 'room A1 persists after refetch');
    expect(rooms.some(item => item.id === roomA2.roomId), 'room A2 persists after refetch');
    equal(beds.length, 2, 'room A1 bed count after refetch');
    const dbBeds = await q('SELECT id, ward_id, room_id, ward, room_number FROM beds WHERE id IN (?,?,?,?)',
      [bedA11.bedId, bedA12.bedId, bedA21.bedId, bedB11.bedId]);
    equal(dbBeds.length, 4, 'four hierarchy beds persisted');
    for (const row of dbBeds) {
      expect(row.ward_id, `bed ${row.id} ward_id persisted`);
      expect(row.room_id, `bed ${row.id} room_id persisted`);
    }
    const [wardRow] = await q('SELECT room_count, bed_count FROM (SELECT w.id, '
      + '(SELECT COUNT(*) FROM rooms r WHERE r.ward_id = w.id) AS room_count, '
      + '(SELECT COUNT(*) FROM beds b WHERE b.ward_id = w.id) AS bed_count FROM wards w WHERE w.id = ?) x',
      [wardA.wardId]);
    equal(Number(wardRow.room_count), 2, 'ward A room count');
    equal(Number(wardRow.bed_count), 3, 'ward A bed count');
    return `wards ${wardA.wardId}/${wardB.wardId}, rooms ${roomA1.roomId}/${roomA2.roomId}/${roomB1.roomId}`;
  });

  await step('2. Ward separation: rooms and beds stay scoped to their parent ward', async () => {
    const roomsA = (await api('GET', `/api/resources/rooms?wardId=${wardA.wardId}`, admin.token)).data.rooms;
    const roomsB = (await api('GET', `/api/resources/rooms?wardId=${wardB.wardId}`, admin.token)).data.rooms;
    const bedsA = (await api('GET', `/api/resources/beds?wardId=${wardA.wardId}`, admin.token)).data.beds;
    const bedsB = (await api('GET', `/api/resources/beds?wardId=${wardB.wardId}`, admin.token)).data.beds;
    equal(roomsA.length, 2, 'ward A room count');
    equal(roomsB.length, 1, 'ward B room count');
    expect(roomsA.every(item => item.ward_id === wardA.wardId), 'ward A rooms only');
    expect(roomsB.every(item => item.ward_id === wardB.wardId), 'ward B rooms only');
    equal(bedsA.length, 3, 'ward A beds only');
    equal(bedsB.length, 1, 'ward B beds only');
    expect(bedsB.every(item => item.ward_id === wardB.wardId && item.room_id === roomB1.roomId), 'ward B bed scoping');
    const overview = (await api('GET', '/api/resources/availability', admin.token)).data;
    const overviewA = overview.wards.find(item => item.id === wardA.wardId);
    const overviewB = overview.wards.find(item => item.id === wardB.wardId);
    equal(Number(overviewA.room_count), 2, 'overview ward A rooms');
    equal(Number(overviewA.bed_count), 3, 'overview ward A beds');
    equal(Number(overviewB.room_count), 1, 'overview ward B rooms');
    equal(Number(overviewB.bed_count), 1, 'overview ward B beds');
    return 'ward-scoped lists and counts match';
  });

  await step('3. Cross-ward room/bed selections are rejected', async () => {
    const wrongRoom = await api('POST', '/api/resources/beds', admin.token,
      { wardId: wardB.wardId, roomId: roomA1.roomId, bedNumber: `HD-${stamp}-X1` });
    equal(wrongRoom.status, 400, 'cross-ward bed creation rejected');
    const allocation = await api('POST', '/api/receptionist/allocations', reception.token, {
      patientId: patients[0].id, careType: 'INPATIENT', doctorId,
      wardId: wardA.wardId, roomId: roomA1.roomId, bedId: bedB11.bedId
    });
    equal(allocation.status, 400, 'cross-ward allocation rejected');
    const transfer = await api('POST', `/api/receptionist/patients/${patients[0].id}/transfer`, reception.token, {
      wardId: wardA.wardId, roomId: roomA2.roomId, bedId: bedB11.bedId
    });
    equal(transfer.status, 409, 'transfer without active assignment rejected first');
    return 'cross-ward bed rejected by backend';
  });

  await step('3b. Nurse responsibilities registered for both destination rooms', async () => {
    const first = await assignNurseToRoom(nurse.user.id, wardAName, roomNumber, 'QA hierarchy room responsibility');
    const second = await assignNurseToRoom(nurse.user.id, wardAName, roomNumber2, 'QA hierarchy second room');
    expect(first.assignmentId && second.assignmentId, 'two room assignments created');
    const [counts] = await q(
      `SELECT COUNT(*) AS n FROM nurse_assignment_beds nab
       JOIN nurse_assignments na ON na.id = nab.assignment_id AND na.status = 'ACTIVE'
       WHERE nab.bed_id IN (?,?)`, [bedA11.bedId, bedA21.bedId]
    );
    equal(Number(counts.n), 2, 'nurse assignment covers A1 and A2 beds');
    return `assignments ${first.assignmentId}, ${second.assignmentId}`;
  });

  await step('4. Receptionist allocation updates admin occupancy and nurse resolution', async () => {
    const before = await totals();
    const allocation = await api('POST', '/api/receptionist/allocations', reception.token, {
      patientId: patients[0].id, careType: 'INPATIENT', doctorId,
      wardId: wardA.wardId, roomId: roomA1.roomId, bedId: bedA11.bedId, notes: 'QA hierarchy allocation'
    });
    equal(allocation.status, 201, `inpatient allocation: ${allocation.status} ${JSON.stringify(allocation.data)}`);
    equal(allocation.data.ward, wardAName, 'allocation ward name');
    equal(allocation.data.roomNumber, roomNumber, 'allocation room number');
    expect(allocation.data.responsibleNurseName, 'responsible nurse resolved from room assignment');
    const after = await totals();
    equal(Number(after.available_beds), Number(before.available_beds) - 1, 'available bed count decreased');
    equal(Number(after.occupied_beds), Number(before.occupied_beds) + 1, 'occupied bed count increased');
    const beds = (await api('GET', `/api/resources/beds?wardId=${wardA.wardId}`, admin.token)).data.beds;
    const allocated = beds.find(bed => bed.id === bedA11.bedId);
    equal(allocated.status, 'OCCUPIED', 'admin bed status occupied');
    equal(allocated.patient_name, patients[0].name, 'admin bed shows patient');
    expect(allocated.responsible_nurse_name, 'admin bed shows responsible nurse');
    const rooms = (await api('GET', `/api/resources/rooms?wardId=${wardA.wardId}`, admin.token)).data.rooms;
    equal(Number(rooms.find(room => room.id === roomA1.roomId).occupied_beds), 1, 'room occupied count');
    const [patientRow] = await q('SELECT ward_name, bed_name, care_type FROM patients WHERE id = ?', [patients[0].id]);
    equal(patientRow.ward_name, wardAName, 'patient ward updated');
    equal(patientRow.care_type, 'INPATIENT', 'patient care type');
    return `nurse ${allocation.data.responsibleNurseName}`;
  });

  await step('5. Double booking is prevented (sequential and concurrent)', async () => {
    const sameBed = await api('POST', '/api/receptionist/allocations', reception.token, {
      patientId: patients[1].id, careType: 'INPATIENT', doctorId,
      wardId: wardA.wardId, roomId: roomA1.roomId, bedId: bedA11.bedId
    });
    equal(sameBed.status, 409, 'sequential double booking rejected');

    const [first, second] = await Promise.all([
      api('POST', '/api/receptionist/allocations', reception.token, {
        patientId: patients[2].id, careType: 'INPATIENT', doctorId,
        wardId: wardA.wardId, roomId: roomA1.roomId, bedId: bedA12.bedId, notes: 'race A'
      }),
      api('POST', '/api/receptionist/allocations', reception.token, {
        patientId: patients[3].id, careType: 'INPATIENT', doctorId,
        wardId: wardA.wardId, roomId: roomA1.roomId, bedId: bedA12.bedId, notes: 'race B'
      })
    ]);
    const success = [first, second].filter(result => result.status === 201);
    const rejected = [first, second].filter(result => result.status !== 201);
    equal(success.length, 1, `exactly one concurrent allocation succeeds (${first.status}/${second.status})`);
    equal(rejected.length, 1, 'exactly one concurrent allocation rejected');
    equal(rejected[0].status, 409, 'concurrent loser receives 409');
    nursePatientId = success[0].data.patientId;
    const [active] = await q(
      'SELECT COUNT(*) AS n FROM bed_assignments WHERE bed_id = ? AND cleared_at IS NULL', [bedA12.bedId]);
    equal(Number(active.n), 1, 'single active assignment for contested bed');
    const bed = await bedRow(bedA12.bedId);
    equal(Number(bed.patient_id), nursePatientId, 'contested bed holds winning patient');
    return `winner patient ${nursePatientId}`;
  });

  await step('6. Transfer moves the patient and swaps bed availability', async () => {
    const before = await totals();
    const [historyCount] = await q(
      'SELECT COUNT(*) AS n FROM bed_assignments WHERE patient_id = ?', [patients[0].id]);
    const historyBefore = Number(historyCount.n);
    const transfer = await api('POST', `/api/receptionist/patients/${patients[0].id}/transfer`, reception.token, {
      wardId: wardA.wardId, roomId: roomA2.roomId, bedId: bedA21.bedId, notes: 'QA hierarchy transfer'
    });
    equal(transfer.status, 201, `transfer: ${transfer.status} ${JSON.stringify(transfer.data)}`);
    equal(transfer.data.from.bedId, bedA11.bedId, 'transfer source bed');
    equal(transfer.data.to.bedId, bedA21.bedId, 'transfer destination bed');
    expect(transfer.data.responsibleNurseName, 'destination nurse resolved');
    equal((await bedRow(bedA11.bedId)).status, 'CLEANING_REQUIRED', 'source bed awaiting cleaning');
    equal((await bedRow(bedA21.bedId)).status, 'OCCUPIED', 'destination bed occupied');
    const after = await totals();
    equal(Number(after.available_beds), Number(before.available_beds) - 1, 'transfer consumed destination availability');
    equal(Number(after.occupied_beds), Number(before.occupied_beds), 'occupied total unchanged by transfer');
    equal(Number(after.cleaning_beds), Number(before.cleaning_beds) + 1, 'cleaning total increased');

    const history = await api('GET', `/api/receptionist/patients/${patients[0].id}/bed-history`, reception.token);
    equal(history.status, 200, 'history endpoint');
    const assignments = history.data.assignments;
    equal(assignments.length, historyBefore + 1, 'transfer appended one assignment row');
    const cleared = assignments.filter(item => item.cleared_at);
    const active = assignments.filter(item => !item.cleared_at);
    equal(active.length, 1, 'single active assignment after transfer');
    equal(active[0].bed_number, (await bedRow(bedA21.bedId)).bed_number, 'active history bed');
    equal(active[0].room_number, roomNumber2, 'history carries destination room number');
    const sourceBed = await bedRow(bedA11.bedId);
    expect(cleared.some(item => item.bed_number === sourceBed.bed_number && item.room_number === roomNumber),
      'source assignment cleared with retained history');
    const [patientRow] = await q('SELECT ward_name, bed_name FROM patients WHERE id = ?', [patients[0].id]);
    equal(patientRow.ward_name, wardAName, 'patient ward after transfer');
    equal(patientRow.bed_name, (await bedRow(bedA21.bedId)).bed_number, 'patient bed after transfer');

    const sameBed = await api('POST', `/api/receptionist/patients/${patients[0].id}/transfer`, reception.token,
      { wardId: wardA.wardId, roomId: roomA2.roomId, bedId: bedA21.bedId });
    equal(sameBed.status, 400, 'same-bed transfer rejected');
    const occupiedBed = await api('POST', `/api/receptionist/patients/${patients[0].id}/transfer`, reception.token,
      { wardId: wardA.wardId, roomId: roomA1.roomId, bedId: bedA12.bedId });
    equal(occupiedBed.status, 409, 'occupied destination rejected');
    const crossWard = await api('POST', `/api/receptionist/patients/${patients[0].id}/transfer`, reception.token,
      { wardId: wardA.wardId, roomId: roomA2.roomId, bedId: bedB11.bedId });
    equal(crossWard.status, 400, 'cross-ward destination rejected');

    const wardOff = await api('PATCH', `/api/resources/wards/${wardA.wardId}`, admin.token, { status: 'INACTIVE' });
    equal(wardOff.status, 409, 'wards with occupied beds cannot be deactivated');
    const roomOff = await api('PATCH', `/api/resources/rooms/${roomA2.roomId}`, admin.token, { status: 'INACTIVE' });
    equal(roomOff.status, 409, 'rooms with occupied beds cannot be deactivated');
    const roomMove = await api('PATCH', `/api/resources/rooms/${roomA2.roomId}`, admin.token, { wardId: wardB.wardId });
    equal(roomMove.status, 409, 'room move blocked while a bed is occupied');

    const events = await q(
      `SELECT event_type FROM events WHERE patient_id = ? AND created_at >= (NOW() - INTERVAL 10 MINUTE)
       AND event_type IN ('BED_ASSIGNED', 'BED_CLEANING_REQUIRED') ORDER BY id DESC LIMIT 5`, [patients[0].id]);
    expect(events.some(item => item.event_type === 'BED_ASSIGNED'), 'transfer event recorded');
    expect(events.some(item => item.event_type === 'BED_CLEANING_REQUIRED'), 'cleaning event recorded');
    const audit = await q(
      "SELECT id FROM admin_audit_logs WHERE action = 'PATIENT_TRANSFERRED' ORDER BY id DESC LIMIT 1");
    expect(audit.length, 'transfer audit recorded');
    return `source ${bedA11.bedId} cleaning, destination ${bedA21.bedId} occupied`;
  });

  await step('7. Discharge releases the bed through the existing workflow and preserves history', async () => {
    const direct = await api('PATCH', `/api/resources/beds/${bedA21.bedId}`, admin.token, { status: 'AVAILABLE' });
    equal(direct.status, 409, 'occupied bed cannot be marked available directly');

    const vacate = await api('POST', `/api/nurse/beds/${bedA21.bedId}/vacate`, nurse.token,
      { discharge: true, notes: 'QA hierarchy discharge' });
    equal(vacate.status, 200, `vacate: ${vacate.status} ${JSON.stringify(vacate.data)}`);
    equal((await bedRow(bedA21.bedId)).status, 'DISCHARGE_PENDING', 'bed discharge pending');
    const [during] = await q(
      'SELECT id, cleared_at, discharged_at FROM bed_assignments WHERE patient_id = ? ORDER BY id DESC LIMIT 1',
      [patients[0].id]);
    expect(during.discharged_at, 'discharge timestamp recorded');
    expect(during.cleared_at === null, 'bed not cleared before cleaning');

    const directClearing = await api('PATCH', `/api/resources/beds/${bedA21.bedId}`, admin.token, { status: 'AVAILABLE' });
    equal(directClearing.status, 409, 'discharge-pending bed cannot bypass clearance');

    const cleaning = await api('POST', `/api/nurse/beds/${bedA21.bedId}/cleaning`, nurse.token, { notes: 'QA cleaning' });
    equal(cleaning.status, 200, 'cleaning step');
    equal((await bedRow(bedA21.bedId)).status, 'CLEANING_REQUIRED', 'bed cleaning required');
    const available = await api('POST', `/api/nurse/beds/${bedA21.bedId}/available`, nurse.token, { notes: 'QA cleared' });
    equal(available.status, 200, 'availability step');
    const clearedBed = await bedRow(bedA21.bedId);
    equal(clearedBed.status, 'AVAILABLE', 'bed available after clearance');
    expect(clearedBed.patient_id === null, 'bed patient released');
    const historical = await q(
      'SELECT id, cleared_at, discharge_status FROM bed_assignments WHERE patient_id = ? ORDER BY id',
      [patients[0].id]);
    expect(historical.length >= 2, 'assignment history retained after discharge');
    equal(historical.filter(item => item.cleared_at).length, historical.length, 'all assignments cleared');
    const [patientRow] = await q('SELECT ward_name, bed_name FROM patients WHERE id = ?', [patients[0].id]);
    expect(patientRow.ward_name === null && patientRow.bed_name === null, 'patient location released');
    const active = await q(
      'SELECT id FROM bed_assignments WHERE patient_id = ? AND cleared_at IS NULL', [patients[0].id]);
    equal(active.length, 0, 'no active assignment remains');
    return 'DISCHARGE_PENDING -> CLEANING_REQUIRED -> AVAILABLE';
  });

  await step('8. Assigned nurse sees the patient with correct ward, room, and bed', async () => {
    const { patients: nursePatients } = (await api('GET', '/api/nurse/patients', nurse.token)).data;
    const visible = nursePatients.find(patient => Number(patient.id) === Number(nursePatientId));
    expect(visible, 'assigned nurse sees admitted patient');
    equal(visible.ward_name, wardAName, 'nurse patient ward');
    equal(visible.room_number, roomNumber, 'nurse patient room');
    expect(visible.bed_id, 'nurse patient bed id');
    const details = await api('GET', `/api/nurse/patients/${nursePatientId}`, nurse.token);
    equal(details.status, 200, 'nurse patient detail');
    equal(details.data.patient.bed_ward, wardAName, 'nurse detail bed ward');
    equal(details.data.patient.room_number, roomNumber, 'nurse detail room');
    const { beds: nurseBeds } = (await api('GET', '/api/nurse/beds', nurse.token)).data;
    const nurseBed = nurseBeds.find(bed => Number(bed.patient_id) === Number(nursePatientId));
    expect(nurseBed, 'nurse bed list includes patient bed');
    equal(nurseBed.ward, wardAName, 'nurse bed ward');
    equal(nurseBed.room_number, roomNumber, 'nurse bed room');
    const history = await api('GET', `/api/nurse/patients/${nursePatientId}/bed-history`, nurse.token);
    equal(history.status, 200, 'nurse bed history');
    expect(history.data.history.assignments.length >= 1, 'nurse history retained');

    const noNursePatient = patients[1];
    const noNurseAllocation = await api('POST', '/api/receptionist/allocations', reception.token, {
      patientId: noNursePatient.id, careType: 'INPATIENT', doctorId,
      wardId: wardB.wardId, roomId: roomB1.roomId, bedId: bedB11.bedId, notes: 'QA no nurse room'
    });
    equal(noNurseAllocation.status, 201, 'allocation in unresourced ward');
    expect(noNurseAllocation.data.responsibleNurseName === null, 'no-nurse warning data returned');
    return `nurse sees patient ${nursePatientId} in ${wardAName} / Room ${roomNumber}`;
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
