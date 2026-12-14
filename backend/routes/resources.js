const express = require('express');
const db = require('../config/db');
const { requireStaff } = require('../middleware/auth');
const allowRoles = require('../middleware/role');
const liveUpdates = require('../services/liveUpdateService');
const hierarchy = require('../services/resourceHierarchyService');

const router = express.Router();
router.use(requireStaff);

function sendError(res, error) {
  if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
  if (error.code === 'ER_DUP_ENTRY') {
    return res.status(409).json({ error: 'That resource identifier already exists.' });
  }
  return null;
}

router.get('/', async (req, res, next) => {
  try {
    const [resources] = await db.execute(
      'SELECT id, name, category, quantity, location, updated_at FROM resources ORDER BY category, name'
    );
    res.json({ resources });
  } catch (error) {
    next(error);
  }
});

router.get('/availability', allowRoles('ADMIN'), async (req, res, next) => {
  try {
    res.json(await hierarchy.getAvailabilityOverview());
  } catch (error) {
    next(error);
  }
});

router.get('/wards', allowRoles('ADMIN'), async (req, res, next) => {
  try {
    res.json({ wards: await hierarchy.listWards() });
  } catch (error) {
    next(error);
  }
});

router.post('/wards', allowRoles('ADMIN'), async (req, res, next) => {
  try {
    res.status(201).json(await hierarchy.createWard(req.body, req.auth.staff));
  } catch (error) {
    if (sendError(res, error)) return;
    next(error);
  }
});

router.patch('/wards/:id', allowRoles('ADMIN'), async (req, res, next) => {
  try {
    res.json(await hierarchy.updateWard(req.params.id, req.body, req.auth.staff));
  } catch (error) {
    if (sendError(res, error)) return;
    next(error);
  }
});

router.get('/rooms', allowRoles('ADMIN'), async (req, res, next) => {
  try {
    res.json({ rooms: await hierarchy.listRooms(req.query.wardId) });
  } catch (error) {
    if (sendError(res, error)) return;
    next(error);
  }
});

router.post('/rooms', allowRoles('ADMIN'), async (req, res, next) => {
  try {
    res.status(201).json(await hierarchy.createRoom(req.body, req.auth.staff));
  } catch (error) {
    if (sendError(res, error)) return;
    next(error);
  }
});

router.patch('/rooms/:id', allowRoles('ADMIN'), async (req, res, next) => {
  try {
    res.json(await hierarchy.updateRoom(req.params.id, req.body, req.auth.staff));
  } catch (error) {
    if (sendError(res, error)) return;
    next(error);
  }
});

router.get('/beds', allowRoles('ADMIN'), async (req, res, next) => {
  try {
    res.json({
      beds: await hierarchy.listBeds({
        wardId: req.query.wardId,
        roomId: req.query.roomId
      })
    });
  } catch (error) {
    if (sendError(res, error)) return;
    next(error);
  }
});

router.post('/beds', allowRoles('ADMIN'), async (req, res, next) => {
  try {
    res.status(201).json(await hierarchy.createBed(req.body, req.auth.staff));
  } catch (error) {
    if (sendError(res, error)) return;
    next(error);
  }
});

router.patch('/beds/:id', allowRoles('ADMIN'), async (req, res, next) => {
  try {
    res.json(await hierarchy.updateBed(req.params.id, req.body, req.auth.staff));
  } catch (error) {
    if (sendError(res, error)) return;
    next(error);
  }
});

router.patch('/:id', allowRoles('ADMIN'), async (req, res, next) => {
  let connection;
  try {
    const id = Number(req.params.id);
    const quantity = req.body.quantity;
    if (!Number.isInteger(id) || id < 1 || !Number.isSafeInteger(quantity) || quantity < 0) {
      return res.status(400).json({ error: 'Resource ID and a non-negative whole quantity are required.' });
    }
    connection = await db.getConnection();
    await connection.beginTransaction();
    const [resources] = await connection.execute(
      'SELECT name, quantity FROM resources WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!resources.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'Resource not found.' });
    }
    const resource = resources[0];
    await connection.execute(
      'UPDATE resources SET quantity = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [quantity, id]
    );
    await connection.execute(
      `INSERT INTO admin_audit_logs (actor_staff_id, action, details)
       VALUES (?, 'RESOURCE_QUANTITY_UPDATED', ?)`,
      [req.auth.staff.id, `${resource.name}: ${resource.quantity} to ${quantity}`.slice(0, 255)]
    );
    await connection.commit();
    liveUpdates.publishUpdate({
      type: 'RESOURCE_UPDATED',
      roles: ['ADMIN', 'DOCTOR', 'NURSE', 'EMERGENCY_STAFF', 'RECEPTIONIST']
    });
    res.json({ message: 'Resource quantity updated.' });
  } catch (error) {
    if (connection) await connection.rollback();
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

module.exports = router;
