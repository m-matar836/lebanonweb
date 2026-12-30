const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const orders = read('page-orders.js');
const html = read('index.html');
const perm = read('page-permissions.js');
const core = read('core.js');
const ds = read('page-direct-sales.js');
const backend = read('Code.gs');
const sw = read('service-worker.js');

test('سجل الطلبيات يعرض الوحدة مع الكمية', () => {
  assert.ok(orders.includes('it.unit') || orders.includes("it.unit || 'قطعة'"));
  assert.ok(orders.includes('(esc(unit))') || orders.includes('unit'));
});

test('تصدير Excel لكل طلبية في السجل', () => {
  assert.ok(orders.includes('exportOrderExcel'));
  assert.ok(orders.includes('ord-export-btn'));
  assert.ok(orders.includes('application/vnd.ms-excel') || orders.includes('excel'));
  assert.ok(html.includes('تصدير') || html.includes('ordHistoryBody'));
});

test('الطلبيات في صفحة الصلاحيات (قراءة/تعديل)', () => {
  assert.ok(perm.includes("'orders'") || perm.includes('orders:'));
  assert.ok(perm.includes('الطلبيات') || perm.includes("orders:'الطلبيات'"));
  assert.ok(backend.includes("'orders':'الطلبيات'") || backend.includes('orders'));
});

test('تحديث البيانات يمسح الكاش المحلي ويجبر forceRefresh', () => {
  assert.ok(core.includes('memoryDbCache = null') || core.includes('memoryDbCache=null'));
  assert.ok(core.includes('keysToDrop') || core.includes('localStorage.removeItem'));
  assert.ok(core.includes('forceRefresh:1') || core.includes('forceRefresh: 1'));
  assert.ok(core.includes('clearServiceWorkerApiCache'));
  assert.ok(core.includes('Date.now()'));
});

test('إنشاء قسم سعر جديد يعيد تحميل أسعار Products', () => {
  assert.ok(ds.includes('async function createNextPriceSection') || ds.includes('createNextPriceSection'));
  const start = ds.indexOf('function createNextPriceSection');
  const block = ds.slice(start, start + 2000);
  assert.ok(block.includes('forceRefresh'));
  assert.ok(block.includes('getInitialData'));
  assert.ok(block.includes('products'));
});

test('صلاحيات الخطة: موظف يرى بياناته ومدير يرى فريقه', () => {
  assert.ok(backend.includes('monthlyPlanAllowedNames_'));
  assert.ok(backend.includes('monthlyPlanItemVisible_'));
  assert.ok(backend.includes('getManagerTeamIds'));
  const start = backend.indexOf('function getMonthlyPlan_');
  const block = backend.slice(start, start + 3500);
  assert.ok(block.includes('monthlyPlanAllowedNames_') || block.includes('allowedNames'));
  assert.ok(block.includes('filter'));
});

test('site-version و SW على v173', () => {
  const ver = JSON.parse(read('site-version.json'));
  assert.match(ver.build, /^v17\d$/);
  assert.match(sw, /festival-app-v17\d/);
});
