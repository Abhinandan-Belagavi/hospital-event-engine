const db = require('../config/db');
const emailService = require('./emailService');

const MAX_ATTEMPTS = 2;
const queue = [];
let draining = false;
let idleWaiters = [];

function queuePatientCredentials(job) {
  queue.push(job);
  setImmediate(drain);
}

function whenIdle() {
  if (!draining && !queue.length) return Promise.resolve();
  return new Promise(resolve => idleWaiters.push(resolve));
}

async function recordAttempt(patientId, attempt) {
  await db.execute(
    `UPDATE patients SET temporary_password_email_status = 'PENDING',
       temporary_password_email_attempts = ?,
       temporary_password_email_last_attempt_at = UTC_TIMESTAMP(3)
     WHERE id = ?`,
    [attempt, patientId]
  );
}

async function recordResult(patientId, status) {
  await db.execute(
    'UPDATE patients SET temporary_password_email_status = ? WHERE id = ?',
    [status, patientId]
  );
}

async function deliver(job) {
  let status = 'FAILED';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      await recordAttempt(job.patientId, attempt);
      await emailService.sendPatientCredentialsEmail({
        to: job.email, name: job.name, patientCode: job.patientCode, password: job.password
      });
      status = 'SENT';
      break;
    } catch (error) {
      status = 'FAILED';
      console.error(
        `Patient credentials email attempt ${attempt} failed for patient #${job.patientId}: ` +
        `${error.code ? `${error.code}: ` : ''}${error.message}`
      );
      if (error.code === 'EMAIL_NOT_CONFIGURED') break;
    }
  }
  try {
    await recordResult(job.patientId, status);
  } catch (error) {
    console.error(`Could not record patient credentials email status for patient #${job.patientId}: ${error.message}`);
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

module.exports = { queuePatientCredentials, whenIdle };
