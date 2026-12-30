const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const reports = fs.readFileSync(path.join(root, 'page-reports.js'), 'utf8');
const backend = fs.readFileSync(path.join(root, 'Code.gs'), 'utf8');
const core = fs.readFileSync(path.join(root, 'core.js'), 'utf8');

test('نوع الحملة مخفي مع قيمة داخلية متوافقة', () => {
  assert.ok(html.includes('id="campaign" class="d-none"'));
  assert.ok(!html.includes('>نوع الحملة</label>'));
});
test('فلاتر الشركة والوزن موجودة في نوافذ المواد الثلاث', () => {
  for (const prefix of ['sale', 'competitor', 'expense']) {
    assert.ok(html.includes(`id="${prefix}PickerFilters"`));
    assert.ok(html.includes(`id="${prefix}WeightFilter"`));
    assert.ok(reports.includes(`setupPickerFilters('${prefix}'`));
  }
});
test('بيانات الشركة المصنعة والوزن تأتي من Products', () => {
  assert.ok(backend.includes("'الشركة المصنعة'"));
  assert.ok(backend.includes("'weightGrams'"));
  assert.ok(backend.includes('weightGrams') && (backend.includes('weightGramsCol') || backend.includes("row[weightGramsCol]")));
});
test('الفلاتر محلية وإصدار الكاش محدث', () => {
  assert.ok(reports.includes('const companies = [...new Set'));
  assert.ok(reports.includes('const weights = [...new Set'));
  assert.ok(reports.includes('weightSelect.onchange = apply'));
  assert.ok(core.includes('v45-direct-sales-picker-filters'));
});

test('نافذة البيع المباشر تسمح بتحديد المادة من كامل السطر وتحديد/إلغاء تحديد كل الظاهر', () => {
  const directSales = fs.readFileSync(path.join(root, 'page-direct-sales.js'), 'utf8');
  assert.ok(directSales.includes("row=e.target.closest('tr')"));
  assert.ok(directSales.includes('id="dsPickerSelectAll"'));
  assert.ok(directSales.includes('id="dsPickerDeselectAll"'));
  assert.ok(directSales.includes('pickerSelectedCodes.clear()'));
  assert.ok(directSales.includes('dsPickerWeight'));
});
