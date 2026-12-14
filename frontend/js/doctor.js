const { api, escapeHtml, setMessage, formatBloodGroup } = HospitalApp;
let assignedPatients = [];

function requestKey() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') {
    return window.crypto.randomUUID().replaceAll('-', '');
  }
  return `req${Date.now()}${Math.random().toString(36).slice(2, 10)}`;
}

function submissionKey(form) {
  if (!form.dataset.idempotencyKey) form.dataset.idempotencyKey = requestKey();
  return form.dataset.idempotencyKey;
}

function clearSubmissionKey(form) {
  delete form.dataset.idempotencyKey;
}

function clearKeyOnPatientChange(form) {
  const select = form.querySelector('select[name="patientId"]');
  if (select) {
    select.addEventListener('change', () => clearSubmissionKey(form));
  }
}

function patientLabel(patient) {
  return `${escapeHtml(patient.name)} · ${escapeHtml(patient.patient_code)}`;
}

function careSettingLabel(patient) {
  if (patient.care_type === 'OUTPATIENT') {
    return `Outpatient${patient.consultation_room ? ` · Room ${escapeHtml(patient.consultation_room)}` : ''}`;
  }
  if (patient.care_type === 'INPATIENT') return 'Inpatient';
  return 'Not allocated';
}

function allocationLabel(patient) {
  if (patient.care_type === 'OUTPATIENT') {
    return `<span class="subtle">${escapeHtml(patient.consultation_status ? patient.consultation_status.replaceAll('_', ' ') : 'Waiting for doctor consultation')}</span>`;
  }
  if (!patient.ward_name && !patient.bed_name) return '<span class="subtle">No bed</span>';
  return `${escapeHtml(patient.ward_name || '—')}${patient.room_number ? ` / Room ${escapeHtml(patient.room_number)}` : ''} / ${escapeHtml(patient.bed_name || '—')}`;
}

function patientInfoHtml(patient) {
  return `<div class="workflow-detail-card">
    <p><strong>${escapeHtml(patient.name)}</strong> · ${escapeHtml(patient.patient_code)}</p>
    <p>Patient category: ${patient.patient_category === 'VIP' ? '<span class="badge badge-vip">VIP</span>' : '<span class="badge">Normal</span>'}</p>
    <p>Age/DOB: ${patient.date_of_birth ? escapeHtml(String(patient.date_of_birth).slice(0, 10)) : 'Not provided'}
      · Gender: ${escapeHtml(patient.gender || 'Not provided')}
      · Blood group: ${escapeHtml(patient.blood_group ? formatBloodGroup(patient.blood_group) : 'Not provided')}</p>
    <p>Care setting: ${careSettingLabel(patient)} · ${allocationLabel(patient)}</p>
    <p>Responsible nurse: ${escapeHtml(patient.nurse_name || 'Not assigned')}</p>
  </div>`;
}

