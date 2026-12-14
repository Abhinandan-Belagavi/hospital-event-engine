require('dotenv').config();

const bcrypt = require('bcrypt');
const db = require('./config/db');

const adminAccount = [
  process.env.ADMIN_NAME || 'System Administrator',
  (process.env.ADMIN_EMAIL || 'admin@hospital.local').trim().toLowerCase(),
  'ADMIN',
  process.env.ADMIN_PASSWORD || 'AdminPass123!'
];
const staffAccounts = [
  adminAccount,
  ['Dr. Maya Patel', 'doctor@hospital.local', 'DOCTOR', 'DoctorPass123!'],
  ['Nurse Arjun Rao', 'nurse@hospital.local', 'NURSE', 'NursePass123!'],
  ['Emergency Desk', 'emergency@hospital.local', 'EMERGENCY_STAFF', 'EmergencyPass123!'],
  ['Front Desk', 'reception@hospital.local', 'RECEPTIONIST', 'ReceptionPass123!'],
  ['Blood Bank Desk', 'bloodbank@hospital.local', 'BLOOD_BANK_STAFF', 'BloodPass123!']
];

async function seed() {
  if (adminAccount[0].trim().length < 2 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminAccount[1]) ||
      adminAccount[3].length < 8 ||
      Buffer.byteLength(adminAccount[3], 'utf8') > 72) {
    throw new Error('ADMIN_NAME, ADMIN_EMAIL, or ADMIN_PASSWORD is invalid. Use an 8–72 byte password.');
  }

  for (const [name, email, role, password] of staffAccounts) {
    const hash = await bcrypt.hash(password, 12);
    if (role === 'ADMIN') {
      await db.execute(
        `INSERT INTO staff (name, email, role, password_hash) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE name = VALUES(name), role = VALUES(role),
         password_hash = VALUES(password_hash), active = TRUE`,
        [name, email, role, hash]
      );
    } else {
      await db.execute(
        'INSERT INTO staff (name, email, role, password_hash) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE email = email',
        [name, email, role, hash]
      );
    }
  }
  if (adminAccount[1] !== 'admin@hospital.local') {
    await db.execute('UPDATE staff SET active = FALSE WHERE email = ?', ['admin@hospital.local']);
  }
  const patientHash = await bcrypt.hash('PatientPass123!', 12);
  await db.execute(
    `INSERT INTO patients (patient_code, name, email, password_hash) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE email = COALESCE(VALUES(email), email)`,
    ['PAT-1001', 'Jamie Morgan', process.env.DEMO_PATIENT_EMAIL || null, patientHash]
  );
  console.log('Demo accounts are ready. Change demo passwords before any non-local deployment.');
}

seed()
  .catch(error => {
    console.error('Database seed failed:', error);
    process.exitCode = 1;
  })
  .finally(() => db.end());
