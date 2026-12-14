/* Read-only EXPLAIN checks for the dashboard hot paths. */
const path = require('path');
const { createRequire } = require('module');
const PROJECT = path.join(__dirname, '..');
const projectRequire = createRequire(path.join(PROJECT, 'package.json'));
projectRequire('dotenv').config({ path: path.join(PROJECT, '.env') });
const mysql = require(projectRequire.resolve('mysql2/promise'));

const DATABASE = process.env.DB_NAME || 'hospital_event_engine_qa';

const QUERIES = {
  'admin events list (no filters)': `
    SELECT e.id, e.event_type, e.summary, e.priority, e.status, e.processing_status,
           e.patient_id, e.created_at, r.responsible_role,
           (SELECT MAX(COALESCE(a.completed_at, a.started_at))
            FROM event_processing_attempts a WHERE a.event_id = e.id) AS last_attempt_at
    FROM events e
    LEFT JOIN event_sla_rules r ON r.event_type = e.event_type AND r.enabled = 1
    ORDER BY e.created_at DESC, e.id DESC LIMIT 20`,
  'admin events list (processing status)': `
    SELECT e.id, e.created_at FROM events e
    LEFT JOIN event_sla_rules r ON r.event_type = e.event_type AND r.enabled = 1
    WHERE e.processing_status = 'PROCESSED'
    ORDER BY e.created_at DESC, e.id DESC LIMIT 20`,
  'role event queue (doctor)': `
    SELECT e.id, e.event_type, e.summary, e.priority, e.status, e.created_at
    FROM events e LEFT JOIN patients p ON p.id = e.patient_id
    WHERE e.event_type IN ('EMERGENCY','VITALS_ALERT','PATIENT_ADMITTED','APPOINTMENT_REQUEST',
      'RESOURCE_REQUEST','GENERAL')
    ORDER BY e.created_at DESC LIMIT 200`,
  'unread notifications': `
    SELECT id, title, message, created_at FROM notifications
    WHERE staff_id = 1 AND is_read = 0 ORDER BY created_at DESC LIMIT 8`,
  'SLA monitor candidates': `
    SELECT r.id AS rule_id, e.id AS event_id, a.id AS alert_id
    FROM events e JOIN event_sla_rules r ON r.event_type = e.event_type AND r.enabled = 1
    LEFT JOIN event_sla_alerts a ON a.event_id = e.id AND a.rule_id = r.id
    WHERE (a.id IS NULL AND UTC_TIMESTAMP(3) >= DATE_ADD(
             DATE_ADD(e.created_at, INTERVAL r.time_limit_minutes MINUTE),
             INTERVAL r.first_alert_delay_minutes MINUTE))
       OR (a.closed_at IS NULL AND a.next_alert_at <= UTC_TIMESTAMP(3))
    ORDER BY e.created_at, e.id LIMIT 100`,
  'open SLA alerts': `
    SELECT a.id FROM event_sla_alerts a
    LEFT JOIN event_sla_rules r ON r.id = a.rule_id
    JOIN events e ON e.id = a.event_id
    WHERE a.closed_at IS NULL LIMIT 500`,
  'event claim (worker)': `
    SELECT id FROM events
    WHERE status = 'PENDING' AND processing_status = 'PENDING'
    ORDER BY FIELD(priority, 'CRITICAL','URGENT','HIGH','NORMAL','LOW'), created_at, id
    LIMIT 1 FOR UPDATE SKIP LOCKED`,
  'admin summary counts': `
    SELECT COUNT(*) AS total_events,
      COALESCE(SUM(processing_status = 'PROCESSED'), 0) AS processed,
      COALESCE(SUM(processing_status = 'PENDING'), 0) AS pending,
      COALESCE(SUM(status = 'RESOLVED'), 0) AS resolved,
      (SELECT AVG(processing_duration_ms) FROM events
        WHERE processing_status = 'PROCESSED' AND processing_duration_ms IS NOT NULL) AS avg_ms
    FROM events`,
  'admin audit union': `
    SELECT CONCAT('e:', e.id) AS id, 'EVENT' AS actor_role, e.created_at, e.summary AS details
    FROM events e ORDER BY e.created_at DESC LIMIT 20`
};

(async () => {
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: DATABASE
  });
  try {
    await connection.query("SET time_zone = '+00:00'");
    console.log(`database: ${DATABASE}`);
    for (const [name, sql] of Object.entries(QUERIES)) {
      console.log(`\n== ${name} ==`);
      const [rows] = await connection.query(`EXPLAIN ${sql}`);
      console.table(rows.map(row => ({
        table: row.table,
        type: row.type,
        key: row.key,
        rows: row.rows,
        filtered: row.filtered,
        extra: row.Extra
      })));
    }
  } finally {
    await connection.end();
  }
})().catch(error => {
  console.error('EXPLAIN failed:', error.message);
  process.exit(1);
});
