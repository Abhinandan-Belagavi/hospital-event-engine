/*
 * Repeatable HTTP + DB performance benchmark for the Hospital Event Engine.
 * Read/write activity is limited to disposable QA data created by this script.
 * Usage: PERF_BASE_URL=http://127.0.0.1:3312 DB_NAME=hospital_event_engine_qa \
 *        PERF_TAG=baseline node scripts/perf-bench.js
 */
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const PROJECT = path.join(__dirname, '..');
const projectRequire = createRequire(path.join(PROJECT, 'package.json'));
projectRequire('dotenv').config({ path: path.join(PROJECT, '.env') });
const mysql = require(projectRequire.resolve('mysql2/promise'));

const BASE = process.env.PERF_BASE_URL || 'http://127.0.0.1:3312';
const ROUNDS = Number(process.env.PERF_ROUNDS || 7);
const WARMUP = Number(process.env.PERF_WARMUP || 2);
const DB_NAME = process.env.DB_NAME || 'hospital_event_engine_qa';
const TAG = process.env.PERF_TAG || 'run';
const OUT_DIR = path.join(__dirname, '.perf-run');

const DB = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: DB_NAME,
  connectionLimit: 2,
  dateStrings: true,
  timezone: 'Z'
});
DB.pool.on('connection', connection => {
  connection.query("SET time_zone = '+00:00'");
});

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[index].toFixed(1));
}

function stats(values) {
  const clean = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  if (!clean.length) return null;
  const mean = clean.reduce((sum, value) => sum + value, 0) / clean.length;
  return {
    n: clean.length,
    mean: Number(mean.toFixed(1)),
    p50: percentile(clean, 50),
    p95: percentile(clean, 95),
    min: Number(clean[0].toFixed(1)),
    max: Number(clean[clean.length - 1].toFixed(1))
  };
}

function serverTimingMs(header) {
  if (!header) return null;
  const match = /app;dur=([\d.]+)/.exec(header);
  return match ? Number(match[1]) : null;
}

