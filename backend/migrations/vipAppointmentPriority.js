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

async function appendEnumValues(connection, table, column, additions) {
  const [rows] = await connection.execute(
    `SELECT column_type, is_nullable, column_default, column_comment,
            character_set_name, collation_name
     FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
    [table, column]
  );
  if (!rows.length) throw new Error(`Cannot migrate ${table}.${column}: column was not found.`);
  const values = [...rows[0].column_type.matchAll(/'([A-Z0-9_]+)'/g)].map(match => match[1]);
  const updatedValues = [...new Set([...values, ...additions])];
  if (updatedValues.length === values.length) return;
  const definition = `ENUM(${updatedValues.map(value => `'${value}'`).join(', ')})`;
  const metadata = rows[0];
  const nullable = metadata.is_nullable === 'YES' ? 'NULL' : 'NOT NULL';
  const defaultValue = metadata.column_default === null
    ? ''
    : ` DEFAULT '${String(metadata.column_default).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
  const characterSet = metadata.character_set_name
    ? ` CHARACTER SET ${metadata.character_set_name} COLLATE ${metadata.collation_name}`
    : '';
  const comment = metadata.column_comment
    ? ` COMMENT '${String(metadata.column_comment).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
    : '';
  await connection.query(
    `ALTER TABLE ${table} MODIFY COLUMN ${column} ${definition}${characterSet} ${nullable}${defaultValue}${comment}`
  );
}

async function ensureVipAppointmentPriority(connection) {
  const patientColumns = [
    ['patient_category', "ENUM('NORMAL', 'VIP') NOT NULL DEFAULT 'NORMAL' AFTER blood_group"],
    ['category_updated_by_staff_id', 'BIGINT UNSIGNED NULL AFTER patient_category'],
    ['category_updated_at', 'DATETIME(3) NULL AFTER category_updated_by_staff_id']
  ];
  for (const [column, definition] of patientColumns) {
    if (!await hasColumn(connection, 'patients', column)) {
      await connection.query(`ALTER TABLE patients ADD COLUMN ${column} ${definition}`);
    }
  }
  if (!await hasConstraint(connection, 'patients', 'fk_patient_category_updated_by')) {
    await connection.query(
      `ALTER TABLE patients ADD CONSTRAINT fk_patient_category_updated_by
       FOREIGN KEY (category_updated_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL`
    );
  }
  if (!await hasIndex(connection, 'patients', 'idx_patients_category')) {
    await connection.query('ALTER TABLE patients ADD INDEX idx_patients_category (patient_category)');
  }

  await appendEnumValues(connection, 'appointments', 'status', ['PENDING']);
  if (!await hasColumn(connection, 'appointments', 'priority_level')) {
    await connection.query(
      `ALTER TABLE appointments
       ADD COLUMN priority_level ENUM('STANDARD', 'HIGH') NOT NULL DEFAULT 'STANDARD' AFTER status`
    );
  }
  if (!await hasIndex(connection, 'appointments', 'idx_appointment_priority_queue')) {
    await connection.query(
      'ALTER TABLE appointments ADD INDEX idx_appointment_priority_queue (status, priority_level, created_at)'
    );
  }

  await appendEnumValues(connection, 'events', 'event_type', [
    'VIP_PATIENT_REGISTERED', 'PATIENT_CATEGORY_UPDATED',
    'APPOINTMENT_REQUESTED', 'VIP_APPOINTMENT_REQUESTED',
    'APPOINTMENT_PRIORITY_ASSIGNED', 'APPOINTMENT_SCHEDULED'
  ]);
  await connection.query(
    `CREATE TABLE IF NOT EXISTS patient_category_history (
       id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
       patient_id BIGINT UNSIGNED NOT NULL,
       previous_category ENUM('NORMAL', 'VIP') NULL,
       new_category ENUM('NORMAL', 'VIP') NOT NULL,
       changed_by_staff_id BIGINT UNSIGNED NULL,
       changed_by_name VARCHAR(120) NOT NULL,
       event_id BIGINT UNSIGNED NULL,
       changed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
       CONSTRAINT fk_patient_category_history_patient
         FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
       CONSTRAINT fk_patient_category_history_staff
         FOREIGN KEY (changed_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
       CONSTRAINT fk_patient_category_history_event
         FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE SET NULL,
       INDEX idx_patient_category_history_patient (patient_id, changed_at)
     ) ENGINE=InnoDB`
  );
}

module.exports = { ensureVipAppointmentPriority };
