const { api, escapeHtml, renderHeader, setMessage, formatDateTimeIST, formatBloodGroup } = HospitalApp;
let historyPage = 1;
const historyPageSize = 20;
let staffPage = 1;
const staffPageSize = 20;
let notificationPage = 1;
let auditPage = 1;
let recoveryPage = 1;
const tablePageSize = 20;
let selectedAnalyticsRange = '7';
let analyticsRequestId = 0;
let slaConfig;
let slaAlertsPage = 1;
const slaAlertPageSize = 20;
let slaAlertStatus = 'ACTIVE';
let resourceHierarchy = { wards: [], rooms: [], beds: [], overview: null };
let nurseAssignmentOptions = { nurses: [], beds: [] };
let nurseOptionsStale = true;
let nurseAssignments = [];

const ADMIN_PAGES = [
  { id: 'overview', title: 'Operations Overview' },
  { id: 'staff', title: 'Staff Management' },
  { id: 'patient-categories', title: 'Patient Categories' },
  { id: 'nurse-assignments', title: 'Nurse Assignments' },
  { id: 'events', title: 'Event Monitoring' },
  { id: 'sla', title: 'Event SLA & Alert Rules' },
  { id: 'recovery', title: 'Event Recovery' },
  { id: 'resources', title: 'Resource Monitoring' },
  { id: 'blood-bank', title: 'Blood Bank & Inventory' },
  { id: 'notifications', title: 'Notification Management' },
  { id: 'audit', title: 'Audit History' },
  { id: 'analytics', title: 'Analytics' },
  { id: 'health', title: 'System Health' }
];

