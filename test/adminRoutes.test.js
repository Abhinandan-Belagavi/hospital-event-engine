const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
process.env.JWT_SECRET = 'event-history-test-jwt-secret-longer-than-32-characters';

const db = require('../backend/config/db');
const adminRoutes = require('../backend/routes/admin');
const { createAccessToken } = require('../backend/middleware/auth');

const {
  parseEventFilters, parseStaffPagination, parseNotificationFilters
} = adminRoutes;
const adminToken = createAccessToken({ id: 1, role: 'ADMIN' }, 'STAFF');

test('event history filters normalize valid values and default to newest-page settings', () => {
  assert.deepEqual(parseEventFilters({
    startDate: '2026-10-01',
    endDate: '2026-10-09',
    eventType: 'result_available',
    priority: 'critical',
    status: 'failed',
    patientId: '42',
    search: '91',
    page: '3',
    pageSize: '25'
  }), {
    startDate: '2026-10-01',
    endDate: '2026-10-09',
    eventType: 'RESULT_AVAILABLE',
    priority: 'CRITICAL',
    status: 'FAILED',
    patientId: 42,
    searchId: 91,
    page: 3,
    pageSize: 25
  });
  assert.deepEqual(parseEventFilters({}), {
    startDate: null,
    endDate: null,
    eventType: null,
    priority: null,
    status: null,
    patientId: null,
    searchId: null,
    page: 1,
    pageSize: 20
  });
});

test('event history filters reject invalid dates, enum values, patient IDs, and pagination', () => {
  assert.throws(() => parseEventFilters({ startDate: '2026-02-30' }), /valid date/);
  assert.throws(() => parseEventFilters({ startDate: '2026-10-10', endDate: '2026-10-09' }), /on or before/);
  assert.throws(() => parseEventFilters({ eventType: 'UNSUPPORTED' }), /valid event type/);
  assert.throws(() => parseEventFilters({ priority: 'IMMEDIATE' }), /valid priority/);
  assert.throws(() => parseEventFilters({ status: 'OPEN' }), /valid processing status/);
  assert.throws(() => parseEventFilters({ patientId: '0' }), /positive integer/);
  assert.throws(() => parseEventFilters({ search: 'not-an-id' }), /event or patient ID/);
  assert.throws(() => parseEventFilters({ page: '0' }), /positive integer/);
  assert.throws(() => parseEventFilters({ pageSize: '101' }), /between 1 and 100/);
  assert.deepEqual(parseStaffPagination({}), {
    page: 1, pageSize: 20, search: null, role: null, active: null
  });
  assert.throws(() => parseStaffPagination({ page: '0' }), /positive integer/);
  assert.deepEqual(parseStaffPagination({
    search: 'Ada', role: 'doctor', active: 'inactive', page: '2'
  }), {
    page: 2, pageSize: 20, search: 'Ada', role: 'DOCTOR', active: 'inactive'
  });
  assert.throws(() => parseStaffPagination({ role: 'PATIENT' }), /valid staff role/);
  assert.throws(() => parseStaffPagination({ active: 'yes' }), /valid account status/);
  assert.deepEqual(parseNotificationFilters({
    recipient: 'patient', status: 'in_app', eventType: 'general'
  }), {
    startDate: null, endDate: null, recipient: 'PATIENT', status: 'IN_APP',
    eventType: 'GENERAL', page: 1, pageSize: 20
  });
  assert.throws(() => parseNotificationFilters({ status: 'DELIVERED' }), /valid notification delivery status/);
});

function adminApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRoutes);
  return app;
}

