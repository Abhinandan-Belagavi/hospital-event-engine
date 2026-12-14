const db = require('../config/db');
const notifications = require('./notificationService');
const liveUpdates = require('./liveUpdateService');
const backgroundEmail = require('./backgroundEmailQueue');
const { ROLE_MAP } = require('./eventService');

const STAFF_ROLES = ['ADMIN', 'DOCTOR', 'NURSE', 'EMERGENCY_STAFF', 'RECEPTIONIST', 'BLOOD_BANK_STAFF'];
const EVENT_TYPES = Object.keys(ROLE_MAP);
const STATUS_ACTIONS = ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED'];
const STAGE_ACTIONS = {
  BLOOD_TEST_REQUESTED: ['SAMPLE_COLLECTED'],
  SAMPLE_COLLECTED: ['TEST_PROCESSING'],
  TEST_PROCESSING: ['RESULT_AVAILABLE'],
  BLOOD_REQUEST_CREATED: ['BLOOD_REQUEST_ACKNOWLEDGED'],
  BLOOD_SAMPLE_COLLECTED: ['BLOOD_SAMPLE_RECEIVED'],
  BLOOD_SAMPLE_RECEIVED: ['BLOOD_TEST_STARTED'],
  BLOOD_TEST_STARTED: ['BLOOD_TEST_RESULT_PUBLISHED'],
  BLOOD_TEST_RESULT_PUBLISHED: ['REVIEWED_BY_DOCTOR']
};
const STAGE_COMPLETION_ACTIONS = new Set(Object.values(STAGE_ACTIONS).flat());
const STAGE_COMPLETION_SQL = [...STAGE_COMPLETION_ACTIONS].map(action => `'${action}'`).join(', ');
const ACTIONS_BY_EVENT_TYPE = Object.fromEntries(EVENT_TYPES.map(eventType => [
  eventType,
  [...(STAGE_ACTIONS[eventType] || []), ...STATUS_ACTIONS]
]));

function validateRule(input) {
  input = input && typeof input === 'object' ? input : {};
  const eventType = String(input.eventType || '').trim().toUpperCase();
  const completionAction = String(input.completionAction || '').trim().toUpperCase();
  const responsibleRole = String(input.responsibleRole || '').trim().toUpperCase();
  const escalationRole = String(input.escalationRole || '').trim().toUpperCase() || null;
  const timeLimitMinutes = Number(input.timeLimitMinutes);
  const firstAlertDelayMinutes = Number(input.firstAlertDelayMinutes);
  const reminderIntervalMinutes = Number(input.reminderIntervalMinutes);
  const maxReminders = Number(input.maxReminders);
  const enabledValues = [true, false, 1, 0, '1', '0', 'true', 'false'];
  if (!enabledValues.includes(input.enabled)) throw new Error('Choose enabled or disabled for the rule status.');
  const timerValues = [
    input.timeLimitMinutes, input.firstAlertDelayMinutes,
    input.reminderIntervalMinutes, input.maxReminders
  ];
  if (timerValues.some(value => value === undefined || value === null ||
      (typeof value === 'string' && !value.trim()))) {
    throw new Error('Provide every time limit and reminder setting.');
  }
  const enabled = input.enabled === true || input.enabled === 1 ||
    input.enabled === '1' || input.enabled === 'true';

  if (!EVENT_TYPES.includes(eventType)) throw new Error('Choose a supported event type or workflow stage.');
  if (!ACTIONS_BY_EVENT_TYPE[eventType].includes(completionAction)) {
    throw new Error('Choose a completion action supported by this event type.');
  }
  if (!STAFF_ROLES.includes(responsibleRole)) throw new Error('Choose a valid responsible staff role.');
  if (escalationRole && !STAFF_ROLES.includes(escalationRole)) throw new Error('Choose a valid escalation role.');
  if (!Number.isSafeInteger(timeLimitMinutes) || timeLimitMinutes < 1 || timeLimitMinutes > 525600) {
    throw new Error('Time limit must be between 1 and 525600 minutes.');
  }
  if (!Number.isSafeInteger(firstAlertDelayMinutes) || firstAlertDelayMinutes < 0 || firstAlertDelayMinutes > 10080) {
    throw new Error('First overdue alert delay must be between 0 and 10080 minutes.');
  }
  if (!Number.isSafeInteger(reminderIntervalMinutes) || reminderIntervalMinutes < 1 || reminderIntervalMinutes > 525600) {
    throw new Error('Reminder interval must be between 1 and 525600 minutes.');
  }
  if (!Number.isSafeInteger(maxReminders) || maxReminders < 0 || maxReminders > 100) {
    throw new Error('Maximum reminders must be between 0 and 100.');
  }
  return {
    eventType, completionAction, timeLimitMinutes, responsibleRole,
    firstAlertDelayMinutes, reminderIntervalMinutes, maxReminders, escalationRole, enabled
  };
}

