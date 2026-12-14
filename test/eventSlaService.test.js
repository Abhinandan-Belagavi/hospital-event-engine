const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../backend/config/db');
const notifications = require('../backend/services/notificationService');
const liveUpdates = require('../backend/services/liveUpdateService');
const backgroundEmail = require('../backend/services/backgroundEmailQueue');
const sla = require('../backend/services/eventSlaService');

function sqlTimestamp(date) {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

function createMonitorHarness({ eventAgeMinutes = 2, timeLimitMinutes = 1 } = {}) {
  const now = Date.now();
  const state = {
    event: {
      id: 70,
      event_type: 'GENERAL',
      summary: 'Follow up on an equipment request.',
      priority: 'NORMAL',
      status: 'OPEN',
      processing_status: 'PROCESSED',
      created_at: sqlTimestamp(new Date(now - eventAgeMinutes * 60000)),
      opened_at: sqlTimestamp(new Date(now - eventAgeMinutes * 60000 + 1000)),
      acknowledged_at: null,
      in_progress_at: null,
      workflow_completed_at: null,
      stage_completed_at: null
    },
    rule: {
      id: 8,
      event_type: 'GENERAL',
      completion_action: 'RESOLVED',
      time_limit_minutes: timeLimitMinutes,
      responsible_role: 'NURSE',
      first_alert_delay_minutes: 0,
      reminder_interval_minutes: 10,
      max_reminders: 1,
      escalation_role: 'ADMIN',
      enabled: 1
    },
    alerts: [],
    history: [],
    notifications: new Map()
  };

  function alertWithRule(alert) {
    return {
      ...state.rule,
      ...alert,
      current_completion_action: state.rule.completion_action,
      rule_event_type: state.rule.event_type,
      id: alert.id
    };
  }

  const originalExecute = db.execute;
  const originalGetConnection = db.getConnection;
  const originalEmailUsers = notifications.emailUsers;
  const originalPublishUpdate = liveUpdates.publishUpdate;

  db.execute = async (sql, params = []) => {
    if (sql.includes('FROM event_sla_alerts a') && sql.includes('WHERE a.closed_at IS NULL')) {
      return [state.alerts.filter(alert => !alert.closed_at).map(alert => ({
        ...state.event,
        ...alert,
        id: alert.id,
        enabled: state.rule.enabled,
        rule_completion_action: state.rule.completion_action,
        rule_event_type: state.rule.event_type
      }))];
    }
    if (sql.includes('FROM events e JOIN event_sla_rules')) {
      const alert = state.alerts.find(item => item.event_id === state.event.id && item.rule_id === state.rule.id);
      const due = sla.evaluateDeadline({
        createdAt: state.event.created_at,
        timeLimitMinutes: state.rule.time_limit_minutes,
        firstAlertDelayMinutes: state.rule.first_alert_delay_minutes
      }, new Date().toISOString()).firstAlertDue;
      const followUpDue = alert && !alert.closed_at && alert.next_alert_at &&
        Date.parse(`${alert.next_alert_at.replace(' ', 'T')}Z`) <= Date.now();
      return [[
        ...(!alert && due ? [{ rule_id: state.rule.id, event_id: state.event.id, alert_id: null }] : []),
        ...(followUpDue ? [{ rule_id: state.rule.id, event_id: state.event.id, alert_id: alert.id }] : [])
      ]];
    }
    if (sql.startsWith('UPDATE event_sla_alerts SET completed_at')) {
      const alert = state.alerts.find(item => item.id === params[1]);
      if (alert) {
        alert.completed_at = params[0];
        alert.closed_at = sqlTimestamp(new Date());
        alert.next_alert_at = null;
      }
      return [{ affectedRows: alert ? 1 : 0 }];
    }
    throw new Error(`Unexpected database query: ${sql}`);
  };

  db.getConnection = async () => ({
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params = []) {
      if (sql.includes('FROM events WHERE id = ?')) return [[state.event]];
      if (sql.includes('FROM event_sla_rules WHERE id = ?')) return [[state.rule]];
      if (sql.includes('FROM event_sla_alerts a JOIN event_sla_rules')) {
        const alert = state.alerts.find(item => item.id === params[0]);
        return [alert ? [alertWithRule(alert)] : []];
      }
      if (sql.startsWith('INSERT IGNORE INTO event_sla_alerts')) {
        const exists = state.alerts.some(alert =>
          alert.event_id === state.event.id && alert.rule_id === state.rule.id
        );
        const due = sla.evaluateDeadline({
          createdAt: state.event.created_at,
          timeLimitMinutes: state.rule.time_limit_minutes,
          firstAlertDelayMinutes: state.rule.first_alert_delay_minutes
        }, new Date().toISOString()).firstAlertDue;
        if (exists || !due || !state.rule.enabled) return [{ affectedRows: 0 }];
        const deadline = sla.evaluateDeadline({
          createdAt: state.event.created_at,
          timeLimitMinutes: state.rule.time_limit_minutes,
          firstAlertDelayMinutes: state.rule.first_alert_delay_minutes
        }, new Date().toISOString()).deadlineAt;
        const followUp = state.rule.max_reminders || state.rule.escalation_role;
        const alert = {
          id: state.alerts.length + 1,
          event_id: state.event.id,
          rule_id: state.rule.id,
          completion_action: state.rule.completion_action,
          deadline_at: sqlTimestamp(deadline),
          overdue_at: sqlTimestamp(deadline),
          next_alert_at: followUp
            ? sqlTimestamp(new Date(Date.now() + state.rule.reminder_interval_minutes * 60000))
            : null,
          alert_count: 1,
          reminders_sent: 0,
          escalated_at: null,
          completed_at: null,
          closed_at: null
        };
        state.alerts.push(alert);
        return [{ affectedRows: 1, insertId: alert.id }];
      }
      if (sql.startsWith('INSERT INTO event_sla_alert_history')) {
        state.history.push(sql.includes("'OVERDUE'")
          ? {
            alert_id: params[0], sequence_number: 1,
            alert_type: 'OVERDUE', recipient_role: params[1]
          }
          : {
            alert_id: params[0], sequence_number: params[1],
            alert_type: params[2], recipient_role: params[3]
          });
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('UPDATE event_sla_alerts SET next_alert_at = NULL')) {
        const alert = state.alerts.find(item => item.id === params[0]);
        if (alert) alert.next_alert_at = null;
        return [{ affectedRows: alert ? 1 : 0 }];
      }
      if (sql.startsWith('SELECT id, email, name FROM staff')) {
        return [[{ id: 4, email: 'nurse@example.invalid', name: 'Nurse' }]];
      }
      if (sql.startsWith('INSERT INTO notifications')) {
        state.notifications.set(`${params[0]}-${params[1]}`, { title: params[2], message: params[3] });
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE event_sla_alerts SET alert_count')) {
        const sequence = params[0];
        const remindersSent = params[1];
        const hasMore = sql.includes('TIMESTAMPADD(MINUTE, ?, UTC_TIMESTAMP(3))');
        const alertId = params[hasMore ? 3 : 2];
        const alert = state.alerts.find(item => item.id === alertId);
        if (!alert || alert.closed_at ||
            Date.parse(`${alert.next_alert_at.replace(' ', 'T')}Z`) > Date.now()) {
          return [{ affectedRows: 0 }];
        }
        alert.alert_count = sequence;
        alert.reminders_sent = remindersSent;
        if (sql.includes("escalated_at = UTC_TIMESTAMP(3)")) alert.escalated_at = sqlTimestamp(new Date());
        alert.next_alert_at = hasMore
          ? sqlTimestamp(new Date(Date.now() + params[2] * 60000))
          : null;
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE event_sla_alerts SET completed_at')) {
        const alert = state.alerts.find(item => item.id === params[1]);
        if (alert) {
          alert.completed_at = params[0];
          alert.closed_at = sqlTimestamp(new Date());
          alert.next_alert_at = null;
        }
        return [{ affectedRows: alert ? 1 : 0 }];
      }
      throw new Error(`Unexpected connection query: ${sql}`);
    }
  });
  notifications.emailUsers = async () => {};
  liveUpdates.publishUpdate = () => {};

  return {
    state,
    async restore() {
      // SLA alerts queue notification email asynchronously; drain it while the
      // stubs are still installed so no real delivery is attempted.
      await backgroundEmail.whenIdle();
      db.execute = originalExecute;
      db.getConnection = originalGetConnection;
      notifications.emailUsers = originalEmailUsers;
      liveUpdates.publishUpdate = originalPublishUpdate;
    }
  };
}

