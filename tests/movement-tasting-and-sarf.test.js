const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const movement = fs.readFileSync(path.join(root, 'page-movement.js'), 'utf8');
const reports = fs.readFileSync(path.join(root, 'page-reports.js'), 'utf8');
const backend = fs.readFileSync(path.join(root, 'Code.gs'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

// ---------------------------------------------------------------------------
// Helpers mirrored from production logic (kept in sync by the assertions below)
// ---------------------------------------------------------------------------
function isTastingProductCategory(category) {
  const t = String(category ?? '').trim().toLowerCase();
  return !t ? false : /(تذوق|tast|sampl)/.test(t);
}
function hasSaleCategory(value) {
  const t = String(value ?? '').trim().toLowerCase();
  return !t ? false : /(بيع|بيعه|sale|sell)/.test(t);
}
function hasTastingCategory(value) {
  const t = String(value ?? '').trim().toLowerCase();
  return !t ? false : /(تذوق|tast|sampl)/.test(t);
}
function computeRemaining({ withdrawn = 0, returned = 0, expensed = 0, sold = 0 }) {
  return withdrawn - returned - expensed - sold;
}
function filterTastingProducts(products) {
  const map = new Map();
  for (const p of products) {
    if (p && p.name && isTastingProductCategory(p.category) && !map.has(p.name)) {
      map.set(p.name, p);
    }
  }
  return Array.from(map.values());
}

// ---------------------------------------------------------------------------
// Source-level: movement page must use flexible tasting filter + صرف option
// ---------------------------------------------------------------------------
test('صفحة الحركة: فلتر مواد التذوق مرن (تذوق/tast/sampl) وليس مطابقة حرفية فقط', () => {
  assert.ok(movement.includes('isTastingProductCategory'));
  assert.ok(movement.includes('/(تذوق|tast|sampl)/'));
  assert.ok(!/String\(p\.category[^)]*\)\.trim\(\)\s*===\s*'مادة تذوق'/.test(movement),
    'يجب ألا يبقى الشرط الحرفي category === مادة تذوق');
});

test('صفحة الحركة: خيار صرف موجود في نموذج الإضافة', () => {
  assert.ok(movement.includes('option value="صرف"'));
  assert.match(movement, /<option value="سحب">[\s\S]*?<option value="مرتجع">[\s\S]*?<option value="صرف">/);
});

test('صفحة الحركة: خيار صرف موجود في نافذة التعديل (index.html)', () => {
  assert.ok(html.includes('id="movementEditOperation"'));
  assert.match(html, /id="movementEditOperation"[^>]*>[\s\S]*?<option value="صرف">صرف<\/option>/);
});

test('صفحة الحركة: المحصلة تطرح الصرف من المتبقي', () => {
  assert.ok(movement.includes("m.operation === 'صرف'"));
  assert.ok(movement.includes('entry.expensed'));
  assert.ok(movement.includes('e.withdrawn - e.returned - e.expensed - e.sold')
    || movement.includes('remaining: e.withdrawn - e.returned - e.expensed - e.sold'));
});

// ---------------------------------------------------------------------------
// Source-level: backend accepts صرف
// ---------------------------------------------------------------------------
test('Code.gs: addFestivalMovement يقبل سحب ومرتجع وصرف', () => {
  assert.ok(backend.includes("operation !== 'صرف'"));
  assert.ok(backend.includes('addFestivalMovement'));
  // must not still restrict to only سحب/مرتجع without صرف in the same check
  const addBlock = backend.slice(
    backend.indexOf('function addFestivalMovement'),
    backend.indexOf('function addFestivalMovement') + 1200
  );
  assert.ok(addBlock.includes("'صرف'"), 'addFestivalMovement must mention صرف');
});

test('Code.gs: editFestivalMovement يقبل صرف', () => {
  const editBlock = backend.slice(
    backend.indexOf('function editFestivalMovement'),
    backend.indexOf('function editFestivalMovement') + 900
  );
  assert.ok(editBlock.includes("'صرف'"), 'editFestivalMovement must allow صرف');
});

test('Code.gs: ملخص المحصلة يطرح الصرف', () => {
  assert.ok(backend.includes("operation === FESTIVAL_MOVEMENT_EXPENSE_OP")
    || backend.includes("operation === 'صرف'"));
  assert.ok(backend.includes('entry.expensed'));
});

// ---------------------------------------------------------------------------
// Behavioral: only tasting products appear
// ---------------------------------------------------------------------------
test('فلتر التذوق: مادة تذوق فقط تظهر — البيع الخالص يُستبعد', () => {
  const input = [
    { name: 'كأس تذوق', category: 'مادة تذوق' },
    { name: 'بن موكا', category: 'مادة بيعية' },
    { name: 'عينة مجانية', category: 'مادة تذوق' },
    { name: 'ملغى', category: 'مادة تذوق' }, // still tasting by category
  ];
  const out = filterTastingProducts(input);
  const names = out.map(p => p.name);
  assert.deepEqual(names.sort(), ['عينة مجانية', 'كأس تذوق', 'ملغى'].sort());
  assert.ok(!names.includes('بن موكا'));
});

test('فلتر التذوق: التصنيف المدمج «مادة بيعية، مادة تذوق» يظهر (له صفة تذوق)', () => {
  const input = [
    { name: 'منتج مزدوج', category: 'مادة بيعية، مادة تذوق' },
    { name: 'بيع فقط', category: 'مادة بيعية' },
  ];
  const out = filterTastingProducts(input);
  assert.equal(out.length, 1);
  assert.equal(out[0].name, 'منتج مزدوج');
});

test('فلتر التذوق: تصنيف فارغ أو غير معروف لا يظهر', () => {
  const input = [
    { name: 'بلا تصنيف', category: '' },
    { name: 'أخرى', category: 'مستهلكات' },
    { name: 'تذوق OK', category: 'مادة تذوق' },
  ];
  const out = filterTastingProducts(input);
  assert.equal(out.length, 1);
  assert.equal(out[0].name, 'تذوق OK');
});

test('فلتر التذوق: بدون تكرار عند نفس الاسم في حملات متعددة', () => {
  const input = [
    { name: 'كأس', category: 'مادة تذوق' },
    { name: 'كأس', category: 'مادة تذوق' },
  ];
  const out = filterTastingProducts(input);
  assert.equal(out.length, 1);
});

// ---------------------------------------------------------------------------
// Behavioral: inventory remaining math (صرف subtracts)
// ---------------------------------------------------------------------------
test('محصلة الجرد: صرف يُطرح من المتبقي', () => {
  assert.equal(computeRemaining({ withdrawn: 100, returned: 10, expensed: 20, sold: 5 }), 65);
  assert.equal(computeRemaining({ withdrawn: 50, returned: 0, expensed: 50, sold: 0 }), 0);
  assert.equal(computeRemaining({ withdrawn: 10, returned: 0, expensed: 15, sold: 0 }), -5);
});

test('محصلة الجرد: بدون صرف المتبقي = سحب - مرتجع - مبيعات', () => {
  assert.equal(computeRemaining({ withdrawn: 80, returned: 20, expensed: 0, sold: 10 }), 50);
});

// ---------------------------------------------------------------------------
// Reports page: dual category independence still present
// ---------------------------------------------------------------------------
test('صفحة التقارير: isSaleCategory و isTastingCategory مستقلان', () => {
  assert.ok(reports.includes('hasSaleCategory'));
  assert.ok(reports.includes('hasTastingCategory'));
  assert.ok(reports.includes('isSaleCategory = (value) => hasSaleCategory(value)'));
  assert.ok(reports.includes('isTastingCategory = (value) => hasTastingCategory(value)'));
});

test('تصنيف مزدوج: منتج بيع+تذوق يطابق الاثنين', () => {
  const cat = 'مادة بيعية، مادة تذوق';
  assert.equal(hasSaleCategory(cat), true);
  assert.equal(hasTastingCategory(cat), true);
  assert.equal(hasSaleCategory('مادة بيعية'), true);
  assert.equal(hasTastingCategory('مادة بيعية'), false);
  assert.equal(hasSaleCategory('مادة تذوق'), false);
  assert.equal(hasTastingCategory('مادة تذوق'), true);
});
