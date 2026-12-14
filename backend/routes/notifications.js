const express = require('express');
const { requireStaff } = require('../middleware/auth');
const notificationService = require('../services/notificationService');

const router = express.Router();
router.use(requireStaff);

router.get('/', async (req, res, next) => {
  try {
    res.json({ notifications: await notificationService.listForStaff(req.auth.staff.id, req.query.unread === 'true') });
  } catch (error) {
    next(error);
  }
});

router.patch('/:id/read', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid notification ID.' });
    const updated = await notificationService.markRead(req.auth.staff.id, id);
    if (!updated) return res.status(404).json({ error: 'Notification not found.' });
    res.json({ message: 'Notification marked as read.' });
  } catch (error) {
    next(error);
  }
});

module.exports = router;