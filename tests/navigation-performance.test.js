const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const core = read('core.js');

test('page permissions are refreshed in the background without returning early from navigation', () => {
  const start = core.indexOf('// تحديث الصلاحيات بالخلفية: لا نوقف التنقل');
  const end = core.indexOf('// طبّع المسار قبل الرسم', start);
  assert.ok(start >= 0 && end > start, 'permission refresh block should exist');
  const block = core.slice(start, end);
  assert.match(block, /ensurePagePermissionsFresh\(user, \{ force: false \}\)/);
  assert.match(block, /pendingPermissionRoute/);
  assert.doesNotMatch(block, /await\s+ensurePagePermissionsFresh/, 'navigation must not wait for the permissions request');
});

test('revisiting a mounted page uses a per-route cooldown instead of refreshing every tab click', () => {
  assert.match(core, /const routeRefreshCooldownMs = \{/);
  assert.match(core, /const allowRefresh = !previousRefresh \|\| \(now - previousRefresh >= cooldown\)/);
  assert.match(core, /detail: \{ route, allowRefresh, cooldownMs: cooldown/);
});

test('expensive page revisit handlers honor allowRefresh', () => {
  const guarded = [
    ['page-dashboard.js', /event\.detail\.allowRefresh !== false/],
    ['page-history.js', /event\.detail\.allowRefresh !== false/],
    ['page-movement.js', /event\.detail\.allowRefresh !== false/],
    ['page-attendance.js', /event\.detail\.allowRefresh !== false/],
    ['page-monthly-plan.js', /event(?:\?\.)?\.?(?:detail)\.(?:allowRefresh === false|allowRefresh !== false)/],
    ['page-permissions.js', /event\.detail\.allowRefresh !== false/],
    ['page-salary.js', /event\.detail\?\.allowRefresh === false/],
    ['page-exec-report.js', /event\.detail\.allowRefresh !== false/],
    ['page-ads.js', /e\.detail\.allowRefresh !== false/],
    ['page-notifications.js', /event\.detail\.allowRefresh !== false/],
    ['page-expenses.js', /(?:event|ev)\.detail(?:\?\.|\.)allowRefresh !== false/],
    ['page-report-center.js', /e\.detail\.allowRefresh\s*!==\s*false/]
  ];
  for (const [file, pattern] of guarded) assert.match(read(file), pattern, `${file} should respect revisit throttle`);
});

test('currency settings refresh is single-flight and uses a five-minute cache', () => {
  assert.match(core, /let currencySettingsRefreshPromise = null/);
  assert.match(core, /now - currencySettingsCheckedAt < 300000/);
  assert.match(core, /apiGet\('getInitialData', \{\}\)/);
  const start = core.indexOf('async function refreshCurrencyFromReportSettings');
  const end = core.indexOf('window.refreshCurrencyFromReportSettings', start);
  assert.doesNotMatch(core.slice(start, end), /apiGet\('getInitialData', \{\s*forceRefresh/);
});

test('offline queue synchronization is deferred until browser idle after startup', () => {
  const start = core.indexOf("document.addEventListener('DOMContentLoaded', () => {\n    setupCacheRefreshButtons();");
  const end = core.indexOf('// ===================================================================\n//                     SPA ROUTER', start);
  const block = core.slice(start, end);
  assert.match(block, /requestIdleCallback\(runIdleSync/);
  assert.match(block, /setTimeout\(runIdleSync, 2500\)/);
});
