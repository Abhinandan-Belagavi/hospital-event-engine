(function () {
  const TOKEN_KEY = 'hospital.accessToken';
  const AUTH_KIND_KEY = 'hospital.authKind';
  const LOGIN_NOTICE_KEY = 'hospital.loginNotice';
  let redirectingToLogin = false;

  function setAuth(kind, token) {
    sessionStorage.setItem(TOKEN_KEY, token);
    sessionStorage.setItem(AUTH_KIND_KEY, kind);
  }

  function clearAuth() {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(AUTH_KIND_KEY);
  }

  function expectedAuthKind(url) {
    const path = new URL(url, window.location.origin).pathname;
    if (path === '/api/auth/staff/login' || path === '/api/auth/patient/login' ||
        path.startsWith('/api/auth/password-reset/')) return null;
    if (path.startsWith('/api/patient/') || path === '/api/live/patient' ||
        path === '/api/auth/patient/me') return 'PATIENT';
    if (path === '/api/auth/password' || path === '/api/auth/logout') {
      return sessionStorage.getItem(AUTH_KIND_KEY);
    }
    return 'STAFF';
  }

  function sendToLogin(isPatient, message = 'Your sign-in is no longer valid. Please sign in again.') {
    if (redirectingToLogin) return;
    redirectingToLogin = true;
    clearAuth();
    sessionStorage.setItem(LOGIN_NOTICE_KEY, message);
    window.location.replace(isPatient ? '/patient-login.html' : '/staff-login.html');
  }

  async function api(url, options) {
    const config = options || {};
    const kind = expectedAuthKind(url);
    const token = kind && kind === sessionStorage.getItem(AUTH_KIND_KEY)
      ? sessionStorage.getItem(TOKEN_KEY)
      : null;
    const headers = { 'Content-Type': 'application/json', ...(config.headers || {}) };
    for (const header of Object.keys(headers)) {
      if (header.toLowerCase() === 'authorization') delete headers[header];
    }
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(url, {
      ...config,
      headers,
      credentials: 'omit'
    });
    let data;
    try {
      data = response.status === 204 ? {} : await response.json();
    } catch (error) {
      if (response.status !== 401) {
        throw new Error('The server returned an unreadable response.');
      }
      data = {};
    }
    if (!response.ok) {
      const path = new URL(url, window.location.origin).pathname;
      const publicAuthRequest = path === '/api/auth/staff/login' ||
        path === '/api/auth/patient/login' || path.startsWith('/api/auth/password-reset/');
      if (response.status === 401 && !publicAuthRequest) {
        const patientPage = window.location.pathname.endsWith('patient.html') ||
          path.startsWith('/api/patient/') || path === '/api/auth/patient/me';
        sendToLogin(patientPage, data.error || 'Your sign-in has expired. Please sign in again.');
      }
      const error = new Error(data.error || 'The request could not be completed.');
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function setMessage(element, text, state) {
    if (!element) return;
    element.textContent = text || '';
    element.className = `message${state ? ` ${state}` : ''}`;
  }

  function connectLiveUpdates(isPatient, onUpdate, options) {
    const endpoint = isPatient ? '/api/live/patient' : '/api/live/staff';
    const skipInitialRefresh = Boolean(options?.skipInitialRefresh);
    let connectedOnce = false;
    let stopped = false;
    let controller;
    let reconnectTimer;
    let reconnectAttempts = 0;
    let refreshing = false;
    let pending = false;
    let liveStatusText = '';
    const recentEvents = new Set();

    const showLiveStatus = (text, kind) => {
      const element = document.querySelector('#page-message');
      if (!element) return;
      setMessage(element, text, kind);
      liveStatusText = text;
    };

    const clearLiveStatus = () => {
      const element = document.querySelector('#page-message');
      if (!liveStatusText || !element) return;
      if (element.textContent.trim() === liveStatusText) {
        setMessage(element, '');
        liveStatusText = '';
      }
    };

    const refresh = async () => {
      pending = true;
      if (refreshing) return;
      refreshing = true;
      try {
        while (pending) {
          pending = false;
          try {
            await onUpdate();
          } catch (error) {
            setMessage(document.querySelector('#page-message'), error.message, 'error');
          }
        }
      } finally {
        refreshing = false;
      }
    };

    async function connect() {
      const expectedKind = isPatient ? 'PATIENT' : 'STAFF';
      const token = sessionStorage.getItem(AUTH_KIND_KEY) === expectedKind
        ? sessionStorage.getItem(TOKEN_KEY)
        : null;
      if (!token) {
        sendToLogin(isPatient, 'Please sign in to continue.');
        return;
      }
      controller = new AbortController();
      try {
        const response = await fetch(endpoint, {
          headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
          cache: 'no-store',
          credentials: 'omit',
          signal: controller.signal
        });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          if (response.status === 401) {
            setMessage(document.querySelector('#page-message'),
              data.error || 'Your sign-in has expired. Please sign in again.', 'error');
            sendToLogin(isPatient, data.error || 'Your sign-in has expired. Please sign in again.');
            return;
          }
          if (response.status === 403) {
            setMessage(document.querySelector('#page-message'),
              data.error || 'You do not have permission to receive these updates.', 'error');
            stopped = true;
            return;
          }
          throw new Error(data.error || `Live updates returned HTTP ${response.status}.`);
        }

        reconnectAttempts = 0;
        clearLiveStatus();
        // The caller already rendered from a fresh fetch before connecting; skip
        // the duplicate initial load but always refresh after a reconnect.
        if (!skipInitialRefresh || connectedOnce) await refresh();
        connectedOnce = true;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        try {
          while (!stopped) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
            let separator;
            while ((separator = buffer.indexOf('\n\n')) !== -1) {
              const message = buffer.slice(0, separator);
              buffer = buffer.slice(separator + 2);
              const fields = message.split('\n');
              if (!fields.includes('event: update')) continue;
              const dataLine = fields.find(line => line.startsWith('data:'));
              if (!dataLine) continue;
              try {
                const update = JSON.parse(dataLine.slice(5).trim());
                if (update.eventId !== null && update.eventId !== undefined) {
                  const key = `${update.type}:${update.eventId}`;
                  if (recentEvents.has(key)) continue;
                  recentEvents.add(key);
                  if (recentEvents.size > 200) recentEvents.delete(recentEvents.values().next().value);
                }
                await refresh();
              } catch (error) {
                if (error instanceof SyntaxError) {
                  setMessage(document.querySelector('#page-message'), 'A live update could not be read.', 'error');
                } else {
                  setMessage(document.querySelector('#page-message'), error.message, 'error');
                }
              }
            }
          }
        } finally {
          reader.releaseLock();
        }
        if (!stopped) throw new Error('The live-update connection closed.');
      } catch (error) {
        if (stopped || error.name === 'AbortError') return;
        reconnectAttempts += 1;
        // A single transient disconnect (common when the browser suspends a
        // background tab) is not worth a red error banner. Escalate only when
        // reconnection keeps failing, and clear the notice once it recovers.
        if (reconnectAttempts >= 4) {
          showLiveStatus(`Live updates unavailable: ${error.message} Retrying…`, 'error');
        } else if (reconnectAttempts >= 2) {
          showLiveStatus('Live updates disconnected. Reconnecting…', 'info');
        }
        const delay = Math.min(3000 * (2 ** Math.min(reconnectAttempts - 1, 4)), 30000);
        reconnectTimer = setTimeout(connect, delay);
      }
    }

    connect();
    return {
      close() {
        stopped = true;
        clearTimeout(reconnectTimer);
        controller?.abort();
      }
    };
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[character]);
  }

  function formatBloodGroup(value) {
    const text = String(value ?? '').trim();
    if (!text) return '';
    return text.replace(/_POSITIVE$/i, '+').replace(/_NEGATIVE$/i, '-');
  }

  function formatDateTimeIST(value) {
    if (!value) return '—';
    const raw = String(value);
    const timestamp = /(?:Z|[+-]\d{2}:\d{2})$/i.test(raw)
      ? raw
      : `${raw.replace(' ', 'T')}Z`;
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return '—';
    return new Intl.DateTimeFormat('en-IN', {
      dateStyle: 'medium',
      timeStyle: 'medium',
      timeZone: 'Asia/Kolkata'
    }).format(date);
  }

  function renderHeader(user, isPatient) {
    const name = user.name || (user.role || '');
    const role = isPatient ? `Patient · ${user.patientCode}` : user.role.replaceAll('_', ' ');
    document.querySelectorAll('[data-user-name]').forEach(node => { node.textContent = name; });
    document.querySelectorAll('[data-user-role]').forEach(node => { node.textContent = role; });
    document.querySelectorAll('[data-logout]').forEach(button => {
      if (button.dataset.logoutReady) return;
      button.dataset.logoutReady = 'true';
      button.addEventListener('click', async () => {
        try {
          await api('/api/auth/logout', { method: 'POST' });
        } catch (error) {
          window.alert(error.message);
        } finally {
          sendToLogin(isPatient);
        }
      });
    });
    addPasswordChangeControl();
  }

  function addPasswordChangeControl() {
    const logout = document.querySelector('[data-logout]');
    if (!logout || document.querySelector('[data-change-password]')) return;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button-secondary button-small';
    button.dataset.changePassword = 'true';
    button.textContent = 'Change password';
    logout.parentElement.insertBefore(button, logout);
    button.addEventListener('click', () => passwordDialog().showModal());
  }

  function passwordDialog() {
    let dialog = document.querySelector('#password-change-dialog');
    if (dialog) return dialog;

    dialog = document.createElement('dialog');
    dialog.id = 'password-change-dialog';
    dialog.className = 'password-dialog';
    dialog.innerHTML = `
      <form id="password-change-form" class="login-form">
        <div class="dialog-heading">
          <div><h2>Change password</h2><p class="subtle">Confirm your current password to set a new one.</p></div>
          <button class="button-secondary button-small" type="button" data-close-dialog>Close</button>
        </div>
        <div class="field"><label for="current-password">Current password</label><input id="current-password" name="currentPassword" type="password" autocomplete="current-password" required></div>
        <div class="field"><label for="new-password">New password</label><input id="new-password" name="newPassword" type="password" minlength="8" maxlength="72" autocomplete="new-password" required></div>
        <div class="field"><label for="confirm-password">Confirm new password</label><input id="confirm-password" name="confirmPassword" type="password" minlength="8" maxlength="72" autocomplete="new-password" required></div>
        <p class="message" data-password-message aria-live="polite"></p>
        <button type="submit">Save new password</button>
      </form>`;
    document.body.append(dialog);

    const form = dialog.querySelector('#password-change-form');
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const fields = new FormData(form);
      const newPassword = fields.get('newPassword');
      if (newPassword !== fields.get('confirmPassword')) {
        setMessage(dialog.querySelector('[data-password-message]'), 'The new passwords do not match.', 'error');
        return;
      }
      const submit = form.querySelector('button[type="submit"]');
      submit.disabled = true;
      try {
        const result = await api('/api/auth/password', {
          method: 'PATCH',
          body: JSON.stringify({
            currentPassword: fields.get('currentPassword'),
            newPassword
          })
        });
        form.reset();
        setMessage(dialog.querySelector('[data-password-message]'), result.message, 'success');
      } catch (error) {
        setMessage(dialog.querySelector('[data-password-message]'), error.message, 'error');
      } finally {
        submit.disabled = false;
      }
    });
    dialog.querySelector('[data-close-dialog]').addEventListener('click', () => dialog.close());
    return dialog;
  }

  const pendingLoginNotice = typeof sessionStorage === 'undefined' || !window.location
    ? null
    : sessionStorage.getItem(LOGIN_NOTICE_KEY);
  if (pendingLoginNotice) {
    sessionStorage.removeItem(LOGIN_NOTICE_KEY);
    const messageId = window.location.pathname.endsWith('patient-login.html')
      ? '#patient-login-message'
      : '#staff-login-message';
    setMessage(document.querySelector(messageId), pendingLoginNotice, 'error');
  }

  window.HospitalApp = {
    api, setAuth, clearAuth, setMessage, escapeHtml, renderHeader,
    connectLiveUpdates, formatDateTimeIST, formatBloodGroup
  };
}());
