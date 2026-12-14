const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'hospital_event_engine',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  timezone: 'Z',
  dateStrings: true
});

pool.on('connection', connection => {
  connection.query("SET time_zone = '+00:00'", error => {
    if (error) {
      console.error('Failed to set the database session time zone to UTC:', error.message);
      connection.destroy();
    }
  });
});

module.exports = pool;