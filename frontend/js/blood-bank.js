(function () {
  const { api, escapeHtml, setMessage, formatDateTimeIST, formatBloodGroup } = HospitalApp;

  let currentRequests = [];
  let currentOverview = null;
  let currentSummary = null;
  let currentUnits = [];
  let inventorySearchTimer = null;

  function badge(status) {
    const s = String(status || '').toUpperCase();
    let badgeClass = 'badge-PENDING';
    if (['COMPLETED', 'RESULT_READY', 'AVAILABLE', 'COMPATIBLE'].includes(s)) badgeClass = 'badge-PROCESSED';
    else if (['REJECTED', 'DISCARDED', 'EXPIRED', 'INCOMPATIBLE'].includes(s)) badgeClass = 'badge-FAILED';
    else if (['TESTING_IN_PROGRESS', 'IN_TRANSIT', 'COLLECTION_IN_PROGRESS', 'RESERVED'].includes(s)) badgeClass = 'badge-PROCESSING';
    else if (['URGENT', 'STAT', 'CRITICAL', 'QUARANTINED'].includes(s)) badgeClass = 'badge-FAILED';
    return `<span class="badge ${badgeClass}">${escapeHtml(String(status).replaceAll('_', ' '))}</span>`;
  }

  function formatComponent(comp) {
    return escapeHtml(String(comp || '').replaceAll('_', ' '));
  }

  async function updateBloodBankData() {
    try {
      const [overview, reqData, unitsData] = await Promise.all([
        api('/api/blood-bank/overview'),
        api('/api/blood-bank/requests?limit=200'),
        loadInventoryUnits()
      ]);

      currentOverview = overview;
      currentSummary = overview.inventory || null;
      currentRequests = reqData.requests || [];
      currentUnits = unitsData || [];

      renderStats();
      renderGroupBreakdown();
      renderRecentActivity();
      renderRequestsTable(filteredRequests());
      renderTestingTable();
      renderResultsTable();
      renderAlerts();
    } catch (error) {
      setMessage(document.querySelector('#page-message'), error.message, 'error');
    }
  }

  async function loadInventoryUnits() {
    const group = document.querySelector('#inv-filter-group')?.value || '';
    const comp = document.querySelector('#inv-filter-component')?.value || '';
    const status = document.querySelector('#inv-filter-status')?.value || '';
    const search = document.querySelector('#inv-filter-search')?.value?.trim() || '';

    const params = new URLSearchParams();
    if (group) params.set('bloodGroup', group);
    if (comp) params.set('componentType', comp);
    if (status) params.set('status', status);
    if (search) params.set('search', search);

    const query = params.toString();
    const data = await api(`/api/blood-bank/inventory${query ? `?${query}` : ''}`);
    renderInventoryTable(data.units || []);
    return data.units || [];
  }

  async function loadRequestTable() {
    const status = document.querySelector('#filter-request-status')?.value || '';
    const params = new URLSearchParams({ limit: '200' });
    if (status) params.set('status', status);

    try {
      const data = await api(`/api/blood-bank/requests?${params.toString()}`);
      renderRequestsTable(data.requests || []);
    } catch (error) {
      setMessage(document.querySelector('#page-message'), error.message, 'error');
    }
  }

  function filteredRequests() {
    const status = document.querySelector('#filter-request-status')?.value || '';
    return status ? currentRequests.filter(req => req.status === status) : currentRequests;
  }

  function renderStats() {
    if (!currentOverview) return;
    const reqs = currentOverview.requests || {};
    const totals = currentSummary?.totals || {};

    const setStat = (sel, val) => {
      const el = document.querySelector(`[data-stat="${sel}"]`);
      if (el) el.textContent = val;
    };

    setStat('incoming-requests', reqs.pending ?? 0);
    setStat('pending-receipts', reqs.awaitingReceipt ?? 0);
    setStat('awaiting-testing', reqs.awaitingTesting ?? 0);
    setStat('testing-in-progress', reqs.testingInProgress ?? 0);
    setStat('results-ready', reqs.resultsReady ?? 0);
    setStat('completed-today', reqs.completedToday ?? 0);
    setStat('available-units', totals.available ?? 0);
    setStat('samples-received', reqs.samplesReceived ?? 0);
    setStat('low-stock-count', (currentSummary?.lowStock || []).length);
    setStat('expiring-soon', totals.expiring_soon ?? 0);
    setStat('expired-units', totals.expired ?? 0);
    setStat('reserved-units', totals.reserved ?? 0);
  }

  function renderGroupBreakdown() {
    const container = document.querySelector('#blood-group-breakdown');
    if (!container) return;

    const rows = currentOverview?.byBloodGroup || [];
    if (!rows.length) {
      container.innerHTML = '<div class="empty">No blood group availability data yet.</div>';
      return;
    }

    container.innerHTML = rows.map(row => {
      const available = Number(row.available) || 0;
      const classes = ['blood-group-tile', available === 0 ? 'is-empty' : (available < 3 ? 'is-low' : '')].filter(Boolean).join(' ');
      return `<div class="${classes}" title="${escapeHtml(formatBloodGroup(row.blood_group))}: ${available} available, ${Number(row.reserved) || 0} reserved">
        <span>${escapeHtml(formatBloodGroup(row.blood_group))}</span>
        <strong>${available}</strong>
        <span>available</span>
      </div>`;
    }).join('');
  }

  function renderRecentActivity() {
    const list = document.querySelector('#recent-activity-list');
    if (!list) return;

    const activities = currentOverview?.recentActivity || [];
    if (!activities.length) {
      list.innerHTML = '<li class="empty">No blood bank activity recorded yet.</li>';
      return;
    }

    list.innerHTML = activities.map(item => {
      const isInventory = item.kind === 'INVENTORY';
      const reference = isInventory
        ? `Unit ${item.reference}`
        : `Request ${item.reference}`;
      const patient = item.patient_name ? ` · ${escapeHtml(item.patient_name)}` : '';
      return `<li class="activity-item">
        <strong>${badge(item.status)} <span style="font-weight: 500; color: var(--muted);">${escapeHtml(reference)}</span>${patient}</strong>
        <span>${isInventory ? 'Inventory' : 'Blood request'}${item.notes ? ` · ${escapeHtml(item.notes)}` : ''}</span>
        <small>${formatDateTimeIST(item.created_at)} · ${escapeHtml(item.actor_name || 'System')}</small>
      </li>`;
    }).join('');
  }

  function renderRequestsTable(filtered = currentRequests) {
    const tbody = document.querySelector('#blood-bank-requests-body');
    if (!tbody) return;

    if (!filtered.length) {
      tbody.innerHTML = '<tr><td colspan="10" class="empty">No blood requests match this filter.</td></tr>';
      return;
    }

    tbody.innerHTML = filtered.map(req => {
      const canReceive = req.status === 'IN_TRANSIT' && Boolean(req.sample_dispatched_at);
      const awaitingDispatch = req.status === 'SAMPLE_COLLECTED' && !req.sample_dispatched_at;
      const isUrgent = ['URGENT', 'STAT'].includes(req.urgency);
      const collectedAt = req.sample_collected_at ? formatDateTimeIST(req.sample_collected_at) : '—';
      const dispatchedAt = req.sample_dispatched_at ? formatDateTimeIST(req.sample_dispatched_at) : '—';

      return `<tr>
        <td><strong>${escapeHtml(req.request_code)}</strong><br><small>#${req.id}</small></td>
        <td><strong>${escapeHtml(req.patient_name)}</strong><br><small>${escapeHtml(req.patient_code)}</small></td>
        <td><strong>${escapeHtml(formatBloodGroup(req.blood_group))}</strong><br><small>${formatComponent(req.component_type)}</small></td>
        <td>${escapeHtml(req.quantity)} ${escapeHtml(req.unit_of_measure)}</td>
        <td><span class="badge ${isUrgent ? 'badge-FAILED' : 'badge-PROCESSING'}">${escapeHtml(req.urgency)}</span></td>
        <td>${badge(req.status)}${awaitingDispatch ? '<br><small class="subtle">Awaiting nurse dispatch</small>' : ''}</td>
        <td>${req.sample_barcode ? `<code>${escapeHtml(req.sample_barcode)}</code>` : '<span class="subtle">—</span>'}</td>
        <td><small>Collected: ${collectedAt}</small><br><small>Dispatched: ${dispatchedAt}</small></td>
        <td>${formatDateTimeIST(req.created_at)}</td>
        <td>
          <div style="display: flex; flex-direction: column; gap: 4px;">
            ${canReceive ? `<button class="button-small" data-receive-id="${req.id}">Confirm Receipt</button>` : ''}
            ${req.status === 'RECEIVED_BY_BLOOD_BANK' ? `<button class="button-small button-secondary" data-start-test-id="${req.id}">Start Test</button>` : ''}
            <button class="button-small button-secondary" data-view-history="${req.id}">Audit Trail</button>
          </div>
        </td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('[data-receive-id]').forEach(btn => {
      btn.addEventListener('click', () => openReceiptDialog(btn.dataset.receiveId));
    });
    tbody.querySelectorAll('[data-start-test-id]').forEach(btn => {
      btn.addEventListener('click', () => openTestingDialog(btn.dataset.startTestId, true));
    });
    tbody.querySelectorAll('[data-view-history]').forEach(btn => {
      btn.addEventListener('click', () => openHistoryDialog(btn.dataset.viewHistory));
    });
  }

  function renderTestingTable() {
    const tbody = document.querySelector('#blood-bank-testing-body');
    if (!tbody) return;

    const testingQueue = currentRequests.filter(r => ['RECEIVED_BY_BLOOD_BANK', 'TESTING_IN_PROGRESS'].includes(r.status));
    if (!testingQueue.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty">No samples currently awaiting testing or in progress.</td></tr>';
      return;
    }

    tbody.innerHTML = testingQueue.map(req => {
      const isUrgent = ['URGENT', 'STAT'].includes(req.urgency);
      return `<tr>
        <td><strong>${escapeHtml(req.request_code)}</strong></td>
        <td>${escapeHtml(req.patient_name)} (${escapeHtml(req.patient_code)})</td>
        <td><code>${escapeHtml(req.sample_barcode || 'NO_BARCODE')}</code></td>
        <td>${escapeHtml(formatBloodGroup(req.blood_group))} · ${formatComponent(req.component_type)}</td>
        <td><span class="badge ${isUrgent ? 'badge-FAILED' : 'badge-PROCESSING'}">${escapeHtml(req.urgency)}</span></td>
        <td>${badge(req.status)}</td>
        <td>${formatDateTimeIST(req.sample_received_at)}</td>
        <td>
          <div style="display: flex; gap: 5px;">
            <button class="button-small" data-test-action-id="${req.id}">${req.status === 'TESTING_IN_PROGRESS' ? 'Enter / Edit Results' : 'Start Testing'}</button>
            <button class="button-small button-secondary" data-view-history="${req.id}">Audit</button>
          </div>
        </td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('[data-test-action-id]').forEach(btn => {
      btn.addEventListener('click', () => openTestingDialog(btn.dataset.testActionId));
    });
    tbody.querySelectorAll('[data-view-history]').forEach(btn => {
      btn.addEventListener('click', () => openHistoryDialog(btn.dataset.viewHistory));
    });
  }

  function renderResultsTable() {
    const tbody = document.querySelector('#blood-bank-results-body');
    if (!tbody) return;

    const completed = currentRequests.filter(r => ['RESULT_READY', 'REVIEWED_BY_DOCTOR', 'COMPLETED'].includes(r.status));
    if (!completed.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty">No published blood test results yet.</td></tr>';
      return;
    }

    tbody.innerHTML = completed.map(req => {
      const compBadge = req.crossmatch_result === 'COMPATIBLE'
        ? '<span class="badge badge-PROCESSED">COMPATIBLE</span>'
        : `<span class="badge badge-FAILED">${escapeHtml(req.crossmatch_result || 'UNKNOWN')}</span>`;

      return `<tr>
        <td><strong>${escapeHtml(req.request_code)}</strong></td>
        <td>${escapeHtml(req.patient_name)} (${escapeHtml(req.patient_code)})</td>
        <td><strong>${escapeHtml(formatBloodGroup(req.blood_group_confirmed || req.blood_group))}</strong></td>
        <td>${escapeHtml(req.rh_factor_confirmed || '—')}</td>
        <td>${compBadge}</td>
        <td>${escapeHtml(req.antibody_screen || '—')}</td>
        <td>${formatDateTimeIST(req.published_at)}<br><small>By: ${escapeHtml(req.tester_name || 'Staff')}</small></td>
        <td>${req.status === 'REVIEWED_BY_DOCTOR' || req.status === 'COMPLETED' ? '<span class="badge badge-PROCESSED">Reviewed</span>' : '<span class="badge badge-PENDING">Awaiting Review</span>'}</td>
        <td>
          <button class="button-small button-secondary" data-view-history="${req.id}">Full Report</button>
        </td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('[data-view-history]').forEach(btn => {
      btn.addEventListener('click', () => openHistoryDialog(btn.dataset.viewHistory));
    });
  }

  function renderInventoryTable(units) {
    const tbody = document.querySelector('#blood-bank-inventory-body');
    if (!tbody) return;

    if (!units.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty">No blood units found matching current inventory filters.</td></tr>';
      return;
    }

    tbody.innerHTML = units.map(unit => {
      const isExpired = Boolean(Number(unit.is_expired)) || unit.status === 'EXPIRED';
      const canIssue = ['AVAILABLE', 'RESERVED'].includes(unit.status) && !isExpired;
      const isAvailable = unit.status === 'AVAILABLE' && !isExpired;
      const isReserved = unit.status === 'RESERVED' && !isExpired;
      const effectiveStatus = isExpired && ['AVAILABLE', 'RESERVED'].includes(unit.status) ? 'EXPIRED' : unit.status;
      const expiringSoon = Boolean(Number(unit.is_expiring_soon));

      return `<tr>
        <td><strong>${escapeHtml(unit.unit_code)}</strong></td>
        <td><strong style="font-size: 1.05rem;">${escapeHtml(formatBloodGroup(unit.blood_group))}</strong></td>
        <td>${formatComponent(unit.component_type)}</td>
        <td>${escapeHtml(unit.quantity)} ${escapeHtml(unit.unit_of_measure || 'units')}</td>
        <td>${escapeHtml(unit.storage_location)}</td>
        <td>${badge(effectiveStatus)}${expiringSoon ? '<br><small style="color: var(--danger);">Expiring soon</small>' : ''}</td>
        <td><small>${escapeHtml(String(unit.compatibility_status || '—').replaceAll('_', ' '))}</small></td>
        <td>${formatDateTimeIST(unit.expiry_date)}</td>
        <td>
          <div style="display: flex; flex-wrap: wrap; gap: 4px;">
            <button class="button-small button-secondary" data-relocate-id="${unit.id}" data-location="${escapeHtml(unit.storage_location)}">Relocate</button>
            ${isAvailable ? `<button class="button-small" data-reserve-id="${unit.id}">Reserve</button>` : ''}
            ${isReserved ? `<button class="button-small button-secondary" data-release-id="${unit.id}">Release</button>` : ''}
            ${canIssue ? `<button class="button-small" data-issue-id="${unit.id}" style="background: var(--navy);">Issue</button>` : ''}
            ${!['DISCARDED', 'ISSUED'].includes(unit.status) ? `<button class="button-small button-secondary" data-discard-id="${unit.id}" style="color: var(--danger);">Discard</button>` : ''}
            <button class="button-small button-secondary" data-unit-history="${unit.id}" data-unit-code="${escapeHtml(unit.unit_code)}">History</button>
          </div>
        </td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('[data-relocate-id]').forEach(btn => {
      btn.addEventListener('click', () => openStorageDialog(btn.dataset.relocateId, btn.dataset.location));
    });
    tbody.querySelectorAll('[data-reserve-id]').forEach(btn => {
      btn.addEventListener('click', () => openReserveDialog(btn.dataset.reserveId));
    });
    tbody.querySelectorAll('[data-release-id]').forEach(btn => {
      btn.addEventListener('click', () => handleReleaseReservation(btn.dataset.releaseId));
    });
    tbody.querySelectorAll('[data-issue-id]').forEach(btn => {
      btn.addEventListener('click', () => openIssueDialog(btn.dataset.issueId));
    });
    tbody.querySelectorAll('[data-discard-id]').forEach(btn => {
      btn.addEventListener('click', () => openDiscardDialog(btn.dataset.discardId));
    });
    tbody.querySelectorAll('[data-unit-history]').forEach(btn => {
      btn.addEventListener('click', () => openUnitHistoryDialog(btn.dataset.unitHistory, btn.dataset.unitCode));
    });
  }

  function renderAlerts() {
    const lowStockContainer = document.querySelector('#alerts-low-stock-list');
    const expiryContainer = document.querySelector('#alerts-expiry-list');

    if (lowStockContainer) {
      const lowGroups = currentSummary?.lowStock || [];
      if (!lowGroups.length) {
        lowStockContainer.innerHTML = '<p class="subtle" style="color: var(--teal-dark);">✓ All blood products are stocked above minimum thresholds.</p>';
      } else {
        lowStockContainer.innerHTML = `<ul style="margin: 0; padding-left: 20px;">
          ${lowGroups.map(item => `<li><strong>${escapeHtml(formatBloodGroup(item.blood_group))}</strong> · ${formatComponent(item.component_type)}: Only <strong>${item.available}</strong> units available (&lt; 3 required)</li>`).join('')}
        </ul>`;
      }
    }

    if (expiryContainer) {
      const expiring = (currentSummary?.stockByGroup || []).filter(item => Number(item.expiring_soon) > 0);
      if (!expiring.length) {
        expiryContainer.innerHTML = '<p class="subtle" style="color: var(--teal-dark);">✓ No available blood units expiring within the next 48 hours.</p>';
      } else {
        expiryContainer.innerHTML = `<ul style="margin: 0; padding-left: 20px;">
          ${expiring.map(item => `<li><strong>${escapeHtml(formatBloodGroup(item.blood_group))}</strong> · ${formatComponent(item.component_type)}: <strong>${item.expiring_soon}</strong> available unit(s) expiring within the next 48 hours</li>`).join('')}
        </ul>`;
      }
    }
  }

  // --- Dialog Management ---

  function openReceiptDialog(requestId) {
    const req = currentRequests.find(r => String(r.id) === String(requestId));
    if (!req) return;

    document.querySelector('#receipt-request-id').value = req.id;
    document.querySelector('#dialog-receipt-title').textContent = `Inspect Sample for ${req.request_code}`;
    document.querySelector('#receipt-request-info').innerHTML = `
      <p><strong>Patient:</strong> ${escapeHtml(req.patient_name)} (${escapeHtml(req.patient_code)})</p>
      <p><strong>Required Product:</strong> ${escapeHtml(formatBloodGroup(req.blood_group))} · ${formatComponent(req.component_type)} (${req.quantity} ${escapeHtml(req.unit_of_measure)})</p>
      <p><strong>Requesting Doctor:</strong> ${escapeHtml(req.doctor_name || '—')} | <strong>Urgency:</strong> ${badge(req.urgency)}</p>
      <p><strong>Sample Barcode:</strong> <code>${escapeHtml(req.sample_barcode || 'NO_BARCODE')}</code></p>
      <p><strong>Collected By:</strong> ${escapeHtml(req.nurse_name || 'Nurse')} at ${formatDateTimeIST(req.sample_collected_at)}</p>
      <p><strong>Dispatched By:</strong> ${escapeHtml(req.dispatcher_name || 'Nurse')} at ${formatDateTimeIST(req.sample_dispatched_at)}</p>
      <p><strong>Current Status:</strong> ${badge(req.status)}</p>
      ${req.collection_notes ? `<p><strong>Nurse Notes:</strong> ${escapeHtml(req.collection_notes)}</p>` : ''}
    `;

    document.querySelector('#receipt-action').value = 'ACCEPT';
    document.querySelector('#field-rejection-reason').style.display = 'none';
    document.querySelector('#receipt-rejection-reason').value = '';
    document.querySelector('#receipt-notes').value = '';
    setMessage(document.querySelector('#receipt-message'), '');

    document.querySelector('#dialog-receipt').showModal();
  }

  function openTestingDialog(requestId, autoStart = false) {
    const req = currentRequests.find(r => String(r.id) === String(requestId));
    if (!req) return;

    document.querySelector('#testing-request-id').value = req.id;
    document.querySelector('#dialog-testing-title').textContent = `Laboratory Testing · ${req.request_code}`;
    document.querySelector('#testing-request-info').innerHTML = `
      <p><strong>Patient:</strong> ${escapeHtml(req.patient_name)} (${escapeHtml(req.patient_code)}) | <strong>Urgency:</strong> ${badge(req.urgency)}</p>
      <p><strong>Requested Product:</strong> ${escapeHtml(formatBloodGroup(req.blood_group))} · ${formatComponent(req.component_type)} | <strong>Barcode:</strong> <code>${escapeHtml(req.sample_barcode || '—')}</code></p>
      <p><strong>Sample Status:</strong> ${badge(req.status)} | <strong>Received At:</strong> ${formatDateTimeIST(req.sample_received_at)}</p>
    `;

    document.querySelector('#test-blood-group').value = req.blood_group_confirmed || req.blood_group || '';
    document.querySelector('#test-rh-factor').value = req.rh_factor_confirmed || 'POSITIVE';
    document.querySelector('#test-compatibility').value = req.crossmatch_result || 'COMPATIBLE';
    document.querySelector('#test-antibody-screen').value = req.antibody_screen || 'NEGATIVE';
    document.querySelector('#test-observations').value = req.test_observations || '';
    setMessage(document.querySelector('#testing-message'), '');

    document.querySelector('#dialog-testing').showModal();

    if (autoStart && req.status === 'RECEIVED_BY_BLOOD_BANK') {
      api(`/api/blood-bank/requests/${req.id}/start-test`, { method: 'POST', body: JSON.stringify({}) })
        .then(() => updateBloodBankData())
        .catch(err => setMessage(document.querySelector('#testing-message'), err.message, 'error'));
    }
  }

  function openStorageDialog(unitId, currentLocation) {
    document.querySelector('#storage-unit-id').value = unitId;
    document.querySelector('#storage-new-location').value = currentLocation || '';
    setMessage(document.querySelector('#storage-message'), '');
    document.querySelector('#dialog-storage').showModal();
  }

  function openReserveDialog(unitId) {
    document.querySelector('#reserve-unit-id').value = unitId;
    document.querySelector('#reserve-request-id').value = '';
    setMessage(document.querySelector('#reserve-message'), '');
    document.querySelector('#dialog-reserve').showModal();
  }

  function openIssueDialog(unitId) {
    document.querySelector('#issue-unit-id').value = unitId;
    document.querySelector('#issue-patient-id').value = '';
    document.querySelector('#issue-request-id').value = '';
    document.querySelector('#issue-notes').value = '';
    setMessage(document.querySelector('#issue-message'), '');
    document.querySelector('#dialog-issue').showModal();
  }

  function openDiscardDialog(unitId) {
    document.querySelector('#discard-unit-id').value = unitId;
    document.querySelector('#discard-action').value = 'DISCARDED';
    document.querySelector('#discard-reason').value = '';
    setMessage(document.querySelector('#discard-message'), '');
    document.querySelector('#dialog-discard').showModal();
  }

  async function handleReleaseReservation(unitId) {
    if (!confirm('Release reservation for this blood unit back to available inventory?')) return;
    try {
      await api(`/api/blood-bank/inventory/${unitId}/release-reservation`, { method: 'POST' });
      await updateBloodBankData();
    } catch (error) {
      alert(error.message);
    }
  }

  async function openHistoryDialog(requestId) {
    const dialog = document.querySelector('#dialog-history');
    const content = document.querySelector('#dialog-history-content');
    content.innerHTML = '<p class="subtle">Loading audit history…</p>';
    dialog.showModal();

    try {
      const data = await api(`/api/blood-bank/requests/${requestId}`);
      const req = data.request;
      const history = data.history || [];

      document.querySelector('#dialog-history-title').textContent = `Audit Trail · ${req.request_code}`;

      content.innerHTML = `
        <div class="workflow-detail-card">
          <h4>Blood Request Summary</h4>
          <p><strong>Patient:</strong> ${escapeHtml(req.patient_name)} (${escapeHtml(req.patient_code)}) | <strong>Doctor:</strong> ${escapeHtml(req.doctor_name || '—')}</p>
          <p><strong>Product:</strong> ${escapeHtml(formatBloodGroup(req.blood_group))} · ${formatComponent(req.component_type)} (${req.quantity} ${escapeHtml(req.unit_of_measure)})</p>
          <p><strong>Clinical Reason:</strong> ${escapeHtml(req.reason || 'None provided')}</p>
          <p><strong>Sample Barcode:</strong> <code>${escapeHtml(req.sample_barcode || 'None')}</code></p>
          ${req.blood_group_confirmed ? `<p><strong>Verified Group:</strong> ${escapeHtml(formatBloodGroup(req.blood_group_confirmed))} (${escapeHtml(req.rh_factor_confirmed)}) | <strong>Crossmatch:</strong> ${escapeHtml(req.crossmatch_result)}</p>` : ''}
          ${req.test_observations ? `<p><strong>Lab Observations:</strong> ${escapeHtml(req.test_observations)}</p>` : ''}
          ${req.rejection_reason ? `<p style="color: var(--danger);"><strong>Rejection Reason:</strong> ${escapeHtml(req.rejection_reason)}</p>` : ''}
          ${req.doctor_reviewed_at ? `<p style="color: var(--teal-dark);"><strong>Doctor Review:</strong> Confirmed by ${escapeHtml(req.doctor_name || 'Doctor')} at ${formatDateTimeIST(req.doctor_reviewed_at)}</p>` : ''}
        </div>
        <h4>Status Progression &amp; Timeline (IST)</h4>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Time (IST)</th><th>Status</th><th>Updated By</th><th>Notes</th></tr></thead>
            <tbody>
              ${history.map(h => `<tr>
                <td>${formatDateTimeIST(h.created_at)}</td>
                <td>${badge(h.status)}</td>
                <td>${escapeHtml(h.changed_by_name || 'System')}${h.changed_by_role ? `<br><small>${escapeHtml(String(h.changed_by_role).replaceAll('_', ' '))}</small>` : ''}</td>
                <td>${escapeHtml(h.notes || '—')}</td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>
      `;
    } catch (error) {
      content.innerHTML = `<p class="message error">${escapeHtml(error.message)}</p>`;
    }
  }

  async function openUnitHistoryDialog(unitId, unitCode) {
    const dialog = document.querySelector('#dialog-history');
    const content = document.querySelector('#dialog-history-content');
    document.querySelector('#dialog-history-title').textContent = `Inventory History · ${unitCode || unitId}`;
    content.innerHTML = '<p class="subtle">Loading inventory history…</p>';
    dialog.showModal();

    try {
      const data = await api(`/api/blood-bank/inventory/transactions?unitId=${encodeURIComponent(unitId)}`);
      const transactions = data.transactions || [];
      if (!transactions.length) {
        content.innerHTML = '<p class="empty">No inventory transactions recorded for this unit yet.</p>';
        return;
      }

      content.innerHTML = `
        <div class="table-wrap">
          <table>
            <thead><tr><th>Time (IST)</th><th>Action</th><th>Status Change</th><th>Actor</th><th>Patient / Request</th><th>Notes</th></tr></thead>
            <tbody>
              ${transactions.map(t => `<tr>
                <td>${formatDateTimeIST(t.created_at)}</td>
                <td>${escapeHtml(String(t.transaction_type || '—').replaceAll('_', ' '))}</td>
                <td>${t.previous_status ? badge(t.previous_status) : '<span class="subtle">—</span>'} → ${badge(t.new_status)}</td>
                <td>${escapeHtml(t.actor_name || 'System')}${t.actor_role ? `<br><small>${escapeHtml(String(t.actor_role).replaceAll('_', ' '))}</small>` : ''}</td>
                <td>${t.patient_name ? `${escapeHtml(t.patient_name)}` : ''}${t.related_request_id ? ` <small>· Request #${escapeHtml(t.related_request_id)}</small>` : ''}${!t.patient_name && !t.related_request_id ? '<span class="subtle">—</span>' : ''}</td>
                <td>${escapeHtml(t.notes || '—')}</td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>
      `;
    } catch (error) {
      content.innerHTML = `<p class="message error">${escapeHtml(error.message)}</p>`;
    }
  }

  // --- Setup Form Listeners ---

  function setupEventListeners() {
    // Receipt action toggle
    const receiptActionSelect = document.querySelector('#receipt-action');
    if (receiptActionSelect) {
      receiptActionSelect.addEventListener('change', () => {
        const isReject = receiptActionSelect.value === 'REJECT';
        document.querySelector('#field-rejection-reason').style.display = isReject ? 'block' : 'none';
        document.querySelector('#receipt-rejection-reason').required = isReject;
      });
    }

    // Receipt form submit
    const formReceipt = document.querySelector('#form-receipt');
    if (formReceipt) {
      formReceipt.addEventListener('submit', async (e) => {
        e.preventDefault();
        const id = document.querySelector('#receipt-request-id').value;
        const action = document.querySelector('#receipt-action').value;
        const rejectionReason = document.querySelector('#receipt-rejection-reason').value.trim();
        const notes = document.querySelector('#receipt-notes').value.trim();
        const msg = document.querySelector('#receipt-message');

        try {
          await api(`/api/blood-bank/requests/${id}/receive`, {
            method: 'POST',
            body: JSON.stringify({ accepted: action === 'ACCEPT', rejectionReason, notes })
          });
          document.querySelector('#dialog-receipt').close();
          await updateBloodBankData();
        } catch (error) {
          setMessage(msg, error.message, 'error');
        }
      });
    }

    // Testing Draft button
    const btnDraft = document.querySelector('#btn-save-draft');
    if (btnDraft) {
      btnDraft.addEventListener('click', async () => {
        const id = document.querySelector('#testing-request-id').value;
        const msg = document.querySelector('#testing-message');
        try {
          await api(`/api/blood-bank/requests/${id}/draft-result`, {
            method: 'POST',
            body: JSON.stringify({
              bloodGroupConfirmed: document.querySelector('#test-blood-group').value,
              rhFactorConfirmed: document.querySelector('#test-rh-factor').value,
              crossmatchResult: document.querySelector('#test-compatibility').value,
              antibodyScreen: document.querySelector('#test-antibody-screen').value,
              observations: document.querySelector('#test-observations').value
            })
          });
          setMessage(msg, 'Draft saved successfully.', 'success');
          await updateBloodBankData();
        } catch (error) {
          setMessage(msg, error.message, 'error');
        }
      });
    }

    // Testing Publish button
    const btnPublish = document.querySelector('#btn-publish-result');
    if (btnPublish) {
      btnPublish.addEventListener('click', async () => {
        const id = document.querySelector('#testing-request-id').value;
        const msg = document.querySelector('#testing-message');
        const verifiedBloodGroup = document.querySelector('#test-blood-group').value;
        if (!verifiedBloodGroup) {
          setMessage(msg, 'Verified blood group is required for result publication.', 'error');
          return;
        }

        try {
          await api(`/api/blood-bank/requests/${id}/publish-result`, {
            method: 'POST',
            body: JSON.stringify({
              bloodGroupConfirmed: verifiedBloodGroup,
              rhFactorConfirmed: document.querySelector('#test-rh-factor').value,
              crossmatchResult: document.querySelector('#test-compatibility').value,
              antibodyScreen: document.querySelector('#test-antibody-screen').value,
              observations: document.querySelector('#test-observations').value
            })
          });
          document.querySelector('#dialog-testing').close();
          await updateBloodBankData();
        } catch (error) {
          setMessage(msg, error.message, 'error');
        }
      });
    }

    // Add inventory button & submit
    document.querySelector('#btn-add-unit')?.addEventListener('click', () => {
      document.querySelector('#form-add-inventory').reset();
      document.querySelector('#unit-code').value = `BU-${Date.now().toString().slice(-6)}`;
      setMessage(document.querySelector('#add-inventory-message'), '');
      document.querySelector('#dialog-add-inventory').showModal();
    });

    document.querySelector('#form-add-inventory')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const msg = document.querySelector('#add-inventory-message');
      const body = {
        unitCode: form.unitCode.value.trim(),
        bloodGroup: form.bloodGroup.value,
        componentType: form.componentType.value,
        quantity: Number(form.quantity.value),
        collectionDate: form.collectionDate.value,
        expiryDate: form.expiryDate.value,
        storageLocation: form.storageLocation.value.trim()
      };

      try {
        await api('/api/blood-bank/inventory', {
          method: 'POST',
          body: JSON.stringify(body)
        });
        document.querySelector('#dialog-add-inventory').close();
        await updateBloodBankData();
      } catch (error) {
        setMessage(msg, error.message, 'error');
      }
    });

    // Storage update submit
    document.querySelector('#form-storage')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = document.querySelector('#storage-unit-id').value;
      const storageLocation = document.querySelector('#storage-new-location').value.trim();
      const msg = document.querySelector('#storage-message');

      try {
        await api(`/api/blood-bank/inventory/${id}`, {
          method: 'PATCH',
          body: JSON.stringify({ storageLocation })
        });
        document.querySelector('#dialog-storage').close();
        await updateBloodBankData();
      } catch (error) {
        setMessage(msg, error.message, 'error');
      }
    });

    // Reserve submit
    document.querySelector('#form-reserve')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = document.querySelector('#reserve-unit-id').value;
      const requestId = Number(document.querySelector('#reserve-request-id').value);
      const msg = document.querySelector('#reserve-message');

      try {
        await api(`/api/blood-bank/inventory/${id}/reserve`, {
          method: 'POST',
          body: JSON.stringify({ requestId })
        });
        document.querySelector('#dialog-reserve').close();
        await updateBloodBankData();
      } catch (error) {
        setMessage(msg, error.message, 'error');
      }
    });

    // Issue submit
    document.querySelector('#form-issue')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = document.querySelector('#issue-unit-id').value;
      const patientId = Number(document.querySelector('#issue-patient-id').value);
      const requestId = document.querySelector('#issue-request-id').value
        ? Number(document.querySelector('#issue-request-id').value) : null;
      const notes = document.querySelector('#issue-notes').value.trim();
      const msg = document.querySelector('#issue-message');

      try {
        await api(`/api/blood-bank/inventory/${id}/issue`, {
          method: 'POST',
          body: JSON.stringify({ patientId, requestId, notes })
        });
        document.querySelector('#dialog-issue').close();
        await updateBloodBankData();
      } catch (error) {
        setMessage(msg, error.message, 'error');
      }
    });

    // Discard submit
    document.querySelector('#form-discard')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = document.querySelector('#discard-unit-id').value;
      const status = document.querySelector('#discard-action').value;
      const reason = document.querySelector('#discard-reason').value.trim();
      const msg = document.querySelector('#discard-message');

      try {
        await api(`/api/blood-bank/inventory/${id}/discard`, {
          method: 'POST',
          body: JSON.stringify({ action: status, notes: reason })
        });
        document.querySelector('#dialog-discard').close();
        await updateBloodBankData();
      } catch (error) {
        setMessage(msg, error.message, 'error');
      }
    });

    // Filters
    document.querySelector('#filter-request-status')?.addEventListener('change', loadRequestTable);
    document.querySelector('#inv-filter-group')?.addEventListener('change', loadInventoryUnits);
    document.querySelector('#inv-filter-component')?.addEventListener('change', loadInventoryUnits);
    document.querySelector('#inv-filter-status')?.addEventListener('change', loadInventoryUnits);
    document.querySelector('#inv-filter-search')?.addEventListener('input', () => {
      clearTimeout(inventorySearchTimer);
      inventorySearchTimer = setTimeout(() => { loadInventoryUnits(); }, 300);
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    setupEventListeners();
    HospitalRoleDashboard.start({
      role: 'BLOOD_BANK_STAFF',
      endpoint: '/api/blood-bank',
      loadResources: false,
      onUpdate: updateBloodBankData
    });
  });
})();