test('Admin event history applies validated filters and newest-first pagination', async () => {
  const originalExecute = db.execute;
  let countQuery;
  let listQuery;
  db.execute = async (sql, params = []) => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }]];
    }
    if (sql.startsWith('SELECT COUNT(*) AS total FROM events')) {
      countQuery = [sql, params];
      return [[{ total: 21 }]];
    }
    if (sql.includes('FROM events e') && sql.includes('LIMIT ? OFFSET ?')) {
      listQuery = [sql, params];
      return [[{
        id: 91,
        event_type: 'RESULT_AVAILABLE',
        summary: 'Blood test result available',
        priority: 'CRITICAL',
        workflow_status: 'OPEN',
        status: 'PROCESSED',
        patient_id: 42,
        created_at: '2026-10-08 18:30:00',
        processing_completed_at: '2026-10-08 18:30:01',
        processing_duration_ms: 1000,
        processing_attempts: 1,
        processing_error: null,
        last_attempt_at: '2026-10-08 18:30:01',
        processing_attempt_in_progress: 0
      }]];
    }
    throw new Error(`Unexpected database query in event history test: ${sql}`);
  };
  const server = adminApp().listen(0);
  try {
    await once(server, 'listening');
    const query = new URLSearchParams({
      startDate: '2026-10-01',
      endDate: '2026-10-09',
      eventType: 'RESULT_AVAILABLE',
      priority: 'CRITICAL',
      status: 'PROCESSED',
      patientId: '42',
      page: '2',
      pageSize: '10'
    });
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/events?${query}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.pagination.total, 21);
    assert.equal(result.pagination.totalPages, 3);
    assert.equal(result.events[0].retry_allowed, false);
    assert.equal(Object.hasOwn(result.events[0], 'patient_code'), false);
    assert.match(countQuery[0], /CONVERT_TZ/);
    assert.deepEqual(countQuery[1], [
      '2026-10-01 00:00:00', '2026-10-09 00:00:00',
      'RESULT_AVAILABLE', 'CRITICAL', 'PROCESSED', 42
    ]);
    assert.match(listQuery[0], /ORDER BY e\.created_at DESC, e\.id DESC LIMIT \? OFFSET \?/);
    assert.deepEqual(listQuery[1].slice(-2), [10, 10]);
  } finally {
    db.execute = originalExecute;
    server.close();
    await once(server, 'close');
  }
});

test('Admin event retry resets processing state without changing original event creation time', async () => {
  const originalExecute = db.execute;
  const originalGetConnection = db.getConnection;
  let retryQuery;
  db.execute = async sql => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }]];
    }
    throw new Error(`Unexpected database query in retry test: ${sql}`);
  };
  db.getConnection = async () => ({
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params = []) {
      if (sql.startsWith('SELECT status AS workflow_status')) {
        return [[{
          workflow_status: 'PENDING',
          status: 'FAILED',
          processing_attempt_in_progress: 0
        }]];
      }
      if (sql.startsWith('UPDATE events')) retryQuery = sql;
      if (sql.startsWith('INSERT INTO admin_audit_logs')) return [{ insertId: 1 }];
      return [{ affectedRows: 1 }];
    }
  });

  const server = adminApp().listen(0);
  try {
    await once(server, 'listening');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/events/91/retry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(response.status, 200);
    assert.match(retryQuery, /processing_status = 'PENDING'/);
    assert.match(retryQuery, /processing_status = 'FAILED'/);
    assert.equal(/created_at\s*=/.test(retryQuery), false);
  } finally {
    db.execute = originalExecute;
    db.getConnection = originalGetConnection;
    server.close();
    await once(server, 'close');
  }
});

test('Admin cannot retry an event that already advanced in its workflow', async () => {
  const originalExecute = db.execute;
  const originalGetConnection = db.getConnection;
  let eventUpdated = false;
  db.execute = async sql => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }]];
    }
    throw new Error(`Unexpected pool query in unsafe retry test: ${sql}`);
  };
  db.getConnection = async () => ({
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql) {
      if (sql.startsWith('SELECT status AS workflow_status')) {
        return [[{
          workflow_status: 'OPEN',
          status: 'FAILED',
          processing_attempt_in_progress: 0
        }]];
      }
      if (sql.startsWith('UPDATE events')) eventUpdated = true;
      return [{ affectedRows: 1 }];
    }
  });
  const server = adminApp().listen(0);
  try {
    await once(server, 'listening');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/events/91/retry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /cannot be safely retried/);
    assert.equal(eventUpdated, false);
  } finally {
    db.execute = originalExecute;
    db.getConnection = originalGetConnection;
    server.close();
    await once(server, 'close');
  }
});

