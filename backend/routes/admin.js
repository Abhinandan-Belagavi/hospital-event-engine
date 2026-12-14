const express = require('express');
const bcrypt = require('bcrypt');
const { randomInt } = require('crypto');
const db = require('../config/db');
const { requireStaff } = require('../middleware/auth');
const allowRoles = require('../middleware/role');
const {
  sendStaffCredentialsEmail, sendStaffRoleChangeEmail
} = require('../services/emailService');
const eventService = require('../services/eventService');
const notificationService = require('../services/notificationService');
const liveUpdates = require('../services/liveUpdateService');
const eventWorker = require('../workers/eventWorker');
const emailService = require('../services/emailService');
const staffCredentialService = require('../services/staffCredentialService');
const eventSlaService = require('../services/eventSlaService');
const nurseAccessService = require('../services/nurseAccessService');
const workflowService = require('../services/workflowService');

const router = express.Router();
const STAFF_ROLES = new Set(['ADMIN', 'DOCTOR', 'NURSE', 'EMERGENCY_STAFF', 'RECEPTIONIST', 'BLOOD_BANK_STAFF']);
const PROCESSING_STATUSES = new Set(['PENDING', 'PROCESSING', 'PROCESSED', 'FAILED']);
const EVENT_TYPES = new Set([...eventService.EVENT_TYPES, ...Object.keys(eventService.ROLE_MAP)]);
const PRIORITIES = new Set(['LOW', 'NORMAL', 'HIGH', 'URGENT', 'CRITICAL']);
const SLA_AT_RISK_WINDOW_MINUTES = 15;
const STAGE_COMPLETION_SQL = [...eventSlaService.STAGE_COMPLETION_ACTIONS]
  .map(action => `'${action}'`).join(', ');
router.use(requireStaff, allowRoles('ADMIN'));

function generateTemporaryPassword() {
  // Exclude visually ambiguous characters (I/O/l/o/0/1) so staff can read the
  // emailed temporary password without transcription errors.
  const uppercase = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lowercase = 'abcdefghijkmnpqrstuvwxyz';
  const digits = '23456789';
  const allCharacters = uppercase + lowercase + digits;
  const password = [
    uppercase[randomInt(uppercase.length)],
    lowercase[randomInt(lowercase.length)],
    digits[randomInt(digits.length)],
    ...Array.from({ length: 5 }, () => allCharacters[randomInt(allCharacters.length)])
  ];

  for (let index = password.length - 1; index > 0; index -= 1) {
    const swapIndex = randomInt(index + 1);
    [password[index], password[swapIndex]] = [password[swapIndex], password[index]];
  }

  return password.join('');
}

function validDate(value, label) {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`${label} must be a valid date in YYYY-MM-DD format.`);
  }
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error(`${label} must be a valid date in YYYY-MM-DD format.`);
  }
  return value;
}

function parseEventFilters(query) {  const startDate = validDate(query.startDate, 'Start date');
  const endDate = validDate(query.endDate, 'End date');
  if (startDate && endDate && startDate > endDate) {
    throw new Error('Start date must be on or before end date.');
  }
  const eventType = query.eventType ? String(query.eventType).toUpperCase() : null;
  const priority = query.priority ? String(query.priority).toUpperCase() : null;
  const status = query.status ? String(query.status).toUpperCase() : null;
  const patientId = query.patientId === undefined || query.patientId === '' ? null : Number(query.patientId);
  const searchId = query.search === undefined || query.search === '' ? null : Number(query.search);
  if (eventType && !EVENT_TYPES.has(eventType)) throw new Error('Choose a valid event type.');
  if (priority && !PRIORITIES.has(priority)) throw new Error('Choose a valid priority.');
  if (status && !PROCESSING_STATUSES.has(status)) throw new Error('Choose a valid processing status.');
  if (patientId !== null && (!Number.isSafeInteger(patientId) || patientId < 1)) {
    throw new Error('Patient ID must be a positive integer.');
  }
  if (searchId !== null && (!Number.isSafeInteger(searchId) || searchId < 1)) {
    throw new Error('Search must be a positive event or patient ID.');
  }
  const page = query.page === undefined ? 1 : Number(query.page);
  const pageSize = query.pageSize === undefined ? 20 : Number(query.pageSize);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) {
    throw new Error('Page must be a positive integer.');
  }
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new Error('Page size must be between 1 and 100.');
  }
  return { startDate, endDate, eventType, priority, status, patientId, searchId, page, pageSize };
}

function parseSlaAlertFilters(query) {
  const status = query.status ? String(query.status).trim().toUpperCase() : 'ACTIVE';
  const eventType = query.eventType ? String(query.eventType).trim().toUpperCase() : null;
  const ruleId = query.ruleId === undefined || query.ruleId === '' ? null : Number(query.ruleId);
  const page = query.page === undefined ? 1 : Number(query.page);
  const pageSize = query.pageSize === undefined ? 20 : Number(query.pageSize);
  if (!['ACTIVE', 'CLOSED', 'ALL'].includes(status)) {
    throw new Error('Choose an active, closed, or all alert status.');
  }
  if (eventType && !EVENT_TYPES.has(eventType)) throw new Error('Choose a valid event type.');
  if (ruleId !== null && (!Number.isSafeInteger(ruleId) || ruleId < 1)) {
    throw new Error('Rule ID must be a positive integer.');
  }
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) {
    throw new Error('Page must be a positive integer.');
  }
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new Error('Page size must be between 1 and 100.');
  }
  return { status, eventType, ruleId, page, pageSize };
}

function parseStaffPagination(query) {
  const page = query.page === undefined ? 1 : Number(query.page);
  const pageSize = query.pageSize === undefined ? 20 : Number(query.pageSize);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) {
    throw new Error('Page must be a positive integer.');
  }
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new Error('Page size must be between 1 and 100.');
  }
  const search = query.search === undefined || query.search === '' ? null : String(query.search).trim();
  const role = query.role ? String(query.role).trim().toUpperCase() : null;
  const active = query.active === undefined || query.active === '' ? null : String(query.active);
  if (search && search.length > 120) throw new Error('Staff search must be 120 characters or fewer.');
  if (role && !STAFF_ROLES.has(role)) throw new Error('Choose a valid staff role.');
  if (active !== null && !['active', 'inactive'].includes(active)) {
    throw new Error('Choose a valid account status.');
  }
  return { page, pageSize, search, role, active };
}

function parseNotificationFilters(query) {
  const startDate = validDate(query.startDate, 'Start date');
  const endDate = validDate(query.endDate, 'End date');
  if (startDate && endDate && startDate > endDate) {
    throw new Error('Start date must be on or before end date.');
  }
  const recipient = query.recipient ? String(query.recipient).trim().toUpperCase() : null;
  const status = query.status ? String(query.status).trim().toUpperCase() : null;
  const eventType = query.eventType ? String(query.eventType).trim().toUpperCase() : null;
  const page = query.page === undefined ? 1 : Number(query.page);
  const pageSize = query.pageSize === undefined ? 20 : Number(query.pageSize);
  if (recipient && !STAFF_ROLES.has(recipient) && recipient !== 'PATIENT') {
    throw new Error('Choose a valid notification recipient.');
  }
  if (status && !['NOT_ATTEMPTED', 'PENDING', 'SENT', 'FAILED', 'IN_APP'].includes(status)) {
    throw new Error('Choose a valid notification delivery status.');
  }
  if (eventType && !EVENT_TYPES.has(eventType)) throw new Error('Choose a valid event type.');
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) {
    throw new Error('Page must be a positive integer.');
  }
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new Error('Page size must be between 1 and 100.');
  }
  return { startDate, endDate, recipient, status, eventType, page, pageSize };
}

