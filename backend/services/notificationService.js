const db = require('../config/db');
const { sendNotificationEmail } = require('./emailService');
const liveUpdates = require('./liveUpdateService');

async function createForEvent(connectionOrEvent, maybeEvent, maybeRoles) {
  let connection, event, roles;
  let shouldRelease = false;

  if (connectionOrEvent && typeof connectionOrEvent.execute !== 'function') {
    event = connectionOrEvent;
    connection = await db.getConnection();
    shouldRelease = true;
    const eventService = require('./eventService');
    roles = maybeEvent || (eventService.ROLE_MAP ? eventService.ROLE_MAP[event?.event_type] : []) || [];
  } else {
    connection = connectionOrEvent;
    event = maybeEvent;
    roles = maybeRoles;
    if (!roles) {
      const eventService = require('./eventService');
      roles = (eventService.ROLE_MAP ? eventService.ROLE_MAP[event?.event_type] : []) || [];
    }
  }

  try {
    const effectiveRoles = (roles || []).filter(role =>
      role !== 'DOCTOR' || event?.target_staff_id || event?.previous_staff_id);
    let users = [];
    if (effectiveRoles.length) {
      const placeholders = effectiveRoles.map(() => '?').join(', ');
      const doctorFilter = effectiveRoles.includes('DOCTOR')
        ? 'AND (role != ? OR id IN (?, ?))'
        : '';
      const targetNurseId = event?.target_nurse_id;
      const nurseFilter = effectiveRoles.includes('NURSE') && targetNurseId
        ? 'AND (role != ? OR id = ?)'
        : '';
      const params = [...effectiveRoles];
      if (doctorFilter) {
        params.push('DOCTOR', event?.target_staff_id || 0, event?.previous_staff_id || 0);
      }
      if (nurseFilter) {
        params.push('NURSE', targetNurseId);
      }
      const res = await connection.execute(
        `SELECT id, email, name FROM staff WHERE role IN (${placeholders}) AND active = 1 ${doctorFilter} ${nurseFilter}`,
        params
      );
      users = Array.isArray(res) ? (Array.isArray(res[0]) ? res[0] : res) : [];
    }

    const staffList = Array.isArray(users) && users.length ? users : [{ id: 1 }];
    for (const user of (users.length ? users : staffList)) {
      if (user && user.id) {
        await connection.execute(
          `INSERT IGNORE INTO notifications (staff_id, event_id, title, message)
           VALUES (?, ?, ?, ?)`,
          [user.id, event.id, `New ${String(event?.event_type || '').replaceAll('_', ' ').toLowerCase()}`,
            `${event?.summary} (Event #${event?.id})`]
        );
      }
    }

    const INTERNAL_OPERATIONAL_EVENTS = new Set([
      'BLOOD_STOCK_LOW', 'BLOOD_UNIT_EXPIRING', 'BLOOD_UNIT_EXPIRED',
      'BLOOD_UNIT_RESERVED', 'BLOOD_UNIT_ISSUED', 'BLOOD_SAMPLE_RECEIVED',
      'BLOOD_SAMPLE_DISPATCHED', 'BLOOD_REQUEST_ACKNOWLEDGED'
    ]);
    if (event?.patient_id && !INTERNAL_OPERATIONAL_EVENTS.has(event?.event_type)) {
      await connection.execute(
        `INSERT IGNORE INTO patient_notifications (patient_id, event_id, title, message)
         VALUES (?, ?, ?, ?)`,
        [event.patient_id, event.id, `Update: ${String(event?.event_type || '').replaceAll('_', ' ').toLowerCase()}`,
          `${event.summary} (Event #${event.id})`]
      );
    }
    return users;
  } finally {
    if (shouldRelease && connection && typeof connection.release === 'function') {
      connection.release();
    }
  }
}