test('event search matches either exact event ID or patient ID', async () => {
  const originalExecute = db.execute;
  let countParams;
  db.execute = async (sql, params = []) => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }]];
    }
    if (sql.startsWith('SELECT COUNT(*) AS total FROM events')) {
      countParams = params;
      return [[{ total: 0 }]];
    }
    if (sql.includes('FROM events e') && sql.includes('LIMIT ? OFFSET ?')) return [[]];
    throw new Error(`Unexpected database query in event search test: ${sql}`);
  };
  const server = adminApp().listen(0);
  try {
    await once(server, 'listening');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/events?search=91`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(response.status, 200);
    assert.deepEqual(countParams, [91, 91]);
  } finally {
    db.execute = originalExecute;
    server.close();
    await once(server, 'close');
  }
});

test('Admin event details include processing attempts and notification metadata without patient profile fields', async () => {
  const originalExecute = db.execute;
  db.execute = async (sql, params = []) => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }]];
    }
    if (sql.startsWith('SELECT id, event_type, summary, priority')) {
      return [[{
        id: 91,
        event_type: 'PATIENT_REGISTERED',
        summary: 'Patient registration completed',
        priority: 'NORMAL',
        workflow_status: 'PENDING',
        status: 'FAILED',
        patient_id: 42,
        created_by_type: 'STAFF',
        processing_attempts: 1,
        processing_completed_at: '2026-10-08 18:30:01',
        processing_error: 'notification store unavailable',
        created_at: '2026-10-08 18:30:00',
        last_attempt_at: '2026-10-08 18:30:01',
        processing_attempt_in_progress: 0
      }]];
    }
    if (sql.startsWith('SELECT attempt_number')) {
      return [[{
        attempt_number: 1,
        status: 'FAILED',
        started_at: '2026-10-08 18:30:00',
        completed_at: '2026-10-08 18:30:01',
        duration_ms: 1000,
        error_message: 'notification store unavailable'
      }]];
    }
    if (sql.startsWith('SELECT id, staff_id AS recipient_id')) {
      return [[{
        id: 7,
        recipient_id: 2,
        recipient_type: 'STAFF',
        title: 'Patient registered',
        delivery_status: 'FAILED',
        created_at: '2026-10-08 18:30:01'
      }]];
    }
    if (sql.startsWith('SELECT l.action, l.details')) return [[]];
    throw new Error(`Unexpected database query in event detail test: ${sql}`);
  };
  const server = adminApp().listen(0);
  try {
    await once(server, 'listening');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/events/91`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.event.retry_allowed, true);
    assert.equal(result.attempts[0].error_message, 'notification store unavailable');
    assert.equal(result.notifications[0].recipient_type, 'STAFF');
    assert.deepEqual(result.retryHistory, []);
    assert.equal(Object.hasOwn(result.event, 'patient_name'), false);
    assert.equal(Object.hasOwn(result.notifications[0], 'message'), false);
  } finally {
    db.execute = originalExecute;
    server.close();
    await once(server, 'close');
  }
});

