const express = require('express');
const { requireStaff } = require('../middleware/auth');
const allowRoles = require('../middleware/role');
const eventService = require('../services/eventService');

function createRoleQueue(role) {
  const router = express.Router();
  router.use(requireStaff, allowRoles(role));
  router.get('/events', async (req, res, next) => {
    try {
      res.json({ events: await eventService.listForRole(role, false, req.auth.staff.id) });
    } catch (error) {
      next(error);
    }
  });
  router.patch('/events/:id/status', async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid event ID.' });
      await eventService.updateStatus(id, String(req.body.status || '').toUpperCase(), role, false, req.auth.staff.id);
      res.json({ message: 'Event status updated.' });
    } catch (error) {
      if (error.message.startsWith('Choose') || error.message.startsWith('Event not found')) {
        return res.status(400).json({ error: error.message });
      }
      next(error);
    }
  });
  return router;
}

module.exports = createRoleQueue;
