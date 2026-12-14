(function () {
  const { api, escapeHtml, renderHeader, setMessage, formatDateTimeIST } = HospitalApp;
  function badge(value) {
    return `<span class="badge badge-${escapeHtml(value)}">${escapeHtml(String(value).replaceAll('_', ' '))}</span>`;
  }

  let refreshTimer = null;
  let refreshLastAt = 0;
  let refreshing = false;
  let refreshPending = false;
  const REFRESH_MIN_INTERVAL_MS = 1000;

  async function refresh(config) {
    const results = await Promise.allSettled([
      loadEvents(config), loadNotifications(),
      config.loadResources === false ? Promise.resolve() : loadResources(),
      config.onUpdate ? config.onUpdate() : Promise.resolve()
    ]);
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) {
      const message = failures[0].reason?.message || 'Dashboard data could not be loaded.';
      setMessage(document.querySelector('#page-message'), message, 'error');
    }
    return failures;
  }

  function refreshNow(config) {
    if (refreshing) {
      refreshPending = true;
      return;
    }
    refreshing = true;
    Promise.resolve(refresh(config)).finally(() => {
      refreshing = false;
      if (refreshPending) {
        refreshPending = false;
        refreshNow(config);
      }
    });
  }

  // Several live-update messages arrive for a single event; throttle so they
  // collapse into at most one dashboard reload per second.
  function scheduleRefresh(config) {
    if (refreshTimer) return;
    const wait = Math.max(0, refreshLastAt + REFRESH_MIN_INTERVAL_MS - Date.now());
    if (wait === 0) {
      refreshLastAt = Date.now();
      refreshNow(config);
      return;
    }
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refreshLastAt = Date.now();
      refreshNow(config);
    }, wait);
  }

  async function start(config) {
    try {
      const { user } = await api('/api/auth/staff/me');
      if (user.role !== config.role) {
        window.location.replace(`/${user.role.toLowerCase().replace('_staff', '')}.html`);
        return;
      }
      renderHeader(user, false);
      await refresh(config);
      document.querySelector('#event-form')?.addEventListener('submit', event => submitEvent(event, config));
      HospitalApp.connectLiveUpdates(false, () => scheduleRefresh(config), { skipInitialRefresh: true });
    } catch (error) {
      setMessage(document.querySelector('#page-message'), error.message, 'error');
    }
  }

  async function loadEvents(config) {
    const { events } = await api(`${config.endpoint}/events`);
    const body = document.querySelector('#events-body');
    const openAlerts = events.filter(event => event.status !== 'RESOLVED').length;
    const doctorAlerts = document.querySelector('[data-doctor-stat="alerts"]');
    const nurseAlerts = document.querySelector('[data-nurse-stat="alerts"]');
    if (doctorAlerts) doctorAlerts.textContent = openAlerts;
    if (nurseAlerts) nurseAlerts.textContent = openAlerts;
    const emergencyCases = events.filter(event =>
      ['EMERGENCY', 'EMERGENCY_REGISTERED'].includes(event.event_type) && event.status !== 'RESOLVED'
    );
    const emergencyCaseCount = document.querySelector('[data-emergency-stat="cases"]');
    const emergencyAlertCount = document.querySelector('[data-emergency-stat="alerts"]');
    if (emergencyCaseCount) emergencyCaseCount.textContent = emergencyCases.length;
    if (emergencyAlertCount) emergencyAlertCount.textContent = events.filter(event =>
      ['URGENT', 'CRITICAL'].includes(event.priority) && event.status !== 'RESOLVED'
    ).length;
    if (!events.length) {
      body.innerHTML = '<tr><td colspan="6" class="empty">No events in your queue yet.</td></tr>';
      return;
    }
    body.innerHTML = events.map(event => `<tr data-event-type="${escapeHtml(event.event_type)}">
      <td>#${event.id}<br><small>${formatDateTimeIST(event.created_at)}</small></td>
      <td>${escapeHtml(event.event_type.replaceAll('_', ' '))}${event.patient_name ? `<br><small>${escapeHtml(event.patient_name)} · ${escapeHtml(event.patient_code)}</small>` : ''}</td>
      <td>${escapeHtml(event.summary)}</td>
      <td>${badge(event.priority)}</td>
      <td>${badge(event.status)}</td>
      <td>${event.status === 'RESOLVED' ? 'Complete' :
        ['PENDING', 'PROCESSING'].includes(event.status) ? 'Queued for processing' : `<div class="status-control">
        <select aria-label="Status for event ${event.id}" data-status="${event.id}">
          ${['ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED'].map(status => `<option value="${status}" ${event.status === status ? 'selected' : ''}>${status.replaceAll('_', ' ')}</option>`).join('')}
        </select>
        <button class="button-small" data-save-status="${event.id}">Save</button>
      </div>`}</td>
    </tr>`).join('');
    body.querySelectorAll('[data-save-status]').forEach(button => {
      button.addEventListener('click', async () => {
        const id = button.dataset.saveStatus;
        const status = body.querySelector(`[data-status="${id}"]`).value;
        button.disabled = true;
        try {
          await api(`${config.endpoint}/events/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) });
          await loadEvents(config);
        } catch (error) {
          setMessage(document.querySelector('#page-message'), error.message, 'error');
          button.disabled = false;
        }
      });
    });
  }

  async function loadNotifications() {
    const { notifications } = await api('/api/notifications?unread=true');
    const container = document.querySelector('#notifications');
    if (!notifications.length) {
      container.innerHTML = '<div class="empty">You are up to date.</div>';
      return;
    }
    container.innerHTML = notifications.slice(0, 8).map(item => `<article class="notification unread">
      <div><strong>${escapeHtml(item.title)}</strong><p>${escapeHtml(item.message)}</p><small>${formatDateTimeIST(item.created_at)}</small></div>
      <button class="button-small button-secondary" data-read="${item.id}">Mark read</button>
    </article>`).join('');
    container.querySelectorAll('[data-read]').forEach(button => button.addEventListener('click', async () => {
      try {
        await api(`/api/notifications/${button.dataset.read}/read`, { method: 'PATCH' });
        await loadNotifications();
      } catch (error) {
        setMessage(document.querySelector('#page-message'), error.message, 'error');
      }
    }));
  }

  async function loadResources() {
    const container = document.querySelector('#resource-list');
    if (!container) return;
    const { resources } = await api('/api/resources');
    const trackedResources = document.querySelector('[data-emergency-stat="resources"]');
    if (trackedResources) trackedResources.textContent = resources.length;
    container.innerHTML = resources.map(resource => `<div class="resource">
      <strong>${escapeHtml(resource.name)} <span>${resource.quantity}</span></strong>
      <span>${escapeHtml(resource.category)} · ${escapeHtml(resource.location)}</span>
    </div>`).join('');
  }

  async function submitEvent(event, config) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const payload = {
      eventType: fields.get('eventType'),
      priority: fields.get('priority'),
      summary: fields.get('summary'),
      patientId: fields.get('patientId') || null
    };
    const message = document.querySelector('#event-message');
    const submit = form.querySelector('button[type="submit"]');
    submit.disabled = true;
    try {
      await api('/api/events', { method: 'POST', body: JSON.stringify(payload) });
      form.reset();
      setMessage(message, 'Event received and added to the processing queue.', 'success');
      await loadEvents(config);
    } catch (error) {
      setMessage(message, error.message, 'error');
    } finally {
      submit.disabled = false;
    }
  }

  window.HospitalRoleDashboard = { start };
}());
