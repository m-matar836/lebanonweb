const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('getDataVersion returns the report currency without an out-of-scope variable', () => {
  const code = read('Code.gs');
  const start = code.indexOf('function getDataVersion() {');
  const end = code.indexOf('\n}\n', start) + 2;
  assert.ok(start >= 0 && end > start);
  const sandbox = { getDataVersion_() { return { version: 7, scope: 'all' }; }, getReportSettingsCurrency_() { return 'USD'; } };
  vm.createContext(sandbox);
  vm.runInContext(code.slice(start, end), sandbox, { timeout: 5000 });
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.getDataVersion())), { status: 'success', currency: 'USD', version: 7, scope: 'all' });
});

for (const [file, fn] of [['page-attendance.js', 'reviewAttendance'], ['page-movement.js', 'reviewMovement']]) {
  test(`${fn}: the catch block can restore the button (original declared before try)`, () => {
    const src = read(file);
    const start = src.indexOf(`const ${fn} = async`);
    assert.ok(start >= 0);
    const body = src.slice(start, src.indexOf('} catch', start));
    const decl = body.indexOf('const original');
    assert.ok(decl >= 0 && decl < body.indexOf('try {'), 'original must be declared before try so catch can use it');
  });
}

test('every sheet action handler wired in page-expenses.js is defined', () => {
  const src = read('page-expenses.js');
  for (const name of ['deleteSheetHandler', 'approveSheetHandler', 'rejectSheetHandler']) {
    assert.ok(src.includes(name + '(') || src.includes(name + ' ('), name + ' must be referenced');
    assert.ok(
      src.includes('function ' + name) || src.includes('async function ' + name),
      name + ' must be defined'
    );
  }
});