function completedAt(event, completionAction) {
  const timestampColumn = {
    OPEN: 'opened_at',
    ACKNOWLEDGED: 'acknowledged_at',
    IN_PROGRESS: 'in_progress_at',
    RESOLVED: 'workflow_completed_at'
  }[completionAction];
  if (timestampColumn) return event[timestampColumn] || null;
  return event.stage_completed_at || null;
}

function actionComplete(event, completionAction) {
  if (completedAt(event, completionAction)) return true;
  const statusRank = { PENDING: 0, PROCESSING: 0, OPEN: 1, ACKNOWLEDGED: 2, IN_PROGRESS: 3, RESOLVED: 4 };
  const actionRank = { OPEN: 1, ACKNOWLEDGED: 2, IN_PROGRESS: 3, RESOLVED: 4 };
  return actionRank[completionAction] !== undefined &&
    statusRank[event.status] >= actionRank[completionAction];
}

function actionTrackable(event, completionAction) {
  return !STAGE_COMPLETION_ACTIONS.has(completionAction) ||
    Boolean(event.stage_completed_at || event.current_stage_event);
}

function evaluateDeadline({ createdAt, timeLimitMinutes, firstAlertDelayMinutes }, now) {
  const timestamp = value => {
    if (value instanceof Date) return value.getTime();
    const normalized = String(value).trim().replace(' ', 'T');
    return Date.parse(/[zZ]|[+-]\d{2}:\d{2}$/.test(normalized) ? normalized : `${normalized}Z`);
  };
  const created = timestamp(createdAt);
  const current = timestamp(now);
  if (!Number.isFinite(created) || !Number.isFinite(current)) {
    throw new Error('Deadline timestamps must be valid UTC dates.');
  }
  const deadlineAt = created + Number(timeLimitMinutes) * 60000;
  const alertAt = deadlineAt + Number(firstAlertDelayMinutes) * 60000;
  return {
    deadlineAt: new Date(deadlineAt),
    isOverdue: current >= deadlineAt,
    firstAlertDue: current >= alertAt
  };
}

function nextAlert(alert, rule) {
  if (Number(alert.reminders_sent) < Number(rule.max_reminders)) {
    const remindersSent = Number(alert.reminders_sent) + 1;
    return {
      type: 'REMINDER',
      role: rule.responsible_role,
      remindersSent,
      escalatedAt: alert.escalated_at,
      hasMore: remindersSent < Number(rule.max_reminders) || Boolean(rule.escalation_role)
    };
  }
  if (rule.escalation_role && !alert.escalated_at) {
    return {
      type: 'ESCALATION',
      role: rule.escalation_role,
      remindersSent: Number(alert.reminders_sent),
      escalatedAt: true,
      hasMore: false
    };
  }
  return null;
}

