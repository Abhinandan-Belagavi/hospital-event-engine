const express = require('express');
const roleQueue = require('./roleQueue');
const workflow = require('../services/workflowService');
const bedWorkflow = require('../services/bedWorkflowService');
const nurseAccess = require('../services/nurseAccessService');
const router = express.Router();

router.use(roleQueue('NURSE'));

function denyUnlessAuthorized(res, error, next) {
  if (error && error.statusCode) return res.status(error.statusCode).json({ error: error.message });
  next(error);
}

router.get('/patients', async (req, res, next) => {
  try {
    res.json({ patients: await workflow.listPatientsForNurse(req.auth.staff.id) });
  } catch (error) {
    next(error);
  }
});

router.get('/patients/:id', async (req, res, next) => {
  try {
    res.json({ patient: await nurseAccess.getPatientDetailsForNurse(req.auth.staff.id, req.params.id) });
  } catch (error) {
    denyUnlessAuthorized(res, error, next);
  }
});

router.get('/assignments', async (req, res, next) => {
  try {
    res.json({ assignments: await nurseAccess.listAssignmentsForNurse(req.auth.staff.id) });
  } catch (error) {
    next(error);
  }
});

router.get('/beds', async (req, res, next) => {
  try {
    res.json({ beds: await nurseAccess.listBedsForNurse(req.auth.staff.id) });
  } catch (error) {
    next(error);
  }
});

router.get('/patients-awaiting-bed', async (req, res, next) => {
  try {
    res.json({ patients: await workflow.listPatientsAwaitingBed() });
  } catch (error) {
    next(error);
  }
});

router.get('/patients/:id/bed-history', async (req, res, next) => {
  try {
    const patientId = Number(req.params.id);
    if (!Number.isInteger(patientId) || patientId < 1) return res.status(400).json({ error: 'Invalid patient ID.' });
    await nurseAccess.assertNursePatientAccess(req.auth.staff.id, patientId);
    res.json({ history: await bedWorkflow.listPatientBedHistory(patientId) });
  } catch (error) {
    denyUnlessAuthorized(res, error, next);
  }
});

router.post('/beds/assignments', async (req, res, next) => {
  try {
    await nurseAccess.assertNurseBedAccess(req.auth.staff.id, req.body.bedId);
    res.status(201).json(await bedWorkflow.assignBed(
      req.body.bedId, req.body.patientId, req.auth.staff, req.body.notes
    ));
  } catch (error) {
    if (error.statusCode) return denyUnlessAuthorized(res, error, next);
    if (/valid patient and bed|Bed was not found|Patient was not found|not available|current bed|active assignment|Handover notes/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.post('/beds/:id/vacate', async (req, res, next) => {
  try {
    await nurseAccess.assertNurseBedAccess(req.auth.staff.id, req.params.id);
    res.json(await bedWorkflow.vacateBed(req.params.id, req.auth.staff, {
      discharge: req.body.discharge !== false, notes: req.body.notes
    }));
  } catch (error) {
    if (error.statusCode) return denyUnlessAuthorized(res, error, next);
    if (/valid bed ID|occupied bed|Handover notes|Discharge status/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.post('/beds/:id/cleaning', async (req, res, next) => {
  try {
    await nurseAccess.assertNurseBedAccess(req.auth.staff.id, req.params.id);
    res.json(await bedWorkflow.requireCleaning(req.params.id, req.auth.staff, req.body.notes));
  } catch (error) {
    if (error.statusCode) return denyUnlessAuthorized(res, error, next);
    if (/valid bed ID|vacating bed|Notes must/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.post('/beds/:id/available', async (req, res, next) => {
  try {
    await nurseAccess.assertNurseBedAccess(req.auth.staff.id, req.params.id);
    res.json(await bedWorkflow.markAvailable(req.params.id, req.auth.staff, req.body.notes));
  } catch (error) {
    if (error.statusCode) return denyUnlessAuthorized(res, error, next);
    if (/valid bed ID|complete the cleaning clearance|Notes must/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.get('/blood-tests', async (req, res, next) => {
  try {
    res.json({ tests: await workflow.listBloodTests('NURSE', req.auth.staff.id) });
  } catch (error) {
    next(error);
  }
});

router.patch('/blood-tests/:id', async (req, res, next) => {
  try {
    const result = await workflow.updateBloodTest(
      req.params.id,
      req.auth.staff,
      String(req.body.status || '').toUpperCase(),
      req.body.result
    );
    res.json(result);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    if (/blood test ID|valid next blood test status|not found or the workflow|Result is required/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

const bloodService = require('../services/bloodService');

router.get('/blood-requests', async (req, res, next) => {
  try {
    res.json({ requests: await bloodService.listBloodRequests('NURSE', req.auth.staff.id, req.query) });
  } catch (error) {
    next(error);
  }
});

router.post('/blood-requests/:id/start-collection', async (req, res, next) => {
  try {
    const result = await bloodService.nurseStartCollection(req.params.id, req.auth.staff, req.body.notes);
    res.json(result);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    if (error.message.includes('not found')) return res.status(404).json({ error: error.message });
    return res.status(400).json({ error: error.message });
  }
});

router.post('/blood-requests/:id/collect', async (req, res, next) => {
  try {
    const result = await bloodService.nurseRecordCollection(req.params.id, req.auth.staff, req.body);
    res.json(result);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    if (error.message.includes('not found')) return res.status(404).json({ error: error.message });
    return res.status(400).json({ error: error.message });
  }
});

router.post('/blood-requests/:id/dispatch', async (req, res, next) => {
  try {
    const result = await bloodService.nurseDispatchSample(req.params.id, req.auth.staff);
    res.json(result);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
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