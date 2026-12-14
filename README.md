# Distributed Event Processing & Notification Engine

A distributed event processing and notification system designed for smart healthcare operations. The system processes hospital-related operational events, routes notifications to the appropriate staff members, monitors workflow deadlines, and provides real-time dashboards for hospital staff and patients.

> **Project scope:** This project focuses on operational event processing and notification workflows. It is not an Electronic Health Record (EHR) or a complete Hospital Management System.

---

## 1. Project Overview

The Distributed Event Processing & Notification Engine provides a centralized platform for managing hospital operational events.

When an event occurs, the backend validates and stores it, processes it through a background worker, identifies the relevant staff roles, and generates notifications.

Staff members can manage their assigned workflows through role-specific dashboards, while administrators can monitor event processing, manage users, configure SLA rules, and analyze system performance.

### Key Objectives

- Automate hospital operational event processing.
- Route events and notifications to relevant staff.
- Provide role-based access to hospital workflows.
- Monitor event processing failures and recovery.
- Track workflow deadlines using configurable SLA rules.
- Provide real-time dashboard updates.
- Analyze event processing and notification performance.

---

## 2. Technology Stack

| Category | Technology |
|---|---|
| Frontend | HTML5, CSS3, JavaScript |
| Backend | Node.js |
| Backend Framework | Express.js |
| Database | MySQL 8 |
| Authentication | JSON Web Token (JWT) |
| Real-time Communication | Server-Sent Events (SSE) |
| Email Service | SMTP / Gmail App Password |
| Testing | Node.js automated test suite |
| Package Management | npm |
| Development Environment | Visual Studio Code |

---

## 3. System Architecture

The system follows a client-server architecture with background event processing.

### Main Components

1. **Frontend Layer**
   - Admin Dashboard
   - Receptionist Dashboard
   - Doctor Dashboard
   - Nurse Dashboard
   - Emergency Staff Dashboard
   - Patient Portal

2. **Backend Layer**
   - Authentication and Authorization
   - REST API Routes
   - Event Processing Services
   - Notification Services
   - Workflow Management
   - SLA Monitoring
   - Analytics and Reporting

3. **Database Layer**
   - MySQL database
   - Event records
   - User and patient records
   - Notification records
   - Resource inventory
   - Workflow history
   - Audit records

4. **Background Processing Layer**
   - Event Worker
   - Notification Processing
   - SLA Monitoring
   - Appointment Reminder Monitoring
   - Email Delivery Queue

### Event Processing Flow

```text
Hospital Operational Event
          |
          v
     Backend API
          |
          v
   Event Validation
          |
          v
     MySQL Database
          |
          v
    Background Worker
          |
          v
  Identify Relevant Roles
          |
          v
 Notification Generation
          |
          v
  Staff Role Dashboards
          |
          v
  Event Acknowledgement
          |
          v
  Workflow Completion
```

---

## 4. Main Features

### 4.1 Role-Based Authentication

The system provides separate portals for different user roles.

| Role | Responsibilities |
|---|---|
| Admin | Manage staff, resources, events, analytics and SLA rules |
| Receptionist | Register patients, update records and manage appointments |
| Doctor | Manage assigned patients, consultations and appointments |
| Nurse | Manage patient assignments, bed workflows and blood-test stages |
| Emergency Staff | Manage emergency-related operational events |
| Patient | View personal profile, appointments and notifications |

Authentication uses signed JWT access tokens with configurable expiration.

The backend verifies the user's active account status and role for every protected request.

### 4.2 Distributed Event Processing

- Validates incoming operational events.
- Stores events in MySQL.
- Processes pending events using a background worker.
- Routes notifications according to relevant roles and assignments.
- Maintains event processing attempts and history.
- Supports failed-event recovery and reprocessing.
- Prioritizes events based on configured priority levels.

Event priority:

1. CRITICAL
2. URGENT
3. HIGH
4. NORMAL
5. LOW

### 4.3 Notification Management

- Persistent in-app notifications.
- Role-based notification routing.
- Email notification delivery through SMTP.
- Email delivery attempt tracking.
- Retry support for failed delivery.
- Notification history and status monitoring.

### 4.4 Real-Time Dashboard Updates

The application uses Server-Sent Events (SSE) to update connected dashboards.

Features include:

- Authenticated event streaming.
- Automatic reconnection.
- Live dashboard refresh.
- Event and notification update alerts.
- Authorized API retrieval of event details.

### 4.5 Hospital Resource Management

The system supports operational resource tracking, including:

- Doctor availability.
- Ambulance status.
- Blood inventory.
- Blood inventory transactions.
- Physical bed inventory.
- Ward and room hierarchy.
- Bed allocation and availability.

### 4.6 Patient-Care Workflows

**Receptionist**
- Register patients.
- Update demographic and contact details.
- Assign active doctors.
- Allocate configured physical beds.

