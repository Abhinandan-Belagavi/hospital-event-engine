const express = require('express');
const { requireStaff, requirePatient } = require('../middleware/auth');
const db = require('../config/db');
const liveUpdates = require('../services/liveUpdateService');

const router = express.Router();

function stream(req, res, principal) {
  res.status(200);
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders();
  res.write('retry: 3000\n: connected\n\n');

  const unsubscribe = liveUpdates.subscribe({
    kind: principal.kind.toLowerCase(),
    id: principal.id,
    role: principal.role,
    response: res
  });
  let checkingAccount = false;
  const closeStream = () => {
    if (!res.writableEnded) res.end();
  };
  const expiryTimer = setTimeout(closeStream, Math.max(0, req.auth.expiresAt - Date.now()));
  const heartbeat = setInterval(async () => {
    if (checkingAccount || res.writableEnded) return;
    checkingAccount = true;
    try {
      const [rows] = await db.execute(
        principal.kind === 'PATIENT'
          ? 'SELECT active FROM patients WHERE id = ?'
          : 'SELECT active, role FROM staff WHERE id = ?',
        [principal.id]
      );
      const account = rows[0];
      if (!account || !account.active || (principal.role && account.role !== principal.role)) {
        closeStream();
        return;
      }
      res.write(': keepalive\n\n');
    } catch (error) {
      res.destroy(error);
    } finally {
      checkingAccount = false;
    }
  }, 10000);
  res.on('close', () => {
    clearTimeout(expiryTimer);
    clearInterval(heartbeat);
    unsubscribe();
  });
}

router.get('/staff', requireStaff, (req, res) => {
  stream(req, res, { kind: 'STAFF', ...req.auth.staff });
});

router.get('/patient', requirePatient, (req, res) => {
  stream(req, res, { kind: 'PATIENT', ...req.auth.patient });
});

module.exports = router;