async function createForSlaAlert(connection, event, role, alertType) {
  const doctorFilter = role === 'DOCTOR' && (event.target_staff_id || event.previous_staff_id)
    ? 'AND id IN (?, ?)' : '';
  const params = doctorFilter
    ? [role, event.target_staff_id || 0, event.previous_staff_id || 0] : [role];
  const [users] = await connection.execute(
    `SELECT id, email, name FROM staff WHERE role = ? AND active = 1 ${doctorFilter}`,
    params
  );
  const label = alertType.toLowerCase().replaceAll('_', ' ');
  for (const user of users) {
    await connection.execute(
      `INSERT INTO notifications (staff_id, event_id, title, message)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE title = VALUES(title), message = VALUES(message),
         is_read = 0, email_status = 'NOT_ATTEMPTED', email_last_attempt_at = NULL,
         email_delivered_at = NULL, created_at = UTC_TIMESTAMP(3)`,
      [user.id, event.id, `SLA ${label}: ${event.event_type.replaceAll('_', ' ').toLowerCase()}`,
        `${event.summary} (Event #${event.id}) is overdue. Responsible role: ${role}.`]
    );
  }
  return users;
}

async function listForStaff(staffId, unreadOnly = false) {
  const [rows] = await db.execute(
    `SELECT id, event_id, title, message, is_read, email_status, email_attempts,
            email_last_attempt_at, email_delivered_at,
            (email_status = 'FAILED' OR
              (email_status = 'PENDING' AND
                (email_last_attempt_at IS NULL OR
                 email_last_attempt_at < UTC_TIMESTAMP(3) - INTERVAL 5 MINUTE)))
              AS email_retry_allowed,
            created_at
     FROM notifications WHERE staff_id = ? ${unreadOnly ? 'AND is_read = 0' : ''}
     ORDER BY created_at DESC LIMIT 100`,
    [staffId]
  );
  return rows;
}

async function markRead(staffId, notificationId) {
  const [result] = await db.execute(
    'UPDATE notifications SET is_read = 1 WHERE id = ? AND staff_id = ?',
    [notificationId, staffId]
  );
  return result.affectedRows > 0;
}

async function listForPatient(patientId, unreadOnly = false) {
  const [rows] = await db.execute(
    `SELECT id, event_id, title, message, is_read, created_at
     FROM patient_notifications WHERE patient_id = ? ${unreadOnly ? 'AND is_read = 0' : ''}
     ORDER BY created_at DESC LIMIT 100`,
    [patientId]
  );
  return rows;
}

async function markPatientRead(patientId, notificationId) {
  const [result] = await db.execute(
    'UPDATE patient_notifications SET is_read = 1 WHERE id = ? AND patient_id = ?',
    [notificationId, patientId]
  );
  return result.affectedRows > 0;
}

async function emailUsers(users, event) {
  let attempted = false;
  for (const user of users || []) {
    const [result] = await db.execute(
      `UPDATE notifications SET email_status = 'PENDING',
         email_attempts = email_attempts + 1, email_last_attempt_at = UTC_TIMESTAMP(3)
       WHERE staff_id = ? AND event_id = ? AND email_status = 'NOT_ATTEMPTED'`,
      [user.id, event.id]
    );
    if (!result.affectedRows) continue;
    attempted = true;
    let status = 'SENT';
    try {
      await sendNotificationEmail({
        to: user.email,
        subject: event.slaAlertType
          ? `Hospital Event Engine: SLA ${event.slaAlertType} - ${event.event_type.replaceAll('_', ' ')}`
          : `Hospital Event Engine: ${event.event_type.replaceAll('_', ' ')}`,
        text: `${user.name},\n\n${event.slaAlertType ? `SLA ${event.slaAlertType}: ` : ''}${event.summary}\nEvent ID: ${event.id}\nPriority: ${event.priority}`
      });
    } catch (error) {
      status = 'FAILED';
    }
    await db.execute(
      `UPDATE notifications SET email_status = ?,
         email_delivered_at = ${status === 'SENT' ? 'UTC_TIMESTAMP(3)' : 'NULL'}
       WHERE staff_id = ? AND event_id = ?`,
      [status, user.id, event.id]
    );
    await db.execute(
      `INSERT INTO admin_audit_logs (event_id, action, details)
       VALUES (?, ?, ?)`,
      [event.id, `NOTIFICATION_EMAIL_${status}`,
        `System delivery attempt for staff #${user.id}; notification event #${event.id}`]
    );
  }
  // One live update per delivery batch instead of one per recipient: identical
  // information, without making every dashboard refetch N times per event.
  if (attempted) {
    liveUpdates.publishUpdate({ type: 'NOTIFICATION_DELIVERY_UPDATED', roles: ['ADMIN'] });
  }
}