function setupAdminNavigation() {
  const main = document.querySelector('.admin-page');
  const contentGrid = main.querySelector(':scope > .grid');
  const cards = [...contentGrid.children];
  const cardFor = title => cards.find(card => card.querySelector('h2')?.textContent.trim() === title);
  const eventCard = cardFor('Event Failure & Recovery');
  const slaCard = cardFor('Event SLA & Alert Rules');
  const recoveryCard = eventCard.cloneNode(true);
  const recoveryIds = new Map();
  recoveryCard.querySelectorAll('[id]').forEach(element => {
    const originalId = element.id;
    const newId = `recovery-${originalId}`;
    recoveryIds.set(originalId, newId);
    element.id = newId;
  });
  recoveryCard.querySelectorAll('label[for]').forEach(label => {
    label.htmlFor = recoveryIds.get(label.htmlFor) || label.htmlFor;
  });
  recoveryCard.querySelector('h2').textContent = 'Failed event recovery';
  recoveryCard.querySelector('.section-intro').textContent =
    'Review failed processing attempts and safely retry eligible events.';
  recoveryCard.querySelector(`#recovery-filter-status`).value = 'FAILED';
  recoveryCard.querySelector(`#recovery-filter-status`).disabled = true;
  eventCard.querySelector('h2').textContent = 'Event Monitoring';
  eventCard.querySelector('.section-intro').textContent =
    'Monitor event processing status, priority, timestamps, and event details.';

  const pageCards = {
    overview: [],
    staff: [cardFor('Staff accounts')],
    'patient-categories': [cardFor('Patient Categories')],
    'nurse-assignments': [cardFor('Nurse ward responsibilities')],
    events: [eventCard],
    sla: [slaCard],
    recovery: [recoveryCard],
    resources: [
      cardFor('Ward management'), cardFor('Room management'), cardFor('Room-wise bed management'),
      cardFor('Resource availability overview'), cardFor('Resource monitoring')
    ],
    'blood-bank': [cardFor('Blood Bank & Inventory')],
    notifications: [cardFor('Notifications'), cardFor('Notification monitor')],
    audit: [cardFor('Admin audit history')],
    analytics: [cardFor('Event Analytics')],
    health: [cardFor('System health')]
  };
  const statGrid = main.querySelector('.stat-grid');
  const pageHeading = main.querySelector('.page-heading');
  const overviewHealth = document.createElement('section');
  overviewHealth.className = 'card overview-health';
  overviewHealth.innerHTML = `<h2>System health summary</h2>
    <div class="overview-health-grid">
      <span>API <strong data-overview-health="api">Checking…</strong></span>
      <span>MySQL <strong data-overview-health="mysql">Checking…</strong></span>
      <span>Worker <strong data-overview-health="worker">Checking…</strong></span>
      <span>SLA monitor <strong data-overview-health="sla-monitor">Checking…</strong></span>
      <span>Appointment reminders <strong data-overview-health="appointment-reminders">Checking…</strong></span>
      <span>Queue <strong data-overview-health="queue">Checking…</strong></span>
    </div>
    <a href="#health" data-admin-page="health">View system health</a>`;
  const quickLinks = document.createElement('section');
  quickLinks.className = 'card quick-links-card';
  quickLinks.innerHTML = `<h2>Quick access</h2>
    <nav class="quick-links" aria-label="Admin quick access">
      <a href="#staff" data-admin-page="staff"><span aria-hidden="true">♙</span>Manage staff</a>
      <a href="#events" data-admin-page="events"><span aria-hidden="true">◷</span>Monitor events</a>
      <a href="#analytics" data-admin-page="analytics"><span aria-hidden="true">▥</span>View analytics</a>
    </nav>`;
  pageCards.overview.push(overviewHealth, quickLinks);

  const views = new Map();
  for (const page of ADMIN_PAGES) {
    const view = document.createElement('section');
    view.className = 'admin-view';
    view.id = `admin-view-${page.id}`;
    view.setAttribute('aria-label', page.title);
    view.hidden = true;
    const grid = document.createElement('div');
    grid.className = 'grid';
    if (page.id === 'overview') {
      grid.append(pageHeading, statGrid);
    }
    for (const card of pageCards[page.id]) {
      if (card) grid.append(card);
    }
    view.append(grid);
    main.append(view);
    views.set(page.id, view);
  }
  contentGrid.remove();

  const setPage = (id, { closeMenu = true } = {}) => {
    const page = ADMIN_PAGES.find(item => item.id === id) || ADMIN_PAGES[0];
    activeAdminPage = page.id;
    if (page.id === 'nurse-assignments') nurseOptionsStale = true;
    for (const [pageId, view] of views) view.hidden = pageId !== page.id;
    document.querySelector('#admin-current-title').textContent = page.title;
    document.title = `${page.title} · Admin dashboard`;
    document.querySelectorAll('[data-admin-page]').forEach(link => {
      const selected = link.dataset.adminPage === page.id;
      if (selected) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    if (closeMenu) {
      document.querySelector('#admin-sidebar').classList.remove('is-open');
      document.querySelector('#admin-menu-toggle').setAttribute('aria-expanded', 'false');
    }
  };
  const pageFromHash = () => window.location.hash.slice(1);
  const navigate = id => {
    const valid = ADMIN_PAGES.some(page => page.id === id) ? id : 'overview';
    setPage(valid);
    loadAdminSection(valid);
  };
  document.querySelectorAll('[data-admin-page]').forEach(link => {
    link.addEventListener('click', event => {
      event.preventDefault();
      const id = link.dataset.adminPage;
      if (pageFromHash() !== id) history.pushState(null, '', `#${id}`);
      navigate(id);
    });
  });
  window.addEventListener('popstate', () => navigate(pageFromHash()));
  window.addEventListener('hashchange', () => navigate(pageFromHash()));
  document.querySelector('#admin-menu-toggle').addEventListener('click', event => {
    const sidebar = document.querySelector('#admin-sidebar');
    const open = sidebar.classList.toggle('is-open');
    event.currentTarget.setAttribute('aria-expanded', String(open));
  });
  const initialPage = ADMIN_PAGES.some(page => page.id === pageFromHash()) ? pageFromHash() : 'overview';
  if (!pageFromHash()) history.replaceState(null, '', '#overview');
  setPage(initialPage, { closeMenu: false });
}

async function loadAdminPage() {
  try {
    setupAdminNavigation();
    const { user } = await api('/api/auth/staff/me');
    if (user.role !== 'ADMIN') {
      window.location.replace(`/${user.role.toLowerCase().replace('_staff', '')}.html`);
      return;
    }
    window.currentUserId = user.id;
    renderHeader(user, false);
    document.querySelector('#staff-form').addEventListener('submit', createStaff);
    document.querySelector('#admin-patient-category-filters').addEventListener('submit', event => {
      event.preventDefault();
      loadPatientCategoriesSafely();
    });
    document.querySelector('#admin-patient-category-clear').addEventListener('click', () => {
      document.querySelector('#admin-patient-category-filters').reset();
      loadPatientCategoriesSafely();
    });
    document.querySelector('#ward-form').addEventListener('submit', saveWard);
    document.querySelector('#ward-cancel').addEventListener('click', resetWardForm);
    document.querySelector('#room-form').addEventListener('submit', saveRoom);
    document.querySelector('#room-cancel').addEventListener('click', resetRoomForm);
    document.querySelector('#room-filter-ward').addEventListener('change', renderRooms);
    document.querySelector('#bed-form').addEventListener('submit', saveBed);
    document.querySelector('#bed-cancel').addEventListener('click', resetBedForm);
    document.querySelector('#bed-ward-id').addEventListener('change', populateBedFormRooms);
    document.querySelector('#bed-filter-ward').addEventListener('change', () => {
      populateBedFilterRooms();
      selectDefaultBedFilterRoom();
      renderBeds();
    });
    document.querySelector('#bed-filter-room').addEventListener('change', renderBeds);
    document.querySelector('#room-capacity-form').addEventListener('submit', saveRoomCapacity);
    document.querySelector('#nurse-assignment-form').addEventListener('submit', saveNurseAssignment);
    document.querySelector('#nurse-assignment-cancel').addEventListener('click', resetNurseAssignmentForm);
    document.querySelector('#nurse-assignment-ward').addEventListener('change', populateNurseAssignmentRooms);
    document.querySelector('#nurse-assignment-room').addEventListener('change', renderNurseAssignmentBeds);
    document.querySelector('#nurse-assignment-scope').addEventListener('change', refreshNurseAssignmentScope);
    document.querySelector('#nurse-assignment-status-filter').addEventListener('change', () => {
      loadNurseAssignments().catch(error =>
        setMessage(document.querySelector('#page-message'), error.message, 'error'));
    });
    refreshNurseAssignmentScope();
    document.querySelector('#sla-rule-form').addEventListener('submit', saveSlaRule);
    document.querySelector('#sla-rule-add').addEventListener('click', addSlaRule);
    document.querySelector('#sla-event-type').addEventListener('change', () => {
      populateSlaActions(document.querySelector('#sla-event-type').value);
    });
    document.querySelector('#sla-alert-status-filter').addEventListener('change', event => {
      slaAlertStatus = event.currentTarget.value;
      slaAlertsPage = 1;
      loadSlaAlertsSafely();
    });
    document.querySelector('#sla-alert-previous').addEventListener('click', () => {
      if (slaAlertsPage > 1) {
        slaAlertsPage -= 1;
        loadSlaAlertsSafely();
      }
    });
    document.querySelector('#sla-alert-next').addEventListener('click', () => {
      slaAlertsPage += 1;
      loadSlaAlertsSafely();
    });
    document.querySelector('#sla-alert-evaluate').addEventListener('click', evaluateSlaAlerts);
    document.querySelector('#staff-filters').addEventListener('submit', event => {
      event.preventDefault();
      staffPage = 1;
      loadStaffSafely();
    });
    document.querySelector('#staff-clear-filters').addEventListener('click', () => {
      document.querySelector('#staff-filters').reset();
      staffPage = 1;
      loadStaffSafely();
    });
    document.querySelector('#notification-filters').addEventListener('submit', event => {
      event.preventDefault();
      notificationPage = 1;
      loadNotificationDeliverySafely();
    });
    document.querySelector('#notification-clear-filters').addEventListener('click', () => {
      document.querySelector('#notification-filters').reset();
      notificationPage = 1;
      loadNotificationDeliverySafely();
    });
    document.querySelector('#notification-previous').addEventListener('click', () => {
      if (notificationPage > 1) {
        notificationPage -= 1;
        loadNotificationDeliverySafely();
      }
    });
    document.querySelector('#notification-next').addEventListener('click', () => {
      notificationPage += 1;
      loadNotificationDeliverySafely();
    });
    document.querySelector('#audit-previous').addEventListener('click', () => {
      if (auditPage > 1) {
        auditPage -= 1;
        loadAuditSafely();
      }
    });
    document.querySelector('#audit-next').addEventListener('click', () => {
      auditPage += 1;
      loadAuditSafely();
    });
    document.querySelector('#analytics-filters').addEventListener('submit', event => {
      event.preventDefault();
      selectedAnalyticsRange = 'custom';
      updateAnalyticsRangeButtons();
      loadAnalyticsSafely();
    });
    document.querySelectorAll('[data-range]').forEach(button => button.addEventListener('click', () => {
      selectedAnalyticsRange = button.dataset.range;
      document.querySelector('.analytics-custom-range').hidden = selectedAnalyticsRange !== 'custom';
      updateAnalyticsRangeButtons();
      if (selectedAnalyticsRange !== 'custom') loadAnalyticsSafely();
    }));
    updateAnalyticsRangeButtons();
    document.querySelector('#event-filters').addEventListener('submit', event => {
      event.preventDefault();
      historyPage = 1;
      loadEventsSafely();
    });
    document.querySelector('#clear-filters').addEventListener('click', () => {
      document.querySelector('#event-filters').reset();
      historyPage = 1;
      loadEventsSafely();
    });
    document.querySelector('#history-previous').addEventListener('click', () => {
      if (historyPage > 1) {
        historyPage -= 1;
        loadEventsSafely();
      }
    });
    document.querySelector('#history-next').addEventListener('click', () => {
      historyPage += 1;
      loadEventsSafely();
    });
    document.querySelector('#recovery-event-filters').addEventListener('submit', event => {
      event.preventDefault();
      recoveryPage = 1;
      loadEventsSafely(true);
    });
    document.querySelector('#recovery-clear-filters').addEventListener('click', () => {
      document.querySelector('#recovery-event-filters').reset();
      document.querySelector('#recovery-filter-status').value = 'FAILED';
      recoveryPage = 1;
      loadEventsSafely(true);
    });
    document.querySelector('#recovery-history-previous').addEventListener('click', () => {
      if (recoveryPage > 1) {
        recoveryPage -= 1;
        loadEventsSafely(true);
      }
    });
    document.querySelector('#recovery-history-next').addEventListener('click', () => {
      recoveryPage += 1;
      loadEventsSafely(true);
    });
    document.querySelector('#staff-previous').addEventListener('click', () => {
      if (staffPage > 1) {
        staffPage -= 1;
        loadStaffSafely();
      }
    });
    document.querySelector('#staff-next').addEventListener('click', () => {
      staffPage += 1;
      loadStaffSafely();
    });
    document.querySelector('#admin-detail-close').addEventListener('click', () => {
      document.querySelector('#admin-detail-dialog').close();
    });
    await loadAdminSection(activeAdminPage);
    HospitalApp.connectLiveUpdates(false, scheduleAdminRefresh, { skipInitialRefresh: true });
  } catch (error) {
    setMessage(document.querySelector('#page-message'), error.message, 'error');
  }
}

const ADMIN_SECTION_TASKS = {
  overview: [
    [loadSummary, '#page-message', 0],
    [loadSystemHealth, '#system-health', 0]
  ],
  staff: [[loadStaff, '#staff-body', 7]],
  'patient-categories': [[loadPatientCategories, '#admin-patient-categories-body', 5]],
  'nurse-assignments': [[loadNurseAssignments, '#nurse-assignments-body', 8]],
  events: [[loadEvents, '#events-body', 15]],
  recovery: [[() => loadEvents(true), '#recovery-events-body', 15]],
  sla: [
    [loadSlaRules, '#sla-rules-body', 8],
    [loadSlaAlerts, '#sla-alerts-body', 8]
  ],
  resources: [[loadResources, '#resources-body', 6]],
  'blood-bank': [[loadBloodBankAdmin, '#admin-blood-inventory-body', 5]],
  notifications: [
    [loadNotifications, '#notifications', 0],
    [loadNotificationDelivery, '#notification-delivery-body', 8]
  ],
  audit: [[loadAudit, '#audit-body', 7]],
  analytics: [[loadAnalyticsSafely, '#analytics-period', 0]],
  health: [[loadSystemHealth, '#system-health', 0]]
};

let activeAdminPage = 'overview';
let adminSectionRefreshing = false;
let adminSectionPending = false;
let adminRefreshTimer = null;
let adminRefreshLastAt = 0;
const ADMIN_REFRESH_MIN_INTERVAL_MS = 1500;

async function runAdminTask(load, selector, columns) {
  try {
    await load();
  } catch (error) {
    const target = document.querySelector(selector);
    if (target?.tagName === 'TBODY') {
      target.innerHTML = `<tr><td colspan="${columns}" class="empty">${escapeHtml(error.message)}</td></tr>`;
    } else if (selector === '#system-health') {
      target.querySelectorAll('[data-health]').forEach(item => {
        item.textContent = 'Unable to verify';
        item.dataset.status = 'error';
      });
    } else if (target) {
      target.textContent = error.message;
    }
    setMessage(document.querySelector('#page-message'), error.message, 'error');
  }
}

// Only the visible section is loaded: hidden views previously fetched dozens
// of endpoints on every live update, which is what made the dashboard crawl.
async function loadAdminSection(pageId) {
  const tasks = ADMIN_SECTION_TASKS[pageId] || [];
  await Promise.all(tasks.map(([load, selector, columns]) => runAdminTask(load, selector, columns)));
}

function refreshActiveAdminSection() {
  if (adminSectionRefreshing) {
    adminSectionPending = true;
    return;
  }
  adminSectionRefreshing = true;
  loadAdminSection(activeAdminPage).finally(() => {
    adminSectionRefreshing = false;
    if (adminSectionPending) {
      adminSectionPending = false;
      refreshActiveAdminSection();
    }
  });
}

// Leading + trailing throttle: bursts of live updates (one event publishes
// several update types) collapse into at most one refresh per interval.
function scheduleAdminRefresh() {
  if (adminRefreshTimer) return;
  const wait = Math.max(0, adminRefreshLastAt + ADMIN_REFRESH_MIN_INTERVAL_MS - Date.now());
  if (wait === 0) {
    adminRefreshLastAt = Date.now();
    refreshActiveAdminSection();
    return;
  }
  adminRefreshTimer = setTimeout(() => {
    adminRefreshTimer = null;
    adminRefreshLastAt = Date.now();
    refreshActiveAdminSection();
  }, wait);
}

async function loadBloodBankAdmin() {
  const [summary, requestsData] = await Promise.all([
    api('/api/blood-bank/inventory/summary'),
    api('/api/blood-bank/requests')
  ]);

  const availableEl = document.querySelector('[data-blood-stat="available"]');
  const lowStockEl = document.querySelector('[data-blood-stat="low-stock"]');
  const expiringEl = document.querySelector('[data-blood-stat="expiring"]');
  const activeReqEl = document.querySelector('[data-blood-stat="active-requests"]');

  const reqs = requestsData.requests || [];
  const terminalStatuses = ['COMPLETED', 'REJECTED', 'CANCELLED'];
  const activeRequests = reqs.filter(r => !terminalStatuses.includes(r.status));

  if (availableEl) availableEl.textContent = summary.totals?.available ?? '0';
  if (lowStockEl) lowStockEl.textContent = (summary.lowStock || []).length;
  if (expiringEl) expiringEl.textContent = summary.totals?.expiring_soon ?? '0';
  if (activeReqEl) activeReqEl.textContent = activeRequests.length;

  const invBody = document.querySelector('#admin-blood-inventory-body');
  if (invBody) {
    const units = summary.stockByGroup || [];
    invBody.innerHTML = units.length ? units.map(row => {
      const available = Number(row.available) || 0;
      return `<tr>
        <td><strong>${escapeHtml(formatBloodGroup(row.blood_group))}</strong></td>
        <td>${escapeHtml(String(row.component_type).replaceAll('_', ' '))}</td>
        <td><strong>${available}</strong></td>
        <td>${Number(row.reserved) || 0}</td>
        <td>${available < 3 ? '<span class="badge badge-FAILED">Low Stock</span>' : '<span class="badge badge-PROCESSED">Adequate</span>'}</td>
      </tr>`;
    }).join('') : '<tr><td colspan="5" class="empty">No blood units in inventory.</td></tr>';
  }

  const reqBody = document.querySelector('#admin-blood-requests-body');
  if (reqBody) {
    reqBody.innerHTML = activeRequests.length ? activeRequests.slice(0, 15).map(req => {
      const isUrgent = ['URGENT', 'STAT'].includes(req.urgency);
      return `<tr>
        <td><strong>${escapeHtml(req.request_code)}</strong><br><small>#${req.id}</small></td>
        <td>${escapeHtml(req.patient_name)}<br><small>${escapeHtml(req.patient_code)}</small></td>
        <td>${escapeHtml(formatBloodGroup(req.blood_group))} · ${escapeHtml(String(req.component_type).replaceAll('_', ' '))} (${req.quantity} ${escapeHtml(req.unit_of_measure)})</td>
        <td><span class="badge ${isUrgent ? 'badge-FAILED' : 'badge-PROCESSING'}">${escapeHtml(req.urgency)}</span></td>
        <td><span class="badge badge-${req.status === 'COMPLETED' ? 'PROCESSED' : (req.status === 'REJECTED' ? 'FAILED' : 'PENDING')}">${escapeHtml(req.status.replaceAll('_', ' '))}</span></td>
        <td>${req.sample_barcode ? `<code>${escapeHtml(req.sample_barcode)}</code>` : '<span class="subtle">—</span>'}</td>
        <td>${req.blood_group_confirmed ? `${escapeHtml(formatBloodGroup(req.blood_group_confirmed))} (${escapeHtml(String(req.crossmatch_result || '—').replaceAll('_', ' '))})` : '<span class="subtle">Pending</span>'}</td>
        <td>${formatDateTimeIST(req.created_at)}</td>
      </tr>`;
    }).join('') : '<tr><td colspan="8" class="empty">No active blood requests right now.</td></tr>';
  }
}

function populateSlaActions(eventType, selected = '') {
  const select = document.querySelector('#sla-completion-action');
  const actions = slaConfig?.actionsByEventType[eventType] || [];
  select.innerHTML = actions.map(action =>
    `<option value="${escapeHtml(action)}">${escapeHtml(action.replaceAll('_', ' '))}</option>`
  ).join('');
  if (selected && actions.includes(selected)) select.value = selected;
}

function populateSlaEventTypes(selected = '', editingId = '') {
  const select = document.querySelector('#sla-event-type');
  const existingTypes = new Set((slaConfig?.rules || [])
    .filter(rule => String(rule.id) !== String(editingId))
    .map(rule => rule.event_type));
  select.innerHTML = (slaConfig?.eventTypes || []).map(eventType =>
    `<option value="${escapeHtml(eventType)}" ${existingTypes.has(eventType) ? 'disabled' : ''}>${escapeHtml(eventType.replaceAll('_', ' '))}</option>`
  ).join('');
  if (selected) select.value = selected;
  populateSlaActions(select.value);
}

function renderSlaRules(rules) {
  const body = document.querySelector('#sla-rules-body');
  body.innerHTML = rules.length ? rules.map(rule => {
    const alertCount = Number(rule.alert_count) || 0;
    const activeAlertCount = Number(rule.active_alert_count) || 0;
    const hasAlerts = alertCount > 0;
    return `<tr>
    <td>${escapeHtml(rule.event_type.replaceAll('_', ' '))}</td>
    <td>${escapeHtml(rule.completion_action.replaceAll('_', ' '))}</td>
    <td>${escapeHtml(rule.time_limit_minutes)} min</td>
    <td>${escapeHtml(rule.responsible_role)}</td>
    <td>First: +${escapeHtml(rule.first_alert_delay_minutes)} min · Every ${escapeHtml(rule.reminder_interval_minutes)} min · Max ${escapeHtml(rule.max_reminders)}
      <br><small>${activeAlertCount} active / ${alertCount} total alerts</small></td>
    <td>${escapeHtml(rule.escalation_role || 'None')}</td>
    <td><span class="badge badge-${rule.enabled ? 'PROCESSED' : 'PENDING'}">${rule.enabled ? 'Enabled' : 'Disabled'}</span></td>
    <td class="event-actions"><button class="button-small button-secondary" type="button" data-edit-sla-rule="${escapeHtml(rule.id)}">Edit</button>
      <button class="button-small button-secondary" type="button" data-toggle-sla-rule="${escapeHtml(rule.id)}" data-enabled="${rule.enabled ? 'false' : 'true'}">${rule.enabled ? 'Disable' : 'Enable'}</button>
      <button class="button-small button-secondary" type="button" data-delete-sla-rule="${escapeHtml(rule.id)}" ${hasAlerts ? 'disabled' : ''} title="${hasAlerts ? `This rule has ${alertCount} generated alert(s); disable it instead of deleting.` : 'Delete this rule.'}">Delete</button></td>
  </tr>`;
  }).join('') : '<tr><td colspan="8" class="empty">No SLA rules are configured.</td></tr>';
  body.querySelectorAll('[data-edit-sla-rule]').forEach(button => {
    button.addEventListener('click', () => editSlaRule(button.dataset.editSlaRule));
  });
  body.querySelectorAll('[data-toggle-sla-rule]').forEach(button => {
    button.addEventListener('click', () => toggleSlaRule(
      button.dataset.toggleSlaRule, button.dataset.enabled === 'true'));
  });
  body.querySelectorAll('[data-delete-sla-rule]').forEach(button => {
    button.addEventListener('click', () => deleteSlaRule(button.dataset.deleteSlaRule));
  });
}

async function loadSlaRules() {
  slaConfig = await api('/api/admin/sla-rules');
  const roleOptions = slaConfig.roles.map(role =>
    `<option value="${escapeHtml(role)}">${escapeHtml(role.replaceAll('_', ' '))}</option>`
  ).join('');
  document.querySelector('#sla-responsible-role').innerHTML = roleOptions;
  document.querySelector('#sla-escalation-role').innerHTML =
    '<option value="">No escalation</option>' + roleOptions;
  populateSlaEventTypes();
  renderSlaRules(slaConfig.rules);
}

function loadSlaAlertsSafely() {
  loadSlaAlerts().catch(error => {
    document.querySelector('#sla-alerts-body').innerHTML =
      `<tr><td colspan="8" class="empty">${escapeHtml(error.message)}</td></tr>`;
    setMessage(document.querySelector('#sla-alert-message'), error.message, 'error');
  });
}

async function loadSlaAlerts() {
  const params = new URLSearchParams({
    status: slaAlertStatus,
    page: slaAlertsPage,
    pageSize: slaAlertPageSize
  });
  const data = await api(`/api/admin/sla-alerts?${params}`);
  const stats = data.stats || {};
  document.querySelectorAll('[data-sla-stat]').forEach(node => {
    node.textContent = stats[node.dataset.slaStat] ?? 0;
  });
  const stateClasses = {
    OVERDUE: 'FAILED', ESCALATED: 'CRITICAL', CLOSED: 'PENDING',
    COMPLETED: 'PROCESSED', EXHAUSTED: 'PENDING'
  };
  const body = document.querySelector('#sla-alerts-body');
  body.innerHTML = data.alerts.length ? data.alerts.map(alert => `<tr>
    <td>#${escapeHtml(alert.id)}</td>
    <td>#${escapeHtml(alert.event_id)}<br><small>${escapeHtml(String(alert.event_type || '').replaceAll('_', ' '))}</small></td>
    <td>${escapeHtml(String(alert.completion_action || '').replaceAll('_', ' '))}<br><small>${escapeHtml(alert.responsible_role || '')}</small></td>
    <td>${formatDateTimeIST(alert.deadline_at)}${alert.completed_at ? `<br><small>Completed ${formatDateTimeIST(alert.completed_at)}</small>` : ''}</td>
    <td>${escapeHtml(alert.alert_count)} / ${escapeHtml(alert.reminders_sent)}</td>
    <td>${formatDateTimeIST(alert.next_alert_at)}</td>
    <td><span class="badge badge-${stateClasses[alert.state] || 'PROCESSING'}">${escapeHtml(alert.state)}</span></td>
    <td><button class="button-small button-secondary" type="button" data-view-sla-alert="${escapeHtml(alert.id)}">History</button></td>
  </tr>`).join('') : '<tr><td colspan="8" class="empty">No SLA alerts match this filter.</td></tr>';
  document.querySelector('#sla-alert-page-info').textContent =
    `${data.pagination.total} alerts · Page ${data.pagination.page} of ${Math.max(data.pagination.totalPages, 1)}`;
  document.querySelector('#sla-alert-previous').disabled = data.pagination.page <= 1;
  document.querySelector('#sla-alert-next').disabled = data.pagination.page >= data.pagination.totalPages;
  body.querySelectorAll('[data-view-sla-alert]').forEach(button => {
    button.addEventListener('click', () => loadSlaAlertDetail(button.dataset.viewSlaAlert)
      .catch(error => setMessage(document.querySelector('#sla-alert-message'), error.message, 'error')));
  });
}

async function toggleSlaRule(id, enabled) {
  const message = document.querySelector('#sla-rule-list-message');
  try {
    const result = await api(`/api/admin/sla-rules/${encodeURIComponent(id)}/enabled`, {
      method: 'PATCH', body: JSON.stringify({ enabled })
    });
    setMessage(message, result.message, 'success');
    await Promise.all([loadSlaRules(), loadSlaAlerts()]);
  } catch (error) {
    setMessage(message, error.message, 'error');
  }
}

async function deleteSlaRule(id) {
  if (!window.confirm('Delete this SLA rule? Rules with generated alert history cannot be deleted; disable them instead.')) return;
  const message = document.querySelector('#sla-rule-list-message');
  try {
    const result = await api(`/api/admin/sla-rules/${encodeURIComponent(id)}`, { method: 'DELETE' });
    setMessage(message, result.message, 'success');
    await Promise.all([loadSlaRules(), loadSlaAlerts()]);
  } catch (error) {
    setMessage(message, error.message, 'error');
  }
}

async function evaluateSlaAlerts() {
  const button = document.querySelector('#sla-alert-evaluate');
  const message = document.querySelector('#sla-alert-message');
  button.disabled = true;
  try {
    const result = await api('/api/admin/sla-alerts/evaluate', { method: 'POST' });
    setMessage(message, result.message, 'success');
    await Promise.all([loadSlaRules(), loadSlaAlerts()]);
  } catch (error) {
    setMessage(message, error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

async function loadSlaAlertDetail(id) {
  const { alert, history } = await api(`/api/admin/sla-alerts/${encodeURIComponent(id)}`);
  document.querySelector('#admin-detail-title').textContent = `SLA alert #${alert.id}`;
  document.querySelector('#admin-detail-subtitle').textContent =
    `${String(alert.event_type || '').replaceAll('_', ' ')} · Event #${alert.event_id}`;
  document.querySelector('#admin-detail-content').innerHTML = `<div class="workflow-details admin-detail-grid">
    <div class="workflow-detail"><strong>Event</strong><span>#${escapeHtml(alert.event_id)}</span></div>
    <div class="workflow-detail"><strong>Rule event type</strong><span>${escapeHtml(String(alert.event_type || '').replaceAll('_', ' '))}</span></div>
    <div class="workflow-detail"><strong>Completion action</strong><span>${escapeHtml(String(alert.completion_action || '').replaceAll('_', ' '))}</span></div>
    <div class="workflow-detail"><strong>Responsible role</strong><span>${escapeHtml(alert.responsible_role || '—')}</span></div>
    <div class="workflow-detail"><strong>State</strong><span>${escapeHtml(alert.state)}</span></div>
    <div class="workflow-detail"><strong>Rule status</strong><span>${alert.rule_enabled ? 'Enabled' : 'Disabled'}</span></div>
    <div class="workflow-detail"><strong>Deadline (IST)</strong><span>${formatDateTimeIST(alert.deadline_at)}</span></div>
    <div class="workflow-detail"><strong>Alerts / reminders</strong><span>${escapeHtml(alert.alert_count)} / ${escapeHtml(alert.reminders_sent)}</span></div>
    <div class="workflow-detail"><strong>Next alert (IST)</strong><span>${formatDateTimeIST(alert.next_alert_at)}</span></div>
    <div class="workflow-detail"><strong>Escalated at (IST)</strong><span>${formatDateTimeIST(alert.escalated_at)}</span></div>
    <div class="workflow-detail"><strong>Completed at (IST)</strong><span>${formatDateTimeIST(alert.completed_at)}</span></div>
    <div class="workflow-detail"><strong>Closed at (IST)</strong><span>${formatDateTimeIST(alert.closed_at)}</span></div>
    <section class="admin-detail-wide"><h3>Alert notification history</h3>
      ${history.length ? `<div class="table-wrap"><table><thead><tr><th>Sequence</th><th>Alert type</th><th>Recipient role</th><th>Notified at (IST)</th></tr></thead><tbody>
        ${history.map(item => `<tr><td>${escapeHtml(item.sequence_number)}</td><td>${escapeHtml(item.alert_type)}</td>
          <td>${escapeHtml(item.recipient_role)}</td><td>${formatDateTimeIST(item.notified_at)}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="empty">No alert notifications are recorded for this alert.</p>'}
    </section>
  </div>`;
  document.querySelector('#admin-detail-dialog').showModal();
}

function editSlaRule(id) {
  const rule = slaConfig.rules.find(item => String(item.id) === String(id));
  if (!rule) return;
  document.querySelector('#sla-rule-form button[type="submit"]').disabled = false;
  document.querySelector('#sla-rule-id').value = rule.id;
  populateSlaEventTypes(rule.event_type, rule.id);
  populateSlaActions(rule.event_type, rule.completion_action);
  document.querySelector('#sla-time-limit').value = rule.time_limit_minutes;
  document.querySelector('#sla-responsible-role').value = rule.responsible_role;
  document.querySelector('#sla-first-alert').value = rule.first_alert_delay_minutes;
  document.querySelector('#sla-reminder-interval').value = rule.reminder_interval_minutes;
  document.querySelector('#sla-max-reminders').value = rule.max_reminders;
  document.querySelector('#sla-escalation-role').value = rule.escalation_role || '';
  document.querySelector('#sla-enabled').value = rule.enabled ? 'true' : 'false';
  setMessage(document.querySelector('#sla-rule-message'), `Editing ${rule.event_type.replaceAll('_', ' ')}.`, 'info');
}

function addSlaRule() {
  const form = document.querySelector('#sla-rule-form');
  form.reset();
  document.querySelector('#sla-rule-id').value = '';
  const firstUnused = slaConfig.eventTypes.find(eventType =>
    !slaConfig.rules.some(rule => rule.event_type === eventType)
  );
  document.querySelector('#sla-rule-form button[type="submit"]').disabled = !firstUnused;
  populateSlaEventTypes(firstUnused || '');
  document.querySelector('#sla-time-limit').value = 60;
  document.querySelector('#sla-first-alert').value = 0;
  document.querySelector('#sla-reminder-interval').value = 60;
  document.querySelector('#sla-max-reminders').value = 2;
  document.querySelector('#sla-enabled').value = 'true';
  setMessage(document.querySelector('#sla-rule-message'),
    firstUnused ? 'Configure a new supported event or workflow-stage rule.' : 'All supported event types already have a rule.', 'info');
}

async function saveSlaRule(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const values = Object.fromEntries(new FormData(form));
  const id = values.id;
  const body = {
    eventType: values.eventType,
    completionAction: values.completionAction,
    timeLimitMinutes: Number(values.timeLimitMinutes),
    responsibleRole: values.responsibleRole,
    firstAlertDelayMinutes: Number(values.firstAlertDelayMinutes),
    reminderIntervalMinutes: Number(values.reminderIntervalMinutes),
    maxReminders: Number(values.maxReminders),
    escalationRole: values.escalationRole || null,
    enabled: values.enabled === 'true'
  };
  const message = document.querySelector('#sla-rule-message');
  try {
    if (id) {
      await api(`/api/admin/sla-rules/${encodeURIComponent(id)}`, {
        method: 'PUT', body: JSON.stringify(body)
      });
    } else {
      await api('/api/admin/sla-rules', { method: 'POST', body: JSON.stringify(body) });
    }
    setMessage(message, 'Event SLA rule saved.', 'success');
    await Promise.all([loadSlaRules(), loadSlaAlerts()]);
  } catch (error) {
    setMessage(message, error.message, 'error');
  }
}

async function loadNotifications() {
  const { notifications } = await api('/api/notifications?unread=true');
  const container = document.querySelector('#notifications');
  if (!notifications.length) {
    container.innerHTML = '<div class="empty">You are up to date.</div>';
    return;
  }
  container.innerHTML = notifications.slice(0, 8).map(item => `<article class="notification unread">
    <div><strong>${escapeHtml(item.title)}</strong><p>${escapeHtml(item.message)}</p>
      <small>${formatDateTimeIST(item.created_at)} · Email: ${escapeHtml(item.email_status)} (${item.email_attempts} attempts)</small></div>
    <div class="notification-actions">
      ${item.email_retry_allowed ? `<button class="button-small" data-retry-notification="${item.id}">Retry email</button>` : ''}
      <button class="button-small button-secondary" data-admin-read="${item.id}">Mark read</button>
    </div>
  </article>`).join('');
  container.querySelectorAll('[data-admin-read]').forEach(button => button.addEventListener('click', async () => {
    try {
      await api(`/api/notifications/${button.dataset.adminRead}/read`, { method: 'PATCH' });
      await loadNotifications();
    } catch (error) {
      setMessage(document.querySelector('#page-message'), error.message, 'error');
    }
  }));
  container.querySelectorAll('[data-retry-notification]').forEach(button => button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const result = await api(`/api/admin/notifications/${button.dataset.retryNotification}/retry-email`, { method: 'POST' });
      setMessage(document.querySelector('#page-message'), result.message, result.emailDelivery.status === 'SENT' ? 'success' : 'error');
      await Promise.all([loadNotifications(), loadNotificationDelivery(), loadSummary()]);
    } catch (error) {
      setMessage(document.querySelector('#page-message'), error.message, 'error');
      button.disabled = false;
    }
  }));
}

async function loadNotificationDelivery() {
  const params = new URLSearchParams(new FormData(document.querySelector('#notification-filters')));
  for (const [key, value] of [...params.entries()]) {
    if (!value) params.delete(key);
  }
  params.set('page', notificationPage);
  params.set('pageSize', tablePageSize);
  const { notifications, pagination } = await api(`/api/admin/notifications?${params}`);
  const body = document.querySelector('#notification-delivery-body');
  body.innerHTML = notifications.length ? notifications.map(item => `<tr>
    <td>#${escapeHtml(item.notification_ref)}</td>
    <td>${escapeHtml(item.recipient_role)}</td>
    <td>#${item.event_id}</td>
    <td>${escapeHtml(item.event_type.replaceAll('_', ' '))}</td>
    <td><span class="badge badge-${escapeHtml(item.delivery_status)}">${escapeHtml(item.delivery_status)}</span></td>
    <td>${item.attempts === null ? 'Not tracked' : escapeHtml(item.attempts)}</td>
    <td>${formatDateTimeIST(item.created_at)}<br><small>Last attempt ${formatDateTimeIST(item.last_attempt_at)}</small></td>
    <td><button class="button-small button-secondary" data-view-notification="${escapeHtml(item.notification_ref)}">View details</button>
      ${item.retry_allowed ? `<br><button class="button-small" data-retry-delivery="${item.id}">Retry email</button>` : ''}</td>
  </tr>`).join('') : '<tr><td colspan="8" class="empty">No notifications match these filters.</td></tr>';
  document.querySelector('#notification-page-info').textContent =
    `${pagination.total} notifications · Page ${pagination.page} of ${Math.max(pagination.totalPages, 1)}`;
  document.querySelector('#notification-previous').disabled = pagination.page <= 1;
  document.querySelector('#notification-next').disabled = pagination.page >= pagination.totalPages;
  body.querySelectorAll('[data-view-notification]').forEach(button =>
    button.addEventListener('click', () => {
      const notification = notifications.find(item => item.notification_ref === button.dataset.viewNotification);
      if (!notification) return;
      document.querySelector('#admin-detail-title').textContent =
        `Notification ${notification.notification_ref}`;
      document.querySelector('#admin-detail-subtitle').textContent =
        `Event #${notification.event_id} · ${notification.event_type.replaceAll('_', ' ')}`;
      document.querySelector('#admin-detail-content').innerHTML = `<div class="workflow-details admin-detail-grid">
        <div class="workflow-detail"><strong>Recipient role</strong><span>${escapeHtml(notification.recipient_role)}</span></div>
        <div class="workflow-detail"><strong>Delivery status</strong><span>${escapeHtml(notification.delivery_status)}</span></div>
        <div class="workflow-detail"><strong>Attempts</strong><span>${notification.attempts === null ? 'Not tracked' : escapeHtml(notification.attempts)}</span></div>
        <div class="workflow-detail"><strong>Created at (IST)</strong><span>${formatDateTimeIST(notification.created_at)}</span></div>
        <div class="workflow-detail"><strong>Last attempt (IST)</strong><span>${formatDateTimeIST(notification.last_attempt_at)}</span></div>
        <div class="workflow-detail"><strong>Delivered at (IST)</strong><span>${formatDateTimeIST(notification.delivered_at)}</span></div>
        ${notification.delivery_status === 'FAILED'
          ? '<div class="workflow-detail admin-detail-wide"><strong>Failure reason</strong><span>The current notification schema does not persist SMTP failure details.</span></div>' : ''}
      </div>`;
      document.querySelector('#admin-detail-dialog').showModal();
    })
  );
  body.querySelectorAll('[data-retry-delivery]').forEach(button => button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const result = await api(`/api/admin/notifications/${button.dataset.retryDelivery}/retry-email`, { method: 'POST' });
      setMessage(document.querySelector('#page-message'), result.message, result.emailDelivery.status === 'SENT' ? 'success' : 'error');
      await Promise.all([loadNotificationDelivery(), loadNotifications(), loadSummary()]);
    } catch (error) {
      setMessage(document.querySelector('#page-message'), error.message, 'error');
      button.disabled = false;
    }
  }));
}

function loadNotificationDeliverySafely() {
  loadNotificationDelivery().catch(error => {
    document.querySelector('#notification-page-info').textContent = 'Notification records could not be loaded.';
    document.querySelector('#notification-delivery-body').innerHTML =
      `<tr><td colspan="8" class="empty">${escapeHtml(error.message)}</td></tr>`;
    setMessage(document.querySelector('#page-message'), error.message, 'error');
  });
}

async function loadSummary() {
  const {
    counts, beds, resourceCategories, ambulanceStatuses, doctorAvailability,
    bloodInventory, notificationDelivery
  } = await api('/api/admin/summary');
  const averageTime = counts.average_processing_ms === null || counts.average_processing_ms === undefined
    ? '—'
    : `${(Number(counts.average_processing_ms) / 1000).toFixed(2)} s`;
  const values = {
    total: counts.total_events || 0,
    'total-staff': counts.total_staff || 0,
    'active-staff': counts.active_staff || 0,
    patients: counts.registered_patients || 0,
    processed: counts.processed_events || 0,
    pending: counts.pending_events || 0,
    processing: counts.processing_events || 0,
    failed: counts.failed_events || 0,
    unresolved: counts.active_events || 0,
    emergencies: counts.active_emergencies || 0,
    'available-beds': beds.available_beds || 0,
    'occupied-beds': beds.occupied_beds || 0,
    'average-time': averageTime,
    'notification-rate': notificationDelivery.success_rate === null
      ? '—'
      : `${Number(notificationDelivery.success_rate).toFixed(1)}%`,
    'notification-sent': notificationDelivery.delivered || 0,
    'notification-failed': notificationDelivery.failed || 0,
    'active-doctors': counts.active_doctor_accounts || 0
  };
  for (const [key, value] of Object.entries(values)) {
    const element = document.querySelector(`[data-stat="${key}"]`);
    if (element) element.textContent = value;
  }
  const resourceSummary = document.querySelector('#resource-summary');
  resourceSummary.innerHTML = resourceCategories.length
    ? resourceCategories.map(item => `<div class="resource">
        <strong>${escapeHtml(item.category)} · ${escapeHtml(item.quantity)}</strong>
        <span>Current inventory · Updated ${formatDateTimeIST(item.updated_at)}</span>
      </div>`).join('')
    : '<div class="empty">No resource inventory is configured.</div>';
  resourceSummary.innerHTML += `<div class="resource"><strong>Doctor availability</strong>
    <span>${doctorAvailability.length
      ? doctorAvailability.map(item => `${escapeHtml(item.status)}: ${escapeHtml(item.count)} · updated ${formatDateTimeIST(item.updated_at)}`).join('<br>')
      : 'No doctor availability records. Active doctor account totals are shown separately.'}</span>
  </div><div class="resource"><strong>Ambulance status</strong>
    <span>${ambulanceStatuses.length
      ? ambulanceStatuses.map(item => `${escapeHtml(item.status)}: ${escapeHtml(item.count)} · updated ${formatDateTimeIST(item.updated_at)}`).join('<br>')
      : 'No ambulance records are configured.'}</span>
  </div><div class="resource"><strong>Blood inventory</strong>
    <span>${bloodInventory.length
      ? bloodInventory.map(item => `${escapeHtml(item.blood_group.replaceAll('_', ' '))}: ${escapeHtml(item.units_available)} units · updated ${formatDateTimeIST(item.updated_at)}`).join('<br>')
      : 'No blood inventory records are configured.'}</span>
  </div>`;
}

async function loadSystemHealth() {
  const health = await api('/api/admin/system-health');
  const checks = {
    api: health.api,
    mysql: health.mysql,
    worker: health.worker.running
      ? health.worker.processing ? 'running · processing' : 'running · idle'
      : 'not started',
    'sla-monitor': health.worker.slaMonitoring ? 'running' : 'not started',
    'appointment-reminders': health.worker.appointmentReminderMonitoring ? 'running' : 'not started',
    queue: `${health.queue.queued} queued · ${health.queue.processing} processing · ${health.queue.failed} failed`,
    notifications: health.notificationEmail === 'configured'
      ? 'email configured' : 'email not configured'
  };
  for (const [name, value] of Object.entries(checks)) {
    const element = document.querySelector(`[data-health="${name}"]`);
    element.textContent = value;
    element.dataset.status = name === 'api' || name === 'mysql'
      ? value === 'available' ? 'ok' : 'error'
      : 'info';
    const overviewValue = document.querySelector(`[data-overview-health="${name}"]`);
    if (overviewValue) overviewValue.textContent = value;
  }
}

function loadAuditSafely() {
  loadAudit().catch(error => {
    document.querySelector('#audit-page-info').textContent = 'Audit history could not be loaded.';
    document.querySelector('#audit-body').innerHTML =
      `<tr><td colspan="7" class="empty">${escapeHtml(error.message)}</td></tr>`;
    setMessage(document.querySelector('#page-message'), error.message, 'error');
  });
}

async function loadAudit() {
  const { activities, pagination } = await api(
    `/api/admin/audit?page=${auditPage}&pageSize=${tablePageSize}`
  );
  document.querySelector('#audit-body').innerHTML = activities.length
    ? activities.map(item => `<tr>
        <td>${escapeHtml(item.id)}</td><td>${escapeHtml(item.actor)}</td>
        <td>${escapeHtml(item.actor_role)}</td><td>${escapeHtml(item.action.replaceAll('_', ' '))}</td>
        <td>${item.related_id ? `#${escapeHtml(item.related_id)}` : '—'}</td>
        <td>${formatDateTimeIST(item.created_at)}</td><td>${escapeHtml(item.details || '—')}</td>
      </tr>`).join('')
    : '<tr><td colspan="7" class="empty">No audit activity has been recorded yet.</td></tr>';
  document.querySelector('#audit-page-info').textContent =
    `${pagination.total} records · Page ${pagination.page} of ${Math.max(pagination.totalPages, 1)}`;
  document.querySelector('#audit-previous').disabled = pagination.page <= 1;
  document.querySelector('#audit-next').disabled = pagination.page >= pagination.totalPages;
}

async function loadAnalytics() {
  const range = analyticsDateRange();
  const periodDays = Math.round((Date.parse(`${range.endDate}T00:00:00Z`) -
    Date.parse(`${range.startDate}T00:00:00Z`)) / 86400000) + 1;
  const previousEndDate = shiftIsoDate(range.startDate, -1);
  const previousStartDate = shiftIsoDate(previousEndDate, -periodDays + 1);
  const interval = periodDays <= 2 ? 'hour' : 'day';
  const params = new URLSearchParams({
    ...range,
    previousStartDate,
    previousEndDate,
    interval
  });
  const requestId = ++analyticsRequestId;
  document.querySelector('#analytics-period').textContent = 'Loading selected-period analytics…';
  document.querySelectorAll('.chart-container').forEach(chart => { chart.textContent = 'Loading chart…'; });
  const [data, health] = await Promise.all([
    api(`/api/admin/analytics?${params}`),
    api('/api/admin/system-health').catch(error => ({
      api: 'unavailable',
      mysql: 'unavailable',
      worker: { running: false },
      healthError: error.message
    }))
  ]);
  if (requestId !== analyticsRequestId) return;
  renderAnalytics(data, health);
}

function loadAnalyticsSafely() {
  loadAnalytics().catch(error => {
    document.querySelector('#analytics-period').textContent = error.message;
    document.querySelectorAll('[data-analytics]').forEach(item => { item.textContent = '—'; });
    document.querySelectorAll('[data-comparison]').forEach(item => { item.textContent = ''; });
    document.querySelectorAll('.chart-container').forEach(chart => {
      chart.innerHTML = `<p class="chart-message chart-error">${escapeHtml(error.message)}</p>`;
    });
    document.querySelector('#analytics-health-status').textContent = 'Insufficient Data';
    document.querySelector('#analytics-health-status').dataset.status = 'insufficient';
    document.querySelector('#analytics-insights-summary').textContent =
      'Performance could not be evaluated because the analytics data was unavailable.';
    document.querySelector('#analytics-insights-list').replaceChildren();
    setMessage(document.querySelector('#page-message'), error.message, 'error');
  });
}

function durationLabel(duration) {
  if (duration === null || duration === undefined) return 'Not available';
  const milliseconds = Number(duration);
  return milliseconds >= 1000
    ? `${(milliseconds / 1000).toFixed(2)} s`
    : `${Number.isInteger(milliseconds) ? milliseconds : milliseconds.toFixed(1)} ms`;
}

function istDateString(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const part = type => parts.find(item => item.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function shiftIsoDate(value, days) {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function analyticsDateRange() {
  if (selectedAnalyticsRange === 'custom') {
    const startDate = document.querySelector('#analytics-start').value;
    const endDate = document.querySelector('#analytics-end').value;
    if (!startDate || !endDate) throw new Error('Choose both dates for the custom range.');
    if (startDate > endDate) throw new Error('Start date must be on or before end date.');
    return { startDate, endDate };
  }
  const endDate = istDateString();
  if (selectedAnalyticsRange === 'today') return { startDate: endDate, endDate };
  const days = Number(selectedAnalyticsRange);
  return { startDate: shiftIsoDate(endDate, -(days - 1)), endDate };
}

function updateAnalyticsRangeButtons() {
  document.querySelectorAll('.analytics-range').forEach(button => {
    const selected = button.dataset.range === selectedAnalyticsRange;
    button.setAttribute('aria-pressed', String(selected));
    button.classList.toggle('is-selected', selected);
  });
}

function numeric(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function knownRate(success, failure) {
  const total = numeric(success) + numeric(failure);
  return total ? 100 * numeric(success) / total : null;
}

function buildTimeline(startDate, endDate, interval) {
  const values = [];
  const step = interval === 'hour' ? 3600000 : 86400000;
  // Backend buckets are IST; shift each instant by +05:30 and read the UTC clock as IST wall time.
  const start = Date.parse(`${startDate}T00:00:00+05:30`);
  const end = Date.parse(`${endDate}T00:00:00+05:30`) + (interval === 'hour' ? 23 * step : 0);
  for (let timestamp = start; timestamp <= end; timestamp += step) {
    const date = new Date(timestamp + 19800000);
    const day = date.toISOString().slice(0, 10);
    values.push({
      key: interval === 'hour' ? `${day} ${date.toISOString().slice(11, 13)}:00:00` : day,
      label: interval === 'hour'
        ? `${date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' })} ${date.toISOString().slice(11, 13)}:00`
        : date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' })
    });
  }
  return values;
}