async function request(pathname, { method = 'GET', token, body, timeoutMs = 30000 } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const startedAt = performance.now();
  try {
    const response = await fetch(BASE + pathname, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    await response.arrayBuffer();
    return {
      status: response.status,
      ok: response.ok,
      ms: performance.now() - startedAt,
      serverMs: serverTimingMs(response.headers.get('server-timing'))
    };
  } catch (error) {
    return {
      status: 0,
      ok: false,
      ms: performance.now() - startedAt,
      serverMs: null,
      error: error.name === 'TimeoutError' ? 'timeout' : error.message
    };
  }
}

async function login(kind, payload) {
  const startedAt = performance.now();
  const response = await fetch(`${BASE}/api/auth/${kind}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Login failed for ${payload.email || payload.patientId}: ${data.error || response.status}`);
  return { token: data.token, ms: performance.now() - startedAt, user: data.user };
}

function lastNDates(days) {
  const end = new Date();
  const start = new Date(end.getTime() - (days - 1) * 86400000);
  const iso = date => date.toISOString().slice(0, 10);
  const previousEnd = new Date(start.getTime() - 86400000);
  const previousStart = new Date(previousEnd.getTime() - (days - 1) * 86400000);
  return {
    startDate: iso(start), endDate: iso(end),
    previousStartDate: iso(previousStart), previousEndDate: iso(previousEnd),
    interval: 'day'
  };
}

function analyticsQuery() {
  const range = lastNDates(7);
  const params = new URLSearchParams(range);
  return `/api/admin/analytics?${params}`;
}

const BUNDLES = {
  admin: token => [
    '/api/auth/staff/me', '/api/admin/summary',
    '/api/admin/events?page=1&pageSize=20',
    '/api/admin/events?status=FAILED&page=1&pageSize=20',
    '/api/admin/staff?page=1&pageSize=20',
    '/api/resources', '/api/resources/beds',
    '/api/notifications?unread=true',
    '/api/admin/notifications?page=1&pageSize=20',
    '/api/admin/audit?page=1&pageSize=20',
    '/api/admin/system-health', analyticsQuery(),
    '/api/admin/sla-rules',
    '/api/blood-bank/inventory/summary', '/api/blood-bank/requests'
  ].map(pathname => ({ pathname, token })),
  doctor: token => [
    '/api/auth/staff/me', '/api/doctor/events', '/api/notifications?unread=true',
    '/api/doctor/patients', '/api/doctor/blood-tests', '/api/doctor/appointments',
    '/api/doctor/blood-requests', '/api/doctor/blood-inventory/availability'
  ].map(pathname => ({ pathname, token })),
  nurse: token => [
    '/api/auth/staff/me', '/api/nurse/events', '/api/notifications?unread=true',
    '/api/resources', '/api/nurse/beds', '/api/nurse/patients-awaiting-bed',
    '/api/nurse/patients', '/api/nurse/blood-tests', '/api/nurse/blood-requests',
    '/api/nurse/blood-inventory/availability'
  ].map(pathname => ({ pathname, token })),
  receptionist: token => [
    '/api/auth/staff/me', '/api/receptionist/events', '/api/notifications?unread=true',
    '/api/resources', '/api/receptionist/overview', '/api/receptionist/emergency-patients',
    '/api/receptionist/patients', '/api/receptionist/doctors', '/api/receptionist/beds',
    '/api/receptionist/appointments'
  ].map(pathname => ({ pathname, token })),
  emergency: token => [
    '/api/auth/staff/me', '/api/emergency/events', '/api/notifications?unread=true',
    '/api/resources', '/api/emergency/doctors'
  ].map(pathname => ({ pathname, token })),
  bloodbank: token => [
    '/api/auth/staff/me', '/api/blood-bank/events', '/api/notifications?unread=true',
    '/api/blood-bank/overview', '/api/blood-bank/requests', '/api/blood-bank/inventory/summary',
    '/api/blood-bank/inventory'
  ].map(pathname => ({ pathname, token })),
  patient: token => [
    '/api/auth/patient/me', '/api/patient/events', '/api/patient/workflow',
    '/api/patient/notifications', '/api/patient/profile', '/api/patient/appointments'
  ].map(pathname => ({ pathname, token }))
};

async function runBundle(requests) {
  const startedAt = performance.now();
  const results = await Promise.all(requests.map(item => request(item.pathname, { token: item.token })));
  return {
    wallMs: performance.now() - startedAt,
    requests: requests.map((item, index) => ({ pathname: item.pathname, ...results[index] }))
  };
}

async function drainQueue() {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const [[pendingEvents]] = await DB.query(
      "SELECT COUNT(*) AS c FROM events WHERE processing_status IN ('PENDING','PROCESSING')"
    );
    const [[pendingEmail]] = await DB.query(
      "SELECT COUNT(*) AS c FROM notifications WHERE email_status IN ('PENDING','NOT_ATTEMPTED')"
    );
    if (!pendingEvents.c && !pendingEmail.c) {
      await new Promise(resolve => setTimeout(resolve, 300));
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return false;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const result = {
    tag: TAG,
    measuredAt: new Date().toISOString(),
    base: BASE,
    database: DB_NAME,
    rounds: ROUNDS,
    logins: {},
    bundles: {},
    concurrency: {},
    operations: {},
    databaseSnapshot: {}
  };

  const staffAccounts = {
    admin: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD },
    doctor: { email: 'doctor@hospital.local', password: 'DoctorPass123!' },
    nurse: { email: 'nurse@hospital.local', password: 'NursePass123!' },
    receptionist: { email: 'reception@hospital.local', password: 'ReceptionPass123!' },
    emergency: { email: 'emergency@hospital.local', password: 'EmergencyPass123!' },
    bloodbank: { email: 'bloodbank@hospital.local', password: 'BloodPass123!' }
  };
  const tokens = {};
  for (const [role, credentials] of Object.entries(staffAccounts)) {
    const session = await login('staff', credentials);
    tokens[role] = session.token;
    result.logins[role] = { ms: Number(session.ms.toFixed(1)), role: session.user.role };
  }
  const patientSession = await login('patient', {
    patientId: 'PAT-1001',
    password: 'PatientPass123!'
  });
  tokens.patient = patientSession.token;
  result.logins.patient = { ms: Number(patientSession.ms.toFixed(1)), role: 'PATIENT' };

  // Warm-up: JIT, MySQL buffer pool and TCP connections.
  for (let index = 0; index < WARMUP; index += 1) {
    for (const role of Object.keys(BUNDLES)) await runBundle(BUNDLES[role](tokens[role]));
  }

  // Dashboard bundle rounds (concurrent requests, exactly like the frontend).
  for (const role of Object.keys(BUNDLES)) {
    const walls = [];
    const perPath = {};
    const failedRequests = [];
    let errors = 0;
    for (let round = 0; round < ROUNDS; round += 1) {
      const bundle = await runBundle(BUNDLES[role](tokens[role]));
      walls.push(bundle.wallMs);
      for (const item of bundle.requests) {
        (perPath[item.pathname] ||= []).push(item.ms);
        if (!item.ok) {
          errors += 1;
          failedRequests.push({
            pathname: item.pathname, status: item.status, error: item.error
          });
        }
      }
    }
    result.bundles[role] = {
      requestCount: BUNDLES[role](tokens[role]).length,
      wall: stats(walls),
      errors,
      failedRequests,
      requests: Object.fromEntries(
        Object.entries(perPath).map(([pathname, values]) => [pathname, stats(values)])
      )
    };
  }

  // Concurrency: all seven portals loading at once, then five admin tabs.
  const concurrencyRound = async roles => {
    const startedAt = performance.now();
    const bundles = await Promise.all(roles.map(role => runBundle(BUNDLES[role](tokens[role]))));
    return {
      wallMs: performance.now() - startedAt,
      errors: bundles.flatMap(bundle => bundle.requests).filter(item => !item.ok).length,
      requestMax: Math.max(...bundles.flatMap(bundle => bundle.requests.map(item => item.ms)))
    };
  };
  const allPortalWalls = [];
  const adminFiveWalls = [];
  for (let round = 0; round < 3; round += 1) {
    allPortalWalls.push(await concurrencyRound(Object.keys(BUNDLES)));
    adminFiveWalls.push(await concurrencyRound(Array(5).fill('admin')));
  }
  result.concurrency = {
    allPortals: {
      wall: stats(allPortalWalls.map(entry => entry.wallMs)),
      errors: allPortalWalls.reduce((sum, entry) => sum + entry.errors, 0),
      slowestRequest: stats(allPortalWalls.map(entry => entry.requestMax))
    },
    fiveAdminTabs: {
      wall: stats(adminFiveWalls.map(entry => entry.wallMs)),
      errors: adminFiveWalls.reduce((sum, entry) => sum + entry.errors, 0),
      slowestRequest: stats(adminFiveWalls.map(entry => entry.requestMax))
    }
  };

  // Server-side filters/search used by the dashboards.
  const searchWalls = [];
  const searchPaths = [
    '/api/admin/staff?search=doctor&page=1&pageSize=20',
    '/api/admin/staff?role=NURSE&page=1&pageSize=20',
    '/api/admin/events?eventType=EMERGENCY_REGISTERED&page=1&pageSize=20',
    '/api/admin/audit?page=1&pageSize=20'
  ];
  const searchPerPath = {};
  for (let round = 0; round < ROUNDS; round += 1) {
    const bundle = await runBundle(searchPaths.map(pathname => ({ pathname, token: tokens.admin })));
    searchWalls.push(bundle.wallMs);
    for (const item of bundle.requests) (searchPerPath[item.pathname] ||= []).push(item.ms);
  }
  result.operations.search = {
    wall: stats(searchWalls),
    requests: Object.fromEntries(
      Object.entries(searchPerPath).map(([pathname, values]) => [pathname, stats(values)])
    )
  };

  // Reception registration (bcrypt + transaction + queued credential email).
  const registrations = [];
  for (let index = 0; index < 3; index += 1) {
    const stamp = `${Date.now()}-${index}`;
    const response = await request('/api/receptionist/patients', {
      method: 'POST', token: tokens.receptionist,
      body: {
        name: `Perf Patient ${stamp}`, email: `perf.patient.${stamp}@qa.local`,
        mobileNumber: '9876543210', address: 'QA performance address',
        dateOfBirth: '1990-01-01', gender: 'MALE', bloodGroup: 'O_POSITIVE',
        emergencyContact: '', emergency: false
      }
    });
    registrations.push(response);
  }
  result.operations.registration = {
    attempts: registrations.map(item => ({ status: item.status, ms: Number(item.ms.toFixed(1)) })),
    stats: stats(registrations.map(item => item.ms)),
    failures: registrations.filter(item => !item.ok).length
  };
  await drainQueue();

  // Admin staff creation (bcrypt + awaited SMTP credentials email today).
  const staffCreations = [];
  for (let index = 0; index < 2; index += 1) {
    const stamp = `${Date.now()}-${index}`;
    const response = await request('/api/admin/staff', {
      method: 'POST', token: tokens.admin,
      body: { name: `Perf Nurse ${stamp}`, email: `perf.staff.${stamp}@qa.local`, role: 'NURSE' }
    });
    staffCreations.push(response);
  }
  result.operations.staffCreation = {
    attempts: staffCreations.map(item => ({ status: item.status, ms: Number(item.ms.toFixed(1)) })),
    stats: stats(staffCreations.map(item => item.ms)),
    failures: staffCreations.filter(item => !item.ok).length
  };

  // Event pipeline: one 5-recipient event followed immediately by one 1-recipient
  // event. The second event shows whether the single worker is blocked by email.
  const eventA = await request('/api/events', {
    method: 'POST', token: tokens.receptionist,
    body: {
      eventType: 'PATIENT_ADMITTED', priority: 'URGENT',
      summary: `Perf pipeline burst A ${Date.now()}`
    }
  });
  const eventB = await request('/api/events', {
    method: 'POST', token: tokens.receptionist,
    body: { eventType: 'GENERAL', priority: 'NORMAL', summary: `Perf pipeline burst B ${Date.now()}` }
  });
  result.operations.eventPipeline = {
    createA: { status: eventA.status, ms: Number(eventA.ms.toFixed(1)) },
    createB: { status: eventB.status, ms: Number(eventB.ms.toFixed(1)) }
  };
  const ids = [];
  const created = await DB.query(
    "SELECT id FROM events WHERE summary LIKE 'Perf pipeline burst%' ORDER BY id DESC LIMIT 2"
  );
  for (const row of created[0]) ids.push(row.id);
  if (ids.length === 2) {
    const deadline = Date.now() + 60000;
    let processed = 0;
    while (Date.now() < deadline) {
      const [[row]] = await DB.query(
        `SELECT SUM(processing_status IN ('PROCESSED','FAILED')) AS done FROM events WHERE id IN (?,?)`,
        ids
      );
      processed = Number(row.done || 0);
      if (processed === 2) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const [eventRows] = await DB.query(
      `SELECT id, processing_status, processing_duration_ms,
          TIMESTAMPDIFF(MICROSECOND, created_at, processing_completed_at) DIV 1000 AS created_to_processed_ms
       FROM events WHERE id IN (?, ?) ORDER BY id`,
      ids
    );
    const firstEventRow = eventRows[0];
    const secondEventRow = eventRows[1];
    // Notification email is queued and delivered after the event finishes
    // processing, so wait for terminal delivery before measuring delay. The
    // processing numbers above were captured before this wait.
    const deliveryDeadline = Date.now() + 90000;
    while (Date.now() < deliveryDeadline) {
      const [[mail]] = await DB.query(
        `SELECT SUM(email_status IN ('PENDING','NOT_ATTEMPTED')) AS pending
         FROM notifications WHERE event_id = ?`,
        [firstEventRow.id]
      );
      if (!Number(mail.pending || 0)) break;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    const [notificationRows] = await DB.query(
      `SELECT n.id, n.email_status,
          TIMESTAMPDIFF(MICROSECOND, e.created_at, n.email_delivered_at) DIV 1000 AS event_to_delivered_ms,
          TIMESTAMPDIFF(MICROSECOND, n.created_at, n.email_delivered_at) DIV 1000 AS queued_to_delivered_ms
       FROM notifications n JOIN events e ON e.id = n.event_id
       WHERE n.event_id = ? ORDER BY n.id`,
      [firstEventRow.id]
    );
    const [[counts]] = await DB.query(
      `SELECT COUNT(*) AS total,
          SUM(email_status = 'SENT') AS sent, SUM(email_status = 'FAILED') AS failed,
          SUM(email_status IN ('PENDING','NOT_ATTEMPTED')) AS pending
       FROM notifications WHERE event_id = ?`,
      [firstEventRow.id]
    );
    const firstDelivered = notificationRows
      .map(row => row.event_to_delivered_ms).filter(value => value !== null);
    result.operations.eventPipeline = {
      ...result.operations.eventPipeline,
      firstEvent: {
        id: firstEventRow.id,
        status: firstEventRow.processing_status,
        processingMs: firstEventRow.processing_duration_ms,
        createdToProcessedMs: firstEventRow.created_to_processed_ms
      },
      secondEvent: {
        id: secondEventRow.id,
        status: secondEventRow.processing_status,
        processingMs: secondEventRow.processing_duration_ms,
        createdToProcessedMs: secondEventRow.created_to_processed_ms
      },
      notifications: {
        ...counts,
        firstDeliveredAfterEventMs: firstDelivered.length ? Math.min(...firstDelivered) : null,
        lastDeliveredAfterEventMs: firstDelivered.length ? Math.max(...firstDelivered) : null
      }
    };
  }

  await drainQueue();
  const [tableCounts] = await DB.query(
    `SELECT (SELECT COUNT(*) FROM events) AS events,
        (SELECT COUNT(*) FROM notifications) AS notifications,
        (SELECT COUNT(*) FROM patients) AS patients,
        (SELECT COUNT(*) FROM staff) AS staff,
        (SELECT COUNT(*) FROM admin_audit_logs) AS audit_logs`
  );
  result.databaseSnapshot = tableCounts[0];

  const outputPath = path.join(OUT_DIR, `bench-${TAG}.json`);
  fs.writeFileSync(outputPath, JSON.stringify(result, null, 2));
  console.log(`\nWrote ${outputPath}`);
  printSummary(result);
  await DB.end();
}

function line(label, value) {
  console.log(`${label.padEnd(34)} ${value}`);
}

function printSummary(result) {
  console.log(`\n=== ${result.tag} @ ${result.measuredAt} (${result.base}, ${result.database}) ===`);
  for (const [role, bundle] of Object.entries(result.bundles)) {
    line(`${role} bundle (${bundle.requestCount} req)`, JSON.stringify(bundle.wall));
  }
  console.log('\nSlowest admin endpoints (p95):');
  Object.entries(result.bundles.admin.requests)
    .sort((a, b) => b[1].p95 - a[1].p95).slice(0, 8)
    .forEach(([pathname, value]) => line(pathname.slice(0, 33), `p95=${value.p95}ms mean=${value.mean}ms`));
  for (const [name, value] of Object.entries(result.concurrency)) {
    line(`concurrency ${name}`, `${JSON.stringify(value.wall)} errors=${value.errors}`);
  }
  for (const [name, value] of Object.entries(result.operations)) {
    line(`op ${name}`, JSON.stringify(value, null, 0).slice(0, 300));
  }
  line('db snapshot', JSON.stringify(result.databaseSnapshot));
}

main().catch(async error => {
  console.error('Benchmark failed:', error);
  try { await DB.end(); } catch {}
  process.exitCode = 1;
});