test('deadline evaluation distinguishes on-time completion, overdue state, and delayed first alert', () => {
  const createdAt = '2026-10-26 10:00:00.000';
  const onTime = sla.evaluateDeadline({
    createdAt, timeLimitMinutes: 30, firstAlertDelayMinutes: 0
  }, '2026-10-26T10:29:59.999Z');
  assert.equal(onTime.isOverdue, false);
  assert.equal(onTime.firstAlertDue, false);

  const overdueButDelayed = sla.evaluateDeadline({
    createdAt, timeLimitMinutes: 30, firstAlertDelayMinutes: 5
  }, '2026-10-26T10:32:00.000Z');
  assert.equal(overdueButDelayed.isOverdue, true);
  assert.equal(overdueButDelayed.firstAlertDue, false);

  const alertDue = sla.evaluateDeadline({
    createdAt, timeLimitMinutes: 30, firstAlertDelayMinutes: 5
  }, '2026-10-26T10:35:00.000Z');
  assert.equal(alertDue.firstAlertDue, true);
});

test('rules accept only supported workflow actions and bounded timer settings', () => {
  const valid = {
    eventType: 'BLOOD_TEST_REQUESTED',
    completionAction: 'SAMPLE_COLLECTED',
    timeLimitMinutes: 120,
    responsibleRole: 'NURSE',
    firstAlertDelayMinutes: 0,
    reminderIntervalMinutes: 60,
    maxReminders: 2,
    escalationRole: 'ADMIN',
    enabled: true
  };
  assert.equal(sla.validateRule(valid).completionAction, 'SAMPLE_COLLECTED');
  assert.throws(() => sla.validateRule({ ...valid, completionAction: 'RESULT_AVAILABLE' }), /supported/);
  assert.throws(() => sla.validateRule({ ...valid, timeLimitMinutes: 0 }), /Time limit/);
  assert.throws(() => sla.validateRule({ ...valid, responsibleRole: 'PATIENT' }), /responsible staff role/);
});

