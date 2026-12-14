const db = require('../config/db');
const emailService = require('./emailService');
const liveUpdates = require('./liveUpdateService');

// Credential emails are non-critical follow-up work: the HTTP response only
// needs the committed staff row, so delivery happens serially in the background.
const queue = [];
let draining = false;
let idleWaiters = [];

function queueStaffCredentials(job) {
  queue.push(job);
  setImmediate(drain);
}

function whenIdle() {
  if (!draining && !queue.length) return Promise.resolve();
  return new Promise(resolve => idleWaiters.push(resolve));
}

async function recordResult(job, status) {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(
      'UPDATE staff SET temporary_password_email_status = ? WHERE id = ?',
      [status, job.staffId]
    );
    await connection.execute(
      `INSERT INTO admin_audit_logs (actor_staff_id, target_staff_id, event_id, action, details)
       VALUES (?, ?, ?, ?, ?)`,
      [job.actorId, job.staffId, null, `STAFF_CREDENTIAL_EMAIL_${status}`,
        `Actor staff ID: ${job.actorId}; Staff ID: ${job.staffId}`]
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  liveUpdates.publishUpdate({ type: 'STAFF_CREDENTIAL_EMAIL_UPDATED', roles: ['ADMIN'] });
}

async function deliver(job) {
  let status = 'SENT';
  try {
    await emailService.sendStaffCredentialsEmail({
      to: job.email, name: job.name, role: job.role, password: job.password
    });
  } catch (error) {
    status = 'FAILED';
    console.error(
      `Staff credentials email failed for staff #${job.staffId}: ` +
      `${error.code ? `${error.code}: ` : ''}${error.message}`
    );
  }
  try {
    await recordResult(job, status);
  } catch (error) {
    // Status remains PENDING with its attempt timestamp, so the existing
    // credentials-email retry endpoint can still recover this account.
    console.error(`Could not record staff credentials email status for staff #${job.staffId}: ${error.message}`);
  }
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    while (queue.length) {
      await deliver(queue.shift());
    }
  } finally {
    draining = false;
    const waiters = idleWaiters;
    idleWaiters = [];
    waiters.forEach(resolve => resolve());
  }
}

module.exports = { queueStaffCredentials, whenIdle };
