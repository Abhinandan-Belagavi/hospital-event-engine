const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../backend/config/db');
const eventService = require('../backend/services/eventService');

function mockConnection({ failNotificationInsert = false } = {}) {
  const calls = [];
  return {
    calls,
    async beginTransaction() { calls.push(['BEGIN']); },
    async commit() { calls.push(['COMMIT']); },
    async rollback() { calls.push(['ROLLBACK']); },
    release() { calls.push(['RELEASE']); },
    async query(sql) {
      calls.push([sql]);
      if (sql.includes('FROM events')) {
        return [[{
          id: 77,
          event_type: 'GENERAL',
          summary: 'Equipment follow-up requested',
          priority: 'NORMAL',
          patient_id: null,
          target_staff_id: null,
          previous_staff_id: null,
          processing_attempts: 0,
          created_at: '2026-10-09 04:00:00'
        }]];
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    async execute(sql, params) {
      calls.push([sql, params]);
      if (sql.startsWith('SELECT id, email, name FROM staff')) {
        if (failNotificationInsert) throw new Error('notification persistence failure');
        return [[]];
      }
      return [{ affectedRows: 1 }];
    }
  };
}

test('successful processing records a database-timed attempt without changing event creation time', async () => {
  const originalGetConnection = db.getConnection;
  const connections = [mockConnection(), mockConnection()];
  const allConnections = [...connections];
  db.getConnection = async () => connections.shift();
  try {
    assert.equal(await eventService.processPendingEvents(), true);
    const calls = allConnections.flatMap(connection => connection.calls);
    assert.equal(calls.some(([sql]) => sql.includes("processing_status = 'PROCESSED'")), true);
    assert.equal(calls.some(([sql]) => sql.includes("SET status = 'PROCESSED'") &&
      sql.includes('TIMESTAMPDIFF(MICROSECOND, started_at, UTC_TIMESTAMP(3))')), true);
    assert.equal(calls.some(([sql]) => sql.startsWith('UPDATE events') && /created_at\s*=/.test(sql)), false);
    assert.equal(calls.some(([sql]) => sql.includes('WHERE status = \'PENDING\' AND processing_status = \'PENDING\'')), true);
    assert.equal(calls.some(([sql]) =>
      sql.includes('ORDER BY FIELD(') &&
      sql.includes("'CRITICAL', 'URGENT', 'HIGH', 'NORMAL', 'LOW'") &&
      sql.includes('CASE')), true);
  } finally {
    db.getConnection = originalGetConnection;
  }
});

test('failed processing persists an attempt error and can be retried without recreating the event', async () => {
  const originalGetConnection = db.getConnection;
  const connections = [
    mockConnection(),
    mockConnection({ failNotificationInsert: true }),
    mockConnection()
  ];
  const allConnections = [...connections];
  db.getConnection = async () => connections.shift();
  try {
    await assert.rejects(eventService.processPendingEvents(), /notification persistence failure/);
    const calls = allConnections.flatMap(connection => connection.calls);
    assert.equal(calls.some(([sql]) => sql.includes("SET status = 'FAILED'") &&
      sql.includes('error_message = ?')), true);
    assert.equal(calls.some(([sql, params]) => sql.includes("processing_status = 'FAILED'") &&
      params.includes('notification persistence failure')), true);
    assert.equal(calls.some(([sql]) => sql.startsWith('UPDATE events') && /created_at\s*=/.test(sql)), false);
  } finally {
    db.getConnection = originalGetConnection;
  }
});
