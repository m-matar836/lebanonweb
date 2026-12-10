const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'style.css'), 'utf8');
const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const core = fs.readFileSync(path.join(root, 'core.js'), 'utf8');
const sw = fs.readFileSync(path.join(root, 'service-worker.js'), 'utf8');

test('Cairo @import stays before all CSS rules so the browser does not ignore it', () => {
  const importAt = css.indexOf("@import url('https://fonts.googleapis.com/css2?family=Cairo:");
  assert.notEqual(importAt, -1);
  const beforeImport = css.slice(0, importAt);
  assert.doesNotMatch(beforeImport, /(^|\n)\s*[^/*\s][^;{]*\{/m);
  assert.match(css, /font-family:\s*'Cairo',\s*system-ui,\s*sans-serif/);
});

test('no global d-none override conflicts with Bootstrap display utilities', () => {
  assert.doesNotMatch(css, /^\s*\.d-none\s*\{/m);
});

test('splash remains visible until the route boot is completed', () => {
  assert.doesNotMatch(css, /animation:\s*splashHide[^;]*\.85s/);
  assert.match(core, /classList\.add\('hamwi-app-ready'\)/);
  assert.match(core, /clearTimeout\(window\.__hamwiBootFallbackTimer\)/);
});

test('boot fallback reveals login instead of leaving a white screen if scripts fail', () => {
  assert.match(index, /__hamwiBootFallbackTimer/);
  assert.match(index, /تعذر استعادة الجلسة تلقائيًا/);
  assert.match(index, /20000/);
});

test('permission refresh has a bounded timeout while normal API calls keep their original timeout', () => {
  assert.match(core, /action === 'getMyPagePermissions' \? 12000 : 120000/);
  assert.match(core, /controller\.abort\(\)/);
});

test('Apps Script endpoint remains a configured deployed web-app URL', () => {
  assert.match(core, /const SCRIPT_URL = "https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec"/);
});

test('service worker cache version is bumped for the new admin/currency release', () => {
  assert.match(sw, /festival-app-v120-notification-senders-spa-navigation-ads-cleanup-speed/);
});
