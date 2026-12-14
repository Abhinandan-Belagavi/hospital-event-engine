const { api, escapeHtml, setMessage, formatBloodGroup } = HospitalApp;

async function loadNurseData() {
  await Promise.all([
    loadNursePatients(),
    loadNurseTests(),
    loadNurseBeds(),
    loadNurseAssignments(),
    loadNurseBloodRequests(),
    loadNurseBloodAvailability()
  ]);
}

async function loadNurseAssignments() {
  const body = document.querySelector('#nurse-assignments-body');
  if (!body) return;
  try {
    const { assignments } = await api('/api/nurse/assignments');
    body.innerHTML = assignments.length ? assignments.map(item => `<tr>
      <td>${escapeHtml(item.ward)} / Room ${escapeHtml(item.room_number)}</td>
      <td>${escapeHtml(item.scope)}${item.bed_range_start ? `<br><small>${escapeHtml(item.bed_range_start)} → ${escapeHtml(item.bed_range_end || '')}</small>` : ''}</td>
      <td>${item.bed_count} assigned${Number(item.occupied_bed_count) ? `<br><small>${item.occupied_bed_count} occupied</small>` : ''}</td>
      <td>${HospitalApp.formatDateTimeIST(item.started_at)}${item.ended_at ? `<br><small>Ended ${HospitalApp.formatDateTimeIST(item.ended_at)}</small>` : ''}</td>
      <td><span class="badge ${item.status === 'ACTIVE' ? 'badge-PROCESSED' : 'badge-PENDING'}">${escapeHtml(item.status)}</span></td>
    </tr>`).join('') : '<tr><td colspan="5" class="empty">No ward or room responsibility has been assigned to you by the Admin.</td></tr>';
  } catch (error) {
    body.innerHTML = `<tr><td colspan="5" class="empty">${escapeHtml(error.message)}</td></tr>`;
  }
}

