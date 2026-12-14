const { api, escapeHtml, renderHeader, setMessage, formatDateTimeIST, formatBloodGroup } = HospitalApp;
const appointmentForm = document.querySelector('#appointment-form');
let liveConnection;
let patientRefreshTimer = null;
let patientRefreshLastAt = 0;
const PATIENT_REFRESH_MIN_INTERVAL_MS = 1000;

// Live updates for one event arrive as several messages; throttle the reload so
// the patient portal does not refetch every endpoint for each message.
function schedulePatientRefresh() {
  if (patientRefreshTimer) return;
  const wait = Math.max(0, patientRefreshLastAt + PATIENT_REFRESH_MIN_INTERVAL_MS - Date.now());
  if (wait === 0) {
    patientRefreshLastAt = Date.now();
    refreshPatientDashboard().catch(error => {
      setMessage(document.querySelector('#page-message'), error.message, 'error');
    });
    return;
  }
  patientRefreshTimer = setTimeout(() => {
    patientRefreshTimer = null;
    patientRefreshLastAt = Date.now();
    refreshPatientDashboard().catch(error => {
      setMessage(document.querySelector('#page-message'), error.message, 'error');
    });
  }, wait);
}

async function loadPatientPage() {
  try {
    const { user } = await api('/api/auth/patient/me');
    renderHeader(user, true);
    document.querySelector('#patient-greeting').textContent = user.name;
    document.querySelector('#patient-code').textContent = user.patientCode;
    document.querySelector('#patient-profile-info').innerHTML = [
      ['Name', user.name],
      ['Patient ID', user.patientCode]
    ].map(([label, value]) =>
      `<div class="workflow-detail"><strong>${label}</strong><span>${escapeHtml(value)}</span></div>`
    ).join('');
    await refreshPatientDashboard();
    if (!liveConnection) {
      liveConnection = HospitalApp.connectLiveUpdates(true, schedulePatientRefresh, { skipInitialRefresh: true });
    }
  } catch (error) {
    setMessage(document.querySelector('#page-message'), error.message, 'error');
  }
}

async function refreshPatientDashboard() {
  const [{ events }, { patient, tests }, { notifications }, { profile }, { appointments }] = await Promise.all([
    api('/api/patient/events'),
    api('/api/patient/workflow'),
    api('/api/patient/notifications'),
    api('/api/patient/profile'),
    api('/api/patient/appointments')
  ]);
  document.querySelector('#patient-profile-info').innerHTML = [
    ['Name', profile.name],
    ['Patient ID', profile.patient_code],
    ['Email', profile.email || 'Not provided'],
    ['Mobile', profile.mobile_number || 'Not provided'],
    ['Date of birth', profile.date_of_birth ? String(profile.date_of_birth).slice(0, 10) : 'Not provided'],
    ['Gender', profile.gender || 'Not provided'],
    ['Blood group', profile.blood_group ? formatBloodGroup(profile.blood_group) : 'Not provided'],
    ['Emergency contact', profile.emergency_contact || 'Not provided'],
    ['Address', profile.address || 'Not provided']
  ].map(([label, value]) =>
    `<div class="workflow-detail"><strong>${label}</strong><span>${escapeHtml(value)}</span></div>`
  ).join('');
  const body = document.querySelector('#patient-events');
  body.innerHTML = events.length ? events.map(event => `<tr data-event-type="${escapeHtml(event.event_type)}">
    <td>${escapeHtml(event.event_type.replaceAll('_', ' '))}</td>
    <td>${escapeHtml(event.summary)}</td>
    <td><span class="badge badge-${escapeHtml(event.status)}">${escapeHtml(event.status.replaceAll('_', ' '))}</span></td>
    <td>${formatDateTimeIST(event.created_at)}</td>
  </tr>`).join('') : '<tr><td colspan="4" class="empty">No appointment requests yet.</td></tr>';

  document.querySelector('#patient-workflow').innerHTML = [
    ['Doctor', patient.doctor_name || 'Not assigned'],
    ['Ward', patient.ward_name || 'Not assigned'],
    ['Bed', patient.bed_name || 'Not assigned']
  ].map(([label, value]) =>
    `<div class="workflow-detail"><strong>${label}</strong><span>${escapeHtml(value)}</span></div>`
  ).join('');

  const testsBody = document.querySelector('#patient-tests');
  testsBody.innerHTML = tests.length ? tests.map(test => `<tr>
    <td>${escapeHtml(test.test_name)}</td>
    <td>${escapeHtml(test.status.replaceAll('_', ' '))}</td>
    <td>${escapeHtml(test.result_text || 'Not available')}</td>
    <td>${formatDateTimeIST(test.updated_at)}</td>
  </tr>`).join('') : '<tr><td colspan="4" class="empty">No tests requested.</td></tr>';
  renderPatientNotifications(notifications);
  const appointmentBody = document.querySelector('#patient-appointments');
  appointmentBody.innerHTML = appointments.length ? appointments.map(appointment => `<tr>
    <td>${formatDateTimeIST(appointment.appointment_at)}</td>
    <td>${escapeHtml(appointment.doctor_name)}<br><small>${escapeHtml(appointment.hospital_name)}</small></td>
    <td>${escapeHtml(appointment.status.replaceAll('_', ' '))}</td>
    <td>${escapeHtml(appointment.instructions || '—')}</td>
    <td>${escapeHtml(appointment.reminder_status || '—')}${appointment.reminder_email_status ? `<br><small>Email: ${escapeHtml(appointment.reminder_email_status)}</small>` : ''}</td>
  </tr>`).join('') : '<tr><td colspan="5" class="empty">No upcoming appointments.</td></tr>';
  const preview = document.querySelector('#patient-notification-preview');
  preview.innerHTML = notifications.length
    ? `<strong>Recent updates</strong>${notifications.slice(0, 2).map(item => `
        <p><span>${escapeHtml(item.title)}</span><small>${formatDateTimeIST(item.created_at)}</small></p>`
      ).join('')}`
    : '<strong>Recent updates</strong><p class="subtle">No notifications right now.</p>';
}

function renderPatientNotifications(notifications) {
  const container = document.querySelector('#patient-notifications');
  container.innerHTML = notifications.length ? notifications.slice(0, 8).map(item =>
    `<article class="notification${item.is_read ? '' : ' unread'}">
      <div><strong>${escapeHtml(item.title)}</strong><p>${escapeHtml(item.message)}</p><small>${formatDateTimeIST(item.created_at)}</small></div>
      ${item.is_read ? '' : `<button class="button-small button-secondary" data-read-patient="${item.id}">Mark read</button>`}
    </article>`
  ).join('') : '<div class="empty">You are up to date.</div>';
  container.querySelectorAll('[data-read-patient]').forEach(button => {
    button.addEventListener('click', async () => {
      try {
        await api(`/api/patient/notifications/${button.dataset.readPatient}/read`, { method: 'PATCH' });
        await refreshPatientDashboard();
      } catch (error) {
        setMessage(document.querySelector('#page-message'), error.message, 'error');
      }
    });
  });
}

appointmentForm.addEventListener('submit', async event => {
  event.preventDefault();
  const message = document.querySelector('#appointment-message');
  const submit = appointmentForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    await api('/api/patient/appointments', {
      method: 'POST',
      body: JSON.stringify({ summary: new FormData(appointmentForm).get('summary') })
    });
    appointmentForm.reset();
    setMessage(message, 'Appointment request sent to the reception team.', 'success');
    await refreshPatientDashboard();
  } catch (error) {
    setMessage(message, error.message, 'error');
  } finally {
    submit.disabled = false;
  }
});

loadPatientPage();
