const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../backend/config/db');
const beds = require('../backend/services/bedWorkflowService');

function workflowDatabase() {
  const state = {
    bed: { id: 8, bed_number: 'G-08', ward: 'General', bed_type: 'GENERAL', status: 'AVAILABLE', patient_id: null },
    patient: { id: 21, name: 'Patient A', patient_code: 'HEM001021', assigned_doctor_id: 4, ward_name: null, bed_name: null },
    assignmentId: null,
    history: [],
    events: [],
    nextId: 30
  };
  const connection = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params) {
      if (sql.startsWith('SELECT id, bed_number')) return [[{ ...state.bed }]];
      if (sql.startsWith('SELECT id, name, assigned_doctor_id')) return [[{ ...state.patient }]];
      if (sql.startsWith('SELECT id FROM bed_assignments')) {
        return state.assignmentId === null ? [[]] : [[{ id: state.assignmentId }]];
      }
      if (sql.startsWith('SELECT b.id, b.bed_number, b.ward, b.status, b.patient_id, p.name')) {
        return [[{
          ...state.bed, patient_name: state.patient.name,
          assigned_doctor_id: state.patient.assigned_doctor_id,
          assignment_id: state.assignmentId
        }]];
      }
      if (sql.startsWith('SELECT b.id, b.bed_number, b.ward, b.status, b.patient_id,')) {
        return [[{
          ...state.bed, patient_name: state.patient.name,
          assigned_doctor_id: state.patient.assigned_doctor_id,
          assignment_id: state.assignmentId
        }]];
      }
      if (sql.startsWith('INSERT INTO bed_assignments')) {
        state.assignmentId = state.nextId++;
        return [{ insertId: state.assignmentId }];
      }
      if (sql.startsWith('UPDATE beds SET status = \'OCCUPIED\'')) {
        state.bed.status = 'OCCUPIED';
        state.bed.patient_id = params[0];
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith("UPDATE beds SET status = 'DISCHARGE_PENDING'")) {
        state.bed.status = 'DISCHARGE_PENDING';
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith("UPDATE beds SET status = 'CLEANING_REQUIRED'")) {
        state.bed.status = 'CLEANING_REQUIRED';
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith("UPDATE beds SET status = 'AVAILABLE'")) {
        state.bed.status = 'AVAILABLE';
        state.bed.patient_id = null;
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE patients SET ward_name = ?, bed_name = ?')) {
        state.patient.ward_name = params[0];
        state.patient.bed_name = params[1];
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE patients SET ward_name = NULL')) {
        state.patient.ward_name = null;
        state.patient.bed_name = null;
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE bed_assignments')) return [{ affectedRows: 1 }];
      if (sql.startsWith('INSERT INTO bed_status_history')) {
        state.history.push(params);
        return [{ insertId: state.history.length }];
      }
      if (sql.startsWith('INSERT INTO events')) {
        state.events.push(params);
        return [{ insertId: state.nextId++ }];
      }
      if (sql.startsWith('UPDATE resources')) return [{ affectedRows: 1 }];
      throw new Error(`Unexpected bed workflow query: ${sql}`);
    }
  };
  return { state, connection };
}

test('bed assignment, vacating, cleaning, and clearance are ordered and preserve audit history', async () => {
  const originalGetConnection = db.getConnection;
  const { state, connection } = workflowDatabase();
  db.getConnection = async () => connection;
  const nurse = { id: 6, role: 'NURSE' };
  try {
    const assigned = await beds.assignBed(8, 21, nurse, 'Admission handover');
    assert.equal(assigned.assignmentId, state.assignmentId);
    assert.equal(state.bed.status, 'OCCUPIED');
    assert.equal(state.bed.patient_id, 21);
    assert.equal(state.patient.ward_name, 'General');
    assert.equal(state.history[0][3], 'OCCUPIED');
    assert.equal(state.events[0][0], 'BED_ASSIGNED');

    await assert.rejects(beds.assignBed(8, 21, nurse), /not available/);
    await beds.vacateBed(8, nurse, { discharge: true, notes: 'Discharge handover' });
    assert.equal(state.bed.status, 'DISCHARGE_PENDING');
    assert.equal(state.bed.patient_id, 21);
    assert.equal(state.patient.ward_name, 'General');

    await assert.rejects(beds.markAvailable(8, nurse), /complete the cleaning clearance/);
    await beds.requireCleaning(8, nurse);
    assert.equal(state.bed.status, 'CLEANING_REQUIRED');
    assert.equal(state.bed.patient_id, 21);
    await beds.markAvailable(8, nurse, 'Clearance completed');
    assert.equal(state.bed.status, 'AVAILABLE');
    assert.equal(state.bed.patient_id, null);
    assert.equal(state.patient.ward_name, null);
    assert.equal(state.patient.bed_name, null);
    assert.deepEqual(state.history.map(item => item[3]), [
      'OCCUPIED', 'DISCHARGE_PENDING', 'CLEANING_REQUIRED', 'AVAILABLE'
    ]);
    assert.deepEqual(state.events.map(event => event[0]), [
      'BED_ASSIGNED', 'BED_VACATING_RECORDED', 'PATIENT_DISCHARGE_RECORDED',
      'BED_CLEANING_REQUIRED', 'BED_AVAILABLE'
    ]);
  } finally {
    db.getConnection = originalGetConnection;
  }
});
