const test = require('node:test');
const assert = require('node:assert/strict');
const { ensureVipAppointmentPriority } = require('../backend/migrations/vipAppointmentPriority');

test('appointment status migration preserves the existing default while adding PENDING', async () => {
  const statements = [];
  const connection = {
    async execute(sql, params) {
      if (sql.includes('SELECT column_type, is_nullable')) {
        const [table, column] = params;
        if (table === 'appointments' && column === 'status') {
          return [[{
            column_type: "enum('SCHEDULED','RESCHEDULED','CANCELLED','COMPLETED')",
            is_nullable: 'NO',
            column_default: 'SCHEDULED',
            column_comment: '',
            character_set_name: 'utf8mb4',
            collation_name: 'utf8mb4_0900_ai_ci'
          }]];
        }
        return [[{
          column_type: "enum('GENERAL')",
          is_nullable: 'NO',
          column_default: null,
          column_comment: '',
          character_set_name: 'utf8mb4',
          collation_name: 'utf8mb4_0900_ai_ci'
        }]];
      }
      return [[{ total: 1 }]];
    },
    async query(sql) {
      statements.push(sql);
      return [[]];
    }
  };

  await ensureVipAppointmentPriority(connection);

  assert.ok(statements.some(sql =>
    sql.includes("MODIFY COLUMN status ENUM('SCHEDULED', 'RESCHEDULED', 'CANCELLED', 'COMPLETED', 'PENDING')") &&
    sql.includes("NOT NULL DEFAULT 'SCHEDULED'")));
});
