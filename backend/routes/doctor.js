const express = require('express');
const roleQueue = require('./roleQueue');
const workflow = require('../services/workflowService');
const appointments = require('../services/appointmentService');
const router = express.Router();

router.use(roleQueue('DOCTOR'));

router.get('/patients', async (req, res, next) => {
  try {
    res.json({ patients: await workflow.listPatientsForDoctor(req.auth.staff.id) });
  } catch (error) {
    next(error);
  }
});

router.get('/patients/:id', async (req, res, next) => {
  try {
    res.json({ patient: await workflow.getPatientDetailsForDoctor(req.params.id, req.auth.staff.id) });
  } catch (error) {
    if (/valid patient ID|not found or is not assigned/.test(error.message)) {
      return res.status(404).json({ error: error.message });
    }
    next(error);
  }
});

router.get('/blood-tests', async (req, res, next) => {
  try {
    res.json({ tests: await workflow.listBloodTests('DOCTOR', req.auth.staff.id) });
  } catch (error) {
    next(error);
  }
});

router.get('/appointments', async (req, res, next) => {
  try {
    res.json({ appointments: await appointments.listForDoctor(req.auth.staff.id) });
  } catch (error) {
    next(error);
  }
});

router.get('/patients/:id/consultations', async (req, res, next) => {
  try {
    res.json({ consultations: await appointments.listConsultations(req.params.id, req.auth.staff.id) });
  } catch (error) {
    if (/valid patient ID|not found or is not assigned/.test(error.message)) return res.status(404).json({ error: error.message });
    next(error);
  }
});

router.post('/patients/:id/consultations', async (req, res, next) => {
  try {
    res.status(201).json(await appointments.createConsultation(req.params.id, req.auth.staff, req.body));
  } catch (error) {
    if (/valid patient ID|Consultation notes|Consultation clinical fields|consultation date and time|appointment date and time|must be in the future|instructions|Follow-up appointment selection|consultation request identifier|not found or is not assigned/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.post('/patients/:id/appointments', async (req, res, next) => {
  try {
    res.status(201).json(await appointments.createAppointment(req.params.id, req.auth.staff, req.body));
  } catch (error) {
    if (/valid patient ID|appointment date and time|must be in the future|instructions|valid consultation|Consultation was not found|appointment request identifier|An active appointment already exists|not found or is not assigned/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.patch('/appointments/:id', async (req, res, next) => {
  try {
    res.json(await appointments.rescheduleAppointment(req.params.id, req.auth.staff, req.body));
  } catch (error) {
    if (/valid appointment ID|appointment date and time|must be in the future|instructions|not found or is not assigned|Only an active appointment/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.post('/appointments/:id/cancel', async (req, res, next) => {
  try {
    res.json(await appointments.cancelAppointment(req.params.id, req.auth.staff));
  } catch (error) {
    if (/valid appointment ID|not found or is not assigned|Only an active appointment/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.post('/patients/:id/blood-tests', async (req, res, next) => {
  try {
    res.status(201).json(await workflow.requestBloodTest(req.params.id, req.auth.staff, req.body));
  } catch (error) {
    if (/Test name|valid blood test ID|not found or is not assigned/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

const bloodService = require('../services/bloodService');

router.get('/blood-requests', async (req, res, next) => {
  try {
    res.json({ requests: await bloodService.listBloodRequests('DOCTOR', req.auth.staff.id, req.query) });
  } catch (error) {
    next(error);
  }
});

router.post('/patients/:id/blood-requests', async (req, res, next) => {
  try {
    const result = await bloodService.createBloodRequest(req.params.id, req.auth.staff, req.body);
    res.status(201).json(result);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

router.post('/blood-requests/:id/cancel', async (req, res, next) => {
  try {
    res.json(await bloodService.cancelBloodRequest(req.params.id, req.auth.staff, req.body));
  } catch (error) {
    if (error.message.includes('not found')) return res.status(404).json({ error: error.message });
    if (error.statusCode === 403) return res.status(403).json({ error: error.message });
    return res.status(400).json({ error: error.message });
  }
});

router.post('/blood-requests/:id/review', async (req, res, next) => {
  try {
    const result = await bloodService.doctorReviewResult(req.params.id, req.auth.staff, req.body);
    res.json(result);
  } catch (error) {
    if (error.message.includes('not found')) return res.status(404).json({ error: error.message });
    return res.status(400).json({ error: error.message });
  }
});

router.get('/blood-inventory/availability', async (req, res, next) => {
  try {
    const summary = await bloodService.getInventorySummary();
    res.json({
      stockByGroup: summary.stockByGroup.map(item => ({
        blood_group: item.blood_group,
        component_type: item.component_type,
        available: item.available,
        reserved: item.reserved
      })),
      totals: { available: summary.totals.available || 0 }
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;