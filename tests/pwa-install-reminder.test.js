const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const ui = fs.readFileSync(path.join(root, 'core-ui.js'), 'utf8');
const sw = fs.readFileSync(path.join(root, 'service-worker.js'), 'utf8');

test('mobile PWA reminder is not dependent on beforeinstallprompt or navbar timing', () => {
  assert.match(ui, /showPwaInstallBanner\(\)/);
  assert.match(ui, /window\.setTimeout\(showPwaInstallBanner, 900\)/);
  assert.doesNotMatch(ui, /!document\.querySelector\('nav\.navbar'\)/);
  assert.match(ui, /isPwaMobileBrowser\(\)/);
});

test('manual installation guidance exists for iOS and Android browsers', () => {
  assert.match(ui, /iPhone/);
  assert.match(ui, /Android/);
  assert.match(ui, /إضافة إلى الشاشة الرئيسية/);
});

test('native install prompt is still used when the browser supports it', () => {
  assert.match(ui, /beforeinstallprompt/);
  assert.match(ui, /promptEvent\.prompt\(\)/);
  assert.match(ui, /appinstalled/);
});

test('service worker cache is versioned for the mobile install reminder update', () => {
  assert.match(sw, /festival-app-v159-auto-update/);
  assert.match(sw, /festival-shell-v159/);
  assert.match(sw, /festival-api-v159/);
});
