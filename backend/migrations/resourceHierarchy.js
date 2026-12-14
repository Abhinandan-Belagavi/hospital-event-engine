async function hasColumn(connection, table, column) {
  const [rows] = await connection.execute(
    `SELECT COUNT(*) AS total FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
    [table, column]
  );
  return rows[0].total > 0;
}

async function hasIndex(connection, table, index) {
  const [rows] = await connection.execute(
    `SELECT COUNT(*) AS total FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?`,
    [table, index]
  );
  return rows[0].total > 0;
}

async function hasConstraint(connection, table, constraint) {
  const [rows] = await connection.execute(
    `SELECT COUNT(*) AS total FROM information_schema.table_constraints
     WHERE table_schema = DATABASE() AND table_name = ? AND constraint_name = ?`,
    [table, constraint]
  );
  return rows[0].total > 0;
}

async function uniqueIndexesForColumn(connection, table, column) {
  const [rows] = await connection.execute(
    `SELECT index_name AS index_name,
            GROUP_CONCAT(column_name ORDER BY seq_in_index) AS columns
     FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = ? AND non_unique = 0
     GROUP BY index_name`,
    [table]
  );
  return rows
    .filter(row => row.columns === column)
    .map(row => row.index_name)
    .filter(name => /^[A-Za-z0-9_]+$/.test(name));
}

// Adds the ward/room hierarchy without touching existing bed, patient, or
// assignment rows. Existing free-text ward and room values are backfilled into
// the new tables so every current bed keeps a stable parent.
async function ensureResourceHierarchy(connection) {
  await connection.query(
    `CREATE TABLE IF NOT EXISTS wards (
       id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
       name VARCHAR(120) NOT NULL,
       ward_type VARCHAR(60) NOT NULL DEFAULT 'GENERAL',
       description VARCHAR(255) NULL,
       status ENUM('ACTIVE', 'INACTIVE') NOT NULL DEFAULT 'ACTIVE',
       created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
       UNIQUE KEY uq_ward_name (name),
       INDEX idx_ward_status (status)
     ) ENGINE=InnoDB`
  );
  await connection.query(
    `CREATE TABLE IF NOT EXISTS rooms (
       id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
       ward_id BIGINT UNSIGNED NOT NULL,
       room_number VARCHAR(50) NOT NULL,
       room_type VARCHAR(60) NOT NULL DEFAULT 'GENERAL',
       description VARCHAR(255) NULL,
       status ENUM('ACTIVE', 'INACTIVE') NOT NULL DEFAULT 'ACTIVE',
       created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
       UNIQUE KEY uq_room_ward_number (ward_id, room_number),
       INDEX idx_room_ward_status (ward_id, status),
       CONSTRAINT fk_room_ward FOREIGN KEY (ward_id) REFERENCES wards(id) ON DELETE RESTRICT
     ) ENGINE=InnoDB`
  );

  for (const [column, definition] of [
    ['ward_id', 'BIGINT UNSIGNED NULL AFTER room_number'],
    ['room_id', 'BIGINT UNSIGNED NULL AFTER ward_id']
  ]) {
    if (!await hasColumn(connection, 'beds', column)) {
      await connection.query(`ALTER TABLE beds ADD COLUMN ${column} ${definition}`);
    }
  }
  if (!await hasIndex(connection, 'beds', 'idx_bed_ward_id')) {
    await connection.query('ALTER TABLE beds ADD INDEX idx_bed_ward_id (ward_id, room_id)');
  }

  // Sources can have different collations in an existing database, so each
  // backfill statement normalizes its text explicitly instead of UNIONing them.
  await connection.query(
    `INSERT IGNORE INTO wards (name, ward_type, status)
     SELECT DISTINCT TRIM(ward) COLLATE utf8mb4_unicode_ci, 'GENERAL', 'ACTIVE'
     FROM beds WHERE ward IS NOT NULL AND TRIM(ward) <> ''`
  );
  await connection.query(
    `INSERT IGNORE INTO wards (name, ward_type, status)
     SELECT DISTINCT TRIM(ward) COLLATE utf8mb4_unicode_ci, 'GENERAL', 'ACTIVE'
     FROM nurse_assignments WHERE ward IS NOT NULL AND TRIM(ward) <> ''`
  );
  await connection.query(
    `INSERT IGNORE INTO wards (name, ward_type, status)
     SELECT DISTINCT TRIM(ward_name) COLLATE utf8mb4_unicode_ci, 'GENERAL', 'ACTIVE'
     FROM patients WHERE ward_name IS NOT NULL AND TRIM(ward_name) <> ''`
  );
  await connection.query(
    `INSERT IGNORE INTO rooms (ward_id, room_number, room_type, status)
     SELECT w.id, TRIM(b.room_number) COLLATE utf8mb4_unicode_ci, 'GENERAL', 'ACTIVE'
     FROM beds b
     JOIN wards w ON w.name = TRIM(b.ward) COLLATE utf8mb4_unicode_ci
     WHERE b.room_number IS NOT NULL AND TRIM(b.room_number) <> ''`
  );
  await connection.query(
    `INSERT IGNORE INTO rooms (ward_id, room_number, room_type, status)
     SELECT w.id, TRIM(na.room_number) COLLATE utf8mb4_unicode_ci, 'GENERAL', 'ACTIVE'
     FROM nurse_assignments na
     JOIN wards w ON w.name = TRIM(na.ward) COLLATE utf8mb4_unicode_ci
     WHERE na.room_number IS NOT NULL AND TRIM(na.room_number) <> ''`
  );

  await connection.query(
    `UPDATE beds b JOIN wards w ON w.name = TRIM(b.ward) COLLATE utf8mb4_unicode_ci
     SET b.ward_id = w.id
     WHERE b.ward_id IS NULL AND b.ward IS NOT NULL AND TRIM(b.ward) <> ''`
  );
  await connection.query(
    `UPDATE beds b JOIN rooms r
       ON r.ward_id = b.ward_id
      AND r.room_number = TRIM(b.room_number) COLLATE utf8mb4_unicode_ci
     SET b.room_id = r.id
     WHERE b.room_id IS NULL AND b.ward_id IS NOT NULL
       AND b.room_number IS NOT NULL AND TRIM(b.room_number) <> ''`
  );

  if (!await hasConstraint(connection, 'beds', 'fk_bed_ward')) {
    await connection.query(
      'ALTER TABLE beds ADD CONSTRAINT fk_bed_ward FOREIGN KEY (ward_id) REFERENCES wards(id) ON DELETE RESTRICT'
    );
  }
  if (!await hasConstraint(connection, 'beds', 'fk_bed_room')) {
    await connection.query(
      'ALTER TABLE beds ADD CONSTRAINT fk_bed_room FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE RESTRICT'
    );
  }

  // Room capacity is an explicit target so beds are generated rather than
  // inferred from existing rows. Existing rooms start at their current count.
  if (!await hasColumn(connection, 'rooms', 'bed_capacity')) {
    await connection.query(
      'ALTER TABLE rooms ADD COLUMN bed_capacity INT UNSIGNED NOT NULL DEFAULT 0 AFTER description'
    );
    await connection.query(
      `UPDATE rooms r
       SET r.bed_capacity = (SELECT COUNT(*) FROM beds b WHERE b.room_id = r.id)`
    );
  }

  // Bed labels are only unique inside a room. Remove the legacy global unique
  // index and replace it with a composite room-scoped key.
  for (const indexName of await uniqueIndexesForColumn(connection, 'beds', 'bed_number')) {
    await connection.query(`ALTER TABLE beds DROP INDEX \`${indexName}\``);
  }
  if (!await hasIndex(connection, 'beds', 'uq_room_bed_number')) {
    await connection.query(
      'ALTER TABLE beds ADD UNIQUE KEY uq_room_bed_number (room_id, bed_number)'
    );
  }
}

module.exports = { ensureResourceHierarchy };