test('staff filters are parameterized and preserve newest-first pagination', async () => {
  const originalExecute = db.execute;
  let countCall;
  let listCall;
  db.execute = async (sql, params = []) => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }]];
    }
    if (sql.startsWith('SELECT COUNT(*) AS total FROM staff')) {
      countCall = [sql, params];
      return [[{ total: 1 }]];
    }
    if (sql.startsWith('SELECT id, name, email, role, active, created_by_staff_id')) {
      listCall = [sql, params];
      return [[{
        id: 5, name: 'Alice Doe', email: 'alice@test.invalid', role: 'DOCTOR',
        active: 1, created_at: '2026-10-10 00:00:00'
      }]];
    }
    throw new Error(`Unexpected database query in staff filter test: ${sql}`);
  };
  const server = adminApp().listen(0);
  try {
    await once(server, 'listening');
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/staff?search=Alice&role=doctor&active=active&page=2&pageSize=10`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.staff[0].name, 'Alice Doe');
    assert.deepEqual(countCall[1], ['%Alice%', '%Alice%', 'DOCTOR', true]);
    assert.deepEqual(listCall[1], ['%Alice%', '%Alice%', 'DOCTOR', true, 10, 10]);
    assert.match(listCall[0], /ORDER BY created_at DESC, id DESC/);
  } finally {
    db.execute = originalExecute;
    server.close();
    await once(server, 'close');
  }
});

test('notification monitor filters staff email and patient in-app records without fabricating delivery attempts', async () => {
  const originalExecute = db.execute;
  let countCall;
  let listCall;
  db.execute = async (sql, params = []) => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }]];
    }
    if (sql.startsWith('SELECT COUNT(*) AS total FROM (')) {
      countCall = [sql, params];
      return [[{ total: 1 }]];
    }
    if (sql.startsWith('SELECT * FROM (')) {
      listCall = [sql, params];
      return [[{
        id: 9, notification_ref: 'PATIENT-9', event_id: 71,
        recipient_role: 'PATIENT', event_type: 'GENERAL', delivery_status: 'IN_APP',
        attempts: null, retry_allowed: 0
      }]];
    }
    throw new Error(`Unexpected database query in notification filter test: ${sql}`);
  };
  const server = adminApp().listen(0);
  try {
    await once(server, 'listening');
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/notifications?startDate=2026-10-01&endDate=2026-10-10&recipient=patient&status=in_app&eventType=general&page=2&pageSize=10`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.notifications[0].attempts, null);
    assert.equal(result.notifications[0].retry_allowed, 0);
    assert.deepEqual(countCall[1], [
      '2026-10-01 00:00:00', '2026-10-10 00:00:00',
      'PATIENT', 'IN_APP', 'GENERAL'
    ]);
    assert.deepEqual(listCall[1], [
      '2026-10-01 00:00:00', '2026-10-10 00:00:00',
      'PATIENT', 'IN_APP', 'GENERAL', 10, 10
    ]);
    assert.match(listCall[0], /UNION ALL/);
  } finally {
    db.execute = originalExecute;
    server.close();
    await once(server, 'close');
  }
});

