require('dotenv').config();

const express = require('express');
const path = require('path');
const db = require('./config/db');
const { getJwtSecret } = require('./middleware/auth');
const { startEventWorker } = require('./workers/eventWorker');
const { recoverInterruptedProcessing } = require('./services/eventService');
const { recoverInterruptedReminders } = require('./services/appointmentService');

const app = express();
const port = Number(process.env.PORT || 3000);
getJwtSecret();

app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));
app.use((req, res, next) => {
  if (!req.body) req.body = {};
  next();
});

// Lightweight request timing: exposes duration to the browser (Server-Timing)
// and logs only slow requests. Paths only - never query strings, bodies, tokens
// or patient data. Long-lived SSE streams are excluded because they never end.
const slowRequestLogMs = Number(process.env.SLOW_REQUEST_LOG_MS || 500);
app.use((req, res, next) => {
  if (req.path.startsWith('/api/live/')) return next();
  const startedAt = process.hrtime.bigint();
  const writeHead = res.writeHead;
  res.writeHead = function timedWriteHead(...args) {
    if (!res.headersSent) {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      res.setHeader('Server-Timing', `app;dur=${durationMs.toFixed(1)}`);
      if (durationMs >= slowRequestLogMs) {
        console.warn(`[slow-request] ${req.method} ${req.path} ${res.statusCode} ${Math.round(durationMs)}ms`);
      }
    }
    return writeHead.apply(this, args);
  };
  next();
});

app.use('/api/auth', require('./routes/auth'));
app.use('/api/live', require('./routes/live'));
app.use('/api/admin', require('./routes/admin'));
if (process.env.NODE_ENV === 'development') {
  app.use('/api', require('./routes/testEmail'));
}
app.use('/api/doctor', require('./routes/doctor'));
app.use('/api/nurse', require('./routes/nurse'));
app.use('/api/emergency', require('./routes/emergency'));
app.use('/api/receptionist', require('./routes/receptionist'));
app.use('/api/events', require('./routes/events'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/resources', require('./routes/resources'));
app.use('/api/patient', require('./routes/patient'));
app.use('/api/blood-bank', require('./routes/bloodBank'));

app.use('/api', (req, res) => res.status(404).json({
  error: `API endpoint not found: ${req.method} ${req.originalUrl}`,
  method: req.method,
  path: req.originalUrl
}));
app.use(express.static(path.join(__dirname, '..', 'frontend')));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof SyntaxError && error.status === 400 && Object.hasOwn(error, 'body')) {
    return res.status(400).json({ error: 'Request body must contain valid JSON.' });
  }
  console.error('Request failed:', error);
  if (error.code === 'ER_DUP_ENTRY') {
    return res.status(409).json({ error: 'A record with those details already exists.' });
  }
  res.status(500).json({ error: 'An unexpected server error occurred.' });
});

function listenForConnections() {
  return new Promise((resolve, reject) => {
    const server = app.listen(port);
    server.once('listening', () => resolve(server));
    server.once('error', error => {
      error.port = port;
      reject(error);
    });
  });
}

let shuttingDown = false;
function registerShutdownHandlers(server) {
  const stop = signal => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received; stopping Hospital Event Engine.`);
    server.close(() => {
      db.end().then(() => process.exit(0), () => process.exit(0));
    });
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));
}

function isConnectionRefused(error) {
  if (!error) return false;
  if (error.code === 'ECONNREFUSED') return true;
  return Array.isArray(error.errors) && error.errors.some(isConnectionRefused);
}

async function start() {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    const error = new Error(`PORT must be an integer between 1 and 65535 (received "${process.env.PORT}").`);
    error.code = 'INVALID_PORT';
    throw error;
  }

  // Claim the port before touching the database: a second copy of the server
  // must fail here, not run restart recovery against events the live instance
  // may be processing at this moment.
  const server = await listenForConnections();
  try {
    await db.query('SELECT 1');
    const [tables] = await db.query('SHOW TABLES');
    const tableNames = new Set(tables.map(table => Object.values(table)[0]));
    const requiredTables = [
      'staff', 'patients', 'events', 'patient_category_history',
      'notifications', 'patient_notifications',
      'blood_tests', 'resources', 'password_reset_otps',
      'event_processing_attempts', 'admin_audit_logs', 'ambulances', 'beds',
      'bed_assignments', 'bed_status_history', 'consultations', 'appointments',
      'appointment_reminders',
      'blood_inventory', 'doctors', 'event_sla_rules', 'event_sla_alerts',
      'event_sla_alert_history',
      'blood_requests', 'blood_request_status_history', 'blood_inventory_units',
      'blood_inventory_transactions'
    ];
    const missingTables = requiredTables.filter(table => !tableNames.has(table));
    if (missingTables.length) {
      throw new Error(`Database schema is incomplete (missing: ${missingTables.join(', ')}). Run "npm run setup" and "npm run seed".`);
    }
    await recoverInterruptedProcessing();
    await recoverInterruptedReminders();
  } catch (error) {
    await new Promise(resolve => server.close(resolve));
    throw error;
  }

  startEventWorker();
  console.log(`Hospital Event Engine listening at http://localhost:${port}`);
  registerShutdownHandlers(server);
}

start().catch(async error => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Hospital Event Engine could not start: port ${error.port} is already in use.`);
    console.error('Another copy of this server, or a different application, already owns that port.');
    console.error('Identify the owning process in Windows PowerShell:');
    console.error(`  Get-NetTCPConnection -LocalPort ${error.port} -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess`);
    console.error('  Get-CimInstance Win32_Process -Filter "ProcessId=<OwningProcess>" | Select-Object ProcessId,CommandLine');
    console.error('If it is an older instance of this project, stop only that process and start again:');
    console.error('  Stop-Process -Id <OwningProcess>');
    console.error(`Port ${error.port} stays as configured; change PORT in .env only if a different port is genuinely required.`);
  } else if (error.code === 'EACCES') {
    console.error(`Hospital Event Engine could not start: permission denied while binding port ${error.port}.`);
    console.error('Use a port above 1024 via PORT in .env, or start the server with sufficient privileges.');
  } else if (error.code === 'INVALID_PORT') {
    console.error(error.message);
  } else if (isConnectionRefused(error)) {
    const dbHost = process.env.DB_HOST || '127.0.0.1';
    const dbPort = Number(process.env.DB_PORT || 3306);
    console.error(`Hospital Event Engine could not connect to MySQL at ${dbHost}:${dbPort}.`);
    console.error('Confirm the configured MySQL service is running and listening on that endpoint.');
    console.error('Database connection error:', error);
  } else {
    console.error('Server startup failed:', error);
  }
  try {
    await db.end();
  } catch {
    // The pool may not have opened a connection yet; nothing to release.
  }
  process.exit(1);
});