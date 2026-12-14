const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const bcrypt = require('bcrypt');
process.env.JWT_SECRET = 'staff-credential-login-test-jwt-secret-32-chars';

const db = require('../backend/config/db');
const emailService = require('../backend/services/emailService');
const { createAccessToken } = require('../backend/middleware/auth');

let delivered;
emailService.sendStaffCredentialsEmail = async credentials => {
  delivered = credentials;
};

const adminRoutes = require('../backend/routes/admin');
const authRoutes = require('../backend/routes/auth');
const adminToken = createAccessToken({ id: 1, role: 'ADMIN' }, 'STAFF');

const adminAccount = { id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 };

function createServer() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRoutes);
  app.use('/api/auth', authRoutes);
  return app.listen(0);
}

test('generated staff password matches the stored hash and signs in with the role dashboard', async () => {
  const originalExecute = db.execute;
  const originalGetConnection = db.getConnection;
  let stored = null;
  let storedActive = 1;

  db.execute = async (sql, params = []) => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      if (Number(params[0]) === 1) return [[adminAccount]];
      if (stored && Number(params[0]) === stored.id && storedActive) {
        return [[{ ...stored, active: storedActive }]];
      }
      return [[]];
    }
    if (sql.startsWith('SELECT id, name, email, role, password_hash FROM staff')) {
      if (stored && params[0] === stored.email && storedActive) return [[stored]];
      return [[]];
    }
    throw new Error(`Unexpected pool query in credential login test: ${sql}`);
  };

  db.getConnection = async () => ({
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params = []) {
      if (sql.startsWith('INSERT INTO staff')) {
        stored = {
          id: 42, name: params[0], email: params[1], role: params[2], password_hash: params[3]
        };
        return [{ insertId: 42 }];
      }
      if (sql.startsWith('INSERT INTO admin_audit_logs')) return [{ insertId: 1 }];
      if (sql.startsWith('UPDATE staff SET temporary_password_email_status = ?')) return [{ affectedRows: 1 }];
      throw new Error(`Unexpected connection query in credential login test: ${sql}`);
    }
  });

  const server = createServer();
  try {
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;

    const created = await fetch(`${base}/api/admin/staff`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Night Nurse', email: 'night.nurse@test.invalid', role: 'NURSE' })
    });
    const payload = await created.json();
    assert.equal(created.status, 201);
    assert.equal(delivered.to, 'night.nurse@test.invalid');
    assert.equal(delivered.role, 'NURSE');
    assert.equal(delivered.password.length, 8);
    assert.equal(JSON.stringify(payload).includes(delivered.password), false);

    assert.match(stored.password_hash, /^\$2[aby]\$12\$/);
    assert.equal(await bcrypt.compare(delivered.password, stored.password_hash), true,
      'emailed password must verify against the stored hash');
    assert.equal(await bcrypt.compare(`${delivered.password}x`, stored.password_hash), false);

    const login = await fetch(`${base}/api/auth/staff/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'night.nurse@test.invalid', password: delivered.password })
    });
    const session = await login.json();
    assert.equal(login.status, 200);
    assert.equal(session.user.role, 'NURSE');
    assert.equal(session.redirect, '/nurse.html');
    assert.match(session.token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

    const wrong = await fetch(`${base}/api/auth/staff/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'night.nurse@test.invalid', password: 'wrong-pass' })
    });
    assert.equal(wrong.status, 401);

    const denied = await fetch(`${base}/api/admin/staff`, {
      headers: { Authorization: `Bearer ${session.token}` }
    });
    assert.equal(denied.status, 403);

    storedActive = 0;
    const deactivated = await fetch(`${base}/api/auth/staff/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'night.nurse@test.invalid', password: delivered.password })
    });
    assert.equal(deactivated.status, 401);
  } finally {
    db.execute = originalExecute;
    db.getConnection = originalGetConnection;
    server.close();
    await once(server, 'close');
  }
});