test('operational analytics uses creation and completion timestamps for their respective metrics', async () => {
  const originalExecute = db.execute;
  const calls = [];
  db.execute = async (sql, params = []) => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }]];
    }
    calls.push([sql, params]);
    if (sql.startsWith('SELECT COUNT(*) AS total_events')) return [[{
      total_events: 4, unresolved_events: 1, pending_events: 1,
      processing_events: 0, average_queue_delay_ms: 45
    }]];
    if (sql.startsWith('SELECT COALESCE(SUM(e.processing_status = \'PROCESSED\')')) return [[{
      processed_events: 2, failed_events: 1, processing_duration_count: 3,
      average_processing_ms: 120
    }]];
    if (sql.startsWith('SELECT e.event_type')) return [[{ event_type: 'GENERAL', count: 4 }]];
    if (sql.startsWith('SELECT e.priority')) return [[{ priority: 'HIGH', count: 2 }]];
    if (sql.startsWith('SELECT COUNT(*) AS total,')) return [[{
      total: 3, sent: 2, failed: 1, pending: 0, success_rate: 66.7
    }]];
    if (sql.startsWith('SELECT COALESCE(SUM(completed_at IS NULL')) return [[{
      overdue_count: 1, average_delay_ms: 250, completed_count: 4, on_time_count: 3
    }]];
    if (sql.includes('FROM events e') && sql.includes('GROUP BY bucket') &&
        sql.includes('processing_completed_at')) return [[{
      bucket: '2026-10-02', processed_events: 2, failed_events: 1,
      average_processing_ms: 120, processing_duration_count: 3
    }]];
    if (sql.includes('FROM events e') && sql.includes('GROUP BY bucket')) return [[{
      bucket: '2026-10-02', total_events: 4, pending_events: 1, processing_events: 0
    }]];
    if (sql.includes('FROM notifications n') && sql.includes('GROUP BY bucket')) return [[{
      bucket: '2026-10-02', total_notifications: 3, sent: 2, failed: 1, pending: 0
    }]];
    throw new Error(`Unexpected database query in analytics test: ${sql}`);
  };
  const server = adminApp().listen(0);
  try {
    await once(server, 'listening');
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/analytics?startDate=2026-10-01&endDate=2026-10-10&previousStartDate=2026-09-21&previousEndDate=2026-09-30&interval=day`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.metrics.average_queue_delay_ms, 45);
    assert.equal(result.byPriority[0].priority, 'HIGH');
    assert.equal(result.notificationDelivery.sent, 2);
    assert.equal(result.slaMetrics.overdue_count, 1);
    assert.equal(result.slaMetrics.average_delay_ms, 250);
    assert.equal(result.slaMetrics.on_time_completion_rate, 75);
    assert.equal(result.resourceHistoryAvailable, false);
    assert.equal(result.interval, 'day');
    assert.equal(result.processingMetrics.event_failure_rate, 100 / 3);
    assert.equal(result.processingMetrics.processed_events, 2);
    assert.equal(result.eventTrend[0].total_events, 4);
    assert.equal(result.processingTrend[0].processing_duration_count, 3);
    assert.equal(result.notificationTrend[0].total_notifications, 3);
    assert.match(calls[1][0], /e\.processing_completed_at/);
    assert.match(calls[5][0], /e\.created_at/);
    assert.match(calls[6][0], /e\.created_at/);
    assert.match(calls[7][0], /e\.processing_completed_at/);
    assert.deepEqual(result.comparison.period, { startDate: '2026-09-21', endDate: '2026-09-30' });
    assert.deepEqual(calls.map(([, params]) => params), [
      ['2026-10-01 00:00:00', '2026-10-10 00:00:00',
        '2026-10-01 00:00:00', '2026-10-10 00:00:00'],
      ['2026-10-01 00:00:00', '2026-10-10 00:00:00'],
      ['2026-10-01 00:00:00', '2026-10-10 00:00:00'],
      ['2026-10-01 00:00:00', '2026-10-10 00:00:00'],
      ['2026-10-01 00:00:00', '2026-10-10 00:00:00'],
      ['2026-10-01 00:00:00', '2026-10-10 00:00:00'],
      ['2026-10-01 00:00:00', '2026-10-10 00:00:00'],
      ['2026-10-01 00:00:00', '2026-10-10 00:00:00'],
      ['2026-10-01 00:00:00', '2026-10-10 00:00:00'],
      ['2026-09-21 00:00:00', '2026-09-30 00:00:00'],
      ['2026-09-21 00:00:00', '2026-09-30 00:00:00'],
      ['2026-09-21 00:00:00', '2026-09-30 00:00:00']
    ]);
  } finally {
    db.execute = originalExecute;
    server.close();
    await once(server, 'close');
  }
});

test('analytics rejects incomplete, invalid, and reversed current or comparison date ranges', async () => {
  const originalExecute = db.execute;
  db.execute = async sql => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }]];
    }
    throw new Error(`Analytics query should not run for invalid dates: ${sql}`);
  };
  const server = adminApp().listen(0);
  try {
    await once(server, 'listening');
    const cases = [
      ['startDate=2026-10-01', 'Provide both a start date and an end date.'],
      ['startDate=2026-02-30&endDate=2026-03-01', 'Start date must be a valid date in YYYY-MM-DD format.'],
      ['startDate=2026-10-02&endDate=2026-10-01', 'Start date must be on or before end date.'],
      ['startDate=2026-10-01&endDate=2026-10-02&previousStartDate=2026-09-30', 'Provide both previous-period dates.'],
      ['startDate=2026-10-01&endDate=2026-10-02&previousStartDate=2026-10-01&previousEndDate=2026-09-30', 'Previous start date must be on or before previous end date.'],
      ['startDate=2026-10-01&endDate=2026-10-02&interval=week', 'Interval must be hour or day.']
    ];
    for (const [query, message] of cases) {
      const response = await fetch(
        `http://127.0.0.1:${server.address().port}/api/admin/analytics?${query}`,
        { headers: { Authorization: `Bearer ${adminToken}` } }
      );
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error, message);
    }
  } finally {
    db.execute = originalExecute;
    server.close();
    await once(server, 'close');
  }
});

