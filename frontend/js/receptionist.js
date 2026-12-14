const { api, escapeHtml, setMessage, formatDateTimeIST } = HospitalApp;
const registrationForm = document.querySelector('#patient-register-form');
const patientPageSize = 20;
const credentialStatusLabels = {
  NOT_SENT: 'not queued', PENDING: 'sending', SENT: 'sent', FAILED: 'failed'
};
let patientPage = 1;
let patientRecords = new Map();
let patientCache = [];
let registrationInFlight = false;
let allocationOptions = { doctors: [], wards: [], rooms: [], beds: [] };

function careSettingHtml(patient) {
  if (patient.care_type === 'OUTPATIENT') {
    const status = patient.consultation_status ? patient.consultation_status.replaceAll('_', ' ') : 'Waiting for doctor consultation';
    return `Outpatient${patient.consultation_room ? ` · Room ${escapeHtml(patient.consultation_room)}` : ''}<br><small>${escapeHtml(status)}</small>`;
  }
  if (patient.care_type === 'INPATIENT' || patient.ward_name || patient.bed_name) {
    return `Inpatient<br><small>${escapeHtml(patient.ward_name || '—')}${patient.room_number ? ` / Room ${escapeHtml(patient.room_number)}` : ''} / ${escapeHtml(patient.bed_name || '—')}</small>${patient.nurse_name
      ? `<br><small>Nurse: ${escapeHtml(patient.nurse_name)}</small>`
      : '<br><small style="color: var(--danger);">No nurse assigned to this bed location.</small>'}`;
  }
  return '<span class="subtle">Not allocated</span>';
}

function credentialStatus(patient) {
  const status = patient.temporary_password_email_status;
  if (!status) return '';
  return `Credentials email: ${credentialStatusLabels[status] || status}`;
}

function patientCategoryBadge(category) {
  return category === 'VIP'
    ? '<span class="badge badge-vip">VIP</span>'
    : '<span class="badge">Normal</span>';
}

async function loadReceptionOverview() {
  const { overview } = await api('/api/receptionist/overview');
  document.querySelector('[data-reception-stat="total"]').textContent = overview.counts.total_patients;
  document.querySelector('[data-reception-stat="today"]').textContent = overview.counts.registrations_today;
  document.querySelector('[data-reception-stat="emergencies"]').textContent = overview.counts.active_emergencies;
}

async function loadEmergencyPatients() {
  const { patients } = await api('/api/receptionist/emergency-patients');
  const body = document.querySelector('#reception-emergency-body');
  body.innerHTML = patients.length ? patients.map(patient => `<tr>
    <td>${escapeHtml(patient.name)}<br><small>${escapeHtml(patient.patient_code)}</small><br><small>Registered: ${formatDateTimeIST(patient.created_at)}</small></td>
    <td><span class="badge badge-${escapeHtml(patient.priority)}">${escapeHtml(patient.priority)}</span></td>
    <td><span class="badge badge-${escapeHtml(patient.status)}">${escapeHtml(patient.status.replaceAll('_', ' '))}</span></td>
    <td>${formatDateTimeIST(patient.created_at)}</td>
  </tr>`).join('') : '<tr><td colspan="4" class="empty">No active emergency registrations.</td></tr>';
}