async function listRules() {
  const [rules] = await db.execute(
    `SELECT id, event_type, completion_action, time_limit_minutes, responsible_role,
        first_alert_delay_minutes, reminder_interval_minutes, max_reminders,
        escalation_role, enabled, created_at, updated_at,
        (SELECT COUNT(*) FROM event_sla_alerts a
         WHERE a.rule_id = event_sla_rules.id) AS alert_count,
        (SELECT COUNT(*) FROM event_sla_alerts a
         WHERE a.rule_id = event_sla_rules.id AND a.closed_at IS NULL) AS active_alert_count,
        (SELECT MAX(h.notified_at) FROM event_sla_alert_history h
         JOIN event_sla_alerts a ON a.id = h.alert_id
         WHERE a.rule_id = event_sla_rules.id) AS last_alert_at
     FROM event_sla_rules ORDER BY event_type`
  );
  return {
    rules,
    eventTypes: EVENT_TYPES,
    roles: STAFF_ROLES,
    actionsByEventType: ACTIONS_BY_EVENT_TYPE
  };
}

async function createRule(input) {
  const rule = validateRule(input);
  const [result] = await db.execute(
    `INSERT INTO event_sla_rules
      (event_type, completion_action, time_limit_minutes, responsible_role,
       first_alert_delay_minutes, reminder_interval_minutes, max_reminders, escalation_role, enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [rule.eventType, rule.completionAction, rule.timeLimitMinutes, rule.responsibleRole,
      rule.firstAlertDelayMinutes, rule.reminderIntervalMinutes, rule.maxReminders,
      rule.escalationRole, rule.enabled]
  );
  return result.insertId;
}

async function updateRule(id, input) {
  const rule = validateRule(input);
  const [result] = await db.execute(
    `UPDATE event_sla_rules SET event_type = ?, completion_action = ?, time_limit_minutes = ?,
       responsible_role = ?, first_alert_delay_minutes = ?, reminder_interval_minutes = ?,
       max_reminders = ?, escalation_role = ?, enabled = ?
     WHERE id = ?`,
    [rule.eventType, rule.completionAction, rule.timeLimitMinutes, rule.responsibleRole,
      rule.firstAlertDelayMinutes, rule.reminderIntervalMinutes, rule.maxReminders,
      rule.escalationRole, rule.enabled, id]
  );
  if (result.affectedRows > 0) return true;
  const [rows] = await db.execute('SELECT id FROM event_sla_rules WHERE id = ?', [id]);
  return rows.length > 0;
}

async function setRuleEnabled(id, enabled) {
  const [result] = await db.execute(
    'UPDATE event_sla_rules SET enabled = ? WHERE id = ?',
    [enabled, id]
  );
  if (result.affectedRows > 0) return true;
  const [rows] = await db.execute('SELECT id, enabled FROM event_sla_rules WHERE id = ?', [id]);
  return rows.length > 0;
}

async function deleteRule(id) {
  const [rules] = await db.execute('SELECT id FROM event_sla_rules WHERE id = ?', [id]);
  if (!rules.length) return false;
  const [[usage]] = await db.execute(
    'SELECT COUNT(*) AS total FROM event_sla_alerts WHERE rule_id = ?',
    [id]
  );
  if (Number(usage.total) > 0) {
    const error = new Error(
      `This rule has ${usage.total} generated alert(s) in its history and cannot be deleted. Disable it instead.`
    );
    error.statusCode = 409;
    throw error;
  }
  await db.execute('DELETE FROM event_sla_rules WHERE id = ?', [id]);
  return true;
}

function alertState(alert) {
  if (alert.closed_at) return 'CLOSED';
  if (alert.completed_at) return 'COMPLETED';
  if (alert.escalated_at) return 'ESCALATED';
  if (alert.next_alert_at === null) return 'EXHAUSTED';
  return 'OVERDUE';
}

async function listAlerts({ status = 'ACTIVE', eventType = null, ruleId = null,
  page = 1, pageSize = 20 } = {}) {
  const conditions = [];
  const params = [];
  if (status === 'ACTIVE') conditions.push('a.closed_at IS NULL');
  else if (status === 'CLOSED') conditions.push('a.closed_at IS NOT NULL');
  if (eventType) {
    conditions.push('r.event_type = ?');
    params.push(eventType);
  }
  if (ruleId) {
    conditions.push('a.rule_id = ?');
    params.push(ruleId);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const [[stats]] = await db.execute(
    `SELECT COUNT(*) AS total,
        COALESCE(SUM(a.closed_at IS NULL), 0) AS active,
        COALESCE(SUM(a.closed_at IS NOT NULL), 0) AS closed,
        COALESCE(SUM(a.escalated_at IS NOT NULL), 0) AS escalated,
        COALESCE(SUM(a.reminders_sent), 0) AS reminders
     FROM event_sla_alerts a JOIN event_sla_rules r ON r.id = a.rule_id`
  );
  const [[{ total }]] = await db.execute(
    `SELECT COUNT(*) AS total
     FROM event_sla_alerts a JOIN event_sla_rules r ON r.id = a.rule_id
     ${where}`,
    params
  );
  const [alerts] = await db.execute(
    `SELECT a.id, a.event_id, a.rule_id, a.completion_action, a.deadline_at, a.overdue_at,
        a.next_alert_at, a.alert_count, a.reminders_sent, a.escalated_at, a.completed_at,
        a.closed_at, a.created_at, a.updated_at,
        r.event_type, r.responsible_role, r.escalation_role, r.enabled AS rule_enabled,
        e.summary, e.priority, e.status AS workflow_status, e.processing_status
     FROM event_sla_alerts a
     JOIN event_sla_rules r ON r.id = a.rule_id
     JOIN events e ON e.id = a.event_id
     ${where}
     ORDER BY a.closed_at IS NULL DESC, a.deadline_at DESC, a.id DESC
     LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize]
  );
  return {
    alerts: alerts.map(alert => ({ ...alert, state: alertState(alert) })),
    stats: {
      total: Number(stats.total) || 0,
      active: Number(stats.active) || 0,
      closed: Number(stats.closed) || 0,
      escalated: Number(stats.escalated) || 0,
      reminders: Number(stats.reminders) || 0
    },
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize)
    },
    eventTypes: EVENT_TYPES
  };
}