test('analytics leaves outcome rates unavailable when the selected range has no completed records', async () => {
  const originalExecute = db.execute;
  const queries = [];
  db.execute = async (sql, params = []) => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }]];
    }
    queries.push(sql);
    if (sql.startsWith('SELECT COUNT(*) AS total_events')) return [[{
      total_events: 0, pending_events: 0, processing_events: 0,
      unresolved_events: 0, average_queue_delay_ms: null
    }]];
    if (sql.startsWith('SELECT COALESCE(SUM(e.processing_status = \'PROCESSED\')')) return [[{
      processed_events: 0, failed_events: 0, average_processing_ms: null,
      processing_duration_count: 0
    }]];
    if (sql.startsWith('SELECT e.event_type') || sql.startsWith('SELECT e.priority')) return [[]];
    if (sql.startsWith('SELECT COUNT(*) AS total,')) return [[{
      total: 0, sent: 0, failed: 0, pending: 0, success_rate: null
    }]];
    if (sql.startsWith('SELECT COALESCE(SUM(completed_at IS NULL')) return [[{
      overdue_count: 0, average_delay_ms: null, completed_count: 0, on_time_count: 0
    }]];
    if (sql.includes('FROM events e') && sql.includes('GROUP BY bucket')) return [[]];
    if (sql.includes('FROM notifications n') && sql.includes('GROUP BY bucket')) return [[]];
    throw new Error(`Unexpected database query in empty analytics test: ${sql}`);
  };
  const server = adminApp().listen(0);
  try {
    await once(server, 'listening');
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/analytics?startDate=2026-10-01&endDate=2026-10-01&interval=hour`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.metrics.total_events, 0);
    assert.equal(result.processingMetrics.event_success_rate, null);
    assert.equal(result.processingMetrics.event_failure_rate, null);
    assert.equal(result.processingMetrics.average_processing_ms, null);
    assert.equal(result.notificationDelivery.success_rate, null);
    assert.deepEqual(result.eventTrend, []);
    assert.deepEqual(result.processingTrend, []);
    assert.ok(queries.some(sql => sql.includes('%Y-%m-%d %H:00:00')));
  } finally {
    db.execute = originalExecute;
    server.close();
    await once(server, 'close');
  }
});

test('SLA rule configuration is restricted to Admins and validates supported actions', async () => {
  const originalExecute = db.execute;
  let insertedRule;
  db.execute = async (sql, params = []) => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      const isNurse = Number(params[0]) === 2;
      return [[{
        id: isNurse ? 2 : 1,
        name: isNurse ? 'Nurse' : 'Admin',
        email: isNurse ? 'nurse@test.invalid' : 'admin@test.invalid',
        role: isNurse ? 'NURSE' : 'ADMIN',
        active: 1
      }]];
    }
    if (sql.startsWith('SELECT id, event_type, completion_action')) return [[{
      id: 9, event_type: 'GENERAL', completion_action: 'RESOLVED',
      time_limit_minutes: 60, responsible_role: 'NURSE'
    }]];
    if (sql.startsWith('INSERT INTO event_sla_rules')) {
      insertedRule = params;
      return [{ insertId: 9 }];
    }
    if (sql.startsWith('INSERT INTO admin_audit_logs')) return [{ insertId: 1 }];
    throw new Error(`Unexpected database query in SLA rule test: ${sql}`);
  };
  const server = adminApp().listen(0);
  try {
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}/api/admin/sla-rules`;
    const adminHeaders = {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json'
    };
    const listResponse = await fetch(baseUrl, { headers: adminHeaders });
    const list = await listResponse.json();
    assert.equal(listResponse.status, 200);
    assert.ok(list.eventTypes.includes('BLOOD_TEST_REQUESTED'));
    assert.ok(list.actionsByEventType.BLOOD_TEST_REQUESTED.includes('SAMPLE_COLLECTED'));

    const createResponse = await fetch(baseUrl, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        eventType: 'GENERAL',
        completionAction: 'RESOLVED',
        timeLimitMinutes: 60,
        responsibleRole: 'NURSE',
        firstAlertDelayMinutes: 0,
        reminderIntervalMinutes: 30,
        maxReminders: 2,
        escalationRole: 'ADMIN',
        enabled: true
      })
    });
    assert.equal(createResponse.status, 201);
    assert.equal(insertedRule[0], 'GENERAL');
    assert.equal(insertedRule[1], 'RESOLVED');

    const invalidResponse = await fetch(baseUrl, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        eventType: 'UNSUPPORTED_STAGE',
        completionAction: 'RESOLVED',
        timeLimitMinutes: 60,
        responsibleRole: 'NURSE',
        firstAlertDelayMinutes: 0,
        reminderIntervalMinutes: 30,
        maxReminders: 2,
        escalationRole: null,
        enabled: true
      })
    });
    assert.equal(invalidResponse.status, 400);

    const nurseToken = createAccessToken({ id: 2, role: 'NURSE' }, 'STAFF');
    const forbidden = await fetch(baseUrl, {
      headers: { Authorization: `Bearer ${nurseToken}` }
    });
    assert.equal(forbidden.status, 403);
  } finally {
    db.execute = originalExecute;
    server.close();
    await once(server, 'close');
  }
});

