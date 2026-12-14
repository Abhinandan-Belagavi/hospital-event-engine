/* One-off: apply the events(created_at, id) index to the QA database only. */
const path = require('path');
const { createRequire } = require('module');
const PROJECT = path.join(__dirname, '..', '..');
const projectRequire = createRequire(path.join(PROJECT, 'package.json'));
projectRequire('dotenv').config({ path: path.join(PROJECT, '.env') });
const mysql = require(projectRequire.resolve('mysql2/promise'));

(async () => {
  const database = process.env.DB_NAME || 'hospital_event_engine_qa';
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database
  });
  try {
    const [existing] = await connection.execute(
      `SELECT COUNT(*) AS index_count FROM information_schema.statistics
       WHERE table_schema = DATABASE() AND table_name = 'events' AND index_name = 'idx_events_created'`
    );
    if (existing[0].index_count === 0) {
      await connection.query('ALTER TABLE events ADD INDEX idx_events_created (created_at, id)');
      console.log(`Added idx_events_created to ${database}.`);
    } else {
      console.log(`idx_events_created already present in ${database}.`);
    }
    const [indexes] = await connection.query(
      `SELECT index_name, seq_in_index, column_name
       FROM information_schema.statistics
       WHERE table_schema = DATABASE() AND table_name = 'events'
       ORDER BY index_name, seq_in_index`
    );
    console.log(JSON.stringify(indexes));
  } finally {
    await connection.end();
  }
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