async function loadPatients() {
  const [{ patients }, { doctors }] = await Promise.all([
    api('/api/receptionist/patients'),
    api('/api/receptionist/doctors')
  ]);
  const body = document.querySelector('#patients-body');
  patientRecords = new Map(patients.map(patient => [String(patient.id), patient]));
  patientCache = patients;
  body.innerHTML = patients.length ? patients.map(patient => `<tr data-search="${escapeHtml([
    patient.name, patient.patient_code, patient.email || '', patient.mobile_number || '',
    patient.patient_category || 'NORMAL'
  ].join(' ').toLocaleLowerCase())}">
    <td>${escapeHtml(patient.name)}<br><small>${escapeHtml(patient.patient_code)}</small></td>
    <td>${patientCategoryBadge(patient.patient_category)}<br>
      <select aria-label="Patient category for ${escapeHtml(patient.name)}" data-category="${patient.id}">
        <option value="NORMAL" ${patient.patient_category !== 'VIP' ? 'selected' : ''}>Normal</option>
        <option value="VIP" ${patient.patient_category === 'VIP' ? 'selected' : ''}>VIP</option>
      </select><button class="button-small button-secondary" data-save-category="${patient.id}">Update</button></td>
    <td>${escapeHtml(patient.mobile_number || 'No mobile')}<br><small>${escapeHtml(patient.email || '')}</small><br><small>${escapeHtml(credentialStatus(patient))}</small></td>
    <td>${careSettingHtml(patient)}</td>
    <td><select aria-label="Doctor for ${escapeHtml(patient.name)}" data-doctor="${patient.id}">
      <option value="">Unassigned</option>
      ${doctors.map(doctor => `<option value="${doctor.id}" ${Number(patient.assigned_doctor_id) === Number(doctor.id) ? 'selected' : ''}>${escapeHtml(doctor.name)}</option>`).join('')}
    </select><button class="button-small" data-save-doctor="${patient.id}">Save doctor</button></td>
    <td><button class="button-small button-secondary" data-edit-patient="${patient.id}">Edit record</button></td>
  </tr>`).join('') : '<tr><td colspan="6" class="empty">No patients registered.</td></tr>';

  body.querySelectorAll('[data-save-category]').forEach(button => {
    button.addEventListener('click', async () => {
      const patientId = button.dataset.saveCategory;
      const patientCategory = body.querySelector(`[data-category="${patientId}"]`).value;
      button.disabled = true;
      try {
        await api(`/api/receptionist/patients/${patientId}/category`, {
          method: 'PATCH', body: JSON.stringify({ patientCategory })
        });
        await loadPatients();
        setMessage(document.querySelector('#page-message'), 'Patient category saved and audited.', 'success');
      } catch (error) {
        setMessage(document.querySelector('#page-message'), error.message, 'error');
      } finally {
        button.disabled = false;
      }
    });
  });

  body.querySelectorAll('[data-save-doctor]').forEach(button => {
    button.addEventListener('click', async () => {
      const patientId = button.dataset.saveDoctor;
      const doctorId = body.querySelector(`[data-doctor="${patientId}"]`).value;
      const changes = { doctorId: doctorId ? Number(doctorId) : '' };
      button.disabled = true;
      try {
        await api(`/api/receptionist/patients/${patientId}/assignments`, {
          method: 'PATCH',
          body: JSON.stringify(changes)
        });
        setMessage(document.querySelector('#page-message'), 'Doctor assignment saved.', 'success');
      } catch (error) {
        setMessage(document.querySelector('#page-message'), error.message, 'error');
      } finally {
        button.disabled = false;
      }
    });
  });
  body.querySelectorAll('[data-edit-patient]').forEach(button => {
    button.addEventListener('click', () => openPatientEditor(patientRecords.get(button.dataset.editPatient)));
  });
  populateAllocationPatients();
  populateTransferPatients();
  populateAppointmentScheduleOptions();
  filterPatients();
  return patients;
}

function openPatientEditor(patient) {
  if (!patient) return;
  const form = document.querySelector('#patient-edit-form');
  for (const [name, value] of Object.entries({
    id: patient.id, name: patient.name, email: patient.email || '',
    mobileNumber: patient.mobile_number || '', address: patient.address || '',
    dateOfBirth: patient.date_of_birth ? String(patient.date_of_birth).slice(0, 10) : '',
    gender: patient.gender || '', bloodGroup: patient.blood_group || '',
    emergencyContact: patient.emergency_contact || ''
  })) form.elements[name].value = value;
  setMessage(document.querySelector('#patient-edit-message'), '', '');
  document.querySelector('#patient-edit-dialog').showModal();
}

async function loadReceptionBeds() {
  const { beds } = await api('/api/receptionist/beds');
  const available = beds.filter(bed => bed.status === 'AVAILABLE').length;
  document.querySelector('[data-reception-stat="beds"]').textContent = available;
  const body = document.querySelector('#reception-beds');
  body.innerHTML = beds.length ? beds.map(bed => `<tr>
    <td>${escapeHtml(bed.ward)}${bed.room_number ? ` / Room ${escapeHtml(bed.room_number)}` : ' / <span class="subtle">No room assigned</span>'} / ${escapeHtml(bed.bed_number)}</td>
    <td>${escapeHtml(String(bed.bed_type || '').replaceAll('_', ' '))}</td>
    <td>${escapeHtml(bed.status.replaceAll('_', ' '))}</td>
    <td>${escapeHtml(bed.patient_name || '—')}${bed.patient_code ? `<br><small>${escapeHtml(bed.patient_code)}</small>` : ''}</td>
  </tr>`).join('') : '<tr><td colspan="4" class="empty">No bed records are configured. An Admin must create wards, rooms, and beds in the Admin dashboard.</td></tr>';
}