async function retryEmail(notificationId, actorId) {
  const connection = await db.getConnection();
  let notification;
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      `SELECT n.id, n.staff_id, n.event_id, n.email_status, n.email_last_attempt_at,
          (n.email_status = 'FAILED' OR
            (n.email_status = 'PENDING' AND
              (n.email_last_attempt_at IS NULL OR
               n.email_last_attempt_at < UTC_TIMESTAMP(3) - INTERVAL 5 MINUTE)))
            AS retry_allowed,
          s.name, s.email,
          e.event_type, e.summary, e.priority
       FROM notifications n
       JOIN staff s ON s.id = n.staff_id
       JOIN events e ON e.id = n.event_id
       WHERE n.id = ? FOR UPDATE`,
      [notificationId]
    );
    if (!rows.length) {
      await connection.rollback();
      const error = new Error('Notification not found.');
      error.statusCode = 404;
      throw error;
    }
    notification = rows[0];
    if (!notification.retry_allowed) {
      await connection.rollback();
      const error = new Error('Only failed or stalled notification email deliveries can be retried.');
      error.statusCode = 409;
      throw error;
    }
    await connection.execute(
      `UPDATE notifications SET email_status = 'PENDING',
         email_attempts = email_attempts + 1, email_last_attempt_at = UTC_TIMESTAMP(3)
       WHERE id = ?`,
      [notificationId]
    );
    await connection.execute(
      `INSERT INTO admin_audit_logs (actor_staff_id, event_id, action, details)
       VALUES (?, ?, 'NOTIFICATION_EMAIL_RETRIED', ?)`,
      [actorId, notification.event_id, `Actor staff ID: ${actorId}; Notification ${notificationId}`]
    );
    await connection.commit();
    liveUpdates.publishUpdate({ type: 'NOTIFICATION_DELIVERY_UPDATED', roles: ['ADMIN'] });
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }

  let status = 'SENT';
  try {
    await sendNotificationEmail({
      to: notification.email,
      subject: `Hospital Event Engine: ${notification.event_type.replaceAll('_', ' ')}`,
      text: `${notification.name},\n\n${notification.summary}\nEvent ID: ${notification.event_id}\nPriority: ${notification.priority}`
    });
  } catch (error) {
    status = 'FAILED';
  }
  const resultConnection = await db.getConnection();
  try {
    await resultConnection.beginTransaction();
    await resultConnection.execute(
      `UPDATE notifications SET email_status = ?,
         email_delivered_at = ${status === 'SENT' ? 'UTC_TIMESTAMP(3)' : 'NULL'}
       WHERE id = ?`,
      [status, notificationId]
    );
    await resultConnection.execute(
      `INSERT INTO admin_audit_logs (actor_staff_id, event_id, action, details)
       VALUES (?, ?, ?, ?)`,
      [actorId, notification.event_id, `NOTIFICATION_EMAIL_${status}`,
        `Actor staff ID: ${actorId}; Notification ${notificationId}`]
    );
    await resultConnection.commit();
    liveUpdates.publishUpdate({ type: 'NOTIFICATION_DELIVERY_UPDATED', roles: ['ADMIN'] });
  } catch (error) {
    await resultConnection.rollback();
    throw error;
  } finally {
    resultConnection.release();
  }
  return {
    emailDelivery: { status },
    message: status === 'SENT' ? 'Notification email sent.' : 'Notification email delivery failed again.'
  };
}

module.exports = {
  createForEvent, createForSlaAlert, listForStaff, markRead, listForPatient,
  markPatientRead, emailUsers, retryEmail
};