function numberFrom(row, key) {
  return row ? numeric(row[key]) : 0;
}

function chartPointTitle(point, series, value) {
  const title = `${point.label} · ${series.label}: ${series.format(value)}`;
  return series.showSampleCount
    ? `${title} · ${point.durationSampleCount} events included`
    : title;
}

function renderLineChart(containerId, points, series, options = {}) {
  const container = document.querySelector(`#${containerId}`);
  const usable = points.length && series.some(item => points.some(point =>
    point[item.key] !== null && Number.isFinite(Number(point[item.key]))
  ));
  if (!usable) {
    container.innerHTML = `<p class="chart-message">${escapeHtml(options.empty || 'No records are available in this period.')}</p>`;
    return;
  }
  const width = 840;
  const height = 300;
  const left = 66;
  const right = 18;
  const top = 18;
  const bottom = 58;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const maxValue = options.maxValue ?? Math.max(1, ...series.flatMap(item =>
    points.map(point => point[item.key]).filter(value => value !== null).map(Number)
  ));
  const x = index => left + (points.length === 1 ? plotWidth / 2 : index * plotWidth / (points.length - 1));
  const y = value => top + plotHeight - (Number(value) / maxValue) * plotHeight;
  const yTicks = 4;
  const grid = Array.from({ length: yTicks + 1 }, (_, index) => {
    const value = maxValue * index / yTicks;
    const yPos = y(value);
    return `<g><line x1="${left}" y1="${yPos}" x2="${width - right}" y2="${yPos}" class="chart-gridline"/>
      <text x="${left - 10}" y="${yPos + 4}" text-anchor="end" class="chart-axis-text">${escapeHtml(options.yFormat ? options.yFormat(value) : String(Math.round(value)))}</text></g>`;
  }).join('');
  const labelStep = Math.max(1, Math.ceil(points.length / 6));
  const xLabels = points.map((point, index) =>
    index % labelStep === 0 || index === points.length - 1
      ? `<text x="${x(index)}" y="${height - 24}" text-anchor="middle" class="chart-axis-text">${escapeHtml(point.label)}</text>`
      : ''
  ).join('');
  const lines = series.map(item => {
    const segments = [];
    let segment = [];
    points.forEach((point, index) => {
      const value = point[item.key];
      if (value === null || !Number.isFinite(Number(value))) {
        if (segment.length) segments.push(segment);
        segment = [];
      } else {
        segment.push({ point, index, value: Number(value) });
      }
    });
    if (segment.length) segments.push(segment);
    const paths = segments.map(nodes =>
      `<path d="${nodes.map((node, index) =>
        `${index ? 'L' : 'M'}${x(node.index).toFixed(1)},${y(node.value).toFixed(1)}`
      ).join(' ')}" fill="none" stroke="${item.color}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>`
    ).join('');
    const dots = segments.flat().map(node =>
      `<circle cx="${x(node.index)}" cy="${y(node.value)}" r="4" fill="${item.color}"><title>${escapeHtml(chartPointTitle(node.point, item, node.value))}</title></circle>`
    ).join('');
    return `${paths}${dots}`;
  }).join('');
  const legend = series.map(item =>
    `<span><i style="--series-color:${item.color}"></i>${escapeHtml(item.label)}</span>`
  ).join('');
  const xTitle = options.xTitle || (options.interval === 'hour' ? 'Time (IST)' : 'Date (IST)');
  const yTitle = options.yTitle || 'Events';
  container.innerHTML = `<div class="chart-legend">${legend}</div>
    <div class="chart-svg-wrap"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(options.ariaLabel || 'Time-series chart')}">
      ${grid}${lines}${xLabels}
      <text x="${left + plotWidth / 2}" y="${height - 3}" text-anchor="middle" class="chart-axis-title">${escapeHtml(xTitle)}</text>
      <text x="15" y="${top + plotHeight / 2}" text-anchor="middle" class="chart-axis-title" transform="rotate(-90 15 ${top + plotHeight / 2})">${escapeHtml(yTitle)}</text>
    </svg></div>`;
}