async function getAlertDetail(id) {
  const [alerts] = await db.execute(
    `SELECT a.id, a.event_id, a.rule_id, a.completion_action, a.deadline_at, a.overdue_at,
        a.next_alert_at, a.alert_count, a.reminders_sent, a.escalated_at, a.completed_at,
        a.closed_at, a.created_at, a.updated_at,
        r.event_type, r.responsible_role, r.escalation_role, r.enabled AS rule_enabled,
        e.summary, e.priority, e.status AS workflow_status, e.processing_status, e.created_at AS event_created_at
     FROM event_sla_alerts a
     JOIN event_sla_rules r ON r.id = a.rule_id
     JOIN events e ON e.id = a.event_id
     WHERE a.id = ?`,
    [id]
  );
  if (!alerts.length) return null;
  const [history] = await db.execute(
    `SELECT sequence_number, alert_type, recipient_role, notified_at
     FROM event_sla_alert_history WHERE alert_id = ? ORDER BY sequence_number`,
    [id]
  );
  return { alert: { ...alerts[0], state: alertState(alerts[0]) }, history };
}

function describeEventSla(event) {
  const action = event.sla_completion_action;
  if (!action) return { status: 'NOT_CONFIGURED', deadlineAt: null, completionAction: null };
  const slaEvent = { ...event, status: event.workflow_status };
  if (!actionTrackable(slaEvent, action)) {
    return {
      status: 'NOT_TRACKED',
      deadlineAt: event.sla_deadline_at || null,
      completionAction: action
    };
  }
  if (actionComplete(slaEvent, action)) {
    return {
      status: 'COMPLETE',
      deadlineAt: event.sla_deadline_at || null,
      completionAction: action
    };
  }
  const deadline = event.sla_deadline_at ? new Date(`${String(event.sla_deadline_at).replace(' ', 'T')}Z`) : null;
  if (!deadline || Number.isNaN(deadline.getTime())) {
    return { status: 'UNKNOWN', deadlineAt: event.sla_deadline_at || null, completionAction: action };
  }
  const now = Date.now();
  if (now >= deadline.getTime()) {
    return {
      status: 'OVERDUE',
      deadlineAt: event.sla_deadline_at,
      completionAction: action
    };
  }
  if (deadline.getTime() - now <= 15 * 60000) {
    return {
      status: 'AT_RISK',
      deadlineAt: event.sla_deadline_at,
      completionAction: action
    };
  }
  return { status: 'ON_TRACK', deadlineAt: event.sla_deadline_at, completionAction: action };
}