function appointmentInputValue(value) {
  if (!value) return '';
  try {
    const date = new Date(`${String(value).replace(' ', 'T')}Z`);
    if (isNaN(date.getTime())) return '';
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(date);
    const part = type => parts.find(item => item.type === type)?.value || '00';
    return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}`;
  } catch {
    return '';
  }
}

function currentIstInputValue() {
  return appointmentInputValue(new Date().toISOString());
}

function syncPatientSelectors(patients) {
  const options = `<option value="">Choose patient…</option>${patients.map(patient =>
    `<option value="${patient.id}">${patientLabel(patient)}</option>`).join('')}`;
  ['#consultation-patient', '#consultation-history-patient', '#followup-patient',
    '#blood-test-patient', '#dbr-patient'].forEach(selector => {
    const select = document.querySelector(selector);
    if (!select) return;
    const previous = select.value;
    select.innerHTML = options;
    if (previous && patients.some(patient => String(patient.id) === String(previous))) {
      select.value = previous;
    }
  });
}

async function loadDoctorPatients() {
  const body = document.querySelector('#doctor-patients');
  if (!body) return;
  try {
    const { patients } = await api('/api/doctor/patients');
    assignedPatients = patients || [];
    const statElem = document.querySelector('[data-doctor-stat="patients"]');
    if (statElem) statElem.textContent = assignedPatients.length;
    body.innerHTML = patients.length ? patients.map(patient => `<tr>
      <td><strong>${escapeHtml(patient.name)}</strong><br><small>${escapeHtml(patient.patient_code)}</small></td>
      <td>${patient.patient_category === 'VIP' ? '<span class="badge badge-vip">VIP</span>' : '<span class="badge">Normal</span>'}</td>
      <td>${careSettingLabel(patient)}</td>
      <td>${allocationLabel(patient)}</td>
      <td>${escapeHtml(patient.nurse_name || 'Not assigned')}</td>
      <td><button type="button" class="button-small button-secondary" data-patient-details="${patient.id}">View details</button></td>
    </tr>`).join('') : '<tr><td colspan="6" class="empty">No patients are assigned to you.</td></tr>';
    body.querySelectorAll('[data-patient-details]').forEach(button => {
      button.addEventListener('click', () => openPatientDetails(button.dataset.patientDetails));
    });
    syncPatientSelectors(patients);
    const infoPanel = document.querySelector('#consultation-patient-info');
    const selected = document.querySelector('#consultation-patient')?.value;
    if (infoPanel && selected) renderConsultationPatientInfo(selected);
  } catch (error) {
    if (error.status === 401) return;
    body.innerHTML = `<tr><td colspan="5" class="empty">${escapeHtml(error.message)}</td></tr>`;
  }
}

async function openPatientDetails(patientId) {
  const dialog = document.querySelector('#doctor-patient-dialog');
  const content = document.querySelector('#doctor-patient-dialog-content');
  if (!dialog || !content) return;
  content.innerHTML = '<div class="empty">Loading…</div>';
  dialog.showModal();
  try {
    const { patient } = await api(`/api/doctor/patients/${patientId}`);
    document.querySelector('#doctor-patient-dialog-title').textContent =
      `${patient.name} · ${patient.patient_code}`;
    content.innerHTML = `<div class="workflow-detail-card">
      <p><strong>Patient ID:</strong> ${escapeHtml(patient.patient_code)}</p>
      <p><strong>Date of birth:</strong> ${patient.date_of_birth ? escapeHtml(String(patient.date_of_birth).slice(0, 10)) : 'Not provided'}
         · <strong>Gender:</strong> ${escapeHtml(patient.gender || 'Not provided')}
         · <strong>Blood group:</strong> ${escapeHtml(patient.blood_group ? formatBloodGroup(patient.blood_group) : 'Not provided')}</p>
      <p><strong>Mobile:</strong> ${escapeHtml(patient.mobile_number || 'Not provided')}
         · <strong>Emergency contact:</strong> ${escapeHtml(patient.emergency_contact || 'Not provided')}</p>
      <p><strong>Address:</strong> ${escapeHtml(patient.address || 'Not provided')}</p>
      <p><strong>Care setting:</strong> ${careSettingLabel(patient)} · ${allocationLabel(patient)}</p>
      <p><strong>Assigned doctor:</strong> ${escapeHtml(patient.doctor_name || 'Not assigned')}
         · <strong>Responsible nurse:</strong> ${escapeHtml(patient.nurse_name || 'Not assigned')}</p>
      ${patient.handover_notes ? `<p><strong>Admission handover:</strong> ${escapeHtml(patient.handover_notes)}</p>` : ''}
    </div>`;
  } catch (error) {
    content.innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
  }
}

function renderConsultationPatientInfo(patientId) {
  const panel = document.querySelector('#consultation-patient-info');
  if (!panel) return;
  const patient = assignedPatients.find(item => String(item.id) === String(patientId));
  panel.innerHTML = patient
    ? patientInfoHtml(patient)
    : '<div class="empty">Select a patient to review their basic information.</div>';
}

async function loadDoctorAppointments() {
  const body = document.querySelector('#doctor-appointments');
  if (!body) return;
  try {
    const { appointments } = await api('/api/doctor/appointments');
    const filter = document.querySelector('#doctor-appointment-filter').value;
    const visible = (appointments || []).filter(appointment => {
      if (filter === 'VIP' || filter === 'NORMAL') return appointment.patient_category === filter;
      if (filter === 'PENDING') return appointment.status === 'PENDING';
      if (filter === 'CONFIRMED') return ['SCHEDULED', 'RESCHEDULED'].includes(appointment.status);
      return true;
    });
    if (!visible.length) {
      body.innerHTML = '<tr><td colspan="8" class="empty">No appointments match this filter.</td></tr>';
      return;
    }
    body.innerHTML = visible.map(appointment => `<tr>
      <td>${escapeHtml(appointment.patient_name)}<br><small>${escapeHtml(appointment.patient_code)}</small></td>
      <td>${appointment.patient_category === 'VIP' ? '<span class="badge badge-vip">VIP</span>' : '<span class="badge">Normal</span>'}</td>
      <td>${HospitalApp.formatDateTimeIST(appointment.appointment_at)}</td>
      <td>${escapeHtml(appointment.doctor_name)}</td>
      <td>${escapeHtml(appointment.status.replaceAll('_', ' '))}<br><small>${escapeHtml(appointment.instructions || '—')}</small></td>
      <td><span class="badge ${appointment.priority_level === 'HIGH' ? 'badge-vip' : ''}">${appointment.priority_level === 'HIGH' ? 'High' : 'Standard'}</span></td>
      <td>${escapeHtml(appointment.reminder_status || '—')}<br><small>Email: ${escapeHtml(appointment.reminder_email_status || '—')}</small>${appointment.reminder_error ? `<br><small>${escapeHtml(appointment.reminder_error)}</small>` : ''}</td>
      <td>${['SCHEDULED', 'RESCHEDULED'].includes(appointment.status) ? `<form class="appointment-reschedule" data-appointment="${appointment.id}">
        <input name="appointmentAt" type="datetime-local" required value="${appointmentInputValue(appointment.appointment_at)}" aria-label="Reschedule time in IST">
        <input name="instructions" maxlength="1000" value="${escapeHtml(appointment.instructions || '')}" aria-label="Appointment instructions">
        <button class="button-small" type="submit">Reschedule</button>
        <button class="button-small button-secondary" type="button" data-cancel-appointment="${appointment.id}">Cancel</button>
      </form>` : '—'}</td>
    </tr>`).join('');
    body.querySelectorAll('.appointment-reschedule').forEach(form => {
      form.addEventListener('submit', async event => {
        event.preventDefault();
        const button = form.querySelector('button[type="submit"]');
        button.disabled = true;
        const fields = new FormData(form);
        try {
          await api(`/api/doctor/appointments/${form.dataset.appointment}`, {
            method: 'PATCH',
            body: JSON.stringify({
              appointmentAt: fields.get('appointmentAt'),
              instructions: fields.get('instructions')
            })
          });
          await loadDoctorAppointments();
        } catch (error) {
          setMessage(document.querySelector('#page-message'), error.message, 'error');
          button.disabled = false;
        }
      });
    });
    body.querySelectorAll('[data-cancel-appointment]').forEach(button => {
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          await api(`/api/doctor/appointments/${button.dataset.cancelAppointment}/cancel`, { method: 'POST' });
          await loadDoctorAppointments();
        } catch (error) {
          setMessage(document.querySelector('#page-message'), error.message, 'error');
          button.disabled = false;
        }
      });
    });
  } catch (error) {
    if (error.status === 401) return;
    body.innerHTML = `<tr><td colspan="8" class="empty">${escapeHtml(error.message || 'Failed to load follow-up appointments.')}</td></tr>`;
  }
}

document.querySelector('#doctor-appointment-filter')
  .addEventListener('change', loadDoctorAppointments);

async function loadDoctorConsultations(patientId) {
  const container = document.querySelector('#consultation-history');
  if (!container) return;
  if (!patientId) {
    container.innerHTML = '<div class="empty">Select a patient to view your authorized consultation history.</div>';
    return;
  }
  try {
    const { consultations } = await api(`/api/doctor/patients/${patientId}/consultations`);
    container.innerHTML = consultations.length ? consultations.map(item => `
      <article class="workflow-detail-card"><strong>${HospitalApp.formatDateTimeIST(item.consultation_at || item.created_at)} · ${escapeHtml(item.doctor_name)}</strong>
        ${item.symptoms ? `<p><b>Symptoms:</b> ${escapeHtml(item.symptoms)}</p>` : ''}
        ${item.observations ? `<p><b>Observations:</b> ${escapeHtml(item.observations)}</p>` : ''}
        ${item.clinical_findings ? `<p><b>Clinical findings:</b> ${escapeHtml(item.clinical_findings)}</p>` : ''}
        ${item.diagnosis ? `<p><b>Diagnosis:</b> ${escapeHtml(item.diagnosis)}</p>` : ''}
        ${item.treatment_instructions ? `<p><b>Treatment / advice:</b> ${escapeHtml(item.treatment_instructions)}</p>` : ''}
        ${item.prescribed_medication ? `<p><b>Prescribed medication:</b> ${escapeHtml(item.prescribed_medication)}</p>` : ''}
        <p><b>Notes:</b> ${escapeHtml(item.notes)}</p>
      </article>`).join('') : '<div class="empty">No consultations recorded for this patient.</div>';
  } catch (error) {
    if (error.status === 401) return;
    container.innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
  }
}

function setupConsultationHandlers() {
  const form = document.querySelector('#consultation-form');
  if (form && !form.dataset.initialized) {
    form.dataset.initialized = 'true';
    const atInput = document.querySelector('#consultation-at');
    if (atInput && !atInput.value) atInput.value = currentIstInputValue();
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const fields = new FormData(form);
      const patientId = fields.get('patientId');
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        const response = await api(`/api/doctor/patients/${patientId}/consultations`, {
          method: 'POST',
          body: JSON.stringify({
            notes: fields.get('notes'),
            consultationAt: fields.get('consultationAt'),
            symptoms: fields.get('symptoms'),
            observations: fields.get('observations'),
            clinicalFindings: fields.get('clinicalFindings'),
            diagnosis: fields.get('diagnosis'),
            treatmentInstructions: fields.get('treatmentInstructions'),
            prescribedMedication: fields.get('prescribedMedication'),
            idempotencyKey: submissionKey(form)
          })
        });
        clearSubmissionKey(form);
        form.reset();
        document.querySelector('#consultation-at').value = currentIstInputValue();
        renderConsultationPatientInfo(document.querySelector('#consultation-patient')?.value);
        setMessage(document.querySelector('#consultation-message'),
          response.duplicate ? 'Consultation was already saved.' : 'Consultation saved and linked to this patient.',
          'success');
        await loadDoctorConsultations(patientId);
      } catch (error) {
        setMessage(document.querySelector('#consultation-message'), error.message, 'error');
      } finally {
        button.disabled = false;
      }
    });
  }

  const consultationPatient = document.querySelector('#consultation-patient');
  if (consultationPatient && !consultationPatient.dataset.initialized) {
    consultationPatient.dataset.initialized = 'true';
    consultationPatient.addEventListener('change', event => {
      clearSubmissionKey(form);
      renderConsultationPatientInfo(event.currentTarget.value);
      loadDoctorConsultations(event.currentTarget.value).catch(error =>
        setMessage(document.querySelector('#page-message'), error.message, 'error'));
    });
  }

  const historySelect = document.querySelector('#consultation-history-patient');
  if (historySelect && !historySelect.dataset.initialized) {
    historySelect.dataset.initialized = 'true';
    historySelect.addEventListener('change', event => {
      loadDoctorConsultations(event.currentTarget.value).catch(error =>
        setMessage(document.querySelector('#page-message'), error.message, 'error'));
    });
  }
}

async function loadDoctorTests() {
  const body = document.querySelector('#doctor-tests');
  if (!body) return;
  try {
    const { tests } = await api('/api/doctor/blood-tests');
    const testsStat = document.querySelector('[data-doctor-stat="tests"]');
    if (testsStat) {
      testsStat.textContent = tests.filter(test => test.status === 'RESULT_AVAILABLE').length;
    }
    body.innerHTML = tests.length ? tests.map(test => `<tr>
      <td>${escapeHtml(test.patient_name)}<br><small>${escapeHtml(test.patient_code)}</small></td>
      <td>${escapeHtml(test.test_name)}</td>
      <td>${escapeHtml(test.status.replaceAll('_', ' '))}</td>
      <td>${escapeHtml(test.result_text || '—')}</td>
    </tr>`).join('') : '<tr><td colspan="4" class="empty">No blood tests requested.</td></tr>';
  } catch (error) {
    if (error.status === 401) return;
    body.innerHTML = `<tr><td colspan="4" class="empty">${escapeHtml(error.message)}</td></tr>`;
  }
}

let doctorBloodRequests = [];
let pendingReviewRequestId = null;

function bloodBadge(status) {
  const s = String(status || '').toUpperCase();
  let badgeClass = 'badge-PENDING';
  if (['COMPLETED', 'RESULT_READY', 'AVAILABLE', 'COMPATIBLE', 'REVIEWED_BY_DOCTOR'].includes(s)) badgeClass = 'badge-PROCESSED';
  else if (['REJECTED', 'DISCARDED', 'EXPIRED', 'INCOMPATIBLE'].includes(s)) badgeClass = 'badge-FAILED';
  else if (['TESTING_IN_PROGRESS', 'IN_TRANSIT', 'COLLECTION_IN_PROGRESS', 'RESERVED'].includes(s)) badgeClass = 'badge-PROCESSING';
  else if (['URGENT', 'STAT', 'CRITICAL'].includes(s)) badgeClass = 'badge-FAILED';
  return `<span class="badge ${badgeClass}">${escapeHtml(String(status).replaceAll('_', ' '))}</span>`;
}

async function loadDoctorBloodRequests() {
  const body = document.querySelector('#doctor-blood-requests-body');
  if (!body) return;

  try {
    const { requests } = await api('/api/doctor/blood-requests');
    doctorBloodRequests = requests || [];

    if (!doctorBloodRequests.length) {
      body.innerHTML = '<tr><td colspan="10" class="empty">No blood requests created yet.</td></tr>';
      return;
    }

    body.innerHTML = doctorBloodRequests.map(req => {
      const isUrgent = ['URGENT', 'STAT'].includes(req.urgency);
      const hasResult = ['RESULT_READY', 'REVIEWED_BY_DOCTOR', 'COMPLETED'].includes(req.status);
      const needsReview = req.status === 'RESULT_READY';
      const canCancel = !['RESULT_READY', 'REVIEWED_BY_DOCTOR', 'COMPLETED', 'CANCELLED'].includes(req.status);

      return `<tr>
        <td><strong>${escapeHtml(req.request_code)}</strong><br><small>#${req.id}</small></td>
        <td><strong>${escapeHtml(req.patient_name)}</strong><br><small>${escapeHtml(req.patient_code)}</small></td>
        <td>${escapeHtml(formatBloodGroup(req.blood_group))}<br><small>${escapeHtml(String(req.component_type).replaceAll('_', ' '))}</small></td>
        <td>${req.quantity} ${escapeHtml(req.unit_of_measure)}</td>
        <td><span class="badge ${isUrgent ? 'badge-FAILED' : 'badge-PROCESSING'}">${escapeHtml(req.urgency)}</span></td>
        <td>${bloodBadge(req.status)}</td>
        <td>${req.sample_barcode ? `<code>${escapeHtml(req.sample_barcode)}</code>` : '<span class="subtle">—</span>'}</td>
        <td>${hasResult ? `<strong>${escapeHtml(formatBloodGroup(req.blood_group_confirmed || req.blood_group))}</strong> (${escapeHtml(req.crossmatch_result || '—')})` : (req.rejection_reason ? `<span style="color: var(--danger);"><small>Rejected: ${escapeHtml(req.rejection_reason)}</small></span>` : '<span class="subtle">Pending</span>')}</td>
        <td>${HospitalApp.formatDateTimeIST(req.created_at)}</td>
        <td>
          ${needsReview ? `<button class="button-small" data-review-request="${req.id}" style="background: var(--teal);">Review Result</button>` : ''}
          ${hasResult && !needsReview ? `<button class="button-small button-secondary" data-review-request="${req.id}">View Result</button>` : ''}
          ${canCancel ? `<button class="button-small button-secondary" data-cancel-request="${req.id}" style="color: var(--danger);">Cancel</button>` : ''}
          ${!hasResult && !canCancel ? '<span class="subtle">—</span>' : ''}
        </td>
      </tr>`;
    }).join('');

    body.querySelectorAll('[data-review-request]').forEach(btn => {
      btn.addEventListener('click', () => openDoctorReviewDialog(btn.dataset.reviewRequest));
    });
    body.querySelectorAll('[data-cancel-request]').forEach(btn => {
      btn.addEventListener('click', () => cancelDoctorBloodRequest(btn.dataset.cancelRequest));
    });
  } catch (error) {
    if (error.status === 401) return;
    body.innerHTML = `<tr><td colspan="10" class="empty">${escapeHtml(error.message)}</td></tr>`;
  }
}

async function cancelDoctorBloodRequest(requestId) {
  const req = doctorBloodRequests.find(r => String(r.id) === String(requestId));
  if (!req) return;
  const reason = window.prompt(`Cancel blood request ${req.request_code}? Reserved units will be released back to inventory.\n\nOptional reason:`, '');
  if (reason === null) return;

  try {
    await api(`/api/doctor/blood-requests/${requestId}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason: reason.trim() })
    });
    setMessage(document.querySelector('#doctor-blood-message'), `Request ${req.request_code} cancelled.`, 'success');
    await loadDoctorBloodRequests();
  } catch (error) {
    setMessage(document.querySelector('#doctor-blood-message'), error.message, 'error');
  }
}

