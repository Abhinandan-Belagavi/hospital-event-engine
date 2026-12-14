const express = require('express');
const { requireStaff } = require('../middleware/auth');
const eventService = require('../services/eventService');

const router = express.Router();

router.get('/', requireStaff, async (req, res, next) => {
  try {
    const isAdmin = req.auth.staff.role === 'ADMIN';
    res.json({ events: await eventService.listForRole(req.auth.staff.role, isAdmin, req.auth.staff.id) });
  } catch (error) {
    next(error);
  }
});

router.post('/', requireStaff, async (req, res, next) => {
  try {
    const event = await eventService.createEvent(req.body, {
      type: 'STAFF',
      id: req.auth.staff.id,
      role: req.auth.staff.role
    });
    res.status(201).json({ event });
  } catch (error) {
    if (error.message.startsWith('Choose') || error.message.startsWith('Summary') || error.message.startsWith('Patient')) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.patch('/:id/status', requireStaff, async (req, res, next) => {
  try {
    const eventId = Number(req.params.id);
    if (!Number.isInteger(eventId) || eventId < 1) return res.status(400).json({ error: 'Invalid event ID.' });
    const isAdmin = req.auth.staff.role === 'ADMIN';
    await eventService.updateStatus(
      eventId,
      String(req.body.status || '').toUpperCase(),
      req.auth.staff.role,
      isAdmin,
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

module.exports = router;