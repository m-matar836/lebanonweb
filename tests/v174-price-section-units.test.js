const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const ds = read('page-direct-sales.js');
const core = read('core.js');
const backend = read('Code.gs');
const orders = read('page-orders.js');
const sw = read('service-worker.js');

test('قسم تعديل السعر: مرتجع السابق = سحب الجديد + أسعار Products', () => {
  const start = ds.indexOf('function createNextPriceSection');
  const block = ds.slice(start, start + 9000);
  assert.ok(block.includes('received: returnedQty') || block.includes('received:returnedQty') || block.includes('returnedQty'));
  assert.ok(block.includes('forceRefresh'));
  assert.ok(block.includes('getInitialData'));
  assert.ok(block.includes('productPrice') || block.includes('.ds-price'));
  assert.ok(block.includes('.ds-unit'));
  assert.ok(block.includes('previous'));
});

test('Products تُحمّل الوحدة unit من الشيت', () => {
  assert.ok(backend.includes("['unit','الوحدة'") || backend.includes("'unit'"));
  assert.ok(backend.includes('unit: unitVal') || backend.includes("unit: unitVal || 'قطعة'") || backend.includes('unit:'));
});

test('البيع المباشر والطلبيات تعرضان الوحدة من المنتج', () => {
  assert.ok(ds.includes('ds-unit'));
  assert.ok(ds.includes("p.unit") || ds.includes('p?.unit'));
  assert.ok(orders.includes('unit') && (orders.includes("p.unit") || orders.includes("it.unit")));
});

test('زر تحديث البيانات يمسح الكاش ويجبر إعادة الجلب', () => {
  assert.ok(core.includes('refreshAppCache'));
  assert.ok(core.includes('clearServiceWorkerApiCache'));
  assert.ok(core.includes('memoryDbCache = null') || core.includes('memoryDbCache=null'));
  assert.ok(core.includes('forceRefresh:1') || core.includes('forceRefresh: 1'));
  assert.ok(core.includes('keysToDrop') || core.includes('localStorage.removeItem'));
  assert.ok(core.includes('appDataRefreshed'));
});

test('صلاحيات الخطة: فلترة حسب المدير والموظفين', () => {
  assert.ok(backend.includes('monthlyPlanAllowedNames_'));
  assert.ok(backend.includes('monthlyPlanItemVisible_'));
  assert.ok(backend.includes('getManagerTeamIds'));
});

test('site-version v174', () => {
  const ver = JSON.parse(read('site-version.json'));
  assert.equal(ver.build, 'v174');
  assert.match(sw, /festival-app-v174/);
});
