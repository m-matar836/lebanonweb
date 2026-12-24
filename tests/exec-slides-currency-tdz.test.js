const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const code = fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8');

test('buildAdaptiveExecutiveSlides_ appends the site-readings note without a TDZ error on currency', () => {
  const start = code.indexOf('function buildAdaptiveExecutiveSlides_(');
  const marker = code.indexOf('const periodLabel = ', start);
  assert.ok(start >= 0 && marker > start, 'adaptive slides builder should exist');
  const src = code.slice(start, code.indexOf('\n', marker)) + '\n  return currency;\n}';
  const sandbox = {
    execSlidesSmartTheme_() { return {}; },
    execSlidesNormalizeSections_() { return ['summary']; }
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { timeout: 5000 });
  const data = { insights: [], siteReadings: { attendanceCount: 2, movementCount: 3, expensesTotal: 10 } };
  assert.equal(sandbox.buildAdaptiveExecutiveSlides_(data, 'daily', {}), 'USD');
  assert.equal(data.insights.length, 1);
});