test('blood-test stage deadlines require an exact stage link instead of guessing by patient', () => {
  assert.equal(sla.actionTrackable({ stage_completed_at: null, current_stage_event: 0 }, 'SAMPLE_COLLECTED'), false);
  assert.equal(sla.actionTrackable({ stage_completed_at: null, current_stage_event: 1 }, 'SAMPLE_COLLECTED'), true);
  assert.equal(sla.actionTrackable({ stage_completed_at: '2026-10-26 10:00:00.000' }, 'SAMPLE_COLLECTED'), true);
  assert.equal(sla.actionTrackable({ current_stage_event: 0 }, 'RESOLVED'), true);
});

test('a completed registration is independent from later pending workflow events', () => {
  const registration = {
    event_type: 'PATIENT_REGISTERED',
    status: 'OPEN',
    opened_at: '2026-10-26 10:00:00.000'
  };
  const laterAppointment = {
    event_type: 'APPOINTMENT_REQUEST',
    status: 'PENDING',
    opened_at: null
  };
  assert.equal(sla.actionComplete(registration, 'OPEN'), true);
  assert.equal(sla.actionComplete(laterAppointment, 'RESOLVED'), false);
});

test('reminders escalate after the configured maximum and stop thereafter', () => {
  const rule = { max_reminders: 1, responsible_role: 'NURSE', escalation_role: 'ADMIN' };
  const initial = { reminders_sent: 0, escalated_at: null };
  assert.deepEqual(sla.nextAlert(initial, rule), {
    type: 'REMINDER', role: 'NURSE', remindersSent: 1, escalatedAt: null, hasMore: true
  });
  const exhausted = { reminders_sent: 1, escalated_at: null };
  assert.deepEqual(sla.nextAlert(exhausted, rule), {
    type: 'ESCALATION', role: 'ADMIN', remindersSent: 1, escalatedAt: true, hasMore: false
  });
  assert.equal(sla.nextAlert({ ...exhausted, escalated_at: '2026-10-26 10:00:00.000' }, rule), null);
  assert.equal(sla.nextAlert({ reminders_sent: 0, escalated_at: null }, {
    ...rule, max_reminders: 0, escalation_role: null
  }), null);
});

