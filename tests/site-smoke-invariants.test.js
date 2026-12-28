const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const files = {
  html: read('index.html'),
  core: read('core.js'),
  movement: read('page-movement.js'),
  reports: read('page-reports.js'),
  directSales: read('page-direct-sales.js'),
  backend: read('Code.gs'),
  sw: read('service-worker.js'),
  version: JSON.parse(read('site-version.json')),
};

test('ملفات الواجهة الأساسية موجودة وغير فارغة', () => {
  for (const name of ['index.html', 'core.js', 'page-movement.js', 'page-reports.js', 'Code.gs', 'service-worker.js']) {
    const p = path.join(root, name);
    assert.ok(fs.existsSync(p), name + ' missing');
    assert.ok(fs.statSync(p).size > 100, name + ' too small');
  }
});

test('site-version.json صالح وفيه build', () => {
  assert.ok(files.version.build);
  assert.match(String(files.version.build), /^v\d+$/);
});

test('service-worker يضم ملفات القشرة الأساسية', () => {
  assert.ok(files.sw.includes('index.html'));
  assert.ok(files.sw.includes('page-movement.js') || files.sw.includes('./page-movement.js'));
  assert.ok(files.sw.includes('page-reports.js') || files.sw.includes('./page-reports.js'));
});

test('مسارات التنقل الأساسية موجودة في index.html', () => {
  for (const route of ['login', 'reports', 'movement', 'dashboard', 'history', 'attendance']) {
    assert.ok(files.html.includes(`data-route="${route}"`) || files.html.includes(`id="view-${route}"`),
      'missing route/view: ' + route);
  }
});

test('صفحة الحركة مسجّلة في نظام الـ views', () => {
  assert.ok(files.movement.includes("registerView('movement'") || files.movement.includes('registerView("movement"'));
});

test('doGet/doPost موجودان في Code.gs', () => {
  assert.ok(files.backend.includes('function doGet'));
  assert.ok(files.backend.includes('function doPost'));
});

test('أفعال الحركة مسجّلة في صلاحيات الـ API', () => {
  assert.ok(files.backend.includes("addFestivalMovement"));
  assert.ok(files.backend.includes("getUserFestivalMovements"));
});

test('لا يوجد مسار ~/icons في HTML (مسارات نسبية فقط)', () => {
  assert.ok(!files.html.includes('src="~/'));
  assert.ok(!files.html.includes("src='~/"));
});

test('صفحة التقارير تفرّق بيع/تذوق', () => {
  assert.ok(files.reports.includes('getSaleProducts'));
  assert.ok(files.reports.includes('getTastingProducts'));
});

test('صفحة البيع المباشر موجودة وفيها تذوق', () => {
  assert.ok(files.directSales.length > 1000);
  assert.ok(files.directSales.includes('tasting') || files.directSales.includes('تذوق'));
});

test('أيقونات الشكاوي PNG تبدأ بتوقيع PNG صالح إن وُجدت', () => {
  const iconsDir = path.join(root, 'icons', 'complaints');
  if (!fs.existsSync(iconsDir)) return;
  for (const f of fs.readdirSync(iconsDir)) {
    if (!f.endsWith('.png')) continue;
    const buf = fs.readFileSync(path.join(iconsDir, f));
    assert.equal(buf[0], 0x89, f + ' bad PNG signature byte0');
    assert.equal(buf.slice(1, 4).toString('ascii'), 'PNG', f + ' bad PNG signature');
  }
});
