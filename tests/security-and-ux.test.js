const test = require('node:test');
const assert = require('node:assert/strict');

// ---------------------------------------------------------------
// اختبار 1: escapeHtmlGlobal — منع XSS (منطق منفصل، لا يعتمد على core.js)
// ---------------------------------------------------------------
function escapeHtmlGlobal(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
    }[char]));
}

test('escapeHtmlGlobal يجب أن تضيف علامات HTML خطيرة لمنع XSS', () => {
    assert.equal(escapeHtmlGlobal('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
    assert.equal(escapeHtmlGlobal('"><img src=x onerror=alert(1)>'), '&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
    assert.equal(escapeHtmlGlobal('نص آمن'), 'نص آمن');
    assert.equal(escapeHtmlGlobal(null), '');
    assert.equal(escapeHtmlGlobal(undefined), '');
    assert.equal(escapeHtmlGlobal(123), '123');
});

// ---------------------------------------------------------------
// اختبار 2: formatNetworkError — رسائل خطأ واضحة بالعربية
// ---------------------------------------------------------------
function formatNetworkError(error) {
    if (!error) return 'حدث خطأ غير متوقع.';
    const msg = String(error.message || error || '');
    if (error.name === 'AbortError' || msg.includes('aborted')) return 'انتهت مهلة الاتصال. يرجى المحاولة مرة أخرى.';
    if (msg.includes('Failed to fetch') || msg.includes('network')) return 'لا يوجد اتصال بالإنترنت. تأكد من اتصالك وحاول مرة أخرى.';
    if (msg.includes('HTTP 401') || msg.includes('401')) return 'انتهت جلسة الدخول. يرجى تسجيل الدخول مرة أخرى.';
    if (msg.includes('HTTP 403') || msg.includes('403')) return 'غير مصرح لك بتنفيذ هذا الإجراء.';
    if (msg.includes('HTTP 429') || msg.includes('429')) return 'عديد الطلبات. يرجى الانتظار قليلاً ثم المحاولة.';
    if (msg.includes('HTTP 500') || msg.includes('500')) return 'خطأ في الخادم. يرجى المحاولة لاحقاً.';
    if (msg.includes('HTTP')) return 'خطأ في الاتصال بالخادم. يرجى المحاولة مرة أخرى.';
    return msg || 'حدث خطأ غير متوقع.';
}

test('formatNetworkError يجب أن تحول أخطاء الشبكة إلى رسائل عربية', () => {
    assert.equal(formatNetworkError({ name: 'AbortError' }), 'انتهت مهلة الاتصال. يرجى المحاولة مرة أخرى.');
    assert.equal(formatNetworkError(new Error('Failed to fetch')), 'لا يوجد اتصال بالإنترنت. تأكد من اتصالك وحاول مرة أخرى.');
    assert.equal(formatNetworkError(new Error('HTTP 401')), 'انتهت جلسة الدخول. يرجى تسجيل الدخول مرة أخرى.');
    assert.equal(formatNetworkError(new Error('HTTP 403')), 'غير مصرح لك بتنفيذ هذا الإجراء.');
    assert.equal(formatNetworkError(new Error('HTTP 429')), 'عديد الطلبات. يرجى الانتظار قليلاً ثم المحاولة.');
    assert.equal(formatNetworkError(new Error('HTTP 500')), 'خطأ في الخادم. يرجى المحاولة لاحقاً.');
    assert.equal(formatNetworkError(new Error('HTTP 404')), 'خطأ في الاتصال بالخادم. يرجى المحاولة مرة أخرى.');
    assert.equal(formatNetworkError(null), 'حدث خطأ غير متوقع.');
});

// ---------------------------------------------------------------
// اختبار 3: userCanAccessAppPage — التحقق من الصلاحيات côté العميل
// ---------------------------------------------------------------
function normalizedUserRole(user) {
    return String(user && (user.role || user.systemRole) || '').trim().toLowerCase();
}

function isPromoterAccount(u) {
    const r = normalizedUserRole(u);
    const jp = String(u?.jobPosition || '').trim();
    return r === 'user' && jp === 'مروج';
}

function defaultClientPagesForUser(user) {
    const role = normalizedUserRole(user);
    if (role === 'admin' || role === 'manager') return ['reports','expenses','history','movement','attendance','dashboard','salary','complaints','complaints-opinion','complaints-bean','complaints-site','monthly-plan','exec-report','ads','report-center','users','page-permissions','notifications'];
    if (role === 'auditor') return ['reports','expenses','history','movement','attendance','salary','complaints','complaints-opinion','complaints-bean','complaints-site','monthly-plan','notifications'];
    if (isPromoterAccount(user)) return ['attendance','salary','notifications'];
    return ['reports','expenses','history','movement','attendance','salary','complaints','complaints-opinion','complaints-bean','complaints-site','monthly-plan','notifications'];
}

function userCanAccessAppPage(user, route) {
    if (!user || !route || route === 'login') return !!user;
    const role = normalizedUserRole(user);
    if (role === 'admin') return true;
    if (route === 'users' || route === 'page-permissions') return false;
    if (['dashboard','exec-report','report-center'].includes(route) && !['admin','manager'].includes(role)) return false;
    const pages = Array.isArray(user.allowedPages) ? user.allowedPages : defaultClientPagesForUser(user);
    return pages.includes(route);
}

test('userCanAccessAppPage يجب أن تمنع الوصول لصفحات الإدارة للمستخدمين غير الإداريين', () => {
    const admin = { role: 'admin', allowedPages: ['users', 'page-permissions'] };
    assert.equal(userCanAccessAppPage(admin, 'users'), true);
    assert.equal(userCanAccessAppPage(admin, 'page-permissions'), true);

    const manager = { role: 'manager', allowedPages: ['reports', 'dashboard'] };
    assert.equal(userCanAccessAppPage(manager, 'users'), false);
    assert.equal(userCanAccessAppPage(manager, 'page-permissions'), false);
    assert.equal(userCanAccessAppPage(manager, 'reports'), true);

    const regularUser = { role: 'user', jobPosition: 'موظف', allowedPages: ['reports', 'attendance'] };
    assert.equal(userCanAccessAppPage(regularUser, 'reports'), true);
    assert.equal(userCanAccessAppPage(regularUser, 'dashboard'), false);
    // شاشة الدخول متاحة للمستخدم المسجل دخولاً (تُعاد توجيهه تلقائياً لصفحته الرئيسية)
    assert.equal(userCanAccessAppPage(regularUser, 'login'), true);
    assert.equal(userCanAccessAppPage(null, 'reports'), false);
});

test('isPromoterAccount يجب أن تعرف حساب المروج بشكل صحيح', () => {
    assert.equal(isPromoterAccount({ role: 'user', jobPosition: 'مروج' }), true);
    assert.equal(isPromoterAccount({ role: 'user', jobPosition: 'مدير' }), false);
    assert.equal(isPromoterAccount({ role: 'admin', jobPosition: 'مروج' }), false);
    assert.equal(isPromoterAccount({ role: 'user', jobPosition: '' }), false);
    assert.equal(isPromoterAccount(null), false);
});

// ---------------------------------------------------------------
// اختبار 4: ownerScopedKey — الربط بملكية المستخدم (باستخدام منطق core.js)
// ---------------------------------------------------------------
function _safeKeyPart(v) {
    const raw = String(v ?? '').trim().toLowerCase();
    if (!raw) return 'anon';
    try { return encodeURIComponent(raw).replace(/\*/g, '%2A'); } catch (e) { return 'anon'; }
}

function ownerScopedKey(name) {
    const reportsCacheOwnerId = () => 'testuser';
    return `${name}::${_safeKeyPart(reportsCacheOwnerId())}`;
}

test('ownerScopedKey يجب أن تضيف هوية المالك إلى المفتاح', () => {
    const key = ownerScopedKey('testCache');
    assert.equal(typeof key, 'string');
    assert.ok(key.includes('::'), 'المفتاح يجب أن يحتوي على فاصل الملكية ::');
});