test('system health reports the checked database, queue, worker, and email configuration', async () => {
  const originalExecute = db.execute;
  const originalQuery = db.query;
  db.execute = async sql => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }]];
    }
    throw new Error(`Unexpected database execute in health test: ${sql}`);
  };
  db.query = async sql => {
    if (sql === 'SELECT 1') return [[{ 1: 1 }]];
    if (sql.includes('AS queued')) return [[{ queued: 3, processing: 1, failed: 2 }]];
    throw new Error(`Unexpected database query in health test: ${sql}`);
  };
  const server = adminApp().listen(0);
  try {
    await once(server, 'listening');
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/system-health`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.api, 'available');
    assert.equal(result.mysql, 'available');
    assert.deepEqual(result.queue, { queued: 3, processing: 1, failed: 2 });
    assert.equal(typeof result.worker.running, 'boolean');
    assert.ok(['configured', 'not_configured'].includes(result.notificationEmail));
  } finally {
    db.execute = originalExecute;
    db.query = originalQuery;
    server.close();
    await once(server, 'close');
  }
});

test('audit history combines append-only admin actions and event processing attempts', async () => {
  const originalExecute = db.execute;
  const originalQuery = db.query;
  let activityQuery;
  db.execute = async (sql, params = []) => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }]];
    }
    activityQuery = [sql, params];
    return [[{
      id: 'ATTEMPT-3', actor: 'Event worker', actor_role: 'SYSTEM',
      action: 'EVENT_PROCESSING_FAILED', related_id: 91
    }]];
  };
  db.query = async sql => {
    assert.match(sql, /FROM admin_audit_logs/);
    assert.match(sql, /FROM event_processing_attempts/);
    return [[{ total: 15 }]];
  };
  const server = adminApp().listen(0);
  try {
    await once(server, 'listening');
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/audit?page=2&pageSize=5`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.activities[0].id, 'ATTEMPT-3');
    assert.deepEqual(activityQuery[1], [5, 5]);
    assert.equal(result.pagination.totalPages, 3);
  } finally {
    db.execute = originalExecute;
    db.query = originalQuery;
    server.close();
    await once(server, 'close');
  }
});

