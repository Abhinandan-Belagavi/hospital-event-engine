CREATE DATABASE IF NOT EXISTS hospital_event_engine
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE hospital_event_engine;

CREATE TABLE IF NOT EXISTS staff (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  email VARCHAR(254) NOT NULL UNIQUE,
  role ENUM('ADMIN', 'DOCTOR', 'NURSE', 'EMERGENCY_STAFF', 'RECEPTIONIST', 'BLOOD_BANK_STAFF') NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_staff_id BIGINT UNSIGNED NULL,
  temporary_password_email_status ENUM('NOT_SENT', 'PENDING', 'SENT', 'FAILED') NOT NULL DEFAULT 'NOT_SENT',
  temporary_password_email_attempts INT UNSIGNED NOT NULL DEFAULT 0,
  temporary_password_email_last_attempt_at DATETIME(3) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_staff_creator FOREIGN KEY (created_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS patients (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  patient_code VARCHAR(40) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  email VARCHAR(254) NULL,
  mobile_number VARCHAR(20) NULL,
  address VARCHAR(500) NULL,
  date_of_birth DATE NULL,
  gender ENUM('FEMALE', 'MALE', 'OTHER', 'PREFER_NOT_TO_SAY') NULL,
  blood_group ENUM('A_POSITIVE', 'A_NEGATIVE', 'B_POSITIVE', 'B_NEGATIVE',
    'AB_POSITIVE', 'AB_NEGATIVE', 'O_POSITIVE', 'O_NEGATIVE') NULL,
  patient_category ENUM('NORMAL', 'VIP') NOT NULL DEFAULT 'NORMAL',
  category_updated_by_staff_id BIGINT UNSIGNED NULL,
  category_updated_at DATETIME(3) NULL,
  emergency_contact VARCHAR(20) NULL,
  password_hash VARCHAR(255) NOT NULL,
  temporary_password_email_status ENUM('NOT_SENT', 'PENDING', 'SENT', 'FAILED') NOT NULL DEFAULT 'NOT_SENT',
  temporary_password_email_attempts INT UNSIGNED NOT NULL DEFAULT 0,
  temporary_password_email_last_attempt_at DATETIME(3) NULL,
  assigned_doctor_id BIGINT UNSIGNED NULL,
  ward_name VARCHAR(120) NULL,
  bed_name VARCHAR(80) NULL,
  care_type ENUM('OUTPATIENT', 'INPATIENT') NULL,
  consultation_room VARCHAR(50) NULL,
  consultation_status ENUM('WAITING_FOR_DOCTOR', 'IN_CONSULTATION', 'COMPLETED') NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_patients_doctor FOREIGN KEY (assigned_doctor_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_patient_category_updated_by FOREIGN KEY (category_updated_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  UNIQUE KEY uq_patient_email (email),
  INDEX idx_patients_category (patient_category)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_type ENUM(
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
    'OUTPATIENT_ALLOCATED', 'INPATIENT_ADMITTED', 'NURSE_ASSIGNMENT_CHANGED',
    'VIP_PATIENT_REGISTERED', 'PATIENT_CATEGORY_UPDATED',
    'APPOINTMENT_REQUESTED', 'VIP_APPOINTMENT_REQUESTED',
    'APPOINTMENT_PRIORITY_ASSIGNED', 'APPOINTMENT_SCHEDULED'
  ) NOT NULL,
  summary VARCHAR(500) NOT NULL,
  priority ENUM('LOW', 'NORMAL', 'HIGH', 'URGENT', 'CRITICAL') NOT NULL DEFAULT 'NORMAL',
  status ENUM('PENDING', 'PROCESSING', 'OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED')
    NOT NULL DEFAULT 'PENDING',
  patient_id BIGINT UNSIGNED NULL,
  related_entity_type VARCHAR(40) NULL,
  related_entity_id BIGINT UNSIGNED NULL,
  target_staff_id BIGINT UNSIGNED NULL,
  previous_staff_id BIGINT UNSIGNED NULL,
  target_nurse_id BIGINT UNSIGNED NULL,
  created_by_type ENUM('STAFF', 'PATIENT') NOT NULL,
  created_by_id BIGINT UNSIGNED NOT NULL,
  processing_status ENUM('PENDING', 'PROCESSING', 'PROCESSED', 'FAILED') NOT NULL DEFAULT 'PENDING',
  processing_attempts INT UNSIGNED NOT NULL DEFAULT 0,
  processing_completed_at DATETIME(3) NULL,
  processing_duration_ms INT UNSIGNED NULL,
  processing_error TEXT NULL,
  opened_at DATETIME(3) NULL,
  acknowledged_at DATETIME(3) NULL,
  in_progress_at DATETIME(3) NULL,
  workflow_completed_at DATETIME(3) NULL,
  stage_completed_at DATETIME(3) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_events_patient FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE SET NULL,
  CONSTRAINT fk_events_target_staff FOREIGN KEY (target_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_events_previous_staff FOREIGN KEY (previous_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_events_target_nurse FOREIGN KEY (target_nurse_id) REFERENCES staff(id) ON DELETE SET NULL,
  INDEX idx_events_target_nurse (target_nurse_id, created_at),
  INDEX idx_events_status_created (status, created_at),
  INDEX idx_events_patient_created (patient_id, created_at),
  INDEX idx_events_type_status (event_type, status),
  INDEX idx_events_related_entity (related_entity_type, related_entity_id),
  INDEX idx_events_processing_created (processing_status, created_at),
  INDEX idx_events_created (created_at, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS patient_category_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  patient_id BIGINT UNSIGNED NOT NULL,
  previous_category ENUM('NORMAL', 'VIP') NULL,
  new_category ENUM('NORMAL', 'VIP') NOT NULL,
  changed_by_staff_id BIGINT UNSIGNED NULL,
  changed_by_name VARCHAR(120) NOT NULL,
  event_id BIGINT UNSIGNED NULL,
  changed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_patient_category_history_patient FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
  CONSTRAINT fk_patient_category_history_staff FOREIGN KEY (changed_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_patient_category_history_event FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE SET NULL,
  INDEX idx_patient_category_history_patient (patient_id, changed_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS event_processing_attempts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_id BIGINT UNSIGNED NOT NULL,
  attempt_number INT UNSIGNED NOT NULL,
  status ENUM('PROCESSING', 'PROCESSED', 'FAILED') NOT NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  completed_at DATETIME(3) NULL,
  duration_ms INT UNSIGNED NULL,
  error_message TEXT NULL,
  CONSTRAINT fk_event_processing_attempt_event FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
  UNIQUE KEY uq_event_processing_attempt (event_id, attempt_number),
  INDEX idx_event_processing_attempt_status (status, started_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  actor_staff_id BIGINT UNSIGNED NULL,
  target_staff_id BIGINT UNSIGNED NULL,
  event_id BIGINT UNSIGNED NULL,
  action VARCHAR(80) NOT NULL,
  details VARCHAR(255) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_admin_audit_actor FOREIGN KEY (actor_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_admin_audit_target FOREIGN KEY (target_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_admin_audit_event FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE SET NULL,
  INDEX idx_admin_audit_created (created_at),
  INDEX idx_admin_audit_actor_created (actor_staff_id, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS blood_tests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  patient_id BIGINT UNSIGNED NOT NULL,
  requested_by_staff_id BIGINT UNSIGNED NULL,
  collected_by_staff_id BIGINT UNSIGNED NULL,
  processed_by_staff_id BIGINT UNSIGNED NULL,
  resulted_by_staff_id BIGINT UNSIGNED NULL,
  test_name VARCHAR(120) NOT NULL,
  status ENUM('REQUESTED', 'SAMPLE_COLLECTED', 'PROCESSING', 'RESULT_AVAILABLE')
    NOT NULL DEFAULT 'REQUESTED',
  result_text VARCHAR(1000) NULL,
  stage_event_id BIGINT UNSIGNED NULL,
  assigned_nurse_id BIGINT UNSIGNED NULL,
  idempotency_key VARCHAR(64) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_blood_tests_patient FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
  CONSTRAINT fk_blood_tests_nurse FOREIGN KEY (assigned_nurse_id) REFERENCES staff(id) ON DELETE SET NULL,
  UNIQUE KEY uq_blood_tests_idempotency (idempotency_key),
  CONSTRAINT fk_blood_tests_requester FOREIGN KEY (requested_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_blood_tests_collector FOREIGN KEY (collected_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_blood_tests_processor FOREIGN KEY (processed_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_blood_tests_resulted_by FOREIGN KEY (resulted_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_blood_tests_stage_event FOREIGN KEY (stage_event_id) REFERENCES events(id) ON DELETE SET NULL,
  INDEX idx_blood_tests_patient_status (patient_id, status, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS event_sla_rules (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_type VARCHAR(40) NOT NULL UNIQUE,
  completion_action VARCHAR(40) NOT NULL,
  time_limit_minutes INT UNSIGNED NOT NULL,
  responsible_role ENUM('ADMIN', 'DOCTOR', 'NURSE', 'EMERGENCY_STAFF', 'RECEPTIONIST', 'BLOOD_BANK_STAFF') NOT NULL,
  first_alert_delay_minutes INT UNSIGNED NOT NULL DEFAULT 0,
  reminder_interval_minutes INT UNSIGNED NOT NULL DEFAULT 60,
  max_reminders INT UNSIGNED NOT NULL DEFAULT 3,
  escalation_role ENUM('ADMIN', 'DOCTOR', 'NURSE', 'EMERGENCY_STAFF', 'RECEPTIONIST', 'BLOOD_BANK_STAFF') NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_event_sla_rules_enabled (enabled, event_type)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS event_sla_alerts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_id BIGINT UNSIGNED NOT NULL,
  rule_id BIGINT UNSIGNED NOT NULL,
  completion_action VARCHAR(40) NOT NULL,
  deadline_at DATETIME(3) NOT NULL,
  overdue_at DATETIME(3) NOT NULL,
  next_alert_at DATETIME(3) NULL,
  alert_count INT UNSIGNED NOT NULL DEFAULT 1,
  reminders_sent INT UNSIGNED NOT NULL DEFAULT 0,
  escalated_at DATETIME(3) NULL,
  completed_at DATETIME(3) NULL,
  closed_at DATETIME(3) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_event_sla_alert_event FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
  CONSTRAINT fk_event_sla_alert_rule FOREIGN KEY (rule_id) REFERENCES event_sla_rules(id) ON DELETE CASCADE,
  UNIQUE KEY uq_event_sla_alert_event_rule (event_id, rule_id),
  INDEX idx_event_sla_alert_due (closed_at, next_alert_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS event_sla_alert_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  alert_id BIGINT UNSIGNED NOT NULL,
  sequence_number INT UNSIGNED NOT NULL,
  alert_type ENUM('OVERDUE', 'REMINDER', 'ESCALATION') NOT NULL,
  recipient_role ENUM('ADMIN', 'DOCTOR', 'NURSE', 'EMERGENCY_STAFF', 'RECEPTIONIST', 'BLOOD_BANK_STAFF') NOT NULL,
  notified_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_event_sla_history_alert FOREIGN KEY (alert_id) REFERENCES event_sla_alerts(id) ON DELETE CASCADE,
  UNIQUE KEY uq_event_sla_alert_sequence (alert_id, sequence_number),
  INDEX idx_event_sla_history_time (notified_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS notifications (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  staff_id BIGINT UNSIGNED NOT NULL,
  event_id BIGINT UNSIGNED NOT NULL,
  title VARCHAR(160) NOT NULL,
  message VARCHAR(600) NOT NULL,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  email_status ENUM('NOT_ATTEMPTED', 'PENDING', 'SENT', 'FAILED') NOT NULL DEFAULT 'NOT_ATTEMPTED',
  email_attempts INT UNSIGNED NOT NULL DEFAULT 0,
  email_last_attempt_at DATETIME(3) NULL,
  email_delivered_at DATETIME(3) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_notifications_staff FOREIGN KEY (staff_id) REFERENCES staff(id) ON DELETE CASCADE,
  CONSTRAINT fk_notifications_event FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
  UNIQUE KEY uq_notification_recipient_event (staff_id, event_id),
  INDEX idx_notifications_unread (staff_id, is_read, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS patient_notifications (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  patient_id BIGINT UNSIGNED NOT NULL,
  event_id BIGINT UNSIGNED NOT NULL,
  title VARCHAR(160) NOT NULL,
  message VARCHAR(600) NOT NULL,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_patient_notifications_patient FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
  CONSTRAINT fk_patient_notifications_event FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
  UNIQUE KEY uq_patient_notification_event (patient_id, event_id),
  INDEX idx_patient_notifications_unread (patient_id, is_read, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS resources (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL UNIQUE,
  category VARCHAR(80) NOT NULL,
  quantity INT UNSIGNED NOT NULL DEFAULT 0,
  location VARCHAR(120) NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ambulances (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ambulance_number VARCHAR(50) NOT NULL UNIQUE,
  driver_name VARCHAR(120) NULL,
  driver_phone VARCHAR(20) NULL,
  location VARCHAR(255) NULL,
  status ENUM('AVAILABLE', 'ON_TRIP', 'MAINTENANCE') NOT NULL DEFAULT 'AVAILABLE',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_ambulance_status (status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS wards (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  ward_type VARCHAR(60) NOT NULL DEFAULT 'GENERAL',
  description VARCHAR(255) NULL,
  status ENUM('ACTIVE', 'INACTIVE') NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ward_name (name),
  INDEX idx_ward_status (status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS rooms (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ward_id BIGINT UNSIGNED NOT NULL,
  room_number VARCHAR(50) NOT NULL,
  room_type VARCHAR(60) NOT NULL DEFAULT 'GENERAL',
  description VARCHAR(255) NULL,
  bed_capacity INT UNSIGNED NOT NULL DEFAULT 0,
  status ENUM('ACTIVE', 'INACTIVE') NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_room_ward_number (ward_id, room_number),
  INDEX idx_room_ward_status (ward_id, status),
  CONSTRAINT fk_room_ward FOREIGN KEY (ward_id) REFERENCES wards(id) ON DELETE RESTRICT
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS beds (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  bed_number VARCHAR(50) NOT NULL,
  ward VARCHAR(120) NOT NULL,
  room_number VARCHAR(50) NULL,
  ward_id BIGINT UNSIGNED NULL,
  room_id BIGINT UNSIGNED NULL,
  bed_type ENUM('GENERAL', 'ICU', 'EMERGENCY', 'PRIVATE') NOT NULL DEFAULT 'GENERAL',
  status ENUM('AVAILABLE', 'OCCUPIED', 'RESERVED', 'MAINTENANCE',
    'DISCHARGE_PENDING', 'CLEANING_REQUIRED') NOT NULL DEFAULT 'AVAILABLE',
  patient_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_room_bed_number (room_id, bed_number),
  INDEX idx_bed_status (status),
  INDEX idx_bed_ward_room (ward, room_number, bed_number),
  INDEX idx_bed_ward_id (ward_id, room_id),
  INDEX fk_bed_patient (patient_id),
  CONSTRAINT fk_bed_patient FOREIGN KEY (patient_id) REFERENCES patients(id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT fk_bed_ward FOREIGN KEY (ward_id) REFERENCES wards(id) ON DELETE RESTRICT,
  CONSTRAINT fk_bed_room FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE RESTRICT
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS bed_assignments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  bed_id BIGINT UNSIGNED NOT NULL,
  patient_id BIGINT UNSIGNED NOT NULL,
  admission_at DATETIME(3) NULL,
  assigned_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  vacated_at DATETIME(3) NULL,
  discharged_at DATETIME(3) NULL,
  cleared_at DATETIME(3) NULL,
  active_bed_id BIGINT UNSIGNED GENERATED ALWAYS AS (IF(cleared_at IS NULL, bed_id, NULL)) STORED,
  active_patient_id BIGINT UNSIGNED GENERATED ALWAYS AS (IF(cleared_at IS NULL, patient_id, NULL)) STORED,
  discharge_status ENUM('ADMITTED', 'DISCHARGE_PENDING', 'DISCHARGED', 'VACATED') NOT NULL DEFAULT 'ADMITTED',
  handover_notes VARCHAR(1000) NULL,
  responsible_nurse_id BIGINT UNSIGNED NULL,
  updated_by_staff_id BIGINT UNSIGNED NULL,
  updated_by_name VARCHAR(120) NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_bed_assignment_bed FOREIGN KEY (bed_id) REFERENCES beds(id),
  CONSTRAINT fk_bed_assignment_patient FOREIGN KEY (patient_id) REFERENCES patients(id),
  CONSTRAINT fk_bed_assignment_nurse FOREIGN KEY (responsible_nurse_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_bed_assignment_staff FOREIGN KEY (updated_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  UNIQUE KEY uq_bed_assignment_active_bed (active_bed_id),
  UNIQUE KEY uq_bed_assignment_active_patient (active_patient_id),
  INDEX idx_bed_assignment_patient (patient_id, assigned_at),
  INDEX idx_bed_assignment_active (bed_id, cleared_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS bed_status_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  bed_id BIGINT UNSIGNED NOT NULL,
  assignment_id BIGINT UNSIGNED NULL,
  previous_status VARCHAR(30) NULL,
  status VARCHAR(30) NOT NULL,
  notes VARCHAR(1000) NULL,
  updated_by_staff_id BIGINT UNSIGNED NULL,
  updated_by_name VARCHAR(120) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_bed_history_bed FOREIGN KEY (bed_id) REFERENCES beds(id),
  CONSTRAINT fk_bed_history_assignment FOREIGN KEY (assignment_id) REFERENCES bed_assignments(id) ON DELETE SET NULL,
  CONSTRAINT fk_bed_history_staff FOREIGN KEY (updated_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  INDEX idx_bed_history_bed_created (bed_id, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS nurse_assignments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  nurse_staff_id BIGINT UNSIGNED NOT NULL,
  ward VARCHAR(120) NOT NULL,
  room_number VARCHAR(50) NOT NULL,
  scope ENUM('ROOM', 'RANGE', 'BEDS') NOT NULL DEFAULT 'ROOM',
  bed_range_start VARCHAR(50) NULL,
  bed_range_end VARCHAR(50) NULL,
  status ENUM('ACTIVE', 'ENDED') NOT NULL DEFAULT 'ACTIVE',
  assigned_by_staff_id BIGINT UNSIGNED NULL,
  assigned_by_name VARCHAR(120) NOT NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ended_at DATETIME(3) NULL,
  end_reason VARCHAR(500) NULL,
  notes VARCHAR(1000) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_nurse_assignment_nurse FOREIGN KEY (nurse_staff_id) REFERENCES staff(id),
  CONSTRAINT fk_nurse_assignment_admin FOREIGN KEY (assigned_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  INDEX idx_nurse_assignment_active (status, ward, room_number),
  INDEX idx_nurse_assignment_nurse (nurse_staff_id, status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS nurse_assignment_beds (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  assignment_id BIGINT UNSIGNED NOT NULL,
  bed_id BIGINT UNSIGNED NOT NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ended_at DATETIME(3) NULL,
  active_bed_id BIGINT UNSIGNED GENERATED ALWAYS AS (IF(ended_at IS NULL, bed_id, NULL)) STORED,
  CONSTRAINT fk_nurse_assignment_bed_assignment FOREIGN KEY (assignment_id) REFERENCES nurse_assignments(id) ON DELETE CASCADE,
  CONSTRAINT fk_nurse_assignment_bed_bed FOREIGN KEY (bed_id) REFERENCES beds(id),
  UNIQUE KEY uq_nurse_assignment_active_bed (active_bed_id),
  INDEX idx_nurse_assignment_bed_assignment (assignment_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS consultations (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  patient_id BIGINT UNSIGNED NOT NULL,
  doctor_staff_id BIGINT UNSIGNED NULL,
  doctor_name_snapshot VARCHAR(120) NOT NULL,
  notes TEXT NOT NULL,
  observations TEXT NULL,
  diagnosis TEXT NULL,
  treatment_instructions TEXT NULL,
  consultation_at DATETIME(3) NULL,
  symptoms TEXT NULL,
  clinical_findings TEXT NULL,
  prescribed_medication TEXT NULL,
  idempotency_key VARCHAR(64) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_consultation_patient FOREIGN KEY (patient_id) REFERENCES patients(id),
  CONSTRAINT fk_consultation_doctor FOREIGN KEY (doctor_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  UNIQUE KEY uq_consultation_idempotency (idempotency_key),
  INDEX idx_consultation_patient_created (patient_id, created_at),
  INDEX idx_consultation_doctor_created (doctor_staff_id, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS appointments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  patient_id BIGINT UNSIGNED NOT NULL,
  doctor_staff_id BIGINT UNSIGNED NULL,
  doctor_name_snapshot VARCHAR(120) NOT NULL,
  consultation_id BIGINT UNSIGNED NULL,
  appointment_at DATETIME(3) NOT NULL,
  status ENUM('PENDING', 'SCHEDULED', 'RESCHEDULED', 'CANCELLED', 'COMPLETED') NOT NULL DEFAULT 'SCHEDULED',
  priority_level ENUM('STANDARD', 'HIGH') NOT NULL DEFAULT 'STANDARD',
  instructions VARCHAR(1000) NULL,
  created_by_staff_id BIGINT UNSIGNED NULL,
  created_by_name VARCHAR(120) NOT NULL,
  updated_by_staff_id BIGINT UNSIGNED NULL,
  updated_by_name VARCHAR(120) NOT NULL,
  idempotency_key VARCHAR(64) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  reminder_version INT UNSIGNED NOT NULL DEFAULT 1,
  CONSTRAINT fk_appointment_patient FOREIGN KEY (patient_id) REFERENCES patients(id),
  CONSTRAINT fk_appointment_doctor FOREIGN KEY (doctor_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_appointment_consultation FOREIGN KEY (consultation_id) REFERENCES consultations(id) ON DELETE SET NULL,
  CONSTRAINT fk_appointment_created_by FOREIGN KEY (created_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_appointment_updated_by FOREIGN KEY (updated_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  INDEX idx_appointment_patient_date (patient_id, appointment_at),
  INDEX idx_appointment_doctor_date (doctor_staff_id, appointment_at),
  INDEX idx_appointment_priority_queue (status, priority_level, created_at),
  UNIQUE KEY uq_appointment_consultation (consultation_id),
  UNIQUE KEY uq_appointment_idempotency (idempotency_key)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS appointment_reminders (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  appointment_id BIGINT UNSIGNED NOT NULL,
  schedule_version INT UNSIGNED NOT NULL,
  scheduled_at DATETIME(3) NOT NULL,
  status ENUM('PENDING', 'SENDING', 'SENT', 'FAILED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
  email_status ENUM('NOT_ATTEMPTED', 'SENT', 'FAILED', 'NOT_CONFIGURED') NOT NULL DEFAULT 'NOT_ATTEMPTED',
  attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
  last_attempt_at DATETIME(3) NULL,
  sent_at DATETIME(3) NULL,
  last_error VARCHAR(500) NULL,
  event_id BIGINT UNSIGNED NULL,
  result_event_id BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_appointment_reminder_appointment FOREIGN KEY (appointment_id) REFERENCES appointments(id) ON DELETE CASCADE,
  CONSTRAINT fk_appointment_reminder_event FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE SET NULL,
  CONSTRAINT fk_appointment_reminder_result_event FOREIGN KEY (result_event_id) REFERENCES events(id) ON DELETE SET NULL,
  UNIQUE KEY uq_appointment_reminder_version (appointment_id, schedule_version),
  INDEX idx_appointment_reminder_due (status, scheduled_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS blood_inventory (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  blood_group ENUM(
    'A_POSITIVE', 'A_NEGATIVE', 'B_POSITIVE', 'B_NEGATIVE',
    'AB_POSITIVE', 'AB_NEGATIVE', 'O_POSITIVE', 'O_NEGATIVE'
  ) NOT NULL UNIQUE,
  units_available INT UNSIGNED NOT NULL DEFAULT 0,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS doctors (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  staff_id BIGINT UNSIGNED NOT NULL UNIQUE,
  specialization VARCHAR(120) NULL,
  availability ENUM('AVAILABLE', 'BUSY', 'OFFLINE') NOT NULL DEFAULT 'AVAILABLE',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_doctor_staff FOREIGN KEY (staff_id) REFERENCES staff(id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS password_reset_otps (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  portal ENUM('STAFF', 'PATIENT') NOT NULL,
  account_id BIGINT UNSIGNED NOT NULL,
  email VARCHAR(254) NOT NULL,
  otp_hash VARCHAR(255) NOT NULL,
  request_ip VARCHAR(45) NULL,
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  expires_at DATETIME NOT NULL,
  consumed_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_reset_account (portal, account_id, created_at),
  INDEX idx_reset_ip (request_ip, created_at)
) ENGINE=InnoDB;

INSERT IGNORE INTO resources (name, category, quantity, location) VALUES
  ('ICU beds', 'Beds', 8, 'Critical Care'),
  ('General beds', 'Beds', 42, 'General Ward'),
  ('Oxygen cylinders', 'Medical equipment', 25, 'Central Stores'),
  ('Wheelchairs', 'Mobility', 12, 'Main Lobby');

CREATE TABLE IF NOT EXISTS blood_requests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  request_code VARCHAR(40) NOT NULL UNIQUE,
  patient_id BIGINT UNSIGNED NOT NULL,
  requested_by_staff_id BIGINT UNSIGNED NOT NULL,
  blood_group ENUM('A_POSITIVE', 'A_NEGATIVE', 'B_POSITIVE', 'B_NEGATIVE', 'AB_POSITIVE', 'AB_NEGATIVE', 'O_POSITIVE', 'O_NEGATIVE') NOT NULL,
  component_type ENUM('WHOLE_BLOOD', 'PACKED_RED_BLOOD_CELLS', 'FRESH_FROZEN_PLASMA', 'PLATELETS') NOT NULL,
  quantity DECIMAL(10, 2) NOT NULL DEFAULT 1.00,
  unit_of_measure VARCHAR(20) NOT NULL DEFAULT 'UNITS',
  urgency ENUM('ROUTINE', 'URGENT', 'STAT') NOT NULL DEFAULT 'ROUTINE',
  reason VARCHAR(500) NOT NULL,
  status ENUM(
    'AWAITING_COLLECTION',
    'COLLECTION_IN_PROGRESS',
    'SAMPLE_COLLECTED',
    'IN_TRANSIT',
    'RECEIVED_BY_BLOOD_BANK',
    'REJECTED',
    'TESTING_IN_PROGRESS',
    'RESULT_READY',
    'REVIEWED_BY_DOCTOR',
    'COMPLETED',
    'CANCELLED'
  ) NOT NULL DEFAULT 'AWAITING_COLLECTION',
  sample_barcode VARCHAR(60) NULL,
  sample_collected_at DATETIME(3) NULL,
  collected_by_staff_id BIGINT UNSIGNED NULL,
  assigned_nurse_id BIGINT UNSIGNED NULL,
  idempotency_key VARCHAR(64) NULL,
  collection_notes VARCHAR(1000) NULL,
  sample_dispatched_at DATETIME(3) NULL,
  dispatched_by_staff_id BIGINT UNSIGNED NULL,
  sample_received_at DATETIME(3) NULL,
  received_by_staff_id BIGINT UNSIGNED NULL,
  rejection_reason VARCHAR(500) NULL,
  test_started_at DATETIME(3) NULL,
  test_started_by_staff_id BIGINT UNSIGNED NULL,
  test_completed_at DATETIME(3) NULL,
  result_ready_at DATETIME(3) NULL,
  result_status ENUM('PENDING', 'DRAFT', 'PUBLISHED') NOT NULL DEFAULT 'PENDING',
  test_observations TEXT NULL,
  blood_group_confirmed ENUM('A_POSITIVE', 'A_NEGATIVE', 'B_POSITIVE', 'B_NEGATIVE', 'AB_POSITIVE', 'AB_NEGATIVE', 'O_POSITIVE', 'O_NEGATIVE') NULL,
  rh_factor_confirmed ENUM('POSITIVE', 'NEGATIVE') NULL,
  crossmatch_result ENUM('COMPATIBLE', 'INCOMPATIBLE', 'NOT_APPLICABLE') NULL,
  antibody_screen ENUM('NEGATIVE', 'POSITIVE') NULL,
  transfusion_recommendation VARCHAR(500) NULL,
  resulted_by_staff_id BIGINT UNSIGNED NULL,
  published_at DATETIME(3) NULL,
  doctor_reviewed_at DATETIME(3) NULL,
  doctor_notes VARCHAR(500) NULL,
  completed_at DATETIME(3) NULL,
  stage_event_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_blood_req_patient FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
  CONSTRAINT fk_blood_req_doctor FOREIGN KEY (requested_by_staff_id) REFERENCES staff(id) ON DELETE RESTRICT,
  CONSTRAINT fk_blood_req_nurse FOREIGN KEY (collected_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_blood_req_assigned_nurse FOREIGN KEY (assigned_nurse_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_blood_req_dispatcher FOREIGN KEY (dispatched_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_blood_req_receiver FOREIGN KEY (received_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_blood_req_tester FOREIGN KEY (test_started_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_blood_req_resulter FOREIGN KEY (resulted_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_blood_req_event FOREIGN KEY (stage_event_id) REFERENCES events(id) ON DELETE SET NULL,
  INDEX idx_blood_req_patient_status (patient_id, status),
  INDEX idx_blood_req_doctor (requested_by_staff_id, status),
  INDEX idx_blood_req_assigned_nurse (assigned_nurse_id, status),
  INDEX idx_blood_req_status_created (status, created_at),
  UNIQUE KEY uq_blood_req_idempotency (idempotency_key)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS blood_request_status_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  request_id BIGINT UNSIGNED NOT NULL,
  status VARCHAR(40) NOT NULL,
  previous_status VARCHAR(40) NULL,
  changed_by_staff_id BIGINT UNSIGNED NULL,
  changed_by_name VARCHAR(120) NOT NULL,
  notes VARCHAR(1000) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_br_history_request FOREIGN KEY (request_id) REFERENCES blood_requests(id) ON DELETE CASCADE,
  CONSTRAINT fk_br_history_staff FOREIGN KEY (changed_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  INDEX idx_br_history_req_created (request_id, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS blood_inventory_units (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  unit_code VARCHAR(60) NOT NULL UNIQUE,
  blood_group ENUM('A_POSITIVE', 'A_NEGATIVE', 'B_POSITIVE', 'B_NEGATIVE', 'AB_POSITIVE', 'AB_NEGATIVE', 'O_POSITIVE', 'O_NEGATIVE') NOT NULL,
  component_type ENUM('WHOLE_BLOOD', 'PACKED_RED_BLOOD_CELLS', 'FRESH_FROZEN_PLASMA', 'PLATELETS') NOT NULL,
  quantity DECIMAL(10, 2) NOT NULL DEFAULT 1.00,
  unit_of_measure VARCHAR(20) NOT NULL DEFAULT 'UNITS',
  collection_date DATE NOT NULL,
  expiry_date DATETIME NOT NULL,
  storage_location VARCHAR(120) NOT NULL,
  status ENUM('AVAILABLE', 'RESERVED', 'ISSUED', 'QUARANTINED', 'EXPIRED', 'DISCARDED') NOT NULL DEFAULT 'AVAILABLE',
  compatibility_status ENUM('TESTED_SAFE', 'PENDING_TESTING', 'CROSSMATCHED', 'QUARANTINED') NOT NULL DEFAULT 'TESTED_SAFE',
  reserved_for_request_id BIGINT UNSIGNED NULL,
  issued_to_patient_id BIGINT UNSIGNED NULL,
  received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by_staff_id BIGINT UNSIGNED NULL,
  updated_by_staff_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_bi_unit_request FOREIGN KEY (reserved_for_request_id) REFERENCES blood_requests(id) ON DELETE SET NULL,
  CONSTRAINT fk_bi_unit_patient FOREIGN KEY (issued_to_patient_id) REFERENCES patients(id) ON DELETE SET NULL,
  CONSTRAINT fk_bi_unit_creator FOREIGN KEY (created_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_bi_unit_updater FOREIGN KEY (updated_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  INDEX idx_bi_group_status (blood_group, component_type, status),
  INDEX idx_bi_expiry (status, expiry_date)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS blood_inventory_transactions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  unit_id BIGINT UNSIGNED NOT NULL,
  transaction_type ENUM('ADDED', 'STORAGE_UPDATED', 'RESERVED', 'RELEASED_RESERVATION', 'ISSUED', 'QUARANTINED', 'MARKED_EXPIRED', 'DISCARDED') NOT NULL,
  previous_status VARCHAR(40) NULL,
  new_status VARCHAR(40) NOT NULL,
  actor_staff_id BIGINT UNSIGNED NULL,
  actor_name VARCHAR(120) NOT NULL,
  related_request_id BIGINT UNSIGNED NULL,
  related_patient_id BIGINT UNSIGNED NULL,
  notes VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_bit_unit FOREIGN KEY (unit_id) REFERENCES blood_inventory_units(id) ON DELETE CASCADE,
  CONSTRAINT fk_bit_staff FOREIGN KEY (actor_staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT fk_bit_request FOREIGN KEY (related_request_id) REFERENCES blood_requests(id) ON DELETE SET NULL,
  CONSTRAINT fk_bit_patient FOREIGN KEY (related_patient_id) REFERENCES patients(id) ON DELETE SET NULL,
  INDEX idx_bit_unit_created (unit_id, created_at),
  INDEX idx_bit_created (created_at)
) ENGINE=InnoDB;

INSERT IGNORE INTO blood_inventory (blood_group, units_available) VALUES
  ('A_POSITIVE', 0), ('A_NEGATIVE', 0), ('B_POSITIVE', 0), ('B_NEGATIVE', 0),
  ('AB_POSITIVE', 0), ('AB_NEGATIVE', 0), ('O_POSITIVE', 0), ('O_NEGATIVE', 0);