async function loadNurseBeds() {
  const { beds } = await api('/api/nurse/beds');
  const body = document.querySelector('#nurse-beds');
  body.innerHTML = beds.length ? beds.map(bed => {
    let action = '—';
    if (bed.status === 'OCCUPIED') {
      action = `<button class="button-small" data-vacate-bed="${bed.id}">Record vacating / discharge</button>`;
    } else if (bed.status === 'DISCHARGE_PENDING') {
      action = `<button class="button-small" data-require-cleaning="${bed.id}">Cleaning required</button>`;
    } else if (bed.status === 'CLEANING_REQUIRED') {
      action = `<button class="button-small" data-bed-available="${bed.id}">Complete clearance</button>`;
    }
    return `<tr>
      <td>${escapeHtml(bed.ward)}${bed.room_number ? ` / Room ${escapeHtml(bed.room_number)}` : ''} / ${escapeHtml(bed.bed_number)}</td>
      <td>${escapeHtml(bed.status.replaceAll('_', ' '))}</td>
      <td>${escapeHtml(bed.patient_name || '—')}${bed.patient_code ? `<br><small>${escapeHtml(bed.patient_code)}</small>` : ''}${bed.admission_at ? `<br><small>Admitted: ${HospitalApp.formatDateTimeIST(bed.admission_at)}</small>` : ''}</td>
      <td>${escapeHtml(bed.handover_notes || '—')}${bed.patient_id ? `<br><button class="button-small button-secondary" data-bed-history="${bed.patient_id}">History</button>` : ''}</td>
      <td>${action}</td>
    </tr>`;
  }).join('') : '<tr><td colspan="5" class="empty">No beds are currently assigned to you. Ask the Admin to assign your ward and room.</td></tr>';
  body.querySelectorAll('[data-vacate-bed]').forEach(button => {
    button.addEventListener('click', () => runBedAction(button, async () => {
      const notes = window.prompt('Optional nursing handover or discharge note:', '');
      if (notes === null) return;
      await api(`/api/nurse/beds/${button.dataset.vacateBed}/vacate`, {
        method: 'POST', body: JSON.stringify({ discharge: true, notes })
      });
    }));
  });
  body.querySelectorAll('[data-require-cleaning]').forEach(button => {
    button.addEventListener('click', () => runBedAction(button, async () => {
      await api(`/api/nurse/beds/${button.dataset.requireCleaning}/cleaning`, {
        method: 'POST', body: JSON.stringify({})
      });
    }));
  });
  body.querySelectorAll('[data-bed-available]').forEach(button => {
    button.addEventListener('click', () => runBedAction(button, async () => {
      await api(`/api/nurse/beds/${button.dataset.bedAvailable}/available`, {
        method: 'POST', body: JSON.stringify({})
      });
    }));
  });
  body.querySelectorAll('[data-bed-history]').forEach(button => {
    button.addEventListener('click', async () => {
      try {
        const { history } = await api(`/api/nurse/patients/${button.dataset.bedHistory}/bed-history`);
        const assignments = history.assignments || [];
        const statusHistory = history.statusHistory || [];
        document.querySelector('#bed-history').innerHTML = assignments.length ? `
          <h3>Bed assignments</h3>${assignments.map(item => `
          <article class="workflow-detail-card"><strong>${escapeHtml(item.patient_code)} · ${escapeHtml(item.ward)} / ${escapeHtml(item.bed_number)}</strong>
            <p>${escapeHtml(item.discharge_status.replaceAll('_', ' '))} · assigned ${HospitalApp.formatDateTimeIST(item.assigned_at)}</p>
            ${item.vacated_at ? `<p>Vacated ${HospitalApp.formatDateTimeIST(item.vacated_at)}</p>` : ''}
            ${item.cleared_at ? `<p>Cleared ${HospitalApp.formatDateTimeIST(item.cleared_at)}</p>` : ''}
            <p>${escapeHtml(item.handover_notes || 'No handover notes')} · updated by ${escapeHtml(item.updated_by)}</p>
          </article>`).join('')}
          <h3>Bed status changes</h3>${statusHistory.map(item => `
          <article class="workflow-detail-card"><strong>${escapeHtml(item.ward)} / ${escapeHtml(item.bed_number)} · ${escapeHtml(item.status.replaceAll('_', ' '))}</strong>
            <p>${item.previous_status ? `${escapeHtml(item.previous_status.replaceAll('_', ' '))} → ` : ''}${HospitalApp.formatDateTimeIST(item.created_at)} · ${escapeHtml(item.updated_by)}</p>
            <p>${escapeHtml(item.notes || 'No notes')}</p>
          </article>`).join('')}` : '<div class="empty">No bed assignment history for this patient.</div>';
      } catch (error) {
        setMessage(document.querySelector('#page-message'), error.message, 'error');
      }
    });
  });
}

async function runBedAction(button, action) {
  button.disabled = true;
  try {
    await action();
    await loadNurseBeds();
    await loadNursePatients();
    setMessage(document.querySelector('#page-message'), 'Bed record updated.', 'success');
  } catch (error) {
    setMessage(document.querySelector('#page-message'), error.message, 'error');
    button.disabled = false;
  }
}

async function loadNursePatients() {
  const { patients } = await api('/api/nurse/patients');
  document.querySelector('[data-nurse-stat="patients"]').textContent = patients.length;
  const body = document.querySelector('#nurse-patients');
  body.innerHTML = patients.length ? patients.map(patient => `<tr>
    <td><strong>${escapeHtml(patient.name)}</strong><br><small>${escapeHtml(patient.patient_code)}</small></td>
    <td>${patient.patient_category === 'VIP' ? '<span class="badge badge-vip">VIP</span>' : '<span class="badge">Normal</span>'}</td>
    <td>${escapeHtml(patient.ward_name || '—')}${patient.room_number ? ` / Room ${escapeHtml(patient.room_number)}` : ''} / ${escapeHtml(patient.bed_name || '—')}</td>
    <td>${escapeHtml(patient.doctor_name || 'Not assigned')}</td>
    <td><button class="button-small button-secondary" data-nurse-patient="${patient.id}">View details</button></td>
  </tr>`).join('') : '<tr><td colspan="5" class="empty">No patients are within your assigned ward, room, or beds.</td></tr>';
  body.querySelectorAll('[data-nurse-patient]').forEach(button => {
    button.addEventListener('click', () => openNursePatientDetails(button.dataset.nursePatient));
  });
}