function populateAllocationPatients() {
  const select = document.querySelector('#allocation-patient');
  if (!select) return;
  const previous = select.value;
  select.innerHTML = `<option value="">Choose patient…</option>${patientCache.map(patient =>
    `<option value="${patient.id}">${escapeHtml(patient.name)} · ${escapeHtml(patient.patient_code)}</option>`).join('')}`;
  if (previous && patientCache.some(patient => String(patient.id) === String(previous))) {
    select.value = previous;
  }
  renderAllocationSummary(select.value);
}

function renderAllocationSummary(patientId) {
  const container = document.querySelector('#allocation-summary');
  if (!container) return;
  const patient = patientCache.find(item => String(item.id) === String(patientId));
  if (!patient) {
    container.innerHTML = '<div class="empty">Select a patient to view their current allocation.</div>';
    return;
  }
  container.innerHTML = `<div class="workflow-detail-card">
    <p><strong>${escapeHtml(patient.name)}</strong> · ${escapeHtml(patient.patient_code)}</p>
    <p><strong>Current care setting:</strong> ${careSettingHtml(patient)}</p>
    <p><strong>Assigned doctor:</strong> ${escapeHtml(patient.doctor_name || 'Not assigned')}</p>
    <p><strong>Responsible nurse:</strong> ${patient.nurse_name
      ? escapeHtml(patient.nurse_name)
      : '<span style="color: var(--danger);">No nurse is assigned to this bed location.</span>'}</p>
  </div>`;
}

function allocationFieldGroups() {
  return {
    outpatient: [...document.querySelectorAll('[data-allocation-outpatient]')],
    inpatient: [...document.querySelectorAll('[data-allocation-inpatient]')]
  };
}

function refreshAllocationMode() {
  const careType = document.querySelector('#allocation-care-type').value;
  const groups = allocationFieldGroups();
  groups.outpatient.forEach(field => { field.hidden = careType !== 'OUTPATIENT'; });
  groups.inpatient.forEach(field => { field.hidden = careType !== 'INPATIENT'; });
  const roomInput = document.querySelector('#allocation-room');
  if (roomInput) roomInput.required = careType === 'OUTPATIENT';
  for (const selector of ['#allocation-ward', '#allocation-room-number', '#allocation-bed']) {
    const select = document.querySelector(selector);
    if (select) select.required = careType === 'INPATIENT';
  }
}

function populateWardOptions() {
  const select = document.querySelector('#allocation-ward');
  if (!select) return;
  const previous = select.value;
  const wards = allocationOptions.wards || [];
  select.innerHTML = `<option value="">Choose ward…</option>${wards.map(ward =>
    `<option value="${ward.id}">${escapeHtml(ward.name)} · ${escapeHtml(ward.ward_type)}</option>`).join('')}`;
  if (previous && wards.some(ward => String(ward.id) === String(previous))) {
    select.value = previous;
  }
  populateRoomOptions();
}

function populateRoomOptions() {
  const wardSelect = document.querySelector('#allocation-ward');
  const select = document.querySelector('#allocation-room-number');
  if (!wardSelect || !select) return;
  const ward = (allocationOptions.wards || []).find(item => String(item.id) === String(wardSelect.value));
  const rooms = ward ? ward.rooms : [];
  const previous = select.value;
  select.innerHTML = `<option value="">Choose room…</option>${rooms.map(room =>
    `<option value="${room.id}">Room ${escapeHtml(room.room_number)} · ${escapeHtml(room.room_type)}</option>`).join('')}`;
  if (previous && rooms.some(room => String(room.id) === String(previous))) {
    select.value = previous;
  }
  populateBedOptions();
}

function populateBedOptions() {
  const roomId = document.querySelector('#allocation-room-number')?.value;
  const select = document.querySelector('#allocation-bed');
  if (!select) return;
  const beds = allocationOptions.beds.filter(bed =>
    String(bed.room_id) === String(roomId) && bed.status === 'AVAILABLE' && !bed.patient_id);
  select.innerHTML = `<option value="">Choose available bed…</option>${beds.map(bed =>
    `<option value="${bed.id}">${escapeHtml(bed.bed_number)} · ${escapeHtml(String(bed.bed_type || '').replaceAll('_', ' '))}</option>`).join('')}`;
}

async function loadAllocationOptions() {
  allocationOptions = await api('/api/receptionist/allocation-options');
  const doctorSelect = document.querySelector('#allocation-doctor');
  if (doctorSelect) {
    doctorSelect.innerHTML = `<option value="">Choose doctor…</option>${allocationOptions.doctors.map(doctor =>
      `<option value="${doctor.id}">${escapeHtml(doctor.name)}</option>`).join('')}`;
  }
  populateWardOptions();
  populateAllocationPatients();
  populateTransferWards();
  populateAppointmentScheduleOptions();
}