function openDoctorReviewDialog(requestId) {
  const req = doctorBloodRequests.find(r => String(r.id) === String(requestId));
  if (!req) return;
  pendingReviewRequestId = req.id;

  const title = document.querySelector('#doctor-review-title');
  const content = document.querySelector('#doctor-review-content');
  const btnConfirm = document.querySelector('#btn-confirm-review');
  setMessage(document.querySelector('#doctor-review-message'), '');

  title.textContent = `Blood Test & Compatibility Report · ${req.request_code}`;
  content.innerHTML = `
    <div class="workflow-detail-card">
      <p><strong>Patient:</strong> ${escapeHtml(req.patient_name)} (${escapeHtml(req.patient_code)})</p>
      <p><strong>Requested Product:</strong> ${escapeHtml(formatBloodGroup(req.blood_group))} · ${escapeHtml(String(req.component_type).replaceAll('_', ' '))} (${req.quantity} ${escapeHtml(req.unit_of_measure)})</p>
      <p><strong>Verified Blood Group:</strong> <strong style="font-size: 1.1rem; color: var(--navy);">${escapeHtml(formatBloodGroup(req.blood_group_confirmed || req.blood_group))}</strong> (Rh: ${escapeHtml(req.rh_factor_confirmed || '—')})</p>
      <p><strong>Crossmatch &amp; Compatibility:</strong> ${bloodBadge(req.crossmatch_result || 'NOT_APPLICABLE')}</p>
      <p><strong>Antibody Screen:</strong> ${escapeHtml(req.antibody_screen || '—')}</p>
      ${req.test_observations ? `<p><strong>Laboratory Observations:</strong> ${escapeHtml(req.test_observations)}</p>` : ''}
      <p><small>Published At: ${HospitalApp.formatDateTimeIST(req.published_at)} by ${escapeHtml(req.tester_name || 'Blood Bank Staff')}</small></p>
      ${req.doctor_reviewed_at ? `<p style="color: var(--teal-dark);"><strong>Review Status:</strong> Reviewed and acknowledged at ${HospitalApp.formatDateTimeIST(req.doctor_reviewed_at)}</p>` : ''}
    </div>
  `;

  if (req.status === 'RESULT_READY') {
    btnConfirm.style.display = 'inline-block';
    btnConfirm.textContent = 'Acknowledge & Complete Review';
  } else {
    btnConfirm.style.display = 'none';
  }

  document.querySelector('#doctor-review-dialog').showModal();
}

