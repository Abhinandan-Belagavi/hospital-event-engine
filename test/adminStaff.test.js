const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
process.env.JWT_SECRET = 'staff-account-test-jwt-secret-longer-than-32-characters';

const db = require('../backend/config/db');
const { createAccessToken } = require('../backend/middleware/auth');
const emailService = require('../backend/services/emailService');
const staffCredentialService = require('../backend/services/staffCredentialService');

let sentCredentials;
const roleEmailAttempts = [];
let failRoleEmailFor = null;
emailService.sendStaffCredentialsEmail = async credentials => {
  sentCredentials = credentials;
  throw new Error('SMTP delivery failure');
};
emailService.sendStaffRoleChangeEmail = async message => {
  roleEmailAttempts.push(message);
  if (message.role === failRoleEmailFor) throw new Error('SMTP delivery failure');
};

const adminRoutes = require('../backend/routes/admin');
const adminToken = createAccessToken({ id: 1, role: 'ADMIN' }, 'STAFF');

function createAdminServer() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRoutes);
  const server = app.listen(0);
  return server;
}

async function closeServer(server) {
  server.close();
  await once(server, 'close');
}

test('staff creation records failed email without exposing its password', async () => {
  const originalExecute = db.execute;
  const originalGetConnection = db.getConnection;
  let staffInsertAttempts = 0;
  const calls = [];
  db.execute = async (sql, params = []) => {
    calls.push([sql, params]);
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }]];
    }
    throw new Error(`Unexpected pool query in staff creation test: ${sql}`);
  };
  db.getConnection = async () => ({
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params = []) {
      calls.push([sql, params]);
      if (sql.startsWith('INSERT INTO staff')) {
        staffInsertAttempts += 1;
        if (staffInsertAttempts > 1) {
          const duplicate = new Error('duplicate staff email');
          duplicate.code = 'ER_DUP_ENTRY';
          throw duplicate;
        }
        return [{ insertId: 42 }];
      }
      if (sql.startsWith('INSERT INTO admin_audit_logs')) return [{ insertId: 1 }];
      if (sql.startsWith('UPDATE staff SET temporary_password_email_status = ?')) return [{ affectedRows: 1 }];
      throw new Error(`Unexpected connection query in staff creation test: ${sql}`);
    }
  });
  const server = createAdminServer();

  try {
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/api/admin/staff`;
    const create = () => fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ name: 'New Doctor', email: 'new-doctor@test.invalid', role: 'DOCTOR' })
    });
    const response = await create();
    const result = await response.json();
    assert.equal(response.status, 201);
    assert.equal(result.emailDelivery.status, 'QUEUED');
    assert.equal(result.emailDelivery.attempts, 1);
    await staffCredentialService.whenIdle();
    assert.equal(Object.hasOwn(result.staff, 'password'), false);
    assert.equal(JSON.stringify(result).includes(sentCredentials.password), false);
    assert.equal(sentCredentials.to, 'new-doctor@test.invalid');
    assert.equal(sentCredentials.password.length, 8);
    assert.match(sentCredentials.password, /[A-Z]/);
    assert.match(sentCredentials.password, /[a-z]/);
    assert.match(sentCredentials.password, /[2-9]/);
    const insert = calls.find(([sql]) => sql.startsWith('INSERT INTO staff'));
    assert.equal(insert[0].includes('created_at'), false);
    assert.equal(insert[0].includes('created_by_staff_id'), true);
    assert.equal(insert[0].includes('temporary_password_email_status'), true);
    assert.equal(calls.some(([sql, params]) =>
      sql.includes('INSERT INTO admin_audit_logs') &&
      params[3] === 'STAFF_CREDENTIAL_EMAIL_FAILED'), true);

    const duplicate = await create();
    assert.equal(duplicate.status, 409);
    assert.equal(staffInsertAttempts, 2);
  } finally {
    db.execute = originalExecute;
    db.getConnection = originalGetConnection;
    await closeServer(server);
  }
});

test('staff account creation saves each selectable non-admin role', async () => {
  const originalExecute = db.execute;
  const originalGetConnection = db.getConnection;
  const insertedRoles = [];
  let staffId = 50;
  db.execute = async sql => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      return [[{ id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }]];
    }
    throw new Error(`Unexpected pool query in multi-role creation test: ${sql}`);
  };
  db.getConnection = async () => ({
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params = []) {
      if (sql.startsWith('INSERT INTO staff')) {
        insertedRoles.push(params[2]);
        staffId += 1;
        return [{ insertId: staffId }];
      }
      if (sql.startsWith('INSERT INTO admin_audit_logs')) return [{ insertId: staffId }];
      if (sql.startsWith('UPDATE staff SET temporary_password_email_status = ?')) return [{ affectedRows: 1 }];
      throw new Error(`Unexpected connection query in multi-role creation test: ${sql}`);
    }
  });
  const server = createAdminServer();

  try {
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/api/admin/staff`;
    for (const role of ['DOCTOR', 'NURSE', 'RECEPTIONIST', 'EMERGENCY_STAFF']) {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          name: `New ${role}`,
          email: `${role.toLowerCase()}@test.invalid`,
          role
        })
      });
      const result = await response.json();
      assert.equal(response.status, 201);
      assert.equal(result.staff.role, role);
    }
    assert.deepEqual(insertedRoles, ['DOCTOR', 'NURSE', 'RECEPTIONIST', 'EMERGENCY_STAFF']);
    await staffCredentialService.whenIdle();
  } finally {
    db.execute = originalExecute;
    db.getConnection = originalGetConnection;
    await closeServer(server);
  }
});