async function closeInactiveAlerts() {
  const [alerts] = await db.execute(
    `SELECT a.id, a.completion_action, r.enabled, r.completion_action AS rule_completion_action,
        r.event_type AS rule_event_type, e.event_type, e.status, e.opened_at, e.acknowledged_at,
        e.in_progress_at, e.workflow_completed_at, e.stage_completed_at,
        (EXISTS (SELECT 1 FROM blood_tests bt WHERE bt.stage_event_id = e.id) OR
         EXISTS (SELECT 1 FROM blood_requests br WHERE br.stage_event_id = e.id)) AS current_stage_event
     FROM event_sla_alerts a
     LEFT JOIN event_sla_rules r ON r.id = a.rule_id
     JOIN events e ON e.id = a.event_id
     WHERE a.closed_at IS NULL LIMIT 500`
  );
  for (const alert of alerts) {
    const completed = completedAt(alert, alert.completion_action);
    if (alert.enabled && alert.rule_completion_action === alert.completion_action &&
        alert.rule_event_type === alert.event_type &&
        actionTrackable(alert, alert.completion_action) &&
        !actionComplete(alert, alert.completion_action)) continue;
    await db.execute(
      `UPDATE event_sla_alerts SET completed_at = ?, closed_at = UTC_TIMESTAMP(3),
         next_alert_at = NULL WHERE id = ? AND closed_at IS NULL`,
      [completed, alert.id]
    );
  }
}