async function openNursePatientDetails(patientId) {
  const dialog = document.querySelector('#nurse-patient-dialog');
  const content = document.querySelector('#nurse-patient-dialog-content');
  if (!dialog || !content) return;
  content.innerHTML = '<div class="empty">Loading…</div>';
  dialog.showModal();
  try {
    const { patient } = await api(`/api/nurse/patients/${patientId}`);
    document.querySelector('#nurse-patient-dialog-title').textContent =
      `${patient.name} · ${patient.patient_code}`;
    content.innerHTML = `<div class="workflow-detail-card">
      <p><strong>Patient ID:</strong> ${escapeHtml(patient.patient_code)}</p>
      <p><strong>Patient category:</strong> ${patient.patient_category === 'VIP' ? '<span class="badge badge-vip">VIP</span>' : '<span class="badge">Normal</span>'}</p>
      <p><strong>Age / DOB:</strong> ${patient.date_of_birth ? escapeHtml(String(patient.date_of_birth).slice(0, 10)) : 'Not provided'}
         · <strong>Gender:</strong> ${escapeHtml(patient.gender || 'Not provided')}
         · <strong>Blood group:</strong> ${escapeHtml(patient.blood_group ? formatBloodGroup(patient.blood_group) : 'Not provided')}</p>
      <p><strong>Ward:</strong> ${escapeHtml(patient.ward_name || '—')}
         · <strong>Room:</strong> ${escapeHtml(patient.room_number || '—')}
         · <strong>Bed:</strong> ${escapeHtml(patient.bed_name || '—')}</p>
      <p><strong>Assigned doctor:</strong> ${escapeHtml(patient.doctor_name || 'Not assigned')}</p>
      <p><strong>Admitted:</strong> ${patient.admission_at ? HospitalApp.formatDateTimeIST(patient.admission_at) : (patient.assigned_at ? HospitalApp.formatDateTimeIST(patient.assigned_at) : 'Not recorded')}</p>
      ${patient.handover_notes ? `<p><strong>Care / handover notes:</strong> ${escapeHtml(patient.handover_notes)}</p>` : ''}
      <p><strong>Emergency contact:</strong> ${escapeHtml(patient.emergency_contact || 'Not provided')}</p>
    </div>`;
  } catch (error) {
    content.innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
  }
}

async function loadNurseTests() {
  const { tests } = await api('/api/nurse/blood-tests');
  document.querySelector('[data-nurse-stat="tasks"]').textContent =
    tests.filter(test => test.status !== 'RESULT_AVAILABLE').length;
  const body = document.querySelector('#nurse-tests');
  body.innerHTML = tests.length ? tests.map(test => {
    const next = {
      REQUESTED: 'SAMPLE_COLLECTED',
      SAMPLE_COLLECTED: 'PROCESSING',
      PROCESSING: 'RESULT_AVAILABLE'
    }[test.status];
    return `<tr>
      <td>${escapeHtml(test.patient_name)}<br><small>${escapeHtml(test.patient_code)}</small></td>
      <td>${escapeHtml(test.test_name)}</td>
      <td>${escapeHtml(test.status.replaceAll('_', ' '))}</td>
      <td>${test.status === 'RESULT_AVAILABLE'
        ? escapeHtml(test.result_text || '—')
        : `<form class="test-transition" data-test="${test.id}" data-next="${next}">
            ${next === 'RESULT_AVAILABLE' ? '<input name="result" aria-label="Test result" required maxlength="1000" placeholder="Enter result">' : ''}
            <button class="button-small" type="submit">${next.replaceAll('_', ' ')}</button>
          </form>`}</td>
    </tr>`;
  }).join('') : '<tr><td colspan="4" class="empty">No blood tests in the workflow.</td></tr>';
  body.querySelectorAll('.test-transition').forEach(form => {
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const button = form.querySelector('button');
      button.disabled = true;
      try {
        await api(`/api/nurse/blood-tests/${form.dataset.test}`, {
          method: 'PATCH',
          body: JSON.stringify({
            status: form.dataset.next,
            result: new FormData(form).get('result')
          })
        });
        await loadNurseTests();
      } catch (error) {
        setMessage(document.querySelector('#page-message'), error.message, 'error');
        button.disabled = false;
      }
    });
  });
}

let nurseBloodRequests = [];

