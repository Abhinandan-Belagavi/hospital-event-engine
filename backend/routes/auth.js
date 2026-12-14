const express = require('express');
const bcrypt = require('bcrypt');
const db = require('../config/db');
const {
  requireStaff, requirePatient, authenticateAny, createAccessToken
} = require('../middleware/auth');
const passwordService = require('../services/passwordService');

const router = express.Router();
const DASHBOARDS = {
  ADMIN: '/admin.html',
  DOCTOR: '/doctor.html',
  NURSE: '/nurse.html',
  EMERGENCY_STAFF: '/emergency.html',
  RECEPTIONIST: '/receptionist.html',
  BLOOD_BANK_STAFF: '/blood-bank.html'
};

router.post('/staff/login', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!email || !password) return res.status(400).json({ error: 'Work email and password are required.' });
    const [rows] = await db.execute(
      'SELECT id, name, email, role, password_hash FROM staff WHERE email = ? AND active = 1',
      [email]
    );
    if (!rows.length || !(await bcrypt.compare(password, rows[0].password_hash))) {
      return res.status(401).json({ error: 'Invalid work email or password.' });
    }
    const staff = rows[0];
    const user = { id: staff.id, name: staff.name, email: staff.email, role: staff.role };
    res.set('Cache-Control', 'no-store');
    res.json({ token: createAccessToken(user, 'STAFF'), user, redirect: DASHBOARDS[staff.role] });
  } catch (error) {
    next(error);
  }
});

router.post('/patient/login', async (req, res, next) => {
  try {
    const patientCode = String(req.body.patientId || '').trim().toUpperCase();
    const password = String(req.body.password || '');
    if (!patientCode || !password) return res.status(400).json({ error: 'Patient ID and password are required.' });
    const [rows] = await db.execute(
      'SELECT id, patient_code, name, password_hash FROM patients WHERE patient_code = ? AND active = 1',
      [patientCode]
    );
    if (!rows.length || !(await bcrypt.compare(password, rows[0].password_hash))) {
      return res.status(401).json({ error: 'Invalid patient ID or password.' });
    }
    const patient = rows[0];
    const user = { id: patient.id, patientCode: patient.patient_code, name: patient.name };
    res.set('Cache-Control', 'no-store');
    res.json({ token: createAccessToken(user, 'PATIENT'), user, redirect: '/patient.html' });
  } catch (error) {
    next(error);
  }
});

router.get('/staff/me', requireStaff, (req, res) => res.json({ user: req.auth.staff }));
router.get('/patient/me', requirePatient, (req, res) => res.json({ user: req.auth.patient }));

router.patch('/password', authenticateAny, async (req, res, next) => {
  try {
    const account = req.auth.staff || req.auth.patient;
    await passwordService.changePassword(
      req.auth.kind,
      account.id,
      req.body.currentPassword,
      req.body.newPassword
    );
    res.json({ message: 'Password changed successfully.' });
  } catch (error) {
    if (error.message.startsWith('Password') || error.message.startsWith('Enter your') ||
        error.message.startsWith('Current password')) {
      return res.status(400).json({ error: error.message });
    }
    if (error.message.startsWith('Account not found')) {
      return res.status(401).json({ error: error.message });
    }
    next(error);
  }
});

router.post('/password-reset/request', async (req, res, next) => {
  try {
    await passwordService.requestPasswordReset(req.body.portal, req.body.email, req.ip);
    res.status(202).json({
      message: 'If an active account has that email, a verification code will be sent.'
    });
  } catch (error) {
    if (error.message.startsWith('Choose a valid') || error.message.startsWith('Enter a valid email')) {
      return res.status(400).json({ error: error.message });
    }
    if (error.code === 'EMAIL_NOT_CONFIGURED') {
      return res.status(503).json({ error: error.message });
    }
    if (error.code === 'EMAIL_DELIVERY_FAILED') {
      console.error('Password reset email delivery failed:', error.message);
      return res.status(502).json({ error: 'The verification email could not be sent. Check the SMTP settings and try again.' });
    }
    next(error);
  }
});

router.post('/password-reset/confirm', async (req, res, next) => {
  try {
    await passwordService.resetPassword(
      req.body.portal,
      req.body.email,
      req.body.code,
      req.body.newPassword
    );
    res.json({ message: 'Password reset successfully. You can now sign in with your new password.' });
  } catch (error) {
    if (error.message.startsWith('Choose a valid')) {
      return res.status(400).json({ error: error.message });
    }
    if (error.message.startsWith('Password')) {
      return res.status(400).json({ error: error.message });
    }
    if (error.message.startsWith('Invalid or expired verification code')) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.post('/logout', (req, res) => res.json({ message: 'Signed out.' }));

module.exports = router;