function eventRetryEligibility(event) {
  if (event.status !== 'FAILED') return { allowed: false, reason: 'Only failed processing attempts can be retried.' };
  if (event.workflow_status !== 'PENDING') {
    return { allowed: false, reason: 'The event has already advanced in its operational workflow and cannot be safely retried.' };
  }
  if (event.processing_attempt_in_progress) {
    return { allowed: false, reason: 'A processing attempt is still active.' };
  }
  return { allowed: true, reason: null };
}

function publishAdminUpdate(type) {
  liveUpdates.publishUpdate({ type, roles: ['ADMIN'] });
}

async function audit(connection, actorId, action, targetStaffId = null, details = null, eventId = null) {
  const references = [`Actor staff ID: ${actorId}`];
  if (targetStaffId) references.push(`Staff ID: ${targetStaffId}`);
  if (details) references.push(details);
  const auditDetails = references.join('; ').slice(0, 255);
  const [result] = await connection.execute(
    `INSERT INTO admin_audit_logs (actor_staff_id, target_staff_id, event_id, action, details)
     VALUES (?, ?, ?, ?, ?)`,
    [actorId, targetStaffId, eventId, action, auditDetails]
  );
  return result.insertId;
}

router.get('/summary', async (req, res, next) => {
  try {
    // Independent reads are issued in two bounded batches instead of twelve
    // sequential round-trips; the pool limit (10) is never exceeded per batch.
    const [
      [[counts]], [byType], [recent], [[beds]], [[notificationDelivery]], [[accounts]]
    ] = await Promise.all([
      db.query(
      `SELECT COUNT(*) AS total_events,
         COALESCE(SUM(processing_status = 'PROCESSED'), 0) AS processed_events,
         COALESCE(SUM(processing_status = 'PENDING'), 0) AS pending_events,
         COALESCE(SUM(processing_status = 'PROCESSING'), 0) AS processing_events,
         COALESCE(SUM(processing_status = 'FAILED'), 0) AS failed_events,
         COALESCE(SUM(status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS')), 0) AS active_events,
         COALESCE(SUM(status = 'RESOLVED'), 0) AS resolved_events,
         COALESCE(SUM(event_type IN ('EMERGENCY', 'EMERGENCY_REGISTERED')
           AND status != 'RESOLVED' AND processing_status != 'FAILED'), 0) AS active_emergencies,
         (SELECT AVG(processing_duration_ms) FROM events
           WHERE processing_status = 'PROCESSED' AND processing_duration_ms IS NOT NULL) AS average_processing_ms
       FROM events`
      ),
      db.query(
      'SELECT event_type, COUNT(*) AS count FROM events GROUP BY event_type ORDER BY count DESC'
      ),
      db.query(
      `SELECT id, event_type, summary, priority, status, created_at
       FROM events ORDER BY created_at DESC, id DESC LIMIT 8`
      ),
      db.query(
      `SELECT COALESCE((SELECT COUNT(*) FROM beds WHERE status = 'AVAILABLE'), 0) AS available_beds,
         COALESCE((SELECT COUNT(*) FROM beds
           WHERE status IN ('OCCUPIED', 'DISCHARGE_PENDING', 'CLEANING_REQUIRED')), 0) AS occupied_beds`
      ),
      db.query(
      `SELECT COALESCE(SUM(email_status IN ('SENT', 'FAILED')), 0) AS attempted,
         COALESCE(SUM(email_status = 'SENT'), 0) AS delivered,
         COALESCE(SUM(email_status = 'FAILED'), 0) AS failed,
         ROUND(100 * SUM(email_status = 'SENT') /
           NULLIF(SUM(email_status IN ('SENT', 'FAILED')), 0), 2) AS success_rate
       FROM notifications`
      ),
      db.query(
      `SELECT (SELECT COUNT(*) FROM staff) AS total_staff,
          (SELECT COUNT(*) FROM staff WHERE active = 1) AS active_staff,
          (SELECT COUNT(*) FROM patients WHERE active = 1) AS registered_patients,
          (SELECT COUNT(*) FROM staff WHERE role = 'DOCTOR' AND active = 1) AS active_doctor_accounts`
      )
    ]);
    const [
      [resourceCategories], [ambulanceStatuses], [doctorAvailability], [bloodInventory],
      [recentActions], [recentActivity]
    ] = await Promise.all([
      db.query(
      `SELECT category, SUM(quantity) AS quantity, MAX(updated_at) AS updated_at
       FROM resources GROUP BY category ORDER BY category`
      ),
      db.query(
      `SELECT status, COUNT(*) AS count, MAX(updated_at) AS updated_at
       FROM ambulances GROUP BY status ORDER BY status`
      ),
      db.query(
      `SELECT d.availability AS status, COUNT(*) AS count, MAX(d.updated_at) AS updated_at
       FROM doctors d JOIN staff s ON s.id = d.staff_id
       WHERE s.active = 1 AND s.role = 'DOCTOR'
       GROUP BY d.availability ORDER BY d.availability`
      ),
      db.query(
      `SELECT blood_group, units_available, updated_at
       FROM blood_inventory ORDER BY blood_group`
      ),
      db.query(
      `SELECT l.id, l.action, l.details, l.created_at, l.actor_staff_id,
          l.target_staff_id, l.event_id, s.name AS actor_name
       FROM admin_audit_logs l
       LEFT JOIN staff s ON s.id = l.actor_staff_id
       ORDER BY l.created_at DESC, l.id DESC LIMIT 8`
      ),
      db.query(
      `SELECT activity_type, reference, created_at, details
       FROM (
         SELECT CONCAT('EVENT_', e.processing_status) AS activity_type,
             CONCAT('Event #', e.id) AS reference,
             COALESCE((SELECT MAX(COALESCE(a.completed_at, a.started_at))
               FROM event_processing_attempts a WHERE a.event_id = e.id), e.created_at) AS created_at,
             CONCAT(e.event_type, ' · ', e.priority, ' priority') AS details
         FROM events e
         UNION ALL
         SELECT l.action AS activity_type,
             CASE
               WHEN l.event_id IS NOT NULL THEN CONCAT('Event #', l.event_id)
               WHEN l.target_staff_id IS NOT NULL THEN CONCAT('Staff #', l.target_staff_id)
               ELSE CONCAT('Audit #', l.id)
             END AS reference,
             l.created_at, l.details
         FROM admin_audit_logs l
         UNION ALL
         SELECT CONCAT('NOTIFICATION_EMAIL_', n.email_status) AS activity_type,
             CONCAT('Notification #', n.id, ' · Event #', n.event_id) AS reference,
             COALESCE(n.email_last_attempt_at, n.created_at) AS created_at,
             CONCAT('Recipient role: ', s.role, ' · ', n.email_attempts, ' attempt(s)') AS details
         FROM notifications n JOIN staff s ON s.id = n.staff_id
         WHERE n.email_status IN ('SENT', 'FAILED')
       ) activity
       ORDER BY created_at DESC LIMIT 12`
      )
    ]);
    res.json({
      counts: { ...counts, ...accounts },
      byType,
      recent,
      beds,
      resourceCategories,
      ambulanceStatuses,
      doctorAvailability,
      bloodInventory,
      notificationDelivery,
      recentActions,
      recentActivity
    });
  } catch (error) {
    next(error);
  }
});

router.get('/system-health', async (req, res, next) => {
  try {
    await db.query('SELECT 1');
    const [[queue]] = await db.query(
      `SELECT COALESCE(SUM(processing_status = 'PENDING' AND status = 'PENDING'), 0) AS queued,
          COALESCE(SUM(processing_status = 'PROCESSING'), 0) AS processing,
          COALESCE(SUM(processing_status = 'FAILED'), 0) AS failed
       FROM events`
    );
    res.json({
      api: 'available',
      mysql: 'available',
      worker: eventWorker.getStatus(),
      queue,
      notificationEmail: emailService.isEmailConfigured() ? 'configured' : 'not_configured'
    });
  } catch (error) {
    next(error);
  }
});

