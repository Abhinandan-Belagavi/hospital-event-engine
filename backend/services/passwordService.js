const { randomInt } = require('crypto');
const bcrypt = require('bcrypt');
const db = require('../config/db');
const { isEmailConfigured, sendNotificationEmail } = require('./emailService');

const CODE_LIFETIME_MINUTES = 10;
const MAX_CODE_ATTEMPTS = 5;
const MAX_REQUESTS_PER_HOUR = 3;
const MAX_REQUESTS_PER_IP_PER_HOUR = 10;
const REQUEST_COOLDOWN_SECONDS = 60;

function normalizePortal(portal) {
  const normalized = String(portal || '').trim().toUpperCase();
  if (normalized !== 'STAFF' && normalized !== 'PATIENT') {
    throw new Error('Choose a valid account portal.');
  }
  return normalized;
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 8 ||
      Buffer.byteLength(password, 'utf8') > 72) {
    throw new Error('Password must be at least 8 characters and no more than 72 UTF-8 bytes.');
  }
}

async function findAccount(portal, email) {
  const table = portal === 'STAFF' ? 'staff' : 'patients';
  const [rows] = await db.execute(
    `SELECT id, email FROM ${table} WHERE email = ? AND active = 1`,
    [email]
  );
  return rows[0];
}

async function requestPasswordReset(portalValue, emailValue, requestIp) {
  const portal = normalizePortal(portalValue);
  const email = String(emailValue || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new Error('Enter a valid email address.');
  }
  if (!isEmailConfigured()) {
    const error = new Error('Password reset email is not configured. Add a valid SMTP app password to .env.');
    error.code = 'EMAIL_NOT_CONFIGURED';
    throw error;
  }

  if (requestIp) {
    const [ipRequests] = await db.execute(
      `SELECT COUNT(*) AS request_count FROM password_reset_otps
       WHERE request_ip = ? AND created_at >= CURRENT_TIMESTAMP - INTERVAL 1 HOUR`,
      [requestIp]
    );
    if (Number(ipRequests[0].request_count) >= MAX_REQUESTS_PER_IP_PER_HOUR) return;
  }

  const account = await findAccount(portal, email);
  if (!account) return;

  const [rate] = await db.execute(
    `SELECT COUNT(*) AS request_count, MAX(created_at) AS last_requested
     FROM password_reset_otps
     WHERE portal = ? AND account_id = ?
       AND created_at >= CURRENT_TIMESTAMP - INTERVAL 1 HOUR`,
    [portal, account.id]
  );
  const stats = rate[0];
  if (Number(stats.request_count) >= MAX_REQUESTS_PER_HOUR) return;
  if (stats.last_requested) {
    const [elapsed] = await db.execute(
      'SELECT TIMESTAMPDIFF(SECOND, ?, CURRENT_TIMESTAMP) AS elapsed_seconds',
      [stats.last_requested]
    );
    if (Number(elapsed[0].elapsed_seconds) < REQUEST_COOLDOWN_SECONDS) return;
  }

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const otpHash = await bcrypt.hash(code, 10);
  await db.execute(
    `UPDATE password_reset_otps SET consumed_at = CURRENT_TIMESTAMP
     WHERE portal = ? AND account_id = ? AND consumed_at IS NULL`,
    [portal, account.id]
  );
  const [result] = await db.execute(
    `INSERT INTO password_reset_otps
       (portal, account_id, email, otp_hash, request_ip, expires_at)
     VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP + INTERVAL ? MINUTE)`,
    [portal, account.id, email, otpHash, requestIp || null, CODE_LIFETIME_MINUTES]
  );

  try {
    await sendNotificationEmail({
      to: email,
      subject: 'Your Hospital Event Engine password reset code',
      text: `Your verification code is ${code}. It expires in ${CODE_LIFETIME_MINUTES} minutes. If you did not request a password reset, ignore this email.`
    });
  } catch (error) {
    await db.execute(
      'UPDATE password_reset_otps SET consumed_at = CURRENT_TIMESTAMP WHERE id = ?',
      [result.insertId]
    );
    if (error.code !== 'EMAIL_NOT_CONFIGURED') error.code = 'EMAIL_DELIVERY_FAILED';
    throw error;
  }
}

async function resetPassword(portalValue, emailValue, codeValue, newPassword) {
  const portal = normalizePortal(portalValue);
  const email = String(emailValue || '').trim().toLowerCase();
  const code = String(codeValue || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
      !/^\d{6}$/.test(code)) {
    throw new Error('Invalid or expired verification code.');
  }
  validatePassword(newPassword);

  const account = await findAccount(portal, email);
  if (!account) throw new Error('Invalid or expired verification code.');

  const connection = await db.getConnection();
  let transactionOpen = false;
  try {
    await connection.beginTransaction();
    transactionOpen = true;
    const [codes] = await connection.execute(
      `SELECT id, otp_hash FROM password_reset_otps
       WHERE portal = ? AND account_id = ? AND email = ?
         AND consumed_at IS NULL AND expires_at > CURRENT_TIMESTAMP AND attempts < ?
       ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [portal, account.id, email, MAX_CODE_ATTEMPTS]
    );
    if (!codes.length) {
      await connection.commit();
      transactionOpen = false;
      throw new Error('Invalid or expired verification code.');
    }

    const otp = codes[0];
    if (!(await bcrypt.compare(code, otp.otp_hash))) {
      await connection.execute(
        'UPDATE password_reset_otps SET attempts = attempts + 1 WHERE id = ?',
        [otp.id]
      );
      await connection.commit();
      transactionOpen = false;
      throw new Error('Invalid or expired verification code.');
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);
    const table = portal === 'STAFF' ? 'staff' : 'patients';
    const [updated] = await connection.execute(
      `UPDATE ${table} SET password_hash = ? WHERE id = ? AND active = 1`,
      [passwordHash, account.id]
    );
    if (!updated.affectedRows) throw new Error('Invalid or expired verification code.');

    await connection.execute(
      `UPDATE password_reset_otps SET consumed_at = CURRENT_TIMESTAMP
       WHERE portal = ? AND account_id = ? AND consumed_at IS NULL`,
      [portal, account.id]
    );
    await connection.commit();
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Password reset rollback failed:', rollbackError.message);
      }
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function changePassword(portalValue, accountId, currentPassword, newPassword) {
  const portal = normalizePortal(portalValue);
  validatePassword(newPassword);
  if (typeof currentPassword !== 'string' || !currentPassword) {
    throw new Error('Enter your current password.');
  }
  const table = portal === 'STAFF' ? 'staff' : 'patients';
  const [rows] = await db.execute(
    `SELECT password_hash FROM ${table} WHERE id = ? AND active = 1`,
    [accountId]
  );
  if (!rows.length) throw new Error('Account not found or inactive.');
  if (!(await bcrypt.compare(currentPassword, rows[0].password_hash))) {
    throw new Error('Current password is incorrect.');
  }
  const passwordHash = await bcrypt.hash(newPassword, 12);
  await db.execute(
    `UPDATE ${table} SET password_hash = ? WHERE id = ? AND active = 1`,
    [passwordHash, accountId]
  );
}

module.exports = {
  normalizePortal,
  validatePassword,
  requestPasswordReset,
  resetPassword,
  changePassword
};
