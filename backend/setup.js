require('dotenv').config();

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { alignBloodInventoryCollation } = require('./migrations/alignBloodInventoryCollation');
const { ensureResourceHierarchy } = require('./migrations/resourceHierarchy');
const { ensureVipAppointmentPriority } = require('./migrations/vipAppointmentPriority');

const databaseName = process.env.DB_NAME || 'hospital_event_engine';
if (!/^[A-Za-z0-9_]+$/.test(databaseName)) {
  throw new Error('DB_NAME may contain only letters, numbers, and underscores.');
}

async function setup() {
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || ''
  });

  try {
    await connection.query(
      `CREATE DATABASE IF NOT EXISTS \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
    await connection.changeUser({ database: databaseName });
    await connection.query("SET time_zone = '+00:00'");

    const schemaPath = path.join(__dirname, '..', 'database', 'schema.sql');
    const schema = fs.readFileSync(schemaPath, 'utf8');
    const statements = schema
      .split(';')
      .map(statement => statement.trim())
      .filter(statement => statement && !/^CREATE DATABASE\b/i.test(statement) && !/^USE\b/i.test(statement));

    for (const statement of statements) {
      await connection.query(statement);
    }

    await ensureVipAppointmentPriority(connection);

    const realignedTables = await alignBloodInventoryCollation(connection);
    if (realignedTables.length) {
      console.log(`Aligned collation of: ${realignedTables.join(', ')}.`);
    }

    await ensureResourceHierarchy(connection);

    const [emailColumn] = await connection.execute(
      `SELECT COUNT(*) AS column_count FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'patients' AND column_name = 'email'`
    );
    if (emailColumn[0].column_count === 0) {
      await connection.query('ALTER TABLE patients ADD COLUMN email VARCHAR(254) NULL');
    }

    const [emailIndex] = await connection.execute(
      `SELECT COUNT(*) AS index_count FROM information_schema.statistics
       WHERE table_schema = DATABASE() AND table_name = 'patients' AND index_name = 'uq_patient_email'`
    );
    if (emailIndex[0].index_count === 0) {
      await connection.query('ALTER TABLE patients ADD UNIQUE KEY uq_patient_email (email)');
    }

    const patientColumns = [
      ['assigned_doctor_id', 'BIGINT UNSIGNED NULL'],
      ['ward_name', 'VARCHAR(120) NULL'],
      ['bed_name', 'VARCHAR(80) NULL'],
      ['mobile_number', 'VARCHAR(20) NULL'],
      ['address', 'VARCHAR(500) NULL'],
      ['date_of_birth', 'DATE NULL'],
      ['gender', "ENUM('FEMALE', 'MALE', 'OTHER', 'PREFER_NOT_TO_SAY') NULL"],
      ['blood_group', "ENUM('A_POSITIVE', 'A_NEGATIVE', 'B_POSITIVE', 'B_NEGATIVE', 'AB_POSITIVE', 'AB_NEGATIVE', 'O_POSITIVE', 'O_NEGATIVE') NULL"],
      ['emergency_contact', 'VARCHAR(20) NULL'],
      ['temporary_password_email_status', "ENUM('NOT_SENT', 'PENDING', 'SENT', 'FAILED') NOT NULL DEFAULT 'NOT_SENT'"],
      ['temporary_password_email_attempts', 'INT UNSIGNED NOT NULL DEFAULT 0'],
      ['temporary_password_email_last_attempt_at', 'DATETIME(3) NULL'],
      ['updated_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP']
    ];
    for (const [column, definition] of patientColumns) {
      const [existing] = await connection.execute(
        `SELECT COUNT(*) AS column_count FROM information_schema.columns
         WHERE table_schema = DATABASE() AND table_name = 'patients' AND column_name = ?`,
        [column]
      );
      if (existing[0].column_count === 0) {
        await connection.query(`ALTER TABLE patients ADD COLUMN ${column} ${definition}`);
      }
    }

    const staffColumns = [
      ['created_by_staff_id', 'BIGINT UNSIGNED NULL'],
      ['temporary_password_email_status', "ENUM('NOT_SENT', 'PENDING', 'SENT', 'FAILED') NOT NULL DEFAULT 'NOT_SENT'"],
      ['temporary_password_email_attempts', 'INT UNSIGNED NOT NULL DEFAULT 0'],
      ['temporary_password_email_last_attempt_at', 'DATETIME(3) NULL'],
      ['updated_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP']
    ];
    for (const [column, definition] of staffColumns) {
      const [existing] = await connection.execute(
        `SELECT COUNT(*) AS column_count FROM information_schema.columns
         WHERE table_schema = DATABASE() AND table_name = 'staff' AND column_name = ?`,
        [column]
      );
      if (existing[0].column_count === 0) {
        await connection.query(`ALTER TABLE staff ADD COLUMN ${column} ${definition}`);
      }
    }

    const allocationColumns = [
      ['patients', 'care_type', "ENUM('OUTPATIENT', 'INPATIENT') NULL"],
      ['patients', 'consultation_room', 'VARCHAR(50) NULL'],
      ['patients', 'consultation_status', "ENUM('WAITING_FOR_DOCTOR', 'IN_CONSULTATION', 'COMPLETED') NULL"],
      ['beds', 'room_number', 'VARCHAR(50) NULL'],
      ['bed_assignments', 'responsible_nurse_id', 'BIGINT UNSIGNED NULL'],
      ['consultations', 'consultation_at', 'DATETIME(3) NULL'],
      ['consultations', 'symptoms', 'TEXT NULL'],
      ['consultations', 'clinical_findings', 'TEXT NULL'],
      ['consultations', 'prescribed_medication', 'TEXT NULL'],
      ['consultations', 'idempotency_key', 'VARCHAR(64) NULL'],
      ['appointments', 'idempotency_key', 'VARCHAR(64) NULL'],
      ['blood_tests', 'assigned_nurse_id', 'BIGINT UNSIGNED NULL'],
      ['blood_tests', 'idempotency_key', 'VARCHAR(64) NULL'],
      ['blood_requests', 'assigned_nurse_id', 'BIGINT UNSIGNED NULL'],
      ['blood_requests', 'dispatched_by_staff_id', 'BIGINT UNSIGNED NULL'],
      ['blood_requests', 'idempotency_key', 'VARCHAR(64) NULL'],
      ['events', 'target_nurse_id', 'BIGINT UNSIGNED NULL']
    ];
    for (const [table, column, definition] of allocationColumns) {
      const [existing] = await connection.execute(
        `SELECT COUNT(*) AS column_count FROM information_schema.columns
         WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
        [table, column]
      );
      if (existing[0].column_count === 0) {
        await connection.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
    }

    const allocationIndexes = [
      ['beds', 'idx_bed_ward_room', '(ward, room_number, bed_number)', false],
      ['events', 'idx_events_target_nurse', '(target_nurse_id, created_at)', false],
      ['consultations', 'uq_consultation_idempotency', '(idempotency_key)', true],
      ['appointments', 'uq_appointment_idempotency', '(idempotency_key)', true],
      ['blood_tests', 'uq_blood_tests_idempotency', '(idempotency_key)', true],
      ['blood_requests', 'uq_blood_req_idempotency', '(idempotency_key)', true],
      ['blood_requests', 'idx_blood_req_assigned_nurse', '(assigned_nurse_id, status)', false]
    ];
    for (const [table, index, columns, unique] of allocationIndexes) {
      const [existing] = await connection.execute(
        `SELECT COUNT(*) AS index_count FROM information_schema.statistics
         WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?`,
        [table, index]
      );
      if (existing[0].index_count === 0) {
        await connection.query(
          `ALTER TABLE ${table} ADD ${unique ? 'UNIQUE KEY' : 'INDEX'} ${index} ${columns}`
        );
      }
    }

    const allocationConstraints = [
      ['events', 'fk_events_target_nurse', 'FOREIGN KEY (target_nurse_id) REFERENCES staff(id) ON DELETE SET NULL'],
      ['bed_assignments', 'fk_bed_assignment_nurse', 'FOREIGN KEY (responsible_nurse_id) REFERENCES staff(id) ON DELETE SET NULL'],
      ['blood_tests', 'fk_blood_tests_nurse', 'FOREIGN KEY (assigned_nurse_id) REFERENCES staff(id) ON DELETE SET NULL'],
      ['blood_requests', 'fk_blood_req_assigned_nurse', 'FOREIGN KEY (assigned_nurse_id) REFERENCES staff(id) ON DELETE SET NULL'],
      ['blood_requests', 'fk_blood_req_dispatcher', 'FOREIGN KEY (dispatched_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL']
    ];
    for (const [table, constraint, definition] of allocationConstraints) {
      const [existing] = await connection.execute(
        `SELECT COUNT(*) AS constraint_count FROM information_schema.table_constraints
         WHERE table_schema = DATABASE() AND table_name = ? AND constraint_name = ?`,
        [table, constraint]
      );
      if (existing[0].constraint_count === 0) {
        await connection.query(`ALTER TABLE ${table} ADD CONSTRAINT ${constraint} ${definition}`);
      }
    }

    await connection.query(
      `UPDATE patients p SET p.care_type = 'INPATIENT'
       WHERE p.care_type IS NULL AND (
         EXISTS (SELECT 1 FROM bed_assignments ba
                 WHERE ba.patient_id = p.id AND ba.cleared_at IS NULL)
         OR (p.ward_name IS NOT NULL AND p.bed_name IS NOT NULL)
       )`
    );
    await connection.query(
      `UPDATE consultations SET consultation_at = created_at
       WHERE consultation_at IS NULL`
    );

    const historicalNameColumns = [
      ['bed_assignments', 'updated_by_name', 'VARCHAR(120) NULL',
        `UPDATE bed_assignments ba LEFT JOIN staff s ON s.id = ba.updated_by_staff_id
         SET ba.updated_by_name = COALESCE(s.name, 'Historical record')
         WHERE ba.updated_by_name IS NULL`],
      ['bed_status_history', 'updated_by_name', 'VARCHAR(120) NULL',
        `UPDATE bed_status_history h LEFT JOIN staff s ON s.id = h.updated_by_staff_id
         SET h.updated_by_name = COALESCE(s.name, 'Historical record')
         WHERE h.updated_by_name IS NULL`],
      ['consultations', 'doctor_name_snapshot', 'VARCHAR(120) NULL',
        `UPDATE consultations c LEFT JOIN staff s ON s.id = c.doctor_staff_id
         SET c.doctor_name_snapshot = COALESCE(s.name, 'Historical record')
         WHERE c.doctor_name_snapshot IS NULL`],
      ['appointments', 'doctor_name_snapshot', 'VARCHAR(120) NULL',
        `UPDATE appointments a LEFT JOIN staff s ON s.id = a.doctor_staff_id
         SET a.doctor_name_snapshot = COALESCE(s.name, 'Historical record')
         WHERE a.doctor_name_snapshot IS NULL`],
      ['appointments', 'created_by_name', 'VARCHAR(120) NULL',
        `UPDATE appointments a LEFT JOIN staff s ON s.id = a.created_by_staff_id
         SET a.created_by_name = COALESCE(s.name, 'Historical record')
         WHERE a.created_by_name IS NULL`],
      ['appointments', 'updated_by_name', 'VARCHAR(120) NULL',
        `UPDATE appointments a LEFT JOIN staff s ON s.id = a.updated_by_staff_id
         SET a.updated_by_name = COALESCE(s.name, 'Historical record')
         WHERE a.updated_by_name IS NULL`]
    ];
    for (const [table, column, definition, backfill] of historicalNameColumns) {
      const [existing] = await connection.execute(
        `SELECT COUNT(*) AS column_count FROM information_schema.columns
         WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
        [table, column]
      );
      if (existing[0].column_count === 0) {
        await connection.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
      await connection.query(backfill);
      const [columnMetadata] = await connection.execute(
        `SELECT is_nullable FROM information_schema.columns
         WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
        [table, column]
      );
      if (columnMetadata[0].is_nullable === 'YES') {
        await connection.query(`ALTER TABLE ${table} MODIFY COLUMN ${column} VARCHAR(120) NOT NULL`);
      }
    }

    const [reminderResultEventColumn] = await connection.execute(
      `SELECT COUNT(*) AS column_count FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'appointment_reminders'
         AND column_name = 'result_event_id'`
    );
    if (reminderResultEventColumn[0].column_count === 0) {
      await connection.query(
        'ALTER TABLE appointment_reminders ADD COLUMN result_event_id BIGINT UNSIGNED NULL'
      );
    }
    const [reminderResultEventConstraint] = await connection.execute(
      `SELECT COUNT(*) AS constraint_count FROM information_schema.table_constraints
       WHERE table_schema = DATABASE() AND table_name = 'appointment_reminders'
         AND constraint_name = 'fk_appointment_reminder_result_event'`
    );
    if (reminderResultEventConstraint[0].constraint_count === 0) {
      await connection.query(
        `ALTER TABLE appointment_reminders ADD CONSTRAINT fk_appointment_reminder_result_event
         FOREIGN KEY (result_event_id) REFERENCES events(id) ON DELETE SET NULL`
      );
    }

    const processingColumns = [
      ['related_entity_type', 'VARCHAR(40) NULL'],
      ['related_entity_id', 'BIGINT UNSIGNED NULL'],
      ['processing_status', "ENUM('PENDING', 'PROCESSING', 'PROCESSED', 'FAILED') NOT NULL DEFAULT 'PENDING'"],
      ['processing_attempts', 'INT UNSIGNED NOT NULL DEFAULT 0'],
      ['processing_completed_at', 'DATETIME(3) NULL'],
      ['processing_duration_ms', 'INT UNSIGNED NULL'],
      ['processing_error', 'TEXT NULL'],
      ['opened_at', 'DATETIME(3) NULL'],
      ['acknowledged_at', 'DATETIME(3) NULL'],
      ['in_progress_at', 'DATETIME(3) NULL'],
      ['workflow_completed_at', 'DATETIME(3) NULL'],
      ['stage_completed_at', 'DATETIME(3) NULL']
    ];
    for (const [column, definition] of processingColumns) {
      const [existing] = await connection.execute(
        `SELECT COUNT(*) AS column_count FROM information_schema.columns
         WHERE table_schema = DATABASE() AND table_name = 'events' AND column_name = ?`,
        [column]
      );
      if (existing[0].column_count === 0) {
        await connection.query(`ALTER TABLE events ADD COLUMN ${column} ${definition}`);
      }
    }
    const [stageEventColumn] = await connection.execute(
      `SELECT COUNT(*) AS column_count FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'blood_tests' AND column_name = 'stage_event_id'`
    );
    if (stageEventColumn[0].column_count === 0) {
      await connection.query('ALTER TABLE blood_tests ADD COLUMN stage_event_id BIGINT UNSIGNED NULL');
    }
    const [stageEventConstraint] = await connection.execute(
      `SELECT COUNT(*) AS constraint_count FROM information_schema.table_constraints
       WHERE table_schema = DATABASE() AND table_name = 'blood_tests'
         AND constraint_name = 'fk_blood_tests_stage_event'`
    );
    if (stageEventConstraint[0].constraint_count === 0) {
      await connection.query(
        'ALTER TABLE blood_tests ADD CONSTRAINT fk_blood_tests_stage_event FOREIGN KEY (stage_event_id) REFERENCES events(id) ON DELETE SET NULL'
      );
    }
    await connection.query(
      `UPDATE events SET processing_status = 'PROCESSED'
       WHERE processing_status = 'PENDING'
         AND status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED')`
    );

    const notificationColumns = [
      ['email_status', "ENUM('NOT_ATTEMPTED', 'PENDING', 'SENT', 'FAILED') NOT NULL DEFAULT 'NOT_ATTEMPTED'"],
      ['email_attempts', 'INT UNSIGNED NOT NULL DEFAULT 0'],
      ['email_last_attempt_at', 'DATETIME(3) NULL'],
      ['email_delivered_at', 'DATETIME(3) NULL']
    ];
    for (const [column, definition] of notificationColumns) {
      const [existing] = await connection.execute(
        `SELECT COUNT(*) AS column_count FROM information_schema.columns
         WHERE table_schema = DATABASE() AND table_name = 'notifications' AND column_name = ?`,
        [column]
      );
      if (existing[0].column_count === 0) {
        await connection.query(`ALTER TABLE notifications ADD COLUMN ${column} ${definition}`);
      }
    }

    const indexes = [
      ['events', 'idx_events_processing_created', '(processing_status, created_at)'],
      ['events', 'idx_events_related_entity', '(related_entity_type, related_entity_id)'],
      ['events', 'idx_events_created', '(created_at, id)']
    ];
    for (const [table, index, columns] of indexes) {
      const [existing] = await connection.execute(
        `SELECT COUNT(*) AS index_count FROM information_schema.statistics
         WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?`,
        [table, index]
      );
      if (existing[0].index_count === 0) {
        await connection.query(`ALTER TABLE ${table} ADD INDEX ${index} ${columns}`);
      }
    }

    const [eventColumns] = await connection.execute(
      `SELECT COUNT(*) AS column_count FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'events' AND column_name = 'target_staff_id'`
    );
    if (eventColumns[0].column_count === 0) {
      await connection.query('ALTER TABLE events ADD COLUMN target_staff_id BIGINT UNSIGNED NULL');
    }
    const [previousStaffColumn] = await connection.execute(
      `SELECT COUNT(*) AS column_count FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'events' AND column_name = 'previous_staff_id'`
    );
    if (previousStaffColumn[0].column_count === 0) {
      await connection.query('ALTER TABLE events ADD COLUMN previous_staff_id BIGINT UNSIGNED NULL');
    }
    const [staffRoleColumn] = await connection.execute(
      `SELECT column_type AS staff_role_definition FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'staff' AND column_name = 'role'`
    );
    if (staffRoleColumn.length && !staffRoleColumn[0].staff_role_definition.includes("'BLOOD_BANK_STAFF'")) {
      await connection.query(
        `ALTER TABLE staff MODIFY role ENUM(
          'ADMIN', 'DOCTOR', 'NURSE', 'EMERGENCY_STAFF', 'RECEPTIONIST', 'BLOOD_BANK_STAFF'
        ) NOT NULL`
      );
    }

    const [slaRuleRespRoleColumn] = await connection.execute(
      `SELECT column_type AS role_definition FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'event_sla_rules' AND column_name = 'responsible_role'`
    );
    if (slaRuleRespRoleColumn.length && !slaRuleRespRoleColumn[0].role_definition.includes("'BLOOD_BANK_STAFF'")) {
      await connection.query(
        `ALTER TABLE event_sla_rules MODIFY responsible_role ENUM(
          'ADMIN', 'DOCTOR', 'NURSE', 'EMERGENCY_STAFF', 'RECEPTIONIST', 'BLOOD_BANK_STAFF'
        ) NOT NULL`
      );
    }

    const [slaRuleEscRoleColumn] = await connection.execute(
      `SELECT column_type AS role_definition FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'event_sla_rules' AND column_name = 'escalation_role'`
    );
    if (slaRuleEscRoleColumn.length && !slaRuleEscRoleColumn[0].role_definition.includes("'BLOOD_BANK_STAFF'")) {
      await connection.query(
        `ALTER TABLE event_sla_rules MODIFY escalation_role ENUM(
          'ADMIN', 'DOCTOR', 'NURSE', 'EMERGENCY_STAFF', 'RECEPTIONIST', 'BLOOD_BANK_STAFF'
        ) NULL`
      );
    }

    const [slaHistoryRoleColumn] = await connection.execute(
      `SELECT column_type AS role_definition FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'event_sla_alert_history' AND column_name = 'recipient_role'`
    );
    if (slaHistoryRoleColumn.length && !slaHistoryRoleColumn[0].role_definition.includes("'BLOOD_BANK_STAFF'")) {
      await connection.query(
        `ALTER TABLE event_sla_alert_history MODIFY recipient_role ENUM(
          'ADMIN', 'DOCTOR', 'NURSE', 'EMERGENCY_STAFF', 'RECEPTIONIST', 'BLOOD_BANK_STAFF'
        ) NOT NULL`
      );
    }

    const [eventTypeColumn] = await connection.execute(
      `SELECT column_type AS event_type_definition FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'events' AND column_name = 'event_type'`
    );
    const workflowEventTypes = [
      'PATIENT_REGISTERED', 'DOCTOR_ASSIGNED', 'WARD_ASSIGNED', 'BED_ASSIGNED',
      'EMERGENCY_REGISTERED', 'BLOOD_TEST_REQUESTED', 'SAMPLE_COLLECTED',
      'TEST_PROCESSING', 'RESULT_AVAILABLE', 'PATIENT_DETAILS_UPDATED',
      'BED_VACATING_RECORDED', 'PATIENT_DISCHARGE_RECORDED',
      'BED_CLEANING_REQUIRED', 'BED_AVAILABLE', 'CONSULTATION_RECORDED',
      'FOLLOW_UP_SCHEDULED', 'APPOINTMENT_RESCHEDULED', 'APPOINTMENT_CANCELLED',
      'APPOINTMENT_REMINDER_DUE', 'APPOINTMENT_REMINDER_SENT',
      'APPOINTMENT_REMINDER_FAILED',
      'BLOOD_REQUEST_CREATED', 'BLOOD_REQUEST_ACKNOWLEDGED',
      'BLOOD_SAMPLE_COLLECTION_DUE', 'BLOOD_SAMPLE_COLLECTED', 'BLOOD_SAMPLE_DISPATCHED',
      'BLOOD_SAMPLE_RECEIVED', 'BLOOD_SAMPLE_REJECTED',
      'BLOOD_TEST_STARTED', 'BLOOD_TEST_RESULT_READY', 'BLOOD_TEST_RESULT_PUBLISHED',
      'BLOOD_REQUEST_OVERDUE', 'BLOOD_STOCK_LOW',
      'BLOOD_UNIT_EXPIRING', 'BLOOD_UNIT_EXPIRED', 'BLOOD_UNIT_RESERVED', 'BLOOD_UNIT_ISSUED',
      'OUTPATIENT_ALLOCATED', 'INPATIENT_ADMITTED', 'NURSE_ASSIGNMENT_CHANGED'
    ];
    if (!workflowEventTypes.every(type => eventTypeColumn[0].event_type_definition.includes(`'${type}'`))) {
      await connection.query(
        `ALTER TABLE events MODIFY event_type ENUM(
          'EMERGENCY', 'VITALS_ALERT', 'PATIENT_ADMITTED',
          'APPOINTMENT_REQUEST', 'RESOURCE_REQUEST', 'GENERAL',
          'PATIENT_REGISTERED', 'DOCTOR_ASSIGNED', 'WARD_ASSIGNED', 'BED_ASSIGNED',
          'EMERGENCY_REGISTERED', 'BLOOD_TEST_REQUESTED', 'SAMPLE_COLLECTED',
          'TEST_PROCESSING', 'RESULT_AVAILABLE', 'PATIENT_DETAILS_UPDATED',
          'BED_VACATING_RECORDED', 'PATIENT_DISCHARGE_RECORDED',
          'BED_CLEANING_REQUIRED', 'BED_AVAILABLE', 'CONSULTATION_RECORDED',
          'FOLLOW_UP_SCHEDULED', 'APPOINTMENT_RESCHEDULED', 'APPOINTMENT_CANCELLED',
          'APPOINTMENT_REMINDER_DUE', 'APPOINTMENT_REMINDER_SENT',
          'APPOINTMENT_REMINDER_FAILED',
          'BLOOD_REQUEST_CREATED', 'BLOOD_REQUEST_ACKNOWLEDGED',
          'BLOOD_SAMPLE_COLLECTION_DUE', 'BLOOD_SAMPLE_COLLECTED', 'BLOOD_SAMPLE_DISPATCHED',
          'BLOOD_SAMPLE_RECEIVED', 'BLOOD_SAMPLE_REJECTED',
          'BLOOD_TEST_STARTED', 'BLOOD_TEST_RESULT_READY', 'BLOOD_TEST_RESULT_PUBLISHED',
          'BLOOD_REQUEST_OVERDUE', 'BLOOD_STOCK_LOW',
          'BLOOD_UNIT_EXPIRING', 'BLOOD_UNIT_EXPIRED', 'BLOOD_UNIT_RESERVED', 'BLOOD_UNIT_ISSUED',
          'OUTPATIENT_ALLOCATED', 'INPATIENT_ADMITTED', 'NURSE_ASSIGNMENT_CHANGED'
        ) NOT NULL`
      );
    }
    const [bedStatusColumn] = await connection.execute(
      `SELECT column_type AS bed_status_definition FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'beds' AND column_name = 'status'`
    );
    const requiredBedStatuses = ['DISCHARGE_PENDING', 'CLEANING_REQUIRED'];
    if (!requiredBedStatuses.every(status => bedStatusColumn[0].bed_status_definition.includes(`'${status}'`))) {
      await connection.query(
        `ALTER TABLE beds MODIFY status ENUM(
          'AVAILABLE', 'OCCUPIED', 'RESERVED', 'MAINTENANCE',
          'DISCHARGE_PENDING', 'CLEANING_REQUIRED'
        ) NOT NULL DEFAULT 'AVAILABLE'`
      );
    }
    const [priorityColumn] = await connection.execute(
      `SELECT column_type AS priority_definition FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'events' AND column_name = 'priority'`
    );
    if (!priorityColumn[0].priority_definition.includes("'CRITICAL'")) {
      await connection.query(
        `ALTER TABLE events MODIFY priority ENUM('LOW', 'NORMAL', 'HIGH', 'URGENT', 'CRITICAL')
         NOT NULL DEFAULT 'NORMAL'`
      );
    }
    const [doctorConstraint] = await connection.execute(
      `SELECT COUNT(*) AS constraint_count FROM information_schema.table_constraints
       WHERE table_schema = DATABASE() AND table_name = 'patients' AND constraint_name = 'fk_patients_doctor'`
    );
    if (doctorConstraint[0].constraint_count === 0) {
      await connection.query(
        'ALTER TABLE patients ADD CONSTRAINT fk_patients_doctor FOREIGN KEY (assigned_doctor_id) REFERENCES staff(id) ON DELETE SET NULL'
      );
    }
    const [targetConstraint] = await connection.execute(
      `SELECT COUNT(*) AS constraint_count FROM information_schema.table_constraints
       WHERE table_schema = DATABASE() AND table_name = 'events' AND constraint_name = 'fk_events_target_staff'`
    );
    if (targetConstraint[0].constraint_count === 0) {
      await connection.query(
        'ALTER TABLE events ADD CONSTRAINT fk_events_target_staff FOREIGN KEY (target_staff_id) REFERENCES staff(id) ON DELETE SET NULL'
      );
    }
    const [previousConstraint] = await connection.execute(
      `SELECT COUNT(*) AS constraint_count FROM information_schema.table_constraints
       WHERE table_schema = DATABASE() AND table_name = 'events' AND constraint_name = 'fk_events_previous_staff'`
    );
    if (previousConstraint[0].constraint_count === 0) {
      await connection.query(
        'ALTER TABLE events ADD CONSTRAINT fk_events_previous_staff FOREIGN KEY (previous_staff_id) REFERENCES staff(id) ON DELETE SET NULL'
      );
    }
    const [staffCreatorConstraint] = await connection.execute(
      `SELECT COUNT(*) AS constraint_count FROM information_schema.table_constraints
       WHERE table_schema = DATABASE() AND table_name = 'staff' AND constraint_name = 'fk_staff_creator'`
    );
    if (staffCreatorConstraint[0].constraint_count === 0) {
      await connection.query(
        'ALTER TABLE staff ADD CONSTRAINT fk_staff_creator FOREIGN KEY (created_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL'
      );
    }

    await connection.execute(
      `INSERT IGNORE INTO event_sla_rules
        (event_type, completion_action, time_limit_minutes, responsible_role,
         first_alert_delay_minutes, reminder_interval_minutes, max_reminders, escalation_role, enabled)
       VALUES
        ('PATIENT_REGISTERED', 'OPEN', 60, 'RECEPTIONIST', 0, 60, 2, 'ADMIN', TRUE),
        ('EMERGENCY_REGISTERED', 'RESOLVED', 15, 'EMERGENCY_STAFF', 0, 15, 2, 'ADMIN', TRUE),
        ('APPOINTMENT_REQUEST', 'RESOLVED', 1440, 'RECEPTIONIST', 0, 240, 2, 'ADMIN', TRUE),
        ('BLOOD_TEST_REQUESTED', 'SAMPLE_COLLECTED', 120, 'NURSE', 0, 60, 2, 'ADMIN', TRUE),
        ('SAMPLE_COLLECTED', 'TEST_PROCESSING', 120, 'NURSE', 0, 60, 2, 'ADMIN', TRUE),
        ('TEST_PROCESSING', 'RESULT_AVAILABLE', 240, 'NURSE', 0, 60, 2, 'ADMIN', TRUE),
        ('RESULT_AVAILABLE', 'RESOLVED', 120, 'NURSE', 0, 60, 2, 'ADMIN', TRUE),
        ('BLOOD_REQUEST_CREATED', 'BLOOD_REQUEST_ACKNOWLEDGED', 5, 'NURSE', 0, 5, 2, 'ADMIN', TRUE),
        ('BLOOD_REQUEST_ACKNOWLEDGED', 'SAMPLE_COLLECTED', 15, 'NURSE', 0, 15, 2, 'ADMIN', TRUE),
        ('BLOOD_SAMPLE_COLLECTED', 'BLOOD_SAMPLE_RECEIVED', 15, 'BLOOD_BANK_STAFF', 0, 15, 2, 'ADMIN', TRUE),
        ('BLOOD_SAMPLE_RECEIVED', 'BLOOD_TEST_STARTED', 15, 'BLOOD_BANK_STAFF', 0, 15, 2, 'ADMIN', TRUE),
        ('BLOOD_TEST_STARTED', 'BLOOD_TEST_RESULT_PUBLISHED', 60, 'BLOOD_BANK_STAFF', 0, 30, 2, 'ADMIN', TRUE),
        ('BLOOD_TEST_RESULT_PUBLISHED', 'REVIEWED_BY_DOCTOR', 15, 'DOCTOR', 0, 15, 2, 'ADMIN', TRUE)`
    );

    const [unitCount] = await connection.execute('SELECT COUNT(*) AS total FROM blood_inventory_units');
    if (unitCount[0].total === 0) {
      const demoUnits = [
        ['UNT-A-POS-1001', 'A_POSITIVE', 'PACKED_RED_BLOOD_CELLS', 1, 'UNITS', 'Fridge-A Shelf-1', '2026-10-20', '2026-11-20 00:00:00'],
        ['UNT-A-POS-1002', 'A_POSITIVE', 'WHOLE_BLOOD', 1, 'UNITS', 'Fridge-A Shelf-1', '2026-10-18', '2026-11-15 00:00:00'],
        ['UNT-B-POS-1001', 'B_POSITIVE', 'PACKED_RED_BLOOD_CELLS', 1, 'UNITS', 'Fridge-B Shelf-2', '2026-10-22', '2026-11-25 00:00:00'],
        ['UNT-O-POS-1001', 'O_POSITIVE', 'PACKED_RED_BLOOD_CELLS', 1, 'UNITS', 'Fridge-C Shelf-1', '2026-10-15', '2026-11-18 00:00:00'],
        ['UNT-O-POS-1002', 'O_POSITIVE', 'WHOLE_BLOOD', 1, 'UNITS', 'Fridge-C Shelf-1', '2026-10-25', '2026-11-28 00:00:00'],
        ['UNT-O-NEG-1001', 'O_NEGATIVE', 'PACKED_RED_BLOOD_CELLS', 1, 'UNITS', 'Fridge-C Shelf-2', '2026-10-21', '2026-11-24 00:00:00'],
        ['UNT-AB-POS-1001', 'AB_POSITIVE', 'FRESH_FROZEN_PLASMA', 1, 'UNITS', 'Freezer-1 Shelf-1', '2026-10-10', '2026-12-10 00:00:00'],
        ['UNT-A-NEG-1001', 'A_NEGATIVE', 'PLATELETS', 1, 'UNITS', 'Agitator-1 Shelf-1', '2026-10-24', '2026-10-28 00:00:00']
      ];
      for (const [code, grp, comp, qty, uom, loc, colDate, expDate] of demoUnits) {
        const [res] = await connection.execute(
          `INSERT INTO blood_inventory_units
             (unit_code, blood_group, component_type, quantity, unit_of_measure, storage_location,
              collection_date, expiry_date, status, compatibility_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'AVAILABLE', 'TESTED_SAFE')`,
          [code, grp, comp, qty, uom, loc, colDate, expDate]
        );
        await connection.execute(
          `INSERT INTO blood_inventory_transactions
             (unit_id, transaction_type, new_status, actor_name, notes)
           VALUES (?, 'ADDED', 'AVAILABLE', 'System Initializer', 'Demo unit initialized')`,
          [res.insertId]
        );
      }
    }

    await connection.query(
      `INSERT INTO blood_inventory (blood_group, units_available)
       SELECT blood_group, COUNT(*) FROM blood_inventory_units
       WHERE status = 'AVAILABLE' GROUP BY blood_group
       ON DUPLICATE KEY UPDATE units_available = VALUES(units_available)`
    );

    console.log(`Database schema is ready in "${databaseName}".`);
  } finally {
    await connection.end();
  }
}

setup().catch(error => {
  console.error('Database setup failed:', error.message);
  process.exitCode = 1;
});
