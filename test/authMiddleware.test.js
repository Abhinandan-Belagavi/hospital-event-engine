const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'test-jwt-secret-that-is-longer-than-32-characters';

const db = require('../backend/config/db');
const {
  requireStaff, createAccessToken, getAccessTokenLifetime
} = require('../backend/middleware/auth');
const allowRoles = require('../backend/middleware/role');
const authRoutes = require('../backend/routes/auth');
const emailService = require('../backend/services/emailService');
let emailedCredentials;
const originalSendCredentials = emailService.sendStaffCredentialsEmail;
const adminRoutes = require('../backend/routes/admin');

const staffAccounts = [
  { id: 1, name: 'Test Admin', email: 'admin@example.test', role: 'ADMIN' },
  { id: 2, name: 'Test Doctor', email: 'doctor@example.test', role: 'DOCTOR' }
];

test('independent staff tokens authorize simultaneous identities without shared cookies', async () => {
  emailService.sendStaffCredentialsEmail = async credentials => {
    emailedCredentials = credentials;
  };
  const originalExecute = db.execute;
  const originalQuery = db.query;
  const originalGetConnection = db.getConnection;
  const passwordHash = await bcrypt.hash('AdminPass123!', 4);
  const doctorPasswordHash = await bcrypt.hash('DoctorPass123!', 4);
  const hashes = new Map([[1, passwordHash], [2, doctorPasswordHash]]);
  db.execute = async (query, params = []) => {
    if (query.startsWith('SELECT id, name, email, role, password_hash FROM staff')) {
      const account = staffAccounts.find(item => item.email === params[0]);
      return [[account ? { ...account, password_hash: hashes.get(account.id) } : undefined].filter(Boolean)];
    }
    if (query.startsWith('SELECT id, name, email, role, active FROM staff')) {
      const account = staffAccounts.find(item => item.id === Number(params[0]));
      return [[account ? { ...account, active: 1 } : undefined].filter(Boolean)];
    }
    throw new Error(`Unexpected database execute: ${query}`);
  };
  db.getConnection = async () => ({
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(query) {
      if (query.startsWith('INSERT INTO staff')) return [{ insertId: 3 }];
      if (query.startsWith('INSERT INTO admin_audit_logs')) return [{ affectedRows: 1 }];
      if (query.startsWith('UPDATE staff SET temporary_password_email_status = ?')) return [{ affectedRows: 1 }];
      throw new Error(`Unexpected admin connection execute: ${query}`);
    }
  });
  db.query = async () => [[{
    id: 1,
    name: 'Test Admin',
    email: 'admin@example.test',
    role: 'ADMIN',
    active: 1
  }]];

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/admin', adminRoutes);
  app.get('/api/probe/admin', requireStaff, allowRoles('ADMIN'), (req, res) => res.json(req.auth.staff));
  app.get('/api/probe/doctor', requireStaff, allowRoles('DOCTOR'), (req, res) => res.json(req.auth.staff));
  const server = app.listen(0);
  try {
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}`;
    const signIn = async (account, password) => {
      const response = await fetch(`${url}/api/auth/staff/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: account.email, password })
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('set-cookie'), null);
      return response.json();
    };
    const [admin, doctor] = await Promise.all([
      signIn(staffAccounts[0], 'AdminPass123!'),
      signIn(staffAccounts[1], 'DoctorPass123!')
    ]);
    assert.equal(admin.redirect, '/admin.html');
    assert.equal(doctor.redirect, '/doctor.html');
    assert.ok(admin.token);
    assert.ok(doctor.token);
    assert.notEqual(admin.token, doctor.token);

    const [adminRequest, doctorRequest] = await Promise.all([
      fetch(`${url}/api/probe/admin`, { headers: { Authorization: `Bearer ${admin.token}` } }),
      fetch(`${url}/api/probe/doctor`, { headers: { Authorization: `Bearer ${doctor.token}` } })
    ]);
    assert.equal(adminRequest.status, 200);
    assert.equal(doctorRequest.status, 200);
    assert.equal((await adminRequest.json()).role, 'ADMIN');
    assert.equal((await doctorRequest.json()).role, 'DOCTOR');

    const forbidden = await Promise.all([
      fetch(`${url}/api/probe/admin`, { headers: { Authorization: `Bearer ${doctor.token}` } }),
      fetch(`${url}/api/probe/doctor`, { headers: { Authorization: `Bearer ${admin.token}` } })
    ]);
    assert.deepEqual(forbidden.map(response => response.status), [403, 403]);
    assert.deepEqual(await forbidden[0].json(), {
      error: 'You do not have permission to perform this action.'
    });

    const unauthenticated = await fetch(`${url}/api/probe/admin`);
    assert.equal(unauthenticated.status, 401);
    const expiredToken = jwt.sign(
      { kind: 'STAFF', sub: '1', role: 'ADMIN' },
      process.env.JWT_SECRET,
      {
        algorithm: 'HS256',
        expiresIn: -1,
        issuer: 'hospital-event-engine',
        audience: 'hospital-event-engine-api'
      }
    );
    const expired = await fetch(`${url}/api/probe/admin`, {
      headers: { Authorization: `Bearer ${expiredToken}` }
    });
    assert.equal(expired.status, 401);
    assert.match((await expired.json()).error, /expired/i);

    emailedCredentials = null;
    const creation = await fetch(`${url}/api/admin/staff`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${admin.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        name: 'Another Doctor',
        email: 'another-doctor@example.test',
        role: 'DOCTOR'
      })
    });
    const createdAccount = await creation.json();
    assert.equal(creation.status, 201);
    assert.deepEqual(createdAccount.staff, {
      id: 3,
      name: 'Another Doctor',
      email: 'another-doctor@example.test',
      role: 'DOCTOR',
      active: 1
    });
    assert.equal(JSON.stringify(createdAccount).includes(emailedCredentials.password), false);
    assert.equal(emailedCredentials.to, 'another-doctor@example.test');

    const doctorStillAuthorized = await fetch(`${url}/api/probe/doctor`, {
      headers: { Authorization: `Bearer ${doctor.token}` }
    });
    assert.equal(doctorStillAuthorized.status, 200);
    await fetch(`${url}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}` }
    });
    const noTokenAfterLocalLogout = await fetch(`${url}/api/probe/admin`);
    assert.equal(noTokenAfterLocalLogout.status, 401);
    assert.equal((await fetch(`${url}/api/probe/doctor`, {
      headers: { Authorization: `Bearer ${doctor.token}` }
    })).status, 200);
  } finally {
    server.close();
    await once(server, 'close');
    emailService.sendStaffCredentialsEmail = originalSendCredentials;
    db.execute = originalExecute;
    db.query = originalQuery;
    db.getConnection = originalGetConnection;
  }
});