router.get('/sla-rules', async (req, res, next) => {
  try {
    res.json(await eventSlaService.listRules());
  } catch (error) {
    next(error);
  }
});

router.post('/sla-rules', async (req, res, next) => {
  try {
    const id = await eventSlaService.createRule(req.body);
    await audit(db, req.auth.staff.id, 'EVENT_SLA_RULE_CREATED', null,
      `Event type: ${String(req.body.eventType || '').toUpperCase()}`);
    publishAdminUpdate('EVENT_SLA_RULE_UPDATED');
    res.status(201).json({ id, message: 'Event SLA rule created.' });
  } catch (error) {
    if (error.message.startsWith('Choose') || error.message.startsWith('Time limit') ||
        error.message.startsWith('First overdue') || error.message.startsWith('Reminder interval') ||
        error.message.startsWith('Maximum reminders') || error.message.startsWith('Provide every')) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.put('/sla-rules/:id', async (req, res, next) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ error: 'Provide a valid SLA rule ID.' });
  }
  try {
    const updated = await eventSlaService.updateRule(id, req.body);
    if (!updated) return res.status(404).json({ error: 'Event SLA rule not found.' });
    await audit(db, req.auth.staff.id, 'EVENT_SLA_RULE_UPDATED', null,
      `SLA rule ID: ${id}; Event type: ${String(req.body.eventType || '').toUpperCase()}`);
    publishAdminUpdate('EVENT_SLA_RULE_UPDATED');
    res.json({ message: 'Event SLA rule updated.' });
  } catch (error) {
    if (error.message.startsWith('Choose') || error.message.startsWith('Time limit') ||
        error.message.startsWith('First overdue') || error.message.startsWith('Reminder interval') ||
        error.message.startsWith('Maximum reminders') || error.message.startsWith('Provide every')) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.patch('/sla-rules/:id/enabled', async (req, res, next) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ error: 'Provide a valid SLA rule ID.' });
  }
  const enabledValues = [true, false, 1, 0, '1', '0', 'true', 'false'];
  if (!req.body || !enabledValues.includes(req.body.enabled)) {
    return res.status(400).json({ error: 'Choose enabled or disabled for the rule status.' });
  }
  const enabled = req.body.enabled === true || req.body.enabled === 1 ||
    req.body.enabled === '1' || req.body.enabled === 'true';
  try {
    const updated = await eventSlaService.setRuleEnabled(id, enabled);
    if (!updated) return res.status(404).json({ error: 'Event SLA rule not found.' });
    await audit(db, req.auth.staff.id, enabled ? 'EVENT_SLA_RULE_ENABLED' : 'EVENT_SLA_RULE_DISABLED',
      null, `SLA rule ID: ${id}`);
    publishAdminUpdate('EVENT_SLA_RULE_UPDATED');
    res.json({ message: enabled ? 'SLA rule enabled.' : 'SLA rule disabled.' });
  } catch (error) {
    next(error);
  }
});

router.delete('/sla-rules/:id', async (req, res, next) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ error: 'Provide a valid SLA rule ID.' });
  }
  try {
    const deleted = await eventSlaService.deleteRule(id);
    if (!deleted) return res.status(404).json({ error: 'Event SLA rule not found.' });
    await audit(db, req.auth.staff.id, 'EVENT_SLA_RULE_DELETED', null, `SLA rule ID: ${id}`);
    publishAdminUpdate('EVENT_SLA_RULE_UPDATED');
    res.json({ message: 'Event SLA rule deleted.' });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

router.post('/sla-alerts/evaluate', async (req, res, next) => {
  try {
    const alertsRecorded = await eventSlaService.monitorDeadlines();
    res.json({
      alertsRecorded,
      message: alertsRecorded
        ? `${alertsRecorded} SLA alert${alertsRecorded === 1 ? '' : 's'} recorded.`
        : 'No SLA alerts were due.'
    });
  } catch (error) {
    next(error);
  }
});

router.get('/sla-alerts', async (req, res, next) => {
  let filters;
  try {
    filters = parseSlaAlertFilters(req.query);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  try {
    res.json(await eventSlaService.listAlerts(filters));
  } catch (error) {
    next(error);
  }
});

router.get('/sla-alerts/:id', async (req, res, next) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ error: 'Provide a valid SLA alert ID.' });
  }
  try {
    const detail = await eventSlaService.getAlertDetail(id);
    if (!detail) return res.status(404).json({ error: 'SLA alert not found.' });
    res.json(detail);
  } catch (error) {
    next(error);
  }
});

