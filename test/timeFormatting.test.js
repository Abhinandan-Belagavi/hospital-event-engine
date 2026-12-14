const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

test('database UTC timestamps are formatted in Indian Standard Time', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'shared.js'), 'utf8');
  const context = { window: {} };
  vm.runInNewContext(source, context);
  const { formatDateTimeIST } = context.window.HospitalApp;
  assert.equal(formatDateTimeIST('2026-01-01 00:00:00'), '1 Jan 2026, 5:30:00 am');
  assert.equal(formatDateTimeIST(null), '—');
});