function setupAllocationHandlers() {
  const form = document.querySelector('#allocation-form');
  if (!form || form.dataset.initialized) return;
  form.dataset.initialized = 'true';
  document.querySelector('#allocation-care-type').addEventListener('change', refreshAllocationMode);
  document.querySelector('#allocation-ward').addEventListener('change', populateRoomOptions);
  document.querySelector('#allocation-room-number').addEventListener('change', populateBedOptions);
  document.querySelector('#allocation-patient').addEventListener('change', event => {
    renderAllocationSummary(event.currentTarget.value);
    const patient = patientCache.find(item => String(item.id) === String(event.currentTarget.value));
    if (patient && patient.assigned_doctor_id) {
      const doctorSelect = document.querySelector('#allocation-doctor');
      doctorSelect.value = String(patient.assigned_doctor_id);
    }
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = new FormData(form);
    const careType = fields.get('careType');
    const payload = {
      patientId: Number(fields.get('patientId')),
      careType,
      doctorId: Number(fields.get('doctorId')),
      notes: fields.get('notes')
    };
    if (careType === 'OUTPATIENT') {
      payload.consultationRoom = fields.get('consultationRoom');
    } else {
      payload.wardId = Number(fields.get('wardId'));
      payload.roomId = Number(fields.get('roomId'));
      payload.bedId = Number(fields.get('bedId'));
    }
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      const result = await api('/api/receptionist/allocations', {
        method: 'POST', body: JSON.stringify(payload)
      });
      form.reset();
      refreshAllocationMode();
      setMessage(document.querySelector('#allocation-message'),
        result.careType === 'INPATIENT'
          ? `Admission saved: ${result.ward} / Room ${result.roomNumber} / Bed ${result.bedNumber}. ${result.responsibleNurseName ? `Responsible nurse: ${result.responsibleNurseName}.` : 'No nurse is assigned to this room yet.'}`
          : `Outpatient allocated to ${result.doctorName} in room ${result.consultationRoom}. Waiting for doctor consultation.`,
        'success');
      const patients = await loadPatients();
      await Promise.all([
        loadReceptionOverview(), loadReceptionBeds(), loadAllocationOptions(), loadReceptionAppointments()
      ]);
      populateAllocationPatients();
      if (patients.length) renderAllocationSummary(patients[0].id);
    } catch (error) {
      setMessage(document.querySelector('#allocation-message'), error.message, 'error');
    } finally {
      button.disabled = false;
    }
  });
  refreshAllocationMode();
}

let transferHistoryRequest = 0;

function transferCandidates() {
  return patientCache.filter(patient => patient.assignment_id && patient.bed_id);
}

function currentTransferPatient() {
  const select = document.querySelector('#transfer-patient');
  if (!select) return null;
  return patientCache.find(patient => String(patient.id) === String(select.value)) || null;
}

function populateTransferPatients() {
  const select = document.querySelector('#transfer-patient');
  if (!select) return;
  const previous = select.value;
  const candidates = transferCandidates();
  select.innerHTML = `<option value="">Choose inpatient…</option>${candidates.map(patient =>
    `<option value="${patient.id}">${escapeHtml(patient.name)} · ${escapeHtml(patient.patient_code)} · ${escapeHtml(patient.ward_name || 'Unassigned')}${patient.bed_name ? ` / ${escapeHtml(patient.bed_name)}` : ''}</option>`).join('')}`;
  if (previous && candidates.some(patient => String(patient.id) === String(previous))) {
    select.value = previous;
  }
  renderTransferSummary(select.value);
}

function populateTransferWards() {
  const select = document.querySelector('#transfer-ward');
  if (!select) return;
  const previous = select.value;
  const wards = allocationOptions.wards || [];
  select.innerHTML = `<option value="">Choose ward…</option>${wards.map(ward =>
    `<option value="${ward.id}">${escapeHtml(ward.name)} · ${escapeHtml(ward.ward_type)}</option>`).join('')}`;
  if (previous && wards.some(ward => String(ward.id) === String(previous))) {
    select.value = previous;
  }
  populateTransferRooms();
}

