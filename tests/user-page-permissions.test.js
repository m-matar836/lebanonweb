const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const code = fs.readFileSync(path.join(root, 'Code.gs'), 'utf8');
const core = fs.readFileSync(path.join(root, 'core.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const ui = fs.readFileSync(path.join(root, 'page-permissions.js'), 'utf8');
const sw = fs.readFileSync(path.join(root, 'service-worker.js'), 'utf8');

function extractFunction(source, name) {
  const marker = `function ${name}(`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing function ${name}`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = brace; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    if (ch === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

const constants = `const APP_PERMISSION_ROUTES_ = ['reports','expenses','history','movement','attendance','dashboard','salary','complaints','complaints-opinion','complaints-bean','complaints-site','monthly-plan','exec-report','ads','report-center','notifications'];`;
const pureFunctions = [
  extractFunction(code, 'defaultPagesForEmployee_'),
  extractFunction(code, 'assignablePagesForEmployee_'),
  extractFunction(code, 'normalizeAccessLevel_'),
  extractFunction(code, 'parseRawPageAccess_'),
  extractFunction(code, 'normalizeAssignedPageAccess_'),
  extractFunction(code, 'normalizeAssignedPages_'),
  extractFunction(code, 'pageRoutesForAction_'),
  extractFunction(code, 'assertPagePermissionForAction_')
].join('\n');
const sandbox = {};
vm.runInNewContext(`
${constants}
function readUserPagePermissionConfig_(emp) {
  if (typeof globalThis.__mockPagePermConfig === 'function') return globalThis.__mockPagePermConfig(emp);
  return { allowedPages: ['reports'], pageAccess: { reports: 'edit' }, explicit: true };
}
${pureFunctions}
globalThis.rules={defaultPagesForEmployee_,assignablePagesForEmployee_,normalizeAssignedPages_,normalizeAssignedPageAccess_,pageRoutesForAction_,assertPagePermissionForAction_};
`, sandbox);
const rules = sandbox.rules;

const clientSandbox = {};
const clientPure = [
  extractFunction(core, 'normalizedUserRole'),
  extractFunction(core, 'isPromoterAccount'),
  extractFunction(core, 'defaultClientPagesForUser'),
  extractFunction(core, 'hasExplicitPagePermissions'),
  extractFunction(core, 'normalizeClientPageAccessMap'),
  extractFunction(core, 'userCanAccessAppPage'),
  extractFunction(core, 'userCanEditAppPage')
].join('\n');
vm.runInNewContext(`${clientPure}\nglobalThis.clientRules={normalizedUserRole,isPromoterAccount,defaultClientPagesForUser,hasExplicitPagePermissions,normalizeClientPageAccessMap,userCanAccessAppPage,userCanEditAppPage};`, clientSandbox);
const clientRules = clientSandbox.clientRules;

 test('default permissions preserve existing role behavior', () => {
  assert.deepEqual(Array.from(rules.defaultPagesForEmployee_({ systemRole: 'user', jobPosition: 'مروج' })), ['attendance', 'salary']);
  const employee = Array.from(rules.defaultPagesForEmployee_({ systemRole: 'user', jobPosition: 'موظف' }));
  assert.ok(employee.includes('reports'));
  assert.ok(employee.includes('expenses'));
  assert.ok(!employee.includes('dashboard'));
  const manager = Array.from(rules.defaultPagesForEmployee_({ systemRole: 'manager' }));
  assert.ok(manager.includes('dashboard'));
  assert.ok(manager.includes('report-center'));
  assert.ok(!manager.includes('users'));
});

test('admin accounts remain unrestricted and cannot be assigned per-page restrictions', () => {
  const adminPages = Array.from(rules.defaultPagesForEmployee_({ systemRole: 'admin' }));
  assert.ok(adminPages.includes('reports'));
  assert.ok(adminPages.includes('dashboard'));
  assert.ok(!adminPages.includes('users'));
  assert.deepEqual(Array.from(rules.assignablePagesForEmployee_({ systemRole: 'admin' })), []);
});

test('non-manager roles cannot be granted manager-only reporting pages', () => {
  const available = Array.from(rules.assignablePagesForEmployee_({ systemRole: 'user' }));
  for (const route of ['dashboard', 'exec-report', 'ads', 'report-center']) assert.ok(!available.includes(route));
  assert.ok(available.includes('reports'));
});

test('permission sanitizer removes unknown pages, duplicates and inaccessible routes', () => {
  const normalized = Array.from(rules.normalizeAssignedPages_(['reports','reports','users','dashboard','salary','fake'], { systemRole: 'user' }));
  assert.deepEqual(normalized, ['reports','salary']);
});

test('sensitive page APIs are mapped to their page permissions', () => {
  assert.deepEqual(Array.from(rules.pageRoutesForAction_('GET', 'getReports')), ['reports','history']);
  assert.deepEqual(Array.from(rules.pageRoutesForAction_('GET', 'getSalaryAdvances')), ['salary']);
  assert.deepEqual(Array.from(rules.pageRoutesForAction_('GET', 'getUserPagePermissionsAdmin')), ['page-permissions']);
  assert.deepEqual(Array.from(rules.pageRoutesForAction_('POST', 'saveUserPagePermissions')), ['page-permissions']);
  assert.equal(rules.pageRoutesForAction_('POST', 'logout'), null);
});

test('client navigation honours custom grants while preserving admin and default promoter rules', () => {
  const promoter = { role:'user', jobPosition:'مروج' };
  assert.equal(clientRules.userCanAccessAppPage(promoter, 'attendance'), true);
  assert.equal(clientRules.userCanAccessAppPage(promoter, 'reports'), false);
  // صلاحيات مخصصة: فقط ما في pageAccess — لا صفحات الدور الافتراضية
  const customPromoter = {
    ...promoter,
    allowedPages: ['reports', 'salary'],
    pageAccess: { reports: 'edit', salary: 'read' },
    pagePermissionsExplicit: true
  };
  assert.equal(clientRules.userCanAccessAppPage(customPromoter, 'reports'), true);
  assert.equal(clientRules.userCanEditAppPage(customPromoter, 'reports'), true);
  assert.equal(clientRules.userCanAccessAppPage(customPromoter, 'salary'), true);
  assert.equal(clientRules.userCanEditAppPage(customPromoter, 'salary'), false);
  assert.equal(clientRules.userCanAccessAppPage(customPromoter, 'attendance'), false);
  assert.equal(clientRules.userCanAccessAppPage({ role:'admin' }, 'page-permissions'), true);
  assert.equal(clientRules.userCanAccessAppPage({ role:'user' }, 'page-permissions'), false);
});

test('explicit empty or partial access never falls back to role defaults', () => {
  const restricted = {
    role: 'user',
    allowedPages: ['reports'],
    pageAccess: { reports: 'read' },
    pagePermissionsExplicit: true
  };
  assert.equal(clientRules.userCanAccessAppPage(restricted, 'reports'), true);
  assert.equal(clientRules.userCanEditAppPage(restricted, 'reports'), false);
  assert.equal(clientRules.userCanAccessAppPage(restricted, 'expenses'), false);
  assert.equal(clientRules.userCanAccessAppPage(restricted, 'history'), false);
  assert.equal(clientRules.userCanAccessAppPage(restricted, 'attendance'), false);
  // بدون صلاحية بالكامل
  const none = {
    role: 'user',
    allowedPages: [],
    pageAccess: {},
    pagePermissionsExplicit: true,
    pagePermissionsFetchedAt: Date.now()
  };
  assert.equal(clientRules.userCanAccessAppPage(none, 'reports'), false);
  assert.equal(clientRules.userCanAccessAppPage(none, 'attendance'), false);
});

test('server page guard permits assigned routes, blocks unassigned routes, and keeps admins unrestricted', () => {
  sandbox.__mockPagePermConfig = () => ({ allowedPages: ['reports'], pageAccess: { reports: 'edit' }, explicit: true });
  assert.equal(rules.assertPagePermissionForAction_('GET', 'getReports', { systemRole: 'user' }), true);
  assert.throws(() => rules.assertPagePermissionForAction_('GET', 'getSalaryAdvances', { systemRole: 'user' }), /ليس لديك صلاحية/);
  assert.equal(rules.assertPagePermissionForAction_('GET', 'getUsersAdmin', { systemRole: 'admin' }), true);
  assert.equal(rules.assertPagePermissionForAction_('POST', 'saveUserPagePermissions', { systemRole: 'admin' }), true);
});

test('read-only page access blocks write actions but allows reads', () => {
  sandbox.__mockPagePermConfig = () => ({ allowedPages: ['reports'], pageAccess: { reports: 'read' }, explicit: true });
  assert.equal(rules.assertPagePermissionForAction_('GET', 'getReports', { systemRole: 'user' }), true);
  assert.throws(() => rules.assertPagePermissionForAction_('POST', 'submitReport', { systemRole: 'user' }), /صلاحية التعديل|قراءة فقط/);
});

test('page access map accepts legacy array and new object formats', () => {
  const fromArray = rules.normalizeAssignedPageAccess_(['reports', 'salary', 'dashboard'], { systemRole: 'user' });
  assert.equal(fromArray.reports, 'edit');
  assert.equal(fromArray.salary, 'edit');
  assert.equal(fromArray.dashboard, undefined);
  const fromObject = rules.normalizeAssignedPageAccess_({ reports: 'read', salary: 'edit', dashboard: 'edit' }, { systemRole: 'user' });
  assert.equal(fromObject.reports, 'read');
  assert.equal(fromObject.salary, 'edit');
  assert.equal(fromObject.dashboard, undefined);
});

test('client distinguishes read vs edit page access', () => {
  const reader = { role: 'user', allowedPages: ['reports', 'history'], pageAccess: { reports: 'read', history: 'edit' } };
  assert.equal(clientRules.userCanAccessAppPage(reader, 'reports'), true);
  assert.equal(clientRules.userCanEditAppPage(reader, 'reports'), false);
  assert.equal(clientRules.userCanEditAppPage(reader, 'history'), true);
});

test('employee name filter exists on permissions page and supports partial match wiring', () => {
  assert.match(html, /id="pagePermEmployeeFilter"/);
  assert.match(ui, /pagePermEmployeeFilter/);
  assert.match(ui, /employeeMatchesFilter/);
  assert.match(ui, /includes\(q\)/);
});

test('server enforces permissions before dispatching GET and POST actions', () => {
  assert.match(code, /assertPagePermissionForAction_\('GET', action, emp\)/);
  assert.match(code, /assertPagePermissionForAction_\('POST', action, emp\)/);
  assert.match(code, /if \(role === 'admin'\) return true/);
  assert.match(code, /function saveUserPagePermissions_\(/);
  assert.match(code, /function resetUserPagePermissions_\(/);
  assert.match(code, /removeUserPagePermissionRecord_\(String\(deletedEmployee\[0\]/);
  assert.match(code, /cache\.remove\(pagePermissionCacheKey_\(String\(targetRow\[0\]/);
});


test('admin page permission link uses server role fallback and is explicitly revealed', () => {
  assert.equal(clientRules.userCanAccessAppPage({ systemRole:'ADMIN' }, 'page-permissions'), true);
  assert.match(core, /route === 'page-permissions' \|\| route === 'users'/);
  assert.match(core, /role === 'admin'/);
  assert.match(ui, /user\.role \|\| user\.systemRole/);
});

test('UserPagePermissions sheet is created on first admin login and when admin opens the page', () => {
  assert.match(code, /function ensurePagePermissionSheet_\(\)/);
  assert.match(code, /ensurePagePermissionSheet_\(\);/);
  assert.match(code, /function getUserPagePermissionsAdmin_\(emp\)[\s\S]*?ensurePagePermissionSheet_\(\)/);
  assert.match(code, /permissionSheetName:USER_PAGE_PERMISSION_SHEET_/);
});


test('permission-sheet initializer creates the missing sheet once with the expected headers', () => {
  const mockSpreadsheet = {
    sheet: null,
    getSheetByName(name) { return name === 'UserPagePermissions' ? this.sheet : null; },
    insertSheet(name) {
      if (this.sheet) throw new Error('already exists');
      const data = [];
      this.sheet = {
        data,
        clear() { data.length = 0; },
        setFrozenRows(n) { this.frozenRows = n; },
        getLastRow() { return data.filter(row => row && row.some(v => String(v || '') !== '')).length; },
        getLastColumn() { return Math.max(0, ...data.map(row => row ? row.length : 0)); },
        getRange(row, col, rows = 1, cols = 1) {
          return {
            setValues(values) {
              values.forEach((valuesRow, r) => {
                const index = row - 1 + r;
                while (data.length <= index) data.push([]);
                valuesRow.forEach((v, c) => { data[index][col - 1 + c] = v; });
              });
            },
            setValue(value) {
              const index = row - 1;
              while (data.length <= index) data.push([]);
              data[index][col - 1] = value;
            },
            getDisplayValues() {
              return Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => String((data[row - 1 + r] || [])[col - 1 + c] || '')));
            },
            getDisplayValue() { return String(((data[row - 1] || [])[col - 1]) || ''); }
          };
        }
      };
      return this.sheet;
    }
  };
  const ctx = {
    aSheet: mockSpreadsheet,
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) }
  };
  const helperCode = [
    "const USER_PAGE_PERMISSION_SHEET_ = 'UserPagePermissions';",
    "const USER_PAGE_PERMISSION_HEADERS_ = ['userId','username','allowedPagesJson','updatedAt','updatedBy'];",
    extractFunction(code, 'pagePermissionSheet_'),
    extractFunction(code, 'ensurePagePermissionSheet_'),
    'globalThis.ensurePermissionSheet = ensurePagePermissionSheet_;'
  ].join('\n');
  vm.runInNewContext(helperCode, ctx);
  const first = ctx.ensurePermissionSheet();
  const second = ctx.ensurePermissionSheet();
  assert.equal(first, second);
  assert.deepEqual(Array.from(first.data[0]), ['userId','username','allowedPagesJson','updatedAt','updatedBy']);
  assert.equal(first.frozenRows, 1);
});

test('expired permission refresh never restores the stale cached user session', () => {
  assert.match(core, /if \(!latest \|\| authExpiryHandled \|\| err\?\.code === 'unauthorized'\) return null/);
  assert.match(core, /if \(typeof clearCsrfToken === 'function'\) clearCsrfToken\(\)/);
  assert.match(core, /let routePermissionGatePromise = null/);
});

test('refresh route handling preserves deep-link query parameters and prevents login overlay on app shell', () => {
  assert.match(core, /if \(routeFromHash\(\) === route\) return/);
  assert.match(core, /loginView\.hidden = !isLogin/);
  assert.match(core, /appShell\.hidden = isLogin/);
  assert.match(html, /id="app-shell" class="d-none" hidden/);
  assert.match(html, /has-stored-session/);
  assert.match(fs.readFileSync(path.join(root, 'style.css'), 'utf8'), /html\.has-stored-session #view-login/);
  assert.match(sw, /festival-app-v124-ux-nav-salary-edit/);
});

test('admin permissions page is routed, loaded and added to the service-worker shell', () => {
  assert.match(core, /'page-permissions': 'view-page-permissions'/);
  assert.match(core, /ensurePagePermissionsFresh/);
  assert.match(core, /userCanAccessAppPage/);
  assert.match(html, /id="view-page-permissions"/);
  assert.match(html, /href="#\/page-permissions"/);
  assert.match(html, /page-permissions\.js/);
  assert.match(ui, /saveUserPagePermissions/);
  assert.match(ui, /resetUserPagePermissions/);
  assert.match(sw, /page-permissions\.js/);
  assert.match(sw, /festival-app-v124-ux-nav-salary-edit/);
});