router.get('/analytics', async (req, res, next) => {
  let startDate;
  let endDate;
  let previousStartDate;
  let previousEndDate;
  const interval = req.query.interval === undefined || req.query.interval === 'day'
    ? 'day' : req.query.interval;
  try {
    if (!['hour', 'day'].includes(interval)) throw new Error('Interval must be hour or day.');
    startDate = validDate(req.query.startDate, 'Start date');
    endDate = validDate(req.query.endDate, 'End date');
    previousStartDate = validDate(req.query.previousStartDate, 'Previous start date');
    previousEndDate = validDate(req.query.previousEndDate, 'Previous end date');
    if (Boolean(startDate) !== Boolean(endDate)) {
      throw new Error('Provide both a start date and an end date.');
    }
    if (startDate && startDate > endDate) {
      throw new Error('Start date must be on or before end date.');
    }
    if (Boolean(previousStartDate) !== Boolean(previousEndDate)) {
      throw new Error('Provide both previous-period dates.');
    }
    if (previousStartDate && previousStartDate > previousEndDate) {
      throw new Error('Previous start date must be on or before previous end date.');
    }
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  const dateFilter = (column, start, end) => {
    const conditions = [];
    const params = [];
    if (start) {
      conditions.push(`${column} >= CONVERT_TZ(?, '+05:30', '+00:00')`);
      params.push(`${start} 00:00:00`);
    }
    if (end) {
      conditions.push(`${column} < DATE_ADD(CONVERT_TZ(?, '+05:30', '+00:00'), INTERVAL 1 DAY)`);
      params.push(`${end} 00:00:00`);
    }
    return {
      where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
      params
    };
  };
  const eventFilter = (start, end) => dateFilter('e.created_at', start, end);
  const processingFilter = (start, end) => dateFilter('e.processing_completed_at', start, end);
  const notificationFilter = (start, end) => dateFilter('n.created_at', start, end);
  const bucketFormat = interval === 'hour' ? '%Y-%m-%d %H:00:00' : '%Y-%m-%d';
  const getEventBuckets = async (start, end) => {
    const filter = eventFilter(start, end);
    const [rows] = await db.execute(
      `SELECT DATE_FORMAT(CONVERT_TZ(e.created_at, '+00:00', '+05:30'), '${bucketFormat}') AS bucket,
          COUNT(*) AS total_events,
          COALESCE(SUM(e.processing_status = 'PENDING'), 0) AS pending_events,
          COALESCE(SUM(e.processing_status = 'PROCESSING'), 0) AS processing_events
       FROM events e ${filter.where}
       GROUP BY bucket ORDER BY bucket`,
      filter.params
    );
    return rows;
  };
  const getProcessingBuckets = async (start, end) => {
    const filter = processingFilter(start, end);
    const [rows] = await db.execute(
      `SELECT DATE_FORMAT(CONVERT_TZ(e.processing_completed_at, '+00:00', '+05:30'), '${bucketFormat}') AS bucket,
          COALESCE(SUM(e.processing_status = 'PROCESSED'), 0) AS processed_events,
          COALESCE(SUM(e.processing_status = 'FAILED'), 0) AS failed_events,
          AVG(CASE WHEN e.processing_status IN ('PROCESSED', 'FAILED')
            AND e.processing_duration_ms > 0 THEN e.processing_duration_ms END) AS average_processing_ms,
          COALESCE(SUM(e.processing_status IN ('PROCESSED', 'FAILED')
            AND e.processing_duration_ms > 0), 0) AS processing_duration_count
       FROM events e ${filter.where}${filter.where ? ' AND' : ' WHERE'}
         e.processing_status IN ('PROCESSED', 'FAILED')
       GROUP BY bucket ORDER BY bucket`,
      filter.params
    );
    return rows;
  };
  const getNotificationBuckets = async (start, end) => {
    const filter = notificationFilter(start, end);
    const [rows] = await db.execute(
      `SELECT DATE_FORMAT(CONVERT_TZ(n.created_at, '+00:00', '+05:30'), '${bucketFormat}') AS bucket,
          COUNT(*) AS total_notifications,
          COALESCE(SUM(n.email_status = 'SENT'), 0) AS sent,
          COALESCE(SUM(n.email_status = 'FAILED'), 0) AS failed,
          COALESCE(SUM(n.email_status IN ('PENDING', 'NOT_ATTEMPTED')), 0) AS pending
       FROM notifications n ${filter.where}
       GROUP BY bucket ORDER BY bucket`,
      filter.params
    );
    return rows;
  };
  try {
    const filter = eventFilter(startDate, endDate);
    const where = filter.where;
    const params = filter.params;
    const [[metrics]] = await db.execute(
      `SELECT COUNT(*) AS total_events,
          COALESCE(SUM(e.processing_status = 'PENDING'), 0) AS pending_events,
          COALESCE(SUM(e.processing_status = 'PROCESSING'), 0) AS processing_events,
          COALESCE(SUM(e.status NOT IN ('RESOLVED') AND e.processing_status != 'FAILED'), 0) AS unresolved_events,
          (SELECT AVG(TIMESTAMPDIFF(MICROSECOND, queued.created_at, first_attempt.started_at) / 1000)
           FROM events queued
           JOIN (
             SELECT event_id, MIN(started_at) AS started_at
             FROM event_processing_attempts GROUP BY event_id
           ) first_attempt ON first_attempt.event_id = queued.id
           ${where.replaceAll('e.', 'queued.')}) AS average_queue_delay_ms
       FROM events e ${where}`,
      [...params, ...params]
    );
    const processingDateFilter = processingFilter(startDate, endDate);
    const [[processingMetrics]] = await db.execute(
      `SELECT COALESCE(SUM(e.processing_status = 'PROCESSED'), 0) AS processed_events,
          COALESCE(SUM(e.processing_status = 'FAILED'), 0) AS failed_events,
          AVG(CASE WHEN e.processing_duration_ms > 0 THEN e.processing_duration_ms END) AS average_processing_ms,
          COALESCE(SUM(e.processing_duration_ms > 0), 0) AS processing_duration_count
       FROM events e ${processingDateFilter.where}${processingDateFilter.where ? ' AND' : ' WHERE'}
         e.processing_status IN ('PROCESSED', 'FAILED')`,
      processingDateFilter.params
    );
    const [byType] = await db.execute(
      `SELECT e.event_type, COUNT(*) AS count FROM events e ${where}
       GROUP BY e.event_type ORDER BY count DESC, e.event_type`,
      params
    );
    const [byPriority] = await db.execute(
      `SELECT e.priority, COUNT(*) AS count FROM events e ${where}
       GROUP BY e.priority ORDER BY FIELD(e.priority, 'CRITICAL', 'URGENT', 'HIGH', 'NORMAL', 'LOW')`,
      params
    );
    const notificationDateFilter = notificationFilter(startDate, endDate);
    const [[notificationDelivery]] = await db.execute(
      `SELECT COUNT(*) AS total,
          COALESCE(SUM(n.email_status = 'SENT'), 0) AS sent,
          COALESCE(SUM(n.email_status = 'FAILED'), 0) AS failed,
          COALESCE(SUM(n.email_status IN ('PENDING', 'NOT_ATTEMPTED')), 0) AS pending,
          100 * SUM(n.email_status = 'SENT') /
            NULLIF(SUM(n.email_status IN ('SENT', 'FAILED')), 0) AS success_rate
       FROM notifications n ${notificationDateFilter.where}`,
      notificationDateFilter.params
    );
    const [[slaMetrics]] = await db.execute(
      `SELECT COALESCE(SUM(completed_at IS NULL AND action_complete = 0 AND trackable = 1
            AND UTC_TIMESTAMP(3) >= deadline_at), 0) AS overdue_count,
          AVG(CASE WHEN trackable = 1 AND completed_at > deadline_at
            THEN TIMESTAMPDIFF(MICROSECOND, deadline_at, completed_at) / 1000 END) AS average_delay_ms,
          COALESCE(SUM(completed_at IS NOT NULL AND trackable = 1), 0) AS completed_count,
          COALESCE(SUM(completed_at IS NOT NULL AND completed_at <= deadline_at
            AND trackable = 1), 0) AS on_time_count
       FROM (
         SELECT e.created_at,
            DATE_ADD(e.created_at, INTERVAL r.time_limit_minutes MINUTE) AS deadline_at,
            CASE r.completion_action
              WHEN 'OPEN' THEN e.opened_at
              WHEN 'ACKNOWLEDGED' THEN e.acknowledged_at
              WHEN 'IN_PROGRESS' THEN e.in_progress_at
              WHEN 'RESOLVED' THEN e.workflow_completed_at
              ELSE e.stage_completed_at
            END AS completed_at,
            CASE r.completion_action
              WHEN 'OPEN' THEN (e.opened_at IS NOT NULL OR e.status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED'))
              WHEN 'ACKNOWLEDGED' THEN (e.acknowledged_at IS NOT NULL OR e.status IN ('ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED'))
              WHEN 'IN_PROGRESS' THEN (e.in_progress_at IS NOT NULL OR e.status IN ('IN_PROGRESS', 'RESOLVED'))
              WHEN 'RESOLVED' THEN (e.workflow_completed_at IS NOT NULL OR e.status = 'RESOLVED')
              ELSE e.stage_completed_at IS NOT NULL
            END AS action_complete,
            CASE
              WHEN r.completion_action IN (${STAGE_COMPLETION_SQL}) THEN
                (e.stage_completed_at IS NOT NULL OR
                 EXISTS (SELECT 1 FROM blood_tests bt WHERE bt.stage_event_id = e.id) OR
                 EXISTS (SELECT 1 FROM blood_requests br WHERE br.stage_event_id = e.id))
              ELSE 1
            END AS trackable
         FROM events e
         JOIN event_sla_rules r ON r.event_type = e.event_type AND r.enabled = 1
         ${where}
       ) sla`,
      params
    );
    const eventTrend = await getEventBuckets(startDate, endDate);
    const processingTrend = await getProcessingBuckets(startDate, endDate);
    const notificationTrend = await getNotificationBuckets(startDate, endDate);
    const previousEventTrend = previousStartDate
      ? await getEventBuckets(previousStartDate, previousEndDate) : [];
    const previousProcessingTrend = previousStartDate
      ? await getProcessingBuckets(previousStartDate, previousEndDate) : [];
    const previousNotificationTrend = previousStartDate
      ? await getNotificationBuckets(previousStartDate, previousEndDate) : [];
    const performanceThresholds = {
      warningFailureRatePercent: 5,
      criticalFailureRatePercent: 10,
      warningProcessingMs: 2000,
      criticalProcessingMs: 5000,
      warningDeliverySuccessPercent: 98,
      criticalDeliverySuccessPercent: 95
    };
    const successCount = Number(processingMetrics.processed_events) || 0;
    const failedCount = Number(processingMetrics.failed_events) || 0;
    const outcomeCount = successCount + failedCount;
    processingMetrics.event_success_rate = outcomeCount ? 100 * successCount / outcomeCount : null;
    processingMetrics.event_failure_rate = outcomeCount ? 100 * failedCount / outcomeCount : null;
    processingMetrics.average_processing_ms = processingMetrics.average_processing_ms === null
      ? null : Number(processingMetrics.average_processing_ms);
    notificationDelivery.success_rate = notificationDelivery.success_rate === null
      ? null : Number(notificationDelivery.success_rate);
    slaMetrics.overdue_count = Number(slaMetrics.overdue_count) || 0;
    slaMetrics.average_delay_ms = slaMetrics.average_delay_ms === null
      ? null : Number(slaMetrics.average_delay_ms);
    slaMetrics.completed_count = Number(slaMetrics.completed_count) || 0;
    slaMetrics.on_time_completion_rate = slaMetrics.completed_count
      ? 100 * Number(slaMetrics.on_time_count) / slaMetrics.completed_count
      : null;
    res.json({
      period: { startDate, endDate },
      metrics,
      processingMetrics,
      byType,
      byPriority,
      notificationDelivery,
      slaMetrics,
      resourceHistoryAvailable: false,
      interval,
      eventTrend,
      processingTrend,
      notificationTrend,
      comparison: previousStartDate ? {
        period: { startDate: previousStartDate, endDate: previousEndDate },
        eventTrend: previousEventTrend,
        processingTrend: previousProcessingTrend,
        notificationTrend: previousNotificationTrend
      } : null,
      performanceThresholds,
      system: { api: 'available', worker: eventWorker.getStatus() }
    });
  } catch (error) {
    next(error);
  }
});

router.get('/audit', async (req, res, next) => {
  let page;
  let pageSize;
  try {
    page = req.query.page === undefined ? 1 : Number(req.query.page);
    pageSize = req.query.pageSize === undefined ? 20 : Number(req.query.pageSize);
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) {
      throw new Error('Page must be a positive integer.');
    }
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new Error('Page size must be between 1 and 100.');
    }
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  const activityQuery = `(
    SELECT CONCAT('AUDIT-', l.id) AS id, 'ADMIN' AS actor_role,
        COALESCE(s.name, CONCAT('Former staff #', l.actor_staff_id)) AS actor,
        l.action, COALESCE(l.event_id, l.target_staff_id) AS related_id,
        l.created_at, l.details
    FROM admin_audit_logs l LEFT JOIN staff s ON s.id = l.actor_staff_id
    UNION ALL
    SELECT CONCAT('ATTEMPT-', a.id) AS id, 'SYSTEM' AS actor_role, 'Event worker' AS actor,
        CONCAT('EVENT_PROCESSING_', a.status) AS action, a.event_id AS related_id,
        COALESCE(a.completed_at, a.started_at) AS created_at, a.error_message AS details
    FROM event_processing_attempts a
  ) activity`;
  try {
    const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total FROM ${activityQuery}`);
    const [activities] = await db.execute(
      `SELECT id, actor_role, actor, action, related_id, created_at, details
       FROM ${activityQuery}
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [pageSize, (page - 1) * pageSize]
    );
    res.json({
      activities,
      pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) }
    });
  } catch (error) {
    next(error);
  }
});