function renderTypeChart(rows) {
  const container = document.querySelector('#chart-event-types');
  if (!rows.length) {
    container.innerHTML = '<p class="chart-message">No event types in this period.</p>';
    return;
  }
  const sorted = [...rows].sort((a, b) => numeric(b.count) - numeric(a.count));
  const width = 840;
  const rowHeight = 34;
  const top = 18;
  const height = Math.max(110, top + sorted.length * rowHeight + 38);
  const labelWidth = 210;
  const barWidth = 520;
  const max = Math.max(1, ...sorted.map(row => numeric(row.count)));
  const bars = sorted.map((row, index) => {
    const name = String(row.event_type).replaceAll('_', ' ');
    const y = top + index * rowHeight;
    const count = numeric(row.count);
    return `<g><text x="${labelWidth - 12}" y="${y + 17}" text-anchor="end" class="chart-axis-text">${escapeHtml(name.length > 29 ? `${name.slice(0, 27)}…` : name)}</text>
      <rect x="${labelWidth}" y="${y + 3}" width="${Math.max(0, count / max * barWidth)}" height="20" rx="6" fill="#168b91"><title>${escapeHtml(name)}: ${count} events</title></rect>
      <text x="${labelWidth + count / max * barWidth + 8}" y="${y + 18}" class="chart-axis-text">${count}</text></g>`;
  }).join('');
  container.innerHTML = `<div class="chart-svg-wrap"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Bar chart of events by type">${bars}
      <text x="${labelWidth + barWidth / 2}" y="${height - 5}" text-anchor="middle" class="chart-axis-title">Event count</text>
    </svg></div>`;
}

function mapBuckets(rows, key) {
  return new Map(rows.map(row => [row.bucket, row]));
}

function aggregateEventBuckets(rows) {
  return rows.reduce((total, row) => ({
    total: total.total + numberFrom(row, 'total_events'),
    pending: total.pending + numberFrom(row, 'pending_events'),
    processing: total.processing + numberFrom(row, 'processing_events')
  }), { total: 0, pending: 0, processing: 0 });
}

function aggregateProcessingBuckets(rows) {
  return rows.reduce((total, row) => ({
    processed: total.processed + numberFrom(row, 'processed_events'),
    failed: total.failed + numberFrom(row, 'failed_events'),
    durationCount: total.durationCount + numberFrom(row, 'processing_duration_count'),
    durationTotal: total.durationTotal +
      numberFrom(row, 'average_processing_ms') * numberFrom(row, 'processing_duration_count')
  }), { processed: 0, failed: 0, durationCount: 0, durationTotal: 0 });
}

function aggregateNotificationBuckets(rows) {
  return rows.reduce((total, row) => ({
    total: total.total + numberFrom(row, 'total_notifications'),
    sent: total.sent + numberFrom(row, 'sent'),
    failed: total.failed + numberFrom(row, 'failed'),
    pending: total.pending + numberFrom(row, 'pending')
  }), { total: 0, sent: 0, failed: 0, pending: 0 });
}

function formatRate(value) {
  return value === null || value === undefined ? 'Insufficient data' : `${value.toFixed(1)}%`;
}

function comparisonText(current, previous, unit = '') {
  if (current === null || previous === null || current === undefined || previous === undefined) {
    return 'Comparison unavailable';
  }
  const change = current - previous;
  const direction = change > 0 ? 'increase' : change < 0 ? 'decrease' : 'no change';
  const absolute = `${change > 0 ? '+' : ''}${Number(change.toFixed(2))}${unit}`;
  if (previous === 0) {
    return change === 0
      ? `No change vs previous period`
      : `${absolute} vs previous (percentage unavailable; previous was 0)`;
  }
  const percent = change / Math.abs(previous) * 100;
  return `${absolute} (${direction}, ${Math.abs(percent).toFixed(1)}%) vs previous`;
}

function renderAnalytics(data, health) {
  const { startDate, endDate } = data.period;
  const previous = data.comparison;
  const currentEvents = aggregateEventBuckets(data.eventTrend);
  const previousEvents = aggregateEventBuckets(previous?.eventTrend || []);
  const currentProcessing = aggregateProcessingBuckets(data.processingTrend);
  const previousProcessing = aggregateProcessingBuckets(previous?.processingTrend || []);
  const currentNotifications = aggregateNotificationBuckets(data.notificationTrend);
  const previousNotifications = aggregateNotificationBuckets(previous?.notificationTrend || []);
  const eventRate = knownRate(currentProcessing.processed, currentProcessing.failed);
  const previousEventRate = knownRate(previousProcessing.processed, previousProcessing.failed);
  const deliveryRate = knownRate(currentNotifications.sent, currentNotifications.failed);
  const previousDeliveryRate = knownRate(previousNotifications.sent, previousNotifications.failed);
  const averageDuration = currentProcessing.durationCount
    ? currentProcessing.durationTotal / currentProcessing.durationCount : null;
  const previousDuration = previousProcessing.durationCount
    ? previousProcessing.durationTotal / previousProcessing.durationCount : null;
  const sla = data.slaMetrics || {};
  const values = {
    total: currentEvents.total,
    processed: currentProcessing.processed,
    failed: currentProcessing.failed,
    'success-rate': formatRate(eventRate),
    'processing-time': averageDuration === null ? 'Insufficient data' : durationLabel(averageDuration),
    'processing-sample-count': `${currentProcessing.durationCount} events included`,
    'delivery-rate': formatRate(deliveryRate),
    'sla-overdue': numeric(sla.overdue_count),
    'sla-delay': sla.average_delay_ms === null || sla.average_delay_ms === undefined
      ? 'Insufficient data' : durationLabel(sla.average_delay_ms),
    'sla-on-time': formatRate(sla.on_time_completion_rate),
    'sla-sample-count': numeric(sla.completed_count)
      ? `${numeric(sla.completed_count)} completed events included`
      : 'Insufficient data'
  };
  for (const [key, value] of Object.entries(values)) {
    document.querySelector(`[data-analytics="${key}"]`).textContent = value;
  }
  const comparisons = {
    total: comparisonText(currentEvents.total, previous ? previousEvents.total : null),
    processed: comparisonText(currentProcessing.processed, previous ? previousProcessing.processed : null),
    failed: comparisonText(currentProcessing.failed, previous ? previousProcessing.failed : null),
    'success-rate': comparisonText(eventRate, previous ? previousEventRate : null, ' pp'),
    'processing-time': comparisonText(averageDuration, previous ? previousDuration : null, ' ms'),
    'delivery-rate': comparisonText(deliveryRate, previous ? previousDeliveryRate : null, ' pp')
  };
  for (const [key, value] of Object.entries(comparisons)) {
    document.querySelector(`[data-comparison="${key}"]`).textContent = value;
  }
  const rangeLabel = `${startDate} through ${endDate} (IST)`;
  document.querySelector('#analytics-period').textContent =
    `Selected range for event creation, processing completion, and notification creation: ${rangeLabel}.` +
    (previous ? ` Compared with ${previous.period.startDate} through ${previous.period.endDate} (IST).` : '');

  const interval = data.interval;
  const timeline = buildTimeline(startDate, endDate, interval);
  const eventRows = mapBuckets(data.eventTrend);
  const processingRows = mapBuckets(data.processingTrend);
  const notificationRows = mapBuckets(data.notificationTrend);
  const points = timeline.map(point => {
    const event = eventRows.get(point.key);
    const processing = processingRows.get(point.key);
    const notification = notificationRows.get(point.key);
    const processed = numberFrom(processing, 'processed_events');
    const failed = numberFrom(processing, 'failed_events');
    const durationCount = numberFrom(processing, 'processing_duration_count');
    return {
      ...point,
      volume: numberFrom(event, 'total_events'),
      processed,
      failed,
      durationSampleCount: durationCount,
      duration: durationCount ? numeric(processing.average_processing_ms) / 1000 : null,
      failureRate: processed + failed ? 100 * failed / (processed + failed) : null,
      sent: numberFrom(notification, 'sent'),
      notificationFailed: numberFrom(notification, 'failed'),
      notificationPending: numberFrom(notification, 'pending'),
      notificationRate: knownRate(numberFrom(notification, 'sent'), numberFrom(notification, 'failed'))
    };
  });
  if (!currentEvents.total) points.forEach(point => { point.volume = null; });
  if (!currentProcessing.processed && !currentProcessing.failed) {
    points.forEach(point => { point.processed = null; point.failed = null; });
  }
  if (!currentNotifications.total) {
    points.forEach(point => {
      point.sent = null;
      point.notificationFailed = null;
      point.notificationPending = null;
    });
  }
  const pointFormat = value => String(Math.round(value));
  renderLineChart('chart-event-volume', points, [
    { key: 'volume', label: 'Events created', color: '#168b91', format: pointFormat }
  ], { interval, yTitle: 'Event count', ariaLabel: 'Event volume over time' });
  renderLineChart('chart-event-status', points, [
    { key: 'processed', label: 'Successfully processed', color: '#21865d', format: pointFormat },
    { key: 'failed', label: 'Failed', color: '#c3434c', format: pointFormat }
  ], { interval, yTitle: 'Event count', ariaLabel: 'Event processing status over time' });
  renderTypeChart(data.byType);
  renderLineChart('chart-processing-time', points, [
    {
      key: 'duration',
      label: 'Average duration',
      color: '#6476bd',
      format: value => `${value.toFixed(2)} s`,
      showSampleCount: true
    }
  ], {
    interval,
    yTitle: 'Seconds',
    ariaLabel: 'Average event processing time',
    empty: 'No events in this period have valid processing-duration data.'
  });
  renderLineChart('chart-notifications-count', points, [
    { key: 'sent', label: 'Delivered', color: '#21865d', format: pointFormat },
    { key: 'notificationFailed', label: 'Failed', color: '#c3434c', format: pointFormat },
    { key: 'notificationPending', label: 'Pending', color: '#d3972c', format: pointFormat }
  ], {
    interval,
    yTitle: 'Notification count',
    ariaLabel: 'Notification delivery counts'
  });
  renderLineChart('chart-notifications-rate', points, [
    { key: 'notificationRate', label: 'Delivery success', color: '#168b91', format: value => `${value.toFixed(1)}%` }
  ], {
    interval,
    yTitle: 'Success percent',
    maxValue: 100,
    ariaLabel: 'Notification delivery success percentage',
    empty: 'No notifications have a final delivery outcome in this period.'
  });
  renderLineChart('chart-failure-rate', points, [
    { key: 'failureRate', label: 'Failure rate', color: '#c3434c', format: value => `${value.toFixed(1)}%` }
  ], {
    interval,
    yTitle: 'Failure rate (%)',
    maxValue: 100,
    ariaLabel: 'Event failure rate over time',
    empty: 'No events with a final processing outcome are available in this period.'
  });

  renderPerformanceInsights({
    currentEvents, previousEvents, currentProcessing, previousProcessing,
    eventRate, previousEventRate, averageDuration, previousDuration,
    deliveryRate, previousDeliveryRate, currentNotifications,
    thresholds: data.performanceThresholds, health, previous
  });
  document.querySelector('#analytics-resource-note').textContent = data.resourceHistoryAvailable
    ? 'Resource availability trends are available for this period.'
    : 'Resource history is not tracked; current inventory is shown in Resource Monitoring.';
}