**Doctor**
- View assigned patients.
- Record consultation notes.
- Record observations and diagnoses.
- Add treatment instructions.
- Schedule, reschedule and cancel follow-up appointments.

**Nurse**
- Manage patient admission and assignments.
- Record bed vacating and discharge.
- Manage cleaning and clearance.
- Record handover.
- Advance blood-test workflows.

**Patient**
- View personal profile.
- View upcoming appointments.
- View follow-up instructions.
- Receive notifications.

Clinical consultation notes are not exposed through the patient portal.

### 4.7 Blood-Test Workflow

The system supports the following blood-test stages:

```text
Test Requested
      |
      v
Sample Collected
      |
      v
Sample Received
      |
      v
Processing
      |
      v
Result Generated
      |
      v
Result Reviewed
```

Workflow transitions are recorded and associated with the relevant patient and staff activities.

### 4.8 Appointment Management

- Doctor-specific appointment booking.
- Appointment scheduling.
- Rescheduling and cancellation.
- Automated appointment reminders.
- In-app reminder notifications.
- Optional email reminders.

The reminder monitor schedules a reminder 24 hours before an appointment. Appointments scheduled with less than 24 hours' notice are handled by making the reminder immediately due.

### 4.9 Event SLA Monitoring

Administrators can configure supported event types and workflow stages under **Event SLA & Alert Rules**.

Each rule supports:

- Expected completion action.
- Workflow deadline.
- Responsible staff role.
- First overdue alert delay.
- Reminder interval.
- Reminder limit.
- Escalation role.
- Enable/disable configuration.

The background worker independently checks deadlines and records overdue alerts, reminders and escalation history.

SLA monitoring is separate from event-processing retries.

> Initial SLA timings are configurable demonstration defaults, not clinically approved deadlines or industry standards.

### 4.10 Event Failure and Recovery

The Admin dashboard includes an Event Failure & Recovery section.

Features:

- Failed event monitoring.
- Processing attempt history.
- Failure reason tracking.
- Retry history.
- Event requeue functionality.
- Admin audit records.
- Filtering and pagination.

An event can be requeued only when its processing has failed and its workflow remains in the PENDING state.

### 4.11 Analytics and Performance Monitoring

The Admin dashboard provides analytics for:

- Event volume.
- Event types.
- Processing outcomes.
- Average processing duration.
- Notification delivery counts.
- Notification success rate.
- Event failure rate.
- Resource availability.
- System health.

Analytics support Today, Last 7 Days, Last 30 Days, Last 90 Days and custom IST date ranges.

The system compares selected periods with the immediately preceding equal-length period.

Performance monitoring uses configurable project-level thresholds.

| Metric | Warning | Critical |
|---|---:|---:|
| Event Failure Rate | 5% | 10% |
| Average Processing Duration | 2,000 ms | 5,000 ms |
| Notification Delivery Success | 98% | 95% |

These are project-defined monitoring heuristics, not external clinical or industry benchmarks.

---

## 5. Database Design

The application uses MySQL 8 to store operational and workflow information.

The database includes tables and records for:

- Staff and authentication.
- Patients and patient credentials.
- Operational events.
- Event processing attempts.
- Notifications.
- Admin audit logs.
- Appointments and reminders.
- Doctors and availability.
- Nurses and assignments.
- Ambulances.
- Blood inventory and transactions.
- Wards, rooms and beds.
- Patient admissions and bed assignments.
- Blood tests and workflow stages.
- SLA rules and alert history.

The database setup process uses idempotent schema creation and migrations to preserve existing records.

---

## 6. Project Directory Structure

```text
hospital-event-engine/
│
├── backend/
│   ├── config/
│   │   └── db.js
│   │
│   ├── middleware/
│   │   ├── auth.js
│   │   └── role.js
│   │
│   ├── migrations/
│   ├── routes/
│   ├── services/
│   ├── workers/
│   ├── seed.js
│   ├── setup.js
│   └── server.js
│
├── database/
│   └── schema.sql
│
├── frontend/
│   ├── css/
│   ├── js/
│   ├── assets/
│   ├── admin.html
│   ├── doctor.html
│   ├── nurse.html
│   ├── receptionist.html
│   ├── emergency.html
│   ├── patient.html
│   ├── staff-login.html
│   └── patient-login.html
│
├── scripts/
│   ├── perf-bench.js
│   ├── perf-explain.js
│   ├── perf-inspect.js
│   └── qa-e2e.js
│
├── test/
│   └── Automated test files
│
├── .env.example
├── .gitignore
├── package.json
├── package-lock.json
└── README.md
```

---

## 7. Installation and Setup

### Prerequisites

Install the following:

- Node.js 20 or newer.
- MySQL 8.
- npm.
- Visual Studio Code (recommended).

### Step 1: Clone the Repository