router.get('/events', async (req, res, next) => {
  let filters;
  try {
    filters = parseEventFilters(req.query);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  try {
    const conditions = [];
    const params = [];
    if (filters.startDate) {
      conditions.push('e.created_at >= CONVERT_TZ(?, \'+05:30\', \'+00:00\')');
      params.push(`${filters.startDate} 00:00:00`);
    }
    if (filters.endDate) {
      conditions.push(`e.created_at < DATE_ADD(
        CONVERT_TZ(?, '+05:30', '+00:00'), INTERVAL 1 DAY)`);
      params.push(`${filters.endDate} 00:00:00`);
    }
    if (filters.eventType) {
      conditions.push('e.event_type = ?');
      params.push(filters.eventType);
    }
    if (filters.priority) {
      conditions.push('e.priority = ?');
      params.push(filters.priority);
    }
    if (filters.status) {
      conditions.push('e.processing_status = ?');
      params.push(filters.status);
    }
    if (filters.patientId !== null) {
      conditions.push('e.patient_id = ?');
      params.push(filters.patientId);
    }
    if (filters.searchId !== null) {
      conditions.push('(e.id = ? OR e.patient_id = ?)');
      params.push(filters.searchId, filters.searchId);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const [[{ total }]] = await db.execute(
      `SELECT COUNT(*) AS total FROM events e ${where}`,
      params
    );
    const [events] = await db.execute(
      `SELECT e.id, e.event_type, e.summary, e.priority,
          e.status AS workflow_status, e.processing_status AS status,
          e.patient_id, e.created_by_type, e.created_by_id,
          e.created_at, e.processing_completed_at,
          e.processing_duration_ms, e.processing_attempts, e.processing_error,
          e.opened_at, e.acknowledged_at, e.in_progress_at,
          e.workflow_completed_at, e.stage_completed_at,
          r.responsible_role AS sla_responsible_role,
          DATE_ADD(e.created_at, INTERVAL r.time_limit_minutes MINUTE) AS sla_deadline_at,
          CASE
            WHEN r.id IS NULL THEN 'NOT_CONFIGURED'
            WHEN r.completion_action IN (${STAGE_COMPLETION_SQL})
              AND e.stage_completed_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM blood_tests bt WHERE bt.stage_event_id = e.id)
              AND NOT EXISTS (SELECT 1 FROM blood_requests br WHERE br.stage_event_id = e.id)
              THEN 'NOT_TRACKED'
            WHEN CASE r.completion_action
              WHEN 'OPEN' THEN (e.opened_at IS NOT NULL OR e.status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED'))
              WHEN 'ACKNOWLEDGED' THEN (e.acknowledged_at IS NOT NULL OR e.status IN ('ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED'))
              WHEN 'IN_PROGRESS' THEN (e.in_progress_at IS NOT NULL OR e.status IN ('IN_PROGRESS', 'RESOLVED'))
              WHEN 'RESOLVED' THEN (e.workflow_completed_at IS NOT NULL OR e.status = 'RESOLVED')
              ELSE e.stage_completed_at IS NOT NULL
            END THEN 'COMPLETE'
            WHEN UTC_TIMESTAMP(3) >= DATE_ADD(e.created_at, INTERVAL r.time_limit_minutes MINUTE) THEN 'OVERDUE'
            WHEN UTC_TIMESTAMP(3) >= DATE_SUB(
              DATE_ADD(e.created_at, INTERVAL r.time_limit_minutes MINUTE),
              INTERVAL ${SLA_AT_RISK_WINDOW_MINUTES} MINUTE) THEN 'AT_RISK'
            ELSE 'ON_TRACK'
          END AS sla_status,
          (SELECT MIN(a.started_at) FROM event_processing_attempts a
            WHERE a.event_id = e.id) AS processing_started_at,
          EXISTS (SELECT 1 FROM event_processing_attempts a
            WHERE a.event_id = e.id AND a.status = 'PROCESSING') AS processing_attempt_in_progress,
          (SELECT MAX(COALESCE(a.completed_at, a.started_at))
           FROM event_processing_attempts a WHERE a.event_id = e.id) AS last_attempt_at
       FROM events e
       LEFT JOIN event_sla_rules r ON r.event_type = e.event_type AND r.enabled = 1
       ${where} ORDER BY e.created_at DESC, e.id DESC LIMIT ? OFFSET ?`,
      [...params, filters.pageSize, (filters.page - 1) * filters.pageSize]
    );
    res.json({
      events: events.map(event => {
        const retry = eventRetryEligibility(event);
        return { ...event, retry_allowed: retry.allowed, retry_disabled_reason: retry.reason };
      }),
      pagination: {
        page: filters.page,
        pageSize: filters.pageSize,
        total,
        totalPages: Math.ceil(total / filters.pageSize)
      }
    });
  } catch (error) {
    next(error);
  }
});

router.get('/events/:id', async (req, res, next) => {
  const eventId = Number(req.params.id);
  if (!Number.isSafeInteger(eventId) || eventId < 1) {
    return res.status(400).json({ error: 'Provide a valid event ID.' });
  }
  try {
    const [events] = await db.execute(
      `SELECT id, event_type, summary, priority, status AS workflow_status,
          processing_status AS status, patient_id, created_by_type, created_by_id, processing_attempts,
          processing_completed_at, processing_duration_ms, processing_error, created_at,
          opened_at, acknowledged_at, in_progress_at, workflow_completed_at, stage_completed_at,
          (SELECT MIN(a.started_at) FROM event_processing_attempts a
            WHERE a.event_id = events.id) AS processing_started_at,
          (SELECT MAX(COALESCE(a.completed_at, a.started_at))
           FROM event_processing_attempts a WHERE a.event_id = events.id) AS last_attempt_at,
          EXISTS (SELECT 1 FROM event_processing_attempts a
            WHERE a.event_id = events.id AND a.status = 'PROCESSING') AS processing_attempt_in_progress,
          (EXISTS (SELECT 1 FROM blood_tests bt WHERE bt.stage_event_id = events.id) OR
           EXISTS (SELECT 1 FROM blood_requests br WHERE br.stage_event_id = events.id)) AS current_stage_event,
          (SELECT completion_action FROM event_sla_rules r
            WHERE r.event_type = events.event_type AND r.enabled = 1 LIMIT 1) AS sla_completion_action,
          (SELECT responsible_role FROM event_sla_rules r
            WHERE r.event_type = events.event_type AND r.enabled = 1 LIMIT 1) AS sla_responsible_role,
          (SELECT DATE_ADD(events.created_at, INTERVAL r.time_limit_minutes MINUTE)
            FROM event_sla_rules r
            WHERE r.event_type = events.event_type AND r.enabled = 1 LIMIT 1) AS sla_deadline_at
       FROM events WHERE id = ?`,
      [eventId]
    );
    if (!events.length) return res.status(404).json({ error: 'Event not found.' });
    const event = events[0];
    const sla = eventSlaService.describeEventSla(event);
    event.sla_status = sla.status;
    event.sla_deadline_at = sla.deadlineAt;
    const [attempts] = await db.execute(
      `SELECT attempt_number, status, started_at, completed_at, duration_ms, error_message
       FROM event_processing_attempts WHERE event_id = ? ORDER BY attempt_number`,
      [eventId]
    );
    const [notifications] = await db.execute(
      `SELECT id, staff_id AS recipient_id, 'STAFF' AS recipient_type, title,
          email_status AS delivery_status, email_attempts, email_last_attempt_at,
          email_delivered_at, created_at
       FROM notifications WHERE event_id = ?
       UNION ALL
       SELECT id, patient_id AS recipient_id, 'PATIENT' AS recipient_type, title,
          'IN_APP' AS delivery_status, NULL AS email_attempts, NULL AS email_last_attempt_at,
          NULL AS email_delivered_at, created_at
       FROM patient_notifications WHERE event_id = ?
       ORDER BY created_at, id`,
      [eventId, eventId]
    );
    const [retryHistory] = await db.execute(
      `SELECT l.action, l.details, l.created_at, s.name AS actor_name
       FROM admin_audit_logs l LEFT JOIN staff s ON s.id = l.actor_staff_id
       WHERE l.event_id = ? AND l.action = 'EVENT_PROCESSING_RETRIED'
       ORDER BY l.created_at, l.id`,
      [eventId]
    );
    const retry = eventRetryEligibility(event);
    res.json({
      event: { ...event, retry_allowed: retry.allowed, retry_disabled_reason: retry.reason },
      attempts,
      retryHistory,
      notifications
    });
  } catch (error) {
    next(error);
  }
});

router.post('/events/:id/retry', async (req, res, next) => {
  const eventId = Number(req.params.id);
  if (!Number.isSafeInteger(eventId) || eventId < 1) {
    return res.status(400).json({ error: 'Provide a valid event ID.' });
  }
  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    const [events] = await connection.execute(
      `SELECT status AS workflow_status, processing_status AS status,
          EXISTS (SELECT 1 FROM event_processing_attempts a
            WHERE a.event_id = events.id AND a.status = 'PROCESSING') AS processing_attempt_in_progress
       FROM events WHERE id = ? FOR UPDATE`,
      [eventId]
    );
    if (!events.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'Event not found.' });
    }
    const eligibility = eventRetryEligibility(events[0]);
    if (!eligibility.allowed) {
      await connection.rollback();
      return res.status(409).json({ error: eligibility.reason });
    }
    await connection.execute(
      `UPDATE events SET processing_status = 'PENDING', processing_error = NULL,
         processing_completed_at = NULL, processing_duration_ms = NULL
       WHERE id = ? AND status = 'PENDING' AND processing_status = 'FAILED'`,
      [eventId]
    );
    await audit(connection, req.auth.staff.id, 'EVENT_PROCESSING_RETRIED', null,
      'Requeued for processing; prior attempts retained.', eventId);
    await connection.commit();
    publishAdminUpdate('EVENT_PROCESSING_RETRIED');
    res.json({ message: 'Event queued for processing again.' });
  } catch (error) {
    if (connection) await connection.rollback();
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

router.get('/staff', async (req, res, next) => {
  let pagination;
  try {
    pagination = parseStaffPagination(req.query);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  try {
    const conditions = [];
    const params = [];
    if (pagination.search) {
      conditions.push('(name LIKE ? OR email LIKE ?)');
      params.push(`%${pagination.search}%`, `%${pagination.search}%`);
    }
    if (pagination.role) {
      conditions.push('role = ?');
      params.push(pagination.role);
    }
    if (pagination.active !== null) {
      conditions.push('active = ?');
      params.push(pagination.active === 'active');
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const [[{ total }]] = await db.execute(`SELECT COUNT(*) AS total FROM staff ${where}`, params);
    const [staff] = await db.execute(
      `SELECT id, name, email, role, active, created_by_staff_id,
          temporary_password_email_status, temporary_password_email_attempts,
          temporary_password_email_last_attempt_at,
          (temporary_password_email_status = 'FAILED' OR
            (temporary_password_email_status = 'PENDING' AND
              (temporary_password_email_last_attempt_at IS NULL OR
               temporary_password_email_last_attempt_at < UTC_TIMESTAMP(3) - INTERVAL 5 MINUTE)))
            AS temporary_password_email_retry_allowed,
          created_at, updated_at
       FROM staff ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, pagination.pageSize, (pagination.page - 1) * pagination.pageSize]
    );
    res.json({
      staff,
      pagination: {
        page: pagination.page,
        pageSize: pagination.pageSize,
        total,
        totalPages: Math.ceil(total / pagination.pageSize)
      }
    });
  } catch (error) {
    next(error);
  }
});

router.get('/notifications', async (req, res, next) => {
  let filters;
  try {
    filters = parseNotificationFilters(req.query);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  try {
    const conditions = [];
    const params = [];
    if (filters.startDate) {
      conditions.push('created_at >= CONVERT_TZ(?, \'+05:30\', \'+00:00\')');
      params.push(`${filters.startDate} 00:00:00`);
    }
    if (filters.endDate) {
      conditions.push(`created_at < DATE_ADD(CONVERT_TZ(?, '+05:30', '+00:00'), INTERVAL 1 DAY)`);
      params.push(`${filters.endDate} 00:00:00`);
    }
    if (filters.recipient) {
      conditions.push('recipient_role = ?');
      params.push(filters.recipient);
    }
    if (filters.status) {
      conditions.push('delivery_status = ?');
      params.push(filters.status);
    }
    if (filters.eventType) {
      conditions.push('event_type = ?');
      params.push(filters.eventType);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const notificationRows = `(
      SELECT n.id, CONCAT('STAFF-', n.id) AS notification_ref,
          n.event_id, s.role AS recipient_role, e.event_type,
          n.email_status AS delivery_status, n.email_attempts AS attempts,
          n.email_last_attempt_at AS last_attempt_at, n.email_delivered_at AS delivered_at,
          n.created_at,
          (n.email_status = 'FAILED' OR
            (n.email_status = 'PENDING' AND
              (n.email_last_attempt_at IS NULL OR
               n.email_last_attempt_at < UTC_TIMESTAMP(3) - INTERVAL 5 MINUTE)))
            AS retry_allowed,
          'STAFF' AS recipient_type
      FROM notifications n
      JOIN staff s ON s.id = n.staff_id
      JOIN events e ON e.id = n.event_id
      UNION ALL
      SELECT n.id, CONCAT('PATIENT-', n.id) AS notification_ref,
          n.event_id, 'PATIENT' AS recipient_role, e.event_type,
          'IN_APP' AS delivery_status, NULL AS attempts,
          NULL AS last_attempt_at, NULL AS delivered_at, n.created_at,
          0 AS retry_allowed, 'PATIENT' AS recipient_type
      FROM patient_notifications n
      JOIN events e ON e.id = n.event_id
    ) notification_rows`;
    const [[{ total }]] = await db.execute(
      `SELECT COUNT(*) AS total FROM ${notificationRows} ${where}`,
      params
    );
    const [notifications] = await db.execute(
      `SELECT * FROM ${notificationRows} ${where}
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, filters.pageSize, (filters.page - 1) * filters.pageSize]
    );
    res.json({
      notifications,
      pagination: {
        page: filters.page,
        pageSize: filters.pageSize,
        total,
        totalPages: Math.ceil(total / filters.pageSize)
      }
    });
  } catch (error) {
    next(error);
  }
});

router.post('/staff', async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const role = String(req.body.role || '').trim().toUpperCase();
    if (name.length < 2 || name.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        email.length > 254 || !STAFF_ROLES.has(role)) {
      return res.status(400).json({ error: 'Provide a valid name, email, and role.' });
    }
    const password = generateTemporaryPassword();
    const passwordHash = await bcrypt.hash(password, 12);
    const connection = await db.getConnection();
    let staffId;
    try {
      await connection.beginTransaction();
      const [result] = await connection.execute(
        `INSERT INTO staff
           (name, email, role, password_hash, created_by_staff_id, temporary_password_email_status,
            temporary_password_email_attempts, temporary_password_email_last_attempt_at)
         VALUES (?, ?, ?, ?, ?, 'PENDING', 1, UTC_TIMESTAMP(3))`,
        [name, email, role, passwordHash, req.auth.staff.id]
      );
      staffId = result.insertId;
      await audit(connection, req.auth.staff.id, 'STAFF_CREATED', staffId, `Role: ${role}`);
      await connection.commit();
      publishAdminUpdate('STAFF_CREATED');
    } catch (error) {
      await connection.rollback();
      if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'That work email is already registered.' });
      return next(error);
    } finally {
      connection.release();
    }

    // The account is committed; SMTP is non-critical follow-up work and must not
    // hold the HTTP response (or the single background email queue) hostage.
    staffCredentialService.queueStaffCredentials({
      staffId, name, email, role, actorId: req.auth.staff.id, password
    });
    res.status(201).json({
      staff: { id: staffId, name, email, role, active: 1 },
      emailDelivery: {
        status: 'QUEUED',
        attempts: 1,
        message: 'Staff account created. The temporary-password email is being delivered in the background.'
      }
    });
  } catch (error) {
    next(error);
  }
});