function renderPerformanceInsights(data) {
  const {
    currentEvents, previousEvents, currentProcessing, previousProcessing,
    eventRate, previousEventRate, averageDuration, previousDuration,
    deliveryRate, previousDeliveryRate, currentNotifications,
    thresholds, health, previous
  } = data;
  const status = document.querySelector('#analytics-health-status');
  const observations = [];
  if (previous) {
    observations.push(`Event volume ${comparisonText(currentEvents.total, previousEvents.total)}. Volume changes are not inherently positive or negative.`);
    observations.push(`Failed-event count ${comparisonText(currentProcessing.failed, previousProcessing.failed)}.`);
    observations.push(`Average processing duration ${comparisonText(averageDuration, previousDuration, ' ms')}.`);
    observations.push(`Notification delivery success ${comparisonText(deliveryRate, previousDeliveryRate, ' pp')}.`);
  } else {
    observations.push('Previous-period comparisons are unavailable for this date range.');
  }
  const workerAvailable = Boolean(
    health.worker?.running && health.worker?.slaMonitoring &&
    health.worker?.appointmentReminderMonitoring
  );
  const critical = !workerAvailable || health.api !== 'available' || health.mysql !== 'available' ||
    (eventRate !== null && eventRate < 100 && 100 - eventRate >= thresholds.criticalFailureRatePercent) ||
    (averageDuration !== null && averageDuration >= thresholds.criticalProcessingMs) ||
    (deliveryRate !== null && currentNotifications.sent + currentNotifications.failed > 0 &&
      deliveryRate <= thresholds.criticalDeliverySuccessPercent);
  const warning = (eventRate !== null && 100 - eventRate >= thresholds.warningFailureRatePercent) ||
    (averageDuration !== null && averageDuration >= thresholds.warningProcessingMs) ||
    (deliveryRate !== null && currentNotifications.sent + currentNotifications.failed > 0 &&
      deliveryRate <= thresholds.warningDeliverySuccessPercent);
  const sufficient = eventRate !== null && averageDuration !== null &&
    currentNotifications.sent + currentNotifications.failed > 0;
  let label = 'Insufficient Data';
  let state = 'insufficient';
  let summary = 'There is not enough final event, duration, or notification outcome data to evaluate overall performance.';
  if (critical) {
    label = 'Critical';
    state = 'critical';
    summary = health.api !== 'available' || health.mysql !== 'available'
      ? 'A required API or MySQL health check is unavailable.'
      : !workerAvailable
        ? 'The event worker, SLA monitor, or appointment reminder monitor is not running; the analytics API could not confirm a required processing component.'
        : 'At least one configured critical performance threshold has been met or exceeded.';
  } else if (warning) {
    label = 'Warning';
    state = 'warning';
    summary = 'At least one configured warning threshold has been met or exceeded. Review the measured trends below.';
  } else if (sufficient && workerAvailable && health.api === 'available' && health.mysql === 'available') {
    label = 'Healthy';
    state = 'healthy';
    summary = 'Measured failure rate, processing duration, notification delivery, and required system checks are within the documented project thresholds.';
  }
  if (eventRate !== null) observations.push(`Final event outcomes completed in this period: ${currentProcessing.processed} successfully processed and ${currentProcessing.failed} failed (${(100 - eventRate).toFixed(1)}% failure rate). Pending and currently processing events are excluded.`);
  if (averageDuration !== null) observations.push(`Average valid processing duration: ${durationLabel(averageDuration)} across ${currentProcessing.durationCount} events.`);
  if (deliveryRate !== null) observations.push(`Notification delivery: ${currentNotifications.sent} sent and ${currentNotifications.failed} failed (${deliveryRate.toFixed(1)}% success). Retries remain part of their original notification record.`);
  if (health.healthError) observations.push(`System health checks could not be completed: ${health.healthError}`);
  else if (!workerAvailable) observations.push('Event worker, SLA monitor, or appointment reminder monitor status is unavailable or stopped.');
  status.textContent = label;
  status.dataset.status = state;
  document.querySelector('#analytics-insights-summary').textContent = summary;
  document.querySelector('#analytics-insights-list').innerHTML =
    observations.map(item => `<li>${escapeHtml(item)}</li>`).join('');
  document.querySelector('#analytics-threshold-note').textContent =
    `Project alert heuristics (not clinical standards): failure rate warning ≥${thresholds.warningFailureRatePercent}%, critical ≥${thresholds.criticalFailureRatePercent}%; average processing time warning ≥${durationLabel(thresholds.warningProcessingMs)}, critical ≥${durationLabel(thresholds.criticalProcessingMs)}; notification success warning ≤${thresholds.warningDeliverySuccessPercent}%, critical ≤${thresholds.criticalDeliverySuccessPercent}%.`;
}

function loadEventsSafely(recovery = false) {
  loadEvents(recovery).catch(error => {
    const prefix = recovery ? '#recovery-' : '#';
    document.querySelector(`${prefix}history-page-info`).textContent =
      recovery ? 'Failed events could not be loaded.' : 'Event records could not be loaded.';
    document.querySelector(`${prefix}events-body`).innerHTML =
      `<tr><td colspan="15" class="empty">${escapeHtml(error.message)}</td></tr>`;
    setMessage(document.querySelector('#page-message'), error.message, 'error');
  });
}

async function loadEvents(recovery = false) {
  const prefix = recovery ? '#recovery-' : '#';
  const page = recovery ? recoveryPage : historyPage;
  const form = document.querySelector(`${prefix}event-filters`);
  const body = document.querySelector(`${prefix}events-body`);
  const pageInfo = document.querySelector(`${prefix}history-page-info`);
  const previous = document.querySelector(`${prefix}history-previous`);
  const next = document.querySelector(`${prefix}history-next`);
  pageInfo.textContent = recovery ? 'Loading failed events…' : 'Loading event records…';
  const params = new URLSearchParams(new FormData(form));
  for (const [key, value] of [...params.entries()]) {
    if (!value) params.delete(key);
  }
  if (recovery) params.set('status', 'FAILED');
  params.set('page', page);
  params.set('pageSize', historyPageSize);
  const { events, pagination } = await api(`/api/admin/events?${params}`);
  body.innerHTML = events.length ? events.map(event => `<tr class="${event.sla_status === 'OVERDUE' || event.sla_status === 'AT_RISK' ? 'event-overdue' : ''}">
    <td>#${escapeHtml(event.id)}</td>
    <td>${escapeHtml(event.event_type.replaceAll('_', ' '))}</td>
    <td>${event.patient_id ? `#${escapeHtml(event.patient_id)}` : '—'}</td>
    <td><span class="badge badge-${escapeHtml(event.priority)}">${escapeHtml(event.priority)}</span></td>
    <td><span class="badge badge-${escapeHtml(event.status)}">${escapeHtml(event.status)}</span></td>
    <td>${escapeHtml(event.workflow_status || '—')}</td>
    <td>${event.created_by_type ? `${escapeHtml(event.created_by_type)} #${escapeHtml(event.created_by_id)}` : '—'}</td>
    <td><span class="badge ${event.sla_status === 'OVERDUE' ? 'badge-FAILED' : (event.sla_status === 'AT_RISK' ? 'badge-CRITICAL' : '')}">${escapeHtml((event.sla_status || 'NOT_CONFIGURED').replaceAll('_', ' '))}</span>
      ${event.sla_deadline_at ? `<small>${formatDateTimeIST(event.sla_deadline_at)}</small>` : ''}</td>
    <td>${escapeHtml(event.sla_responsible_role || '—')}</td>
    <td>${escapeHtml(event.processing_attempts)}</td>
    <td>${event.processing_completed_at
      ? `${formatDateTimeIST(event.processing_completed_at)}<br><small>${durationLabel(event.processing_duration_ms)}</small>`
      : '—'}</td>
    <td>${event.processing_error ? `<span class="event-error">${escapeHtml(event.processing_error)}</span>` : '—'}</td>
    <td>${formatDateTimeIST(event.created_at)}</td>
    <td>${formatDateTimeIST(event.last_attempt_at)}</td>
    <td class="event-actions"><button class="button-small button-secondary" data-view-event="${escapeHtml(event.id)}">View details</button>
      ${event.status === 'FAILED'
        ? `<button class="button-small" data-retry-event="${escapeHtml(event.id)}" ${event.retry_allowed ? '' : 'disabled'} title="${escapeHtml(event.retry_disabled_reason || '')}">Retry</button>
          ${!event.retry_allowed ? `<small>${escapeHtml(event.retry_disabled_reason)}</small>` : ''}`
        : '—'}</td>
  </tr>`).join('') : '<tr><td colspan="15" class="empty">No events match these filters.</td></tr>';
  pageInfo.textContent = `${pagination.total} ${recovery ? 'failed events' : 'events'} · Page ${pagination.page} of ${Math.max(pagination.totalPages, 1)}`;
  previous.disabled = pagination.page <= 1;
  next.disabled = pagination.page >= pagination.totalPages;
  body.querySelectorAll('[data-view-event]').forEach(button => button.addEventListener('click', () => {
    loadEventDetails(button.dataset.viewEvent).catch(error => {
      setMessage(document.querySelector('#page-message'), error.message, 'error');
    });
  }));
  body.querySelectorAll('[data-retry-event]').forEach(button => button.addEventListener('click', async () => {
    if (!window.confirm(`Retry processing event #${button.dataset.retryEvent}? The original event and attempt history will be preserved.`)) return;
    button.disabled = true;
    try {
      await api(`/api/admin/events/${button.dataset.retryEvent}/retry`, { method: 'POST' });
      setMessage(document.querySelector('#page-message'), 'Event queued for processing again.', 'success');
      await Promise.all([loadEvents(recovery), loadEvents(!recovery), loadSummary()]);
    } catch (error) {
      setMessage(document.querySelector('#page-message'), error.message, 'error');
      button.disabled = false;
    }
  }));
}

