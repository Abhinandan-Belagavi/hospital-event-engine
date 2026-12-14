const SHARED_COLLATION_TABLES = ['blood_inventory', 'blood_inventory_units'];

// Tables sharing the blood_group ENUM can drift apart when they are created
// under different database default collations, which makes cross-table
// comparisons raise ER_CANT_AGGREGATE_2COLLATIONS. Align them with the current
// database default, preserving rows, indexes and constraints.
async function alignBloodInventoryCollation(connection) {
  const [schemas] = await connection.execute(
    `SELECT DEFAULT_COLLATION_NAME AS collation_name
     FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = DATABASE()`
  );
  const targetCollation = schemas.length ? schemas[0].collation_name : null;
  if (!targetCollation || !/^utf8mb4_[A-Za-z0-9_]+$/.test(targetCollation)) {
    return [];
  }

  const placeholders = SHARED_COLLATION_TABLES.map(() => '?').join(', ');
  const [tables] = await connection.execute(
    `SELECT TABLE_NAME AS table_name, TABLE_COLLATION AS table_collation
     FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${placeholders})`,
    SHARED_COLLATION_TABLES
  );

  const changed = [];
  for (const table of tables) {
    if (table.table_collation === targetCollation) continue;
    await connection.query(
      `ALTER TABLE \`${table.table_name}\` CONVERT TO CHARACTER SET utf8mb4 COLLATE ${targetCollation}`
    );
    changed.push(table.table_name);
  }
  return changed;
}

module.exports = { alignBloodInventoryCollation };