router.post('/staff/:id/credentials-email/retry', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Provide a valid staff ID.' });
    const password = generateTemporaryPassword();
    const passwordHash = await bcrypt.hash(password, 12);
    const connection = await db.getConnection();
    let staff;
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute(
        `SELECT id, name, email, role, active, temporary_password_email_status,
            temporary_password_email_attempts,
            (temporary_password_email_status = 'FAILED' OR
              (temporary_password_email_status = 'PENDING' AND
                (temporary_password_email_last_attempt_at IS NULL OR
                 temporary_password_email_last_attempt_at < UTC_TIMESTAMP(3) - INTERVAL 5 MINUTE)))
              AS retry_allowed
         FROM staff WHERE id = ? FOR UPDATE`,
        [id]
      );
      if (!rows.length) {
        await connection.rollback();
        return res.status(404).json({ error: 'Staff account not found.' });
      }
      staff = rows[0];
      if (!staff.active || !staff.retry_allowed) {
        await connection.rollback();
        return res.status(409).json({ error: 'Only active accounts with a failed or stalled credentials email can be retried.' });
      }
      await connection.execute(
        `UPDATE staff SET password_hash = ?, temporary_password_email_status = 'PENDING',
           temporary_password_email_attempts = temporary_password_email_attempts + 1,
           temporary_password_email_last_attempt_at = UTC_TIMESTAMP(3)
         WHERE id = ?`,
        [passwordHash, id]
      );
      await audit(connection, req.auth.staff.id, 'STAFF_CREDENTIAL_EMAIL_RETRIED', id);
      await connection.commit();
      publishAdminUpdate('STAFF_CREDENTIAL_EMAIL_PENDING');
    } catch (error) {
      await connection.rollback();
      return next(error);
    } finally {
      connection.release();
    }
    let status = 'SENT';
    try {
      await sendStaffCredentialsEmail({ to: staff.email, name: staff.name, role: staff.role, password });
    } catch (error) {
      status = 'FAILED';
    }
    const auditConnection = await db.getConnection();
    try {
      await auditConnection.beginTransaction();
      await auditConnection.execute(
        'UPDATE staff SET temporary_password_email_status = ? WHERE id = ?',
        [status, id]
      );
      await audit(auditConnection, req.auth.staff.id, `STAFF_CREDENTIAL_EMAIL_${status}`, id);
      await auditConnection.commit();
    } catch (error) {
      await auditConnection.rollback();
      throw error;
    } finally {
      auditConnection.release();
    }
    publishAdminUpdate('STAFF_CREDENTIAL_EMAIL_UPDATED');
    res.json({
      emailDelivery: {
        status,
        attempts: Number(staff.temporary_password_email_attempts) + 1
      },
      message: status === 'SENT'
        ? 'A new temporary password was emailed.'
        : 'The credentials email failed again. Check SMTP settings before retrying.'
    });
  } catch (error) {
    next(error);
  }
});

