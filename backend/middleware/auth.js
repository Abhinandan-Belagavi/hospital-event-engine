const jwt = require('jsonwebtoken');
const db = require('../config/db');

const TOKEN_ISSUER = 'hospital-event-engine';
const TOKEN_AUDIENCE = 'hospital-event-engine-api';
const DEFAULT_ACCESS_TOKEN_LIFETIME = '8h';
const ACCESS_TOKEN_LIFETIME = process.env.JWT_ACCESS_TOKEN_LIFETIME || DEFAULT_ACCESS_TOKEN_LIFETIME;

function getAccessTokenLifetime() {
  const configuredLifetime = process.env.JWT_ACCESS_TOKEN_LIFETIME || ACCESS_TOKEN_LIFETIME;
  const match = /^([1-9]\d*)(s|m|h|d)$/.exec(configuredLifetime);
  if (!match) {
    throw new Error('JWT_ACCESS_TOKEN_LIFETIME must be a positive duration such as 8h, 30m, or 900s.');
  }
  const unitSeconds = { s: 1, m: 60, h: 3600, d: 86400 }[match[2]];
  const lifetimeSeconds = Number(match[1]) * unitSeconds;
  if (!Number.isSafeInteger(lifetimeSeconds) || lifetimeSeconds > 24 * 60 * 60) {
    throw new Error('JWT_ACCESS_TOKEN_LIFETIME must not exceed 24 hours.');
  }
  return lifetimeSeconds;
}

function getJwtSecret() {
  getAccessTokenLifetime();
  const secret = process.env.JWT_SECRET || process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error('JWT_SECRET must be set to a random string of at least 32 characters.');
  }
  return secret;
}

function createAccessToken(account, kind) {
  const payload = { kind, sub: String(account.id) };
  if (kind === 'STAFF') payload.role = account.role;
  return jwt.sign(payload, getJwtSecret(), {
    algorithm: 'HS256',
    expiresIn: getAccessTokenLifetime(),
    issuer: TOKEN_ISSUER,
    audience: TOKEN_AUDIENCE
  });
}

function unauthorized(res, message = 'Sign-in required.') {
  return res.status(401).json({ error: message });
}

function authenticate(expectedKind) {
  return async (req, res, next) => {
    const match = /^Bearer\s+([^\s]+)$/i.exec(req.get('authorization') || '');
    if (!match) return unauthorized(res, expectedKind === 'PATIENT'
      ? 'Patient sign-in required.'
      : 'Staff sign-in required.');

    let claims;
    try {
      claims = jwt.verify(match[1], getJwtSecret(), {
        algorithms: ['HS256'],
        issuer: TOKEN_ISSUER,
        audience: TOKEN_AUDIENCE
      });
    } catch (error) {
      if (error instanceof jwt.TokenExpiredError) {
        return unauthorized(res, 'Your sign-in has expired. Please sign in again.');
      }
      if (error instanceof jwt.JsonWebTokenError) {
        return unauthorized(res, 'Your sign-in token is invalid. Please sign in again.');
      }
      return next(error);
    }

    if (!claims || !['STAFF', 'PATIENT'].includes(claims.kind) ||
        typeof claims.sub !== 'string' || !/^[1-9]\d*$/.test(claims.sub) ||
        !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()) {
      return unauthorized(res, 'Your sign-in token is invalid. Please sign in again.');
    }
    if (expectedKind && claims.kind !== expectedKind) {
      return res.status(403).json({ error: 'You do not have permission to perform this action.' });
    }

    try {
      if (claims.kind === 'STAFF') {
        const [rows] = await db.execute(
          'SELECT id, name, email, role, active FROM staff WHERE id = ?',
          [claims.sub]
        );
        const staff = rows[0];
        if (!staff || !staff.active) {
          return unauthorized(res, 'This staff account is inactive. Sign in again or contact an administrator.');
        }
        if (!claims.role || claims.role !== staff.role) {
          return unauthorized(res, 'Your staff role has changed. Please sign in again.');
        }
        req.auth = {
          kind: 'STAFF',
          expiresAt: claims.exp * 1000,
          staff: {
            id: staff.id,
            name: staff.name,
            email: staff.email,
            role: staff.role
          }
        };
      } else {
        const [rows] = await db.execute(
          'SELECT id, patient_code, name, active FROM patients WHERE id = ?',
          [claims.sub]
        );
        const patient = rows[0];
        if (!patient || !patient.active) {
          return unauthorized(res, 'This patient account is inactive. Contact the hospital for assistance.');
        }
        req.auth = {
          kind: 'PATIENT',
          expiresAt: claims.exp * 1000,
          patient: {
            id: patient.id,
            patientCode: patient.patient_code,
            name: patient.name
          }
        };
      }
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

const requireStaff = authenticate('STAFF');
const requirePatient = authenticate('PATIENT');
const authenticateAny = authenticate(null);

module.exports = {
  requireStaff,
  requirePatient,
  authenticateAny,
  createAccessToken,
  getJwtSecret,
  getAccessTokenLifetime,
  ACCESS_TOKEN_LIFETIME
};
