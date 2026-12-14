const express = require('express');
const { isEmailConfigured, sendNotificationEmail } = require('../services/emailService');

const router = express.Router();

router.post('/test-email', async (req, res) => {
  console.log('[EMAIL TEST] Starting...');
  const configured = isEmailConfigured();
  const recipient = process.env.DEMO_PATIENT_EMAIL;
  console.log(`[EMAIL TEST] SMTP configured: ${configured ? 'YES' : 'NO'}`);
  console.log(`[EMAIL TEST] Sending to: ${recipient || '(not configured)'}`);

  try {
    if (!configured) {
      const error = new Error('SMTP settings are incomplete. Check the SMTP settings in .env.');
      error.code = 'EMAIL_NOT_CONFIGURED';
      throw error;
    }
    if (!recipient) {
      const error = new Error('DEMO_PATIENT_EMAIL is not configured in .env.');
      error.code = 'EMAIL_TEST_RECIPIENT_NOT_CONFIGURED';
      throw error;
    }

    await sendNotificationEmail({
      to: recipient,
      subject: 'Hospital Event Engine email test',
      text: 'This is a test email from the Hospital Event Engine development server.'
    });
    console.log('[EMAIL TEST] SUCCESS');
    return res.json({ success: true, message: 'Test email sent successfully.' });
  } catch (error) {
    const safeDetail = value => {
      const detail = String(value || 'N/A');
      const password = process.env.SMTP_PASSWORD;
      return password ? detail.split(password).join('[REDACTED]') : detail;
    };
    console.error('[EMAIL TEST] FAILED');
    console.error('Error message:', safeDetail(error.message));
    console.error('Error code:', safeDetail(error.code));
    console.error('Error response:', safeDetail(error.response));
    const status = error.code === 'EMAIL_NOT_CONFIGURED' ||
      error.code === 'EMAIL_TEST_RECIPIENT_NOT_CONFIGURED' ? 503 : 502;
    return res.status(status).json({ success: false, error: safeDetail(error.message) });
  }
});

module.exports = router;