router.patch('/staff/:id/role', async (req, res, next) => {
  const id = Number(req.params.id);
  const role = String(req.body.role || '').trim().toUpperCase();
  if (!Number.isSafeInteger(id) || id < 1 || !STAFF_ROLES.has(role)) {
    return res.status(400).json({ error: 'Provide a valid staff ID and role.' });
  }
  if (id === req.auth.staff.id) return res.status(400).json({ error: 'You cannot change your own role.' });
  let connection;
  let updatedStaff;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      'SELECT name, email, role FROM staff WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'Staff account not found.' });
    }
    const previousRole = rows[0].role;
    if (previousRole !== role) {
      await connection.execute('UPDATE staff SET role = ? WHERE id = ?', [role, id]);
      await audit(
        connection,
        req.auth.staff.id,
        'STAFF_ROLE_CHANGED',
        id,
        `${previousRole} to ${role}; role email PENDING`
      );
      updatedStaff = { ...rows[0], previousRole, role };
    }
    await connection.commit();
    publishAdminUpdate('STAFF_ROLE_CHANGED');
    if (!updatedStaff) {
      return res.json({
        message: 'Staff role is unchanged. No role notification email was sent.',
        emailDelivery: { status: 'NOT_SENT' }
      });
    }

    let emailStatus = 'SENT';
    try {
      await sendStaffRoleChangeEmail({
        to: updatedStaff.email,
        name: updatedStaff.name,
        previousRole: updatedStaff.previousRole,
        role: updatedStaff.role
      });
    } catch (error) {
      emailStatus = 'FAILED';
    }
    const detail = `Actor staff ID: ${req.auth.staff.id}; Staff ID: ${id}; ` +
      `${updatedStaff.previousRole} to ${updatedStaff.role}; role email ${emailStatus}`;
    await db.execute(
      `INSERT INTO admin_audit_logs (actor_staff_id, target_staff_id, action, details)
       VALUES (?, ?, ?, ?)`,
      [req.auth.staff.id, id, `STAFF_ROLE_EMAIL_${emailStatus}`, detail.slice(0, 255)]
    );
    publishAdminUpdate('STAFF_ROLE_EMAIL_UPDATED');
    res.json({
      message: emailStatus === 'SENT'
        ? 'Staff role updated and notification email sent.'
        : 'Staff role updated, but the notification email could not be sent.',
      emailDelivery: { status: emailStatus }
    });
  } catch (error) {
    if (connection) await connection.rollback();
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

router.patch('/staff/:id/active', async (req, res, next) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1 || typeof req.body.active !== 'boolean') {
    return res.status(400).json({ error: 'Provide a valid staff ID and active state.' });
  }
  if (id === req.auth.staff.id && !req.body.active) {
    return res.status(400).json({ error: 'You cannot deactivate your own account.' });
  }
  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    const [result] = await connection.execute('UPDATE staff SET active = ? WHERE id = ?', [req.body.active, id]);
    if (!result.affectedRows) {
      await connection.rollback();
      return res.status(404).json({ error: 'Staff account not found.' });
    }
    await audit(connection, req.auth.staff.id, req.body.active ? 'STAFF_ACTIVATED' : 'STAFF_DEACTIVATED', id);
    await connection.commit();
    publishAdminUpdate('STAFF_STATUS_UPDATED');
    res.json({ message: 'Staff account updated.' });
  } catch (error) {
    if (connection) await connection.rollback();
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

router.delete('/staff/:id', async (req, res, next) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ error: 'Provide a valid staff ID.' });
  }
  if (id === req.auth.staff.id) {
    return res.status(400).json({ error: 'You cannot remove your own account.' });
  }
  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      'SELECT id, role FROM staff WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'Staff account not found.' });
    }
    await audit(connection, req.auth.staff.id, 'STAFF_REMOVED', id);
    if (rows[0].role === 'DOCTOR') {
      const [appointments] = await connection.execute(
        `SELECT a.id, a.patient_id, p.name
         FROM appointments a JOIN patients p ON p.id = a.patient_id
         WHERE a.doctor_staff_id = ? AND a.status IN ('SCHEDULED', 'RESCHEDULED')
         FOR UPDATE`,
        [id]
      );
      for (const appointment of appointments) {
        await connection.execute(
          `UPDATE appointments SET status = 'CANCELLED',
             updated_by_staff_id = ?, updated_by_name = 'System administrator'
           WHERE id = ?`,
          [req.auth.staff.id, appointment.id]
        );
        await connection.execute(
          `UPDATE appointment_reminders SET status = 'CANCELLED'
           WHERE appointment_id = ? AND status IN ('PENDING', 'SENDING')`,
          [appointment.id]
        );
        await connection.execute(
          `INSERT INTO events
            (event_type, summary, patient_id, target_staff_id,
             created_by_type, created_by_id, related_entity_type, related_entity_id)
           VALUES ('APPOINTMENT_CANCELLED', ?, ?, ?, 'STAFF', ?, 'APPOINTMENT', ?)`,
          [`Follow-up appointment cancelled because its doctor account was removed (${appointment.name}).`,
            appointment.patient_id, id, req.auth.staff.id, appointment.id]
        );
      }
    }
    await connection.execute('DELETE FROM staff WHERE id = ?', [id]);
    await connection.commit();
    publishAdminUpdate('STAFF_REMOVED');
    res.json({ message: 'Staff account removed.' });
  } catch (error) {
    if (connection) await connection.rollback();
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

router.post('/notifications/:id/retry-email', async (req, res, next) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ error: 'Provide a valid notification ID.' });
  }
  try {
    const result = await notificationService.retryEmail(id, req.auth.staff.id);
    publishAdminUpdate('NOTIFICATION_DELIVERY_UPDATED');
    res.json(result);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

router.get('/nurse-assignments/options', async (req, res, next) => {
  try {
    res.json(await nurseAccessService.assignmentOptions());
  } catch (error) {
    next(error);
  }
});

router.get('/nurse-assignments', async (req, res, next) => {
  try {
    res.json({ assignments: await nurseAccessService.listAssignments(req.query.status) });
  } catch (error) {
    next(error);
  }
});

router.post('/nurse-assignments', async (req, res, next) => {
  try {
    const result = await nurseAccessService.createNurseAssignment(req.body, req.auth.staff);
    publishAdminUpdate('NURSE_ASSIGNMENT_CHANGED');
    res.status(201).json(result);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'One of those beds already has an active nurse assignment.' });
    }
    next(error);
  }
});