async function loadEventDetails(eventId) {
  const { event, attempts, retryHistory, notifications } = await api(`/api/admin/events/${eventId}`);
  const content = document.querySelector('#admin-detail-content');
  document.querySelector('#admin-detail-title').textContent = `Event #${event.id}`;
  document.querySelector('#admin-detail-subtitle').textContent = event.event_type.replaceAll('_', ' ');
  content.innerHTML = `<div class="workflow-details admin-detail-grid">
    <div class="workflow-detail"><strong>Event ID</strong><span>#${escapeHtml(event.id)}</span></div>
    <div class="workflow-detail"><strong>Event type</strong><span>${escapeHtml(event.event_type.replaceAll('_', ' '))}</span></div>
    <div class="workflow-detail"><strong>Source</strong><span>${escapeHtml(event.created_by_type)} #${escapeHtml(event.created_by_id)}</span></div>
    <div class="workflow-detail"><strong>Patient ID</strong><span>${event.patient_id ? `#${escapeHtml(event.patient_id)}` : 'Not associated'}</span></div>
    <div class="workflow-detail"><strong>Processing status</strong><span class="badge badge-${escapeHtml(event.status)}">${escapeHtml(event.status)}</span></div>
    <div class="workflow-detail"><strong>Workflow status</strong><span>${escapeHtml(event.workflow_status)}</span></div>
    <div class="workflow-detail"><strong>Priority</strong><span class="badge badge-${escapeHtml(event.priority)}">${escapeHtml(event.priority)}</span></div>
    <div class="workflow-detail"><strong>Created at (IST)</strong><span>${formatDateTimeIST(event.created_at)}</span></div>
    <div class="workflow-detail"><strong>Last attempt (IST)</strong><span>${formatDateTimeIST(event.last_attempt_at)}</span></div>
    <div class="workflow-detail"><strong>Processing attempts</strong><span>${escapeHtml(event.processing_attempts)}</span></div>
    <div class="workflow-detail"><strong>Processing started (IST)</strong><span>${formatDateTimeIST(event.processing_started_at)}</span></div>
    <div class="workflow-detail"><strong>Processing completed (IST)</strong><span>${formatDateTimeIST(event.processing_completed_at)}</span></div>
    <div class="workflow-detail"><strong>Processing duration</strong><span>${durationLabel(event.processing_duration_ms)}</span></div>
    <div class="workflow-detail"><strong>SLA status</strong><span>${escapeHtml(String(event.sla_status || 'NOT_CONFIGURED').replaceAll('_', ' '))}</span></div>
    <div class="workflow-detail"><strong>SLA deadline (IST)</strong><span>${formatDateTimeIST(event.sla_deadline_at)}</span></div>
    <div class="workflow-detail"><strong>SLA responsible role</strong><span>${escapeHtml(event.sla_responsible_role || '—')}</span></div>
    <div class="workflow-detail admin-detail-wide"><strong>Event information</strong><span>${escapeHtml(event.summary)}</span></div>
    ${event.processing_error ? `<div class="workflow-detail admin-detail-wide"><strong>Latest failure reason</strong><span>${escapeHtml(event.processing_error)}</span></div>` : ''}
    <section class="admin-detail-wide"><h3>Processing attempt history</h3>
      ${attempts.length ? `<div class="table-wrap"><table><thead><tr><th>Attempt</th><th>Status</th><th>Started (IST)</th><th>Completed (IST)</th><th>Duration</th><th>Failure reason</th></tr></thead><tbody>
        ${attempts.map(attempt => `<tr><td>${escapeHtml(attempt.attempt_number)}</td><td><span class="badge badge-${escapeHtml(attempt.status)}">${escapeHtml(attempt.status)}</span></td>
          <td>${formatDateTimeIST(attempt.started_at)}</td><td>${formatDateTimeIST(attempt.completed_at)}</td>
          <td>${durationLabel(attempt.duration_ms)}</td><td>${attempt.error_message ? escapeHtml(attempt.error_message) : '—'}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="empty">No processing attempts have been recorded.</p>'}
    </section>
    <section class="admin-detail-wide"><h3>Retry history</h3>
      ${retryHistory.length ? `<div class="table-wrap"><table><thead><tr><th>Action</th><th>Admin</th><th>Time (IST)</th><th>Details</th></tr></thead><tbody>
        ${retryHistory.map(item => `<tr><td>${escapeHtml(item.action.replaceAll('_', ' '))}</td>
          <td>${escapeHtml(item.actor_name || 'Former staff account')}</td>
          <td>${formatDateTimeIST(item.created_at)}</td><td>${escapeHtml(item.details || '—')}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="empty">No retry actions are recorded.</p>'}
    </section>
    <section class="admin-detail-wide"><h3>Related notifications</h3>
      ${notifications.length ? `<div class="table-wrap"><table><thead><tr><th>Notification</th><th>Recipient type / ID</th><th>Title</th><th>Delivery</th><th>Attempts</th><th>Last attempt / delivered (IST)</th><th>Created (IST)</th></tr></thead><tbody>
        ${notifications.map(item => `<tr><td>#${escapeHtml(item.recipient_type)}-${escapeHtml(item.id)}</td><td>${escapeHtml(item.recipient_type)} #${escapeHtml(item.recipient_id)}</td>
          <td>${escapeHtml(item.title)}</td><td>${escapeHtml(item.delivery_status)}</td>
          <td>${item.email_attempts === null ? 'Not tracked' : escapeHtml(item.email_attempts)}</td>
          <td>${formatDateTimeIST(item.email_last_attempt_at)} / ${formatDateTimeIST(item.email_delivered_at)}</td>
          <td>${formatDateTimeIST(item.created_at)}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="empty">No related notifications are recorded.</p>'}
    </section>
    ${event.status === 'FAILED' && !event.retry_allowed
      ? `<p class="message error admin-detail-wide">${escapeHtml(event.retry_disabled_reason)}</p>` : ''}
  </div>`;
  document.querySelector('#admin-detail-dialog').showModal();
}

function staffRoleOptions(selectedRole) {
  return ['ADMIN', 'DOCTOR', 'NURSE', 'EMERGENCY_STAFF', 'RECEPTIONIST', 'BLOOD_BANK_STAFF']
    .map(role => `<option value="${role}" ${role === selectedRole ? 'selected' : ''}>${escapeHtml(role.replaceAll('_', ' '))}</option>`)
    .join('');
}

function loadStaffSafely() {
  loadStaff().catch(error => {
    document.querySelector('#staff-page-info').textContent = 'Staff accounts could not be loaded.';
    setMessage(document.querySelector('#page-message'), error.message, 'error');
  });
}

async function loadStaff() {
  document.querySelector('#staff-page-info').textContent = 'Loading staff accounts…';
  const params = new URLSearchParams(new FormData(document.querySelector('#staff-filters')));
  for (const [key, value] of [...params.entries()]) {
    if (!value) params.delete(key);
  }

  params.set('page', staffPage);
  params.set('pageSize', staffPageSize);
  const { staff, pagination } = await api(`/api/admin/staff?${params}`);
  const body = document.querySelector('#staff-body');
  body.innerHTML = staff.length ? staff.map(person => `<tr>
    <td>#${escapeHtml(person.id)}</td>
    <td>${escapeHtml(person.name)}</td>
    <td class="staff-email" title="${escapeHtml(person.email)}">${escapeHtml(person.email)}</td>
    <td><div class="staff-role-cell">
      <span class="badge">${escapeHtml(person.role.replaceAll('_', ' '))}</span>
      ${person.id === window.currentUserId ? '<small class="staff-state">Current account</small>' : `<select aria-label="New role for ${escapeHtml(person.name)}" data-staff-name="${escapeHtml(person.name)}" data-staff-role="${escapeHtml(person.id)}">${staffRoleOptions(person.role)}</select>`}
    </div></td>
    <td><span class="badge ${person.active ? 'badge-PROCESSED' : 'badge-FAILED'}">${person.active ? 'Active' : 'Inactive'}</span></td>
    <td>${formatDateTimeIST(person.created_at)}</td>
    <td><div class="staff-actions">
      <button class="button-small button-secondary" data-view-staff="${escapeHtml(person.id)}">View</button>
      ${person.id === window.currentUserId ? '' : `<button class="button-small" data-save-role="${escapeHtml(person.id)}">Edit role</button>
        <button class="button-small button-secondary" data-toggle-staff="${escapeHtml(person.id)}" data-active="${person.active ? 'true' : 'false'}">${person.active ? 'Deactivate' : 'Activate'}</button>
        <button class="button-small button-secondary" data-remove-staff="${escapeHtml(person.id)}">Remove</button>`}
      <small class="staff-state">${escapeHtml(person.temporary_password_email_status)} · ${escapeHtml(person.temporary_password_email_attempts)} email attempt(s)</small>
      ${person.temporary_password_email_retry_allowed && person.active
        ? `<button class="button-small button-secondary" data-retry-credentials="${escapeHtml(person.id)}">Retry credentials email</button>` : ''}
    </div></td>
  </tr>`).join('') : '<tr><td colspan="7" class="empty">No staff accounts match these filters.</td></tr>';
  document.querySelector('#staff-page-info').textContent =
    `${pagination.total} staff accounts · Page ${pagination.page} of ${Math.max(pagination.totalPages, 1)}`;
  document.querySelector('#staff-previous').disabled = pagination.page <= 1;
  document.querySelector('#staff-next').disabled = pagination.page >= pagination.totalPages;
  body.querySelectorAll('[data-view-staff]').forEach(button => button.addEventListener('click', () => {
    const person = staff.find(item => String(item.id) === button.dataset.viewStaff);
    if (!person) return;
    document.querySelector('#admin-detail-title').textContent = `Staff #${person.id}`;
    document.querySelector('#admin-detail-subtitle').textContent = person.name;
    document.querySelector('#admin-detail-content').innerHTML = `<div class="workflow-details admin-detail-grid">
      <div class="workflow-detail"><strong>Staff ID</strong><span>#${escapeHtml(person.id)}</span></div>
      <div class="workflow-detail"><strong>Full name</strong><span>${escapeHtml(person.name)}</span></div>
      <div class="workflow-detail"><strong>Email</strong><span>${escapeHtml(person.email)}</span></div>
      <div class="workflow-detail"><strong>Role</strong><span>${escapeHtml(person.role)}</span></div>
      <div class="workflow-detail"><strong>Account status</strong><span>${person.active ? 'Active' : 'Inactive'}</span></div>
      <div class="workflow-detail"><strong>Created at (IST)</strong><span>${formatDateTimeIST(person.created_at)}</span></div>
      <div class="workflow-detail"><strong>Updated at (IST)</strong><span>${formatDateTimeIST(person.updated_at)}</span></div>
      <div class="workflow-detail"><strong>Credentials email</strong><span>${escapeHtml(person.temporary_password_email_status)} · ${escapeHtml(person.temporary_password_email_attempts)} attempt(s)</span></div>
    </div>`;
    document.querySelector('#admin-detail-dialog').showModal();
  }));
  body.querySelectorAll('[data-staff-role]').forEach(select => {
    const button = body.querySelector(`[data-save-role="${select.dataset.staffRole}"]`);
    if (!button) return;
    select.dataset.currentRole = select.value;
    button.disabled = true;
    select.addEventListener('change', () => {
      button.disabled = select.value === select.dataset.currentRole;
    });
  });
  body.querySelectorAll('[data-save-role]').forEach(button => button.addEventListener('click', async () => {
    const id = button.dataset.saveRole;
    const select = body.querySelector(`[data-staff-role="${id}"]`);
    const role = select.value;
    const previousRole = select.dataset.currentRole;
    const name = select.dataset.staffName;
    if (role === previousRole) return;
    const confirmed = window.confirm(
      `Change ${name}'s role from ${previousRole.replaceAll('_', ' ')} to ${role.replaceAll('_', ' ')}?`
    );
    if (!confirmed) {
      select.value = previousRole;
      button.disabled = true;
      return;
    }
    button.disabled = true;
    try {
      const result = await api(`/api/admin/staff/${id}/role`, {
        method: 'PATCH',
        body: JSON.stringify({ role })
      });
      await loadStaff();
      setMessage(
        document.querySelector('#page-message'),
        result.message,
        result.emailDelivery.status === 'FAILED' ? 'error' : 'success'
      );
    } catch (error) {
      setMessage(document.querySelector('#page-message'), error.message, 'error');
      button.disabled = false;
    }
  }));
  body.querySelectorAll('[data-toggle-staff]').forEach(button => button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await api(`/api/admin/staff/${button.dataset.toggleStaff}/active`, {
        method: 'PATCH',
        body: JSON.stringify({ active: button.dataset.active !== 'true' })
      });
      await loadStaff();
      setMessage(document.querySelector('#page-message'), 'Staff account updated.', 'success');
    } catch (error) {
      setMessage(document.querySelector('#page-message'), error.message, 'error');
      button.disabled = false;
    }
  }));
  body.querySelectorAll('[data-remove-staff]').forEach(button => button.addEventListener('click', async () => {
    const confirmed = window.confirm('Permanently remove this staff account? Its notification records will also be removed.');
    if (!confirmed) return;
    button.disabled = true;
    try {
      await api(`/api/admin/staff/${button.dataset.removeStaff}`, { method: 'DELETE' });
      await loadStaff();
      setMessage(document.querySelector('#page-message'), 'Staff account removed.', 'success');
    } catch (error) {
      setMessage(document.querySelector('#page-message'), error.message, 'error');
      button.disabled = false;
    }
  }));
  body.querySelectorAll('[data-retry-credentials]').forEach(button => button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const result = await api(`/api/admin/staff/${button.dataset.retryCredentials}/credentials-email/retry`, { method: 'POST' });
      setMessage(document.querySelector('#page-message'), result.message, result.emailDelivery.status === 'SENT' ? 'success' : 'error');
      await loadStaff();
    } catch (error) {
      setMessage(document.querySelector('#page-message'), error.message, 'error');
      button.disabled = false;
    }
  }));
}

function loadPatientCategoriesSafely() {
  loadPatientCategories().catch(error =>
    setMessage(document.querySelector('#page-message'), error.message, 'error'));
}

async function loadPatientCategories() {
  const search = document.querySelector('#admin-patient-category-search').value.trim();
  const params = new URLSearchParams();
  if (search) params.set('search', search);
  const { patients } = await api(`/api/admin/patients?${params}`);
  const body = document.querySelector('#admin-patient-categories-body');
  body.innerHTML = patients.length ? patients.map(patient => `<tr>
    <td>${escapeHtml(patient.patient_code || `#${patient.id}`)}</td>
    <td>${escapeHtml(patient.name)}</td>
    <td>${patient.patient_category === 'VIP'
      ? '<span class="badge badge-vip">VIP</span>'
      : '<span class="badge">Normal</span>'}</td>
    <td><select aria-label="New category for ${escapeHtml(patient.name)}" data-admin-patient-category="${escapeHtml(patient.id)}">
      <option value="NORMAL" ${patient.patient_category !== 'VIP' ? 'selected' : ''}>Normal</option>
      <option value="VIP" ${patient.patient_category === 'VIP' ? 'selected' : ''}>VIP</option>
    </select></td>
    <td><button class="button-small button-secondary" data-save-patient-category="${escapeHtml(patient.id)}">Update</button></td>
  </tr>`).join('') : '<tr><td colspan="5" class="empty">No patients match this search.</td></tr>';
  body.querySelectorAll('[data-save-patient-category]').forEach(button => {
    button.addEventListener('click', async () => {
      const patientId = button.dataset.savePatientCategory;
      const patientCategory = body.querySelector(`[data-admin-patient-category="${patientId}"]`).value;
      button.disabled = true;
      try {
        const result = await api(`/api/admin/patients/${patientId}/category`, {
          method: 'PATCH',
          body: JSON.stringify({ patientCategory })
        });
        setMessage(
          document.querySelector('#page-message'),
          result.changed ? 'Patient category updated and recorded in event history.' : 'Patient already has this category.',
          'success'
        );
        await loadPatientCategories();
      } catch (error) {
        button.disabled = false;
        setMessage(document.querySelector('#page-message'), error.message, 'error');
      }
    });
  });
}

function setSelectOptions(select, optionsHtml, placeholder) {
  if (!select) return;
  const previous = select.value;
  select.innerHTML = placeholder + optionsHtml;
  if (previous && [...select.options].some(option => option.value === String(previous))) {
    select.value = previous;
  } else {
    select.value = '';
  }
}

function setSelectValue(select, value, label) {
  if (!select) return;
  const text = String(value ?? '');
  if (text && ![...select.options].some(option => option.value === text)) {
    const option = document.createElement('option');
    option.value = text;
    option.textContent = label || text;
    select.append(option);
  }
  select.value = text;
}

function wardOptions(activeOnly = false) {
  return resourceHierarchy.wards
    .filter(ward => !activeOnly || ward.status === 'ACTIVE')
    .map(ward => `<option value="${ward.id}">${escapeHtml(ward.name)}${ward.status === 'INACTIVE' ? ' (inactive)' : ''}</option>`)
    .join('');
}

function populateBedFormRooms() {
  const wardSelect = document.querySelector('#bed-ward-id');
  const roomSelect = document.querySelector('#bed-room-id');
  if (!wardSelect || !roomSelect) return;
  const wardId = wardSelect.value;
  if (!wardId) {
    setSelectOptions(roomSelect, '', '<option value="">Choose a ward first…</option>');
    return;
  }
  const rooms = resourceHierarchy.rooms.filter(room =>
    Number(room.ward_id) === Number(wardId) && room.status === 'ACTIVE');
  setSelectOptions(roomSelect,
    rooms.map(room => `<option value="${room.id}">Room ${escapeHtml(room.room_number)} · ${escapeHtml(room.room_type)}</option>`).join(''),
    '<option value="">Choose room…</option>');
}

function populateBedFilterRooms() {
  const wardSelect = document.querySelector('#bed-filter-ward');
  const roomSelect = document.querySelector('#bed-filter-room');
  if (!wardSelect || !roomSelect) return;
  const wardId = wardSelect.value;
  const rooms = wardId
    ? resourceHierarchy.rooms.filter(room => Number(room.ward_id) === Number(wardId))
    : [];
  setSelectOptions(roomSelect,
    rooms.map(room =>
      `<option value="${room.id}">Room ${escapeHtml(room.room_number)}${room.status === 'INACTIVE' ? ' (inactive)' : ''}</option>`
    ).join(''),
    wardId ? '<option value="">Choose room…</option>' : '<option value="">Choose a ward first…</option>');
  roomSelect.disabled = !wardId;
}

function selectDefaultBedFilterRoom() {
  const wardSelect = document.querySelector('#bed-filter-ward');
  const roomSelect = document.querySelector('#bed-filter-room');
  if (!wardSelect || !roomSelect || !wardSelect.value || roomSelect.value) return;
  const rooms = resourceHierarchy.rooms.filter(room =>
    Number(room.ward_id) === Number(wardSelect.value));
  if (rooms.length) roomSelect.value = rooms[0].id;
}

function populateHierarchySelects() {
  const allWards = wardOptions(false);
  const activeWards = wardOptions(true);
  setSelectOptions(document.querySelector('#room-ward-id'), allWards, '<option value="">Choose ward…</option>');
  setSelectOptions(document.querySelector('#room-filter-ward'), allWards, '<option value="">All wards</option>');
  setSelectOptions(document.querySelector('#bed-ward-id'), activeWards, '<option value="">Choose ward…</option>');
  setSelectOptions(document.querySelector('#bed-filter-ward'), allWards, '<option value="">Choose ward…</option>');
  populateBedFormRooms();
  populateBedFilterRooms();
  selectDefaultBedFilterRoom();
}

function renderWardTable() {
  const body = document.querySelector('#ward-management-body');
  if (!body) return;
  body.innerHTML = resourceHierarchy.wards.length ? resourceHierarchy.wards.map(ward => `<tr>
    <td>${escapeHtml(ward.name)}</td>
    <td>${escapeHtml(ward.ward_type)}</td>
    <td>${escapeHtml(ward.description || '—')}</td>
    <td>${escapeHtml(ward.status)}</td>
    <td>${ward.room_count}</td>
    <td>${ward.bed_count}</td>
    <td>${ward.available_beds}</td>
    <td>${ward.occupied_beds}</td>
    <td>${formatDateTimeIST(ward.created_at)}</td>
    <td><button class="button-small button-secondary" data-edit-ward="${ward.id}">Edit</button>
      <button class="button-small ${ward.status === 'ACTIVE' ? 'button-secondary' : ''}" data-toggle-ward="${ward.id}" data-next-status="${ward.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE'}">${ward.status === 'ACTIVE' ? 'Deactivate' : 'Activate'}</button></td>
  </tr>`).join('') : '<tr><td colspan="10" class="empty">No wards are configured.</td></tr>';
  body.querySelectorAll('[data-edit-ward]').forEach(button => {
    button.addEventListener('click', () => startWardEdit(button.dataset.editWard));
  });
  body.querySelectorAll('[data-toggle-ward]').forEach(button => {
    button.addEventListener('click', () => toggleWardStatus(button.dataset.toggleWard, button.dataset.nextStatus));
  });
}

function startWardEdit(wardId) {
  const ward = resourceHierarchy.wards.find(item => String(item.id) === String(wardId));
  if (!ward) return;
  document.querySelector('#ward-id').value = ward.id;
  document.querySelector('#ward-name').value = ward.name;
  setSelectValue(document.querySelector('#ward-type'), ward.ward_type, ward.ward_type);
  document.querySelector('#ward-description').value = ward.description || '';
  document.querySelector('#ward-form button[type="submit"]').textContent = 'Update ward';
  document.querySelector('#ward-cancel').hidden = false;
  setMessage(document.querySelector('#ward-message'), '', '');
  document.querySelector('#ward-management-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function resetWardForm() {
  document.querySelector('#ward-form').reset();
  document.querySelector('#ward-id').value = '';
  document.querySelector('#ward-form button[type="submit"]').textContent = 'Save ward';
  document.querySelector('#ward-cancel').hidden = true;
  setMessage(document.querySelector('#ward-message'), '', '');
}

async function saveWard(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const fields = new FormData(form);
  const id = document.querySelector('#ward-id').value;
  const payload = {
    name: fields.get('name'),
    wardType: fields.get('wardType'),
    description: fields.get('description')
  };
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await api(id ? `/api/resources/wards/${id}` : '/api/resources/wards', {
      method: id ? 'PATCH' : 'POST',
      body: JSON.stringify(payload)
    });
    resetWardForm();
    await loadResources();
    await loadSummary();
    setMessage(document.querySelector('#ward-message'), id ? 'Ward updated.' : 'Ward created.', 'success');
  } catch (error) {
    setMessage(document.querySelector('#ward-message'), error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

async function toggleWardStatus(wardId, nextStatus) {
  const ward = resourceHierarchy.wards.find(item => String(item.id) === String(wardId));
  if (!ward) return;
  if (nextStatus === 'INACTIVE' &&
      !window.confirm(`Deactivate ${ward.name}? Rooms and beds remain, but no new allocations are allowed.`)) {
    return;
  }
  try {
    await api(`/api/resources/wards/${wardId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: nextStatus })
    });
    await loadResources();
    setMessage(document.querySelector('#ward-message'),
      nextStatus === 'ACTIVE' ? 'Ward activated.' : 'Ward deactivated.', 'success');
  } catch (error) {
    setMessage(document.querySelector('#ward-message'), error.message, 'error');
  }
}