function populateTransferRooms() {
  const wardSelect = document.querySelector('#transfer-ward');
  const select = document.querySelector('#transfer-room');
  if (!wardSelect || !select) return;
  const ward = (allocationOptions.wards || []).find(item => String(item.id) === String(wardSelect.value));
  const rooms = ward ? ward.rooms : [];
  const previous = select.value;
  select.innerHTML = `<option value="">Choose room…</option>${rooms.map(room =>
    `<option value="${room.id}">Room ${escapeHtml(room.room_number)} · ${escapeHtml(room.room_type)}</option>`).join('')}`;
  if (previous && rooms.some(room => String(room.id) === String(previous))) {
    select.value = previous;
  }
  populateTransferBeds();
}

function populateTransferBeds() {
  const roomId = document.querySelector('#transfer-room')?.value;
  const select = document.querySelector('#transfer-bed');
  if (!select) return;
  const patient = currentTransferPatient();
  const currentBedId = patient && patient.bed_id ? String(patient.bed_id) : '';
  const beds = allocationOptions.beds.filter(bed =>
    String(bed.room_id) === String(roomId) &&
    bed.status === 'AVAILABLE' && !bed.patient_id &&
    String(bed.id) !== currentBedId);
  select.innerHTML = `<option value="">Choose available bed…</option>${beds.map(bed =>
    `<option value="${bed.id}">${escapeHtml(bed.bed_number)} · ${escapeHtml(String(bed.bed_type || '').replaceAll('_', ' '))}</option>`).join('')}`;
}

function renderTransferSummary(patientId) {
  const container = document.querySelector('#transfer-summary');
  if (!container) return;
  const patient = patientCache.find(item => String(item.id) === String(patientId));
  if (!patient) {
    container.innerHTML = '<div class="empty">Select an inpatient to view the current bed and assignment history.</div>';
    return;
  }
  const location = `${escapeHtml(patient.ward_name || 'Unassigned ward')}${patient.room_number ? ` / Room ${escapeHtml(patient.room_number)}` : ''} / ${escapeHtml(patient.bed_name || 'Bed not recorded')}`;
  container.innerHTML = `<div class="workflow-detail-card">
      <p><strong>${escapeHtml(patient.name)}</strong> · ${escapeHtml(patient.patient_code)}</p>
      <p><strong>Current bed:</strong> ${location}</p>
      <p><strong>Assigned doctor:</strong> ${escapeHtml(patient.doctor_name || 'Not assigned')}</p>
      <p><strong>Responsible nurse:</strong> ${patient.nurse_name
        ? escapeHtml(patient.nurse_name)
        : '<span style="color: var(--danger);">No nurse is assigned to this bed location.</span>'}</p>
    </div>
    <h3>Bed assignment history</h3>
    <div id="transfer-history" class="table-wrap"><div class="empty">Loading assignment history…</div></div>`;
  loadTransferHistory(patient.id);
  populateTransferBeds();
}

async function loadTransferHistory(patientId) {
  const requestId = ++transferHistoryRequest;
  try {
    const { assignments } = await api(`/api/receptionist/patients/${patientId}/bed-history`);
    const target = document.querySelector('#transfer-history');
    if (requestId !== transferHistoryRequest || !target) return;
    target.innerHTML = assignments.length ? `<table class="workflow-table"><thead><tr><th>Ward / room / bed</th><th>Assigned</th><th>Vacated / cleared</th><th>Status</th><th>Updated by</th><th>Notes</th></tr></thead><tbody>${assignments.map(item => `<tr>
      <td>${escapeHtml(item.ward_name || item.ward || '—')}${item.room_number ? ` / Room ${escapeHtml(item.room_number)}` : ''} / ${escapeHtml(item.bed_number)}</td>
      <td>${formatDateTimeIST(item.assigned_at || item.admission_at)}</td>
      <td>${item.vacated_at ? formatDateTimeIST(item.vacated_at) : '—'}${item.cleared_at ? `<br><small>Cleared ${formatDateTimeIST(item.cleared_at)}</small>` : ''}</td>
      <td>${escapeHtml(String(item.discharge_status || '').replaceAll('_', ' '))}</td>
      <td>${escapeHtml(item.updated_by || '—')}</td>
      <td>${escapeHtml(item.handover_notes || '—')}</td>
    </tr>`).join('')}</tbody></table>` : '<div class="empty">No bed assignment history for this patient.</div>';
  } catch (error) {
    const target = document.querySelector('#transfer-history');
    if (requestId !== transferHistoryRequest || !target) return;
    target.innerHTML = `<div class="empty">Assignment history is unavailable: ${escapeHtml(error.message)}</div>`;
  }
}