router.patch('/nurse-assignments/:id', async (req, res, next) => {
  try {
    const result = await nurseAccessService.updateNurseAssignment(
      req.params.id, req.body, req.auth.staff
    );
    publishAdminUpdate('NURSE_ASSIGNMENT_CHANGED');
    res.json(result);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'One of those beds already has an active nurse assignment.' });
    }
    next(error);
  }
});

router.post('/nurse-assignments/:id/end', async (req, res, next) => {
  try {
    const result = await nurseAccessService.endNurseAssignment(
      req.params.id, req.body, req.auth.staff
    );
    publishAdminUpdate('NURSE_ASSIGNMENT_CHANGED');
    res.json(result);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

router.patch('/patients/:id/category', async (req, res, next) => {
  try {
    const result = await workflowService.updatePatientCategory(req.params.id, req.body.patientCategory, {
      type: 'STAFF',
      id: req.auth.staff.id,
      name: req.auth.staff.name,
      role: req.auth.staff.role
    });
    publishAdminUpdate('PATIENT_CATEGORY_UPDATED');
    res.json(result);
  } catch (error) {
    if (/valid patient ID|valid patient category|Only receptionists and administrators|Patient was not found/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.get('/patients', async (req, res, next) => {
  const search = String(req.query.search || '').trim();
  if (search.length > 120) {
    return res.status(400).json({ error: 'Patient search must be 120 characters or fewer.' });
  }
  try {
    const pattern = `%${search}%`;
    const [patients] = await db.execute(
      `SELECT id, patient_code, name, patient_category
       FROM patients
       WHERE active = 1 AND (? = '' OR patient_code LIKE ? OR name LIKE ?)
       ORDER BY created_at DESC LIMIT 100`,
      [search, pattern, pattern]
    );
    res.json({ patients });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
module.exports.parseEventFilters = parseEventFilters;
module.exports.parseStaffPagination = parseStaffPagination;
module.exports.parseNotificationFilters = parseNotificationFilters;
