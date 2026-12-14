const express = require('express');
const { requirePatient } = require('../middleware/auth');
const db = require('../config/db');
const { createEvent } = require('../services/eventService');
const workflow = require('../services/workflowService');
const notificationService = require('../services/notificationService');
const appointmentService = require('../services/appointmentService');

const router = express.Router();
router.use(requirePatient);

router.get('/events', async (req, res, next) => {
  try {
    const [events] = await db.execute(
      `SELECT id, event_type, summary, priority, status, created_at, updated_at
       FROM events WHERE patient_id = ? ORDER BY created_at DESC LIMIT 100`,
      [req.auth.patient.id]
    );
    res.json({ events });
  } catch (error) {
    next(error);
  }
});

router.get('/profile', async (req, res, next) => {
  try {
    const [rows] = await db.execute(
      `SELECT patient_code, name, email, mobile_number, address, date_of_birth,
              gender, blood_group, emergency_contact, created_at
       FROM patients WHERE id = ? AND active = 1`,
      [req.auth.patient.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Patient profile was not found.' });
    res.json({ profile: rows[0] });
  } catch (error) {
    next(error);
  }
});

router.get('/appointments', async (req, res, next) => {
  try {
    res.json({ appointments: await appointmentService.listForPatient(req.auth.patient.id) });
  } catch (error) {
    next(error);
  }
});

router.get('/workflow', async (req, res, next) => {
  try {
    res.json(await workflow.getPatientWorkflow(req.auth.patient.id));
  } catch (error) {
    next(error);
  }
});

router.get('/notifications', async (req, res, next) => {
  try {
    res.json({
      notifications: await notificationService.listForPatient(
        req.auth.patient.id,
        req.query.unread === 'true'
      )
    });
  } catch (error) {
    next(error);
  }
});

router.patch('/notifications/:id/read', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid notification ID.' });
    const updated = await notificationService.markPatientRead(req.auth.patient.id, id);
    if (!updated) return res.status(404).json({ error: 'Notification not found.' });
    res.json({ message: 'Notification marked as read.' });
  } catch (error) {
    next(error);
  }
});

router.post('/appointments', async (req, res, next) => {
  try {
    const event = await createEvent({
      eventType: 'APPOINTMENT_REQUEST',
      summary: req.body.summary,
      priority: 'NORMAL',
      patientId: req.auth.patient.id
    }, { type: 'PATIENT', id: req.auth.patient.id });
    res.status(201).json({ event });
  } catch (error) {
    if (error.message.startsWith('Choose') || error.message.startsWith('Summary') || error.message.startsWith('Patient')) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

module.exports = router;