async function loadDoctorBloodAvailability() {
  const body = document.querySelector('#doctor-blood-availability-body');
  if (!body) return;

  try {
    const { stockByGroup } = await api('/api/doctor/blood-inventory/availability');
    const rows = stockByGroup || [];
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="5" class="empty">No blood availability data reported.</td></tr>';
      return;
    }

    body.innerHTML = rows.map(row => {
      const available = Number(row.available) || 0;
      const isLow = available < 3;
      return `<tr>
        <td><strong>${escapeHtml(formatBloodGroup(row.blood_group))}</strong></td>
        <td>${escapeHtml(String(row.component_type).replaceAll('_', ' '))}</td>
        <td><strong>${available}</strong></td>
        <td>${Number(row.reserved) || 0}</td>
        <td>${isLow ? '<span class="badge badge-FAILED">Low Stock</span>' : '<span class="badge badge-PROCESSED">Adequate</span>'}</td>
      </tr>`;
    }).join('');
  } catch (err) {
    if (err.status === 401) return;
    body.innerHTML = `<tr><td colspan="5" class="empty">${escapeHtml(err.message)}</td></tr>`;
  }
}

// Setup Doctor Blood Request Dialog and Review Handlers
document.addEventListener('DOMContentLoaded', () => {
  setupConsultationHandlers();

  const followupForm = document.querySelector('#followup-form');
  if (followupForm) {
    clearKeyOnPatientChange(followupForm);
    const atInput = followupForm.querySelector('#followup-at');
    if (atInput && !atInput.value) atInput.value = currentIstInputValue();
    followupForm.addEventListener('submit', async event => {
      event.preventDefault();
      const fields = new FormData(followupForm);
      const patientId = fields.get('patientId');
      const button = followupForm.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        const response = await api(`/api/doctor/patients/${patientId}/appointments`, {
          method: 'POST',
          body: JSON.stringify({
            appointmentAt: fields.get('appointmentAt'),
            instructions: fields.get('instructions'),
            idempotencyKey: submissionKey(followupForm)
          })
        });
        clearSubmissionKey(followupForm);
        followupForm.reset();
        if (atInput) atInput.value = currentIstInputValue();
        setMessage(document.querySelector('#followup-message'),
          response.duplicate
            ? 'That appointment was already scheduled.'
            : 'Follow-up scheduled. A 24-hour reminder is now queued.',
          'success');
        await loadDoctorAppointments();
      } catch (error) {
        setMessage(document.querySelector('#followup-message'), error.message, 'error');
      } finally {
        button.disabled = false;
      }
    });
  }

  const testForm = document.querySelector('#blood-test-request-form');
  if (testForm) {
    clearKeyOnPatientChange(testForm);
    testForm.addEventListener('submit', async event => {
      event.preventDefault();
      const fields = new FormData(testForm);
      const patientId = fields.get('patientId');
      const button = testForm.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        const response = await api(`/api/doctor/patients/${patientId}/blood-tests`, {
          method: 'POST',
          body: JSON.stringify({
            testName: fields.get('testName'),
            idempotencyKey: submissionKey(testForm)
          })
        });
        clearSubmissionKey(testForm);
        testForm.reset();
        setMessage(document.querySelector('#blood-test-message'),
          response.duplicate
            ? 'That test request was already recorded.'
            : response.assignedNurseName
              ? `Test requested and routed to ${response.assignedNurseName}.`
              : 'Test requested. It will appear for the responsible nurse once one is assigned.',
          'success');
        await loadDoctorTests();
      } catch (error) {
        setMessage(document.querySelector('#blood-test-message'), error.message, 'error');
      } finally {
        button.disabled = false;
      }
    });
  }

  const btnCreate = document.querySelector('#btn-create-blood-request');
  const dialogCreate = document.querySelector('#doctor-blood-request-dialog');
  const formCreate = document.querySelector('#doctor-blood-request-form');

  if (btnCreate && dialogCreate) {
    btnCreate.addEventListener('click', () => {
      formCreate.reset();
      clearSubmissionKey(formCreate);
      setMessage(document.querySelector('#dbr-message'), '');
      dialogCreate.showModal();
    });
  }

  if (formCreate) {
    clearKeyOnPatientChange(formCreate);
    formCreate.addEventListener('submit', async (e) => {
      e.preventDefault();
      const patientId = formCreate.patientId.value;
      const msg = document.querySelector('#dbr-message');
      const submitBtn = formCreate.querySelector('button[type="submit"]');
      submitBtn.disabled = true;

      try {
        await api(`/api/doctor/patients/${patientId}/blood-requests`, {
          method: 'POST',
          body: JSON.stringify({
            bloodGroup: formCreate.bloodGroup.value,
            componentType: formCreate.componentType.value,
            quantity: Number(formCreate.quantity.value),
            urgency: formCreate.urgency.value,
            reason: formCreate.reasonForRequest.value.trim(),
            idempotencyKey: submissionKey(formCreate)
          })
        });
        clearSubmissionKey(formCreate);
        dialogCreate.close();
        await loadDoctorBloodRequests();
      } catch (err) {
        setMessage(msg, err.message, 'error');
      } finally {
        submitBtn.disabled = false;
      }
    });
  }

  const btnConfirmReview = document.querySelector('#btn-confirm-review');
  if (btnConfirmReview) {
    btnConfirmReview.addEventListener('click', async () => {
      if (!pendingReviewRequestId) return;
      btnConfirmReview.disabled = true;
      const msg = document.querySelector('#doctor-review-message');
      try {
        await api(`/api/doctor/blood-requests/${pendingReviewRequestId}/review`, {
          method: 'POST',
          body: JSON.stringify({ notes: 'Acknowledged and reviewed by physician.' })
        });
        document.querySelector('#doctor-review-dialog').close();
        await loadDoctorBloodRequests();
      } catch (err) {
        setMessage(msg, err.message, 'error');
      } finally {
        btnConfirmReview.disabled = false;
      }
    });
  }
});

setupConsultationHandlers();

HospitalRoleDashboard.start({
  role: 'DOCTOR',
  endpoint: '/api/doctor',
  loadResources: false,
  onUpdate: () => Promise.all([
    loadDoctorPatients(),
    loadDoctorTests(),
    loadDoctorAppointments(),
    loadDoctorBloodRequests(),
    loadDoctorBloodAvailability()
  ])
});