function nurseBloodBadge(status) {
  const s = String(status || '').toUpperCase();
  let badgeClass = 'badge-PENDING';
  if (['COMPLETED', 'RESULT_READY', 'AVAILABLE', 'COMPATIBLE', 'REVIEWED_BY_DOCTOR', 'RECEIVED_BY_BLOOD_BANK'].includes(s)) badgeClass = 'badge-PROCESSED';
  else if (['REJECTED', 'DISCARDED', 'EXPIRED', 'INCOMPATIBLE'].includes(s)) badgeClass = 'badge-FAILED';
  else if (['TESTING_IN_PROGRESS', 'IN_TRANSIT', 'COLLECTION_IN_PROGRESS', 'SAMPLE_COLLECTED'].includes(s)) badgeClass = 'badge-PROCESSING';
  else if (['URGENT', 'STAT', 'CRITICAL'].includes(s)) badgeClass = 'badge-FAILED';
  return `<span class="badge ${badgeClass}">${escapeHtml(String(status).replaceAll('_', ' '))}</span>`;
}

async function loadNurseBloodRequests() {
  const body = document.querySelector('#nurse-blood-collections-body');
  if (!body) return;

  try {
    const { requests } = await api('/api/nurse/blood-requests');
    nurseBloodRequests = requests || [];

    if (!nurseBloodRequests.length) {
      body.innerHTML = '<tr><td colspan="10" class="empty">No blood collection tasks assigned.</td></tr>';
      return;
    }

    body.innerHTML = nurseBloodRequests.map(req => {
      const isUrgent = ['URGENT', 'STAT'].includes(req.urgency);
      let actionHtml = '—';

      if (req.status === 'AWAITING_COLLECTION') {
        actionHtml = `<button class="button-small" data-start-collect="${req.id}">Start Collection</button>`;
      } else if (req.status === 'COLLECTION_IN_PROGRESS') {
        actionHtml = `<button class="button-small" data-record-collect="${req.id}" style="background: var(--teal-dark);">Record Sample</button>`;
      } else if (req.status === 'SAMPLE_COLLECTED') {
        actionHtml = `<button class="button-small" data-dispatch-sample="${req.id}" style="background: var(--navy);">Dispatch to Blood Bank</button>`;
      } else if (req.status === 'REJECTED') {
        actionHtml = `<button class="button-small" data-record-collect="${req.id}" style="background: var(--gold);">Recollect Sample</button>`;
      } else if (req.status === 'IN_TRANSIT') {
        actionHtml = '<span class="subtle">In Transit</span>';
      } else {
        actionHtml = '<span class="subtle">Handover Complete</span>';
      }

      return `<tr>
        <td><strong>${escapeHtml(req.request_code)}</strong><br><small>#${req.id}</small></td>
        <td><strong>${escapeHtml(req.patient_name)}</strong><br><small>${escapeHtml(req.patient_code)}</small>${req.assigned_nurse_name ? `<br><small>Assigned nurse: ${escapeHtml(req.assigned_nurse_name)}</small>` : ''}</td>
        <td>${escapeHtml(formatBloodGroup(req.blood_group))}<br><small>${escapeHtml(String(req.component_type).replaceAll('_', ' '))}</small></td>
        <td>${req.quantity} ${escapeHtml(req.unit_of_measure)}</td>
        <td><span class="badge ${isUrgent ? 'badge-FAILED' : 'badge-PROCESSING'}">${escapeHtml(req.urgency)}</span></td>
        <td>${nurseBloodBadge(req.status)}
          ${req.rejection_reason ? `<br><small style="color: var(--danger);">Rejected: ${escapeHtml(req.rejection_reason)}</small>` : ''}
        </td>
        <td>${req.sample_barcode ? `<code>${escapeHtml(req.sample_barcode)}</code>` : '<span class="subtle">—</span>'}</td>
        <td>
          ${req.sample_collected_at ? `<small>Collected: ${HospitalApp.formatDateTimeIST(req.sample_collected_at)}${req.nurse_name ? ` by ${escapeHtml(req.nurse_name)}` : ''}</small>` : '<small class="subtle">Awaiting sample</small>'}
          ${req.collection_notes ? `<br><small>${escapeHtml(req.collection_notes)}</small>` : ''}
        </td>
        <td>
          ${req.sample_dispatched_at ? `<small>Dispatched: ${HospitalApp.formatDateTimeIST(req.sample_dispatched_at)}${req.dispatcher_name ? ` by ${escapeHtml(req.dispatcher_name)}` : ''}</small>` : '<small class="subtle">Not dispatched</small>'}
          ${req.sample_received_at ? `<br><small>Received by Blood Bank: ${HospitalApp.formatDateTimeIST(req.sample_received_at)}</small>` : ''}
        </td>
        <td>${actionHtml}</td>
      </tr>`;
    }).join('');

    body.querySelectorAll('[data-start-collect]').forEach(btn => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await api(`/api/nurse/blood-requests/${btn.dataset.startCollect}/start-collection`, { method: 'POST' });
          await loadNurseBloodRequests();
        } catch (err) {
          setMessage(document.querySelector('#page-message'), err.message, 'error');
          btn.disabled = false;
        }
      });
    });

    body.querySelectorAll('[data-record-collect]').forEach(btn => {
      btn.addEventListener('click', () => openNurseCollectDialog(btn.dataset.recordCollect));
    });

    body.querySelectorAll('[data-dispatch-sample]').forEach(btn => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await api(`/api/nurse/blood-requests/${btn.dataset.dispatchSample}/dispatch`, { method: 'POST' });
          await loadNurseBloodRequests();
        } catch (err) {
          setMessage(document.querySelector('#page-message'), err.message, 'error');
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    body.innerHTML = `<tr><td colspan="10" class="empty">${escapeHtml(err.message)}</td></tr>`;
  }
}