test('Admin role changes validate and persist each staff role with one reported email attempt', async () => {
  const originalExecute = db.execute;
  const originalGetConnection = db.getConnection;
  const originalRoleEmailFailure = failRoleEmailFor;
  const originalAttempts = roleEmailAttempts.length;
  let targetRole = 'DOCTOR';
  let auditId = 100;
  const auditDetails = new Map();
  db.execute = async (sql, params = []) => {
    if (sql.startsWith('SELECT id, name, email, role, active FROM staff')) {
      const account = Number(params[0]) === 1
        ? { id: 1, name: 'Admin', email: 'admin@test.invalid', role: 'ADMIN', active: 1 }
        : { id: 2, name: 'Doctor', email: 'doctor@test.invalid', role: 'DOCTOR', active: 1 };
      return [[account]];
    }
    if (sql.startsWith('INSERT INTO admin_audit_logs')) {
      auditDetails.set(params[2], params[3]);
      return [{ affectedRows: 1 }];
    }
    throw new Error(`Unexpected pool query in role update test: ${sql}`);
  };
  db.getConnection = async () => ({
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params = []) {
      if (sql.startsWith('SELECT name, email, role FROM staff WHERE id = ? FOR UPDATE')) {
        return [[{ name: 'Assigned Staff', email: 'staff@test.invalid', role: targetRole }]];
      }
      if (sql.startsWith('UPDATE staff SET role = ?')) {
        targetRole = params[0];
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('INSERT INTO admin_audit_logs')) {
        auditId += 1;
        return [{ insertId: auditId }];
      }
      throw new Error(`Unexpected connection query in role update test: ${sql}`);
    }
  });
  const server = createAdminServer();

  try {
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/api/admin/staff/10/role`;
    const updateRole = async role => {
      const response = await fetch(url, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ role })
      });
      return { response, payload: await response.json() };
    };

    for (const role of ['NURSE', 'RECEPTIONIST', 'EMERGENCY_STAFF', 'DOCTOR']) {
      const { response, payload } = await updateRole(role);
      assert.equal(response.status, 200);
      assert.equal(targetRole, role);
      assert.equal(payload.emailDelivery.status, 'SENT');
      assert.match(payload.message, /email sent/i);
      assert.equal(roleEmailAttempts.at(-1).role, role);
    }

    failRoleEmailFor = 'ADMIN';
    const failedDelivery = await updateRole('ADMIN');
    assert.equal(failedDelivery.response.status, 200);
    assert.equal(targetRole, 'ADMIN');
    assert.equal(failedDelivery.payload.emailDelivery.status, 'FAILED');
    assert.match(failedDelivery.payload.message, /could not be sent/i);
    assert.match([...auditDetails.values()].at(-1), /role email FAILED/);

    const attemptsBeforeNoop = roleEmailAttempts.length;
    const unchanged = await updateRole('ADMIN');
    assert.equal(unchanged.response.status, 200);
    assert.equal(unchanged.payload.emailDelivery.status, 'NOT_SENT');
    assert.equal(roleEmailAttempts.length, attemptsBeforeNoop);

    const selfChange = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/staff/1/role`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ role: 'DOCTOR' })
      }
    );
    assert.equal(selfChange.status, 400);

    const doctorToken = createAccessToken({ id: 2, role: 'DOCTOR' }, 'STAFF');
    const unauthorizedPromotion = await fetch(url, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${doctorToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ role: 'ADMIN' })
    });
    assert.equal(unauthorizedPromotion.status, 403);
    assert.equal(targetRole, 'ADMIN');

    const invalidRole = await updateRole('PATIENT');
    assert.equal(invalidRole.response.status, 400);
    assert.equal(targetRole, 'ADMIN');
    assert.equal(roleEmailAttempts.length - originalAttempts, 5);
  } finally {
    failRoleEmailFor = originalRoleEmailFailure;
    roleEmailAttempts.length = originalAttempts;
    db.execute = originalExecute;
    db.getConnection = originalGetConnection;
    await closeServer(server);
  }
});