```bash
git clone https://github.com/Abhinandan-Belagavi/hospital-event-engine.git
```

### Step 2: Open the Project

```bash
cd hospital-event-engine
```

### Step 3: Install Dependencies

```bash
npm install
```

### Step 4: Configure Environment Variables

Copy the example environment file.

Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

Open `.env` and configure your local database, JWT secret and administrator credentials.

Important environment variables:

```env
PORT=3000
NODE_ENV=development

JWT_SECRET=your-random-secret-of-at-least-32-characters
JWT_ACCESS_TOKEN_LIFETIME=8h

DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=root
DB_PASSWORD=your-database-password
DB_NAME=hospital_event_engine

SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-email
SMTP_PASSWORD=your-gmail-app-password
EMAIL_FROM=your-email

ADMIN_NAME=System Administrator
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=your-strong-admin-password
```

Configure all remaining required settings using `.env.example`.

**Security:** Never upload your actual `.env` file, passwords, JWT secrets, SMTP credentials or patient database backups to GitHub. For Gmail, use a Google App Password rather than your normal account password.

### Step 5: Initialize the Database

```bash
npm run setup
```

This creates the configured database, applies the schema and runs idempotent migrations.

Back up an existing database before running setup against it. The setup process is designed to preserve existing records.

### Step 6: Seed Initial Accounts

```bash
npm run seed
```

This creates the configured administrator and local development demo accounts.

### Step 7: Start the Application

```bash
npm start
```

The application runs at:

```text
http://localhost:3000
```

### Step 8: Open the Application

Staff Login:

```text
http://localhost:3000/staff-login.html
```

Patient Login:

```text
http://localhost:3000/patient-login.html
```

---

## 8. Demo Login Credentials

The following accounts are intended for local development and testing only.

| Role | Login | Password |
|---|---|---|
| Admin | Configured ADMIN_EMAIL | Configured ADMIN_PASSWORD |
| Doctor | doctor@hospital.local | DoctorPass123! |
| Nurse | nurse@hospital.local | NursePass123! |
| Emergency Staff | emergency@hospital.local | EmergencyPass123! |
| Receptionist | reception@hospital.local | ReceptionPass123! |
| Patient | PAT-1001 | PatientPass123! |

**Important:** Change demo passwords and use secure credentials before deploying outside a local development environment. Never reuse demo credentials in production.

---

## 9. Security Features

The application implements several security mechanisms:

- JWT-based authentication.
- Role-based authorization.
- Server-side account activity verification.
- Patient ownership checks.
- Password hashing.
- Time-limited password reset OTPs.
- Rate-limited password reset requests.
- One-time OTP verification.
- Protected API endpoints.
- Session storage for browser authentication tokens.
- No plaintext password storage.
- Restricted access to patient and clinical information.

The system uses server-side authorization checks rather than relying only on frontend role restrictions.

---

## 10. Testing and Verification

The project includes automated tests for important backend services and workflows.

Run the automated test suite:

```bash
npm test
```

Tests cover areas such as:

- Authentication middleware.
- Admin routes.
- Staff account management.
- Event processing.
- Event services.
- Event SLA services.
- Notification delivery.
- Blood inventory workflows.
- Bed assignment workflows.
- Appointment services.
- Password management.
- Frontend authentication.

Database migrations and actual SMTP delivery must also be verified against the locally configured services. Automated tests mock database and email services.

---

## 11. Important Implementation Notes

- Real-time event delivery is designed for the single application process used by this project.
- SMS and WhatsApp integrations are not included.
- The application does not generate medical diagnoses.
- Clinical deadlines are not prescribed by the system.
- Physical bed allocation requires configured bed identifiers.
- Historical resource trends are not estimated when historical data is unavailable.
- Configured SMTP credentials do not automatically confirm a successful SMTP connection.
- Appointment reminders and email delivery have separate persistence and recovery considerations.

---

## 12. Future Enhancements

Potential future improvements include:

- External message delivery integrations.
- Multi-instance event processing with distributed coordination.
- Advanced notification delivery monitoring.
- Additional operational analytics.
- Improved deployment and infrastructure automation.
- Enhanced system observability.
- More comprehensive integration testing.

These are potential extensions and are not claimed as currently implemented features.

---

## 13. Repository

**GitHub:**  
https://github.com/Abhinandan-Belagavi/hospital-event-engine

---

## 14. Project Summary

The Distributed Event Processing & Notification Engine demonstrates how hospital operational events can be validated, processed, stored, monitored and routed to appropriate staff members.

By combining Node.js, Express.js, MySQL, background workers, JWT authentication, Server-Sent Events and configurable SLA monitoring, the project provides an integrated platform for event management, notification delivery, operational workflows and system analytics.

**Project Focus:** Data Processing and Analysis System  
**Application Domain:** Smart Healthcare Management  
**Core Concept:** Distributed Event Processing and Notification Management