test('monitor persists a single overdue alert across a monitor restart and closes it on completion', async () => {
  const harness = createMonitorHarness();
  try {
    assert.equal(await sla.monitorDeadlines(), 1);
    assert.equal(harness.state.event.processing_status, 'PROCESSED');
    assert.equal(harness.state.history.length, 1);
    assert.equal(harness.state.history[0].alert_type, 'OVERDUE');
    assert.equal(harness.state.notifications.size, 1);

    const servicePath = require.resolve('../backend/services/eventSlaService');
    delete require.cache[servicePath];
    const restartedMonitor = require(servicePath);
    assert.equal(await restartedMonitor.monitorDeadlines(), 0);
    assert.equal(harness.state.history.length, 1);
    assert.equal(harness.state.notifications.size, 1);

    harness.state.event.status = 'RESOLVED';
    harness.state.event.workflow_completed_at = sqlTimestamp(new Date());
    assert.equal(await sla.monitorDeadlines(), 0);
    assert.ok(harness.state.alerts[0].closed_at);
    assert.equal(harness.state.alerts[0].next_alert_at, null);
    assert.equal(harness.state.history.length, 1);
  } finally {
    await harness.restore();
  }
});

test('monitor does not alert when the configured action completes within its deadline', async () => {
  const harness = createMonitorHarness({ eventAgeMinutes: 0.5, timeLimitMinutes: 10 });
  try {
    harness.state.event.status = 'RESOLVED';
    harness.state.event.workflow_completed_at = sqlTimestamp(new Date());
    assert.equal(await sla.monitorDeadlines(), 0);
    assert.equal(harness.state.alerts.length, 0);
    assert.equal(harness.state.history.length, 0);
    assert.equal(harness.state.event.processing_status, 'PROCESSED');
  } finally {
    await harness.restore();
  }
});

test('monitor schedules reminders and escalation from persistent alert state', async () => {
  const harness = createMonitorHarness();
  try {
    await sla.monitorDeadlines();
    harness.state.alerts[0].next_alert_at = sqlTimestamp(new Date(Date.now() - 1000));
    assert.equal(await sla.monitorDeadlines(), 1);
    assert.equal(harness.state.history[1].alert_type, 'REMINDER');
    assert.equal(harness.state.history[1].recipient_role, 'NURSE');

    harness.state.alerts[0].next_alert_at = sqlTimestamp(new Date(Date.now() - 1000));
    assert.equal(await sla.monitorDeadlines(), 1);
    assert.equal(harness.state.history[2].alert_type, 'ESCALATION');
    assert.equal(harness.state.history[2].recipient_role, 'ADMIN');
    assert.equal(harness.state.alerts[0].next_alert_at, null);
    assert.equal(await sla.monitorDeadlines(), 0);
    assert.equal(harness.state.history.length, 3);
  } finally {
    await harness.restore();
  }
});
