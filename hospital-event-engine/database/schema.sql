-- ============================================================
-- HOSPITAL EVENT ENGINE DATABASE
-- Database: hospital_event_engine
-- ============================================================

CREATE DATABASE IF NOT EXISTS hospital_event_engine
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE hospital_event_engine;


-- ============================================================
-- 1. STAFF
-- ============================================================

CREATE TABLE IF NOT EXISTS staff (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    name VARCHAR(120) NOT NULL,
    email VARCHAR(191) NOT NULL,
    role ENUM(
        'ADMIN',
        'DOCTOR',
        'NURSE',
        'EMERGENCY_STAFF',
        'RECEPTIONIST'
    ) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    phone VARCHAR(20) NULL,
    department VARCHAR(120) NULL,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
    last_login TIMESTAMP NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_staff_email (email)
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ============================================================
-- 2. PATIENTS
-- ============================================================

CREATE TABLE IF NOT EXISTS patients (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    patient_id VARCHAR(30) NOT NULL,
    name VARCHAR(120) NOT NULL,
    email VARCHAR(191) NULL,
    phone VARCHAR(20) NULL,
    date_of_birth DATE NULL,
    gender ENUM('MALE', 'FEMALE', 'OTHER') NULL,
    address VARCHAR(500) NULL,
    emergency_contact VARCHAR(120) NULL,
    emergency_contact_phone VARCHAR(20) NULL,
    status ENUM(
        'ACTIVE',
        'INACTIVE',
        'DISCHARGED'
    ) NOT NULL DEFAULT 'ACTIVE',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_patient_id (patient_id),
    KEY idx_patient_email (email),
    KEY idx_patient_phone (phone)
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ============================================================
-- 3. PATIENT LOGIN CREDENTIALS
-- ============================================================

CREATE TABLE IF NOT EXISTS patient_credentials (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    patient_id BIGINT UNSIGNED NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    must_change_password BOOLEAN NOT NULL DEFAULT TRUE,
    last_login TIMESTAMP NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_patient_credentials (patient_id),

    CONSTRAINT fk_patient_credentials_patient
        FOREIGN KEY (patient_id)
        REFERENCES patients(id)
        ON DELETE CASCADE
        ON UPDATE CASCADE
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ============================================================
-- 4. DOCTORS
-- ============================================================

CREATE TABLE IF NOT EXISTS doctors (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    staff_id BIGINT UNSIGNED NOT NULL,
    specialization VARCHAR(120) NULL,
    availability ENUM(
        'AVAILABLE',
        'BUSY',
        'OFFLINE'
    ) NOT NULL DEFAULT 'AVAILABLE',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_doctor_staff (staff_id),

    CONSTRAINT fk_doctor_staff
        FOREIGN KEY (staff_id)
        REFERENCES staff(id)
        ON DELETE CASCADE
        ON UPDATE CASCADE
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ============================================================
-- 5. NURSES
-- ============================================================

CREATE TABLE IF NOT EXISTS nurses (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    staff_id BIGINT UNSIGNED NOT NULL,
    department VARCHAR(120) NULL,
    availability ENUM(
        'AVAILABLE',
        'BUSY',
        'OFFLINE'
    ) NOT NULL DEFAULT 'AVAILABLE',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_nurse_staff (staff_id),

    CONSTRAINT fk_nurse_staff
        FOREIGN KEY (staff_id)
        REFERENCES staff(id)
        ON DELETE CASCADE
        ON UPDATE CASCADE
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ============================================================
-- 6. BEDS
-- ============================================================

CREATE TABLE IF NOT EXISTS beds (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    bed_number VARCHAR(50) NOT NULL,
    ward VARCHAR(120) NOT NULL,
    bed_type ENUM(
        'GENERAL',
        'ICU',
        'EMERGENCY',
        'PRIVATE'
    ) NOT NULL DEFAULT 'GENERAL',
    status ENUM(
        'AVAILABLE',
        'OCCUPIED',
        'RESERVED',
        'MAINTENANCE'
    ) NOT NULL DEFAULT 'AVAILABLE',
    patient_id BIGINT UNSIGNED NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_bed_number (bed_number),
    KEY idx_bed_status (status),

    CONSTRAINT fk_bed_patient
        FOREIGN KEY (patient_id)
        REFERENCES patients(id)
        ON DELETE SET NULL
        ON UPDATE CASCADE
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ============================================================
-- 7. AMBULANCES
-- ============================================================

CREATE TABLE IF NOT EXISTS ambulances (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    ambulance_number VARCHAR(50) NOT NULL,
    driver_name VARCHAR(120) NULL,
    driver_phone VARCHAR(20) NULL,
    location VARCHAR(255) NULL,
    status ENUM(
        'AVAILABLE',
        'ON_TRIP',
        'MAINTENANCE'
    ) NOT NULL DEFAULT 'AVAILABLE',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_ambulance_number (ambulance_number),
    KEY idx_ambulance_status (status)
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ============================================================
-- 8. BLOOD INVENTORY
-- ============================================================

CREATE TABLE IF NOT EXISTS blood_inventory (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    blood_group ENUM(
        'A_POSITIVE',
        'A_NEGATIVE',
        'B_POSITIVE',
        'B_NEGATIVE',
        'AB_POSITIVE',
        'AB_NEGATIVE',
        'O_POSITIVE',
        'O_NEGATIVE'
    ) NOT NULL,
    units_available INT UNSIGNED NOT NULL DEFAULT 0,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_blood_group (blood_group)
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ============================================================
-- 9. EVENTS
-- ============================================================

CREATE TABLE IF NOT EXISTS events (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    event_id VARCHAR(50) NOT NULL,
    event_type VARCHAR(100) NOT NULL,
    summary VARCHAR(500) NOT NULL,
    patient_id BIGINT UNSIGNED NULL,
    created_by BIGINT UNSIGNED NULL,

    priority ENUM(
        'LOW',
        'NORMAL',
        'HIGH',
        'CRITICAL'
    ) NOT NULL DEFAULT 'NORMAL',

    status ENUM(
        'PENDING',
        'PROCESSING',
        'PROCESSED',
        'FAILED'
    ) NOT NULL DEFAULT 'PENDING',

    payload JSON NULL,

    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    processed_at TIMESTAMP NULL,

    PRIMARY KEY (id),
    UNIQUE KEY uq_event_id (event_id),
    KEY idx_event_status_created (status, created_at),
    KEY idx_event_type (event_type),
    KEY idx_event_patient (patient_id),

    CONSTRAINT fk_event_patient
        FOREIGN KEY (patient_id)
        REFERENCES patients(id)
        ON DELETE SET NULL
        ON UPDATE CASCADE,

    CONSTRAINT fk_event_creator
        FOREIGN KEY (created_by)
        REFERENCES staff(id)
        ON DELETE SET NULL
        ON UPDATE CASCADE
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ============================================================
-- 10. NOTIFICATIONS
-- ============================================================

CREATE TABLE IF NOT EXISTS notifications (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,

    event_id BIGINT UNSIGNED NULL,
    recipient_staff_id BIGINT UNSIGNED NULL,
    recipient_patient_id BIGINT UNSIGNED NULL,

    recipient_role ENUM(
        'ADMIN',
        'DOCTOR',
        'NURSE',
        'EMERGENCY_STAFF',
        'RECEPTIONIST',
        'PATIENT'
    ) NULL,

    message VARCHAR(1000) NOT NULL,

    notification_type ENUM(
        'INFO',
        'WARNING',
        'EMERGENCY',
        'SUCCESS'
    ) NOT NULL DEFAULT 'INFO',

    status ENUM(
        'UNREAD',
        'READ'
    ) NOT NULL DEFAULT 'UNREAD',

    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    read_at TIMESTAMP NULL,

    PRIMARY KEY (id),

    KEY idx_notification_staff_status (
        recipient_staff_id,
        status
    ),

    KEY idx_notification_patient_status (
        recipient_patient_id,
        status
    ),

    CONSTRAINT fk_notification_event
        FOREIGN KEY (event_id)
        REFERENCES events(id)
        ON DELETE CASCADE
        ON UPDATE CASCADE,

    CONSTRAINT fk_notification_staff
        FOREIGN KEY (recipient_staff_id)
        REFERENCES staff(id)
        ON DELETE CASCADE
        ON UPDATE CASCADE,

    CONSTRAINT fk_notification_patient
        FOREIGN KEY (recipient_patient_id)
        REFERENCES patients(id)
        ON DELETE CASCADE
        ON UPDATE CASCADE
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ============================================================
-- 11. EVENT LOGS
-- ============================================================

CREATE TABLE IF NOT EXISTS event_logs (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    event_id BIGINT UNSIGNED NOT NULL,

    action VARCHAR(100) NOT NULL,

    status ENUM(
        'SUCCESS',
        'FAILED',
        'INFO'
    ) NOT NULL DEFAULT 'INFO',

    message VARCHAR(1000) NULL,

    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY (id),

    KEY idx_event_logs_event (event_id),

    CONSTRAINT fk_event_logs_event
        FOREIGN KEY (event_id)
        REFERENCES events(id)
        ON DELETE CASCADE
        ON UPDATE CASCADE
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ============================================================
-- 12. EMERGENCY CASES
-- ============================================================

CREATE TABLE IF NOT EXISTS emergency_cases (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,

    patient_id BIGINT UNSIGNED NOT NULL,

    severity ENUM(
        'LOW',
        'MEDIUM',
        'HIGH',
        'CRITICAL'
    ) NOT NULL DEFAULT 'HIGH',

    description VARCHAR(1000) NULL,

    status ENUM(
        'OPEN',
        'IN_PROGRESS',
        'RESOLVED',
        'CANCELLED'
    ) NOT NULL DEFAULT 'OPEN',

    assigned_doctor_id BIGINT UNSIGNED NULL,
    assigned_nurse_id BIGINT UNSIGNED NULL,

    created_by BIGINT UNSIGNED NULL,

    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),

    KEY idx_emergency_status (status),
    KEY idx_emergency_patient (patient_id),

    CONSTRAINT fk_emergency_patient
        FOREIGN KEY (patient_id)
        REFERENCES patients(id)
        ON DELETE CASCADE
        ON UPDATE CASCADE,

    CONSTRAINT fk_emergency_doctor
        FOREIGN KEY (assigned_doctor_id)
        REFERENCES doctors(id)
        ON DELETE SET NULL
        ON UPDATE CASCADE,

    CONSTRAINT fk_emergency_nurse
        FOREIGN KEY (assigned_nurse_id)
        REFERENCES nurses(id)
        ON DELETE SET NULL
        ON UPDATE CASCADE,

    CONSTRAINT fk_emergency_creator
        FOREIGN KEY (created_by)
        REFERENCES staff(id)
        ON DELETE SET NULL
        ON UPDATE CASCADE
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ============================================================
-- 13. SAMPLE BLOOD GROUP DATA
-- ============================================================

INSERT IGNORE INTO blood_inventory
    (blood_group, units_available)
VALUES
    ('A_POSITIVE', 0),
    ('A_NEGATIVE', 0),
    ('B_POSITIVE', 0),
    ('B_NEGATIVE', 0),
    ('AB_POSITIVE', 0),
    ('AB_NEGATIVE', 0),
    ('O_POSITIVE', 0),
    ('O_NEGATIVE', 0);


-- ============================================================
-- DONE
-- ============================================================

SELECT 'Hospital Event Engine database schema created successfully'
AS message;