const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const sw = fs.readFileSync(path.join(root, 'service-worker.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

test('service worker cache versions are bumped so clients replace old app shell caches', () => {
  assert.match(sw, /festival-shell-v\d+/);
  assert.match(sw, /festival-api-v\d+/);
  assert.match(html, /service-worker\.js\?v=\d+/);
});

test('clients check for updates on focus, online, visibility, and periodically', () => {
  assert.match(html, /reg\.update\(\)/);
  assert.match(html, /addEventListener\('online'/);
  assert.match(html, /addEventListener\('focus'/);
  assert.match(html, /visibilitychange/);
  // سياسة التحديث الحالية: فحص كل 5 ثوانٍ (site-version updatePolicy)
  assert.match(html, /setInterval\([^,]+,\s*5\s*\*\s*1000\)/);
});

test('new service worker controller triggers automatic reload', () => {
  assert.match(html, /controllerchange/);
  assert.match(html, /window\.location\.reload\(\)/);
});