function renderRooms() {
  const body = document.querySelector('#room-management-body');
  if (!body) return;
  const filter = document.querySelector('#room-filter-ward')?.value || '';
  const rooms = resourceHierarchy.rooms.filter(room => !filter || Number(room.ward_id) === Number(filter));
  body.innerHTML = rooms.length ? rooms.map(room => `<tr>
    <td>Room ${escapeHtml(room.room_number)}</td>
    <td>${escapeHtml(room.ward_name)}</td>
    <td>${escapeHtml(room.room_type)}</td>
    <td>${room.bed_capacity}</td>
    <td>${escapeHtml(room.status)}</td>
    <td>${room.bed_count}</td>
    <td>${room.available_beds}</td>
    <td>${room.occupied_beds}</td>
    <td>${formatDateTimeIST(room.created_at)}</td>
    <td><button class="button-small" data-open-room-beds="${room.id}">Open beds</button>
      <button class="button-small button-secondary" data-edit-room="${room.id}">Edit</button>
      <button class="button-small ${room.status === 'ACTIVE' ? 'button-secondary' : ''}" data-toggle-room="${room.id}" data-next-status="${room.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE'}">${room.status === 'ACTIVE' ? 'Deactivate' : 'Activate'}</button></td>
  </tr>`).join('') : '<tr><td colspan="10" class="empty">No rooms match the selected ward.</td></tr>';
  body.querySelectorAll('[data-open-room-beds]').forEach(button => {
    button.addEventListener('click', () => openRoomBeds(button.dataset.openRoomBeds));
  });
  body.querySelectorAll('[data-edit-room]').forEach(button => {
    button.addEventListener('click', () => startRoomEdit(button.dataset.editRoom));
  });
  body.querySelectorAll('[data-toggle-room]').forEach(button => {
    button.addEventListener('click', () => toggleRoomStatus(button.dataset.toggleRoom, button.dataset.nextStatus));
  });
}

