const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const dashboard = fs.readFileSync(path.join(root, 'page-dashboard.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const core = fs.readFileSync(path.join(root, 'core.js'), 'utf8');
const code = fs.readFileSync(path.join(root, 'Code.gs'), 'utf8');
const notifications = fs.readFileSync(path.join(root, 'page-notifications.js'), 'utf8');
const ads = fs.readFileSync(path.join(root, 'page-ads.js'), 'utf8');
const permissions = fs.readFileSync(path.join(root, 'page-permissions.js'), 'utf8');
const sw = fs.readFileSync(path.join(root, 'service-worker.js'), 'utf8');

test('analytics dashboard has no map markup or map rendering code', () => {
  assert.doesNotMatch(html, /id="lebanonMapWrap"|id="lebanonHeatmap"/);
  assert.doesNotMatch(dashboard, /function renderLebanonMap|renderLebanonMap\(/);
  assert.doesNotMatch(dashboard, /LEBANON_GOVS/);
});

test('dashboard currency is sourced from ReportSettings and applied to all financial views', () => {
  assert.match(dashboard, /db\.currency \|\| \(db\.reportSettings && db\.reportSettings\.currency\)/);
  assert.match(dashboard, /setDashboardCurrency\(data\)/);
  assert.match(dashboard, /dashboardReportSales\(r\)/);
  assert.match(dashboard, /dashboardCurrencySymbol/);
  assert.match(dashboard, /isDashboardSaleEligible\(s\)/);
  assert.match(dashboard, /moneyText\(s\.value, 2\)/);
  assert.match(html, /data-currency-symbol/);
  assert.match(code, /function getDashboardData\(userId, userRole\)[\s\S]*?getReportSettingsCurrency_\(\)/);
});

test('client dashboard calculations and exports exclude unverified or foreign-currency sales', () => {
  assert.match(dashboard, /if \(!rawCurrency \|\| rawCurrency\.toUpperCase\(\) === 'UNVERIFIED'\) return false/);
  assert.match(dashboard, /normalizeDashboardCurrencyCode\(rawCurrency\) !== dashboardCurrencyCode/);
  assert.match(dashboard, /reportsToCSV\(filtered, \{ currencyCode: dashboardCurrencyCode/);
  assert.match(dashboard, /if \(!isDashboardSaleEligible\(s\)\) return;/);
  const csvStart = core.indexOf('function reportsToCSV(');
  const csvEnd = core.indexOf('\nfunction downloadTextFile', csvStart);
  assert.ok(csvStart >= 0 && csvEnd > csvStart, 'reportsToCSV function should be present');
  const csvFn = core.slice(csvStart, csvEnd);
  assert.match(csvFn, /rawCurrency === 'UNVERIFIED'/);
  assert.match(csvFn, /normalized !== currencyCode/);
  assert.match(csvFn, /cash','كاش','نقدي','نقداً','نقدا/);
  assert.match(csvFn, /salesTotal\.toFixed\(2\)/);
});

test('exports, backups and archives are visible or executable only for admin', () => {
  assert.match(html, /class="row g-4 mt-1 d-none" id="dashboardExportCardWrap"/);
  assert.match(html, /class="row g-4 mt-1 d-none" id="backupCardWrap"/);
  assert.match(html, /class="row g-4 mt-1 d-none" id="archiveCardWrap"/);
  assert.match(dashboard, /if \(role === 'admin' && exportCardWrap\)/);
  assert.match(dashboard, /if \(role === 'admin' && backupCardWrap\)/);
  assert.match(dashboard, /if \(role === 'admin' && archiveCardWrap\)/);
  for (const fn of ['archiveOldReports','archiveOldAttendance','setupWeeklyBackup','backupNow']) {
    assert.match(code, new RegExp(`function ${fn}\\(payload\\)[\\s\\S]{0,240}role !== 'admin'`));
  }
});

test('notifications page is routed, loaded, and supports mark-one and mark-all read actions', () => {
  assert.match(html, /data-route="notifications"/);
  assert.match(html, /id="view-notifications"/);
  assert.match(html, /page-notifications\.js/);
  assert.match(notifications, /apiGet\('getNotifications'/);
  assert.match(notifications, /apiPost\('markNotificationRead'/);
  assert.match(notifications, /apiPost\('markAllNotificationsRead'/);
  assert.match(code, /case "getNotifications": response = getNotifications_\(emp/);
  assert.match(code, /case \"markNotificationRead\":[\s\S]{0,100}markNotificationRead_\(payload, emp\)/);
  assert.match(code, /case \"markAllNotificationsRead\":[\s\S]{0,100}markAllNotificationsRead_\(emp\)/);
  assert.match(sw, /page-notifications\.js/);
});

test('permission screen refresh is guarded and reuses one listener on revisit', () => {
  assert.match(permissions, /let loadingPromise = null/);
  assert.match(permissions, /view\.dataset\.revisitBound !== '1'/);
  assert.match(permissions, /event\.detail\.route === 'page-permissions'/);
  assert.match(core, /viewActivationPromises/);
});

test('notifications expose the employee sender name stored with each notification', () => {
  assert.match(code, /senderName:\s*hm\.createdByName !== undefined \? String\(row\[hm\.createdByName\] \|\| ''\) : ''/);
  assert.match(notifications, /أرسل بواسطة:/);
});

test('navigation clicks are routed deterministically and the ads indicators are removed', () => {
  assert.match(core, /document\.addEventListener\('click',[\s\S]*?closest\('a\[data-route\]'\)/);
  assert.match(core, /location\.hash = target;\s*activateRoute\(\);/);
  assert.doesNotMatch(html, /id="adsReach"|id="adsImpressions"|id="adsEngagement"|id="adsClicks"/);
  assert.match(ads, /Date\.now\(\) - adsLastLoadedAt < 30000/);
});
