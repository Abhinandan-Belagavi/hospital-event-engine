const nodemailer = require('nodemailer');

let transporter;

function getTransporter() {
  if (!isEmailConfigured()) {
    const error = new Error('Email is not configured. Check the SMTP settings in .env.');
    error.code = 'EMAIL_NOT_CONFIGURED';
    throw error;
  }
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT),
      secure: process.env.SMTP_SECURE === 'true',
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD },
      // Bounded timeouts keep a hung SMTP server from stalling the serial
      // background email queue indefinitely.
      connectionTimeout: Number(process.env.SMTP_CONNECTION_TIMEOUT_MS || 10000),
      greetingTimeout: Number(process.env.SMTP_GREETING_TIMEOUT_MS || 10000),
      socketTimeout: Number(process.env.SMTP_SOCKET_TIMEOUT_MS || 20000)
    });

    if (process.env.NODE_ENV === 'development') {
      transporter.verify(error => {
        if (error) {
          console.error('SMTP CONNECTION FAILED');
          logEmailError(error);
        } else {
          console.log('SMTP CONNECTION SUCCESSFUL');
        }
      });
    }
  }
  return transporter;
}

function isEmailConfigured() {
  return Boolean(process.env.SMTP_HOST && Number.isInteger(Number(process.env.SMTP_PORT)) &&
    Number(process.env.SMTP_PORT) > 0 && process.env.SMTP_USER && process.env.SMTP_PASSWORD &&
    process.env.SMTP_PASSWORD !== 'your-gmail-app-password' &&
    process.env.SMTP_PASSWORD !== '<my Gmail App Password>');
}

function safeEmailDetail(value) {
  const detail = String(value || 'N/A');
  const password = process.env.SMTP_PASSWORD;
  return password ? detail.split(password).join('[REDACTED]') : detail;
}

function logEmailError(error) {
  console.error('Message:', safeEmailDetail(error.message));
  console.error('Code:', safeEmailDetail(error.code));
  console.error('Response:', safeEmailDetail(error.response));
}

async function sendNotificationEmail({ to, subject, text }) {
  try {
    const info = await getTransporter().sendMail({
      from: process.env.EMAIL_FROM || process.env.SMTP_USER,
      to,
      subject,
      text
    });
    console.log('EMAIL SENT SUCCESSFULLY');
    console.log('Message ID:', info.messageId);
    return info;
  } catch (error) {
    console.error('EMAIL SENDING FAILED');
    logEmailError(error);
    throw error;
  }
}

async function sendStaffCredentialsEmail({ to, name, role, password }) {
  return sendNotificationEmail({
    to,
    subject: 'Hospital Event Engine - Staff Account Created',
    text: `Hello ${name},\n\nYour ${role.replaceAll('_', ' ').toLowerCase()} staff account has been created.\nRole: ${role.replaceAll('_', ' ')}\nWork email / login email: ${to}\nTemporary password: ${password}\nStaff login page: /staff-login.html\n\nPlease sign in and change your temporary password after your first login.`
  });
}

async function sendStaffRoleChangeEmail({ to, name, previousRole, role }) {
  return sendNotificationEmail({
    to,
    subject: 'Hospital Event Engine - Staff Role Updated',
    text: `Hello ${name},\n\nYour staff role has been updated.\nPrevious role: ${previousRole.replaceAll('_', ' ')}\nNew role: ${role.replaceAll('_', ' ')}\n\nYour access will reflect the new role the next time you sign in.\nStaff login page: /staff-login.html`
  });
}

async function sendPatientCredentialsEmail({ to, name, patientCode, password }) {
  return sendNotificationEmail({
    to,
    subject: 'Hospital Event Engine - Patient Account Created',
    text: `Hello ${name},\n\nYour patient portal account has been created.\nPatient ID: ${patientCode}\nTemporary password: ${password}\nPatient login page: /patient-login.html\n\nPlease sign in and change your temporary password after your first login.`
  });
}

if (process.env.NODE_ENV === 'development' && isEmailConfigured()) {
  getTransporter();
}

module.exports = {
  isEmailConfigured, sendNotificationEmail, sendStaffCredentialsEmail,
  sendStaffRoleChangeEmail, sendPatientCredentialsEmail
};