function setupTransferHandlers() {
  const form = document.querySelector('#transfer-form');
  if (!form || form.dataset.initialized) return;
  form.dataset.initialized = 'true';
  document.querySelector('#transfer-patient').addEventListener('change', event => renderTransferSummary(event.currentTarget.value));
  document.querySelector('#transfer-ward').addEventListener('change', populateTransferRooms);
  document.querySelector('#transfer-room').addEventListener('change', populateTransferBeds);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = new FormData(form);
    const patientId = Number(fields.get('patientId'));
    const payload = {
      wardId: Number(fields.get('wardId')),
      roomId: Number(fields.get('roomId')),
      bedId: Number(fields.get('bedId')),
      notes: fields.get('notes')
    };
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      const result = await api(`/api/receptionist/patients/${patientId}/transfer`, {
        method: 'POST', body: JSON.stringify(payload)
      });
      const from = result.from;
      const to = result.to;
      const warning = result.requiresNurseAssignment
        ? ' No nurse is assigned to the destination location. Assign a responsible nurse in the Admin dashboard.'
        : ` Responsible nurse: ${result.responsibleNurseName}.`;
      setMessage(document.querySelector('#transfer-message'),
        `Transferred ${result.patientCode} from ${from.ward || 'unassigned'} / Room ${from.roomNumber || '—'} / Bed ${from.bedNumber} to ${to.ward} / Room ${to.roomNumber} / Bed ${to.bedNumber}. The previous bed is now awaiting cleaning clearance.${warning}`,
        result.requiresNurseAssignment ? 'error' : 'success');
      form.reset();
      const patients = await loadPatients();
      await Promise.all([
        loadReceptionOverview(), loadReceptionBeds(), loadAllocationOptions(), loadReceptionAppointments()
      ]);
      const select = document.querySelector('#transfer-patient');
      if (patients.some(patient => String(patient.id) === String(patientId))) {
        select.value = String(patientId);
      }
      renderTransferSummary(select.value);
    } catch (error) {
      setMessage(document.querySelector('#transfer-message'), error.message, 'error');
    } finally {
      button.disabled = false;
    }
  });
}

async function loadReceptionAppointments() {
  const { appointments } = await api('/api/receptionist/appointments');
  const body = document.querySelector('#reception-appointments');
  const filter = document.querySelector('#reception-appointment-filter').value;
  const visible = appointments.filter(appointment => {
    if (filter === 'VIP' || filter === 'NORMAL') return appointment.patient_category === filter;
    if (filter === 'PENDING') return appointment.status === 'PENDING';
    if (filter === 'CONFIRMED') return ['SCHEDULED', 'RESCHEDULED'].includes(appointment.status);
    return true;
  });
  body.innerHTML = visible.length ? visible.map(appointment => `<tr>
    <td>${escapeHtml(appointment.patient_name)}<br><small>${escapeHtml(appointment.patient_code)}</small></td>
    <td>${patientCategoryBadge(appointment.patient_category)}</td>
    <td>${formatDateTimeIST(appointment.appointment_at)}</td>
    <td>${escapeHtml(appointment.doctor_name)}</td>
    <td>${appointment.status === 'PENDING' ? 'Pending scheduling' : escapeHtml(appointment.status.replaceAll('_', ' '))}<br><small>${escapeHtml(appointment.instructions || '')}</small></td>
    <td><span class="badge ${appointment.priority_level === 'HIGH' ? 'badge-vip' : ''}">${appointment.priority_level === 'HIGH' ? 'High' : 'Standard'}</span></td>
    <td>${escapeHtml(appointment.reminder_status || '—')}${appointment.reminder_email_status ? `<br><small>Email: ${escapeHtml(appointment.reminder_email_status)}</small>` : ''}${appointment.reminder_error ? `<br><small>${escapeHtml(appointment.reminder_error)}</small>` : ''}</td>
  </tr>`).join('') : '<tr><td colspan="7" class="empty">No appointments match this filter.</td></tr>';
}

function populateAppointmentScheduleOptions() {
  const patientSelect = document.querySelector('#appointment-patient');
  const doctorSelect = document.querySelector('#appointment-doctor');
  if (!patientSelect || !doctorSelect) return;
  const previousPatient = patientSelect.value;
  const previousDoctor = doctorSelect.value;
  patientSelect.innerHTML = `<option value="">Choose patient…</option>${patientCache.map(patient =>
    `<option value="${patient.id}">${escapeHtml(patient.name)} · ${escapeHtml(patient.patient_code)} · ${patient.patient_category === 'VIP' ? 'VIP' : 'Normal'}</option>`).join('')}`;
  doctorSelect.innerHTML = `<option value="">Choose doctor…</option>${allocationOptions.doctors.map(doctor =>
    `<option value="${doctor.id}">${escapeHtml(doctor.name)}</option>`).join('')}`;
  if (patientCache.some(patient => String(patient.id) === previousPatient)) {
    patientSelect.value = previousPatient;
    const patient = patientCache.find(item => String(item.id) === previousPatient);
    if (patient.assigned_doctor_id) doctorSelect.value = String(patient.assigned_doctor_id);
  } else if (allocationOptions.doctors.some(doctor => String(doctor.id) === previousDoctor)) {
    doctorSelect.value = previousDoctor;
  }
}

