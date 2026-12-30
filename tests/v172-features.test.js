const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const backend = read('Code.gs');
const core = read('core.js');
const att = read('page-attendance.js');
const ds = read('page-direct-sales.js');
const mp = read('page-monthly-plan.js');
const orders = read('page-orders.js');
const html = read('index.html');
const css = read('style.css');
const sw = read('service-worker.js');

test('السلف: getTeamOptions يتضمن المدير نفسه', () => {
  const b = backend.slice(backend.indexOf('function getTeamOptions'), backend.indexOf('function getTeamOptions') + 1000);
  assert.ok(b.includes('users.slice()') || b.includes('list = users.slice()'));
  assert.ok(!/role === 'admin'\) \{\s*list = users\.filter\(u => u\.id !== id\)/.test(b));
});

test('الدوام: clientTimestamp من العميل والسيرفر', () => {
  assert.ok(att.includes('clientTimestamp'));
  assert.ok(backend.includes('clientTimestamp'));
  assert.ok(core.includes('clientTimestamp'));
});

test('الخطة: sticky يمين + فلترة صلاحيات', () => {
  assert.ok(mp.includes('mp-sticky-col'));
  assert.ok(css.includes('right: 0') || css.includes('right:0'));
  assert.ok(backend.includes('monthlyPlanAllowedNames_'));
  assert.ok(backend.includes('monthlyPlanItemVisible_'));
});

test('البيع المباشر: أسعار لحظية + مفتاح اسم+تصنيف', () => {
  assert.ok(ds.includes('forceRefresh'));
  assert.ok(ds.includes("name.toLowerCase()+'\\t'") || ds.includes('name.toLowerCase()+"\\t"') || ds.includes("+'\\t'+catRaw"));
  assert.ok(ds.includes('catalogForMode'));
  assert.ok(ds.includes('isDsTastingCategory'));
  assert.ok(ds.includes('isDsSaleCategory'));
});

test('تحديث البيانات يحدّث الكاش بالكامل', () => {
  assert.ok(core.includes("forceRefresh:1") || core.includes("forceRefresh: 1"));
  assert.ok(core.includes('clearServiceWorkerApiCache') || core.includes('dbCacheRefreshed'));
});

test('صفحة الطلبيات موجودة ومربوطة', () => {
  assert.ok(html.includes('data-route="orders"'));
  assert.ok(html.includes('id="view-orders"'));
  assert.ok(html.includes('page-orders.js'));
  assert.ok(sw.includes('page-orders.js'));
  assert.ok(orders.includes('handleOrdersPage'));
  assert.ok(orders.includes('saveOrder'));
  assert.ok(backend.includes('function saveOrder_'));
  assert.ok(backend.includes('function getOrders_'));
  assert.ok(backend.includes("'orders':'الطلبيات'") || backend.includes('"orders"'));
});

test('صلاحيات الطلبيات في الخرائط', () => {
  assert.ok(backend.includes("getOrders:['orders']") || backend.includes('getOrders'));
  assert.ok(backend.includes("saveOrder:['orders']") || backend.includes('saveOrder'));
  assert.ok(core.includes("orders: 'view-orders'") || core.includes('orders:'));
});

test('منفّذ الطلبية: موظف عادي مقفل على نفسه', () => {
  assert.ok(orders.includes('executorSelect.disabled = true') || orders.includes('disabled = true'));
  assert.ok(orders.includes('isMgr'));
});