test('Admin summary returns database-backed event, bed, delivery, and audit metrics', async () => {
  const originalExecute = db.execute;
  const originalQuery = db.query;
  db.execute = async sql => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }]];
    }
    throw new Error(`Unexpected database execute in summary test: ${sql}`);
  };
  db.query = async sql => {
    if (sql.includes('AS total_events')) return [[{
      total_events: 12, processed_events: 8, pending_events: 2,
      processing_events: 1, failed_events: 1, active_events: 3,
      resolved_events: 5, active_emergencies: 1, average_processing_ms: 750
    }]];
    if (sql.includes('GROUP BY event_type')) return [[{ event_type: 'GENERAL', count: 12 }]];
    if (sql.includes('FROM events ORDER BY created_at DESC')) return [[{
      id: 12, event_type: 'GENERAL', summary: 'Latest event',
      priority: 'NORMAL', status: 'OPEN', created_at: '2026-10-09 00:00:00'
    }]];
    if (sql.includes('AS available_beds')) return [[{ available_beds: 7, occupied_beds: 3 }]];
    if (sql.includes('AS attempted')) return [[{
      attempted: 10, delivered: 9, failed: 1, success_rate: 90
    }]];
    if (sql.includes('AS total_staff')) return [[{
      total_staff: 5, active_staff: 4, registered_patients: 9, active_doctor_accounts: 1
    }]];
    if (sql.includes('GROUP BY category')) return [[{
      category: 'Beds', quantity: 7, updated_at: '2026-10-09 00:00:00'
    }]];
    if (sql.includes('FROM ambulances GROUP BY status')) return [[{
      status: 'AVAILABLE', count: 2, updated_at: '2026-10-09 00:00:00'
    }]];
    if (sql.includes('FROM doctors d JOIN staff')) return [[{
      status: 'AVAILABLE', count: 1, updated_at: '2026-10-09 00:00:00'
    }]];
    if (sql.includes('FROM blood_inventory')) return [[{
      blood_group: 'O_POSITIVE', units_available: 0, updated_at: '2026-10-09 00:00:00'
    }]];
    if (sql.includes('FROM events e') && sql.includes('UNION ALL')) return [[{
      activity_type: 'EVENT_PROCESSED', reference: 'Event #12',
      details: 'GENERAL · NORMAL priority', created_at: '2026-10-09 00:00:00'
    }]];
    if (sql.includes('FROM admin_audit_logs')) return [[{
      id: 5, action: 'STAFF_CREATED', actor_staff_id: 1,
      actor_name: 'Admin', created_at: '2026-10-08 00:00:00'
    }]];
    throw new Error(`Unexpected summary query: ${sql}`);
  };
  const server = adminApp().listen(0);
  try {
    await once(server, 'listening');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/summary`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.counts.processed_events, 8);
    assert.equal(result.counts.failed_events, 1);
    assert.equal(result.counts.average_processing_ms, 750);
    assert.deepEqual(result.beds, { available_beds: 7, occupied_beds: 3 });
    assert.equal(result.notificationDelivery.success_rate, 90);
    assert.equal(result.recent[0].id, 12);
    assert.equal(result.recentActions[0].action, 'STAFF_CREATED');
    assert.equal(result.counts.total_staff, 5);
    assert.equal(result.counts.registered_patients, 9);
    assert.equal(result.resourceCategories[0].category, 'Beds');
    assert.equal(result.ambulanceStatuses[0].count, 2);
    assert.equal(result.doctorAvailability[0].status, 'AVAILABLE');
    assert.equal(result.bloodInventory[0].units_available, 0);
    assert.equal(result.recentActivity[0].activity_type, 'EVENT_PROCESSED');
  } finally {
    db.execute = originalExecute;
    db.query = originalQuery;
    server.close();
    await once(server, 'close');
  }
});