function openRoomBeds(roomId) {
  const room = resourceHierarchy.rooms.find(item => String(item.id) === String(roomId));
  if (!room) return;
  const wardSelect = document.querySelector('#bed-filter-ward');
  const roomSelect = document.querySelector('#bed-filter-room');
  setSelectValue(wardSelect, room.ward_id, room.ward_name);
  populateBedFilterRooms();
  setSelectValue(roomSelect, room.id, `Room ${room.room_number}`);
  renderBeds();
  document.querySelector('#bed-management-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function startRoomEdit(roomId) {
  const room = resourceHierarchy.rooms.find(item => String(item.id) === String(roomId));
  if (!room) return;
  document.querySelector('#room-id').value = room.id;
  setSelectValue(document.querySelector('#room-ward-id'), room.ward_id, room.ward_name);
  document.querySelector('#room-number').value = room.room_number;
  setSelectValue(document.querySelector('#room-type'), room.room_type, room.room_type);
  document.querySelector('#room-capacity').value = room.bed_capacity;
  document.querySelector('#room-description').value = room.description || '';
  document.querySelector('#room-form button[type="submit"]').textContent = 'Update room';
  document.querySelector('#room-cancel').hidden = false;
  setMessage(document.querySelector('#room-message'), '', '');
  document.querySelector('#room-management-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function resetRoomForm() {
  document.querySelector('#room-form').reset();
  document.querySelector('#room-id').value = '';
  document.querySelector('#room-capacity').value = '0';
  document.querySelector('#room-form button[type="submit"]').textContent = 'Save room';
  document.querySelector('#room-cancel').hidden = true;
  setMessage(document.querySelector('#room-message'), '', '');
}

async function saveRoom(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const fields = new FormData(form);
  const id = document.querySelector('#room-id').value;
  const payload = {
    wardId: Number(fields.get('wardId')),
    roomNumber: fields.get('roomNumber'),
    roomType: fields.get('roomType'),
    bedCapacity: Number(fields.get('bedCapacity') || 0),
    description: fields.get('description')
  };
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const result = await api(id ? `/api/resources/rooms/${id}` : '/api/resources/rooms', {
      method: id ? 'PATCH' : 'POST',
      body: JSON.stringify(payload)
    });
    resetRoomForm();
    await loadResources();
    await loadSummary();
    const parts = [id ? 'Room updated.' : `Room created with ${result.bedCapacity} bed capacity.`];
    if (result.generatedBeds?.length) {
      parts.push(`Generated ${result.generatedBeds.join(', ')}.`);
    }
    setMessage(document.querySelector('#room-message'), parts.join(' '), 'success');
  } catch (error) {
    setMessage(document.querySelector('#room-message'), error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

async function toggleRoomStatus(roomId, nextStatus) {
  const room = resourceHierarchy.rooms.find(item => String(item.id) === String(roomId));
  if (!room) return;
  if (nextStatus === 'INACTIVE' &&
      !window.confirm(`Deactivate Room ${room.room_number} in ${room.ward_name}?`)) {
    return;
  }
  try {
    await api(`/api/resources/rooms/${roomId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: nextStatus })
    });
    await loadResources();
    setMessage(document.querySelector('#room-message'),
      nextStatus === 'ACTIVE' ? 'Room activated.' : 'Room deactivated.', 'success');
  } catch (error) {
    setMessage(document.querySelector('#room-message'), error.message, 'error');
  }
}

function editableBedStatuses() {
  return ['AVAILABLE', 'RESERVED', 'MAINTENANCE'];
}

function bedStatusLabel(status) {
  return String(status || '').replaceAll('_', ' ');
}

function bedDisplayCategory(bed) {
  if (bed.status === 'OCCUPIED' || bed.patient_id) return 'occupied';
  if (bed.status === 'AVAILABLE') return 'available';
  return 'unavailable';
}

function bedCardStatusControl(bed) {
  const locked = ['OCCUPIED', 'DISCHARGE_PENDING', 'CLEANING_REQUIRED'].includes(bed.status)
    || Boolean(bed.patient_id);
  if (locked) {
    return '<p class="bed-card-note">Use the transfer, discharge, or nurse clearance workflow to release this bed.</p>';
  }
  const options = editableBedStatuses().map(status =>
    `<option value="${status}" ${bed.status === status ? 'selected' : ''}>${escapeHtml(bedStatusLabel(status))}</option>`
  ).join('');
  return `<div class="bed-card-status-control">
    <select data-bed-status="${bed.id}" aria-label="Status for bed ${escapeHtml(bed.bed_number)}">${options}</select>
    <button class="button-small" data-save-bed-status="${bed.id}">Save</button>
  </div>`;
}

function renderBedCard(bed) {
  const category = bedDisplayCategory(bed);
  const patient = bed.patient_id
    ? `<strong>${escapeHtml(bed.patient_name || 'Patient')}</strong>${bed.patient_code ? `<br><small>${escapeHtml(bed.patient_code)}</small>` : ''}`
    : '<span class="subtle">No patient assigned</span>';
  return `<article class="bed-card bed-card--${category}" data-bed-card="${bed.id}">
    <header class="bed-card-head">
      <strong class="bed-card-label">${escapeHtml(bed.bed_number)}</strong>
      <span class="bed-status-pill">${escapeHtml(bedStatusLabel(bed.status))}</span>
    </header>
    <dl class="bed-card-details">
      <div><dt>Bed type</dt><dd>${escapeHtml(bed.bed_type)}</dd></div>
      <div><dt>Patient</dt><dd>${patient}</dd></div>
      <div><dt>Nurse</dt><dd>${escapeHtml(bed.responsible_nurse_name || 'Not assigned')}</dd></div>
    </dl>
    ${bedCardStatusControl(bed)}
    <div class="bed-card-actions">
      <button class="button-small button-secondary" data-edit-bed="${bed.id}">Edit bed</button>
    </div>
  </article>`;
}

function renderBeds() {
  const summary = document.querySelector('#room-bed-summary');
  const grid = document.querySelector('#room-bed-cards');
  if (!summary || !grid) return;
  const wardId = document.querySelector('#bed-filter-ward')?.value || '';
  const roomId = document.querySelector('#bed-filter-room')?.value || '';
  const room = resourceHierarchy.rooms.find(item => String(item.id) === String(roomId));
  if (!wardId || !roomId || !room) {
    summary.hidden = true;
    grid.innerHTML = `<p class="empty">${wardId
      ? 'Choose a room in this ward to view and manage its individual beds.'
      : 'Choose a ward, then a room, to view and manage its individual beds.'}</p>`;
    return;
  }
  summary.hidden = false;
  const beds = resourceHierarchy.beds.filter(bed => Number(bed.room_id) === Number(room.id));
  const counts = {
    capacity: Number(room.bed_capacity || 0),
    total: beds.length,
    available: 0,
    occupied: 0,
    unavailable: 0
  };
  for (const bed of beds) counts[bedDisplayCategory(bed)] += 1;
  for (const [key, value] of Object.entries(counts)) {
    const target = document.querySelector(`[data-room-bed-stat="${key}"]`);
    if (target) target.textContent = value;
  }
  const capacityInput = document.querySelector('#room-capacity-input');
  if (capacityInput) capacityInput.value = counts.capacity;
  const title = `<h3 class="room-bed-title">Room ${escapeHtml(room.room_number)} · ${escapeHtml(room.ward_name)} · ${counts.total} bed(s)</h3>`;
  grid.innerHTML = title + (beds.length
    ? beds.map(renderBedCard).join('')
    : '<p class="empty room-bed-empty">No beds are configured in this room yet. Set a capacity above to generate B1, B2, B3…</p>');
  grid.querySelectorAll('[data-edit-bed]').forEach(button => {
    button.addEventListener('click', () => startBedEdit(button.dataset.editBed));
  });
  grid.querySelectorAll('[data-save-bed-status]').forEach(button => {
    button.addEventListener('click', () => saveBedStatus(button.dataset.saveBedStatus));
  });
}

async function saveRoomCapacity(event) {
  event.preventDefault();
  const roomId = document.querySelector('#bed-filter-room')?.value || '';
  const room = resourceHierarchy.rooms.find(item => String(item.id) === String(roomId));
  const message = document.querySelector('#room-capacity-message');
  if (!room) {
    setMessage(message, 'Select a ward and room first.', 'error');
    return;
  }
  const capacity = Number(document.querySelector('#room-capacity-input').value);
  if (!Number.isInteger(capacity) || capacity < 0 || capacity > 200) {
    setMessage(message, 'Bed capacity must be a whole number between 0 and 200.', 'error');
    return;
  }
  const currentBeds = resourceHierarchy.beds.filter(bed =>
    Number(bed.room_id) === Number(room.id)).length;
  if (capacity < currentBeds && !window.confirm(
    `Reducing capacity from ${currentBeds} beds to ${capacity} removes the highest-numbered unused beds. `
    + 'The reduction is blocked if a selected bed is occupied or has allocation history. Continue?')) {
    return;
  }
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const result = await api(`/api/resources/rooms/${room.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ bedCapacity: capacity })
    });
    await loadResources();
    await loadSummary();
    const parts = [`Room ${room.room_number} capacity set to ${result.bedCapacity}.`];
    if (result.generatedBeds?.length) parts.push(`Generated ${result.generatedBeds.join(', ')}.`);
    if (result.removedBeds?.length) parts.push(`Removed ${result.removedBeds.join(', ')}.`);
    setMessage(message, parts.join(' '), 'success');
  } catch (error) {
    setMessage(message, error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

function startBedEdit(bedId) {
  const bed = resourceHierarchy.beds.find(item => String(item.id) === String(bedId));
  if (!bed) return;
  const details = document.querySelector('.bed-single-form');
  if (details) details.open = true;
  document.querySelector('#bed-id').value = bed.id;
  setSelectValue(document.querySelector('#bed-ward-id'), bed.ward_id, bed.ward);
  populateBedFormRooms();
  setSelectValue(document.querySelector('#bed-room-id'), bed.room_id, bed.room_number ? `Room ${bed.room_number}` : '');
  document.querySelector('#bed-number').value = bed.bed_number;
  setSelectValue(document.querySelector('#bed-type'), bed.bed_type, bed.bed_type);
  const relocationLocked = bed.status !== 'AVAILABLE' || Boolean(bed.patient_id);
  document.querySelector('#bed-ward-id').disabled = relocationLocked;
  document.querySelector('#bed-room-id').disabled = relocationLocked;
  document.querySelector('#bed-form button[type="submit"]').textContent = 'Update bed';
  document.querySelector('#bed-cancel').hidden = false;
  setMessage(document.querySelector('#bed-inventory-message'),
    relocationLocked
      ? 'Ward and room relocation is disabled while this bed is occupied or awaiting clearance. You can still update the bed identifier and type.'
      : 'Ward and room can be changed while the bed is available and unoccupied.',
    relocationLocked ? 'error' : 'success');
  document.querySelector('#bed-management-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function resetBedForm() {
  document.querySelector('#bed-form').reset();
  document.querySelector('#bed-id').value = '';
  document.querySelector('#bed-ward-id').disabled = false;
  document.querySelector('#bed-room-id').disabled = false;
  document.querySelector('#bed-form button[type="submit"]').textContent = 'Save bed';
  document.querySelector('#bed-cancel').hidden = true;
  setMessage(document.querySelector('#bed-inventory-message'), '', '');
  populateBedFormRooms();
}

function focusBedRoom(roomId) {
  const room = resourceHierarchy.rooms.find(item => String(item.id) === String(roomId));
  if (!room) return;
  setSelectValue(document.querySelector('#bed-filter-ward'), room.ward_id, room.ward_name);
  populateBedFilterRooms();
  setSelectValue(document.querySelector('#bed-filter-room'), room.id, `Room ${room.room_number}`);
  renderBeds();
}

async function saveBed(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const fields = new FormData(form);
  const id = document.querySelector('#bed-id').value;
  const payload = {
    bedNumber: fields.get('bedNumber'),
    bedType: fields.get('bedType')
  };
  const wardId = fields.get('wardId');
  const roomId = fields.get('roomId');
  if (wardId) payload.wardId = Number(wardId);
  if (roomId) payload.roomId = Number(roomId);
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await api(id ? `/api/resources/beds/${id}` : '/api/resources/beds', {
      method: id ? 'PATCH' : 'POST',
      body: JSON.stringify(payload)
    });
    resetBedForm();
    await loadResources();
    await loadSummary();
    if (roomId) focusBedRoom(roomId);
    setMessage(document.querySelector('#bed-inventory-message'),
      id ? 'Bed updated.' : 'Bed created in the selected ward and room.', 'success');
  } catch (error) {
    setMessage(document.querySelector('#bed-inventory-message'), error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

async function saveBedStatus(bedId) {
  const select = document.querySelector(`[data-bed-status="${bedId}"]`);
  if (!select) return;
  const message = document.querySelector('#room-bed-message');
  try {
    await api(`/api/resources/beds/${bedId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: select.value })
    });
    await loadResources();
    await loadSummary();
    setMessage(message, 'Bed status updated.', 'success');
  } catch (error) {
    setMessage(message, error.message, 'error');
  }
}

function renderAvailability() {
  const overview = resourceHierarchy.overview;
  if (!overview) return;
  const totals = overview.totals;
  const unavailable = Number(totals.unavailable_beds || 0) + Number(totals.cleaning_beds || 0);
  const values = {
    wards: totals.ward_count,
    rooms: totals.room_count,
    beds: totals.bed_count,
    available: totals.available_beds,
    occupied: totals.occupied_beds,
    unavailable
  };
  for (const [key, value] of Object.entries(values)) {
    const target = document.querySelector(`[data-hierarchy-stat="${key}"]`);
    if (target) target.textContent = value;
  }
  const note = document.querySelector('#resource-availability-note');
  if (note) {
    const parts = [];
    if (Number(totals.cleaning_beds || 0)) {
      parts.push(`${totals.cleaning_beds} bed(s) awaiting discharge or cleaning clearance.`);
    }
    if (Number(totals.unlinked_beds || 0)) {
      parts.push(`${totals.unlinked_beds} legacy bed(s) are not linked to a room and cannot be allocated.`);
    }
    note.textContent = parts.length ? parts.join(' ') : 'Every bed is linked to an active hierarchy record.';
  }
  const body = document.querySelector('#availability-ward-body');
  if (body) {
    body.innerHTML = overview.wards.length ? overview.wards.map(ward => `<tr>
      <td>${escapeHtml(ward.name)}</td>
      <td>${escapeHtml(ward.status)}</td>
      <td>${ward.room_count}</td>
      <td>${ward.bed_count}</td>
      <td>${ward.available_beds}</td>
      <td>${ward.occupied_beds}</td>
      <td>${ward.unavailable_beds}</td>
    </tr>`).join('') : '<tr><td colspan="7" class="empty">No wards are configured.</td></tr>';
  }
}

function renderResourceInventory(resources) {
  const body = document.querySelector('#resources-body');
  if (!body) return;
  body.innerHTML = resources.map(resource => `<tr>
    <td>${escapeHtml(resource.name)}</td><td>${escapeHtml(resource.category)}</td>
    <td>${escapeHtml(resource.location)}</td>
    <td><input type="number" min="0" step="1" value="${resource.quantity}" aria-label="Quantity for ${escapeHtml(resource.name)}" data-resource="${resource.id}"></td>
    <td>${formatDateTimeIST(resource.updated_at)}</td>
    <td><button class="button-small" data-save-resource="${resource.id}">Save</button></td>
  </tr>`).join('') || '<tr><td colspan="6" class="empty">No resource inventory is configured.</td></tr>';
  body.querySelectorAll('[data-save-resource]').forEach(button => button.addEventListener('click', async () => {
    const id = button.dataset.saveResource;
    const quantityInput = body.querySelector(`[data-resource="${id}"]`);
    if (!quantityInput.value.trim()) {
      setMessage(document.querySelector('#page-message'), 'Enter a whole-number resource quantity.', 'error');
      return;
    }
    const quantity = Number(quantityInput.value);
    button.disabled = true;
    try {
      await api(`/api/resources/${id}`, { method: 'PATCH', body: JSON.stringify({ quantity }) });
      await loadResources();
      await loadSummary();
      setMessage(document.querySelector('#page-message'), 'Resource quantity saved.', 'success');
    } catch (error) {
      setMessage(document.querySelector('#page-message'), error.message, 'error');
      button.disabled = false;
    }
  }));
}

async function loadResources() {
  const [{ resources }, { wards }, { rooms }, { beds }, overview] = await Promise.all([
    api('/api/resources'),
    api('/api/resources/wards'),
    api('/api/resources/rooms'),
    api('/api/resources/beds'),
    api('/api/resources/availability')
  ]);
  resourceHierarchy = { wards, rooms, beds, overview };
  renderResourceInventory(resources);
  populateHierarchySelects();
  renderWardTable();
  renderRooms();
  renderBeds();
  renderAvailability();
}

function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort((a, b) =>
    String(a).localeCompare(String(b), undefined, { numeric: true }));
}

function refreshNurseAssignmentScope() {
  const form = document.querySelector('#nurse-assignment-form');
  const scope = document.querySelector('#nurse-assignment-scope').value;
  form.querySelectorAll('[data-scope-group]').forEach(group => {
    group.hidden = group.dataset.scopeGroup !== scope;
  });
}

function populateNurseAssignmentRooms() {
  const ward = document.querySelector('#nurse-assignment-ward').value;
  const roomSelect = document.querySelector('#nurse-assignment-room');
  const previousRoom = roomSelect.value;
  const rooms = uniqueSorted(nurseAssignmentOptions.beds
    .filter(bed => !ward || bed.ward === ward)
    .map(bed => bed.room_number));
  roomSelect.innerHTML = '<option value="">Choose room…</option>' +
    rooms.map(room => `<option value="${escapeHtml(room)}">${escapeHtml(room)}</option>`).join('');
  if (previousRoom && rooms.includes(previousRoom)) roomSelect.value = previousRoom;
  renderNurseAssignmentBeds();
}

function renderNurseAssignmentBeds() {
  const container = document.querySelector('#nurse-assignment-bed-options');
  if (!container) return;
  const ward = document.querySelector('#nurse-assignment-ward').value;
  const room = document.querySelector('#nurse-assignment-room').value;
  if (!ward || !room) {
    container.innerHTML = '<span class="subtle">Choose a ward and room to load its beds.</span>';
    return;
  }
  const beds = nurseAssignmentOptions.beds.filter(bed =>
    bed.ward === ward && bed.room_number === room);
  if (!beds.length) {
    container.innerHTML = '<span class="subtle">No configured beds in this room.</span>';
    return;
  }
  const checked = new Set([...container.querySelectorAll('input[name="bedIds"]:checked')]
    .map(input => input.value));
  container.innerHTML = beds.map(bed => `<label class="checkbox-item">
    <input type="checkbox" name="bedIds" value="${bed.id}" ${checked.has(String(bed.id)) ? 'checked' : ''}>
    <span>${escapeHtml(bed.bed_number)} · ${escapeHtml(bed.bed_type)}${bed.assigned_nurse_name ? ` · assigned to ${escapeHtml(bed.assigned_nurse_name)}` : ''}${bed.patient_name ? ` · ${escapeHtml(bed.patient_name)}` : ''}</span>
  </label>`).join('');
}

async function loadNurseAssignmentOptions() {
  const previousNurse = document.querySelector('#nurse-assignment-nurse').value;
  const previousWard = document.querySelector('#nurse-assignment-ward').value;
  const previousRoom = document.querySelector('#nurse-assignment-room').value;
  const previousBeds = [...document.querySelectorAll('#nurse-assignment-bed-options input[name="bedIds"]:checked')]
    .map(input => input.value);
  const options = await api('/api/admin/nurse-assignments/options');
  nurseAssignmentOptions = {
    nurses: options.nurses || [],
    beds: options.beds || [],
    hasNurses: options.hasNurses !== false,
    hasLocatedBeds: options.hasLocatedBeds !== false
  };
  const hasNurses = nurseAssignmentOptions.nurses.length > 0;
  const hasBeds = nurseAssignmentOptions.beds.length > 0;
  const note = document.querySelector('#nurse-assignment-options-note');
  if (note) {
    note.textContent = hasNurses && hasBeds
      ? `${nurseAssignmentOptions.nurses.length} active nurse(s) and ${new Set(
        nurseAssignmentOptions.beds.map(bed => `${bed.ward} / ${bed.room_number}`)).size} located room(s) are available.`
      : !hasNurses
        ? 'No active nurse accounts are available. Create or reactivate a NURSE account in Staff Management first.'
        : 'No beds have ward and room details. Configure ward and room for real beds in Resource Monitoring first.';
  }

  const nurseSelect = document.querySelector('#nurse-assignment-nurse');
  nurseSelect.innerHTML = hasNurses
    ? '<option value="">Choose nurse…</option>' + nurseAssignmentOptions.nurses.map(nurse => {
      const activeCount = Number(nurse.active_assignment_count) || 0;
      const suffix = activeCount ? ` · ${activeCount} active assignment${activeCount === 1 ? '' : 's'}` : '';
      return `<option value="${nurse.id}" title="${escapeHtml(nurse.active_assignment_summary || 'No active assignment')}">#${nurse.id} · ${escapeHtml(nurse.name)} · ${escapeHtml(nurse.email)}${escapeHtml(suffix)}</option>`;
    }).join('')
    : '<option value="">No active nurses available</option>';
  nurseSelect.disabled = !hasNurses;
  if (previousNurse) nurseSelect.value = previousNurse;

  const wardSelect = document.querySelector('#nurse-assignment-ward');
  const wards = uniqueSorted(nurseAssignmentOptions.beds.map(bed => bed.ward));
  wardSelect.innerHTML = hasBeds
    ? '<option value="">Choose ward…</option>' + wards.map(ward =>
      `<option value="${escapeHtml(ward)}">${escapeHtml(ward)}</option>`).join('')
    : '<option value="">No located beds available</option>';
  wardSelect.disabled = !hasBeds;
  if (previousWard && wards.includes(previousWard)) wardSelect.value = previousWard;
  const submit = document.querySelector('#nurse-assignment-form button[type="submit"]');
  if (submit) submit.disabled = !hasNurses || !hasBeds;
  populateNurseAssignmentRooms();
  if (previousRoom) document.querySelector('#nurse-assignment-room').value = previousRoom;
  renderNurseAssignmentBeds();
  previousBeds.forEach(id => {
    const input = document.querySelector(`#nurse-assignment-bed-options input[name="bedIds"][value="${id}"]`);
    if (input) input.checked = true;
  });
}

async function loadNurseAssignments() {
  const status = document.querySelector('#nurse-assignment-status-filter')?.value ?? 'ACTIVE';
  const query = status ? `?status=${encodeURIComponent(status)}` : '';
  const editing = Boolean(document.querySelector('#nurse-assignment-id')?.value);
  const needsOptions = !editing && (nurseOptionsStale ||
    (!nurseAssignmentOptions.nurses.length && !nurseAssignmentOptions.beds.length));
  const [response] = await Promise.all([
    api(`/api/admin/nurse-assignments${query}`),
    needsOptions ? loadNurseAssignmentOptions() : Promise.resolve()
  ]);
  if (needsOptions) nurseOptionsStale = false;
  nurseAssignments = response.assignments || [];
  const body = document.querySelector('#nurse-assignments-body');
  const scopeLabels = { ROOM: 'Whole room', RANGE: 'Bed range', BEDS: 'Selected beds' };
  body.innerHTML = nurseAssignments.length ? nurseAssignments.map(assignment => {
    const beds = (assignment.beds || []).map(bed => escapeHtml(bed.bed_number)).join(', ') || '—';
    const statusBadge = assignment.status === 'ACTIVE'
      ? '<span class="badge badge-PROCESSED">ACTIVE</span>'
      : '<span class="badge badge-PENDING">ENDED</span>';
    return `<tr>
      <td><strong>${escapeHtml(assignment.nurse_name)}</strong><br><small>Staff #${escapeHtml(assignment.nurse_staff_id)} · ${escapeHtml(assignment.nurse_email || '')}</small></td>
      <td>${escapeHtml(assignment.ward)} / ${escapeHtml(assignment.room_number)}</td>
      <td>${escapeHtml(scopeLabels[assignment.scope] || assignment.scope)}${assignment.scope === 'RANGE' && assignment.bed_range_start ? `<br><small>${escapeHtml(assignment.bed_range_start)} – ${escapeHtml(assignment.bed_range_end || '')}</small>` : ''}</td>
      <td>${beds}</td>
      <td>${statusBadge}</td>
      <td>${escapeHtml(assignment.assigned_by_name || '—')}</td>
      <td>${formatDateTimeIST(assignment.started_at)}${assignment.ended_at ? `<br><small>Ended ${formatDateTimeIST(assignment.ended_at)}</small>` : ''}${assignment.end_reason ? `<br><small>${escapeHtml(assignment.end_reason)}</small>` : ''}</td>
      <td>${assignment.status === 'ACTIVE'
        ? `<button class="button-small" data-edit-assignment="${assignment.id}">Update</button> <button class="button-small button-secondary" data-end-assignment="${assignment.id}">End</button>`
        : '<span class="subtle">—</span>'}</td>
    </tr>`;
  }).join('') : '<tr><td colspan="8" class="empty">No nurse assignments match this filter.</td></tr>';
  body.querySelectorAll('[data-edit-assignment]').forEach(button => {
    button.addEventListener('click', () => editNurseAssignment(button.dataset.editAssignment));
  });
  body.querySelectorAll('[data-end-assignment]').forEach(button => {
    button.addEventListener('click', () => endNurseAssignment(button.dataset.endAssignment));
  });
}

function resetNurseAssignmentForm() {
  const form = document.querySelector('#nurse-assignment-form');
  form.reset();
  document.querySelector('#nurse-assignment-id').value = '';
  form.querySelector('button[type="submit"]').textContent = 'Assign nurse';
  form.querySelector('button[type="submit"]').disabled =
    !nurseAssignmentOptions.nurses.length || !nurseAssignmentOptions.beds.length;
  document.querySelector('#nurse-assignment-cancel').hidden = true;
  refreshNurseAssignmentScope();
  populateNurseAssignmentRooms();
  setMessage(document.querySelector('#nurse-assignment-message'), '');
}

function editNurseAssignment(id) {
  const assignment = nurseAssignments.find(item => String(item.id) === String(id));
  if (!assignment) return;
  document.querySelector('#nurse-assignment-id').value = assignment.id;
  document.querySelector('#nurse-assignment-nurse').value = String(assignment.nurse_staff_id);
  document.querySelector('#nurse-assignment-ward').value = assignment.ward;
  populateNurseAssignmentRooms();
  document.querySelector('#nurse-assignment-room').value = assignment.room_number;
  document.querySelector('#nurse-assignment-scope').value = assignment.scope;
  document.querySelector('#nurse-assignment-range-start').value = assignment.bed_range_start || '';
  document.querySelector('#nurse-assignment-range-end').value = assignment.bed_range_end || '';
  renderNurseAssignmentBeds();
  const selectedBedIds = new Set((assignment.beds || []).map(bed => String(bed.bed_id)));
  document.querySelectorAll('#nurse-assignment-bed-options input[name="bedIds"]').forEach(input => {
    input.checked = selectedBedIds.has(String(input.value));
  });
  document.querySelector('#nurse-assignment-notes').value = assignment.notes || '';
  document.querySelector('#nurse-assignment-form button[type="submit"]').textContent = 'Update assignment';
  document.querySelector('#nurse-assignment-form button[type="submit"]').disabled = false;
  document.querySelector('#nurse-assignment-cancel').hidden = false;
  refreshNurseAssignmentScope();
  setMessage(document.querySelector('#nurse-assignment-message'),
    `Updating ${assignment.nurse_name}'s assignment. Saving ends the current assignment and creates the updated one.`, '');
  document.querySelector('#nurse-assignments-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function saveNurseAssignment(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const fields = new FormData(form);
  const id = fields.get('id');
  const scope = fields.get('scope');
  const payload = {
    nurseStaffId: Number(fields.get('nurseStaffId')),
    ward: fields.get('ward'),
    roomNumber: fields.get('roomNumber'),
    scope,
    notes: fields.get('notes')
  };
  if (scope === 'RANGE') {
    payload.bedRangeStart = fields.get('bedRangeStart');
    payload.bedRangeEnd = fields.get('bedRangeEnd');
  }
  if (scope === 'BEDS') {
    payload.bedIds = [...form.querySelectorAll('input[name="bedIds"]:checked')]
      .map(input => Number(input.value));
  }
  const button = form.querySelector('button[type="submit"]');
  const message = document.querySelector('#nurse-assignment-message');
  button.disabled = true;
  try {
    const result = id
      ? await api(`/api/admin/nurse-assignments/${id}`, { method: 'PATCH', body: JSON.stringify(payload) })
      : await api('/api/admin/nurse-assignments', { method: 'POST', body: JSON.stringify(payload) });
    resetNurseAssignmentForm();
    nurseOptionsStale = true;
    await loadNurseAssignments();
    setMessage(message,
      `${id ? 'Assignment updated' : 'Nurse assigned'}: ${result.nurseName} covers ${result.ward} / Room ${result.roomNumber} (${result.beds?.length ?? 0} beds).`,
      'success');
  } catch (error) {
    setMessage(message, error.message, 'error');
  } finally {
    button.disabled = !nurseAssignmentOptions.nurses.length || !nurseAssignmentOptions.beds.length;
  }
}

async function endNurseAssignment(id) {
  const assignment = nurseAssignments.find(item => String(item.id) === String(id));
  if (!assignment) return;
  const reason = window.prompt(
    `Reason for ending ${assignment.nurse_name}'s responsibility for ${assignment.ward} / Room ${assignment.room_number}?`,
    '');
  if (reason === null) return;
  try {
    await api(`/api/admin/nurse-assignments/${id}/end`, {
      method: 'POST', body: JSON.stringify({ reason })
    });
    nurseOptionsStale = true;
    await loadNurseAssignments();
    setMessage(document.querySelector('#nurse-assignment-message'),
      'Nurse assignment ended. Its history remains available in the ended filter.', 'success');
  } catch (error) {
    setMessage(document.querySelector('#nurse-assignment-message'), error.message, 'error');
  }
}

async function createStaff(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button[type="submit"]');
  const message = document.querySelector('#staff-message');
  if (submit.dataset.busy === 'true') return;
  const fields = new FormData(form);
  const label = submit.textContent;
  submit.dataset.busy = 'true';
  submit.disabled = true;
  submit.textContent = 'Creating account…';
  form.setAttribute('aria-busy', 'true');
  setMessage(message, 'Creating the staff account…', '');
  try {
    let result;
    try {
      result = await api('/api/admin/staff', {
        method: 'POST',
        body: JSON.stringify({
          name: fields.get('name'),
          email: fields.get('email'),
          role: fields.get('role')
        })
      });
    } catch (error) {
      setMessage(message, error.message, 'error');
      return;
    }
    form.reset();
    staffPage = 1;
    const emailAccepted = ['SENT', 'QUEUED'].includes(result.emailDelivery.status);
    setMessage(message, result.emailDelivery.message, emailAccepted ? 'success' : 'error');
    try {
      await loadStaff();
      await loadSummary();
    } catch (error) {
      setMessage(
        message,
        `Staff account was created, but the dashboard refresh failed: ${error.message}`,
        'error'
      );
    }
  } finally {
    submit.dataset.busy = 'false';
    submit.disabled = false;
    submit.textContent = label;
    form.removeAttribute('aria-busy');
  }
}

loadAdminPage();
