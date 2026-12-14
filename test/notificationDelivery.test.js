const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../backend/config/db');
const emailService = require('../backend/services/emailService');

const originalSendEmail = emailService.sendNotificationEmail;
emailService.sendNotificationEmail = async ({ to }) => {
  if (to === 'failed@test.invalid') throw new Error('SMTP delivery failure');
};
const notificationService = require('../backend/services/notificationService');
emailService.sendNotificationEmail = originalSendEmail;

test('notification email success and failure update delivery status and attempt timestamps', async () => {
  const originalExecute = db.execute;
  const updates = [];
  db.execute = async (sql, params = []) => {
    updates.push([sql, params]);
    if (sql.startsWith('UPDATE notifications SET email_status = ?')) return [{ affectedRows: 1 }];
    if (sql.startsWith('INSERT INTO admin_audit_logs')) return [{ insertId: 1 }];
    if (sql.startsWith('UPDATE notifications SET email_status = \'PENDING\'')) return [{ affectedRows: 1 }];
    throw new Error(`Unexpected notification delivery query: ${sql}`);
  };
  try {
    await notificationService.emailUsers([
      { id: 10, name: 'Staff A', email: 'sent@test.invalid' },
      { id: 11, name: 'Staff B', email: 'failed@test.invalid' }
    ], {
      id: 91,
      event_type: 'GENERAL',
      summary: 'Equipment follow-up requested',
      priority: 'NORMAL'
    });
    assert.equal(updates.filter(([sql]) => sql.startsWith('UPDATE notifications SET email_status = \'PENDING\'')).length, 2);
    assert.equal(updates.filter(([sql]) => sql.startsWith('UPDATE notifications SET email_status = \'PENDING\''))
      .every(([sql]) => sql.includes('email_last_attempt_at = UTC_TIMESTAMP(3)') &&
        sql.includes('email_attempts = email_attempts + 1')), true);
    assert.equal(updates.some(([sql, params]) =>
      sql.startsWith('UPDATE notifications SET email_status = ?') &&
      params[0] === 'SENT' && params[1] === 10 && params[2] === 91), true);
    assert.equal(updates.some(([sql, params]) =>
      sql.startsWith('UPDATE notifications SET email_status = ?') &&
      params[0] === 'FAILED' && params[1] === 11 && params[2] === 91), true);
    assert.equal(updates.filter(([sql]) => sql.startsWith('INSERT INTO admin_audit_logs')).length, 2);
  } finally {
    db.execute = originalExecute;
  }
});