test('staff roles are taken from active database accounts rather than request data', async () => {
  const originalExecute = db.execute;
  db.execute = async () => [[{
    id: 2,
    name: 'Test Doctor',
    email: 'doctor@example.test',
    role: 'DOCTOR',
    active: 1
  }]];
  const token = createAccessToken({ id: 2, role: 'DOCTOR' }, 'STAFF');
  const req = {
    headers: { authorization: `Bearer ${token}` },
    get(name) { return this.headers[name.toLowerCase()]; },
    body: { role: 'ADMIN' }
  };
  try {
    const result = await new Promise(resolve => {
      const res = {
        statusCode: 200,
        status(statusCode) { this.statusCode = statusCode; return this; },
        json(body) { resolve({ statusCode: this.statusCode, body }); }
      };
      requireStaff(req, res, error => {
        if (error) return resolve({ error });
        allowRoles('ADMIN')(req, res, () => resolve({ statusCode: 200 }));
      });
    });
    assert.equal(result.statusCode, 403);
    assert.equal(req.auth.staff.role, 'DOCTOR');
  } finally {
    db.execute = originalExecute;
  }
});

test('access token lifetime is configurable and limited to at most 24 hours', () => {
  const originalLifetime = process.env.JWT_ACCESS_TOKEN_LIFETIME;
  try {
    process.env.JWT_ACCESS_TOKEN_LIFETIME = '30m';
    assert.equal(getAccessTokenLifetime(), 30 * 60);
    const claims = jwt.decode(createAccessToken({ id: 1, role: 'ADMIN' }, 'STAFF'));
    assert.equal(claims.exp - claims.iat, 30 * 60);

    process.env.JWT_ACCESS_TOKEN_LIFETIME = '25h';
    assert.throws(getAccessTokenLifetime, /must not exceed 24 hours/i);
    process.env.JWT_ACCESS_TOKEN_LIFETIME = 'forever';
    assert.throws(getAccessTokenLifetime, /must be a positive duration/i);
  } finally {
    if (originalLifetime === undefined) delete process.env.JWT_ACCESS_TOKEN_LIFETIME;
    else process.env.JWT_ACCESS_TOKEN_LIFETIME = originalLifetime;
  }
});

test('an access token works before its configured expiration and is rejected after it', async () => {
  const originalLifetime = process.env.JWT_ACCESS_TOKEN_LIFETIME;
  const originalExecute = db.execute;
  process.env.JWT_ACCESS_TOKEN_LIFETIME = '5s';
  db.execute = async () => [[{
    id: 1,
    name: 'Test Admin',
    email: 'admin@example.test',
    role: 'ADMIN',
    active: 1
  }]];
  const app = express();
  app.get('/api/probe', requireStaff, (req, res) => res.json({ ok: true }));
  const server = app.listen(0);
  try {
    await once(server, 'listening');
    const token = createAccessToken({ id: 1, role: 'ADMIN' }, 'STAFF');
    const url = `http://127.0.0.1:${server.address().port}/api/probe`;
    const beforeExpiration = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(beforeExpiration.status, 200);

    await new Promise(resolve => setTimeout(resolve, 5200));
    const afterExpiration = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(afterExpiration.status, 401);
    assert.match((await afterExpiration.json()).error, /sign-in has expired/i);
  } finally {
    server.close();
    await once(server, 'close');
    db.execute = originalExecute;
    if (originalLifetime === undefined) delete process.env.JWT_ACCESS_TOKEN_LIFETIME;
    else process.env.JWT_ACCESS_TOKEN_LIFETIME = originalLifetime;
  }
});
