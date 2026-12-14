const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../backend/config/db');
const { checkBloodInventoryAlerts, syncAggregateBloodInventory } = require('../backend/services/bloodService');
const { alignBloodInventoryCollation } = require('../backend/migrations/alignBloodInventoryCollation');

test('collation migration aligns a drifted blood table with the database default', async () => {
  const queries = [];
  const connection = {
    async execute(sql) {
      if (sql.includes('information_schema.SCHEMATA')) {
        return [[{ collation_name: 'utf8mb4_0900_ai_ci' }]];
      }
      if (sql.includes('information_schema.TABLES')) {
        return [[
          { table_name: 'blood_inventory', table_collation: 'utf8mb4_unicode_ci' },
          { table_name: 'blood_inventory_units', table_collation: 'utf8mb4_0900_ai_ci' }
        ]];
      }
      throw new Error(`Unexpected execute: ${sql}`);
    },
    async query(sql) {
      queries.push(sql);
      return [{ affectedRows: 1 }];
    }
  };

  const changed = await alignBloodInventoryCollation(connection);

  assert.deepEqual(changed, ['blood_inventory']);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /ALTER TABLE `blood_inventory` CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci/);
});

test('collation migration is a no-op when tables already match the database default', async () => {
  const queries = [];
  const connection = {
    async execute(sql) {
      if (sql.includes('information_schema.SCHEMATA')) {
        return [[{ collation_name: 'utf8mb4_unicode_ci' }]];
      }
      return [[
        { table_name: 'blood_inventory', table_collation: 'utf8mb4_unicode_ci' },
        { table_name: 'blood_inventory_units', table_collation: 'utf8mb4_unicode_ci' }
      ]];
    },
    async query(sql) {
      queries.push(sql);
      return [{ affectedRows: 1 }];
    }
  };

  assert.deepEqual(await alignBloodInventoryCollation(connection), []);
  assert.equal(queries.length, 0);
});

test('aggregate sync counts only AVAILABLE units and coerces both sides of the comparison', async () => {
  const statements = [];
  const connection = {
    async query(sql) {
      statements.push(sql);
      return [{ affectedRows: 1 }];
    }
  };

  await syncAggregateBloodInventory(connection);

  assert.equal(statements.length, 2);
  assert.match(statements[0], /WHERE status = 'AVAILABLE'/);
  assert.match(statements[1], /u\.status = 'AVAILABLE'/);
  const explicitCollations = statements[1].match(/COLLATE utf8mb4_unicode_ci/g) || [];
  assert.equal(explicitCollations.length, 2, 'both blood_group operands must be coerced explicitly');
});

test('inventory alert monitor throttles repeated identical errors without stopping the worker', async () => {
  const originalGetConnection = db.getConnection;
  const originalConsoleError = console.error;
  const logs = [];
  console.error = (...args) => logs.push(args);

  let fail = true;
  const connection = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute() {
      if (fail) {
        const error = new Error(
          "Illegal mix of collations (utf8mb4_0900_ai_ci,IMPLICIT) and (utf8mb4_unicode_ci,IMPLICIT) for operation '='"
        );
        error.code = 'ER_CANT_AGGREGATE_2COLLATIONS';
        throw error;
      }
      return [[]];
    }
  };
  db.getConnection = async () => connection;

  try {
    assert.equal(await checkBloodInventoryAlerts(), 0);
    assert.equal(await checkBloodInventoryAlerts(), 0);
    assert.equal(logs.length, 1, 'identical repeated failures are logged once per cooldown window');

    fail = false;
    assert.equal(await checkBloodInventoryAlerts(), 0);

    fail = true;
    assert.equal(await checkBloodInventoryAlerts(), 0);
    assert.equal(logs.length, 2, 'a failure after a successful run is logged again');
    assert.match(String(logs[0][0]), /checkBloodInventoryAlerts/);
  } finally {
    db.getConnection = originalGetConnection;
    console.error = originalConsoleError;
  }
});
