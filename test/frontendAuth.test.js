const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sharedScript = fs.readFileSync(
  path.join(__dirname, '..', 'frontend', 'js', 'shared.js'),
  'utf8'
);

function createFrontend(pathname, fetchImplementation, storage = new Map()) {
  const message = { textContent: '', className: 'message' };
  const redirects = [];
  const location = {
    origin: 'http://localhost',
    pathname,
    replace(url) { redirects.push(url); },
    assign(url) { redirects.push(url); }
  };
  const sessionStorage = {
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); },
    removeItem(key) { storage.delete(key); }
  };
  const context = {
    URL,
    AbortController,
    TextDecoder,
    setTimeout() { return 1; },
    clearTimeout() {},
    window: { location },
    document: {
      querySelector(selector) {
        return selector === '#staff-login-message' || selector === '#patient-login-message' ||
          selector === '#page-message' ? message : null;
      },
      querySelectorAll() { return []; }
    },
    sessionStorage,
    fetch: fetchImplementation
  };
  vm.runInNewContext(sharedScript, context);
  return { app: context.window.HospitalApp, message, redirects, sessionStorage, storage };
}

test('temporary API and live-update failures do not clear authentication or redirect', async () => {
  const frontend = createFrontend('/admin.html', async () => {
    throw new TypeError('Network unavailable');
  });
  frontend.app.setAuth('STAFF', 'staff-token');

  await assert.rejects(frontend.app.api('/api/notifications'), /Network unavailable/);
  assert.equal(frontend.sessionStorage.getItem('hospital.accessToken'), 'staff-token');
  assert.deepEqual(frontend.redirects, []);

  frontend.app.connectLiveUpdates(false, async () => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(frontend.sessionStorage.getItem('hospital.accessToken'), 'staff-token');
  assert.deepEqual(frontend.redirects, []);

  const unavailable = createFrontend('/admin.html', async () => ({
    ok: false,
    status: 503,
    async json() { return { error: 'Notifications are temporarily unavailable.' }; }
  }));
  unavailable.app.setAuth('STAFF', 'staff-token');
  await assert.rejects(unavailable.app.api('/api/notifications'), error => error.status === 503);
  assert.equal(unavailable.sessionStorage.getItem('hospital.accessToken'), 'staff-token');
  assert.deepEqual(unavailable.redirects, []);
});

test('only a confirmed unauthorized response redirects and its message appears on login', async () => {
  const storage = new Map();
  const frontend = createFrontend('/admin.html', async () => ({
    ok: false,
    status: 401,
    async json() { return { error: 'Your sign-in has expired. Please sign in again.' }; }
  }), storage);
  frontend.app.setAuth('STAFF', 'expired-token');

  await assert.rejects(frontend.app.api('/api/notifications'), error => error.status === 401);
  assert.deepEqual(frontend.redirects, ['/staff-login.html']);
  assert.equal(frontend.sessionStorage.getItem('hospital.accessToken'), null);

  const loginPage = createFrontend('/staff-login.html', async () => {}, storage);
  assert.equal(loginPage.message.textContent, 'Your sign-in has expired. Please sign in again.');
  assert.equal(loginPage.message.className, 'message error');
  assert.equal(loginPage.sessionStorage.getItem('hospital.loginNotice'), null);
});

test('staff and patient tabs keep separate authentication tokens', () => {
  const staff = createFrontend('/admin.html', async () => {});
  const patient = createFrontend('/patient.html', async () => {});
  staff.app.setAuth('STAFF', 'staff-token');
  patient.app.setAuth('PATIENT', 'patient-token');

  assert.equal(staff.sessionStorage.getItem('hospital.accessToken'), 'staff-token');
  assert.equal(patient.sessionStorage.getItem('hospital.accessToken'), 'patient-token');
  assert.equal(staff.sessionStorage.getItem('hospital.authKind'), 'STAFF');
  assert.equal(patient.sessionStorage.getItem('hospital.authKind'), 'PATIENT');
});
