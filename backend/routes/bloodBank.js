const express = require('express');
const { requireStaff } = require('../middleware/auth');
const allowRoles = require('../middleware/role');
const bloodService = require('../services/bloodService');
const eventService = require('../services/eventService');

const router = express.Router();

router.use(requireStaff, allowRoles('BLOOD_BANK_STAFF', 'ADMIN'));

router.get('/overview', async (req, res, next) => {
  try {
    res.json(await bloodService.getBloodBankOverview());
  } catch (error) {
    next(error);
  }
});

// Event queue endpoints for role dashboard
router.get('/events', async (req, res, next) => {
  try {
    const events = await eventService.listForRole(
      'BLOOD_BANK_STAFF',
      req.auth.staff.role === 'ADMIN',
      req.auth.staff.id
    );
    res.json({ events });
  } catch (error) {
    next(error);
  }
});

router.patch('/events/:id/status', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid event ID.' });
    await eventService.updateStatus(
      id,
      String(req.body.status || '').toUpperCase(),
      'BLOOD_BANK_STAFF',
      req.auth.staff.role === 'ADMIN',
      req.auth.staff.id
    );
    res.json({ message: 'Event status updated.' });
  } catch (error) {
    if (error.message.startsWith('Choose') || error.message.startsWith('Event not found')) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

// Blood requests
router.get('/requests', async (req, res, next) => {
  try {
    const requests = await bloodService.listBloodRequests(
      req.auth.staff.role,
      req.auth.staff.id,
      req.query
    );
    res.json({ requests });
  } catch (error) {
    next(error);
  }
});

router.get('/requests/:id', async (req, res, next) => {
  try {
    const details = await bloodService.getBloodRequestDetails(req.params.id);
    res.json(details);
  } catch (error) {
    if (error.message.includes('not found')) return res.status(404).json({ error: error.message });
    next(error);
  }
});

router.post('/requests/:id/receive', async (req, res, next) => {
  try {
    const result = await bloodService.bloodBankReceiveSample(req.params.id, req.auth.staff, req.body);
    res.json(result);
  } catch (error) {
    if (error.message.includes('not found')) return res.status(404).json({ error: error.message });
    return res.status(400).json({ error: error.message });
  }
});

router.post('/requests/:id/start-test', async (req, res, next) => {
  try {
    const result = await bloodService.bloodBankStartTesting(req.params.id, req.auth.staff);
    res.json(result);
  } catch (error) {
    if (error.message.includes('not found')) return res.status(404).json({ error: error.message });
    return res.status(400).json({ error: error.message });
  }
});

router.post('/requests/:id/draft-result', async (req, res, next) => {
  try {
    const result = await bloodService.bloodBankSaveDraftResult(req.params.id, req.auth.staff, req.body);
    res.json(result);
  } catch (error) {
    if (error.message.includes('not found')) return res.status(404).json({ error: error.message });
    return res.status(400).json({ error: error.message });
  }
});

router.post('/requests/:id/publish-result', async (req, res, next) => {
  try {
    const result = await bloodService.bloodBankPublishResult(req.params.id, req.auth.staff, req.body);
    res.json(result);
  } catch (error) {
    if (error.message.includes('not found')) return res.status(404).json({ error: error.message });
    return res.status(400).json({ error: error.message });
  }
});

// Blood Inventory endpoints
router.get('/inventory', async (req, res, next) => {
  try {
    const units = await bloodService.listInventoryUnits(req.query);
    res.json({ units });
  } catch (error) {
    next(error);
  }
});

router.post('/inventory', async (req, res, next) => {
  try {
    const result = await bloodService.addInventoryUnit(req.auth.staff, req.body);
    res.status(201).json(result);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

router.patch('/inventory/:id', async (req, res, next) => {
  try {
    const result = await bloodService.updateInventoryStorage(req.params.id, req.auth.staff, req.body);
    res.json(result);
  } catch (error) {
    if (error.message.includes('not found')) return res.status(404).json({ error: error.message });
    return res.status(400).json({ error: error.message });
  }
});

router.post('/inventory/:id/reserve', async (req, res, next) => {
  try {
    const result = await bloodService.reserveInventoryUnit(req.params.id, req.auth.staff, req.body);
    res.json(result);
  } catch (error) {
    if (error.message.includes('not found')) return res.status(404).json({ error: error.message });
    return res.status(400).json({ error: error.message });
  }
});

router.post('/inventory/:id/release-reservation', async (req, res, next) => {
  try {
    const result = await bloodService.releaseReservation(req.params.id, req.auth.staff, req.body.notes);
    res.json(result);
  } catch (error) {
    if (error.message.includes('not found')) return res.status(404).json({ error: error.message });
    return res.status(400).json({ error: error.message });
  }
});

router.post('/inventory/:id/issue', async (req, res, next) => {
  try {
    const result = await bloodService.issueInventoryUnit(req.params.id, req.auth.staff, req.body);
    res.json(result);
  } catch (error) {
    if (error.message.includes('not found')) return res.status(404).json({ error: error.message });
    return res.status(400).json({ error: error.message });
  }
});

router.post('/inventory/:id/discard', async (req, res, next) => {
  try {
    const result = await bloodService.discardOrQuarantineUnit(req.params.id, req.auth.staff, req.body);
    res.json(result);
  } catch (error) {
    if (error.message.includes('not found')) return res.status(404).json({ error: error.message });
    return res.status(400).json({ error: error.message });
  }
});

router.get('/inventory/summary', async (req, res, next) => {
  try {
    const summary = await bloodService.getInventorySummary();
    res.json(summary);
  } catch (error) {
    next(error);
  }
});

router.get('/inventory/transactions', async (req, res, next) => {
  try {
    const transactions = await bloodService.listInventoryTransactions(req.query.unitId);
    res.json({ transactions });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
