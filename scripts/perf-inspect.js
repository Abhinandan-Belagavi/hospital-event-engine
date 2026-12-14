/* Read-only database performance inspection. Never writes. */
const path = require('path');
const { createRequire } = require('module');
const PROJECT = path.join(__dirname, '..');
const projectRequire = createRequire(path.join(PROJECT, 'package.json'));
projectRequire('dotenv').config({ path: path.join(PROJECT, '.env') });
const mysql = require(projectRequire.resolve('mysql2/promise'));

const DATABASE = process.env.DB_NAME || 'hospital_event_engine';

(async () => {
  const pool = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: DATABASE,
    connectTimeout: 5000,
    connectionLimit: 2,
    dateStrings: true
  });
  const q = async (sql, params = []) => (await pool.query(sql, params))[0];

  console.log(`database: ${DATABASE}`);
  const [[version]] = await pool.query('SELECT VERSION() AS version');
  console.log('mysql:', version.version);

  console.log('\n== table sizes (top 20 by rows) ==');
  console.table(await q(
    `SELECT TABLE_NAME AS table_name, TABLE_ROWS AS approx_rows,
            ROUND(DATA_LENGTH / 1024 / 1024, 2) AS data_mb, ROUND(INDEX_LENGTH / 1024 / 1024, 2) AS index_mb
     FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_ROWS DESC LIMIT 20`, [DATABASE]));

  console.log('\n== indexes on hot tables ==');
  console.table(await q(
    `SELECT TABLE_NAME AS table_name, INDEX_NAME AS index_name, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS columns
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN
       ('events','notifications','patient_notifications','appointment_reminders','appointments',
        'blood_inventory_units','blood_requests','event_sla_alerts','patients','admin_audit_logs')
     GROUP BY TABLE_NAME, INDEX_NAME ORDER BY TABLE_NAME, INDEX_NAME`, [DATABASE]));

  console.log('\n== event state distribution ==');
  console.table(await q(
    `SELECT status, processing_status, COUNT(*) AS total FROM events GROUP BY status, processing_status`));

  console.log('\n== slowest statement digests (performance_schema) ==');
  try {
    console.table(await q(
      `SELECT LEFT(DIGEST_TEXT, 110) AS statement_text, COUNT_STAR AS calls,
              ROUND(SUM_TIMER_WAIT / 1000000000, 2) AS total_ms,
              ROUND(AVG_TIMER_WAIT / 1000000, 2) AS avg_ms,
              ROUND(MAX_TIMER_WAIT / 1000000, 2) AS max_ms
       FROM performance_schema.events_statements_summary_by_digest
       WHERE SCHEMA_NAME = ? AND DIGEST_TEXT IS NOT NULL
       ORDER BY SUM_TIMER_WAIT DESC LIMIT 15`, [DATABASE]));
  } catch (error) {
    console.log('performance_schema unavailable:', error.code || error.message);
  }

  await pool.end();
})().catch(error => {
  console.error('ERR', error.code, error.message);
  process.exit(1);
});