function defaultPreferredAppointmentTime() {
  const local = new Date(Date.now() + 330 * 60 * 1000);
  const roundTo = 30;
  const totalMinutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  const rounded = Math.ceil(totalMinutes / roundTo) * roundTo;
  if (rounded >= 24 * 60) {
    local.setUTCDate(local.getUTCDate() + 1);
    local.setUTCHours(0, 0, 0, 0);
  } else {
    local.setUTCHours(Math.floor(rounded / 60), rounded % 60, 0, 0);
  }
  return local.toISOString().slice(0, 16);
}

async function loadAppointmentSlots() {
  const form = document.querySelector('#appointment-schedule-form');
  const slotSelect = document.querySelector('#appointment-slot');
  const doctorId = form.elements.doctorId.value;
  const from = form.elements.preferredAt.value;
  if (!doctorId || !from) {
    slotSelect.innerHTML = '<option value="">Choose a patient, doctor, and time first…</option>';
    return;
  }
  const message = document.querySelector('#appointment-schedule-message');
  slotSelect.innerHTML = '<option value="">Searching available slots…</option>';
  try {
    const query = new URLSearchParams({ doctorId, from });
    const { slots } = await api(`/api/receptionist/appointments/availability?${query}`);
    slotSelect.innerHTML = slots.length
      ? `<option value="">Choose an available slot…</option>${slots.map(slot =>
        `<option value="${escapeHtml(slot.appointmentAt)}">${escapeHtml(slot.appointmentAt.replace('T', ' '))} IST</option>`).join('')}`
      : '<option value="">No suitable slots in the next 30 days</option>';
    if (!slots.length) setMessage(message, 'No suitable available slots were found in the next 30 days.', 'error');
    else setMessage(message, '', '');
  } catch (error) {
    slotSelect.innerHTML = '<option value="">Available slots could not be loaded</option>';
    setMessage(message, error.message, 'error');
  }
}