async function recordInitialAlert(candidate) {
  const connection = await db.getConnection();
  let users = [];
  let event;
  let shouldNotify = false;
  try {
    await connection.beginTransaction();
    const [events] = await connection.execute(
      `SELECT id, event_type, summary, priority, patient_id, target_staff_id, previous_staff_id,
          created_at, status, opened_at,
          acknowledged_at, in_progress_at, workflow_completed_at, stage_completed_at,
          (EXISTS (SELECT 1 FROM blood_tests bt WHERE bt.stage_event_id = events.id) OR
           EXISTS (SELECT 1 FROM blood_requests br WHERE br.stage_event_id = events.id)) AS current_stage_event
       FROM events WHERE id = ? FOR UPDATE`,
      [candidate.event_id]
    );
    const [rules] = await connection.execute(
      `SELECT id, completion_action, time_limit_minutes, responsible_role,
          first_alert_delay_minutes, reminder_interval_minutes, max_reminders,
          escalation_role, enabled
       FROM event_sla_rules WHERE id = ? FOR UPDATE`,
      [candidate.rule_id]
    );
    if (!events.length || !rules.length || !rules[0].enabled ||
        !actionTrackable(events[0], rules[0].completion_action) ||
        actionComplete(events[0], rules[0].completion_action)) {
      await connection.rollback();
      return false;
    }
    event = events[0];
    const rule = rules[0];
    const [insert] = await connection.execute(
      `INSERT IGNORE INTO event_sla_alerts
        (event_id, rule_id, completion_action, deadline_at, overdue_at, next_alert_at)
       SELECT e.id, r.id, r.completion_action,
          DATE_ADD(e.created_at, INTERVAL r.time_limit_minutes MINUTE),
          DATE_ADD(e.created_at, INTERVAL r.time_limit_minutes MINUTE),
          DATE_ADD(UTC_TIMESTAMP(3), INTERVAL r.reminder_interval_minutes MINUTE)
       FROM events e JOIN event_sla_rules r ON r.id = ?
       WHERE e.id = ? AND r.enabled = 1
         AND UTC_TIMESTAMP(3) >= DATE_ADD(
           DATE_ADD(e.created_at, INTERVAL r.time_limit_minutes MINUTE),
           INTERVAL r.first_alert_delay_minutes MINUTE)`,
      [rule.id, event.id]
    );
    if (!insert.affectedRows) {
      await connection.rollback();
      return false;
    }
    const alertId = insert.insertId;
    const followUpEnabled = Number(rule.max_reminders) > 0 || Boolean(rule.escalation_role);
    await connection.execute(
      `INSERT INTO event_sla_alert_history (alert_id, sequence_number, alert_type, recipient_role)
       VALUES (?, 1, 'OVERDUE', ?)`,
      [alertId, rule.responsible_role]
    );
    if (!followUpEnabled) {
      await connection.execute(
        'UPDATE event_sla_alerts SET next_alert_at = NULL WHERE id = ?',
        [alertId]
      );
    }
    users = await notifications.createForSlaAlert(
      connection, { ...event, slaAlertType: 'OVERDUE' }, rule.responsible_role, 'OVERDUE'
    );
    await connection.commit();
    shouldNotify = true;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  if (shouldNotify) {
    const payload = { ...event, slaAlertType: 'OVERDUE' };
    backgroundEmail.enqueue(() => notifications.emailUsers(users, payload));
    return true;
  }
  return false;
}

async function recordFollowUp(candidate) {
  const connection = await db.getConnection();
  let users = [];
  let event;
  let alertType;
  let shouldNotify = false;
  try {
    await connection.beginTransaction();
    const [alerts] = await connection.execute(
      `SELECT a.id, a.event_id, a.rule_id, a.alert_count, a.reminders_sent,
          a.escalated_at, a.closed_at, a.next_alert_at, a.completion_action,
          r.completion_action AS current_completion_action, r.event_type AS rule_event_type,
          r.responsible_role, r.escalation_role, r.max_reminders,
          r.reminder_interval_minutes, r.enabled
       FROM event_sla_alerts a JOIN event_sla_rules r ON r.id = a.rule_id
       WHERE a.id = ? FOR UPDATE`,
      [candidate.alert_id]
    );
    if (!alerts.length || !alerts[0].enabled || alerts[0].closed_at || !alerts[0].next_alert_at) {
      await connection.rollback();
      return false;
    }
    const alert = alerts[0];
    const [events] = await connection.execute(
      `SELECT id, event_type, summary, priority, patient_id, target_staff_id, previous_staff_id,
          status, opened_at, acknowledged_at,
          in_progress_at, workflow_completed_at, stage_completed_at,
          (EXISTS (SELECT 1 FROM blood_tests bt WHERE bt.stage_event_id = events.id) OR
           EXISTS (SELECT 1 FROM blood_requests br WHERE br.stage_event_id = events.id)) AS current_stage_event
       FROM events WHERE id = ? FOR UPDATE`,
      [alert.event_id]
    );
    if (!events.length || alert.completion_action !== alert.current_completion_action ||
        events[0].event_type !== alert.rule_event_type ||
        !actionTrackable(events[0], alert.completion_action) ||
        actionComplete(events[0], alert.completion_action)) {
      await connection.execute(
        `UPDATE event_sla_alerts SET completed_at = ?, closed_at = UTC_TIMESTAMP(3),
           next_alert_at = NULL WHERE id = ? AND closed_at IS NULL`,
        [events.length ? completedAt(events[0], alert.completion_action) : null, alert.id]
      );
      await connection.commit();
      return false;
    }
    const notification = nextAlert(alert, alert);
    if (!notification) {
      await connection.execute(
        'UPDATE event_sla_alerts SET next_alert_at = NULL WHERE id = ?',
        [alert.id]
      );
      await connection.commit();
      return false;
    }
    alertType = notification.type;
    const sequence = Number(alert.alert_count) + 1;
    const [result] = await connection.execute(
      `UPDATE event_sla_alerts SET alert_count = ?, reminders_sent = ?,
          escalated_at = ${notification.type === 'ESCALATION' ? 'UTC_TIMESTAMP(3)' : 'escalated_at'},
          next_alert_at = ${notification.hasMore
            ? 'TIMESTAMPADD(MINUTE, ?, UTC_TIMESTAMP(3))'
            : 'NULL'}
       WHERE id = ? AND closed_at IS NULL
         AND next_alert_at <= UTC_TIMESTAMP(3)`,
      [sequence, notification.remindersSent,
        ...(notification.hasMore ? [alert.reminder_interval_minutes] : []), alert.id]
    );
    if (!result.affectedRows) {
      await connection.rollback();
      return false;
    }
    await connection.execute(
      `INSERT INTO event_sla_alert_history (alert_id, sequence_number, alert_type, recipient_role)
       VALUES (?, ?, ?, ?)`,
      [alert.id, sequence, alertType, notification.role]
    );
    event = events[0];
    users = await notifications.createForSlaAlert(
      connection, { ...event, slaAlertType: alertType }, notification.role, alertType
    );
    await connection.commit();
    shouldNotify = true;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  if (shouldNotify) {
    const payload = { ...event, slaAlertType: alertType };
    backgroundEmail.enqueue(() => notifications.emailUsers(users, payload));
    return true;
  }
  return false;
}

async function monitorDeadlines() {
  await closeInactiveAlerts();
  const [candidates] = await db.execute(
    `SELECT r.id AS rule_id, e.id AS event_id, a.id AS alert_id
     FROM events e JOIN event_sla_rules r ON r.event_type = e.event_type AND r.enabled = 1
     LEFT JOIN event_sla_alerts a ON a.event_id = e.id AND a.rule_id = r.id
     WHERE ((a.id IS NULL AND UTC_TIMESTAMP(3) >= DATE_ADD(
              DATE_ADD(e.created_at, INTERVAL r.time_limit_minutes MINUTE),
              INTERVAL r.first_alert_delay_minutes MINUTE))
            OR (a.closed_at IS NULL AND a.next_alert_at <= UTC_TIMESTAMP(3)))
       AND (a.id IS NOT NULL OR CASE WHEN r.completion_action IN (${STAGE_COMPLETION_SQL}) THEN
              e.stage_completed_at IS NULL AND
              (EXISTS (SELECT 1 FROM blood_tests bt WHERE bt.stage_event_id = e.id) OR
               EXISTS (SELECT 1 FROM blood_requests br WHERE br.stage_event_id = e.id))
            ELSE CASE r.completion_action
              WHEN 'OPEN' THEN e.opened_at IS NULL
                AND e.status NOT IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED')
              WHEN 'ACKNOWLEDGED' THEN e.acknowledged_at IS NULL
                AND e.status NOT IN ('ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED')
              WHEN 'IN_PROGRESS' THEN e.in_progress_at IS NULL
                AND e.status NOT IN ('IN_PROGRESS', 'RESOLVED')
              WHEN 'RESOLVED' THEN e.workflow_completed_at IS NULL AND e.status <> 'RESOLVED'
              ELSE FALSE END
            END)
     ORDER BY e.created_at, e.id LIMIT 100`
  );
  let alertsRecorded = 0;
  for (const candidate of candidates) {
    const recorded = candidate.alert_id
      ? await recordFollowUp(candidate)
      : await recordInitialAlert(candidate);
    if (recorded) alertsRecorded += 1;
  }
  if (alertsRecorded) {
    liveUpdates.publishUpdate({ type: 'EVENT_SLA_UPDATED', roles: ['ADMIN'] });
  }
  return alertsRecorded;
}

module.exports = {
  STAFF_ROLES, EVENT_TYPES, ACTIONS_BY_EVENT_TYPE, STAGE_COMPLETION_ACTIONS,
  validateRule, completedAt, actionComplete, actionTrackable, evaluateDeadline, nextAlert,
  listRules, createRule, updateRule, setRuleEnabled, deleteRule,
  listAlerts, getAlertDetail, describeEventSla, monitorDeadlines
};