function openNurseCollectDialog(requestId) {
  const req = nurseBloodRequests.find(r => String(r.id) === String(requestId));
  if (!req) return;

  document.querySelector('#nurse-collect-request-id').value = req.id;
  document.querySelector('#dialog-nurse-collect-title').textContent = `Record Sample for ${req.request_code}`;
  document.querySelector('#nurse-collect-info').innerHTML = `
    <p><strong>Patient:</strong> ${escapeHtml(req.patient_name)} (${escapeHtml(req.patient_code)}) | <strong>Urgency:</strong> ${nurseBloodBadge(req.urgency)}</p>
    <p><strong>Required Product:</strong> ${escapeHtml(formatBloodGroup(req.blood_group))} · ${escapeHtml(String(req.component_type).replaceAll('_', ' '))}</p>
    ${req.reason ? `<p><strong>Clinical Reason:</strong> ${escapeHtml(req.reason)}</p>` : ''}
  `;

  document.querySelector('#nurse-sample-barcode').value = `SMP-${Date.now().toString().slice(-6)}`;
  document.querySelector('#nurse-collection-notes').value = '';
  setMessage(document.querySelector('#nurse-collect-message'), '');

  document.querySelector('#dialog-nurse-collect').showModal();
}

async function loadNurseBloodAvailability() {
  const body = document.querySelector('#nurse-blood-availability-body');
  if (!body) return;

  try {
    const { stockByGroup } = await api('/api/nurse/blood-inventory/availability');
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
    body.innerHTML = `<tr><td colspan="5" class="empty">${escapeHtml(err.message)}</td></tr>`;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const formCollect = document.querySelector('#form-nurse-collect');
  if (formCollect) {
    formCollect.addEventListener('submit', async (e) => {
      e.preventDefault();
      const requestId = document.querySelector('#nurse-collect-request-id').value;
      const sampleBarcode = document.querySelector('#nurse-sample-barcode').value.trim();
      const collectionNotes = document.querySelector('#nurse-collection-notes').value.trim();
      const msg = document.querySelector('#nurse-collect-message');
      const submitBtn = formCollect.querySelector('button[type="submit"]');
      submitBtn.disabled = true;

      try {
        await api(`/api/nurse/blood-requests/${requestId}/collect`, {
          method: 'POST',
          body: JSON.stringify({ sampleBarcode, notes: collectionNotes })
        });
        document.querySelector('#dialog-nurse-collect').close();
        await loadNurseBloodRequests();
      } catch (err) {
        setMessage(msg, err.message, 'error');
      } finally {
        submitBtn.disabled = false;
      }
    });
  }
});

HospitalRoleDashboard.start({
  role: 'NURSE',
  endpoint: '/api/nurse',
  loadResources: false,
  onUpdate: loadNurseData
});