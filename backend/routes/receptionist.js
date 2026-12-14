const express = require('express');
const roleQueue = require('./roleQueue');
const workflow = require('../services/workflowService');
const bedWorkflow = require('../services/bedWorkflowService');
const appointmentService = require('../services/appointmentService');
const admissionService = require('../services/admissionService');
const db = require('../config/db');
const liveUpdates = require('../services/liveUpdateService');
const router = express.Router();

router.use(roleQueue('RECEPTIONIST'));

router.get('/overview', async (req, res, next) => {
  try {
    res.json({ overview: await workflow.getReceptionOverview(req.auth.staff.id) });
  } catch (error) {
    next(error);
  }
});

router.get('/patients', async (req, res, next) => {
  try {
    res.json({ patients: await workflow.listPatientsForReception() });
  } catch (error) {
    next(error);
  }
});

router.get('/emergency-patients', async (req, res, next) => {
  try {
    res.json({ patients: await workflow.listEmergencyPatientsForReception() });
  } catch (error) {
    next(error);
  }
});

router.get('/doctors', async (req, res, next) => {
  try {
    const [doctors] = await db.execute(
      "SELECT id, name FROM staff WHERE role = 'DOCTOR' AND active = 1 ORDER BY name"
    );
    res.json({ doctors });
  } catch (error) {
    next(error);
  }
});

router.get('/wards', async (req, res, next) => {
  try {
    res.json({ wards: await workflow.listWardAvailability() });
  } catch (error) {
    next(error);
  }
});

router.get('/beds', async (req, res, next) => {
  try {
    res.json({ beds: await bedWorkflow.listBeds() });
  } catch (error) {
    next(error);
  }
});

router.get('/allocation-options', async (req, res, next) => {
  try {
    res.json(await admissionService.listAllocationOptions());
  } catch (error) {
    next(error);
  }
});

router.post('/allocations', async (req, res, next) => {
  try {
    const result = await admissionService.allocatePatient(req.body.patientId, req.body, req.auth.staff);
    res.status(201).json(result);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'That bed was just allocated to another patient.' });
    next(error);
  }
});

router.post('/patients/:id/transfer', async (req, res, next) => {
  try {
    res.status(201).json(await admissionService.transferPatient(req.params.id, req.body, req.auth.staff));
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'That destination bed was just allocated to another patient.' });
    }
    next(error);
  }
});

router.get('/patients/:id/bed-history', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ error: 'Provide a valid patient ID.' });
    }
    res.json(await bedWorkflow.listPatientBedHistory(id));
  } catch (error) {
    next(error);
  }
});

router.get('/appointments', async (req, res, next) => {
  try {
    res.json({ appointments: await appointmentService.listForReception() });
  } catch (error) {
    next(error);
  }
});

router.get('/appointments/availability', async (req, res, next) => {
  try {
    res.json({
      slots: await appointmentService.listAvailableSlots(req.query.doctorId, req.query.from)
    });
  } catch (error) {
    if (/valid doctor|active|date and time|future/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.post('/appointments', async (req, res, next) => {
  try {
    const result = await appointmentService.requestAppointment(req.body.patientId, {
      id: req.auth.staff.id,
      name: req.auth.staff.name,
      role: req.auth.staff.role
    }, req.body);
    res.status(result.duplicate ? 200 : 202).json(result);
  } catch (error) {
    if (/valid patient ID|valid doctor|Only receptionists|request identifier|preferred appointment|future|Patient was not found|Assign the selected doctor|active emergency|No suitable appointment slot|instructions/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'An appointment request with those details already exists.' });
    }
    next(error);
  }
});

router.post('/patients', async (req, res, next) => {
  try {
    const patient = await workflow.registerPatient(req.body, {
      type: 'STAFF',
      id: req.auth.staff.id,
      name: req.auth.staff.name,
      role: req.auth.staff.role
    });
    res.status(201).json({ patient });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'A patient with that email is already registered.' });
    if (/Patient name|patient email|Mobile number|Address|date of birth|gender|blood group|Emergency contact|patient category|VIP status|Emergency registrations|Choose a valid doctor|selected doctor/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.patch('/patients/:id/category', async (req, res, next) => {
  try {
    res.json(await workflow.updatePatientCategory(req.params.id, req.body.patientCategory, {
      type: 'STAFF',
      id: req.auth.staff.id,
      name: req.auth.staff.name,
      role: req.auth.staff.role
    }));
  } catch (error) {
    if (/valid patient ID|valid patient category|Only receptionists|Patient was not found/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.patch('/patients/:id', async (req, res, next) => {
  try {
    res.json(await workflow.updatePatientDemographics(req.params.id, req.body, {
      type: 'STAFF', id: req.auth.staff.id
    }));
  } catch (error) {
    if (/Patient name|patient email|Mobile number|Address|date of birth|gender|blood group|Emergency contact|valid patient ID|Patient was not found/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'That patient email is already registered.' });
    next(error);
  }
});

router.post('/beds/assignments', async (req, res, next) => {
  try {
    res.status(201).json(await bedWorkflow.assignBed(
      req.body.bedId, req.body.patientId, req.auth.staff, req.body.notes
    ));
  } catch (error) {
    if (/valid patient and bed|Bed was not found|Patient was not found|not available|current bed|active assignment|Handover notes/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.patch('/patients/:id/assignments', async (req, res, next) => {
  if (Object.hasOwn(req.body, 'ward') || Object.hasOwn(req.body, 'bed')) {
    return res.status(400).json({ error: 'Use the bed assignment workflow to allocate a configured bed.' });
  }
  try {
    const result = await workflow.assignPatient(req.params.id, req.body, {
      type: 'STAFF',
      id: req.auth.staff.id
    });
    if (result.resourcesUpdated) {
      liveUpdates.publishUpdate({
        type: 'RESOURCE_UPDATED',
        roles: ['ADMIN', 'DOCTOR', 'NURSE', 'EMERGENCY_STAFF', 'RECEPTIONIST']
      });
    }
    res.json(result);
  } catch (error) {
    if (/valid patient ID|valid doctor|selected doctor|required|at least one assignment|Patient was not found|bed is already assigned|No available bed inventory/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

module.exports = router;