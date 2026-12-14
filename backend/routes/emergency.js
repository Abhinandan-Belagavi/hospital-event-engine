const express = require('express');
const roleQueue = require('./roleQueue');
const workflow = require('../services/workflowService');
const db = require('../config/db');
const router = express.Router();

router.use(roleQueue('EMERGENCY_STAFF'));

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

router.post('/patients', async (req, res, next) => {
  try {
    const patient = await workflow.registerPatient({ ...req.body, emergency: true }, {
      type: 'STAFF',
      id: req.auth.staff.id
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

module.exports = router;