function setupAppointmentScheduling() {
  const form = document.querySelector('#appointment-schedule-form');
  const patientSelect = document.querySelector('#appointment-patient');
  const doctorSelect = document.querySelector('#appointment-doctor');
  const preferredAt = document.querySelector('#appointment-preferred-at');
  if (!form || form.dataset.initialized) return;
  form.dataset.initialized = 'true';
  preferredAt.value = defaultPreferredAppointmentTime();
  patientSelect.addEventListener('change', () => {
    const patient = patientCache.find(item => String(item.id) === patientSelect.value);
    doctorSelect.value = patient?.assigned_doctor_id ? String(patient.assigned_doctor_id) : '';
    loadAppointmentSlots();
  });
  doctorSelect.addEventListener('change', loadAppointmentSlots);
  preferredAt.addEventListener('change', loadAppointmentSlots);
  document.querySelector('#appointment-find-slots').addEventListener('click', loadAppointmentSlots);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = new FormData(form);
    const button = form.querySelector('button[type="submit"]');
    if (!form.dataset.idempotencyKey) {
      form.dataset.idempotencyKey = window.crypto?.randomUUID
        ? window.crypto.randomUUID()
        : `appointment-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
    button.disabled = true;
    try {
      const request = await api('/api/receptionist/appointments', {
        method: 'POST',
        body: JSON.stringify({
          patientId: Number(fields.get('patientId')),
          doctorId: Number(fields.get('doctorId')),
          appointmentAt: fields.get('appointmentAt'),
          instructions: fields.get('instructions'),
          idempotencyKey: form.dataset.idempotencyKey
        })
      });
      delete form.dataset.idempotencyKey;
      setMessage(document.querySelector('#appointment-schedule-message'),
        `Appointment request queued as ${request.priorityLevel === 'HIGH' ? 'High' : 'Standard'} priority. The event worker will schedule the earliest suitable slot.`,
        'success');
      await loadReceptionAppointments();
    } catch (error) {
      setMessage(document.querySelector('#appointment-schedule-message'), error.message, 'error');
    } finally {
      button.disabled = false;
    }
  });
}

function filterPatients() {
  const query = document.querySelector('#patient-search').value.trim().toLocaleLowerCase();
  const body = document.querySelector('#patients-body');
  body.querySelector('[data-no-results]')?.remove();
  const rows = [...body.querySelectorAll('tr')];
  const isEmptyState = rows.length === 1 && Boolean(rows[0].querySelector('.empty'));
  const matchingRows = isEmptyState ? rows : rows.filter(row =>
    !query || (row.dataset.search || row.textContent.toLocaleLowerCase()).includes(query)
  );
  const totalPages = Math.max(1, Math.ceil(matchingRows.length / patientPageSize));
  patientPage = Math.min(patientPage, totalPages);
  rows.forEach(row => { row.hidden = true; });
  matchingRows.slice((patientPage - 1) * patientPageSize, patientPage * patientPageSize)
    .forEach(row => { row.hidden = false; });
  if (!matchingRows.length && rows.length && !rows[0].querySelector('.empty')) {
    const noResults = document.createElement('tr');
    noResults.dataset.noResults = 'true';
    noResults.innerHTML = '<td colspan="6" class="empty">No patients match your search.</td>';
    body.append(noResults);
  }
  document.querySelector('#patient-page-info').textContent =
    `${isEmptyState ? 0 : matchingRows.length} patients · Page ${patientPage} of ${totalPages}`;
  document.querySelector('#patient-previous').disabled = patientPage <= 1;
  document.querySelector('#patient-next').disabled = patientPage >= totalPages;
}

document.querySelector('#patient-search').addEventListener('input', () => {
  patientPage = 1;
  filterPatients();
});
document.querySelector('#patient-previous').addEventListener('click', () => {
  if (patientPage > 1) {
    patientPage -= 1;
    filterPatients();
  }
});
document.querySelector('#patient-next').addEventListener('click', () => {
  patientPage += 1;
  filterPatients();
});

registrationForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (registrationInFlight) return;
  const fields = new FormData(registrationForm);
  const button = registrationForm.querySelector('button[type="submit"]');
  registrationInFlight = true;
  button.disabled = true;
  try {
    const payload = Object.fromEntries(fields.entries());
    const { patient } = await api('/api/receptionist/patients', {
      method: 'POST', body: JSON.stringify(payload)
    });
    registrationForm.reset();
    setMessage(document.querySelector('#patient-register-message'),
      `${patient.patientCategory === 'VIP' ? 'VIP' : 'Normal'} patient registered (${patient.patientCode}). Credentials email is being delivered in the background.`,
      'success');
    const patients = await loadPatients();
    await Promise.all([
      loadReceptionOverview(), loadReceptionBeds(), loadEmergencyPatients(), loadAllocationOptions()
    ]);
    if (patients.length) {
      document.querySelector('#allocation-patient').value = String(patients[patients.length - 1].id);
      renderAllocationSummary(patients[patients.length - 1].id);
    }
  } catch (error) {
    setMessage(document.querySelector('#patient-register-message'), error.message, 'error');
  } finally {
    registrationInFlight = false;
    button.disabled = false;
  }
});

document.querySelector('#patient-edit-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const fields = new FormData(form);
  const patientId = fields.get('id');
  const payload = Object.fromEntries(fields.entries());
  delete payload.id;
  try {
    await api(`/api/receptionist/patients/${patientId}`, {
      method: 'PATCH', body: JSON.stringify(payload)
    });
    document.querySelector('#patient-edit-dialog').close();
    await loadPatients();
    setMessage(document.querySelector('#page-message'), 'Patient record updated.', 'success');
  } catch (error) {
    setMessage(document.querySelector('#patient-edit-message'), error.message, 'error');
  }
});
document.querySelector('[data-close-patient-dialog]').addEventListener('click', () => {
  document.querySelector('#patient-edit-dialog').close();
});

setupAllocationHandlers();
setupTransferHandlers();
setupAppointmentScheduling();
document.querySelector('#reception-appointment-filter').addEventListener('change', loadReceptionAppointments);
loadAllocationOptions().catch(error =>
  setMessage(document.querySelector('#page-message'), error.message, 'error'));

HospitalRoleDashboard.start({
  role: 'RECEPTIONIST',
  endpoint: '/api/receptionist',
  onUpdate: async () => {
    await Promise.all([
      loadPatients(), loadReceptionOverview(), loadEmergencyPatients(),
      loadReceptionAppointments(), loadReceptionBeds(), loadAllocationOptions()
    ]);
  }
});