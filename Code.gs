// ===============================================================
// Code.gs - per-user sales prices, report workflow, and data services
// ===============================================================

const aSheet = SpreadsheetApp.getActiveSpreadsheet();
const reportsSheet = aSheet.getSheetByName("Reports");
const salesSheet = aSheet.getSheetByName("sales");
const salesOfCompetitorSheet = aSheet.getSheetByName("salesOfCompetitor");
const expensesSheet = aSheet.getSheetByName("expenses");
const promotersSheet = aSheet.getSheetByName("promoters");
// V42: صفحة Users أُلغيت — حسابات الموظفين (id, username, password, role)
// أصبحت ضمن صفحة "Employees" بالأعمدة: A=id، B=name، C=username، D=password،
// E=role (admin/manager/user)، F=jobPosition (المنصب الوظيفي)، G=mgr (اسم المدير المباشر).
const ATTENDANCE_SHEET_NAME = "attendance";
const ATTENDANCE_HEADERS = ["timestamp","username","status","attendanceStatement","notes","medicalReportUrl","approvalStatus","approvedBy","approvedAt","rejectionReason","rejectionBy"];
const STATUS_WT_SHEET_NAME = "statusWT";
const MEDICAL_REPORT_FOLDER_NAME = "التقارير الطبية - الدوام";
const SICK_LEAVE_STATUS_LABEL = "اجازة مرضية";
const cache = CacheService.getScriptCache();
const CACHE_EXPIRATION_SECONDS = 3600;
// V69.1: كاش التقارير وحده يُبقي 12 ساعة بدل ساعة — أول قراءة بعد انتهاء الكاش
// تُعيد بناء كل التقارير من كل الأوراق المرتبطة، فرفع المدة يقلل البطء/التعليق.
const REPORT_CACHE_EXPIRATION_SECONDS = 12 * 60 * 60;
const INITIAL_DATA_CACHE_VERSION = 'v26-employees-merged';
const PRODUCT_LOOKUP_CACHE_VERSION = 'v25-product-lookup';

/** شغّلها مرة من محرر Apps Script بحساب مالك النشر لتفعيل صلاحية Slides */
function AUTHORIZE_SLIDES_AND_DRIVE() {
  const pres = SlidesApp.create('HAMWI_AUTH_CHECK_' + new Date().toISOString().slice(0, 19));
  DriveApp.getFileById(pres.getId()).setTrashed(true);
  return 'OK: slides authorized';
}


// ===============================================================
// Chunked cache — the single biggest speed lever in this file.
//
// `getInitialData` is what every page load waits on: the login screen, the
// employee list, every product dropdown, every barcode scan. CacheService
// allows ~100 KB per item, and at festival scale that payload is 400-500 KB.
// The old code did `try { cache.put(...) } catch (e) {}`, so the oversized
// write threw, the catch ate it, and NOTHING was cached. Every single page
// load then rebuilt five sheets from scratch. Nothing looked broken — the app
// was just permanently on its slowest path.
//
// So the payload is split across several cache entries instead. The manifest
// is written FIRST and holds the chunk count: it is the commit marker. A write
// interrupted half way therefore leaves chunks the manifest has not promised
// yet, so a reader treats it as a miss and rebuilds. Partial data is never
// served.
// ===============================================================
const CACHE_CHUNK_LIMIT_BYTES = 90 * 1024;
const INITIAL_DATA_CACHE_KEY = 'initialData_' + INITIAL_DATA_CACHE_VERSION;
const CACHE_MANIFEST_SUFFIX = '__n';

function cacheClearChunked_(baseKey) {
  const manifest = cache.get(baseKey + CACHE_MANIFEST_SUFFIX);
  const count = manifest == null ? 0 : Number(manifest) || 0;
  for (let i = 0; i < count; i++) cache.remove(baseKey + '__' + i);
  cache.remove(baseKey + CACHE_MANIFEST_SUFFIX);
  // Backwards compatibility: a single un-chunked entry from an older deploy.
  cache.remove(baseKey);
}

function cacheGetChunked_(baseKey) {
  const manifest = cache.get(baseKey + CACHE_MANIFEST_SUFFIX);
  if (manifest == null) {
    const legacy = cache.get(baseKey);
    if (!legacy) return null;
    try { return JSON.parse(legacy); } catch (e) { return null; }
  }
  const count = Number(manifest) || 0;
  if (count < 1) return null;
  let json = '';
  for (let i = 0; i < count; i++) {
    const part = cache.get(baseKey + '__' + i);
    if (part == null) return null;   // incomplete set -> rebuild, never half-serve
    json += part;
  }
  try { return JSON.parse(json); } catch (e) { return null; }
}

function cachePutChunked_(baseKey, json, seconds) {
  cacheClearChunked_(baseKey);
  const count = Math.max(1, Math.ceil(json.length / CACHE_CHUNK_LIMIT_BYTES));
  cache.put(baseKey + CACHE_MANIFEST_SUFFIX, String(count), seconds);
  for (let i = 0; i < count; i++) {
    cache.put(baseKey + '__' + i, json.slice(i * CACHE_CHUNK_LIMIT_BYTES, (i + 1) * CACHE_CHUNK_LIMIT_BYTES), seconds);
  }
  return count;
}

/** The one call every invalidation site should make for initial data. */
function clearInitialDataCache_() {
  try { cacheClearChunked_(INITIAL_DATA_CACHE_KEY); } catch (e) {}
  clearEmployeeAuthCache_();
}

// Same trap, second payload. `allReports` grows with every report ever filed,
// and its write was also wrapped in `catch(e){}`. Past ~100 KB the history page
// stopped caching and re-read every linked sheet on every visit.
const REPORTS_CACHE_KEY = 'allReports_v4_currency_support';
const REPORTS_PAGE_DEFAULT_SIZE_ = 20;
const REPORTS_PAGE_MAX_SIZE_ = 50;

function clearReportsCache_() {
  try { cacheClearChunked_(REPORTS_CACHE_KEY); } catch (e) {}
}

// ===============================================================
// Data-version sync — getting a sheet edit into open browsers.
//
// A trigger runs on Google's servers and has no channel back to a browser, so
// the server cannot push. What it can do is move a counter; the client polls
// that counter and refreshes when it moves. Without this, a price edited in the
// sheet stayed stale in every open browser for up to an hour (the getInitialData
// TTL) and until each client reloaded on its own.
// ===============================================================
const DATA_VERSION_PROP = 'dataVersion';
const DATA_VERSION_SCOPE_PROP = 'dataVersionScope';
const DATA_WARM_THROTTLE_KEY = 'dataWarmThrottleMs';
const DATA_WARM_THROTTLE_MS = 20000;

// Which server cache a sheet feeds. Unlisted sheets fall back to 'master'.
const SHEET_SCOPE_MAP = {
  Products: 'master',
  ProductsOfCompetitor: 'master',
  Employees: 'master',
  Locations: 'master',
  ExpenseItems: 'master',
  Reports: 'reports',
  AdsCampaigns: 'reports',
  Ads: 'reports',
  ReportSettings: 'master',
  AdTypes: 'master',
  sales: 'reports',
  salesOfCompetitor: 'reports',
  expenses: 'reports',
  promoters: 'reports',
  attendance: 'reports',
  statusWT: 'reports',
  PromoterGoals: 'reports',
  festivalMovement: 'movements'
};

// The broader scope wins, so a client that only ever saw a 'master' edit still
// pulls everything after a later 'reports' edit.
const SCOPE_RANK = { master: 1, movements: 2, reports: 2 };

function getDataVersion_() {
  try {
    const props = PropertiesService.getScriptProperties();
    return {
      version: Number(props.getProperty(DATA_VERSION_PROP) || 0),
      scope: props.getProperty(DATA_VERSION_SCOPE_PROP) || ''
    };
  } catch (e) { return { version: 0, scope: '' }; }
}

function bumpDataVersion_(scope) {
  try {
    const props = PropertiesService.getScriptProperties();
    const current = getDataVersion_();
    const nextScope = (SCOPE_RANK[scope] || 0) >= (SCOPE_RANK[current.scope] || 0) ? scope : current.scope;
    props.setProperties({
      [DATA_VERSION_PROP]: String(current.version + 1),
      [DATA_VERSION_SCOPE_PROP]: nextScope
    });
    return current.version + 1;
  } catch (e) {
    // لا تبتلع الخطأ بصمت: هذا يعمل داخل محفّز، فأي فشل هنا يعني أن كل
    // المتصفحات المفتوحة ستبقى على بيانات قديمة دون أي أثر مرئي.
    console.error('bumpDataVersion_ failed for scope=' + scope, e);
    return 0;
  }
}

// يُقرأ قبل التحقق من الجلسة عمداً: يجب أن يعرف العميل أن الشيت تغيّر قبل أن
// يملك جلسة، وإلا كان دخوله التالي يقرأ بيانات قديمة. لا يُعيد سوى رقم.
function getDataVersion() {
  const v = getDataVersion_();
  return { status: 'success', currency: getReportSettingsCurrency_(), version: v.version, scope: v.scope };
}

function invalidateCachesForScope_(scope) {
  if (scope === 'reports') {
    clearReportsCache_();
  } else if (scope === 'movements') {
    try { cache.remove(FESTIVAL_MOVEMENTS_CACHE_KEY); } catch (e) {}
  }
  // البيانات الأساسية تُبطَل دائماً: getInitialData يضم بيانات الموظفين والمنتجات
  // والمصارير التي تعرضها شاشات التقارير مباشرة.
  clearInitialDataCache_();
}

/**
 * إعادة بناء كاش getInitialData فوراً بعد التعديل.
 *
 * هذا هو سبب وجود المحفّز أصلاً من ناحية سرعة الدخول: الكاش يُبنى من خمس
 * أوراق، وإعادة بنائه عند انتهاء الساعة هو ما يجعل أول دخول بعد ساعتين بطيئاً.
 * محدود بمؤقّت لأن onEdit يُطلق عند كل تعديل، وrebuild عند كل ضغطة مفتاح
 * يستهلك حصة السكربت بلا فائدة؛ تعديل لاحق يعيد التسخين.
 */
function warmInitialDataCache_() {
  try {
    const now = Date.now();
    const last = Number(cache.get(DATA_WARM_THROTTLE_KEY) || 0);
    if (now - last < DATA_WARM_THROTTLE_MS) return false;
    cache.put(DATA_WARM_THROTTLE_KEY, String(now), 600);
  } catch (e) { return false; }
  try { getInitialData(false); return true; } catch (e) { return false; }
}

/**
 * تثبيت/إزالة محفّز المزامنة من داخل الموقع — للمدير فقط.
 *
 * installDataSyncTrigger() أصلاً دالة إعداد تُشغَّل مرة واحدة من محرّر Apps
 * Script، وقد تُركت بلا فحص صلاحية. ربطها بزر في الموقع يعني أن أي مستخدم
 * مسجّل يستطيع حذف المحفّز وإعادة إنشاءه واستنزاف حصة التنفيذ، لذا الفحص هنا
 * ليس زينة: هو ما يمنع ذلك.
 */
function adminSetDataSyncTrigger(payload, employee) {
  if (!employee || String(employee.systemRole || '').toLowerCase() !== 'admin') {
    throw new Error('تفعيل أو إزالة مزامنة الشيت متاح للإداري (admin) فقط');
  }
  const action = String((payload && payload.syncAction) || '').trim().toLowerCase();
  if (action === 'install') {
    const res = installDataSyncTrigger();
    return Object.assign({}, res, { sync: getDataSyncStatus() });
  }
  if (action === 'remove') {
    const res = removeDataSyncTrigger();
    return Object.assign({}, res, { sync: getDataSyncStatus() });
  }
  if (action === 'status') return { status: 'success', sync: getDataSyncStatus() };
  throw new Error('إجراء غير معروف: ' + action);
}

// مُعالِج محفّز التثبيت. لازم يكون محفّزاً مثبَّتاً (installable) وليس simple
// trigger: محفّز onEdit البسيط يعمل بلا تفويض، وCacheService وPropertiesService
// يرفضان العمل داخله — فيفشل صامتاً ولا يُحدِّث الإصدار أبداً. المحفّز المثبَّت
// يعمل بتفويض كامل، وهنا نحتاجه لإبطال الكاش ولتسخينه.
function onEdit(e) {
  if (!e || !e.range) return;
  const sheet = e.range.getSheet();
  if (!sheet) return;
  const scope = SHEET_SCOPE_MAP[sheet.getName()] || 'master';
  invalidateCachesForScope_(scope);
  bumpDataVersion_(scope);
  warmInitialDataCache_();
}

/**
 * تفعيل مزامنة تعديلات الشيت. تُنفَّذ مرة واحدة من محرّر Apps Script.
 * المحفّز القديم يُحذف أولاً فلا تتكرر نسخته.
 */
function installDataSyncTrigger() {
  const props = PropertiesService.getScriptProperties();
  const existing = ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'onEdit');
  existing.forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('onEdit').forSpreadsheet(aSheet).onEdit().create();
  props.setProperty('dataSyncEnabled', 'true');
  props.setProperty('dataSyncInstalledAt', new Date().toISOString());
  // تهيئة أولية حتى توجد نسخة صالحة قبل أول تعديل.
  warmInitialDataCache_();
  return {
    status: 'success',
    message: 'تم تفعيل مزامنة الشيت. أي تعديل يدوي في الأوراق يصل الآن إلى المتصفحات المفتوحة.',
    removed: existing.length
  };
}

function removeDataSyncTrigger() {
  const removed = ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'onEdit');
  removed.forEach(t => ScriptApp.deleteTrigger(t));
  try {
    PropertiesService.getScriptProperties().deleteProperty('dataSyncEnabled');
  } catch (e) {}
  return { status: 'success', removed: removed.length };
}

function getDataSyncStatus() {
  try {
    const triggers = ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'onEdit').length;
    const version = getDataVersion_();
    return {
      status: 'success',
      installed: triggers > 0,
      triggers: triggers,
      version: version.version,
      scope: version.scope,
      enabled: PropertiesService.getScriptProperties().getProperty('dataSyncEnabled') === 'true'
    };
  } catch (e) {
    return { status: 'success', installed: false, triggers: 0, version: 0, scope: '', error: String(e.message || e) };
  }
}

// ===============================================================
// V67: نظام الجلسات (التوثيق). سابقاً كان العميل يحدد هويته ودوره بنفسه في كل
// طلب، ما كان يسمح لأي شخص يعرف رابط التطبيق بقراءة كل البيانات أو التلاعب بها.
// الآن يُصدر doLogin رمز token، وتتحقق كل دوال القراءة/الكتابة من الرمز ثم
// تستخرج الهوية والدور من ملف Employees (المصدر الموثوق) — أي قيمة يرسلها
// العميل لهوية/دور تُتجاهل وتُستبدل بقيمة الخادم.
// مدة الجلسة: دائمة منزلقة (سنة تتجدد مع الاستخدام) عبر PropertiesService؛ الكاش (6 ساعات) للمسار السريع فقط.
// ===============================================================
const SESSION_CACHE_PREFIX_ = 'sess_';
const SESSION_DURATION_SECONDS_ = 6 * 60 * 60;
const SESSION_STORE_ = CacheService.getScriptCache();
// V74: cache the small Employees authentication dataset so login and every
// authenticated API call do not reread the Employees sheet from scratch.
// The cache is invalidated together with the initial-data cache on edits.
const EMPLOYEE_AUTH_CACHE_KEY_ = 'employeeAuthRows_v2';
const EMPLOYEE_AUTH_CACHE_SECONDS_ = 600;

function clearEmployeeAuthCache_() {
  try { SESSION_STORE_.remove(EMPLOYEE_AUTH_CACHE_KEY_); } catch (e) {}
}

function getEmployeeAuthRows_() {
  try {
    const cached = SESSION_STORE_.get(EMPLOYEE_AUTH_CACHE_KEY_);
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {}

  const sheet = aSheet.getSheetByName("Employees");
  if (!sheet || sheet.getLastRow() < 2) return [];
  const rows = sheet.getRange(2, 1, sheet.getLastRow(), 7).getValues();
  try {
    const json = JSON.stringify(rows);
    if (json.length < 90 * 1024) SESSION_STORE_.put(EMPLOYEE_AUTH_CACHE_KEY_, json, EMPLOYEE_AUTH_CACHE_SECONDS_);
  } catch (e) {}
  return rows;
}

// Brute force protection
const LOGIN_ATTEMPTS_PREFIX_ = 'login_attempts_';
const LOGIN_LOCKOUT_PREFIX_ = 'login_lockout_';
const MAX_LOGIN_ATTEMPTS_ = 5;
const LOGIN_LOCKOUT_DURATION_SECONDS_ = 15 * 60;

// خطأ توثيق يحمل code='unauthorized' حتى يميزه العميل عن بقية الأخطاء.
function unauthorizedError_(message) {
  const err = new Error(message || 'Unauthorized');
  err.code = 'unauthorized';
  return err;
}

// إخفاء تفاصيل الأخطاء الداخلية عن العميل — يمنع تسريب مسارات الملفات,
// أسماء الأوراق، أو تفاصيل المنطق الداخلي عبر استجابات API.
function sanitizeError_(err) {
  const isSafe = err && (err.code === 'unauthorized' || err.code === 'rate_limit');
  if (isSafe) {
    return { status: 'error', code: err.code || '', message: err.message || 'خطأ في المصادقة' };
  }
  const raw = err && err.message != null ? String(err.message) : '';
  const msg = raw.trim();
  const looksOperational = msg && (
    /[؀-ۿ]/.test(msg) ||
    /تعذر|صلاح|متاحة|حدد|غير صالح|PowerPoint|Google Slides|تقرير|صلاحية|timeout|permission|scope|Drive|Slides|getLine|getBorder/i.test(msg)
  ) && !/TypeError|ReferenceError|SyntaxError|at Object\.|Exception:/i.test(msg);
  return {
    status: 'error',
    code: '',
    message: looksOperational ? msg.slice(0, 400) : 'حدث خطأ أثناء معالجة الطلب. يرجى المحاولة مرة أخرى.'
  };
}

// ===============================================================
// تحديد المعدل الأساسي (Rate Limiting) — يمنع إغراق الخادم بطلبات متكررة.
// 60 طلباً في الدقيقة لكل معرّف (توكن أو 'anon' للطلبات غير الموثقة).
// ===============================================================
const RATE_LIMIT_WINDOW_MS = 60000;
const RATE_LIMIT_MAX_REQUESTS = 60;

function checkRateLimit_(identifier) {
  const key = 'rate_' + String(identifier || 'anon').replace(/[^a-zA-Z0-9_-]/g, '_');
  const now = Date.now();
  let windowData = null;
  try {
    const raw = SESSION_STORE_.get(key);
    windowData = raw ? JSON.parse(raw) : { start: now, count: 0 };
  } catch (e) { windowData = { start: now, count: 0 }; }
  if (now - windowData.start > RATE_LIMIT_WINDOW_MS) {
    windowData = { start: now, count: 0 };
  }
  windowData.count++;
  if (windowData.count > RATE_LIMIT_MAX_REQUESTS) {
    const err = unauthorizedError_('عديد الطلبات — يرجى الانتظار قليلاً ثم المحاولة مرة أخرى');
    err.code = 'rate_limit';
    throw err;
  }
  try { SESSION_STORE_.put(key, JSON.stringify(windowData), 120); } catch (e) {}
  return true;
}

// قراءة صف الموظف من ملف Employees — المصدر الموثوق للهوية والدور والمنصب.
function getEmployeeByIdOrUsername_(value) {
  const v = String(value || '').trim();
  const data = getEmployeeAuthRows_();
  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    const rowId = String(row[0] || '').trim();
    const rowUsername = String(row[2] || '').trim();
    if (rowId === v || rowUsername.toLowerCase() === v.toLowerCase()) {
      return {
        id: rowId || rowUsername.toLowerCase(),
        username: rowUsername,
        systemRole: String(row[4] || '').trim().toLowerCase(),
        jobPosition: String(row[5] || '').trim(),
        mgr: String(row[6] || '').trim(),
        name: String(row[1] || '').trim() || rowUsername
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------
// V83: جلسة دائمة. كاش السكربت لا يحفظ أكثر من 6 ساعات، لذلك كانت الجلسة تسقط
// ويُطلب الدخول من جديد رغم «تذكرني». الآن تُحفظ الجلسة أيضاً في
// PropertiesService (تبقى بعد انتهاء الكاش) بمدة طويلة منزلقة: تتجدد مع الاستخدام.
// المسار السريع لم يتغير — الكاش أولاً، ولا تُقرأ الخصائص إلا عند غياب الكاش.
// ---------------------------------------------------------------
const PERSISTENT_SESSION_PREFIX_ = 'psess_';
const PERSISTENT_SESSION_MS_ = 100 * 365 * 24 * 60 * 60 * 1000;
const PERSISTENT_SESSION_SLIDE_AFTER_MS_ = 12 * 60 * 60 * 1000;
const PERSISTENT_SESSION_MAX_ = 1200;
const PERSISTENT_SESSION_PURGE_KEY_ = 'psessPurgeMs';
const PERSISTENT_SESSION_PURGE_EVERY_MS_ = 60 * 60 * 1000;

function warmSessionCache_(token, employeeId, expiresAt, csrf) {
  try { SESSION_STORE_.put(SESSION_CACHE_PREFIX_ + token, employeeId + '|' + expiresAt, SESSION_DURATION_SECONDS_); } catch (e) {}
  if (csrf) { try { SESSION_STORE_.put('csrf_' + token, csrf, SESSION_DURATION_SECONDS_); } catch (e) {} }
}

function readPersistentSession_(token) {
  try {
    const raw = PropertiesService.getScriptProperties().getProperty(PERSISTENT_SESSION_PREFIX_ + token);
    if (!raw) return null;
    const rec = JSON.parse(raw);
    if (!rec || !rec.u || !rec.e) return null;
    return rec;
  } catch (e) { return null; }
}

function writePersistentSession_(token, rec) {
  try { PropertiesService.getScriptProperties().setProperty(PERSISTENT_SESSION_PREFIX_ + token, JSON.stringify(rec)); return true; }
  catch (e) { return false; }
}

// تنظيف الجلسات المنتهية، ومنع تضخم التخزين (حد الخصائص ~500KB). مرة كل ساعة كحد أقصى.
function purgePersistentSessions_() {
  try {
    const now = Date.now();
    const last = Number(SESSION_STORE_.get(PERSISTENT_SESSION_PURGE_KEY_) || 0);
    if (now - last < PERSISTENT_SESSION_PURGE_EVERY_MS_) return;
    SESSION_STORE_.put(PERSISTENT_SESSION_PURGE_KEY_, String(now), 3600);
    const props = PropertiesService.getScriptProperties();
    const all = props.getProperties();
    const live = [];
    Object.keys(all).forEach(function (k) {
      if (k.indexOf(PERSISTENT_SESSION_PREFIX_) !== 0) return;
      let rec = null;
      try { rec = JSON.parse(all[k]); } catch (e) {}
      if (!rec || !rec.e || Number(rec.e) < now) { props.deleteProperty(k); return; }
      live.push({ k: k, e: Number(rec.e) });
    });
    if (live.length > PERSISTENT_SESSION_MAX_) {
      live.sort(function (a, b) { return a.e - b.e; });
      live.slice(0, live.length - PERSISTENT_SESSION_MAX_).forEach(function (x) { props.deleteProperty(x.k); });
    }
  } catch (e) {}
}

// إنشاء جلسة وإرجاع الـ token الجديد. persistent=false يبقيها 6 ساعات فقط كالسابق.
function createSession_(employee, persistent) {
  const token = Utilities.getUuid().replace(/-/g, '');
  const keep = persistent !== false;
  const expiresAt = Date.now() + (keep ? PERSISTENT_SESSION_MS_ : SESSION_DURATION_SECONDS_ * 1000);
  warmSessionCache_(token, employee.id, expiresAt, '');
  return { token, expiresAt, persistent: keep };
}

// يربط الـ csrf بالجلسة، ويحفظ السجل الدائم (يُستدعى بعد توليد csrf في doLogin).
function finalizeSession_(session, employeeId, csrf) {
  warmSessionCache_(session.token, employeeId, session.expiresAt, csrf);
  if (session.persistent) {
    writePersistentSession_(session.token, { u: employeeId, e: session.expiresAt, c: csrf });
    purgePersistentSessions_();
  }
}

// إنهاء الجلسة فوراً (زر خروج) — لا يصلح الـ token بعدها.
function revokeSession_(token) {
  const t = String(token || '').trim();
  if (!t) return;
  try { SESSION_STORE_.remove(SESSION_CACHE_PREFIX_ + t); } catch (e) {}
  try { SESSION_STORE_.remove('csrf_' + t); } catch (e) {}
  try { PropertiesService.getScriptProperties().deleteProperty(PERSISTENT_SESSION_PREFIX_ + t); } catch (e) {}
}

// قيمة csrf الصحيحة للجلسة: من الكاش، وإلا من السجل الدائم.
function getSessionCsrf_(token) {
  const t = String(token || '').trim();
  if (!t) return null;
  let v = null;
  try { v = SESSION_STORE_.get('csrf_' + t); } catch (e) {}
  if (v) return v;
  const rec = readPersistentSession_(t);
  if (rec && rec.c && Number(rec.e) > Date.now()) {
    try { SESSION_STORE_.put('csrf_' + t, rec.c, SESSION_DURATION_SECONDS_); } catch (e) {}
    return rec.c;
  }
  return null;
}

// تحويل token صالح إلى كائن الموظف الموثّق — أي طلب بلا token أو بجلسة منتهية يُرفض.
function authenticateRequest_(token) {
  const t = String(token || '').trim();
  if (!t) throw unauthorizedError_('لا توجد جلسة دخول — سجّل الدخول أولاً');
  let entry = null;
  try { entry = SESSION_STORE_.get(SESSION_CACHE_PREFIX_ + t); } catch (e) {}
  if (!entry) {
    // V83: انتهى الكاش (6 ساعات) — نبحث عن الجلسة الدائمة قبل الرفض.
    const rec = readPersistentSession_(t);
    if (!rec) throw unauthorizedError_('انتهت الجلسة أو غير صالحة — سجّل الدخول مجدداً');
    const now = Date.now();
    if (!rec.e || Number(rec.e) < now + (30 * 24 * 60 * 60 * 1000)) {
      rec.e = now + PERSISTENT_SESSION_MS_;
      writePersistentSession_(t, rec);
    }
    // تمديد منزلق: كل استخدام يجدد السنة، بكتابة واحدة على الأكثر كل 12 ساعة.
    if (Number(rec.e) - now < PERSISTENT_SESSION_MS_ - PERSISTENT_SESSION_SLIDE_AFTER_MS_) {
      rec.e = now + PERSISTENT_SESSION_MS_;
      writePersistentSession_(t, rec);
    }
    warmSessionCache_(t, rec.u, rec.e, rec.c);
    entry = rec.u + '|' + rec.e;
  }
  const parts = String(entry).split('|');
  if (!Number(parts[1]) || Number(parts[1]) < Date.now() + (30 * 24 * 60 * 60 * 1000)) {
    const refreshedExp = Date.now() + PERSISTENT_SESSION_MS_;
    warmSessionCache_(t, parts[0], refreshedExp, '');
  }
  const emp = getEmployeeByIdOrUsername_(parts[0]);
  if (!emp) throw unauthorizedError_('الحساب غير موجود');
  return emp;
}

function doGet(e) {
  try {
    const action = e.parameter.action;
    // V72: يُجاب فحص الإصدار قبل التحقق من الجلسة عمداً — يجب أن يعرف العميل
    // أن الشيت تغيّر قبل أن يملك جلسة، وإلا كان دخوله التالي يقرأ بيانات قديمة.
    // لا يُعيد سوى رقم إصدار، فلا يسرّ بيانات.
    if (action === "getDataVersion") return createJsonResponse(getDataVersion());
    // تحديد المعدل لطلبات GET الموثقة
    if (action !== "getDataVersion") {
        checkRateLimit_('get_' + (e.parameter.token || 'anon'));
    }
    // V67: كل أفعال GET تتطلب جلسة موثّقة؛ الهوية والدور من ملف Employees على الخادم.
    const emp = authenticateRequest_(e.parameter.token);
    assertPagePermissionForAction_('GET', action, emp);
    let response;
    switch (action) {
      case "getInitialData": response = getInitialData(e.parameter.forceRefresh === "1", emp); break;
      case "getMonthlyPlan":
  response = getMonthlyPlan_(e.parameter.monthKey, e.parameter.coordinator, emp);
  break;
      case "getPaymentMethods":  response = { status: "success", paymentMethods: getPaymentMethods_() };  break;
      case "getUserProductPrices": response = getUserProductPrices(emp.id); break;
      case "getReports": response = getReports(emp.id, emp.systemRole, emp.name, e.parameter.targetUserId); break;
      case "getReportsPage": response = getReportsPage(emp.id, emp.systemRole, emp.name, e.parameter.targetUserId, e.parameter.page, e.parameter.pageSize); break;
      case "getReportById": response = getReportById(e.parameter.id, emp); break;
      case "findProductByBarcode": response = findProductByBarcode(e.parameter.barcode, e.parameter.campaign); break;
      case "getCompetitorProducts": response = getCompetitorProductsFromSheet(); break;
      case "getUserFestivalMovements": response = getUserFestivalMovements(emp.id, emp.systemRole, e.parameter.targetUserId); break;
      case "getTeamOptions": response = getTeamOptions(emp.id, emp.systemRole); break;
      case "getAttendance": response = getAttendance(emp.id, emp.systemRole, emp.name, e.parameter.targetUserId); break;
      case "getStatusOptions": response = getStatusOptions(); break;
      case "getDashboardData": response = getDashboardData(emp.id, emp.systemRole); break;
      case "getExecutiveReportData": response = getExecutiveReportData(emp.id, emp.systemRole, emp.name, e.parameter); break;
      case "getMarketingReportData": response = getMarketingReportData_({dateFrom:e.parameter.dateFrom, dateTo:e.parameter.dateTo, periodType:e.parameter.periodType}, emp); break;
      case "getAdsCenterData": response = getAdsCenterData_(emp); break;
      case "getPromoterGoals": response = getPromoterGoals(e.parameter.month, emp.id, emp.systemRole); break;
      case "getUsers": response = getUsersAdmin(emp); break;
      case "getDirectSalesEmployees": response = getDirectSalesEmployees_(); break;
      // V70.1: accepts the action name actually sent by page-users.js.
      case "getUsersAdmin": response = getUsersAdmin(emp); break;
      case "getMyPagePermissions": response = getMyPagePermissions_(emp, e.parameter || {}); break;
      case "getUserPagePermissionsAdmin": response = getUserPagePermissionsAdmin_(emp); break;
      case "getNotifications": response = getNotifications_(emp, e.parameter.limit); break;
      case "getOrders": response = getOrders_(emp); break;
      // مصاريف — ورقة لكل موظف + محافظة + يوم.
      case "getExpensesOptions": response = getExpensesOptions(); break;
      case "getExpensesByDate": response = getExpensesByDate(e.parameter.date, emp, {
        governorate: e.parameter.governorate,
        enteredBy: e.parameter.enteredBy
      }); break;
      case "getExpensesList": response = getExpensesList(emp); break;
      case "getSalaryAdvances": response = getSalaryAdvances(emp); break;
      default: response = {status:"error", message:"Invalid GET Action"};
    }
    return createJsonResponse(response);
  } catch (err) {
    return createJsonResponse(sanitizeError_(err));
  }
}

function doPost(e) {
  try {
    const request = JSON.parse(e.postData.contents || '{}');
    const action = request.action;
    let response;

    if (action === "doLogin") {
      response = doLogin(request.payload);
    } else if (action === "logout") {
      // V67: إلغاء الجلسة فوراً — يُرسل العميل الـ token الحالي ليُبطَل.
      revokeSession_((request.payload || {}).token);
      response = {status:"success"};
    } else {
      const raw = request.payload || {};
      // التحقق العام من صحة الطلب الوارد
      if (!raw || typeof raw !== 'object') {
        throw unauthorizedError_('صيغة طلب غير صالحة');
      }
      // تحديد المعدل لطلبات POST (باستثناء تسجيل الدخول الذي لديه حماية منفصلة)
      if (action !== "doLogin") {
          checkRateLimit_('post_' + (raw.token || 'anon'));
      }
      // V67: هوية ودور موثّقان من ملف Employees — نستبدل أي قيم يرسلها العميل.
      const emp = authenticateRequest_(raw.token);
      assertPagePermissionForAction_('POST', action, emp);
      // CSRF protection: verify the request originates from our app
      const csrfToken = raw.csrfToken;
      const validCsrf = getSessionCsrf_(raw.token);
      if (!validCsrf || validCsrf !== csrfToken) {
        throw unauthorizedError_('CSRF token invalid or missing');
      }
      const payload = Object.assign({}, raw);
      delete payload.token;
      payload.userId = emp.id;
      payload.userName = emp.name;
      payload.role = emp.systemRole;
      payload.mgr = emp.mgr;
      payload.jobPosition = emp.jobPosition;
      // ملاحظة: payload.username لا يُكتب هنا — فهو يحمل معنيين مختلفين:
      // هوية مُسجِّل الدوام (submitAttendance) أو معرّف سجل الدوام المستهدف (approveAttendance).
      // يُضبط لمجال الدوام فقط عند الحاجة أدناه.
      // أسماء/معرّفات المُنشئ والمُعدّل تُفرض من الخادم (لا يمكن تزويرها).
      payload.createdById = emp.id;
      payload.createdByName = emp.name;
      payload.editedBy = emp.name;

      switch (action) {
        case "submitReport":
          response = handleReportSubmission(payload, emp.id);
          break;

        case "saveDirectSalesReport":
          response = saveDirectSalesReport_(payload, emp);
          break;

         case "saveOrder":
          response = saveOrder_(payload, emp); break;
        case "saveMonthlyPlan":
  response = saveMonthlyPlan_(payload, emp);
  break;   
 
        case "saveUserProductPrice":
          response = saveUserProductPriceForUser_(emp.id, payload);
          break;

        case "addLocation":
          response = addLocation(payload, emp);
          break;

        case "updateProductPrice":
          response = updateProductPrice(payload);
          break;

        case "refreshCache":
          response = refreshCache();
          break;

        // إدارة محفّز المزامنة — للمدير فقط (الفحص داخل الدالة).
        case "dataSyncTrigger":
          response = adminSetDataSyncTrigger(payload, emp);
          break;

        case "addFestivalMovement":
          response = addFestivalMovement(payload);
          break;

        case "closeOutUserTallyToSales":
          response = closeOutUserTallyToSales(payload);
          break;

        case "submitAttendance":
          // V67: هوية مُسجِّل الدوام من الحساب الموثّق حصراً — لا يمكن التبليغ عن الدوام بصيغة مغايرة.
          payload.username = emp.username;
          response = submitAttendance(payload);
          break;

        case "archiveOldReports":
          response = archiveOldReports(payload);
          break;

        // V69.1: أرشفة سجلات الدوام القديمة (خيار منفصل عن أرشفة التقارير).
        case "archiveOldAttendance":
          response = archiveOldAttendance(payload);
          break;

        // V50: اعتماد التقارير — دور «مدقق» (auditor) أو admin فقط.
        case "approveReport":
          response = approveReport(payload);
          break;

        case "approveAllReports":
          response = approveAllReports(payload);
          break;

        // V61: حذف ناعم لتقرير — admin/manager/auditor.
        case "deleteReport":
          response = deleteReport(payload);
          break;

        // V66: اعتماد/رفض سجل دوام.
        case "approveAttendance":
          response = approveAttendance(payload);
          break;

        case "approveAllAttendance":
          response = approveAllAttendance(payload);
          break;

        // V66: اعتماد/رفض حركة سحب/مرتجع.
        case "approveMovement":
          response = approveMovement(payload);
          break;

        case "approveAllMovements":
          response = approveAllMovements(payload);
          break;

        // V69: تعديل حركة مادة مرفوضة/قيد المراجعة من صاحبها فقط — المعتمدة لا تُعدَّل.
        case "editFestivalMovement":
          response = editFestivalMovement(payload, emp);
          break;

        // V69: تعديل سجل دوام مرفوض/قيد المراجعة من صاحبه فقط — المعتمد لا يُعدَّل.
        case "editAttendance":
          response = editAttendance(payload, emp);
          break;

        // V63: أهداف المروجين الشهرية.
        case "savePromoterGoals":
          response = savePromoterGoals(payload);
          break;

        // V63: النسخ الاحتياطي الأسبوعي.
        case "setupWeeklyBackup":
          response = setupWeeklyBackup(payload);
          break;
        case "backupNow":
          response = backupNow(payload);
          break;

        // V68: إدارة المستخدمين والصلاحيات — للإداري (admin) فقط.
        case "saveUserPagePermissions":
          response = saveUserPagePermissions_(payload, emp);
          break;
        case "resetUserPagePermissions":
          response = resetUserPagePermissions_(payload, emp);
          break;
        case "markNotificationRead":
          response = markNotificationRead_(payload, emp);
          break;
        case "markAllNotificationsRead":
          response = markAllNotificationsRead_(emp);
          break;

        case "saveUser":
          // «المنصب الوظيفي» (jobPosition) و«المدير المباشر» (manager) حقلان من نموذج
          // إدارة المستخدمين — نستعيدهما من الطلب الخام لأن doPost يفرض قيمهما
          // تلقائياً لصاحب الطلب نفسه.
          payload.jobPosition = String(raw.jobPosition || '').trim();
          payload.actorUsername = emp.username;
          response = saveUser(payload);
          break;
        case "deleteUser":
          payload.actorUsername = emp.username;
          response = deleteUser(payload);
          break;

        // مصاريف دمشق وريفها (ورقة لكل يوم).
        case "submitExpenses":
          response = submitExpenses(payload, emp);
          break;
        case "saveExpensesMeta":
          response = saveExpensesMeta(payload, emp);
          break;
        case "deleteExpensesSheet":
          response = deleteExpensesSheet(payload, emp);
          break;
        case "approveExpenses":
          response = approveExpenses(payload, emp);
          break;
        case "rejectExpenses":
          response = rejectExpenses(payload, emp);
          break;

        case "saveAdsCampaign":
          response = saveAdsCampaign_(payload, emp);
          break;
        case "saveAd":
          response = saveAd_(payload, emp);
          break;
        case "archiveAdsRecord":
          response = archiveAdsRecord_(payload, emp);
          break;
        case "generateExecutiveGoogleSlides":
          response = generateExecutiveGoogleSlides_(payload, emp);
          break;

        case "generateMarketingPptx":
          response = generateMarketingPptx_(payload, emp);
          break;

        case "saveSalaryAdvance":
          response = saveSalaryAdvance(payload, emp);
          break;
        case "updateSalaryAdvance":
          response = updateSalaryAdvance(payload, emp);
          break;
        case "approveSalaryAdvance":
          response = approveSalaryAdvance(payload, emp);
          break;
        case "rejectSalaryAdvance":
          response = rejectSalaryAdvance(payload, emp);
          break;

        default:
          response = {
            status: "error",
            message: "Invalid POST Action: " + action
          };
      }
      if (response && response.status === 'success') {
        try { createNotificationsAfterAction_(action, payload, emp, response); }
        catch (notificationError) { console.warn('Notification dispatch skipped:', notificationError); }
      }
    }

    return createJsonResponse(response);

  } catch (err) {
    return createJsonResponse(sanitizeError_(err));
  }
}

function createJsonResponse(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}

function getAttendanceSheet_() {
  let sheet = aSheet.getSheetByName(ATTENDANCE_SHEET_NAME);
  if (!sheet) sheet = aSheet.insertSheet(ATTENDANCE_SHEET_NAME);
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1,1,1,ATTENDANCE_HEADERS.length).setValues([ATTENDANCE_HEADERS]);
    sheet.setFrozenRows(1);
  } else if (sheet.getLastColumn() < ATTENDANCE_HEADERS.length) {
    // Upgrade older sheets (created before the medicalReportUrl column existed)
    // by filling in any missing header cells without touching existing data.
    const existingHeaders = sheet.getRange(1,1,1,ATTENDANCE_HEADERS.length).getValues()[0];
    ATTENDANCE_HEADERS.forEach((h,i) => { if (!existingHeaders[i]) sheet.getRange(1,i+1).setValue(h); });
  }
  return sheet;
}

// Fallback list used only if the "statusWT" sheet cannot be created/read for
// some reason (e.g. permissions). Also used as the seed data the very first
// time the "statusWT" sheet is created.
const ATTENDANCE_ALLOWED_STATUSES = ["بداية دوام","نهاية دوام","عطلة أسبوعية","عطلة رسمية","اجازة إدارية","اجازة مرضية","حضور إضافي"];

// Returns the "statusWT" sheet, creating it (with a header row + the default
// status list already filled in) the very first time the app runs.
function getStatusWTSheet_() {
  let sheet = aSheet.getSheetByName(STATUS_WT_SHEET_NAME);
  if (!sheet) {
    sheet = aSheet.insertSheet(STATUS_WT_SHEET_NAME);
    sheet.getRange(1,1,1,1).setValue("حالة الدوام");
    sheet.setFrozenRows(1);
    sheet.getRange(2,1,ATTENDANCE_ALLOWED_STATUSES.length,1).setValues(ATTENDANCE_ALLOWED_STATUSES.map(s => [s]));
  }
  return sheet;
}

// Reads the list of attendance-status options from the "statusWT" sheet
// (column A, skipping the header row). Creates the sheet with the default
// options on first run so the dropdowns always have data to show.
function getStatusWTOptions_() {
  const sheet = getStatusWTSheet_();
  if (sheet.getLastRow() < 2) return ATTENDANCE_ALLOWED_STATUSES.slice();
  const values = sheet.getRange(2, 1, sheet.getLastRow(),1).getValues();
  const options = values.map(row => String(row[0] || '').trim()).filter(v => v);
  return options.length ? options : ATTENDANCE_ALLOWED_STATUSES.slice();
}

// GET action: returns the current dropdown options so the front-end (attendance
// form select + history filter) always mirrors the "statusWT" sheet.
function getStatusOptions() {
  return {status:"success", options: getStatusWTOptions_()};
}

// Returns the Drive folder used for medical reports, creating it once and
// remembering its ID in Script Properties. This intentionally avoids
// DriveApp.getFoldersByName(), which needs the broad "See, edit, create and
// delete ALL your Drive files" permission (drive / drive.readonly scope).
// Only ever creating/opening a folder the script itself made keeps Apps
// Script's auto-detected scope down to the narrower drive.file permission.
const MEDICAL_REPORT_FOLDER_ID_PROP = "MEDICAL_REPORT_FOLDER_ID";
function getMedicalReportFolder_() {
  const props = PropertiesService.getScriptProperties();
  const savedId = props.getProperty(MEDICAL_REPORT_FOLDER_ID_PROP);
  if (savedId) {
    try { return DriveApp.getFolderById(savedId); } catch (e) { /* folder was moved/deleted - recreate below */ }
  }
  const folder = DriveApp.createFolder(MEDICAL_REPORT_FOLDER_NAME);
  props.setProperty(MEDICAL_REPORT_FOLDER_ID_PROP, folder.getId());
  return folder;
}

// Saves an uploaded medical report (PDF or image, sent as base64) to Drive and
// returns a shareable link to store alongside the attendance row.
function saveMedicalReport_(base64Data, fileName, mimeType) {
  let folder;
  try {
    folder = getMedicalReportFolder_();
  } catch (e) {
    throw new Error(driveAuthErrorMessage_(e));
  }
  const safeMime = String(mimeType || '').trim() || 'application/octet-stream';
  const safeName = String(fileName || 'medical-report').trim();
  const blob = Utilities.newBlob(Utilities.base64Decode(base64Data), safeMime, safeName);
  let file;
  try {
    file = folder.createFile(blob);
  } catch (e) {
    throw new Error(driveAuthErrorMessage_(e));
  }
  try { file.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.VIEW); } catch (e) { /* sharing may be restricted by domain policy */ }
  return file.getUrl();
}

// Turns Google's raw "you do not have permission to call DriveApp..." error
// into a clear, actionable Arabic message pointing at the one-time fix
// (see setupDriveAccess() below and the README).
function driveAuthErrorMessage_(e) {
  const raw = String((e && e.message) || e || '');
  if (/DriveApp|drive\.readonly|permission/i.test(raw)) {
    return "لم يتم منح صلاحية Google Drive لهذا المشروع بعد. افتح محرر Apps Script، شغّل الدالة setupDriveAccess مرة واحدة ووافق على الصلاحيات المطلوبة، ثم انشر نسخة جديدة من الويب أب (Deploy > Manage deployments > New version). راجع ملف الـ README المرفق لخطوات مفصّلة.";
  }
  return raw || "حدث خطأ غير متوقع أثناء حفظ التقرير الطبي على Drive";
}

/**
 * ⚠️ شغّل هاي الدالة يدوياً من محرر Apps Script (زر ▶ Run) مرة واحدة فقط بعد
 * نسخ هذا الكود لأول مرة، أو أي مرة يُطلب منك فيها صلاحية Drive من جديد.
 * هدفها الوحيد هو إظهار نافذة "Authorization required" ليوافق مالك المشروع
 * عليها؛ بدون هذه الموافقة اليدوية (لمرة واحدة) ترفض Google أي استدعاء
 * لـ DriveApp من الويب أب برسالة "You do not have permission...".
 * بعد الموافقة، لازم تنشر نسخة جديدة من الويب أب حتى يعمل رفع التقارير
 * الطبية: Deploy > Manage deployments > قلم التعديل > Version: New version > Deploy.
 */
function setupDriveAccess() {
  const folder = getMedicalReportFolder_();
  Logger.log('تم منح صلاحية Drive بنجاح. رابط مجلد التقارير الطبية: ' + folder.getUrl());
}

function submitAttendance(payload) {
  const sheet = getAttendanceSheet_();
  const username = String(payload && (payload.username || payload.userName) || '').trim();
  const status = String(payload && payload.status || '').trim();
  const statement = String(payload && (payload.attendanceStatement || payload.statement) || '').trim();
  const notes = String(payload && payload.notes || '').trim();
  if (!username) throw new Error("اسم المستخدم مطلوب");
  const allowedStatuses = getStatusWTOptions_();
  if (allowedStatuses.indexOf(status) === -1) throw new Error("حالة الدوام غير صحيحة");
  if (!statement) throw new Error("بيان الدوام مطلوب");

  let medicalReportUrl = '';
  const fileBase64 = payload && payload.medicalReportBase64;
  if (status === SICK_LEAVE_STATUS_LABEL) {
    if (!fileBase64) throw new Error("يجب إرفاق التقرير الطبي (PDF أو صورة) عند اختيار حالة اجازة مرضية");
    medicalReportUrl = saveMedicalReport_(fileBase64, payload.medicalReportFileName, payload.medicalReportMimeType);
  }

  let stamp = new Date();
  const clientTs = payload && (payload.clientTimestamp || payload.timestamp || payload.recordedAt);
  if (clientTs != null && clientTs !== '') {
    const parsed = clientTs instanceof Date ? clientTs : new Date(clientTs);
    if (!isNaN(parsed.getTime())) {
      const nowMs = Date.now();
      const t = parsed.getTime();
      if (t <= nowMs + 5 * 60 * 1000 && t >= nowMs - 30 * 24 * 60 * 60 * 1000) stamp = parsed;
    }
  }
  sheet.appendRow([stamp,username,status,statement,notes,medicalReportUrl]);
  sheet.getRange(sheet.getLastRow(),1).setNumberFormat("yyyy-MM-dd HH:mm:ss");
  return {status:"success",message:"تم تسجيل الدوام بنجاح"};
}

function getAttendance(userId, userRole, userName, targetUserId) {
  const sheet = getAttendanceSheet_();
  if (sheet.getLastRow() < 2) return [];
  const lastCol = Math.max(sheet.getLastColumn(), ATTENDANCE_HEADERS.length);
  const values = sheet.getRange(2, 1, sheet.getLastRow(),lastCol).getValues();
  const headersAll = sheet.getRange(1,1,1,lastCol).getValues()[0].map(h => String(h || '').trim().toLowerCase());
  const colOf = (name) => { const i = headersAll.findIndex(h => normalizeHeaderName(h) === normalizeHeaderName(name)); return i >= 0 ? i : -1; };
  const iApproval = colOf('approvalStatus'), iApprovedBy = colOf('approvedBy'), iApprovedAt = colOf('approvedAt'), iRejReason = colOf('rejectionReason'), iRejBy = colOf('rejectionBy');
  const role = String(userRole || '').trim().toLowerCase();
  const requesterId = String(userId || '').trim();
  const selectedId = String(targetUserId || '').trim();
  const allowedIds = getTeamMemberIds(requesterId,role);
  let allowedNames = null;
  const users = getUsersLite();
  if (allowedIds !== null) {
    const allowed = users.filter(u => allowedIds.indexOf(u.id) !== -1);
    allowedNames = allowed.map(u => String(u.username || u.name || ''));
    if (selectedId) {
      const selected = allowed.find(u => u.id === selectedId);
      allowedNames = selected ? [String(selected.username || selected.name || '')] : [];
    }
  } else if (selectedId) {
    const selected = users.find(u => u.id === selectedId);
    allowedNames = selected ? [String(selected.username || selected.name || '')] : [];
  }
  return values.filter(row => allowedNames === null || allowedNames.indexOf(String(row[1] || '')) !== -1)
    .reverse().map(row => ({
      timestamp: row[0] instanceof Date ? Utilities.formatDate(row[0],Session.getScriptTimeZone(),"yyyy-MM-dd HH:mm:ss") : String(row[0] || ''),
      username:String(row[1] || ''), status:String(row[2] || ''),
      attendanceStatement:String(row[3] || ''), notes:String(row[4] || ''),
      medicalReportUrl:String(row[5] || ''),
      approvalStatus: iApproval >= 0 ? String(row[iApproval] || '') : '',
      approvedBy: iApprovedBy >= 0 ? String(row[iApprovedBy] || '') : '',
      approvedAt: iApprovedAt >= 0 ? String(row[iApprovedAt] || '') : '',
      rejectionReason: iRejReason >= 0 ? String(row[iRejReason] || '') : '',
      rejectionBy: iRejBy >= 0 ? String(row[iRejBy] || '') : ''
    }));
}

// V66: اعتماد/رفض سجل دوام — admin/manager/auditor. يحدد الصف عبر timestamp+username.
function approveAttendance(payload) {
  payload = payload || {};
  const role = String(payload.role || '').trim().toLowerCase();
  if (role !== 'admin' && role !== 'manager' && role !== 'auditor') {
    throw new Error('صلاحية الاعتماد متاحة للمدقق (auditor) والإداري (admin) والمدير (manager) فقط');
  }
  const timestamp = String(payload.timestamp || '').trim();
  const username = String(payload.username || '').trim();
  if (!timestamp || !username) throw new Error('معرّف سجل الدوام (الوقت والمستخدم) مطلوب');
  const status = String(payload.status || 'approved').trim().toLowerCase();
  if (status !== 'approved' && status !== 'rejected') throw new Error('حالة غير صالحة (approved أو rejected)');
  const sheet = getAttendanceSheet_();
  const lastCol = Math.max(sheet.getLastColumn(), ATTENDANCE_HEADERS.length);
  const headersAll = sheet.getRange(1,1,1,lastCol).getValues()[0].map(h => String(h || '').trim());
  const data = sheet.getRange(2, 1, sheet.getLastRow(),lastCol).getValues();
  const tz = Session.getScriptTimeZone();
  let targetRow = -1;
  for (let i = 0; i < data.length; i++) {
    const cellTime = data[i][0] instanceof Date ? Utilities.formatDate(data[i][0], tz, 'yyyy-MM-dd HH:mm:ss') : String(data[i][0] || '');
    if (cellTime === timestamp && String(data[i][1] || '').trim() === username) { targetRow = i + 2; break; }
  }
  if (targetRow === -1) throw new Error('سجل الدوام غير موجود');
  const col = (name, fallback) => {
    const idx = headersAll.findIndex(h => normalizeHeaderName(h) === normalizeHeaderName(name));
    return idx >= 0 ? idx + 1 : fallback;
  };
  const by = String(payload.approvedBy || payload.userName || '');
  const now = String(payload.approvedAt || new Date().toISOString());
  sheet.getRange(targetRow, col('approvalStatus', 7)).setValue(status);
  sheet.getRange(targetRow, col('approvedBy', 8)).setValue(by);
  sheet.getRange(targetRow, col('approvedAt', 9)).setValue(now);
  sheet.getRange(targetRow, col('rejectionReason', 10)).setValue(status === 'rejected' ? String(payload.reason || '') : '');
  sheet.getRange(targetRow, col('rejectionBy', 11)).setValue(status === 'rejected' ? by : '');
  return { status: 'success', message: status === 'approved' ? 'تم اعتماد سجل الدوام.' : 'تم رفض سجل الدوام.' };
}

// V66: اعتماد/رفض حركة سحب/مرتجع/صرف/مبيعات — admin/manager/auditor. يحدد الصف عبر المعرّف id.
function approveMovement(payload) {
  payload = payload || {};
  const role = String(payload.role || '').trim().toLowerCase();
  if (role !== 'admin' && role !== 'manager' && role !== 'auditor') {
    throw new Error('صلاحية الاعتماد متاحة للمدقق (auditor) والإداري (admin) والمدير (manager) فقط');
  }
  const id = String(payload.id || '').trim();
  if (!id) throw new Error('معرّف الحركة مطلوب');
  const status = String(payload.status || 'approved').trim().toLowerCase();
  if (status !== 'approved' && status !== 'rejected') throw new Error('حالة غير صالحة (approved أو rejected)');
  const sheet = ensureFestivalMovementSheet();
  const lastCol = Math.max(sheet.getLastColumn(), FESTIVAL_MOVEMENT_HEADERS.length);
  const headersAll = sheet.getRange(1,1,1,lastCol).getValues()[0].map(h => String(h || '').trim());
  const data = sheet.getRange(2, 1, sheet.getLastRow(),lastCol).getValues();
  let targetRow = -1;
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][8] || '').trim() === id) { targetRow = i + 2; break; }
  }
  if (targetRow === -1) throw new Error('الحركة غير موجودة');
  const col = (name) => {
    const idx = headersAll.findIndex(h => normalizeHeaderName(h) === normalizeHeaderName(name));
    return idx >= 0 ? idx + 1 : -1;
  };
  const by = String(payload.approvedBy || payload.userName || '');
  const now = String(payload.approvedAt || new Date().toISOString());
  const sets = { approvalStatus: status, approvedBy: by, approvedAt: now, rejectionReason: status === 'rejected' ? String(payload.reason || '') : '', rejectionBy: status === 'rejected' ? by : '' };
  Object.keys(sets).forEach(name => {
    const c = col(name);
    if (c >= 0) sheet.getRange(targetRow, c).setValue(sets[name]);
  });
  cache.remove(FESTIVAL_MOVEMENTS_CACHE_KEY);
  return { status: 'success', message: status === 'approved' ? 'تم اعتماد الحركة.' : 'تم رفض الحركة.' };
}

// V69: تعديل حركة سحب/مرتجع غير معتمدة — صاحبها (أو admin/manager/auditor).
// المعتمدة لا تُعدَّل، وبعد التعديل تعود الحركة «قيد المراجعة» ويُمحى أثر الاعتماد/الرفض.
function editFestivalMovement(payload, emp) {
  payload = payload || {};
  const id = String(payload.id || '').trim();
  if (!id) throw new Error('معرّف الحركة مطلوب');

  const item = String(payload.item || '').trim();
  const quantity = Number(payload.quantity);
  const operation = String(payload.operation || '').trim();
  const invoiceNumber = String(payload.invoiceNumber || '').trim();
  if (!item) throw new Error('اسم المادة مطلوب');
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('الكمية يجب أن تكون رقماً أكبر من 0');
  if (operation !== 'سحب' && operation !== 'مرتجع' && operation !== 'صرف') throw new Error('نوع العملية يجب أن يكون "سحب" أو "مرتجع" أو "صرف"');

  const requesterId = String((emp && emp.id) || payload.createdById || '').trim();
  const requesterRole = String((emp && emp.systemRole) || '').trim().toLowerCase();

  const sheet = ensureFestivalMovementSheet();
  const lastCol = Math.max(sheet.getLastColumn(), FESTIVAL_MOVEMENT_HEADERS.length);
  const headersAll = sheet.getRange(1,1,1,lastCol).getValues()[0].map(h => String(h || '').trim());
  const data = sheet.getRange(2, 1, sheet.getLastRow(),lastCol).getValues();
  let targetRow = -1;
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][8] || '').trim() === id) { targetRow = i + 2; break; }
  }
  if (targetRow === -1) throw new Error('الحركة غير موجودة');

  const ownerId = String(data[targetRow - 2][5] || '').trim();
  const canEdit = requesterRole === 'admin' || requesterRole === 'manager' || requesterRole === 'auditor' || (ownerId !== '' && ownerId === requesterId);
  if (!canEdit) throw new Error('لا تملك صلاحية تعديل هذه الحركة');

  if (String(data[targetRow - 2][9] || '').trim() !== 'rejected') throw new Error('لا يمكن تعديل الحركة إلا إذا كانت مرفوضة');

  const col = (name) => {
    const idx = headersAll.findIndex(h => normalizeHeaderName(h) === normalizeHeaderName(name));
    return idx >= 0 ? idx + 1 : -1;
  };
  const sets = {
    item: item, quantity: quantity, operation: operation, invoiceNumber: invoiceNumber,
    approvalStatus: '', approvedBy: '', approvedAt: '', rejectionReason: '', rejectionBy: ''
  };
  Object.keys(sets).forEach(name => {
    const c = col(name);
    if (c >= 0) sheet.getRange(targetRow, c).setValue(sets[name]);
  });
  cache.remove(FESTIVAL_MOVEMENTS_CACHE_KEY);
  return { status: 'success', message: 'تم تعديل الحركة وأصبحت قيد المراجعة مجدداً.' };
}

// V69: تعديل سجل دوام غير معتمد — صاحبه (أو admin/manager/auditor).
// المعتمد لا يُعدَّل، وبعد التعديل يعود السجل «قيد المراجعة» ويُمحى أثر الاعتماد/الرفض.
function editAttendance(payload, emp) {
  payload = payload || {};
  const timestamp = String(payload.timestamp || '').trim();
  const username = String(payload.username || '').trim();
  if (!timestamp || !username) throw new Error('معرّف سجل الدوام (الوقت والمستخدم) مطلوب');

  const status = String(payload.status || '').trim();
  const statement = String(payload.attendanceStatement || payload.statement || '').trim();
  const notes = String(payload.notes || '').trim();
  const allowedStatuses = getStatusWTOptions_();
  if (allowedStatuses.indexOf(status) === -1) throw new Error('حالة الدوام غير صالحة');
  if (!statement) throw new Error('بيان الدوام مطلوب');

  const requesterRole = String((emp && emp.systemRole) || '').trim().toLowerCase();
  const requesterUsername = String((emp && emp.username) || payload.editedBy || '').trim();

  const sheet = getAttendanceSheet_();
  const lastCol = Math.max(sheet.getLastColumn(), ATTENDANCE_HEADERS.length);
  const headersAll = sheet.getRange(1,1,1,lastCol).getValues()[0].map(h => String(h || '').trim());
  const data = sheet.getRange(2, 1, sheet.getLastRow(),lastCol).getValues();
  const tz = Session.getScriptTimeZone();
  let targetRow = -1;
  for (let i = 0; i < data.length; i++) {
    const cellTime = data[i][0] instanceof Date ? Utilities.formatDate(data[i][0], tz, 'yyyy-MM-dd HH:mm:ss') : String(data[i][0] || '');
    if (cellTime === timestamp && String(data[i][1] || '').trim() === username) { targetRow = i + 2; break; }
  }
  if (targetRow === -1) throw new Error('سجل الدوام غير موجود');

  const canEdit = requesterRole === 'admin' || requesterRole === 'manager' || requesterRole === 'auditor' || (username !== '' && username === requesterUsername);
  if (!canEdit) throw new Error('لا تملك صلاحية تعديل سجل الدوام هذا');

  if (String(data[targetRow - 2][6] || '').trim() !== 'rejected') throw new Error('لا يمكن تعديل سجل الدوام إلا إذا كان مرفوضاً');

  const col = (name) => {
    const idx = headersAll.findIndex(h => normalizeHeaderName(h) === normalizeHeaderName(name));
    return idx >= 0 ? idx + 1 : -1;
  };
  const sets = {
    status: status, attendanceStatement: statement, notes: notes,
    approvalStatus: '', approvedBy: '', approvedAt: '', rejectionReason: '', rejectionBy: ''
  };
  Object.keys(sets).forEach(name => {
    const c = col(name);
    if (c >= 0) sheet.getRange(targetRow, c).setValue(sets[name]);
  });
  return { status: 'success', message: 'تم تعديل سجل الدوام وأصبح قيد المراجعة مجدداً.' };
}

function getLoginAttempts_(username) {
  const key = LOGIN_ATTEMPTS_PREFIX_ + String(username || '').toLowerCase();
  try {
    const val = SESSION_STORE_.get(key);
    return val ? JSON.parse(val) : { count: 0, firstAttempt: Date.now() };
  } catch (e) { return { count: 0, firstAttempt: Date.now() }; }
}

function incrementLoginAttempts_(username) {
  const key = LOGIN_ATTEMPTS_PREFIX_ + String(username || '').toLowerCase();
  const attempts = getLoginAttempts_(username);
  attempts.count++;
  try { SESSION_STORE_.put(key, JSON.stringify(attempts), 3600); } catch (e) {}
  if (attempts.count >= MAX_LOGIN_ATTEMPTS_) {
    const lockoutKey = LOGIN_LOCKOUT_PREFIX_ + String(username || '').toLowerCase();
    try { SESSION_STORE_.put(lockoutKey, String(Date.now()), LOGIN_LOCKOUT_DURATION_SECONDS_); } catch (e) {}
  }
  return attempts.count;
}

function resetLoginAttempts_(username) {
  const key = LOGIN_ATTEMPTS_PREFIX_ + String(username || '').toLowerCase();
  try { SESSION_STORE_.remove(key); } catch (e) {}
}

function isLoginLockedOut_(username) {
  const lockoutKey = LOGIN_LOCKOUT_PREFIX_ + String(username || '').toLowerCase();
  try {
    const lockedAt = SESSION_STORE_.get(lockoutKey);
    if (!lockedAt) return false;
    if (Date.now() - Number(lockedAt) > LOGIN_LOCKOUT_DURATION_SECONDS_ * 1000) {
      SESSION_STORE_.remove(lockoutKey);
      return false;
    }
    return true;
  } catch (e) { return false; }
}

function doLogin(payload) {
  const usersData = getEmployeeAuthRows_();
  if (!usersData.length) throw new Error("لا توجد بيانات موظفين");
  const inputUsernameLower = String(payload.username || '').toLowerCase();
  const inputPassword = String(payload.password || '');

  if (isLoginLockedOut_(inputUsernameLower)) {
    throw new Error("الحساب مقفل مؤقتاً بسبب محاولات دخول فاشلة متكررة. حاول بعد 15 دقيقة.");
  }

  // V42: تحقق آمن من كلمة المرور.
  // 1) إذا كانت المخزنة بصيغة hash (تبدأ بـ "pwd$") نقارن بالـ hash.
  // 2) وإلا (نص عادي من أنظمة أقدم) نقارن مباشرة، وعند النجاح نرقّي المخزنة إلى hash تلقائياً
  //    حتى لا تبقى أي كلمة مرور نصية في الـ Sheet.
  for (let i = 0; i < usersData.length; i++) {
    const row = usersData[i];
    if (String(row[2]).toLowerCase() !== inputUsernameLower) continue;
    const stored = String(row[3] || '');
    if (!stored) continue;
    let valid = false;
    if (stored.indexOf('pwd$') === 0) {
      // صيغة مخزنة: pwd$<salt>$<hash> حيث hash = HMAC(salt+password)
      const parts = stored.split('$');
      if (parts.length === 3) {
        const salt = parts[1];
        const expected = parts[2];
        const actual = computePasswordHash_(inputPassword, salt);
        valid = (actual === expected);
      }
    } else {
      // نص عادي قديم: نتأكد من التطابق، ومن ثم نرقّيها لاحقاً.
      valid = (stored === inputPassword);
    }
    if (!valid) continue;
    // ترقية تلقائية لكلمات المرور النصية القديمة إلى hash (مرة واحدة لكل مستخدم).
    if (stored.indexOf('pwd$') !== 0) {
      const { salt, hash } = hashPassword_(inputPassword);
      const sheet = aSheet.getSheetByName("Employees");
      if (sheet) sheet.getRange(i + 2, 4).setValue('pwd$' + salt + '$' + hash);
      try { row[3] = 'pwd$' + salt + '$' + hash; SESSION_STORE_.put(EMPLOYEE_AUTH_CACHE_KEY_, JSON.stringify(usersData), EMPLOYEE_AUTH_CACHE_SECONDS_); } catch (e) {}
    }
    // V42: المعرّف للواجهة = عمود id، وإن كان فارغاً نعتمد على username كبديل حتى
    // تُبنى صلاحيات المدير (الفريق) بشكل صحيح حتى لمن لم يملأ عمود id.
    const rawId = String(row[0] || '').trim();
    const rawName = String(row[1] || '').trim();
    const rawUsername = String(row[2] || '').trim();
    resetLoginAttempts_(inputUsernameLower);
    // V67: إنشاء جلسة وإرجاع الـ token — كل الطلبات اللاحقة تتطلب هذا الـ token.
    // V83: الجلسة دائمة افتراضياً؛ العميل يرسل remember=false فقط إذا ألغى «تذكرني».
    const session = createSession_({ id: rawId || rawUsername }, payload.remember !== false);
    // CSRF: generate and store a CSRF token tied to this session
    const csrfToken = Utilities.getUuid().replace(/-/g, '');
    finalizeSession_(session, rawId || rawUsername, csrfToken);
    // V74: استجابة الدخول صغيرة عمداً. لا نرسل getInitialData (قد تكون مئات الكيلوبايت)
    // داخل طلب المصادقة؛ الشاشة الهدف تقرأ كاش المتصفح أو تجلب البيانات مباشرة بعد الدخول.
    const loginEmployee = getEmployeeByIdOrUsername_(rawId || rawUsername) || {
      id: rawId || rawUsername, username: rawUsername,
      systemRole: String(row[4] || '').trim().toLowerCase(),
      jobPosition: String(row[5] || '').trim(), name: rawName || rawUsername
    };
    if (String(loginEmployee.systemRole || '').trim().toLowerCase() === 'admin') {
      try { ensurePagePermissionSheet_(); }
      catch (permissionSheetError) { console.warn('Unable to initialize UserPagePermissions:', permissionSheetError); }
    }
    const pagePermissionConfig = readUserPagePermissionConfig_(loginEmployee, true);
    return {status:"success", token: session.token, csrfToken: csrfToken, expiresAt: session.expiresAt, user:{
      id: rawId || rawUsername,
      username: rawUsername,
      role: String(row[4] || '').trim().toLowerCase(),
      jobPosition: String(row[5] || '').trim(),
      name: rawName || rawUsername,
      allowedPages: pagePermissionConfig.allowedPages,
      pageAccess: pagePermissionConfig.pageAccess || {},
      pagePermissionsExplicit: pagePermissionConfig.explicit,
      pagePermissionsFetchedAt: Date.now()
    }};
  }
  incrementLoginAttempts_(inputUsernameLower);
  throw new Error("Invalid credentials");
}

// توليد salt عشوائي (طول 16 بايت) وتشفير كلمة المرور به.
// نستخدم Utilities.computeHmacSha256Signature لعدم الحاجة لأي مكتبة خارجية،
// والأهم أنه لا يمكن استرجاع كلمة المرور من الـ hash المخزّن.
function hashPassword_(password) {
  const salt = Utilities.getUuid().replace(/-/g, '').slice(0, 16);
  const hash = computePasswordHash_(password, salt);
  return { salt, hash };
}

function computePasswordHash_(password, salt) {
  const sig = Utilities.computeHmacSha256Signature(String(password), String(salt));
  return sig.map(b => ('0' + (b & 0xFF).toString(16)).slice(-2)).join('');
}

// دالة مساعدة لتوليد hash يدوياً لأي مستخدم جديد في الـ Sheet:
// تُستخدم عند إضافة مستخدم جديد لنوع كلمة مرور نصية قديمة؛
// لا تُستدعى تلقائياً في هذا الملف.
function hashPasswordForUser(password) {
  const { salt, hash } = hashPassword_(String(password || ''));
  return 'pwd$' + salt + '$' + hash;
}

// معرّف = لأغراض التوثيق: الصيغة المخزنة الناتجة من hashPasswordForUser
// تكون 'pwd$<salt>$<hash>' مثل: pwd$abc123def4567890$a1b2c3...


// ===============================================================
// نظام الصلاحيات: admin (كل شيء) / manager (فريقه فقط) / user (نفسه فقط)
// ===============================================================

// V42: تطبيع اسم لمقارنة متسامحة (إزالة مسافات مكررة + تجاهل حالة الأحرف) لتجنّب
// فشل التطابق بسبب مسافة إضافية أو فرق في الأحرف الكبيرة/الصغيرة.
function normalizeName_(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

// V42: قراءة بيانات حسابات الموظفين من صفحة "Employees" (لم تعد صفحة Users موجودة).
// الأعمدة: A=id، B=name، C=username، D=password، E=role، F=jobPosition، G=mgr.
function getUsersLite() {
  const data = getEmployeeAuthRows_();
  if (!data.length) return [];
  return data
    .map(row => {
      const rawId = String(row[0] ?? '').trim();
      const rawName = String(row[1] ?? '').trim();
      const rawUsername = String(row[2] ?? '').trim();
      return {
        id: rawId || rawUsername, // V42: احتياط — إن كان عمود id فارغاً نعتمد على username
        name: rawName,
        username: rawUsername,
        role: String(row[4] ?? '').trim().toLowerCase(),
        jobPosition: String(row[5] ?? '').trim(),
        mgr: String(row[6] ?? '').trim(),
        nname: normalizeName_(row[1]),
        nusername: normalizeName_(row[2])
      };
    })
    // نحتفظ بالصفوف التي تملك معرّفاً أو اسماً أو اسم مستخدم — لا نحذف من فراغ المعرّف.
    .filter(u => u.id || u.name || u.username);
}

// V42: مصدر الحقيقة لهرمية الفريق هو صفحة "Employees" وعمود (G / mgr) الذي يحوي
// اسم المدير المباشر لكل موظف. نعيد خريطة: الاسم المطبّع -> اسم مديره المطبّع.
function getEmployeeMgrMap() {
  // getEmployeeAuthRows_() يستفيد من كاش Employees المستخدم أيضاً للمصادقة،
  // وبالتالي لا نعيد قراءة الورقة نفسها كل مرة يبني فيها المدير قائمة فريقه.
  const rows = getEmployeeAuthRows_();
  if (!rows.length) return {};
  const map = {};
  rows.forEach(row => {
    const name = String(row[1] ?? '').trim();   // B = name
    const mgr = String(row[6] ?? '').trim();     // G = mgr
    if (name) map[normalizeName_(name)] = normalizeName_(mgr);
  });
  return map;
}

// يجد اسم الموظف من صفحة Employees حسب المعرّف، مع احتياط لمطابقة اسم المستخدم.
function getUserNameById(userId) {
  const id = String(userId || '').trim();
  if (!id) return '';
  const users = getUsersLite();
  let u = users.find(x => x.id === id);
  if (!u) u = users.find(x => x.username !== '' && normalizeName_(x.username) === normalizeName_(id));
  return u ? (u.name || u.username) : '';
}

// V42: يجمع أسماء كل من يتبع (مباشرة أو عبر التسلسل الهرمي) اسماً معيّناً،
// اعتماداً على صفحة Employees (عمود G / mgr). الـ BFS يغطي عدة مستويات.
function collectSubordinateNames(mgrName, empMgrMap) {
  const result = new Set();
  const start = normalizeName_(mgrName);
  if (!start) return result;
  const queue = [start];
  let guard = 0;
  while (queue.length && guard++ < 2000) {
    const current = queue.shift();
    Object.keys(empMgrMap).forEach(name => {
      if (empMgrMap[name] === current && !result.has(name)) {
        result.add(name);
        queue.push(name);
      }
    });
  }
  return result;
}

// يجمع معرّفات أعضاء الفريق الكامل (التسلسل الهرمي متعدد المستويات من صفحة Employees)
// لمدير معيّن: نفسه + كل من يتبعه مباشرة أو عبر مستوى أدنى.
function getManagerTeamIds(requesterId) {
  const empMgrMap = getEmployeeMgrMap();
  const requesterName = getUserNameById(requesterId);
  const users = getUsersLite();
  // نضمن إدراج المدير نفسه (بالمعرّف أو باسم المستخدم إن كان المعرّف فراغاً).
  const idSet = new Set([String(requesterId).trim()]);
  const requesterNname = normalizeName_(requesterName);
  users.forEach(u => {
    if (u.id === String(requesterId).trim()) idSet.add(u.id);
    if (requesterNname && (u.nname === requesterNname || u.nusername === requesterNname)) idSet.add(u.id);
  });

  if (requesterName && Object.keys(empMgrMap).length) {
    const subNames = collectSubordinateNames(requesterName, empMgrMap);
    users.forEach(u => {
      if (u.nname && subNames.has(u.nname)) idSet.add(u.id);
    });
  }

  return Array.from(idSet);
}

// يحدد معرّفات المستخدمين التي يحق لصاحب الطلب رؤية بياناتهم.
// يعيد null إذا كانت الصلاحية شاملة (admin)، أو مصفوفة معرّفات محصورة (manager/user).
function getTeamMemberIds(requesterId, requesterRole) {
  const role = String(requesterRole || '').trim().toLowerCase();
  const id = String(requesterId || '').trim();
  if (role === 'admin') return null;
  if (role === 'manager') return getManagerTeamIds(id);
  return [id];
}

// قائمة أسماء الموظفين لتعبئة القائمة المنسدلة: admin يرى الجميع، manager يرى فريقه (كل المستويات).
function getTeamOptions(requesterId, requesterRole) {
  const role = String(requesterRole || '').trim().toLowerCase();
  const id = String(requesterId || '').trim();
  if (role !== 'admin' && role !== 'manager') return { status:'success', options: [] };

  const users = getUsersLite();
  let list;
  if (role === 'admin') {
    // الأدمن يرى الجميع بما فيهم نفسه (صفحة السلف وغيرها).
    list = users.slice();
  } else {
    // المدير يرى نفسه + فريقه (getManagerTeamIds يتضمن الطالب).
    const allowedIds = new Set(getManagerTeamIds(id));
    list = users.filter(u => allowedIds.has(u.id));
  }

  list.sort((a,b) => String(a.name).localeCompare(String(b.name), 'ar'));
  const selfIdx = list.findIndex(u => String(u.id) === id);
  if (selfIdx > 0) {
    const self = list.splice(selfIdx, 1)[0];
    list.unshift(self);
  }
  return { status:'success', options: list.map(u => ({ id:u.id, name:u.name || u.username })) };
}

function normalizeHeaderName(value) {
  return String(value ?? '').trim().replace(/\s+/g,' ').toLowerCase();
}

function getColumnIndex(headers, names, fallback) {
  const normalized = headers.map(normalizeHeaderName);
  for (const name of names) {
    const idx = normalized.indexOf(normalizeHeaderName(name));
    if (idx !== -1) return idx;
  }
  return fallback;
}

function isCancelledValue(value) {
  if (value === true) return true;
  const text = String(value ?? '').trim().toLowerCase();
  // يقبل نفس الكلمات التي يسمّي بها عمود "ملغاء المادة" نفسه، وإلا بقيت
  // المادة الملغاة فعّالة في البيع عند كتابة "ملغي"/"ملغية" بالعربية.
  return ['true', '1', 'yes', 'نعم', 'ملغي', 'ملغية', 'ملغى', 'ملغ', 'الغاء', 'الغي', 'cancelled', 'canceled', 'cancel'].includes(text);
}


function getCompetitorProductsFromSheet() {
  const sheet = aSheet.getSheetByName("ProductsOfCompetitor");
  if (!sheet || sheet.getLastRow() < 2) return [];

  const values = sheet.getDataRange().getDisplayValues();
  if (!values.length) return [];

  const headers = values[0].map(h => String(h ?? '').trim());
  const productCol = getColumnIndex(headers, ['product','المادة','اسم المادة'], 0);
  const barcodeCol = getColumnIndex(headers, ['barcode','باركود','الباركود'], 1);
  const cancelledCol = getColumnIndex(headers, ['إلغاء المادة','cancelled','canceled','الغاء المادة'], 2);

  return values.slice(1).map(row => {
    const name = String(row[productCol] ?? '').trim();
    const barcode = String(row[barcodeCol] ?? '').trim();
    const cancelled = isCancelledValue(row[cancelledCol]);
    return { name, barcode, cancelled };
  }).filter(p => p.name && !p.cancelled);
}

function getInitialData(forceRefresh, emp) {
  const cacheKey = INITIAL_DATA_CACHE_KEY;
  if (!forceRefresh) {
    const cachedData = cacheGetChunked_(cacheKey);
    if (cachedData) {
      if (emp && String(emp.systemRole || '').trim().toLowerCase() === 'manager' && Array.isArray(cachedData.employees)) {
        const teamSet = new Set((getManagerTeamIds(String(emp.id || '')) || []).map(String));
        return Object.assign({}, cachedData, { employees: cachedData.employees.filter(x => teamSet.has(String(x.id || ''))) });
      }
      return cachedData;
    }
  } else {
    clearInitialDataCache_();
  }

  // Read only the sheets required by the application instead of scanning every
  // spreadsheet tab on each cache rebuild. This is noticeably faster on large files.
  const requiredSheetNames = ["Locations","Products","ProductsOfCompetitor","Employees","ExpenseItems","ReportSettings"];
  const sheetData = {};
  requiredSheetNames.forEach(sheetName => {
    const sheet = aSheet.getSheetByName(sheetName);
    if (sheet && sheet.getLastRow() > 0) {
      sheetData[sheetName] = sheet.getDataRange().getValues();
    }
  });

  const locations = (sheetData.Locations || [[]]).slice(1).map(row => ({gov:row[0], region:row[1], market:row[2]}));
  const reportCurrency = getReportSettingsCurrency_();
  // V42: صفحة Employees الموحّدة الأعمدة: A=id، B=name، C=username، D=password،
  // E=role (admin/manager/user)، F=jobPosition (المنصب الوظيفي)، G=mgr.
  // "role" على الواجهة = المنصب الوظيفي (مسؤول جرد/منسق نقطة/مروج) كما كانت سابقاً.
  const employees = (sheetData.Employees || [[]]).slice(1).map(row => ({
    id: String(row[0] ?? '').trim(),
    name: String(row[1] ?? '').trim(),
    username: String(row[2] ?? '').trim(),
    systemRole: String(row[4] ?? '').trim().toLowerCase(),
    role: String(row[5] ?? '').trim(),            // jobPosition = المنصب الوظيفي
    mgr: String(row[6] ?? '').trim()
  })).filter(e => e.name || e.id);

  const products = {};
  const productRows = sheetData.Products || [];
  if (productRows.length > 1) {
    const headers = productRows[0];
    const campaignCol = getColumnIndex(headers,['campaign','الحملة'],0);
    const productCol = getColumnIndex(headers,['product','المادة','اسم المادة'],1);
    const priceCol = getColumnIndex(headers,['price','السعر'],2);
    const companyCol = getColumnIndex(headers,['الشركة المصنعة','الشركة','company','manufacturer'],3);
    const barcodeCol = getColumnIndex(headers,['barcode','باركود','الباركود'],4);
    const categoryCol = getColumnIndex(headers,['تصنيف المادة','category','التصنيف'],5);
    const cancelledCol = getColumnIndex(headers,['إلغاء المادة','cancelled','canceled','الغاء المادة'],6);
    const weightGramsCol = getColumnIndex(headers,['weightGrams','weight grams','وزن الغرام','الوزن'],-1);
    const unitCol = getColumnIndex(headers,['unit','الوحدة','وحدة','وحدة القياس','uom'],-1);
    productRows.slice(1).forEach(row => {
      const campaign = String(row[campaignCol] ?? '').trim();
      const product = String(row[productCol] ?? '').trim();
      if (!campaign || !product || isCancelledValue(row[cancelledCol])) return;
      if (!products[campaign]) products[campaign] = [];
      const unitVal = unitCol >= 0 ? String(row[unitCol] ?? '').trim() : '';
      products[campaign].push({
        name: product,
        price: Number(row[priceCol]) || 0,
        company: String(row[companyCol] ?? '').trim(),
        manufacturer: String(row[companyCol] ?? '').trim(),
        barcode: String(row[barcodeCol] ?? '').trim(),
        category: String(row[categoryCol] ?? '').trim(),
        weightGrams: Number(row[weightGramsCol] ?? 0) || 0,
        unit: unitVal || 'قطعة'
      });
    });
  }

  const expenseItems = {};
  (sheetData.ExpenseItems || [[]]).slice(1).forEach(([campaign,item]) => {
    if (!expenseItems[campaign]) expenseItems[campaign] = [];
    expenseItems[campaign].push(item);
  });

  const initialData = {locations, products, competitorProducts: buildCompetitorProductsFromRows(sheetData.ProductsOfCompetitor || []), employees, expenseItems, currency: reportCurrency, reportSettings: { currency: reportCurrency }};
  try {
    cachePutChunked_(cacheKey, JSON.stringify(initialData), CACHE_EXPIRATION_SECONDS);
  } catch (e) {
    // Chunking keeps every entry under the service limit, so this should now be
    // unreachable. If it ever fires, drop whatever partial set was written so a
    // later read cannot mistake it for a complete one.
    clearInitialDataCache_();
  }
  if (emp && String(emp.systemRole || '').trim().toLowerCase() === 'manager' && Array.isArray(initialData.employees)) {
    const teamSet = new Set((getManagerTeamIds(String(emp.id || '')) || []).map(String));
    return Object.assign({}, initialData, { employees: initialData.employees.filter(x => teamSet.has(String(x.id || ''))) });
  }
  return initialData;
}

// «شاملة» و«مهرجان» حملتان تجميعيتان: تغطّيان مواد كل الحملات وليس لهما صفوف خاصة.
// أي اختلاف في المعاملة بينهما كان يجعل «مهرجان» تُفشل البحث عن الباركود وتُرفض عند حفظ السعر.
const AGGREGATE_CAMPAIGNS_ = ['شاملة', 'مهرجان'];
function isAggregateCampaign_(campaign) {
  return AGGREGATE_CAMPAIGNS_.indexOf(String(campaign || '').trim()) !== -1;
}

// تصنيف مرن: ورقة Products قد تفتقد عمود «تصنيف المادة» أو تستعمل صيغة أخرى.
function isSaleCategory_(value) {
  const t = String(value == null ? '' : value).trim().toLowerCase();
  return !t ? false : /بيع|بيعه|sale|sell/.test(t);
}
function isTastingCategory_(value) {
  const t = String(value == null ? '' : value).trim().toLowerCase();
  return !t ? false : /تذوق|tast|sampl/.test(t);
}

function findProductByBarcode(barcode, campaign) {
  const code = String(barcode || '').trim();
  if (!code) return {status:"error", message:"Barcode is required"};

  // V25: never scan the entire Products sheet for every barcode. Reuse the
  // already-built initial-data cache and search only the relevant campaign.
  const initialData = getInitialData(false);
  const productsByCampaign = initialData.products || {};
  const wantedCampaign = String(campaign || '').trim();
  const campaigns = (!wantedCampaign || isAggregateCampaign_(wantedCampaign))
    ? Object.keys(productsByCampaign)
    : [wantedCampaign];

  for (const camp of campaigns) {
    const list = productsByCampaign[camp] || [];
    // مادة بلا تصنيف (عمود فارغ) تبقى مقبولة حتى لا يختفي منتج بسبب عمود ناقص.
    const match = list.find(p => {
      if (String(p.barcode || '').trim() !== code || p.cancelled) return false;
      const category = String(p.category || '').trim();
      return !category || isSaleCategory_(category);
    });
    if (match) {
      return {status:"success", product:{campaign:camp, name:match.name, price:Number(match.price)||0, company:match.company||'', barcode:String(match.barcode||'').trim(), category:match.category||'', cancelled:false}};
    }
  }
  return {status:"error", message:"Product not found"};
}

function clearReportDetails(reportId) {
  const sheetsToProcess = [
    {sheet:salesSheet, columns:Math.max(4, salesSheet ? salesSheet.getLastColumn() : 4)},
    {sheet:salesOfCompetitorSheet, columns:Math.max(4, salesOfCompetitorSheet ? salesOfCompetitorSheet.getLastColumn() : 4)},
    {sheet:expensesSheet, columns:Math.max(3, expensesSheet ? expensesSheet.getLastColumn() : 3)},
    {sheet:promotersSheet, columns:Math.max(3, promotersSheet ? promotersSheet.getLastColumn() : 3)}
  ];
  sheetsToProcess.forEach(obj => {
    if (!obj.sheet || obj.sheet.getLastRow() < 2) return;
    const data = obj.sheet.getRange(1,1,obj.sheet.getLastRow(),obj.columns).getValues();
    const headers = data.shift();
    const dataToKeep = data.filter(row => String(row[0]) !== String(reportId));
    obj.sheet.clearContents();
    obj.sheet.getRange(1,1,1,headers.length).setValues([headers]);
    if (dataToKeep.length) obj.sheet.getRange(2,1,dataToKeep.length,dataToKeep[0].length).setValues(dataToKeep);
  });
}

function marketingGetSetting_(key, fallback) {
  const sheet = aSheet.getSheetByName(HAMWI_REPORT_SETTINGS_SHEET_);
  if (!sheet || sheet.getLastRow() < 2) return fallback;
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, Math.min(2, sheet.getLastColumn())).getValues();
  const target = String(key || '').trim();
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim() === target) {
      const value = String(rows[i][1] || '').trim();
      return value || fallback;
    }
  }
  return fallback;
}

function reportProductCurrencyMap_(sheetName) {
  const sheet = aSheet.getSheetByName(sheetName);
  const map = {};
  if (!sheet || sheet.getLastRow() < 2) return map;
  const values = sheet.getDataRange().getValues();
  const headers = values[0].map(h => String(h || '').trim());
  const productCol = headers.indexOf('product');
  const currencyCol = headers.indexOf('currency');
  if (productCol < 0 || currencyCol < 0) return map;
  for (let i = 1; i < values.length; i++) {
    const name = String(values[i][productCol] || '').trim();
    if (name) map[name] = String(values[i][currencyCol] || 'UNVERIFIED').trim().toUpperCase();
  }
  return map;
}
function addReportDetails(reportData) {
  const reportId = String(reportData.id);
  if (reportData.sales && reportData.sales.length) {
    const headers = salesSheet.getRange(1,1,1,salesSheet.getLastColumn()).getValues()[0].map(String);
    const newSaleCurrency = marketingGetSetting_('currency', 'USD').toUpperCase();
    const salesRows = reportData.sales.map(s => headers.map(h => {
      if (h === 'reportId') return reportId;
      if (h === 'product') return s.product || '';
      if (h === 'price') return Number(s.price)||0;
      if (h === 'quantity') return Number(s.quantity)||0;
      if (h === 'paymentMethod') return 'cash';
      if (h === 'currency') return newSaleCurrency;
      return '';
    }));
    salesSheet.getRange(salesSheet.getLastRow()+1,1,salesRows.length,headers.length).setValues(salesRows);
  }
  if (reportData.salesOfCompetitor && reportData.salesOfCompetitor.length && salesOfCompetitorSheet) {
    const headers = salesOfCompetitorSheet.getRange(1,1,1,salesOfCompetitorSheet.getLastColumn()).getValues()[0].map(String);
    const newSaleCurrency = marketingGetSetting_('currency', 'USD').toUpperCase();
    const rows = reportData.salesOfCompetitor.map(s => headers.map(h => {
      if (h === 'reportId') return reportId;
      if (h === 'product') return s.product || '';
      if (h === 'price') return Number(s.price)||0;
      if (h === 'quantity') return Number(s.quantity)||0;
      if (h === 'paymentMethod') return 'cash';
      if (h === 'currency') return newSaleCurrency;
      return '';
    }));
    salesOfCompetitorSheet.getRange(salesOfCompetitorSheet.getLastRow()+1,1,rows.length,headers.length).setValues(rows);
  }
if (reportData.expenses && reportData.expenses.length) {
    const expCols = Math.max(expensesSheet.getLastColumn(), 4);
    const expHeaders = expensesSheet.getRange(1, 1, 1, expCols).getValues()[0].map(h => String(h || '').trim());
    if (expHeaders.indexOf('paymentMethod') === -1 && expHeaders.indexOf('طريقة الصرف') === -1) {
      expensesSheet.getRange(1, 4).setValue('paymentMethod');
    }
    const expenseRows = reportData.expenses.map(e => [
      reportId,
      e.item,
      Number(e.quantity) || 0,
      String(e.paymentMethod || '').trim()
    ]);
    expensesSheet.getRange(expensesSheet.getLastRow() + 1, 1, expenseRows.length, 4).setValues(expenseRows);
  }
  if (reportData.promoters && reportData.promoters.length) {
    const promoterRows = reportData.promoters.filter(p => p && String(p).trim()).map(p => [reportId,p,reportData.date]);
    if (promoterRows.length) promotersSheet.getRange(promotersSheet.getLastRow()+1,1,promoterRows.length,3).setValues(promoterRows);
  }
}

function buildCompetitorProductsFromRows(rows) {
  const result = [];
  if (!Array.isArray(rows) || rows.length < 2) return result;
  const headers = rows[0];
  const productCol = getColumnIndex(headers,['product','المادة','اسم المادة'],0);
  const barcodeCol = getColumnIndex(headers,['barcode','باركود','الباركود'],1);
  const cancelledCol = getColumnIndex(headers,['إلغاء المادة','cancelled','canceled','الغاء المادة'],2);
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const product = String(row[productCol] ?? '').trim();
    if (!product || isCancelledValue(row[cancelledCol])) continue;
    // `product` duplicated `name` byte-for-byte and was never read (the client
    // filters competitorProducts on .name and looks them up by .barcode). At ~1k
    // competitor rows that duplicate string was pure login payload. `cancelled`
    // is dropped too: isCancelledValue() above already excluded cancelled rows,
    // so it was always false — and both readers (`String(p.cancelled ?? '')`,
    // `p.cancelled === true`) treat an absent key exactly like false.
    result.push({name: product, barcode: String(row[barcodeCol] ?? '').trim()});
  }
  return result;
}

// Updates master prices without rewriting the whole Products sheet.
function updateProductPrices(reportData) {
  const sheet = aSheet.getSheetByName('Products');
  if (!sheet || sheet.getLastRow() < 2 || !reportData || !Array.isArray(reportData.sales)) return;
  if (String(reportData.event || '').trim() !== 'ترويج وبيع مباشر') return;

  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  const headers = sheet.getRange(1,1,1,lastCol).getValues()[0];
  const productCol = getColumnIndex(headers,['product','المادة','اسم المادة'],1);
  const priceCol = getColumnIndex(headers,['price','السعر'],2);
  const campaignCol = getColumnIndex(headers,['campaign','الحملة'],0);

  const products = sheet.getRange(2, productCol + 1, lastRow - 1, 1).getValues();
  const campaigns = sheet.getRange(2, campaignCol + 1, lastRow - 1, 1).getValues();
  const prices = sheet.getRange(2, priceCol + 1, lastRow - 1, 1).getValues();

  const reportCampaign = String(reportData.campaign ?? '').trim();
  const requested = new Map();
  reportData.sales.forEach(s => {
    const name = String(s.product ?? '').trim();
    const price = Number(s.price);
    if (!name || !Number.isFinite(price)) return;
    const campaign = String(s.campaign ?? reportCampaign).trim();
    requested.set(`${campaign}|||${name}`, price);
  });
  if (!requested.size) return;

  let changed = false;
  for (let i = 0; i < products.length; i++) {
    const name = String(products[i][0] ?? '').trim();
    const rowCampaign = String(campaigns[i][0] ?? '').trim();
    if (!name) continue;
    let newPrice = requested.get(`${rowCampaign}|||${name}`);
    // الحملات التجميعية (شاملة/مهرجان) تُطابق بالاسم فقط لأن المادة قد تُسجَّل تحت حملة أخرى.
    if (newPrice === undefined && isAggregateCampaign_(reportCampaign)) {
      const matches = [...requested.entries()].filter(([k]) => k.endsWith(`|||${name}`));
      if (matches.length === 1) newPrice = matches[0][1];
    }
    if (newPrice !== undefined && Number(prices[i][0]) !== newPrice) {
      prices[i][0] = newPrice;
      changed = true;
    }
  }
  if (changed) {
    // One write for the price column instead of rewriting every Products cell.
    sheet.getRange(2, priceCol + 1, prices.length, 1).setValues(prices);
    SpreadsheetApp.flush();
    clearInitialDataCache_();
    clearReportsCache_();
  }
}

function ensureReportsColumn(columnName) {
  const headers = reportsSheet.getRange(1,1,1,reportsSheet.getLastColumn()).getValues()[0];
  const idx = headers.findIndex(h => normalizeHeaderName(h) === normalizeHeaderName(columnName));
  if (idx !== -1) return idx + 1;
  const newCol = reportsSheet.getLastColumn() + 1;
  reportsSheet.getRange(1,newCol).setValue(columnName);
  return newCol;
}

function updateProductPrice(payload) {
  payload = payload || {};
  // V67: تغيير الأسعار للإداري/المدير فقط.
  const updaterRole = String(payload.role || '').trim().toLowerCase();
  if (updaterRole !== 'admin' && updaterRole !== 'manager') {
    throw new Error('صلاحية تعديل أسعار المواد متاحة للإداري (admin) والمدير (manager) فقط');
  }
  const productName = String(payload.product || '').trim();
  const campaign = String(payload.campaign || '').trim();
  const price = Number(payload.price);
  const barcode = String(payload.barcode || '').trim();
  if (!productName) throw new Error('اسم المادة مطلوب');
  if (!campaign) throw new Error('نوع الحملة مطلوب');
  if (!Number.isFinite(price) || price < 0) throw new Error('السعر غير صالح');

  const sheet = aSheet.getSheetByName('Products');
  if (!sheet || sheet.getLastRow() < 2) throw new Error('Products sheet is empty');
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  const headers = sheet.getRange(1,1,1,lastCol).getValues()[0];
  const productCol = getColumnIndex(headers,['product','المادة','اسم المادة'],1);
  const priceCol = getColumnIndex(headers,['price','السعر'],2);
  const campaignCol = getColumnIndex(headers,['campaign','الحملة'],0);
  const barcodeCol = getColumnIndex(headers,['barcode','باركود','الباركود'],4);

  const names = sheet.getRange(2, productCol + 1, lastRow - 1, 1).getValues();
  const campaigns = sheet.getRange(2, campaignCol + 1, lastRow - 1, 1).getValues();
  const barcodes = sheet.getRange(2, barcodeCol + 1, lastRow - 1, 1).getValues();
  const prices = sheet.getRange(2, priceCol + 1, lastRow - 1, 1).getValues();

  let matches = 0;
  for (let i = 0; i < names.length; i++) {
    const rowName = String(names[i][0] ?? '').trim();
    const rowCampaign = String(campaigns[i][0] ?? '').trim();
    const rowBarcode = String(barcodes[i][0] ?? '').trim();
    // الحملات التجميعية تُطابق بالاسم فقط: المادة قد تكون مسجّلة تحت حملة أخرى في الورقة.
    const campaignMatches = isAggregateCampaign_(campaign)
      ? rowName === productName
      : (rowCampaign === campaign && rowName === productName);
    if (!campaignMatches) continue;
    if (barcode && rowBarcode && rowBarcode !== barcode) continue;
    prices[i][0] = price;
    matches++;
  }
  if (!matches) throw new Error('المادة غير موجودة ضمن الحملة المحددة');

  // Only the price column is written. This is dramatically faster than setValues on the entire sheet.
  sheet.getRange(2, priceCol + 1, prices.length, 1).setValues(prices);
  SpreadsheetApp.flush();
  clearInitialDataCache_();
  clearReportsCache_();
  getInitialData(true);

  return {status:'success', updated:matches, price:price, cacheRefreshed:true};
}

// ============================================================================
// أسعار خاصة بكل مستخدم — لا تُعدّل ورقة Products المشتركة عند إدخال تقرير.
// المفتاح المنطقي: userId + campaign + product. السعر الأساسي يبقى في Products،
// وأول استعمال يأخذ السعر الأساسي، ثم يُحفظ تعديل المستخدم في UserProductPrices.
// ============================================================================
const USER_PRODUCT_PRICES_SHEET_NAME_ = 'UserProductPrices';
const USER_PRODUCT_PRICES_HEADERS_ = ['userId', 'campaign', 'product', 'barcode', 'price', 'updatedAt'];
const USER_PRODUCT_PRICES_CACHE_TTL_ = 300;

function userProductPricesCacheKey_(userId) {
  const encoded = Utilities.base64EncodeWebSafe(String(userId || '')).replace(/=+$/g, '').slice(0, 160);
  return 'userProductPrices_v1_' + encoded;
}

function clearUserProductPricesCache_(userId) {
  try { cache.remove(userProductPricesCacheKey_(userId)); } catch (e) {}
}

function userProductPriceScopePart_(value) {
  return String(value == null ? '' : value).trim().toLocaleLowerCase();
}

function userProductPriceScopeKey_(campaign, product) {
  return userProductPriceScopePart_(campaign) + '\u0000' + userProductPriceScopePart_(product);
}

function getUserProductPricesSheet_(createIfMissing) {
  let sheet = aSheet.getSheetByName(USER_PRODUCT_PRICES_SHEET_NAME_);
  if (!sheet && createIfMissing) sheet = aSheet.insertSheet(USER_PRODUCT_PRICES_SHEET_NAME_);
  if (!sheet) return null;

  let lastColumn = sheet.getLastColumn();
  if (sheet.getLastRow() === 0 || lastColumn === 0) {
    sheet.getRange(1, 1, 1, USER_PRODUCT_PRICES_HEADERS_.length).setValues([USER_PRODUCT_PRICES_HEADERS_]);
    lastColumn = USER_PRODUCT_PRICES_HEADERS_.length;
  } else {
    let headers = sheet.getRange(1, 1, 1, lastColumn).getValues()[0];
    const normalized = headers.map(normalizeHeaderName);
    const missing = USER_PRODUCT_PRICES_HEADERS_.filter(h => !normalized.includes(normalizeHeaderName(h)));
    if (missing.length) {
      sheet.getRange(1, lastColumn + 1, 1, missing.length).setValues([missing]);
      lastColumn += missing.length;
      headers = sheet.getRange(1, 1, 1, lastColumn).getValues()[0];
    }
  }

  const headers = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), USER_PRODUCT_PRICES_HEADERS_.length)).getValues()[0];
  const cols = {
    userId: getColumnIndex(headers, ['userId', 'user id', 'معرف المستخدم', 'معرّف المستخدم'], 0),
    campaign: getColumnIndex(headers, ['campaign', 'الحملة'], 1),
    product: getColumnIndex(headers, ['product', 'المادة', 'اسم المادة'], 2),
    barcode: getColumnIndex(headers, ['barcode', 'باركود', 'الباركود'], 3),
    price: getColumnIndex(headers, ['price', 'السعر'], 4),
    updatedAt: getColumnIndex(headers, ['updatedAt', 'updated at', 'تاريخ التحديث'], 5)
  };
  return { sheet, headers, cols };
}

function getUserProductPrices(userId) {
  const uid = String(userId || '').trim();
  if (!uid) throw new Error('تعذر تحديد المستخدم الحالي لقراءة أسعاره');

  const cacheKey = userProductPricesCacheKey_(uid);
  try {
    const cached = cache.get(cacheKey);
    if (cached) {
      const prices = JSON.parse(cached);
      if (Array.isArray(prices)) return { status: 'success', prices };
    }
  } catch (e) {}

  const info = getUserProductPricesSheet_(false);
  if (!info || info.sheet.getLastRow() < 2) return { status: 'success', prices: [] };

  const { sheet, headers, cols } = info;
  const lastRow = sheet.getLastRow();
  const rows = sheet.getRange(2, 1, lastRow, headers.length).getValues();
  const prices = [];
  rows.forEach(row => {
    if (String(row[cols.userId] || '').trim() !== uid) return;
    const campaign = String(row[cols.campaign] || '').trim();
    const product = String(row[cols.product] || '').trim();
    const price = Number(row[cols.price]);
    if (!campaign || !product || !Number.isFinite(price) || price < 0) return;
    prices.push({
      campaign,
      product,
      barcode: String(row[cols.barcode] || '').trim(),
      price,
      updatedAt: row[cols.updatedAt] || ''
    });
  });
  try { cache.put(cacheKey, JSON.stringify(prices), USER_PRODUCT_PRICES_CACHE_TTL_); } catch (e) {}
  return { status: 'success', prices };
}

function upsertUserProductPrices_(userId, entries) {
  const uid = String(userId || '').trim();
  if (!uid) throw new Error('تعذر تحديد المستخدم الحالي لحفظ أسعاره');
  const deduped = new Map();
  (Array.isArray(entries) ? entries : []).forEach(entry => {
    const campaign = String(entry && entry.campaign || '').trim();
    const product = String(entry && entry.product || '').trim();
    const price = Number(entry && entry.price);
    if (!campaign || !product || !Number.isFinite(price) || price < 0) return;
    const barcode = String(entry && entry.barcode || '').trim();
    deduped.set(userProductPriceScopeKey_(campaign, product), { campaign, product, barcode, price });
  });
  if (!deduped.size) return 0;

  // منع طلب حفظين متزامنين من إنشاء صفّين للمفتاح نفسه على Google Sheets.
  let lock = null;
  try {
    if (typeof LockService !== 'undefined' && LockService.getScriptLock) {
      lock = LockService.getScriptLock();
      lock.waitLock(10000);
    }
  } catch (e) {
    if (lock) throw e;
    lock = null;
  }

  try {
    const info = getUserProductPricesSheet_(true);
    const { sheet, headers, cols } = info;
    const lastRow = sheet.getLastRow();
    const rows = lastRow > 1 ? sheet.getRange(2, 1, lastRow - 1, headers.length).getValues() : [];
    const existingByKey = new Map();
    rows.forEach((row, index) => {
      if (String(row[cols.userId] || '').trim() !== uid) return;
      const key = userProductPriceScopeKey_(row[cols.campaign], row[cols.product]);
      if (!existingByKey.has(key)) existingByKey.set(key, index);
    });

    const now = new Date();
    const appendRows = [];
    let saved = 0;
    deduped.forEach((entry, key) => {
      const existingIndex = existingByKey.get(key);
      let row;
      if (existingIndex !== undefined) {
        row = rows[existingIndex].slice();
      } else {
        row = new Array(headers.length).fill('');
      }
      row[cols.userId] = uid;
      row[cols.campaign] = entry.campaign;
      row[cols.product] = entry.product;
      row[cols.barcode] = entry.barcode;
      row[cols.price] = entry.price;
      row[cols.updatedAt] = now;
      if (existingIndex !== undefined) {
        // Only the matching user's row is changed. Rows belonging to every other
        // user are never written back as a whole-sheet range.
        sheet.getRange(existingIndex + 2, 1, 1, headers.length).setValues([row]);
      } else {
        appendRows.push(row);
      }
      saved++;
    });
    if (appendRows.length) {
      const firstAppendRow = sheet.getLastRow() + 1;
      sheet.getRange(firstAppendRow, 1, appendRows.length, headers.length).setValues(appendRows);
    }
    SpreadsheetApp.flush();
    clearUserProductPricesCache_(uid);
    return saved;
  } finally {
    if (lock) {
      try { lock.releaseLock(); } catch (e) {}
    }
  }
}

function saveUserProductPriceForUser_(userId, payload) {
  payload = payload || {};
  const campaign = String(payload.campaign || '').trim();
  const product = String(payload.product || '').trim();
  const price = Number(payload.price);
  if (!campaign) throw new Error('نوع الحملة مطلوب لحفظ السعر الشخصي');
  if (!product) throw new Error('اسم المادة مطلوب لحفظ السعر الشخصي');
  if (!Number.isFinite(price) || price < 0) throw new Error('السعر غير صالح');
  const updated = upsertUserProductPrices_(userId, [{
    campaign,
    product,
    barcode: String(payload.barcode || '').trim(),
    price
  }]);
  return { status: 'success', updated, campaign, product, price, personal: true };
}

function saveUserProductPricesFromReport_(reportData, authenticatedUserId) {
  reportData = reportData || {};
  // «ترويج وبيع مباشر» مصدره Products المشتركة، فلا تجعل سعر التقرير الشخصي
  // الافتراضي للفعاليات الأخرى.
  if (String(reportData.event || '').trim() === 'ترويج وبيع مباشر') return 0;
  const userId = String(authenticatedUserId || reportData.userId || reportData.createdById || '').trim();
  const defaultCampaign = String(reportData.campaign || '').trim();
  const sales = Array.isArray(reportData.sales) ? reportData.sales : [];
  const entries = sales.map(sale => ({
    campaign: String(sale && sale.campaign || defaultCampaign).trim(),
    product: String(sale && (sale.product || sale.name) || '').trim(),
    barcode: String(sale && sale.barcode || '').trim(),
    price: sale && sale.price
  }));
  return upsertUserProductPrices_(userId, entries);
}

function refreshCache() {
  clearInitialDataCache_();
  clearReportsCache_();
  cache.removeAll([
    'allReports',
    'allReports_v2',
    FESTIVAL_MOVEMENTS_CACHE_KEY
  ]);

  // إعادة بناء بيانات الموقع فوراً من الـSheet، وليس فقط حذف الكاش.
  const initialData = getInitialData(true);
  return {
    status:'success',
    message:'تم تحديث جميع بيانات الموقع والكاش بنجاح',
    initialData: initialData,
    refreshedAt: new Date().toISOString()
  };
}

/**
 * Locate a report's sheet row from its id.
 *
 * Every submit/review/delete used `getRange('A2:A')`, an open-ended range whose
 * cost depends on how far the sheet is allowed to stretch. The bound is written
 * out instead, so the read is exactly the rows that exist.
 *
 * @return {number} 0-based index into the rows below the header, or -1.
 */
function reportRowIndexById(reportId) {
  const lastRow = reportsSheet.getLastRow();
  if (lastRow < 2) return -1;
  const ids = reportsSheet.getRange(2, 1, lastRow - 1, 1).getValues().flat().map(String);
  return ids.indexOf(String(reportId));
}

/**
 * Report columns that belong to the server and are never part of the report form.
 *
 * Two separate problems are solved by one rule.
 *
 * 1. Data loss. The row used to be rebuilt from the payload and wrote '' for
 *    every key the form did not send (headers.map(h => reportData[h] === undefined ? '' : ...)).
 *    getFormState() in page-reports.js sends form fields only, so these columns
 *    were never in the payload: every edit silently erased them. An approved
 *    report looked unapproved again, the rejection reason vanished, and an
 *    attached photo/signature was dropped — with no error shown.
 *
 * 2. Privilege escalation. They must not be restored merely by default; if a
 *    client sends `approvalStatus: 'approved'` the old merge wrote it, which let
 *    any user self-approve their own report through submitReport. So on edit
 *    they are taken from the stored row unconditionally and the submitted value
 *    is discarded, and on create they are forced empty. The only writers are
 *    reviewReport(), deleteReport() and whatever legacy flow owns photo/signature.
 */
const REPORT_SERVER_OWNED_COLUMNS = [
  'approvalStatus', 'approvedBy', 'approvedAt',
  'rejectionReason', 'rejectionBy',
  'photo', 'signature',
  'deletedAt', 'deletedBy'
];
function handleReportSubmission(reportData, authenticatedUserId) {
  reportData = reportData || {};
  ensureMarketingSchema_();
  if (!String(reportData.country || '').trim()) reportData.country = inferMarketingCountry_(reportData.governorate) || 'Lebanon';
  const submissionToken = String(reportData.submissionToken || '').trim();
  const scriptCache = CacheService.getScriptCache();
  const lock = LockService.getScriptLock();
  const hasLock = lock.tryLock(10000);

  if (!hasLock) {
    throw new Error('الخادم مشغول حالياً بمعالجة طلب آخر، يرجى المحاولة بعد قليل.');
  }

  try {
    if (submissionToken) {
      const cacheKey = 'submitted_report_token_' + submissionToken;
      const cachedResponse = scriptCache.get(cacheKey);
      if (cachedResponse) {
        try {
          return JSON.parse(cachedResponse);
        } catch (_) {}
      }
    }

    ensureReportsColumn('createdById');
    ensureReportsColumn('createdByName');
    // V50: أعمدة الإثباتات وحالة الاعتماد (تُنشأ تلقائياً عند الحاجة).
    ['photo', 'signature', 'approvalStatus', 'approvedBy', 'approvedAt'].forEach(ensureReportsColumn);
    // V61: أعمدة أثر التعديل والموقع الجغرافي والحذف الناعم.
    ['editedAt', 'editedBy', 'latitude', 'longitude', 'deletedAt', 'deletedBy'].forEach(ensureReportsColumn);
    const submittedUserId = String(reportData.userId || reportData.createdById || '').trim();
    const submittedUserName = String(reportData.userName || reportData.createdByName || '').trim();
    // رقم الهاتف اختياري دائماً ولا يُشترط في أي نوع من الأحداث. كان شرطاً
    // لنوع واحد ("ترويج وبيع غير مباشر") فيتحقق في الخادم فقط، فكان الحقل يبدو
    // اختيارياً في النموذج ثم يرفض الحفظ برسالة لا تربط الخطأ بالحقل.
    const phoneNumber = String(reportData.phoneNumber || '').trim();
    // المسافات وحدها ليست رقماً. الصف يُبنى من reportData مباشرة (انظر newRow)،
    // فنُعيد القيمة بعد التشذيب وإلا خُزِّنت الخلية بمسافات كأنها رقم هاتف.
    reportData.phoneNumber = phoneNumber;
    ensureReportsColumn('phoneNumber');
    const headers = reportsSheet.getRange(1,1,1,reportsSheet.getLastColumn()).getValues()[0];
    const reportId = String(reportData.id);
    const existingRowIndex = reportRowIndexById(reportId);
    // عند التعديل نُبقي مالك التقرير الأصلي كما هو.
    if (existingRowIndex !== -1) {
      const existingRow = reportsSheet.getRange(existingRowIndex + 2, 1, 1, headers.length).getValues()[0];
      const ownerIdCol = headers.findIndex(h => normalizeHeaderName(h) === normalizeHeaderName('createdById'));
      const ownerNameCol = headers.findIndex(h => normalizeHeaderName(h) === normalizeHeaderName('createdByName'));
      if (ownerIdCol >= 0 && String(existingRow[ownerIdCol] || '').trim()) reportData.createdById = String(existingRow[ownerIdCol]);
      if (ownerNameCol >= 0 && String(existingRow[ownerNameCol] || '').trim()) reportData.createdByName = String(existingRow[ownerNameCol]);
      // V67: عند التعديل يُسمح للحفظ لمالك التقرير أو لإداري/مدير/مدقق فقط.
      const ownerId = ownerIdCol >= 0 ? String(existingRow[ownerIdCol] || '').trim() : '';
      const ownerName = ownerNameCol >= 0 ? String(existingRow[ownerNameCol] || '').trim() : '';
      const requesterRole = String(reportData.role || '').trim().toLowerCase();
      const isOwner = ownerId !== '' && submittedUserId !== '' && ownerId === submittedUserId;
      if (!isOwner && requesterRole !== 'admin' && requesterRole !== 'manager' && requesterRole !== 'auditor') {
        const ownerLabel = ownerName || ownerId || 'شخص آخر';
        throw new Error('لا يمكنك تعديل تقرير أنشأه ' + ownerLabel + ' — هذه الصلاحية لصاحب التقرير أو للإداري/المدير فقط');
      }
      // Rule: these are the server's columns, not the form's. Take the stored
      // value and ignore whatever the request sent — a payload that tries to
      // set or clear them must not be able to forge or wipe an approval.
      REPORT_SERVER_OWNED_COLUMNS.forEach(name => {
        const col = headers.findIndex(h => normalizeHeaderName(h) === normalizeHeaderName(name));
        if (col >= 0) reportData[name] = existingRow[col];
        else delete reportData[name];
      });
    }

    // ملكية التقرير: تُحفظ عند الإنشاء، وعند التعديل يتم الحفاظ على المالك الأصلي أعلاه.
    if (existingRowIndex === -1) {
      reportData.createdById = submittedUserId;
      reportData.createdByName = submittedUserName;
      // تقرير جديد يبدأ بلا اعتماد. بدون هذا كان بإمكان الطلب إنشاء تقرير
      // يصل مسبقاً بحالة "معتمد" متجاوزاً reviewReport بالكامل.
      REPORT_SERVER_OWNED_COLUMNS.forEach(name => { reportData[name] = ''; });
    } else {
      // V61: سجل آخر تعديل — القيمة تُرسل من الواجهة وإلا نأخذ هوية المستخدم الحالي.
      reportData.editedAt = String(reportData.editedAt || new Date().toISOString());
      reportData.editedBy = String(reportData.editedBy || submittedUserName || submittedUserId || '');
    }

    const newRow = headers.map(header => reportData[header] === undefined ? '' : (Array.isArray(reportData[header]) ? JSON.stringify(reportData[header]) : reportData[header]));

    // Prices entered in the report become the current user's defaults only; never
    // write them back to the shared Products sheet from a report submission.
    saveUserProductPricesFromReport_(reportData, authenticatedUserId);

    if (existingRowIndex !== -1) {
      reportsSheet.getRange(existingRowIndex+2,1,1,newRow.length).setValues([newRow]);
      clearReportDetails(reportId);
    } else {
      reportsSheet.appendRow(newRow);
    }

    addReportDetails(reportData);
    syncReportExpensesToFestivalMovement(reportData);
    SpreadsheetApp.flush();
    clearInitialDataCache_();
    clearReportsCache_();
    cache.removeAll(['allReports','allReports_v2']);

    const responseObj = {status:'success', reportId:reportId};
    if (submissionToken) {
      scriptCache.put('submitted_report_token_' + submissionToken, JSON.stringify(responseObj), 600);
    }
    return responseObj;
  } finally {
    lock.releaseLock();
  }
}
// تحويل قيم التاريخ والوقت القادمة من Google Sheets إلى صيغة مناسبة
// مباشرة لحقول HTML من نوع date / time.
// مهم عند التعديل: نقرأ القيمة الفعلية من Reports ثم نعيدها كـ yyyy-MM-dd و HH:mm.
function normalizeReportDateTimeFields(reportObj) {
  if (!reportObj) return reportObj;

  const timezone = aSheet.getSpreadsheetTimeZone() || Session.getScriptTimeZone() || 'GMT';

  const formatDateValue = (value) => {
    if (value === null || value === undefined || value === '') return '';
    if (Object.prototype.toString.call(value) === '[object Date]' && !isNaN(value.getTime())) {
      return Utilities.formatDate(value, timezone, 'yyyy-MM-dd');
    }
    if (typeof value === 'number' && value >= 20000 && value <= 100000) {
      const serialDate = new Date(Date.UTC(1899, 11, 30) + Math.round(value) * 86400000);
      if (!isNaN(serialDate.getTime())) return Utilities.formatDate(serialDate, timezone, 'yyyy-MM-dd');
    }
    const text = String(value).trim();
    if (!text) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;

    // إذا كانت القيمة النصية ISO/تاريخاً قابلاً للتحويل، نعيدها بصيغة حقل date.
    const parsed = new Date(text);
    if (!isNaN(parsed.getTime())) {
      return Utilities.formatDate(parsed, timezone, 'yyyy-MM-dd');
    }
    return text;
  };

  const formatTimeValue = (value) => {
    if (value === null || value === undefined || value === '') return '';
    if (Object.prototype.toString.call(value) === '[object Date]' && !isNaN(value.getTime())) {
      return Utilities.formatDate(value, timezone, 'HH:mm');
    }

    const text = String(value).trim();
    if (!text) return '';

    // قيم الوقت المعتادة: 09:30 أو 09:30:00
    let match = text.match(/^(\d{1,2}):(\d{2})(?::\d{2})?/);
    if (match) {
      return `${String(Number(match[1])).padStart(2,'0')}:${match[2]}`;
    }

    // قد تكون القيمة ISO أو نصاً ناتجاً عن Date.
    const parsed = new Date(text);
    if (!isNaN(parsed.getTime())) {
      return Utilities.formatDate(parsed, timezone, 'HH:mm');
    }
    return text;
  };

  reportObj.date = formatDateValue(reportObj.date);
  reportObj.timeFrom = formatTimeValue(reportObj.timeFrom);
  reportObj.timeTo = formatTimeValue(reportObj.timeTo);

  return reportObj;
}

function getReports(userId, userRole, userName, targetUserId) {
  // v2 حتى لا نستخدم بيانات allReports القديمة المخزنة قبل إصلاح التاريخ والوقت.
  const cacheKey = REPORTS_CACHE_KEY;
  const cached = cacheGetChunked_(cacheKey);
  let allReports;
  if (cached) {
    allReports = cached;
  } else {
    if (reportsSheet.getLastRow() < 2) return [];
  const reportsData = reportsSheet.getDataRange().getValues();
  // الأوراق المرتبطة اختيارية: غياب أي منها أو إعادة تسميته كان يرمي استثناءً
  // يوقف صفحة «سجل التعديلات» بالكامل بدون رسالة واضحة.
  const readSheet_ = (sheet) => {
    try { return sheet && sheet.getLastRow() > 1 ? sheet.getDataRange().getValues() : []; }
    catch (e) { return []; }
  };
  const salesData = readSheet_(salesSheet);
  const competitorSalesData = readSheet_(salesOfCompetitorSheet);
  const expensesData = readSheet_(expensesSheet);
  const promotersData = readSheet_(promotersSheet);
  const reportHeaders = reportsData.shift();
  const reportsMap = new Map();
  reportsData.forEach(row => {
    if (!row[0]) return;
    const reportObj = {};
    reportHeaders.forEach((header,index) => {
      if (header === 'participants' || header === 'promoters') {
        try { reportObj[header] = JSON.parse(row[index] || '[]'); } catch(e) { reportObj[header]=[]; }
      } else if (header === 'photo' || header === 'signature') {
        // V50: لا تُحمَّل الصور/التوقيعات مع قوائم التقارير (تضخيم غير ضروري).
        // تُقرأ عند الحاجة فقط عبر getReportById.
      } else reportObj[header]=row[index];
    });
    reportObj.sales=[]; reportObj.salesOfCompetitor=[]; reportObj.expenses=[];
    normalizeReportDateTimeFields(reportObj);
    reportsMap.set(String(reportObj.id),reportObj);
  });
  if (salesData.length) {
    const salesHeaders = (salesData.shift() || []).map(h => String(h || '').trim());
    const ix = name => salesHeaders.indexOf(name);
    salesData.forEach(row => {
      const id = row[ix('reportId') >= 0 ? ix('reportId') : 0];
      const report = reportsMap.get(String(id));
      if (!report) return;
      report.sales.push({
        product: row[ix('product') >= 0 ? ix('product') : 1],
        price: row[ix('price') >= 0 ? ix('price') : 2],
        quantity: row[ix('quantity') >= 0 ? ix('quantity') : 3],
        paymentMethod: row[ix('paymentMethod') >= 0 ? ix('paymentMethod') : -1] || 'cash',
        currency: row[ix('currency') >= 0 ? ix('currency') : -1] || 'UNVERIFIED'
      });
    });
  }
  if (competitorSalesData.length) {
    const competitorHeaders = (competitorSalesData.shift() || []).map(h => String(h || '').trim());
    const ix = name => competitorHeaders.indexOf(name);
    competitorSalesData.forEach(row => {
      const id = row[ix('reportId') >= 0 ? ix('reportId') : 0];
      const report = reportsMap.get(String(id));
      if (!report) return;
      report.salesOfCompetitor.push({
        product: row[ix('product') >= 0 ? ix('product') : 1],
        price: row[ix('price') >= 0 ? ix('price') : 2],
        quantity: row[ix('quantity') >= 0 ? ix('quantity') : 3],
        paymentMethod: row[ix('paymentMethod') >= 0 ? ix('paymentMethod') : -1] || 'cash',
        currency: row[ix('currency') >= 0 ? ix('currency') : -1] || 'UNVERIFIED'
      });
    });
  }
if (expensesData.length) {
    expensesData.shift();
    expensesData.forEach(([id, item, quantity, paymentMethod]) => {
      const report = reportsMap.get(String(id));
      if (report) report.expenses.push({ item, quantity, paymentMethod: String(paymentMethod || '').trim() });
    });
  }
  if (promotersData.length) {
    promotersData.shift();
    promotersData.forEach(([id,name]) => { const report=reportsMap.get(String(id)); if(report){ if(!Array.isArray(report.promoters)) report.promoters=[]; if(name) report.promoters.push(name); } });
  }
    allReports=Array.from(reportsMap.values());
    // V61: استبعاد التقارير المحذوفة (حذف ناعم — deletedAt ممتلئ) من كل القوائم والكاش.
    allReports = allReports.filter(r => !String(r.deletedAt || '').trim());
    try {
      cachePutChunked_(cacheKey, JSON.stringify(allReports), REPORT_CACHE_EXPIRATION_SECONDS);
    } catch (e) {
      // Same guard as initial data: never leave a half-written set that a later
      // read could mistake for complete.
      clearReportsCache_();
    }
  }

  // سجل المستخدم: نعتمد على createdById، مع fallback إلى الاسم للتقارير القديمة/التي لا تحتوي المعرّف.
  const normalizedRole = String(userRole || '').trim().toLowerCase();
  if (!userId) return allReports;
  const uid = String(userId).trim();
  const uname = String(userName || '').trim();

  // نطاق الصلاحية: null = الكل (admin)، أو مصفوفة معرّفات مسموحة (manager: فريقه، user: نفسه فقط).
  let allowedIds = getTeamMemberIds(uid, normalizedRole);

  // إذا طلب المستخدم عرض موظف/تقارير محددة عبر القائمة المنسدلة، نُضيّق النطاق إليه
  // شرط أن يكون ضمن صلاحياته أصلاً (حماية من تجاوز الصلاحيات).
  const target = String(targetUserId || '').trim();
  if (target && target !== 'all' && target !== 'الكل') {
    if (allowedIds === null || allowedIds.indexOf(target) !== -1) {
      allowedIds = [target];
    }
  }

  if (allowedIds === null) return allReports; // admin بدون تضييق إضافي

  const idsSet = new Set(allowedIds);
  // V42: نطابق أيضاً بالأسماء/أسماء المستخدمين — لأي تقرير يفتقد createdById،
  // نسمح به لو كان createdByName لأحد أعضاء الفريق (لا نقصر على المستخدم نفسه).
  const allowedNameSet = new Set();
  getUsersLite().forEach(u => {
    if (allowedIds.indexOf(u.id) !== -1) {
      if (u.nname) allowedNameSet.add(u.nname);
      if (u.nusername) allowedNameSet.add(normalizeName_(u.nusername));
    }
  });

  return allReports.filter(r => {
    const ownerId = String(r.createdById || '').trim();
    if (ownerId && idsSet.has(ownerId)) return true;
    const ownerName = String(r.createdByName || '').trim();
    return !!ownerName && allowedNameSet.has(normalizeName_(ownerName));
  });
}

/**
 * صفحة تقارير خفيفة للـ History: تعيد فقط الدفعة المطلوبة بدل نقل كل الأرشيف
 * إلى المتصفح في كل زيارة. تعتمد على getReports()، لذلك تستفيد من كاش التقارير
 * الموجود مسبقاً، ومع وجود الكاش لا تُجرى أي قراءة جديدة من Sheets.
 *
 * البحث النصي المتقدم بقي في الواجهة للحفاظ على نفس السلوك القديم، بينما التصفح
 * الافتراضي + فلتر الموظف يستخدمان هذا المسار الخفيف.
 */
function getReportsPage(userId, userRole, userName, targetUserId, page, pageSize) {
  const rawPage = Number(page);
  const rawSize = Number(pageSize);
  const pageNumber = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const size = Number.isInteger(rawSize) && rawSize > 0
    ? Math.min(rawSize, REPORTS_PAGE_MAX_SIZE_)
    : REPORTS_PAGE_DEFAULT_SIZE_;

  const rows = getReports(userId, userRole, userName, targetUserId);
  const total = Array.isArray(rows) ? rows.length : 0;
  // getReports يحتفظ بترتيب الصفوف كما هي في الشيت (الأقدم → الأحدث)، بينما
  // شاشة السجل تعرض الأحدث أولاً. نُرتّب مرة واحدة في الذاكرة ثم نأخذ نافذة الصفحة.
  const ordered = total ? rows.slice().reverse() : [];
  const start = (pageNumber - 1) * size;
  const items = ordered.slice(start, start + size);

  // خيارات الفلاتر صغيرة جداً مقارنة بأرشيف التقارير، لذلك نعيدها مع أول صفحة
  // بدل إجبار العميل على تنزيل كامل الأرشيف فقط لبناء قوائم الحملة/الحدث.
  let filterOptions = null;
  if (pageNumber === 1) {
    const campaigns = new Set();
    const events = new Set();
    rows.forEach(r => {
      if (r && r.campaign) campaigns.add(String(r.campaign));
      if (r && r.event) events.add(String(r.event));
    });
    filterOptions = {
      campaigns: Array.from(campaigns).sort(),
      events: Array.from(events).sort()
    };
  }

  return {
    status: 'success',
    page: pageNumber,
    pageSize: size,
    total,
    hasMore: start + items.length < total,
    items,
    filterOptions
  };
}

function getReportById(id, requester) {
  // V67: البحث داخل نطاق صلاحية الطالب فقط (لا يكشف تقارير المستخدمين الآخرين).
  const req = requester || {};
  const report = getReports(req.id, req.systemRole, req.name, '').find(r => String(r.id) === String(id));
  if (!report) return {status:'error',message:'Report not found'};
  // V50: قراءة الصورة والتوقيع لهذا التقرير فقط (مستثناة من قوائم getReports).
  try {
    const headers = reportsSheet.getRange(1,1,1,reportsSheet.getLastColumn()).getValues()[0];
    const idx = reportRowIndexById(id);
    if (idx !== -1) {
      const values = reportsSheet.getRange(idx + 2, 1, 1, headers.length).getValues()[0];
      headers.forEach((h,i) => { if (h === 'photo' || h === 'signature') report[h] = values[i] || ''; });
    }
  } catch (e) { /* تجاهل أخطاء القراءة التفصيلية */ }
  return {status:'success',report:report};
}

// ===============================================================
// V42: بيانات لوحة التحليلات (dashboard.html) — إحصائيات مجمّعة سريعة
// ===============================================================
function getDashboardData(userId, userRole) {
  // لوحة التحليلات تتبع عملة ReportSettings فقط، ولا تخلط السجلات التاريخية
  // غير الموثقة أو العملات المختلفة داخل مخطط مالي واحد.
  const role = String(userRole || '').trim().toLowerCase();
  const uid = String(userId || '').trim();
  const all = getReports(uid, role, '', 'all');
  const reportingCurrency = String(getReportSettingsCurrency_() || 'USD').trim();
  const reportingCurrencyCode = normalizeCurrencyCode_(reportingCurrency);
  const cashMethods = ['cash','كاش','نقدي','نقداً','نقدا'];
  const saleCounts = sale => {
    const rawCurrency = String(sale && sale.currency || '').trim();
    if (!rawCurrency || rawCurrency.toUpperCase() === 'UNVERIFIED') return false;
    const saleCurrency = normalizeCurrencyCode_(rawCurrency);
    const payment = String(sale && sale.paymentMethod || 'cash').trim().toLowerCase();
    return saleCurrency === reportingCurrencyCode && cashMethods.indexOf(payment) >= 0;
  };
  const saleTotal = sales => (Array.isArray(sales) ? sales : []).reduce((sum, sale) => {
    if (!saleCounts(sale)) return sum;
    return sum + (Number(sale.price) || 0) * (Number(sale.quantity) || 0);
  }, 0);
  const saleQty = sales => (Array.isArray(sales) ? sales : []).reduce((sum, sale) => sum + (saleCounts(sale) ? (Number(sale.quantity) || 0) : 0), 0);
  if (!Array.isArray(all)) return { status:'success', currency:reportingCurrency, currencyCode:reportingCurrencyCode, kpis:{}, daily:[], campaigns:[], governorates:[], employees:[] };

  let totalSales = 0, totalQty = 0, unverifiedSalesLines = 0, otherCurrencySalesLines = 0;
  const employeesSet = new Set();
  all.forEach(r => {
    (r.sales || []).forEach(s => {
      if (saleCounts(s)) {
        totalSales += (Number(s.price) || 0) * (Number(s.quantity) || 0);
        totalQty += Number(s.quantity) || 0;
      } else if (!String(s.currency || '').trim() || String(s.currency).trim().toUpperCase() === 'UNVERIFIED') {
        unverifiedSalesLines++;
      } else if (normalizeCurrencyCode_(s.currency) !== reportingCurrencyCode) {
        otherCurrencySalesLines++;
      }
    });
    if (r.createdByName) employeesSet.add(String(r.createdByName));
  });

  const dailyMap = {};
  const today = new Date();
  for (let i = 29; i >= 0; i--) {
    const d = new Date(today); d.setDate(d.getDate() - i);
    const key = Utilities.formatDate(d, 'Asia/Beirut', 'yyyy-MM-dd');
    dailyMap[key] = 0;
  }
  all.forEach(r => {
    if (!r.date) return;
    const key = String(r.date).slice(0,10);
    if (key in dailyMap) dailyMap[key] += saleTotal(r.sales);
  });

  const campMap = {};
  all.forEach(r => {
    const c = String(r.campaign || 'غير محدد');
    campMap[c] = (campMap[c] || 0) + saleTotal(r.sales);
  });
  const govMap = {};
  all.forEach(r => {
    const g = String(r.governorate || 'غير محدد');
    govMap[g] = (govMap[g] || 0) + saleTotal(r.sales);
  });
  const empMap = {};
  all.forEach(r => {
    const name = String(r.createdByName || 'غير معروف');
    if (!empMap[name]) empMap[name] = { name, reports:0, sales:0 };
    empMap[name].reports++;
    empMap[name].sales += saleTotal(r.sales);
  });
  const employees = Object.values(empMap).sort((a,b) => b.sales-a.sales).slice(0,15);
  const zip = (obj,max=100) => Object.entries(obj).sort((a,b)=>b[1]-a[1]).slice(0,max).map(([label,value])=>({label,value}));
  return {
    status:'success', currency:reportingCurrency, currencyCode:reportingCurrencyCode,
    kpis:{ totalReports:all.length, totalSales:Math.round(totalSales*100)/100, totalQuantity:totalQty, activeEmployees:employeesSet.size, unverifiedSalesLines, otherCurrencySalesLines },
    daily:Object.keys(dailyMap).map(k=>({date:k,value:dailyMap[k]})),
    campaigns:zip(campMap), governorates:zip(govMap,10), employees
  };
}

// ===============================================================
// V44: أرشفة التقارير القديمة يدوياً (تُستخدم عادة مرة شهرياً) — تنقل التقارير
// الأقدم من عدد الأشهر المحدد، وكل بياناتها المرتبطة (sales/salesOfCompetitor/
// expenses/promoters/festivalMovement) إلى أوراق أرشيف منفصلة (تُنشأ تلقائياً
// إن لم تكن موجودة)، ثم تُفرغ كل الكاش فوراً حتى لا يبقى أي فرق بين البيانات
// الحقيقية والمعروضة. متاحة لحساب admin فقط، لأنها عملية شاملة على كل التقارير
// بغض النظر عن الفريق (لا معنى لأرشفة جزئية لفريق واحد فقط).
// ===============================================================
function ensureArchiveSheet(name, headers) {
  let sheet = aSheet.getSheetByName(name);
  if (!sheet) {
    sheet = aSheet.insertSheet(name);
    sheet.getRange(1,1,1,headers.length).setValues([headers]);
  } else if (sheet.getLastRow() < 1) {
    sheet.getRange(1,1,1,headers.length).setValues([headers]);
  }
  return sheet;
}

function appendRowsToArchive(archiveSheet, rows) {
  if (!rows.length) return;
  archiveSheet.getRange(archiveSheet.getLastRow()+1,1,rows.length,rows[0].length).setValues(rows);
}

function archiveOldReports(payload) {
  payload = payload || {};
  const role = String(payload.role || '').trim().toLowerCase();
  if (role !== 'admin') throw new Error('أرشفة التقارير القديمة متاحة فقط لحساب admin');

  const monthsToKeep = Number(payload.monthsToKeep);
  if (!Number.isFinite(monthsToKeep) || monthsToKeep <= 0) throw new Error('عدد الأشهر يجب أن يكون رقماً أكبر من صفر');

  const timezone = aSheet.getSpreadsheetTimeZone() || Session.getScriptTimeZone() || 'GMT';
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - monthsToKeep);
  const cutoffStr = Utilities.formatDate(cutoff, timezone, 'yyyy-MM-dd');

  if (reportsSheet.getLastRow() < 2) return { status:'success', archivedReports:0, cutoff: cutoffStr };

  // --- 1) تقسيم ورقة Reports إلى (تُبقى) و(تُؤرشف) حسب عمود date ---
  const reportsValues = reportsSheet.getDataRange().getValues();
  const reportHeaders = reportsValues[0];
  const dateColIdx = reportHeaders.findIndex(h => normalizeHeaderName(h) === normalizeHeaderName('date'));
  const idColIdx = reportHeaders.findIndex(h => normalizeHeaderName(h) === normalizeHeaderName('id'));
  if (dateColIdx === -1 || idColIdx === -1) throw new Error('تعذر تحديد عمودي id/date في ورقة Reports');

  const dataRows = reportsValues.slice(1);
  const toArchive = [];
  const toKeep = [];
  const archivedIds = new Set();
  dataRows.forEach(row => {
    const rowDate = String(row[dateColIdx] || '').slice(0, 10);
    if (rowDate && rowDate < cutoffStr) {
      toArchive.push(row);
      archivedIds.add(String(row[idColIdx]));
    } else {
      toKeep.push(row);
    }
  });

  if (!toArchive.length) {
    return { status:'success', archivedReports:0, cutoff: cutoffStr, message: 'لا توجد تقارير أقدم من هذا التاريخ لأرشفتها' };
  }

  // --- 2) نقل ورقة Reports نفسها ---
  const reportsArchiveSheet = ensureArchiveSheet('Reports_Archive', reportHeaders);
  appendRowsToArchive(reportsArchiveSheet, toArchive);
  reportsSheet.clearContents();
  reportsSheet.getRange(1,1,1,reportHeaders.length).setValues([reportHeaders]);
  if (toKeep.length) reportsSheet.getRange(2,1,toKeep.length,reportHeaders.length).setValues(toKeep);

  // --- 3) نفس المنطق لبقية الأوراق المرتبطة (مفتاحها reportId في العمود الأول) ---
  const relatedSheets = [
    { sheet: salesSheet, archiveName: 'sales_Archive' },
    { sheet: salesOfCompetitorSheet, archiveName: 'salesOfCompetitor_Archive' },
    { sheet: expensesSheet, archiveName: 'expenses_Archive' },
    { sheet: promotersSheet, archiveName: 'promoters_Archive' }
  ];
  relatedSheets.forEach(({ sheet, archiveName }) => {
    if (!sheet || sheet.getLastRow() < 2) return;
    const values = sheet.getDataRange().getValues();
    const headers = values[0];
    const rows = values.slice(1);
    const keep = [];
    const archive = [];
    rows.forEach(row => {
      if (archivedIds.has(String(row[0]))) archive.push(row); else keep.push(row);
    });
    if (!archive.length) return;
    const archiveSheet = ensureArchiveSheet(archiveName, headers);
    appendRowsToArchive(archiveSheet, archive);
    sheet.clearContents();
    sheet.getRange(1,1,1,headers.length).setValues([headers]);
    if (keep.length) sheet.getRange(2,1,keep.length,headers.length).setValues(keep);
  });

  // --- 4) نفس المنطق لورقة festivalMovement — الحركات اليدوية (سحب/مرتجع) التي لا
  //         تحمل reportId (فارغة) لا تُؤرشف أبداً لأنها غير مرتبطة بتقرير محدد أصلاً ---
  const movementSheet = aSheet.getSheetByName(FESTIVAL_MOVEMENT_SHEET_NAME);
  if (movementSheet && movementSheet.getLastRow() > 1) {
    const values = movementSheet.getDataRange().getValues();
    const headers = values[0];
    const rows = values.slice(1);
    const keep = [];
    const archive = [];
    rows.forEach(row => {
      const rid = String(row[0] || '').trim();
      if (rid && archivedIds.has(rid)) archive.push(row); else keep.push(row);
    });
    if (archive.length) {
      const archiveSheet = ensureArchiveSheet('festivalMovement_Archive', headers);
      appendRowsToArchive(archiveSheet, archive);
      movementSheet.clearContents();
      movementSheet.getRange(1,1,1,headers.length).setValues([headers]);
      if (keep.length) movementSheet.getRange(2,1,keep.length,headers.length).setValues(keep);
    }
  }

  // --- 5) تفريغ كل الكاش فوراً حتى لا يبقى أي فرق بين البيانات الحقيقية والمعروضة ---
  try {
    clearInitialDataCache_();
  clearReportsCache_();
  cache.removeAll(['allReports','allReports_v2']);
    cache.remove(FESTIVAL_MOVEMENTS_CACHE_KEY);
  } catch (e) {}

  return { status:'success', archivedReports: toArchive.length, cutoff: cutoffStr };
}

// V69.1: أرشفة سجلات الدوام القديمة — خيار منفصل عن أرشفة التقارير. للإداري (admin) فقط.
// يحوّل الصفوف الأقدم من عدد الأشهر المحدد إلى ورقة attendance_Archive في نفس الملف.
function archiveOldAttendance(payload) {
  payload = payload || {};
  const role = String(payload.role || '').trim().toLowerCase();
  if (role !== 'admin') throw new Error('أرشفة سجلات الدوام القديمة متاحة فقط لحساب admin');

  const monthsToKeep = Number(payload.monthsToKeep);
  if (!Number.isFinite(monthsToKeep) || monthsToKeep <= 0) throw new Error('عدد الأشهر يجب أن يكون رقماً أكبر من صفر');

  const timezone = aSheet.getSpreadsheetTimeZone() || Session.getScriptTimeZone() || 'GMT';
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - monthsToKeep);
  const cutoffStr = Utilities.formatDate(cutoff, timezone, 'yyyy-MM-dd');

  const sheet = getAttendanceSheet_();
  if (sheet.getLastRow() < 2) return { status:'success', archivedAttendance:0, cutoff: cutoffStr, message: 'لا توجد سجلات دوام' };

  const lastCol = Math.max(sheet.getLastColumn(), ATTENDANCE_HEADERS.length);
  const values = sheet.getDataRange().getValues();
  const dataRows = values.slice(1);
  const toArchive = [];
  const toKeep = [];
  dataRows.forEach(row => {
    const cell = row[0];
    const rowDate = cell instanceof Date
      ? Utilities.formatDate(cell, timezone, 'yyyy-MM-dd')
      : String(cell || '').slice(0, 10);
    if (rowDate && rowDate < cutoffStr) toArchive.push(row); else toKeep.push(row);
  });

  if (!toArchive.length) {
    return { status:'success', archivedAttendance:0, cutoff: cutoffStr, message: 'لا توجد سجلات دوام أقدم من هذا التاريخ لأرشفتها' };
  }

  const archiveSheet = ensureArchiveSheet('attendance_Archive', ATTENDANCE_HEADERS);
  appendRowsToArchive(archiveSheet, toArchive);
  sheet.clearContents();
  sheet.getRange(1,1,1,ATTENDANCE_HEADERS.length).setValues([ATTENDANCE_HEADERS]);
  if (toKeep.length) sheet.getRange(2,1,toKeep.length,lastCol).setValues(toKeep);

  return { status:'success', archivedAttendance: toArchive.length, cutoff: cutoffStr };
}

function addLocation(payload, emp) {
  payload = payload || {};
  // السماح للمستخدمين المسجلين الذين يملكون صلاحية صفحة التقارير بإضافة المواقع.
  // صلاحية الصفحة تُفحص مسبقاً على الخادم عبر assertPagePermissionForAction_،
  // ولا نعتمد على الدور المرسل من المتصفح.
  if (!emp || !emp.id || !['admin','manager','user'].includes(String(emp.systemRole || '').trim().toLowerCase())) {
    throw unauthorizedError_('يجب تسجيل الدخول بصلاحية إدخال التقارير لإضافة موقع');
  }
  const sheet = aSheet.getSheetByName("Locations");

  if (!sheet) {
    throw new Error("Sheet 'Locations' غير موجودة");
  }

  payload = payload || {};

  // نوع الإضافة
  const type = String(
    payload.type ||
    payload.locationType ||
    payload.kind ||
    ""
  ).trim().toLowerCase();

  // نقبل أكثر من اسم حتى تتوافق مع script.js الحالي
  let gov = String(
    payload.gov ??
    payload.governorate ??
    payload.governor ??
    payload.province ??
    ""
  ).trim();

  let region = String(
    payload.region ??
    payload.area ??
    ""
  ).trim();

  let market = String(
    payload.market ??
    payload.marketName ??
    payload.shop ??
    payload.name ??
    ""
  ).trim();

  // إذا كانت الإضافة محافظة، فالقيمة قد تكون مرسلة كـ name أو value
  if (
    (type === "governorate" || type === "gov" || type === "province") &&
    !gov
  ) {
    gov = String(
      payload.name ??
      payload.value ??
      payload.text ??
      ""
    ).trim();
  }

  if (!type) {
    throw new Error("نوع البيانات المطلوب إضافتها غير محدد");
  }

  let newGov = gov;
  let newRegion = region;
  let newMarket = market;

  // =========================================================
  // إضافة محافظة
  // =========================================================
  if (
    type === "governorate" ||
    type === "gov" ||
    type === "province"
  ) {
    if (!newGov) {
      throw new Error("اسم المحافظة مطلوب");
    }

    newRegion = "";
    newMarket = "";
  }

  // =========================================================
  // إضافة منطقة
  // =========================================================
  else if (
    type === "region" ||
    type === "area"
  ) {
    if (!newGov) {
      throw new Error("يجب اختيار المحافظة أولاً");
    }

    if (!newRegion) {
      newRegion = String(
        payload.name ??
        payload.value ??
        payload.text ??
        ""
      ).trim();
    }

    if (!newRegion) {
      throw new Error("اسم المنطقة مطلوب");
    }

    newMarket = "";
  }

  // =========================================================
  // إضافة محل
  // =========================================================
  else if (
    type === "market" ||
    type === "shop"
  ) {
    if (!newGov) {
      throw new Error("يجب اختيار المحافظة أولاً");
    }

    if (!newRegion) {
      throw new Error("يجب اختيار المنطقة أولاً");
    }

if (!newMarket) {
  newMarket = String(
    payload.name ??
    payload.value ??
    payload.text ??
    ""
  ).trim();
}

if (!newMarket) {
  throw new Error("اسم المحل مطلوب");
}
  }

  else {
    throw new Error("نوع الموقع غير صحيح: " + type);
  }

  // =========================================================
  // منع التكرار
  // =========================================================

  const lastRow = sheet.getLastRow();

  if (lastRow >= 2) {

    const data = sheet
      .getRange(2, 1, lastRow - 1, 3)
      .getValues();

    const duplicate = data.some(row => {

      const rowGov = String(row[0] ?? "").trim();
      const rowRegion = String(row[1] ?? "").trim();
      const rowMarket = String(row[2] ?? "").trim();

      return (
        rowGov === newGov &&
        rowRegion === newRegion &&
        rowMarket === newMarket
      );
    });

    if (duplicate) {
      throw new Error("هذه البيانات موجودة مسبقاً");
    }
  }

  // =========================================================
  // إضافة إلى Locations
  // =========================================================

  sheet.appendRow([
    newGov,
    newRegion,
    newMarket
  ]);

  // =========================================================
  // تحديث الكاش
  // =========================================================

  try {
    clearInitialDataCache_();
  } catch (e) {}

  return {
    status: "success",
    message: "تمت إضافة البيانات بنجاح",
    location: {
      gov: newGov,
      region: newRegion,
      market: newMarket
    }
  };
}

// ===============================================================
// سحب / مرتجع مواد (festivalMovement) — مبنية على المستخدم (createdById)
// أنواع العمليات في العمود operation:
//   "سحب" / "مرتجع"  -> تُدخل يدوياً من صفحة سحب/مرتجع المواد.
//   "صرف"            -> تُسجَّل تلقائياً من جدول المصاريف عند حفظ تقرير "ترويج وبيع مباشر".
//   "مبيعات"         -> تُسجَّل فقط يدوياً عبر زر "إرسال صافي المحصلة إلى المبيعات"
//                       (لم تعد تلقائية)، وتُصفّر محصلة المستخدم لحظة إرسالها.
// ===============================================================

const FESTIVAL_MOVEMENT_SHEET_NAME = "festivalMovement";
const FESTIVAL_MOVEMENT_HEADERS = ["reportId","item","quantity","operation","date","createdById","createdByName","invoiceNumber","id","approvalStatus","approvedBy","approvedAt","rejectionReason","rejectionBy"];
const DIRECT_SALE_EVENT = "ترويج وبيع مباشر";
const FESTIVAL_MOVEMENT_SALE_OP = "مبيعات";
const FESTIVAL_MOVEMENT_EXPENSE_OP = "صرف";

function ensureFestivalMovementSheet() {
  let sheet = aSheet.getSheetByName(FESTIVAL_MOVEMENT_SHEET_NAME);
  if (!sheet) {
    sheet = aSheet.insertSheet(FESTIVAL_MOVEMENT_SHEET_NAME);
    sheet.getRange(1,1,1,FESTIVAL_MOVEMENT_HEADERS.length).setValues([FESTIVAL_MOVEMENT_HEADERS]);
    return sheet;
  }
  if (sheet.getLastRow() < 1) {
    sheet.getRange(1,1,1,FESTIVAL_MOVEMENT_HEADERS.length).setValues([FESTIVAL_MOVEMENT_HEADERS]);
    return sheet;
  }
  // ترقية تلقائية وآمنة لأي عمود جديد ناقص (مثل invoiceNumber) دون المساس بالبيانات الحالية.
  const existingHeaders = sheet.getRange(1,1,1,sheet.getLastColumn()).getValues()[0].map(h => String(h ?? '').trim());
  FESTIVAL_MOVEMENT_HEADERS.forEach((headerName, idx) => {
    const exists = existingHeaders.some(h => normalizeHeaderName(h) === normalizeHeaderName(headerName));
    if (!exists) sheet.getRange(1, idx + 1).setValue(headerName);
  });
  // V66: معرّف حتمي لكل صف بلا معرّف: mv-<رقم صف البيانات> (مستقر لأن إعادة الكتابة تحافظ عليه).
  if (sheet.getLastRow() >= 2) {
    const lastCol = Math.max(sheet.getLastColumn(), FESTIVAL_MOVEMENT_HEADERS.length);
    const allHeaders = sheet.getRange(1,1,1,lastCol).getValues()[0];
    const idIdx = allHeaders.findIndex(h => normalizeHeaderName(String(h || '')) === normalizeHeaderName('id'));
    const data = sheet.getRange(2, 1, sheet.getLastRow(),lastCol).getValues();
    for (let i = 0; i < data.length; i++) {
      if (idIdx >= 0 && !String(data[i][idIdx] || '').trim()) {
        sheet.getRange(i + 2, idIdx + 1).setValue('mv-' + (i + 2));
      }
    }
  }
  return sheet;
}

const FESTIVAL_MOVEMENTS_CACHE_KEY = 'allFestivalMovements_v2';

// قراءة كل حركات الشيت مرة واحدة وتخزينها في الكاش (سريعة)، ثم نُفلترها بالذاكرة
// حسب صلاحية كل طالب بدل قراءة الشيت من جديد في كل طلب.
function getAllFestivalMovementsCached() {
  const cached = cache.get(FESTIVAL_MOVEMENTS_CACHE_KEY);
  if (cached) return JSON.parse(cached);

  const sheet = ensureFestivalMovementSheet();
  let movements = [];
  if (sheet.getLastRow() >= 2) {
    const timezone = aSheet.getSpreadsheetTimeZone() || Session.getScriptTimeZone() || 'GMT';
    const lastCol = Math.max(sheet.getLastColumn(), FESTIVAL_MOVEMENT_HEADERS.length);
    const data = sheet.getRange(2, 1, sheet.getLastRow(),lastCol).getValues();
    movements = data.map(row => {
      const dateValue = row[4];
      const dateText = (dateValue instanceof Date && !isNaN(dateValue.getTime()))
        ? Utilities.formatDate(dateValue, timezone, 'yyyy-MM-dd HH:mm')
        : String(dateValue || '');
      return {
        reportId: String(row[0] || ''),
        item: String(row[1]),
        quantity: Number(row[2]) || 0,
        operation: String(row[3]),
        date: dateText,
        rawDate: (dateValue instanceof Date) ? dateValue.getTime() : 0,
        createdById: String(row[5] || ''),
        createdByName: String(row[6] || ''),
        invoiceNumber: String(row[7] || ''),
        id: String(row[8] || ''),
        approvalStatus: String(row[9] || ''),
        approvedBy: String(row[10] || ''),
        approvedAt: String(row[11] || ''),
        rejectionReason: String(row[12] || ''),
        rejectionBy: String(row[13] || '')
      };
    });
  }
  try { cache.put(FESTIVAL_MOVEMENTS_CACHE_KEY, JSON.stringify(movements), CACHE_EXPIRATION_SECONDS); } catch (e) {}
  return movements;
}

// كل حركات مستخدم/فريق ضمن صلاحية الطالب (سحب/مرتجع يدوي + صرف تلقائي + مبيعات يدوية عبر زر التصفير)، الأحدث أولاً.
// admin: يرى الجميع أو يضيّق لموظف عبر targetUserId. manager: فريقه فقط (نفسه + كامل التسلسل الهرمي من صفحة Employees: عمود mgr).
// user: نفسه فقط دائماً بغض النظر عن targetUserId.
function getUserFestivalMovements(userId, userRole, targetUserId) {
  const id = String(userId || '').trim();
  if (!id) throw new Error('معرّف المستخدم مطلوب');
  const normalizedRole = String(userRole || '').trim().toLowerCase();

  let allowedIds = getTeamMemberIds(id, normalizedRole); // null = الكل (admin)
  const target = String(targetUserId || '').trim();
  if (target && target !== 'all' && target !== 'الكل') {
    if (allowedIds === null || allowedIds.indexOf(target) !== -1) {
      allowedIds = [target];
    }
  }

  const all = getAllFestivalMovementsCached();
  const movements = (allowedIds === null)
    ? all.slice()
    : (() => { const s = new Set(allowedIds); return all.filter(m => s.has(m.createdById)); })();

  movements.sort((a,b) => b.rawDate - a.rawDate);
  const cleaned = movements.map(m => { const c = Object.assign({}, m); delete c.rawDate; return c; });
  return { status:'success', movements: cleaned };
}

// يحسب لكل مادة: إجمالي السحب/المرتجع/الصرف التلقائي/المبيعات اليدوية، والمتبقي الصافي
// = سحب - مرتجع - صرف - مبيعات، لمستخدم معيّن.
function computeUserFestivalSummary(userId) {
  const id = String(userId || '').trim();
  if (!id) return [];
  const sheet = ensureFestivalMovementSheet();
  if (sheet.getLastRow() < 2) return [];

  const data = sheet.getRange(2, 1, sheet.getLastRow(),FESTIVAL_MOVEMENT_HEADERS.length).getValues();
  const map = new Map();
  data.filter(row => String(row[5]).trim() === id).forEach(row => {
    const item = String(row[1] || '').trim();
    if (!item) return;
    if (!map.has(item)) map.set(item, { item, withdrawn:0, returned:0, expensed:0, sold:0 });
    const entry = map.get(item);
    const qty = Number(row[2]) || 0;
    const operation = String(row[3] || '').trim();
    if (operation === 'سحب') entry.withdrawn += qty;
    else if (operation === 'مرتجع') entry.returned += qty;
    else if (operation === FESTIVAL_MOVEMENT_EXPENSE_OP) entry.expensed += qty;
    else if (operation === FESTIVAL_MOVEMENT_SALE_OP) entry.sold += qty;
  });

  return Array.from(map.values()).map(e => ({ ...e, remaining: e.withdrawn - e.returned - e.expensed - e.sold }));
}

// سجل يدوي لسحب/مرتجع مواد مرتبط بالمستخدم الحالي (وليس بتقرير معيّن بالضرورة)، مع رقم فاتورة اختياري.
function addFestivalMovement(payload) {
  payload = payload || {};
  const createdById = String(payload.createdById || '').trim();
  if (!createdById) throw new Error('تعذر تحديد هوية المستخدم');
  const createdByName = String(payload.createdByName || '').trim();
  const reportId = String(payload.reportId || '').trim(); // اختياري: يبقى فارغاً للحركات اليدوية

  const items = Array.isArray(payload.items) ? payload.items : [];
  if (!items.length) throw new Error('يرجى إضافة مادة واحدة على الأقل');

  const now = new Date();
  const rows = items.map(it => {
    const item = String((it && it.item) || '').trim();
    const quantity = Number(it && it.quantity);
    const operation = String((it && it.operation) || '').trim();
    const invoiceNumber = String((it && it.invoiceNumber) || '').trim();
    if (!item) throw new Error('اسم المادة مطلوب');
    if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('الكمية يجب أن تكون رقماً أكبر من صفر (المادة: ' + item + ')');
    if (operation !== 'سحب' && operation !== 'مرتجع' && operation !== 'صرف') throw new Error('العملية يجب أن تكون "سحب" أو "مرتجع" أو "صرف" (المادة: ' + item + ')');
    return [reportId, item, quantity, operation, now, createdById, createdByName, invoiceNumber];
  });

  const sheet = ensureFestivalMovementSheet();
  const startRow = sheet.getLastRow() + 1;
  const rowsFull = rows.map((r, i) => r.concat(['mv-' + (startRow + i), '', '', '', '', '']));
  sheet.getRange(startRow, 1, rowsFull.length, FESTIVAL_MOVEMENT_HEADERS.length).setValues(rowsFull);
  cache.remove(FESTIVAL_MOVEMENTS_CACHE_KEY);

  return { status:'success', added: rowsFull.length };
}

// تُستدعى تلقائياً من handleReportSubmission عند حفظ أو تعديل أي تقرير.
// تُسجّل كميات جدول المصاريف كحركة "صرف" باسم صاحب التقرير، فتُطرح تلقائياً من محصلته.
// عند تعديل تقرير موجود، تُستبدل حركات "صرف" السابقة لنفس التقرير بالقيم الجديدة (بدون تكرار).
function syncReportExpensesToFestivalMovement(reportData) {
  reportData = reportData || {};

  const reportId = String(reportData.id || '').trim();
  if (!reportId) return;

  const ownerId = String(reportData.createdById || '').trim();
  const ownerName = String(reportData.createdByName || '').trim();
  const expenses = Array.isArray(reportData.expenses) ? reportData.expenses : [];

  const sheet = ensureFestivalMovementSheet();
  const lastRow = sheet.getLastRow();
  const existingRows = lastRow > 1 ? sheet.getRange(2,1,lastRow-1,FESTIVAL_MOVEMENT_HEADERS.length).getValues() : [];

  // إزالة أي حركات "صرف" مسجلة سابقاً لنفس التقرير (لتفادي تكرارها عند التعديل).
  const kept = existingRows.filter(row => !(String(row[0]).trim() === reportId && String(row[3]).trim() === FESTIVAL_MOVEMENT_EXPENSE_OP));

  const now = new Date();
  const newExpenseRows = expenses
    .map(e => ({ item: String((e && e.item) || '').trim(), quantity: Number(e && e.quantity) || 0 }))
    .filter(e => e.item && e.quantity > 0)
    .map(e => [reportId, e.item, e.quantity, FESTIVAL_MOVEMENT_EXPENSE_OP, now, ownerId, ownerName, '', '', '', '', '', '', '']);

  const finalRows = kept.concat(newExpenseRows);

  sheet.clearContents();
  sheet.getRange(1,1,1,FESTIVAL_MOVEMENT_HEADERS.length).setValues([FESTIVAL_MOVEMENT_HEADERS]);
  if (finalRows.length) {
    sheet.getRange(2,1,finalRows.length,FESTIVAL_MOVEMENT_HEADERS.length).setValues(finalRows);
  }
  // V66: تملئة معرّفات أي صفوف جديدة بلا معرّف (اضطراب/ديمومة معرّفات الصفوف الباقية محفوظة).
  ensureFestivalMovementSheet();
  cache.remove(FESTIVAL_MOVEMENTS_CACHE_KEY);
}

// تُستدعى يدوياً فقط (زر "إرسال صافي المحصلة إلى المبيعات") لكل مادة معها صافٍ موجب:
// تُضاف حركة "مبيعات" بقيمة الصافي الحالي بالضبط، فتصبح محصلة تلك المادة صفراً فور الإرسال.
function closeOutUserTallyToSales(payload) {
  payload = payload || {};
  const createdById = String(payload.createdById || '').trim();
  if (!createdById) throw new Error('تعذر تحديد هوية المستخدم');
  const createdByName = String(payload.createdByName || '').trim();
  const selectedReportId = String(payload.reportId || '').trim();
  if (!selectedReportId) throw new Error('يرجى اختيار التقرير الذي ستضاف إليه المبيعات');

  const summary = computeUserFestivalSummary(createdById);
  const itemsToClose = summary.filter(e => e.remaining > 0);
  if (!itemsToClose.length) return { status:'success', added: 0, message: 'لا توجد كميات متبقية (صافي موجب) لإرسالها' };

  // نقرأ مبيعات التقرير المختار للحصول على السعر الصحيح لكل مادة.
  // إذا لم تكن المادة موجودة في التقرير، نستخدم السعر الحالي من Products كاحتياط.
  const report = getReports('', 'admin', '').find(r => String(r.id) === selectedReportId);
  if (!report) throw new Error('التقرير المحدد غير موجود');

  const reportPriceMap = new Map();
  (Array.isArray(report.sales) ? report.sales : []).forEach(s => {
    const product = String(s.product || '').trim();
    if (!product) return;
    const price = Number(s.price);
    if (Number.isFinite(price)) reportPriceMap.set(product, price);
  });

  const productsSheet = aSheet.getSheetByName('Products');
  const productPriceMap = new Map();
  if (productsSheet && productsSheet.getLastRow() > 1) {
    const values = productsSheet.getDataRange().getValues();
    const headers = values[0] || [];
    const productCol = getColumnIndex(headers, ['product','المادة','اسم المادة'], 1);
    const priceCol = getColumnIndex(headers, ['price','السعر'], 2);
    const cancelledCol = getColumnIndex(headers, ['إلغاء المادة','cancelled','canceled','الغاء المادة'], 6);
    values.slice(1).forEach(row => {
      const product = String(row[productCol] || '').trim();
      if (!product || isCancelledValue(row[cancelledCol])) return;
      const price = Number(row[priceCol]);
      if (Number.isFinite(price) && !productPriceMap.has(product)) productPriceMap.set(product, price);
    });
  }

  const now = new Date();
  const salesRows = itemsToClose.map(e => {
    const price = reportPriceMap.has(e.item) ? reportPriceMap.get(e.item) : (productPriceMap.get(e.item) || 0);
    return [selectedReportId, e.item, Number(price) || 0, e.remaining];
  });

  // 1) تسجَّل المبيعات في sales مع reportId للتقرير الذي اختاره المستخدم.
  if (!salesSheet) throw new Error("Sheet 'sales' غير موجودة");
  salesSheet.getRange(salesSheet.getLastRow() + 1, 1, salesRows.length, 4).setValues(salesRows);

  // 2) وتسجَّل في festivalMovement كحركة مبيعات مرتبطة بنفس التقرير.
  const movementSheet = ensureFestivalMovementSheet();
  const movementRows = itemsToClose.map((e, i) => [selectedReportId, e.item, e.remaining, FESTIVAL_MOVEMENT_SALE_OP, now, createdById, createdByName, '', 'mv-' + (movementSheet.getLastRow() + 1 + i), '', '', '', '', '']);
  movementSheet.getRange(movementSheet.getLastRow() + 1, 1, movementRows.length, FESTIVAL_MOVEMENT_HEADERS.length).setValues(movementRows);

  SpreadsheetApp.flush();
  clearReportsCache_();
  cache.remove(FESTIVAL_MOVEMENTS_CACHE_KEY);
  return { status:'success', added: movementRows.length, salesAdded: salesRows.length, reportId: selectedReportId };
}

// ===================================================================
// V50: اعتماد التقارير — يرصد تقريراً كـ «معتمد» مع اسم المدقق ووقته.
// ملاحظة: تتطلب هذه الدالة إعادة نشر (Deploy) لمشروع Apps Script بعد
// تحديث code.gs حتى يعمل زر «اعتماد» في صفحة سجل التعديلات.
// (الصيانة المحلية: role auditor أو admin فقط؛ أي دور آخر مرفوض).
// ===================================================================

// V70: اعتماد جماعي للتقارير — يعتمد كل ما هو قيد المراجعة ضمن نطاق المستخدم، ويترك المرفوض كما هو.
function approveAllReports(payload) {
  payload = payload || {};
  const role = String(payload.role || '').trim().toLowerCase();
  if (role !== 'admin' && role !== 'manager') throw new Error('اعتماد الكل متاح للإداري (admin) والمدير (manager) فقط');
  const reports = getReports(String(payload.userId || ''), role, String(payload.userName || ''), String(payload.targetUserId || '')) || [];
  const pending = reports.filter(r => String(r.approvalStatus || '').trim().toLowerCase() !== 'approved' && String(r.approvalStatus || '').trim().toLowerCase() !== 'rejected');
  let approved = 0;
  pending.forEach(r => { approveReport({ id: String(r.id), role, approvedBy: payload.userName || '', approvedAt: new Date().toISOString() }); approved++; });
  return { status:'success', approved, skippedRejected: reports.filter(r => String(r.approvalStatus || '').trim().toLowerCase() === 'rejected').length, message: approved ? `تم اعتماد ${approved} تقرير.` : 'لا توجد تقارير قيد المراجعة للاعتماد.' };
}

// V70: اعتماد جماعي للدوام — يعتمد كل ما هو قيد المراجعة ضمن نطاق المستخدم، ويترك المرفوض كما هو.
function approveAllAttendance(payload) {
  payload = payload || {};
  const role = String(payload.role || '').trim().toLowerCase();
  if (role !== 'admin' && role !== 'manager') throw new Error('اعتماد الكل متاح للإداري (admin) والمدير (manager) فقط');
  const rows = getAttendance(String(payload.userId || ''), role, String(payload.userName || ''), String(payload.targetUserId || '')) || [];
  const pending = rows.filter(r => String(r.approvalStatus || '').trim().toLowerCase() !== 'approved' && String(r.approvalStatus || '').trim().toLowerCase() !== 'rejected');
  let approved = 0;
  pending.forEach(r => { approveAttendance({ timestamp:String(r.timestamp), username:String(r.username), role, approvedBy:payload.userName || '', approvedAt:new Date().toISOString(), status:'approved' }); approved++; });
  return { status:'success', approved, skippedRejected: rows.filter(r => String(r.approvalStatus || '').trim().toLowerCase() === 'rejected').length, message: approved ? `تم اعتماد ${approved} سجل دوام.` : 'لا توجد سجلات دوام قيد المراجعة للاعتماد.' };
}

// V70: اعتماد جماعي للحركات — يعتمد كل ما هو قيد المراجعة ضمن نطاق المستخدم، ويترك المرفوض كما هو.
function approveAllMovements(payload) {
  payload = payload || {};
  const role = String(payload.role || '').trim().toLowerCase();
  if (role !== 'admin' && role !== 'manager') throw new Error('اعتماد الكل متاح للإداري (admin) والمدير (manager) فقط');
  const result = getUserFestivalMovements(String(payload.userId || ''), role, String(payload.targetUserId || '')) || { movements:[] };
  const movements = Array.isArray(result.movements) ? result.movements : [];
  const pending = movements.filter(m => String(m.approvalStatus || '').trim().toLowerCase() !== 'approved' && String(m.approvalStatus || '').trim().toLowerCase() !== 'rejected');
  let approved = 0;
  pending.forEach(m => { approveMovement({ id:String(m.id), role, approvedBy:payload.userName || '', approvedAt:new Date().toISOString(), status:'approved' }); approved++; });
  cache.remove(FESTIVAL_MOVEMENTS_CACHE_KEY);
  return { status:'success', approved, skippedRejected: movements.filter(m => String(m.approvalStatus || '').trim().toLowerCase() === 'rejected').length, message: approved ? `تم اعتماد ${approved} حركة.` : 'لا توجد حركات قيد المراجعة للاعتماد.' };
}

function approveReport(payload) {
  payload = payload || {};
  const role = String(payload.role || '').trim().toLowerCase();
  if (role !== 'auditor' && role !== 'admin' && role !== 'manager') {
    throw new Error('صلاحية الاعتماد متاحة للمدقق (auditor) والإداري (admin) والمدير (manager) فقط');
  }
  const id = String(payload.id || '').trim();
  if (!id) throw new Error('معرّف التقرير مطلوب');
  // V63: دعم الحالتين معتمد/مرفوض + سبب الرفض.
  const status = String(payload.status || payload.approvalStatus || 'approved').trim().toLowerCase();
  if (status !== 'approved' && status !== 'rejected') throw new Error('حالة غير صالحة (approved أو rejected)');
  ensureReportsColumn('approvalStatus');
  ensureReportsColumn('approvedBy');
  ensureReportsColumn('approvedAt');
  ensureReportsColumn('rejectionReason');
  ensureReportsColumn('rejectionBy');
  const headers = reportsSheet.getRange(1, 1, 1, reportsSheet.getLastColumn()).getValues()[0];
  const row = reportRowIndexById(id);
  if (row === -1) throw new Error('التقرير غير موجود');
  const targetRow = row + 2;
  const by = String(payload.approvedBy || payload.userName || '');
  const now = String(payload.approvedAt || new Date().toISOString());
  const valuesByHeader = {
    approvalStatus: status,
    approvedBy: by,
    approvedAt: now,
    rejectionReason: status === 'rejected' ? String(payload.reason || payload.rejectionReason || '') : '',
    rejectionBy: status === 'rejected' ? by : ''
  };
  Object.keys(valuesByHeader).forEach(h => {
    const col = headers.findIndex(x => normalizeHeaderName(x) === normalizeHeaderName(h));
    if (col >= 0) reportsSheet.getRange(targetRow, col + 1).setValue(valuesByHeader[h]);
  });
  clearReportsCache_();
  cache.remove('allReports_v2');
  cache.remove('allReports');
  return { status: 'success', reportId: id, approvalStatus: status };
}

// V61: حذف ناعم لتقرير — متاح للإداري (admin) والمدير (manager) والمدقق (auditor).
// يُملأ deletedAt/deletedBy بدل إزالة الصف، وتُفرَّغ كواش التقارير فوراً.
function deleteReport(payload) {
  payload = payload || {};
  const role = String(payload.role || '').trim().toLowerCase();
  if (role !== 'admin' && role !== 'manager' && role !== 'auditor') {
    throw new Error('صلاحية الحذف متاحة للإداري (admin) والمدير (manager) والمدقق (auditor) فقط');
  }
  const id = String(payload.id || '').trim();
  if (!id) throw new Error('معرّف التقرير مطلوب');
  const row = reportRowIndexById(id);
  if (row === -1) throw new Error('التقرير غير موجود');
  const targetRow = row + 2;
  ensureReportsColumn('deletedAt');
  ensureReportsColumn('deletedBy');
  const freshHeaders = reportsSheet.getRange(1, 1, 1, reportsSheet.getLastColumn()).getValues()[0];
  const colAt = freshHeaders.findIndex(h => normalizeHeaderName(h) === normalizeHeaderName('deletedAt'));
  const colBy = freshHeaders.findIndex(h => normalizeHeaderName(h) === normalizeHeaderName('deletedBy'));
  if (colAt >= 0) reportsSheet.getRange(targetRow, colAt + 1).setValue(new Date().toISOString());
  if (colBy >= 0) reportsSheet.getRange(targetRow, colBy + 1).setValue(String(payload.userName || payload.userId || ''));
  clearReportDetails(id);
  clearReportsCache_();
  cache.removeAll(['allReports_v2','allReports']);
  return { status: 'success', reportId: id };
}
// ---------- V63: أهداف المروجين الشهرية ----------
function getPromoterGoalsSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName('PromoterGoals');
  if (!sh) {
    sh = ss.insertSheet('PromoterGoals');
    sh.getRange('A1:D1').setValues([['month', 'promoter', 'points', 'pieces']]);
    sh.getRange('A1:D1').setFontWeight('bold');
  }
  return sh;
}

function getPromoterGoals(month, userId, role) {
  const m = String(month || '').trim();
  if (!m) throw new Error('الشهر مطلوب بصيغة YYYY-MM');
  const sh = getPromoterGoalsSheet_();
  const values = sh.getRange('A2:D').getValues().filter(r => String(r[0] || '') === m);
  return {
    status: 'success',
    goals: values.map(r => ({ promoter: String(r[1] || ''), points: Number(r[2]) || 0, pieces: Number(r[3]) || 0 }))
  };
}

function savePromoterGoals(payload) {
  payload = payload || {};
  const role = String(payload.role || '').trim().toLowerCase();
  if (role !== 'admin' && role !== 'manager') {
    throw new Error('صلاحية تحديد الأهداف متاحة للإداري (admin) والمدير (manager) فقط');
  }
  const m = String(payload.month || '').trim();
  if (!m) throw new Error('الشهر مطلوب بصيغة YYYY-MM');
  const sh = getPromoterGoalsSheet_();
  sh.getRange('A2:A' + Math.max(2, sh.getLastRow())).clearContent();
  const entries = Array.isArray(payload.entries) ? payload.entries : [];
  if (entries.length && entries.length > 0) {
    sh.getRange(2, 1, entries.length, 4).setValues(entries.map(e => [
      m,
      String(e.promoter || '').trim(),
      Number(e.points) || 0,
      Number(e.pieces) || 0
    ]));
  }
  return { status: 'success', message: 'تم حفظ أهداف الشهر.', month: m, saved: entries.length };
}

// ---------- V63: النسخ الاحتياطي الأسبوعي ----------
function createBackupSpreadsheet_() {
  const source = SpreadsheetApp.getActiveSpreadsheet();
  const stamp = Utilities.formatDate(new Date(), source.getSpreadsheetTimeZone(), 'yyyy-MM-dd_HH-mm');
  const backup = SpreadsheetApp.create('FieldReports_BACKUP_' + stamp);
  source.getSheets().forEach(function (sh) {
    // V69.1: لم نعد نستثني PromoterGoals — أهداف المروجين تُنسخ مع الباقي الآن.
    let target = null;
    try {
      target = backup.getSheetByName(sh.getName()) || backup.insertSheet(sh.getName());
    } catch (err) {
      target = backup.getSheetByName('Sheet1') || backup.insertSheet('Sheet1');
    }
    const lastRow = sh.getLastRow();
    const lastCol = sh.getLastColumn();
    if (lastRow > 0 && lastCol > 0) {
      target.getRange(1, 1, lastRow, lastCol).setValues(sh.getRange(1, 1, lastRow, lastCol).getValues());
    }
    target.getRange(1, 1, 1, Math.max(1, lastCol)).setFontWeight('bold');
  });
  try { backup.deleteSheet(backup.getSheetByName('Sheet1')); } catch (err) {}
  return { url: backup.getUrl() };
}

function setupWeeklyBackup(payload) {
  payload = payload || {};
  const role = String(payload.role || '').trim().toLowerCase();
  if (role !== 'admin') throw new Error('صلاحية تفعيل النسخ الاحتياطي متاحة للإداري (admin) فقط');
  const props = PropertiesService.getScriptProperties();
  props.setProperty('weeklyBackupEnabled', 'true');
  // V69.1: إزالة أي محفّزات قديمة مكررة قبل الإنشاء حتى لا تحصل نسخ مزدوجة.
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'weeklyBackupTrigger_')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('weeklyBackupTrigger_').timeBased().everyWeeks(1).onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(2).create();
  const active = ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'weeklyBackupTrigger_').length;
  // V69.1: نسخة فورية فور التفعيل للتأكد من الصلاحيات وتوفير الرابط مباشرة.
  const backup = createBackupSpreadsheet_();
  props.setProperty('lastBackupAt', new Date().toISOString());
  props.setProperty('lastBackupUrl', backup.url);
  props.setProperty('lastBackupRun', 'manual-enable');
  return { status: 'success', message: 'تم تفعيل النسخ الاحتياطي الأسبوعي (كل يوم أحد الساعة 2 صباحًا) وإنشاء نسخة أولية.', url: backup.url, activeTriggers: active };
}

function weeklyBackupTrigger_() {
  try {
    const enabled = PropertiesService.getScriptProperties().getProperty('weeklyBackupEnabled');
    if (enabled !== 'true') return;
    const backup = createBackupSpreadsheet_();
    const props = PropertiesService.getScriptProperties();
    props.setProperty('lastBackupAt', new Date().toISOString());
    props.setProperty('lastBackupUrl', backup.url);
    props.setProperty('lastBackupRun', 'weekly-trigger');
  } catch (err) {
    console.error('weekly backup failed: ' + err.message);
  }
}

function backupNow(payload) {
  payload = payload || {};
  const role = String(payload.role || '').trim().toLowerCase();
  if (role !== 'admin') throw new Error('صلاحية إنشاء نسخة احتياطية متاحة للإداري (admin) فقط');
  const result = createBackupSpreadsheet_();
  const props = PropertiesService.getScriptProperties();
  props.setProperty('lastBackupAt', new Date().toISOString());
  props.setProperty('lastBackupUrl', result.url);
  props.setProperty('lastBackupRun', 'manual-now');
  return { status: 'success', message: 'تم إنشاء النسخة الاحتياطية.', url: result.url };
}

// ===============================================================
// V68: إدارة المستخدمين والصلاحيات — للإداري (admin) فقط.
// الأعمدة: A=id، B=name، C=username، D=password (hash)، E=systemRole،
// F=jobPosition (المنصب الوظيفي)، G=mgr (اسم المدير المباشر).
// لا تُكشف كلمات المرور أبداً — admin يضبطها فقط (تُخزَّن hash).
// ===============================================================

// قراءة صفوف الموظفين (المعرّف + اسم الدخول + الدور) لفحص «آخر إداري».
function employeesRows_() {
  const sheet = aSheet.getSheetByName('Employees');
  if (!sheet || sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 1, sheet.getLastRow(), 7).getValues();
}

function invalidateInitialDataCache_() {
  clearInitialDataCache_();
}

// =====================================================================
// صلاحيات الصفحات لكل موظف — V114
// - لا تُغيّر أدوار Employees أو صلاحياتها الوظيفية؛ تضيف طبقة وصول للصفحات.
// - عدم وجود سجل للموظف يعني استمرار سلوك الدور القديم دون تغيير.
// - admin دائماً يملك جميع الصفحات، ولا يمكن حجب صفحة الإدارة عنه.
// =====================================================================
const USER_PAGE_PERMISSION_SHEET_ = 'UserPagePermissions';
const USER_PAGE_PERMISSION_HEADERS_ = ['userId','username','allowedPagesJson','updatedAt','updatedBy'];
const APP_PERMISSION_ROUTES_ = [
  'reports','direct-sales','expenses','history','movement','attendance','dashboard','salary',
  'complaints','complaints-opinion','complaints-bean','complaints-site',
  'monthly-plan','orders','exec-report','ads','report-center','notifications'
];
const APP_PERMISSION_LABELS_ = {
  'reports':'إدخال التقارير', 'direct-sales':'تقرير البيع المباشر', 'expenses':'المصاريف', 'history':'سجل التعديلات',
  'movement':'سحب / مرتجع مواد', 'attendance':'الدوام', 'dashboard':'التحليلات',
  'salary':'السلف المالية', 'complaints':'الشكاوى والملاحظات',
  'complaints-opinion':'تبديل رأي', 'complaints-bean':'ملاحظات البن',
  'complaints-site':'ملاحظات السيتي', 'monthly-plan':'الخطة الشهرية',
  'orders':'الطلبيات',
  'exec-report':'التقارير التنفيذية', 'ads':'الإعلانات', 'report-center':'مركز التقارير التحليلية', 'notifications':'الإشعارات'
};
const PAGE_PERMISSION_CACHE_PREFIX_ = 'user_page_perm_v1_';

function pagePermissionSheet_(createIfMissing) {
  let sh = aSheet.getSheetByName(USER_PAGE_PERMISSION_SHEET_);
  if (!sh && createIfMissing) sh = aSheet.insertSheet(USER_PAGE_PERMISSION_SHEET_);
  if (!sh) return null;
  if (sh.getLastRow() === 0 || (sh.getLastRow() === 1 && sh.getLastColumn() === 1 && !String(sh.getRange(1,1).getDisplayValue() || '').trim())) {
    sh.clear();
    sh.getRange(1,1,1,USER_PAGE_PERMISSION_HEADERS_.length).setValues([USER_PAGE_PERMISSION_HEADERS_]);
    sh.setFrozenRows(1);
    return sh;
  }
  const lastCol = Math.max(1, sh.getLastColumn());
  const headers = sh.getRange(1,1,1,lastCol).getDisplayValues()[0].map(v => String(v || '').trim());
  USER_PAGE_PERMISSION_HEADERS_.forEach(h => {
    if (headers.indexOf(h) === -1) {
      const col = sh.getLastColumn() + 1;
      sh.getRange(1,col).setValue(h);
      headers.push(h);
    }
  });
  return sh;
}

// إنشاء ورقة الصلاحيات مرة واحدة وبشكل آمن عند دخول أول إداري أو فتح الصفحة.
function ensurePagePermissionSheet_() {
  const existing = aSheet.getSheetByName(USER_PAGE_PERMISSION_SHEET_);
  if (existing) return pagePermissionSheet_(true);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    return pagePermissionSheet_(true);
  } finally {
    lock.releaseLock();
  }
}

function pagePermissionHeaderMap_(sh) {
  const headers = sh.getRange(1,1,1,sh.getLastColumn()).getDisplayValues()[0].map(v => String(v || '').trim());
  const map = {};
  headers.forEach((h,i) => { if (h) map[h] = i; });
  return map;
}

function pagePermissionCacheKey_(userId) {
  const raw = String(userId || '').trim().toLowerCase();
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, raw, Utilities.Charset.UTF_8);
  return PAGE_PERMISSION_CACHE_PREFIX_ + digest.slice(0,12).map(b => ('0' + ((b + 256) % 256).toString(16)).slice(-2)).join('');
}

function defaultPagesForEmployee_(emp) {
  const role = String(emp && (emp.systemRole || emp.role) || '').trim().toLowerCase();
  const job = String(emp && (emp.jobPosition || '') || '').trim();
  if (role === 'admin') return APP_PERMISSION_ROUTES_.slice();
  if (role === 'manager') return APP_PERMISSION_ROUTES_.slice();
  if (role === 'auditor') return ['reports','expenses','history','movement','attendance','salary','complaints','complaints-opinion','complaints-bean','complaints-site','monthly-plan','orders'];
  if (role === 'user' && job === 'مروج') return ['attendance','salary'];
  if (role === 'user') return ['reports','expenses','history','movement','attendance','salary','complaints','complaints-opinion','complaints-bean','complaints-site','monthly-plan','orders'];
  return ['reports'];
}

function assignablePagesForEmployee_(emp) {
  const role = String(emp && (emp.systemRole || emp.role) || '').trim().toLowerCase();
  if (role === 'admin') return [];
  if (role === 'manager') return APP_PERMISSION_ROUTES_.slice();
  // صلاحيات المدير والإعلانات التنفيذية تبقى محكومة بالدور الأصلي كما في النظام.
  return APP_PERMISSION_ROUTES_.filter(route => ['dashboard','exec-report','ads','report-center'].indexOf(route) === -1);
}

function normalizeAssignedPages_(pages, emp) {
  // توافق خلفي: تُرجع قائمة الصفحات فقط (أي وصول قراءة أو تعديل).
  return Object.keys(normalizeAssignedPageAccess_(pages, emp));
}

// مستويات الوصول: read = قراءة فقط، edit = قراءة + تعديل.
// يقبل الشكل القديم أو الشكل الجديد:
// - ["reports","history"]  → كلها edit
// - { reports:"edit", history:"read" }
// - [{ page:"reports", access:"edit" }, ...]
function normalizeAccessLevel_(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'read' || v === 'view' || v === 'readonly' || v === 'r') return 'read';
  if (v === 'edit' || v === 'write' || v === 'full' || v === 'rw' || v === 'e') return 'edit';
  return '';
}

function parseRawPageAccess_(raw) {
  const out = Object.create(null);
  if (raw == null) return out;
  if (Array.isArray(raw)) {
    raw.forEach(item => {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const page = String(item.page || item.route || item.name || '').trim();
        const level = normalizeAccessLevel_(item.access || item.level || item.permission) || 'edit';
        if (page) out[page] = level;
      } else {
        const page = String(item || '').trim();
        if (page) out[page] = 'edit';
      }
    });
    return out;
  }
  if (typeof raw === 'object') {
    Object.keys(raw).forEach(page => {
      const key = String(page || '').trim();
      if (!key) return;
      const level = normalizeAccessLevel_(raw[page]) || (raw[page] ? 'edit' : '');
      if (level) out[key] = level;
    });
  }
  return out;
}

function normalizeAssignedPageAccess_(pagesOrMap, emp) {
  const allowed = new Set(assignablePagesForEmployee_(emp));
  const parsed = parseRawPageAccess_(pagesOrMap);
  const out = Object.create(null);
  Object.keys(parsed).forEach(page => {
    if (!allowed.has(page)) return;
    out[page] = parsed[page] === 'read' ? 'read' : 'edit';
  });
  return out;
}

function defaultPageAccessForEmployee_(emp) {
  const pages = defaultPagesForEmployee_(emp);
  const out = Object.create(null);
  pages.forEach(p => { out[p] = 'edit'; });
  return out;
}

function pageAccessConfigFromMap_(pageAccess, explicit, updatedAt) {
  const map = pageAccess && typeof pageAccess === 'object' ? pageAccess : Object.create(null);
  return {
    allowedPages: Object.keys(map),
    pageAccess: map,
    explicit: !!explicit,
    updatedAt: updatedAt || ''
  };
}

function pagePermissionsRevisionKey_() { return 'page_perm_global_rev_v1'; }

function getPagePermissionsRevision_() {
  try { return Number(cache.get(pagePermissionsRevisionKey_()) || 0) || 0; } catch (e) { return 0; }
}

function bumpPagePermissionsRevision_() {
  let rev = 0;
  try {
    rev = (Number(cache.get(pagePermissionsRevisionKey_()) || 0) || 0) + 1;
    cache.put(pagePermissionsRevisionKey_(), String(rev), 21600); // 6 ساعات
  } catch (e) { rev = Date.now(); }
  return rev;
}

function pageAccessFingerprint_(pageAccess, explicit) {
  const map = pageAccess && typeof pageAccess === 'object' ? pageAccess : {};
  const keys = Object.keys(map).sort();
  return (explicit ? '1|' : '0|') + keys.map(k => k + ':' + map[k]).join(',');
}

function clearUserPagePermissionCache_(empOrId) {
  const ids = [];
  if (empOrId && typeof empOrId === 'object') {
    ids.push(String(empOrId.id || '').trim());
    ids.push(String(empOrId.username || '').trim());
    ids.push(String(empOrId.id || empOrId.username || '').trim());
  } else {
    ids.push(String(empOrId || '').trim());
  }
  const seen = Object.create(null);
  ids.forEach(id => {
    if (!id || seen[id]) return;
    seen[id] = true;
    try { cache.remove(pagePermissionCacheKey_(id)); } catch (e) {}
    try { cache.remove(pagePermissionCacheKey_(String(id).toLowerCase())); } catch (e) {}
  });
  // رفع رقم المراجعة العالمي → العملاء يعلمون فوراً أن شيئاً تغيّر
  bumpPagePermissionsRevision_();
}

function readUserPagePermissionConfig_(emp, bypassCache) {
  const userId = String(emp && (emp.id || emp.username) || '').trim();
  const usernameLower = String(emp && emp.username || '').trim().toLowerCase();
  const role = String(emp && (emp.systemRole || emp.role) || '').trim().toLowerCase();
  if (role === 'admin') {
    const full = Object.create(null);
    APP_PERMISSION_ROUTES_.forEach(p => { full[p] = 'edit'; });
    return pageAccessConfigFromMap_(full, false, '');
  }
  const key = pagePermissionCacheKey_(userId);
  if (!bypassCache) {
    try {
      const cached = cache.get(key);
      if (cached) return JSON.parse(cached);
    } catch (e) {}
  }
  let record = null;
  let foundExplicitRow = false;
  const sh = pagePermissionSheet_(false);
  // مهم: نهاية النطاق = getLastRow() وليس getLastRow()-1 حتى لا يُستثنى آخر صف محفوظ
  if (sh && sh.getLastRow() > 1) {
    const hm = pagePermissionHeaderMap_(sh);
    const values = sh.getRange(2, 1, sh.getLastRow(), sh.getLastColumn()).getValues();
    const idCol = hm.userId, usernameCol = hm.username;
    for (let i=0; i<values.length; i++) {
      const row = values[i];
      const rowId = idCol != null ? String(row[idCol] || '').trim() : '';
      const rowUser = usernameCol != null ? String(row[usernameCol] || '').trim().toLowerCase() : '';
      const idMatch = rowId && (rowId === userId || rowId === String(emp && emp.id || '').trim() || rowId.toLowerCase() === usernameLower);
      const usernameMatch = rowUser && usernameLower && rowUser === usernameLower;
      if (idMatch || usernameMatch) {
        foundExplicitRow = true;
        let parsed = [];
        try { parsed = JSON.parse(String(row[hm.allowedPagesJson] || '[]')); } catch (e) { parsed = []; }
        // سجل صريح موجود في الورقة → لا نرجع أبداً إلى صلاحيات الدور الافتراضية
        const accessMap = normalizeAssignedPageAccess_(parsed, emp);
        record = pageAccessConfigFromMap_(accessMap, true, hm.updatedAt == null ? '' : String(row[hm.updatedAt] || ''));
        break;
      }
    }
  }
  // فقط عند غياب أي سجل مخصص نستخدم افتراضي الدور
  const result = foundExplicitRow && record
    ? record
    : pageAccessConfigFromMap_(defaultPageAccessForEmployee_(emp), false, '');
  // كاش أطول (90 ثانية): الإبطال يتم فوراً عند الحفظ عبر clearUserPagePermissionCache_
  try { cache.put(key, JSON.stringify(result), 90); } catch (e) {}
  return result;
}

function getMyPagePermissions_(emp, params) {
  params = params || {};
  const serverRev = getPagePermissionsRevision_();
  const clientRev = Number(params.permRev || params.rev || 0) || 0;
  const clientFp = String(params.fp || params.fingerprint || '').trim();

  // مسار سريع: لا قراءة شيت إذا رقم المراجعة + البصمة لم يتغيّرا
  if (clientRev > 0 && clientRev === serverRev && clientFp) {
    return {
      status: 'success',
      unchanged: true,
      permRev: serverRev,
      fingerprint: clientFp,
      fetchedAt: Date.now()
    };
  }

  // استخدم كاش المستخدم (يُمسَح فوراً عند حفظ الأدمن) — لا قراءة شيت في كل نبضة
  const config = readUserPagePermissionConfig_(emp, false);
  const pageAccess = config.pageAccess || {};
  const fingerprint = pageAccessFingerprint_(pageAccess, config.explicit);
  return {
    status: 'success',
    unchanged: false,
    allowedPages: config.allowedPages,
    pageAccess: pageAccess,
    explicit: config.explicit,
    permRev: serverRev,
    fingerprint: fingerprint,
    fetchedAt: Date.now(),
    role: String(emp.systemRole || '').toLowerCase(),
    jobPosition: String(emp.jobPosition || ''),
    username: String(emp.username || ''),
    id: String(emp.id || '')
  };
}

function requireAdminForPagePermissions_(emp) {
  if (String(emp && emp.systemRole || '').trim().toLowerCase() !== 'admin') throw new Error('إدارة صلاحيات الصفحات متاحة للإداري (admin) فقط.');
}

function getUserPagePermissionsAdmin_(emp) {
  requireAdminForPagePermissions_(emp);
  const sh = ensurePagePermissionSheet_();
  const usersResult = getUsersAdmin(emp);
  const records = Object.create(null);
  if (sh && sh.getLastRow() > 1) {
    const hm = pagePermissionHeaderMap_(sh);
    // نهاية النطاق = getLastRow() بالكامل (لا تُستثنَى آخر صف)
    const values = sh.getRange(2, 1, sh.getLastRow(), sh.getLastColumn()).getValues();
    values.forEach(row => {
      const id = hm.userId == null ? '' : String(row[hm.userId] || '').trim();
      const username = hm.username == null ? '' : String(row[hm.username] || '').trim().toLowerCase();
      let pages = [];
      try { pages = JSON.parse(String(row[hm.allowedPagesJson] || '[]')); } catch (e) {}
      if (id) records[id] = pages;
      if (username) records['u:' + username] = pages;
    });
  }
  const users = (usersResult.users || []).map(u => {
    const raw = Object.prototype.hasOwnProperty.call(records,u.id) ? records[u.id] : records['u:' + String(u.username || '').toLowerCase()];
    const explicit = raw !== undefined;
    const employee = { id:u.id, username:u.username, systemRole:u.systemRole, jobPosition:u.jobPosition };
    const pageAccess = explicit ? normalizeAssignedPageAccess_(raw, employee) : defaultPageAccessForEmployee_(employee);
    return Object.assign({}, u, {
      allowedPages: Object.keys(pageAccess),
      pageAccess: pageAccess,
      explicit,
      availablePages: assignablePagesForEmployee_(employee),
      isAdmin: u.systemRole === 'admin'
    });
  });
  return { status:'success', users, pageLabels:APP_PERMISSION_LABELS_, permissionSheetName:USER_PAGE_PERMISSION_SHEET_ };
}

function saveUserPagePermissions_(payload, emp) {
  requireAdminForPagePermissions_(emp);
  payload = payload || {};
  const targetId = String(payload.targetUserId || '').trim();
  if (!targetId) throw new Error('اختر الموظف أولاً.');
  const target = getEmployeeByIdOrUsername_(targetId);
  if (!target) throw new Error('الموظف المحدد غير موجود.');
  if (String(target.systemRole).toLowerCase() === 'admin') throw new Error('الحساب الإداري يملك جميع الصفحات ولا يمكن تقييده.');
  // يقبل pageAccess (خريطة) أو allowedPages (قائمة توافقية → كلها تعديل)
  const source = payload.pageAccess != null ? payload.pageAccess : payload.allowedPages;
  const pageAccess = normalizeAssignedPageAccess_(source, target);
  const allowedPages = Object.keys(pageAccess);
  if (!allowedPages.length) throw new Error('يجب السماح بصفحة واحدة على الأقل (قراءة أو تعديل).');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sh = pagePermissionSheet_(true);
    const hm = pagePermissionHeaderMap_(sh);
    const last = sh.getLastRow();
    let rowNum = -1;
    if (last > 1) {
      const values = sh.getRange(2, 1, last, sh.getLastColumn()).getValues();
      for (let i=0;i<values.length;i++) {
        const rowId = hm.userId != null ? String(values[i][hm.userId] || '').trim() : '';
        const rowUser = hm.username != null ? String(values[i][hm.username] || '').trim().toLowerCase() : '';
        const targetIdStr = String(target.id || target.username || '').trim();
        const targetUser = String(target.username || '').trim().toLowerCase();
        const idMatch = rowId && (rowId === targetIdStr || rowId === String(target.id || '').trim());
        const userMatch = rowUser && targetUser && rowUser === targetUser;
        if (idMatch || userMatch) { rowNum = i + 2; break; }
      }
    }
    if (rowNum < 0) rowNum = sh.getLastRow() + 1;
    const row = new Array(Math.max(sh.getLastColumn(), USER_PAGE_PERMISSION_HEADERS_.length)).fill('');
    row[hm.userId] = String(target.id || target.username);
    row[hm.username] = String(target.username || '');
    // نخزّن خريطة المستويات: { page: "read"|"edit" }
    row[hm.allowedPagesJson] = JSON.stringify(pageAccess);
    row[hm.updatedAt] = new Date();
    row[hm.updatedBy] = String(emp.username || emp.name || 'admin');
    sh.getRange(rowNum, 1, 1, row.length).setValues([row]);
    clearUserPagePermissionCache_(target);
    return { status:'success', message:'تم حفظ صلاحيات الموظف «' + (target.name || target.username) + '» فوراً.', allowedPages, pageAccess, explicit: true };
  } finally { lock.releaseLock(); }
}

function resetUserPagePermissions_(payload, emp) {
  requireAdminForPagePermissions_(emp);
  payload = payload || {};
  const target = getEmployeeByIdOrUsername_(String(payload.targetUserId || '').trim());
  if (!target) throw new Error('الموظف المحدد غير موجود.');
  if (String(target.systemRole).toLowerCase() === 'admin') throw new Error('الإداري يملك جميع الصفحات افتراضياً.');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sh = pagePermissionSheet_(false);
    if (sh && sh.getLastRow() > 1) {
      const hm = pagePermissionHeaderMap_(sh);
      const values = sh.getRange(2, 1, sh.getLastRow(), sh.getLastColumn()).getValues();
      for (let i=values.length-1;i>=0;i--) {
        const rowId = hm.userId != null ? String(values[i][hm.userId] || '').trim() : '';
        const rowUser = hm.username != null ? String(values[i][hm.username] || '').trim().toLowerCase() : '';
        const targetIdStr = String(target.id || target.username || '').trim();
        const targetUser = String(target.username || '').trim().toLowerCase();
        const idMatch = rowId && (rowId === targetIdStr || rowId === String(target.id || '').trim());
        const userMatch = rowUser && targetUser && rowUser === targetUser;
        if (idMatch || userMatch) sh.deleteRow(i+2);
      }
    }
    clearUserPagePermissionCache_(target);
    return { status:'success', message:'تمت إعادة الموظف إلى الصلاحيات الافتراضية حسب دوره فوراً.' };
  } finally { lock.releaseLock(); }
}

// =====================================================================
// إشعارات داخلية قابلة للقراءة/التعليم كمقروء — Notifications
// تُكتب بعد نجاح العملية الأساسية فقط؛ فشل الإشعار لا يلغي حفظ التقرير.
// =====================================================================
const APP_NOTIFICATIONS_SHEET_ = 'Notifications';
const APP_NOTIFICATION_HEADERS_ = ['notificationId','recipientId','recipientUsername','type','title','message','route','entityId','createdAt','readAt','isRead','createdById','createdByName'];

function ensureNotificationsSheet_() {
  let sh = aSheet.getSheetByName(APP_NOTIFICATIONS_SHEET_);
  if (!sh) sh = aSheet.insertSheet(APP_NOTIFICATIONS_SHEET_);
  if (sh.getLastRow() === 0) {
    sh.getRange(1,1,1,APP_NOTIFICATION_HEADERS_.length).setValues([APP_NOTIFICATION_HEADERS_]);
    sh.setFrozenRows(1);
    return sh;
  }
  const lastCol = Math.max(1, sh.getLastColumn());
  const headers = sh.getRange(1,1,1,lastCol).getDisplayValues()[0].map(v => String(v || '').trim());
  APP_NOTIFICATION_HEADERS_.forEach(h => {
    if (headers.indexOf(h) < 0) {
      const col = sh.getLastColumn() + 1;
      sh.getRange(1,col).setValue(h);
      headers.push(h);
    }
  });
  return sh;
}

function notificationHeaderMap_(sh) {
  const headers = sh.getRange(1,1,1,Math.max(1,sh.getLastColumn())).getDisplayValues()[0].map(v => String(v || '').trim());
  const map = {};
  headers.forEach((h,i) => { if (h) map[h] = i; });
  return map;
}

function notificationEmployeeRecipients_(actor) {
  const rows = getEmployeeAuthRows_();
  const result = [];
  const seen = new Set();
  const actorId = String(actor && actor.id || '').trim();
  const managerRef = String(actor && actor.mgr || '').trim().toLowerCase();
  rows.forEach(row => {
    const emp = {
      id: String(row[0] || row[2] || '').trim(),
      name: String(row[1] || row[2] || '').trim(),
      username: String(row[2] || '').trim(),
      systemRole: String(row[4] || '').trim().toLowerCase()
    };
    if (!emp.id || emp.id === actorId) return;
    const isAdmin = emp.systemRole === 'admin';
    const isManager = managerRef && (emp.name.toLowerCase() === managerRef || emp.username.toLowerCase() === managerRef || emp.id.toLowerCase() === managerRef);
    if (!isAdmin && !isManager) return;
    const key = emp.id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(emp);
  });
  return result;
}

function appendNotifications_(recipients, item, actor) {
  if (!Array.isArray(recipients) || !recipients.length) return 0;
  const sh = ensureNotificationsSheet_();
  const hm = notificationHeaderMap_(sh);
  const now = new Date();
  const rows = recipients.map(recipient => {
    const values = {
      notificationId: 'NTF-' + Utilities.getUuid(),
      recipientId: String(recipient.id || ''),
      recipientUsername: String(recipient.username || ''),
      type: String(item.type || 'info'),
      title: String(item.title || 'إشعار جديد'),
      message: String(item.message || ''),
      route: String(item.route || 'notifications'),
      entityId: String(item.entityId || ''),
      createdAt: now,
      readAt: '',
      isRead: false,
      createdById: String(actor && actor.id || ''),
      createdByName: String(actor && actor.name || '')
    };
    const row = new Array(sh.getLastColumn()).fill('');
    Object.keys(values).forEach(k => { if (hm[k] !== undefined) row[hm[k]] = values[k]; });
    return row;
  });
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(3000)) return 0;
  try {
    sh.getRange(sh.getLastRow()+1,1,rows.length,rows[0].length).setValues(rows);
    return rows.length;
  } finally { lock.releaseLock(); }
}

function createNotificationsAfterAction_(action, payload, emp, response) {
  const specs = {
    submitReport: { type:'report', title:'تقرير ميداني جديد', route:'history', message:'تم تسجيل تقرير ميداني جديد.' },
    submitAttendance: { type:'attendance', title:'تسجيل دوام جديد', route:'attendance', message:'تم تسجيل حركة دوام جديدة.' },
    submitExpenses: { type:'expense', title:'مصروف جديد', route:'expenses', message:'تم إرسال سجل مصاريف جديد للمراجعة.' },
    saveAd: { type:'advertising', title:'طلب تنفيذ إعلان جديد', route:'ads', message:'تم إنشاء طلب تنفيذ إعلان جديد.' },
    saveSalaryAdvance: { type:'salary', title:'طلب سلفة مالية جديد', route:'salary', message:'تم إرسال طلب سلفة مالية جديد.' }
  };
  if (action === 'saveUserPagePermissions' || action === 'resetUserPagePermissions') {
    const target = getEmployeeByIdOrUsername_(String(payload.targetUserId || '').trim());
    if (target) {
      appendNotifications_([target], {
        type:'permissions', title:'تم تحديث صلاحيات حسابك', route:'notifications',
        message: action === 'resetUserPagePermissions' ? 'أعاد مدير النظام صلاحيات حسابك إلى الإعدادات الافتراضية.' : 'قام مدير النظام بتحديث الصفحات المسموح لك الوصول إليها.'
      }, emp);
    }
    return;
  }
  const spec = specs[action];
  if (!spec) return;
  const recipients = notificationEmployeeRecipients_(emp);
  if (!recipients.length) return;
  const details = [];
  if (payload.date || payload.requestDate) details.push('التاريخ: ' + String(payload.date || payload.requestDate));
  if (payload.market || payload.centerName) details.push('الموقع: ' + String(payload.market || payload.centerName));
  if (payload.campaign) details.push('الحملة: ' + String(payload.campaign));
  const entityId = String(response.id || response.reportId || response.adId || response.advanceId || response.id || '');
  appendNotifications_(recipients, Object.assign({}, spec, {
    entityId: entityId,
    message: spec.message + (details.length ? ' ' + details.join(' — ') : '')
  }), emp);
}

function getNotifications_(emp, limit) {
  const sh = ensureNotificationsSheet_();
  if (sh.getLastRow() < 2) return { status:'success', notifications:[], unreadCount:0, permissionSheetName:APP_NOTIFICATIONS_SHEET_ };
  const hm = notificationHeaderMap_(sh);
  const values = sh.getRange(2,1,sh.getLastRow(),sh.getLastColumn()).getValues();
  const empId = String(emp && emp.id || '').trim();
  const username = String(emp && emp.username || '').trim().toLowerCase();
  const all = [];
  values.forEach(row => {
    const recipientId = String(row[hm.recipientId] || '').trim();
    const recipientUsername = String(row[hm.recipientUsername] || '').trim().toLowerCase();
    if (!(recipientId && recipientId === empId) && !(username && recipientUsername === username)) return;
    all.push({
      id: String(row[hm.notificationId] || ''),
      type: String(row[hm.type] || 'info'),
      title: String(row[hm.title] || 'إشعار'),
      message: String(row[hm.message] || ''),
      route: String(row[hm.route] || 'notifications'),
      entityId: String(row[hm.entityId] || ''),
      senderName: hm.createdByName !== undefined ? String(row[hm.createdByName] || '') : '',
      senderId: hm.createdById !== undefined ? String(row[hm.createdById] || '') : '',
      createdAt: row[hm.createdAt] instanceof Date ? row[hm.createdAt].toISOString() : String(row[hm.createdAt] || ''),
      readAt: row[hm.readAt] instanceof Date ? row[hm.readAt].toISOString() : String(row[hm.readAt] || ''),
      isRead: String(row[hm.isRead] || '').toLowerCase() === 'true' || row[hm.isRead] === true || String(row[hm.readAt] || '').trim() !== ''
    });
  });
  all.forEach(function(n){ n.read = !!n.isRead; });
  all.sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const unreadCount = all.filter(x => !x.isRead).length;
  const max = Math.max(1, Math.min(200, Number(limit) || 100));
  return { status:'success', notifications:all.slice(0,max), unreadCount, permissionSheetName:APP_NOTIFICATIONS_SHEET_ };
}

function markNotificationRead_(payload, emp) {
  const id = String(payload && payload.id || '').trim();
  if (!id) throw new Error('معرّف الإشعار غير صالح.');
  const sh = ensureNotificationsSheet_();
  if (sh.getLastRow() < 2) throw new Error('الإشعار غير موجود.');
  const hm = notificationHeaderMap_(sh);
  const rows = sh.getRange(2,1,sh.getLastRow(),sh.getLastColumn()).getValues();
  const empId = String(emp && emp.id || '').trim();
  const username = String(emp && emp.username || '').trim().toLowerCase();
  for (let i=0;i<rows.length;i++) {
    const row = rows[i];
    if (String(row[hm.notificationId] || '') !== id) continue;
    const owned = String(row[hm.recipientId] || '') === empId || String(row[hm.recipientUsername] || '').toLowerCase() === username;
    if (!owned) throw new Error('لا تملك صلاحية تعديل هذا الإشعار.');
    sh.getRange(i+2,hm.isRead+1).setValue(true);
    sh.getRange(i+2,hm.readAt+1).setValue(new Date());
    return { status:'success', id:id };
  }
  throw new Error('الإشعار غير موجود.');
}

function markAllNotificationsRead_(emp) {
  const sh = ensureNotificationsSheet_();
  if (sh.getLastRow() < 2) return { status:'success', updated:0 };
  const hm = notificationHeaderMap_(sh);
  const values = sh.getRange(2,1,sh.getLastRow(),sh.getLastColumn()).getValues();
  const empId = String(emp && emp.id || '').trim();
  const username = String(emp && emp.username || '').trim().toLowerCase();
  const now = new Date();
  let updated = 0;
  values.forEach((row,i) => {
    const owned = String(row[hm.recipientId] || '') === empId || String(row[hm.recipientUsername] || '').toLowerCase() === username;
    const read = row[hm.isRead] === true || String(row[hm.isRead] || '').toLowerCase() === 'true';
    if (owned && !read) {
      sh.getRange(i+2,hm.isRead+1).setValue(true);
      sh.getRange(i+2,hm.readAt+1).setValue(now);
      updated++;
    }
  });
  return { status:'success', updated:updated };
}

function pageRoutesForAction_(method, action) {
  const maps = {
    GET: {
      getMonthlyPlan:['monthly-plan'], getOrders:['orders'], getReports:['reports','history'], getReportsPage:['reports','history'],
      getPaymentMethods:['reports','salary','expenses'], getUserProductPrices:['reports'], getTeamOptions:['salary','reports','expenses','attendance','movement','monthly-plan','orders'],
      getReportById:['reports','history'], findProductByBarcode:['reports'], getCompetitorProducts:['reports'],
      getUserFestivalMovements:['movement'], getAttendance:['attendance'], getStatusOptions:['attendance'],
      getDashboardData:['dashboard'], getExecutiveReportData:['exec-report'], getMarketingReportData:['report-center'],
      getAdsCenterData:['ads'], getPromoterGoals:['dashboard'], getUsers:['users'], getUsersAdmin:['users'], getDirectSalesEmployees:['users'],
      getUserPagePermissionsAdmin:['page-permissions'], getNotifications:['notifications'], getExpensesOptions:['expenses'], getExpensesByDate:['expenses'],
      getExpensesList:['expenses'], getSalaryAdvances:['salary']
    },
    POST: {
      submitReport:['reports'], saveDirectSalesReport:['direct-sales'], saveMonthlyPlan:['monthly-plan'], saveOrder:['orders'], saveUserProductPrice:['reports'],
      addLocation:['reports'], updateProductPrice:['reports'], addFestivalMovement:['movement'],
      closeOutUserTallyToSales:['movement'], submitAttendance:['attendance'], approveAttendance:['attendance'],
      approveAllAttendance:['attendance'], editAttendance:['attendance'], archiveOldAttendance:['attendance'],
      approveReport:['history'], approveAllReports:['history'], deleteReport:['history'], archiveOldReports:['history'],
      approveMovement:['movement'], approveAllMovements:['movement'], editFestivalMovement:['movement'],
      savePromoterGoals:['dashboard'], submitExpenses:['expenses'], saveExpensesMeta:['expenses'],
      deleteExpensesSheet:['expenses'], approveExpenses:['expenses'], rejectExpenses:['expenses'],
      saveAdsCampaign:['ads'], saveAd:['ads'], archiveAdsRecord:['ads'],
      generateExecutiveGoogleSlides:['exec-report','report-center'], generateMarketingPptx:['report-center'],
      saveSalaryAdvance:['salary'], updateSalaryAdvance:['salary'], approveSalaryAdvance:['salary'], rejectSalaryAdvance:['salary'],
      saveUser:['users'], deleteUser:['users'], saveUserPagePermissions:['page-permissions'], resetUserPagePermissions:['page-permissions'],
      markNotificationRead:['notifications'], markAllNotificationsRead:['notifications']
    }
  };
  return (maps[String(method || '').toUpperCase()] || {})[String(action || '')] || null;
}

function assertPagePermissionForAction_(method, action, emp) {
  const routes = pageRoutesForAction_(method, action);
  if (!routes) return true;
  const role = String(emp && emp.systemRole || '').trim().toLowerCase();
  // حساب admin يتجاوز قائمة الصفحات دائماً، بما فيها شاشتا المستخدمين والصلاحيات.
  if (role === 'admin') return true;
  if (routes.indexOf('users') !== -1 || routes.indexOf('page-permissions') !== -1) {
    throw new Error('هذه الصفحة متاحة للإداري فقط.');
  }
  // تجاوز الكاش لعمليات الكتابة حتى تُسحب صلاحية التعديل فوراً بعد حفظ الأدمن
  const methodUpper = String(method || '').toUpperCase();
  const needsEdit = methodUpper === 'POST';
  const config = readUserPagePermissionConfig_(emp, needsEdit);
  const access = config.pageAccess || {};
  const hasAccess = routes.some(route => {
    const level = access[route] || (config.allowedPages.indexOf(route) !== -1 ? 'edit' : '');
    if (!level) return false;
    if (needsEdit) return level === 'edit';
    return level === 'read' || level === 'edit';
  });
  if (!hasAccess) {
    throw new Error(needsEdit
      ? 'ليس لديك صلاحية التعديل على هذه الصفحة (قراءة فقط). راجع مدير النظام.'
      : 'ليس لديك صلاحية الوصول إلى هذه الصفحة. راجع مدير النظام لتعديل صلاحياتك.');
  }
  return true;
}

function getUsersAdmin(requester) {
  requester = requester || {};
  if (String(requester.systemRole || '').trim().toLowerCase() !== 'admin') {
    throw new Error('صلاحية إدارة المستخدمين مخصصة للإداري (admin) فقط');
  }
  const sheet = aSheet.getSheetByName('Employees');
  if (!sheet || sheet.getLastRow() < 2) return { status: 'success', users: [] };
  const data = sheet.getRange(2, 1, sheet.getLastRow(), 7).getValues();
  return {
    status: 'success',
    users: data.map(row => ({
      id: String(row[0] ?? '').trim() || String(row[2] ?? '').trim(),
      name: String(row[1] ?? '').trim(),
      username: String(row[2] ?? '').trim(),
      systemRole: String(row[4] ?? '').trim().toLowerCase(),
      jobPosition: String(row[5] ?? '').trim(),
      mgr: String(row[6] ?? '').trim(),
      hasPassword: !!String(row[3] ?? '').trim()
    })).filter(u => u.name || u.username || u.id)
  };
}

// إنشاء مستخدم جديد أو تعديل مستخدم موجود (editUsername = اسم الدخول الأصلي).
function saveUser(payload) {
  payload = payload || {};
  const actorRole = String(payload.role || '').trim().toLowerCase();
  if (actorRole !== 'admin') throw new Error('صلاحية إدارة المستخدمين مخصصة للإداري (admin) فقط');
  const norm = s => String(s || '').trim().toLowerCase();
  const actorUsername = String(payload.actorUsername || '').trim().toLowerCase();
  const editUsername = String(payload.editUsername || '').trim().toLowerCase();
  const name = String(payload.name || '').trim();
  const username = String(payload.username || '').trim().toLowerCase();
  if (!name) throw new Error('اسم الموظف مطلوب');
  if (!username) throw new Error('اسم الدخول (username) مطلوب');
  if (!/^[a-zA-Z0-9._\-]{3,50}$/.test(username)) throw new Error('اسم الدخول يجب أن يكون 3-50 حرفاً إنجليزياً/رقمياً بدون مسافات');
  const systemRole = String(payload.systemRole || '').trim().toLowerCase();
  const allowedRoles = ['admin', 'manager', 'auditor', 'user'];
  if (allowedRoles.indexOf(systemRole) === -1) throw new Error('صلاحية غير معروفة — اختر من القائمة');
  const jobPosition = String(payload.jobPosition || '').trim();
  const mgr = String(payload.manager || '').trim();
  const newPassword = String(payload.password || '').trim();

  const rows = employeesRows_();
  let targetIndex = -1;
  if (editUsername) {
    for (let i = 0; i < rows.length; i++) {
      if (norm(rows[i][2]) === editUsername) { targetIndex = i; break; }
    }
    if (targetIndex === -1) throw new Error('الحساب المطلوب تعديله غير موجود');
  }

  // فحص تفرد اسم الدخول (مع استثناء الصف نفسه عند التعديل).
  for (let i = 0; i < rows.length; i++) {
    if (i === targetIndex) continue;
    if (norm(rows[i][2]) === username) throw new Error('اسم الدخول مستخدم من قبل — اختر اسماً آخر');
  }

  // حماية: آخر إداري لا يُحذف ولا يُسحب، والإداري لا يسحب صلاحيته عن نفسه.
  const countAdmins = rows.filter(r => norm(r[4]) === 'admin').length;
  const targetRow = targetIndex >= 0 ? rows[targetIndex] : null;
  if (targetRow !== null) {
    const isEditSelf = actorUsername !== '' && norm(targetRow[2]) === actorUsername;
    if (norm(targetRow[4]) === 'admin' && systemRole !== 'admin' && countAdmins <= 1) {
      throw new Error('لا يمكن إزالة آخر حساب إداري — أضف إدارياً آخر أولاً');
    }
    if (isEditSelf && systemRole !== 'admin') throw new Error('لا يمكنك سحب صلاحية الإداري عن حسابك');
  }

  // كلمة المرور: مطلوبة للمستخدم الجديد، اختيارية عند التعديل (فارغة = إبقاء الحالية).
  let newHash = null;
  if (targetIndex === -1) {
    if (!newPassword) throw new Error('كلمة المرور مطلوبة لإنشاء حساب جديد');
    if (newPassword.length < 4) throw new Error('كلمة المرور لا تقل عن 4 أحرف');
    newHash = hashPassword_(newPassword);
  } else if (newPassword) {
    if (newPassword.length < 4) throw new Error('كلمة المرور لا تقل عن 4 أحرف');
    newHash = hashPassword_(newPassword);
  }

  const sheet = aSheet.getSheetByName('Employees');
  if (targetIndex === -1) {
    const rowNum = sheet.getLastRow() + 1;
    const hash = newHash ? ('pwd$' + newHash.salt + '$' + newHash.hash) : '';
    // A=id(فارغ)، B=name، C=username، D=password(hash)، E=systemRole، F=jobPosition، G=mgr.
    sheet.getRange(rowNum, 1, 1, 7).setValues([['', name, username, hash, systemRole, jobPosition, mgr]]);
    invalidateInitialDataCache_();
    return { status: 'success', message: 'تم إنشاء الحساب «' + name + '» بنجاح.' };
  }
  const rowNum = targetIndex + 2;
  // V68: نكتب الأعمدة الصحيحة فقط، مع ترك عمود كلمة المرور (D) دون مسّ ما لم تُحدَّث:
  // B=name، C=username ثم E=systemRole، F=jobPosition، G=mgr (نكسر الاستمرارية لتجنّب الكتابة على D).
  sheet.getRange(rowNum, 2, 1, 2).setValues([[name, username]]);
  sheet.getRange(rowNum, 5, 1, 3).setValues([[systemRole, jobPosition, mgr]]);
  if (newHash) sheet.getRange(rowNum, 4).setValue('pwd$' + newHash.salt + '$' + newHash.hash);
  // أي تغيير في الدور أو المنصب يعيد تقييم الصلاحيات الافتراضية فوراً.
  try { cache.remove(pagePermissionCacheKey_(String(targetRow[0] || targetRow[2] || username))); } catch (e) {}
  invalidateInitialDataCache_();
  return { status: 'success', message: 'تم تحديث الحساب «' + name + '» بنجاح.' };
}

function removeUserPagePermissionRecord_(userId, username) {
  const sh = pagePermissionSheet_(false);
  const id = String(userId || username || '').trim();
  const user = String(username || '').trim().toLowerCase();
  if (sh && sh.getLastRow() > 1) {
    const hm = pagePermissionHeaderMap_(sh);
    const values = sh.getRange(2, 1, sh.getLastRow(), sh.getLastColumn()).getValues();
    for (let i=values.length-1;i>=0;i--) {
      const idMatch = hm.userId != null && String(values[i][hm.userId] || '').trim() === id;
      const usernameMatch = hm.username != null && String(values[i][hm.username] || '').trim().toLowerCase() === user;
      if (idMatch || usernameMatch) sh.deleteRow(i+2);
    }
  }
  clearUserPagePermissionCache_({ id: id, username: user });
}

function deleteUser(payload) {
  payload = payload || {};
  const actorRole = String(payload.role || '').trim().toLowerCase();
  if (actorRole !== 'admin') throw new Error('صلاحية إدارة المستخدمين مخصصة للإداري (admin) فقط');
  const norm = s => String(s || '').trim().toLowerCase();
  const actorUsername = String(payload.actorUsername || '').trim().toLowerCase();
  const editUsername = String(payload.editUsername || '').trim().toLowerCase();
  if (!editUsername) throw new Error('معرّف الحساب مطلوب');
  const rows = employeesRows_();
  let targetIndex = -1;
  for (let i = 0; i < rows.length; i++) {
    if (norm(rows[i][2]) === editUsername) { targetIndex = i; break; }
  }
  if (targetIndex === -1) throw new Error('الحساب غير موجود');
  if (actorUsername !== '' && norm(rows[targetIndex][2]) === actorUsername) throw new Error('لا يمكنك حذف حسابك بنفسك');
  const countAdmins = rows.filter(r => norm(r[4]) === 'admin').length;
  if (norm(rows[targetIndex][4]) === 'admin' && countAdmins <= 1) throw new Error('لا يمكن حذف آخر حساب إداري');
  const deletedEmployee = rows[targetIndex];
  aSheet.getSheetByName('Employees').deleteRow(targetIndex + 2);
  removeUserPagePermissionRecord_(String(deletedEmployee[0] || ''), String(deletedEmployee[2] || ''));
  invalidateInitialDataCache_();
  return { status: 'success', message: 'تم حذف الحساب.' };
}

// ===============================================================
// مصاريف — ورقة (Sheet tab) لكل موظف + محافظة + يوم
//   الورقة: مصاريف_{المحافظة}_{الموظف}_{YYYY-MM-DD}  وتحتوي المادة / البيان / الكمية / السعر
//   ورقة الفهرس : مصاريف_فهرس        صف لكل (تاريخ+محافظة+مدخِل)
//   ورقة الفئات : مصاريف_فئات        وتحتوي قائمة المادة (قابلة للتعديل)
//   التوافق: الأوراق القديمة بالصيغة مصاريف_YYYY-MM-DD ما زالت تُقرأ عند غياب الحقول الجديدة.
// ===============================================================
const EXPENSES_TAB_PREFIX = 'مصاريف_';
const EXPENSES_INDEX_SHEET_NAME = 'مصاريف_فهرس';
const EXPENSES_CATEGORIES_SHEET_NAME = 'مصاريف_فئات';
const EXPENSES_FORM_CODE = 'TM-PT-OL.00';
const EXPENSES_STATUS_DRAFT = 'مسودة';
const EXPENSES_STATUS_APPROVED = 'معتمدة';
const EXPENSES_STATUS_REJECTED = 'مرفوضة';
const EXPENSES_ROW_HEADERS = ['المادة', 'البيان', 'الكمية', 'السعر'];
const EXPENSES_INDEX_HEADERS = [
  'التاريخ', 'المحافظة', 'رقم النموذج', 'كود النموذج', 'عدد البنود', 'الإجمالي',
  'الحالة', 'أدخلها', 'آخر تعديل', 'آخر معدِّل', 'سبب الرفض', 'معتمد/رافض', 'currency'
];
const EXPENSES_DEFAULT_CATEGORIES = [
  'مستلزمات', 'غسيل سيارة', 'مصفاة', 'طعام', 'مواصلات', 'نقل', 'أخرى'
];

// يوحّد أي مدخل تاريخ إلى YYYY-MM-DD (يقبل Date أو نصاً أو رقم Sheets).
function expensesDateKey_(value) {
  if (Object.prototype.toString.call(value) === '[object Date]' && !isNaN(value.getTime())) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + d;
  }
  if (typeof value === 'number' && isFinite(value)) {
    if (value >= 20000 && value <= 100000) {
      const serialDate = new Date(Date.UTC(1899, 11, 30) + Math.round(value) * 86400000);
      if (!isNaN(serialDate.getTime())) return expensesDateKey_(serialDate);
    }
    if (value > 100000000000) {
      const parsed = new Date(value);
      if (!isNaN(parsed.getTime())) return expensesDateKey_(parsed);
    }
  }
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  let m = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return m[1] + '-' + String(m[2]).padStart(2, '0') + '-' + String(m[3]).padStart(2, '0');
  m = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
  if (m) return m[3] + '-' + String(m[2]).padStart(2, '0') + '-' + String(m[1]).padStart(2, '0');
  const parsed = new Date(raw);
  return isNaN(parsed.getTime()) ? '' : expensesDateKey_(parsed);
}

function expensesSanitizeTabPart_(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/[\\\/\?\*\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/_+/g, '-')
    .slice(0, 40);
}

/** هوية ورقة مصاريف: تاريخ + محافظة + مدخِل */
function expensesEntryKey_(dateKey, governorate, enteredBy) {
  return {
    dateKey: String(dateKey || '').trim(),
    governorate: String(governorate || '').trim(),
    enteredBy: String(enteredBy || '').trim()
  };
}

function expensesNamesEqual_(a, b) {
  return normalizeExpensesPersonName_(a) === normalizeExpensesPersonName_(b);
}

// اسم الورقة: مصاريف_{محافظة}_{موظف}_{YYYY-MM-DD}
// الصيغة القديمة مصاريف_YYYY-MM-DD تُستخدم فقط كاحتياطي للتوافق.
function expensesTabName_(dateKey, governorate, enteredBy) {
  const d = String(dateKey || '').trim();
  const g = expensesSanitizeTabPart_(governorate);
  const e = expensesSanitizeTabPart_(enteredBy);
  if (g && e && d) return EXPENSES_TAB_PREFIX + g + '_' + e + '_' + d;
  if (d) return EXPENSES_TAB_PREFIX + d;
  return EXPENSES_TAB_PREFIX + 'unknown';
}

function expensesParseTabName_(name) {
  const raw = String(name || '').trim();
  if (raw.indexOf(EXPENSES_TAB_PREFIX) !== 0) return null;
  const rest = raw.slice(EXPENSES_TAB_PREFIX.length);
  // جديد: ..._YYYY-MM-DD في النهاية
  const mNew = rest.match(/^(.*)_(\d{4}-\d{2}-\d{2})$/);
  if (mNew) {
    const before = mNew[1];
    const dateKey = mNew[2];
    // قبل التاريخ: محافظة_موظف (أول جزء محافظة، الباقي موظف — قد يحتوي مسافات كانت حُوّلت)
    const parts = before.split('_').filter(Boolean);
    if (parts.length >= 2) {
      return {
        dateKey: dateKey,
        governorate: parts[0],
        enteredBy: parts.slice(1).join(' '),
        legacy: false,
        tabName: raw
      };
    }
    if (parts.length === 1) {
      return { dateKey: dateKey, governorate: parts[0], enteredBy: '', legacy: false, tabName: raw };
    }
    return { dateKey: dateKey, governorate: '', enteredBy: '', legacy: true, tabName: raw };
  }
  // قديم: مصاريف_YYYY-MM-DD فقط
  if (/^\d{4}-\d{2}-\d{2}$/.test(rest)) {
    return { dateKey: rest, governorate: '', enteredBy: '', legacy: true, tabName: raw };
  }
  return null;
}

function expensesFormNumber_(dateKey) {
  const m = String(dateKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  return 'No.' + m[1].slice(2) + '-' + m[2] + '.00';
}

function ensureExpensesIndexSheet_() {
  let sheet = aSheet.getSheetByName(EXPENSES_INDEX_SHEET_NAME);
  if (!sheet) sheet = aSheet.insertSheet(EXPENSES_INDEX_SHEET_NAME);
  if (sheet.getLastRow() < 1 || sheet.getLastColumn() < 1) {
    sheet.getRange(1, 1, 1, EXPENSES_INDEX_HEADERS.length).setValues([EXPENSES_INDEX_HEADERS]);
    sheet.setFrozenRows(1);
    return sheet;
  }
  const lastCol = sheet.getLastColumn();
  const existingHeaders = sheet.getRange(1, 1, 1, lastCol).getValues()[0]
    .map(h => normalizeHeaderName(h));
  const existing = new Set(existingHeaders.filter(Boolean));
  EXPENSES_INDEX_HEADERS.forEach(header => {
    const normalized = normalizeHeaderName(header);
    if (!existing.has(normalized)) {
      const newCol = sheet.getLastColumn() + 1;
      sheet.getRange(1, newCol).setValue(header);
      existing.add(normalized);
    }
  });
  sheet.setFrozenRows(1);
  return sheet;
}

function ensureExpensesCategoriesSheet_() {
  let sheet = aSheet.getSheetByName(EXPENSES_CATEGORIES_SHEET_NAME);
  if (!sheet) {
    sheet = aSheet.insertSheet(EXPENSES_CATEGORIES_SHEET_NAME);
    sheet.getRange(1, 1).setValue('المادة');
    sheet.getRange(2, 1, EXPENSES_DEFAULT_CATEGORIES.length, 1).setValues(EXPENSES_DEFAULT_CATEGORIES.map(c => [c]));
    sheet.setFrozenRows(1);
    return sheet;
  }
  if (sheet.getLastRow() < 1) sheet.getRange(1, 1).setValue('المادة');
  if (sheet.getLastRow() < 2) {
    sheet.getRange(2, 1, EXPENSES_DEFAULT_CATEGORIES.length, 1).setValues(EXPENSES_DEFAULT_CATEGORIES.map(c => [c]));
  }
  return sheet;
}

function getExpensesCategories_() {
  const sheet = ensureExpensesCategoriesSheet_();
  const last = sheet.getLastRow();
  if (last < 2) return EXPENSES_DEFAULT_CATEGORIES.slice();
  const values = sheet.getRange(2, 1, last - 1, 1).getValues();
  const out = [];
  values.forEach(function (row) {
    const v = String(row[0] || '').trim();
    if (v) out.push(v);
  });
  return out.length ? out : EXPENSES_DEFAULT_CATEGORIES.slice();
}

/** إيجاد ورقة بالاسم الجديد، مع احتياطي للصيغة القديمة مصاريف_YYYY-MM-DD */
function getExpensesSheet_(dateKey, governorate, enteredBy, create) {
  const primary = expensesTabName_(dateKey, governorate, enteredBy);
  let sheet = aSheet.getSheetByName(primary);
  if (sheet) return sheet;

  // احتياطي قديم: تاريخ فقط — فقط إن لم يُطلب إنشاء جديد باسم مركّب
  const legacyName = EXPENSES_TAB_PREFIX + String(dateKey || '').trim();
  if (legacyName !== primary) {
    sheet = aSheet.getSheetByName(legacyName);
    if (sheet) return sheet;
  }

  if (!create) return null;
  sheet = aSheet.insertSheet(primary);
  sheet.getRange(1, 1, 1, EXPENSES_ROW_HEADERS.length).setValues([EXPENSES_ROW_HEADERS]);
  sheet.setFrozenRows(1);
  return sheet;
}

function readExpensesDayFromSheet_(sheet, dateKey) {
  if (!sheet) return null;
  const lastRow = sheet.getLastRow();
  const items = [];
  if (lastRow >= 2) {
    const colCount = Math.max(sheet.getLastColumn(), 3);
    const headers = sheet.getRange(1, 1, 1, colCount).getValues()[0].map(h => String(h || '').trim());
    const hasQtyCol = headers.indexOf('الكمية') !== -1;
    const rows = sheet.getRange(2, 1, lastRow - 1, hasQtyCol ? 4 : 3).getValues();
    rows.forEach((row, i) => {
      const category = String(row[0] || '').trim();
      const statement = String(row[1] || '').trim();
      const quantity = hasQtyCol ? (Number(row[2]) || 1) : 1;
      const price = Number(hasQtyCol ? row[3] : row[2]) || 0;
      if (!category && !statement && !price) return;
      items.push({ row: i + 2, category, statement, quantity, price });
    });
  }
  return {
    dateKey: dateKey,
    tabName: sheet.getName(),
    items: items,
    total: items.reduce((s, r) => s + (r.price * r.quantity), 0)
  };
}

function readExpensesDay_(dateKey, governorate, enteredBy) {
  const sheet = getExpensesSheet_(dateKey, governorate, enteredBy, false);
  return readExpensesDayFromSheet_(sheet, dateKey);
}

/** كل صفوف الفهرس كمصفوفة كائنات */
function listExpensesIndexRows_() {
  const index = aSheet.getSheetByName(EXPENSES_INDEX_SHEET_NAME);
  if (!index || index.getLastRow() < 2) return [];
  const headers = index.getRange(1, 1, 1, index.getLastColumn()).getValues()[0];
  const rows = index.getRange(2, 1, index.getLastRow(), headers.length).getValues();
  return rows.map(function (found, idx) {
    const meta = {};
    headers.forEach(function (h, i) {
      meta[normalizeHeaderName(h) || ('col' + (i + 1))] = found[i];
    });
    meta._row = idx + 2;
    meta.dateKey = expensesDateKey_(meta['التاريخ'] != null ? meta['التاريخ'] : found[0]);
    meta.governorate = String(meta['المحافظة'] || '').trim();
    meta.enteredBy = String(meta['أدخلها'] || '').trim();
    return meta;
  }).filter(function (m) { return !!m.dateKey; });
}

function expensesIndexRowMatches_(meta, dateKey, governorate, enteredBy) {
  if (!meta || meta.dateKey !== dateKey) return false;
  const g = String(governorate || '').trim();
  const e = String(enteredBy || '').trim();
  // تطابق صارم عند توفر الحقول
  if (g && String(meta.governorate || '').trim() && String(meta.governorate || '').trim() !== g) return false;
  if (e && meta.enteredBy && !expensesNamesEqual_(meta.enteredBy, e)) return false;
  // إذا طُلب موظف معيّن والفهرس فارغ من المدخِل (قديم) — لا نطابق إلا إذا لم يُطلب موظف أو تطابق لاحق عبر الورقة
  if (e && !meta.enteredBy && g && String(meta.governorate || '').trim() && String(meta.governorate || '').trim() !== g) return false;
  return true;
}

function readExpensesIndexRow_(dateKey, governorate, enteredBy) {
  const rows = listExpensesIndexRows_();
  // 1) تطابق كامل تاريخ+محافظة+مدخِل
  let found = rows.find(function (m) {
    return m.dateKey === dateKey
      && (!governorate || String(m.governorate || '').trim() === String(governorate || '').trim())
      && (!enteredBy || expensesNamesEqual_(m.enteredBy, enteredBy));
  });
  if (found) return found;
  // 2) توافق قديم: صف بتاريخ فقط بدون مدخِل
  if (enteredBy || governorate) {
    found = rows.find(function (m) {
      return m.dateKey === dateKey && !String(m.enteredBy || '').trim()
        && (!governorate || !String(m.governorate || '').trim() || String(m.governorate || '').trim() === String(governorate || '').trim());
    });
    if (found) return found;
  }
  // 3) آخر احتياطي: أي صف بنفس التاريخ (سلوك قديم)
  if (!enteredBy && !governorate) {
    found = rows.find(function (m) { return m.dateKey === dateKey; });
    if (found) return found;
  }
  return null;
}

function buildExpensesIndexRow_(headers, existingRow, payload) {
  const row = Array.isArray(existingRow) ? existingRow.slice() : Array(headers.length).fill('');
  while (row.length < headers.length) row.push('');
  const map = {};
  headers.forEach(function (header, index) {
    const key = normalizeHeaderName(header);
    if (key) map[key] = index;
  });
  Object.keys(payload || {}).forEach(function (key) {
    const col = map[normalizeHeaderName(key)];
    if (col !== undefined) row[col] = payload[key] === undefined || payload[key] === null ? '' : payload[key];
  });
  return row;
}

function writeExpensesIndex_(dateKey, governorate, enteredBy, patch) {
  const index = ensureExpensesIndexSheet_();
  const day = readExpensesDay_(dateKey, governorate, enteredBy);
  const nowIso = new Date().toISOString();
  const priorMeta = readExpensesIndexRow_(dateKey, governorate, enteredBy) || {};
  const payload = Object.assign({
    'التاريخ': dateKey,
    'المحافظة': String(governorate || priorMeta['المحافظة'] || '').trim(),
    'رقم النموذج': expensesFormNumber_(dateKey),
    'كود النموذج': EXPENSES_FORM_CODE,
    'عدد البنود': 0,
    'الإجمالي': 0,
    'الحالة': EXPENSES_STATUS_DRAFT,
    'أدخلها': String(enteredBy || priorMeta['أدخلها'] || '').trim(),
    'آخر تعديل': nowIso,
    'آخر معدِّل': '',
    'currency': String(priorMeta.currency || priorMeta['currency'] || 'USD')
  }, patch || {});
  if (day) {
    payload['عدد البنود'] = day.items.length;
    payload['الإجمالي'] = day.total;
  }

  const lastCol = index.getLastColumn();
  const headers = index.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h || '').trim(); });
  const allRows = index.getLastRow() >= 2
    ? index.getRange(2, 1, index.getLastRow(), lastCol).getValues()
    : [];

  // أعمدة مساعدة
  const hDate = headers.findIndex(function (h) { return normalizeHeaderName(h) === normalizeHeaderName('التاريخ'); });
  const hGov = headers.findIndex(function (h) { return normalizeHeaderName(h) === normalizeHeaderName('المحافظة'); });
  const hEnt = headers.findIndex(function (h) { return normalizeHeaderName(h) === normalizeHeaderName('أدخلها'); });

  let targetRow = 0;
  const wantGov = String(payload['المحافظة'] || '').trim();
  const wantEnt = String(payload['أدخلها'] || '').trim();
  for (let r = 0; r < allRows.length; r++) {
    const row = allRows[r];
    const rowDate = expensesDateKey_(hDate >= 0 ? row[hDate] : row[0]);
    if (rowDate !== dateKey) continue;
    const rowGov = hGov >= 0 ? String(row[hGov] || '').trim() : '';
    const rowEnt = hEnt >= 0 ? String(row[hEnt] || '').trim() : '';
    // تطابق مركّب
    if (wantEnt && rowEnt && expensesNamesEqual_(rowEnt, wantEnt)
        && (!wantGov || !rowGov || rowGov === wantGov)) {
      targetRow = r + 2;
      break;
    }
    // صف قديم بلا مدخِل لنفس التاريخ
    if (wantEnt && !rowEnt && (!wantGov || !rowGov || rowGov === wantGov)) {
      targetRow = r + 2;
      break;
    }
  }

  const existingRow = targetRow ? index.getRange(targetRow, 1, 1, lastCol).getValues()[0] : null;
  const rowValues = buildExpensesIndexRow_(headers, existingRow, payload);
  if (targetRow) index.getRange(targetRow, 1, 1, lastCol).setValues([rowValues]);
  else index.appendRow(rowValues);
}

function clearExpensesIndexRow_(dateKey, governorate, enteredBy) {
  const index = aSheet.getSheetByName(EXPENSES_INDEX_SHEET_NAME);
  if (!index || index.getLastRow() < 2) return;
  const meta = readExpensesIndexRow_(dateKey, governorate, enteredBy);
  if (meta && meta._row) {
    index.deleteRow(meta._row);
    return;
  }
  // احتياطي قديم
  const firstCol = index.getRange(1, 1, index.getLastRow(), 1).getValues();
  for (let r = 1; r < firstCol.length; r++) {
    if (expensesDateKey_(firstCol[r][0]) === dateKey) { index.deleteRow(r + 1); return; }
  }
}

function resolveExpensesActor_(payload, emp) {
  return String((emp && emp.name) || (payload && payload.userName) || '').trim();
}

function resolveExpensesOwner_(payload, emp) {
  // عند فتح/تعديل ورقة موظف آخر (مدير): payload.enteredBy
  const fromPayload = String((payload && payload.enteredBy) || '').trim();
  if (fromPayload) return fromPayload;
  return resolveExpensesActor_(payload, emp);
}

function submitExpenses(payload, emp) {
  payload = payload || {};
  const dateKey = expensesDateKey_(payload.date);
  if (!dateKey) throw new Error('التاريخ غير صالح.');
  const governorate = String(payload.governorate || '').trim();
  if (!governorate) throw new Error('يجب اختيار المحافظة.');

  const actorName = resolveExpensesActor_(payload, emp);
  const ownerName = resolveExpensesOwner_(payload, emp) || actorName;
  if (!ownerName) throw new Error('تعذّر تحديد اسم الموظف المدخِل.');

  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  const valid = rawItems
    .map(function (it) {
      return {
        category: String(it && it.category || '').trim(),
        statement: String(it && it.statement || '').trim(),
        quantity: Math.max(1, Number(it && it.quantity) || 1),
        price: Number(it && it.price)
      };
    })
    .filter(function (it) { return it.category && it.statement && isFinite(it.price) && it.price >= 0; });
  if (!valid.length) throw new Error('أضف بنداً واحداً على الأقل (المادة + البيان + السعر).');

  const previousMeta = readExpensesIndexRow_(dateKey, governorate, ownerName) || {};
  const prevStatus = String(previousMeta['الحالة'] || EXPENSES_STATUS_DRAFT);
  const prevEntered = String(previousMeta['أدخلها'] || '').trim();
  const role = String((emp && emp.systemRole) || payload.role || '').trim().toLowerCase();
  if (prevEntered && emp && !canManageExpensesEntry_(emp, prevEntered)) {
    throw new Error('ليست لديك صلاحية تعديل مصاريف هذا الموظف.');
  }
  // موظف عادي لا يكتب باسم شخص آخر
  if (role === 'user' && prevEntered && !expensesNamesEqual_(prevEntered, actorName)) {
    throw new Error('لا يمكنك تعديل مصاريف موظف آخر.');
  }
  if (role === 'user' && ownerName && !expensesNamesEqual_(ownerName, actorName)) {
    throw new Error('لا يمكنك إنشاء مصاريف باسم موظف آخر.');
  }
  if (prevStatus === EXPENSES_STATUS_APPROVED && role !== 'admin' && role !== 'manager') {
    throw new Error('لا يمكن تعديل ورقة معتمدة. اطلب من المدير إعادة فتحها.');
  }
  if (prevStatus === EXPENSES_STATUS_APPROVED && role === 'manager' && prevEntered && !canManageExpensesEntry_(emp, prevEntered)) {
    throw new Error('لا يمكن تعديل ورقة معتمدة خارج فريقك.');
  }

  const sheet = getExpensesSheet_(dateKey, governorate, ownerName, true);
  const currentHeaders = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 3)).getValues()[0].map(function (h) { return String(h || '').trim(); });
  if (currentHeaders.indexOf('الكمية') === -1) {
    sheet.insertColumnBefore(3);
    sheet.getRange(1, 1, 1, EXPENSES_ROW_HEADERS.length).setValues([EXPENSES_ROW_HEADERS]);
    const existingRows = sheet.getLastRow() - 1;
    if (existingRows > 0) {
      sheet.getRange(2, 3, existingRows, 1).setValues(Array(existingRows).fill([1]));
    }
  }

  const lastDataRow = sheet.getLastRow();
  if (lastDataRow >= 2) {
    sheet.getRange(2, 1, lastDataRow, EXPENSES_ROW_HEADERS.length).clearContent();
  }
  sheet.getRange(2, 1, valid.length, EXPENSES_ROW_HEADERS.length)
    .setValues(valid.map(function (it) { return [it.category, it.statement, it.quantity, it.price]; }));

  const previous = readExpensesIndexRow_(dateKey, governorate, ownerName) || {};
  const keepEntered = String(previous['أدخلها'] || '').trim() || ownerName;
  let nextStatus = normalizeExpensesStatus_(payload.status, previous['الحالة'], role || payload.role);
  if (String(previous['الحالة'] || '') === EXPENSES_STATUS_REJECTED && role !== 'admin') {
    nextStatus = EXPENSES_STATUS_DRAFT;
  }
  writeExpensesIndex_(dateKey, governorate, keepEntered, {
    'المحافظة': governorate,
    'الحالة': nextStatus,
    'أدخلها': keepEntered,
    'سبب الرفض': nextStatus === EXPENSES_STATUS_REJECTED ? String(previous['سبب الرفض'] || '') : '',
    'آخر تعديل': new Date().toISOString(),
    'آخر معدِّل': actorName
  });
  SpreadsheetApp.flush();

  const day = readExpensesDay_(dateKey, governorate, keepEntered);
  return {
    status: 'success',
    dateKey: dateKey,
    governorate: governorate,
    enteredBy: keepEntered,
    tabName: sheet.getName(),
    formNumber: expensesFormNumber_(dateKey),
    added: valid.length,
    total: day ? day.total : 0
  };
}

function normalizeExpensesStatus_(value, fallback, role) {
  const allowed = String(role || '').trim().toLowerCase();
  const canApprove = allowed === 'admin' || allowed === 'manager' || allowed === 'auditor';
  const fb = String(fallback == null ? '' : fallback).trim();
  const previous = fb === EXPENSES_STATUS_APPROVED ? EXPENSES_STATUS_APPROVED : EXPENSES_STATUS_DRAFT;
  if (!canApprove) return previous;
  const v = String(value == null ? '' : value).trim();
  return (v === EXPENSES_STATUS_APPROVED || v === EXPENSES_STATUS_DRAFT) ? v : previous;
}

function saveExpensesMeta(payload, emp) {
  payload = payload || {};
  const dateKey = expensesDateKey_(payload.date);
  if (!dateKey) throw new Error('التاريخ غير صالح.');
  const governorate = String(payload.governorate || '').trim();
  const actorName = resolveExpensesActor_(payload, emp);
  const ownerName = resolveExpensesOwner_(payload, emp) || actorName;
  if (!governorate) throw new Error('يجب اختيار المحافظة.');
  getExpensesSheet_(dateKey, governorate, ownerName, true);
  const previous = readExpensesIndexRow_(dateKey, governorate, ownerName) || {};
  if (previous['أدخلها'] && emp && !canManageExpensesEntry_(emp, previous['أدخلها'])) {
    throw new Error('ليست لديك صلاحية تعديل مصاريف هذا الموظف.');
  }
  writeExpensesIndex_(dateKey, governorate, ownerName, {
    'المحافظة': governorate || String(previous['المحافظة'] || ''),
    'أدخلها': String(previous['أدخلها'] || ownerName),
    'الحالة': normalizeExpensesStatus_(payload.status, previous['الحالة'], (emp && emp.systemRole) || payload.role),
    'آخر تعديل': new Date().toISOString(),
    'آخر معدِّل': actorName
  });
  SpreadsheetApp.flush();
  return { status: 'success', dateKey: dateKey, governorate: governorate, enteredBy: ownerName };
}

function normalizeExpensesPersonName_(name) {
  return String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function expensesTeamNameSet_(emp) {
  const names = new Set();
  if (!emp) return names;
  const myName = String(emp.name || '').trim();
  if (myName) names.add(normalizeExpensesPersonName_(myName));
  const role = String(emp.systemRole || '').trim().toLowerCase();
  if (role !== 'manager' && role !== 'admin') return names;
  try {
    const teamIds = getManagerTeamIds(String(emp.id || '').trim());
    const users = (typeof getUsersLite === 'function') ? getUsersLite() : [];
    users.forEach(function (u) {
      if (teamIds.indexOf(u.id) === -1) return;
      if (u.name) names.add(normalizeExpensesPersonName_(u.name));
      if (u.username) names.add(normalizeExpensesPersonName_(u.username));
    });
  } catch (e) {}
  try {
    if (typeof getEmployeeMgrMap === 'function' && typeof collectSubordinateNames === 'function' && myName) {
      collectSubordinateNames(myName, getEmployeeMgrMap()).forEach(function (n) {
        names.add(normalizeExpensesPersonName_(n));
      });
    }
  } catch (e2) {}
  return names;
}

function canManageExpensesEntry_(emp, enteredBy) {
  if (!emp) return false;
  const role = String(emp.systemRole || '').trim().toLowerCase();
  if (role === 'admin' || role === 'auditor') return true;
  const entered = normalizeExpensesPersonName_(enteredBy);
  const myName = normalizeExpensesPersonName_(emp.name);
  if (entered && entered === myName) return true;
  if (role === 'manager') {
    const team = expensesTeamNameSet_(emp);
    if (!entered) return true;
    return team.has(entered);
  }
  return false;
}

function assertCanAccessExpensesEntry_(emp, dateKey, governorate, enteredBy) {
  if (!emp) return;
  const role = String(emp.systemRole || '').trim().toLowerCase();
  if (role === 'admin' || role === 'auditor') return;
  const meta = readExpensesIndexRow_(dateKey, governorate, enteredBy) || {};
  const owner = String(meta['أدخلها'] || enteredBy || '').trim();
  const sheet = getExpensesSheet_(dateKey, governorate, owner || (emp && emp.name), false);
  if (!owner && !sheet) return;
  if (!canManageExpensesEntry_(emp, owner || emp.name)) {
    throw new Error('ليست لديك صلاحية على ورقة مصاريف هذا الموظف.');
  }
}

function getExpensesOptions() {
  return { status: 'success', categories: getExpensesCategories_(), formCode: EXPENSES_FORM_CODE, currency: getReportSettingsCurrency_() };
}

function getExpensesByDate(date, emp, extra) {
  extra = extra || {};
  const dateKey = expensesDateKey_(date);
  if (!dateKey) throw new Error('التاريخ غير صالح.');
  const governorate = String(extra.governorate || '').trim();
  // الموظف العادي: ورقته فقط. المدير قد يطلب enteredBy لموظف فريقه.
  let ownerName = String(extra.enteredBy || '').trim();
  const role = emp ? String(emp.systemRole || '').trim().toLowerCase() : '';
  if (!ownerName) {
    ownerName = emp ? String(emp.name || '').trim() : '';
  }
  if (emp && role === 'user') {
    ownerName = String(emp.name || '').trim();
  }
  if (emp) assertCanAccessExpensesEntry_(emp, dateKey, governorate, ownerName);

  // إن وُجدت محافظة في الطلب نستخدمها؛ وإلا نبحث عن أي ورقة لهذا الموظف بهذا التاريخ
  let meta = null;
  let day = null;
  if (governorate && ownerName) {
    meta = readExpensesIndexRow_(dateKey, governorate, ownerName) || {};
    day = readExpensesDay_(dateKey, governorate, ownerName);
  } else if (ownerName) {
    // ابحث في الفهرس عن أول ورقة لهذا الموظف في هذا التاريخ
    const rows = listExpensesIndexRows_().filter(function (m) {
      return m.dateKey === dateKey && expensesNamesEqual_(m.enteredBy, ownerName);
    });
    if (rows.length) {
      meta = rows[0];
      day = readExpensesDay_(dateKey, meta.governorate, meta.enteredBy);
    } else {
      // قديم: ورقة تاريخ فقط
      meta = readExpensesIndexRow_(dateKey, '', '') || {};
      day = readExpensesDay_(dateKey, '', ownerName) || readExpensesDay_(dateKey, '', '');
    }
  } else {
    meta = readExpensesIndexRow_(dateKey, '', '') || {};
    day = readExpensesDay_(dateKey, '', '');
  }

  meta = meta || {};
  const status = String(meta['الحالة'] || EXPENSES_STATUS_DRAFT);
  const enteredBy = String(meta['أدخلها'] || ownerName || '');
  const gov = String(meta['المحافظة'] || governorate || '');
  let editable = true;
  if (emp) {
    const r = String(emp.systemRole || '').toLowerCase();
    if (status === EXPENSES_STATUS_APPROVED && r !== 'admin' && r !== 'manager') editable = false;
    else if (status === EXPENSES_STATUS_APPROVED && r === 'manager' && !canManageExpensesEntry_(emp, enteredBy)) editable = false;
    else if (enteredBy && !canManageExpensesEntry_(emp, enteredBy) && day) editable = false;
  }
  return {
    status: 'success',
    dateKey: dateKey,
    exists: !!day,
    items: day ? day.items : [],
    total: day ? day.total : 0,
    canEdit: editable,
    tabName: day ? day.tabName : expensesTabName_(dateKey, gov, enteredBy),
    meta: {
      governorate: gov,
      formNumber: expensesFormNumber_(dateKey),
      formCode: EXPENSES_FORM_CODE,
      status: status,
      enteredBy: enteredBy,
      rejectionReason: String(meta['سبب الرفض'] || ''),
      decidedBy: String(meta['معتمد/رافض'] || ''),
      lastEditedBy: String(meta['آخر معدِّل'] || ''),
      lastEditedAt: meta['آخر تعديل'] instanceof Date ? meta['آخر تعديل'].toISOString() : String(meta['آخر تعديل'] || '')
    }
  };
}

function getExpensesList(emp) {
  const role = emp ? String(emp.systemRole || '').trim().toLowerCase() : '';
  // المصدر الأساسي: الفهرس (يدعم عدة صفوف لنفس التاريخ)
  let entries = listExpensesIndexRows_().map(function (meta) {
    const dateKey = meta.dateKey;
    const governorate = String(meta.governorate || meta['المحافظة'] || '').trim();
    const enteredBy = String(meta.enteredBy || meta['أدخلها'] || '').trim();
    const day = readExpensesDay_(dateKey, governorate, enteredBy) || { items: [], total: Number(meta['الإجمالي']) || 0 };
    return {
      dateKey: dateKey,
      tabName: (day && day.tabName) || expensesTabName_(dateKey, governorate, enteredBy),
      governorate: governorate,
      formNumber: expensesFormNumber_(dateKey),
      count: day.items ? day.items.length : (Number(meta['عدد البنود']) || 0),
      total: day.total != null ? day.total : (Number(meta['الإجمالي']) || 0),
      status: String(meta['الحالة'] || EXPENSES_STATUS_DRAFT),
      enteredBy: enteredBy,
      rejectionReason: String(meta['سبب الرفض'] || ''),
      decidedBy: String(meta['معتمد/رافض'] || '')
    };
  });

  // أوراق موجودة بدون صف فهرس (نادر) — أضفها
  try {
    aSheet.getSheets().forEach(function (s) {
      const parsed = expensesParseTabName_(s.getName());
      if (!parsed || !parsed.dateKey) return;
      if (parsed.tabName === EXPENSES_INDEX_SHEET_NAME || parsed.tabName === EXPENSES_CATEGORIES_SHEET_NAME) return;
      const exists = entries.some(function (e) {
        return e.dateKey === parsed.dateKey
          && (!parsed.enteredBy || expensesNamesEqual_(e.enteredBy, parsed.enteredBy))
          && (!parsed.governorate || e.governorate === parsed.governorate || !e.governorate);
      });
      if (exists) return;
      const day = readExpensesDayFromSheet_(s, parsed.dateKey) || { items: [], total: 0 };
      entries.push({
        dateKey: parsed.dateKey,
        tabName: s.getName(),
        governorate: parsed.governorate || '',
        formNumber: expensesFormNumber_(parsed.dateKey),
        count: day.items.length,
        total: day.total,
        status: EXPENSES_STATUS_DRAFT,
        enteredBy: parsed.enteredBy || '',
        rejectionReason: '',
        decidedBy: ''
      });
    });
  } catch (e) {}

  entries = entries.filter(function (d) {
    if (!emp) return true;
    if (role === 'admin' || role === 'auditor') return true;
    return canManageExpensesEntry_(emp, d.enteredBy || '');
  });
  entries.sort(function (a, b) {
    if (a.dateKey === b.dateKey) return String(b.enteredBy).localeCompare(String(a.enteredBy), 'ar');
    return a.dateKey < b.dateKey ? 1 : -1;
  });
  return { status: 'success', days: entries, formCode: EXPENSES_FORM_CODE, categories: getExpensesCategories_() };
}

function deleteExpensesSheet(payload, emp) {
  payload = payload || {};
  const role = String((emp && emp.systemRole) || payload.role || '').trim().toLowerCase();
  if (role !== 'admin') throw new Error('حذف ورقة المصاريف متاح للإداري (admin) فقط.');
  const dateKey = expensesDateKey_(payload.date);
  if (!dateKey) throw new Error('التاريخ غير صالح.');
  const governorate = String(payload.governorate || '').trim();
  const enteredBy = String(payload.enteredBy || '').trim();
  const sheet = getExpensesSheet_(dateKey, governorate, enteredBy, false);
  if (!sheet) throw new Error('لا توجد ورقة مصاريف مطابقة.');
  aSheet.deleteSheet(sheet);
  clearExpensesIndexRow_(dateKey, governorate, enteredBy);
  SpreadsheetApp.flush();
  return { status: 'success', dateKey: dateKey, governorate: governorate, enteredBy: enteredBy, message: 'تم حذف ورقة المصاريف.' };
}

function approveExpenses(payload, emp) {
  payload = payload || {};
  const role = String((emp && emp.systemRole) || payload.role || '').trim().toLowerCase();
  if (role !== 'admin' && role !== 'manager' && role !== 'auditor') {
    throw new Error('اعتماد ورقة المصاريف متاح للإداري والمدير والمدقق فقط.');
  }
  const dateKey = expensesDateKey_(payload.date);
  if (!dateKey) throw new Error('التاريخ غير صالح.');
  const governorate = String(payload.governorate || '').trim();
  const enteredBy = String(payload.enteredBy || '').trim();
  if (!getExpensesSheet_(dateKey, governorate, enteredBy, false)) throw new Error('لا توجد ورقة مصاريف مطابقة.');
  const meta = readExpensesIndexRow_(dateKey, governorate, enteredBy) || {};
  const owner = String(meta['أدخلها'] || enteredBy || '').trim();
  if (emp && !canManageExpensesEntry_(emp, owner)) {
    throw new Error('لا يمكنك اعتماد مصاريف خارج نطاق فريقك.');
  }
  const actor = String((emp && emp.name) || payload.userName || '').trim();
  writeExpensesIndex_(dateKey, governorate || meta['المحافظة'], owner, {
    'الحالة': EXPENSES_STATUS_APPROVED,
    'سبب الرفض': '',
    'معتمد/رافض': actor,
    'آخر تعديل': new Date().toISOString(),
    'آخر معدِّل': actor
  });
  SpreadsheetApp.flush();
  return { status: 'success', dateKey: dateKey, message: 'تم اعتماد ورقة المصاريف.' };
}

function rejectExpenses(payload, emp) {
  payload = payload || {};
  const role = String((emp && emp.systemRole) || payload.role || '').trim().toLowerCase();
  if (role !== 'admin' && role !== 'manager' && role !== 'auditor') {
    throw new Error('رفض ورقة المصاريف متاح للإداري والمدير والمدقق فقط.');
  }
  const dateKey = expensesDateKey_(payload.date);
  if (!dateKey) throw new Error('التاريخ غير صالح.');
  const governorate = String(payload.governorate || '').trim();
  const enteredBy = String(payload.enteredBy || '').trim();
  if (!getExpensesSheet_(dateKey, governorate, enteredBy, false)) throw new Error('لا توجد ورقة مصاريف مطابقة.');
  const reason = String(payload.reason || '').trim();
  if (!reason) throw new Error('يرجى كتابة سبب الرفض.');
  const meta = readExpensesIndexRow_(dateKey, governorate, enteredBy) || {};
  const owner = String(meta['أدخلها'] || enteredBy || '').trim();
  if (emp && !canManageExpensesEntry_(emp, owner)) {
    throw new Error('لا يمكنك رفض مصاريف خارج نطاق فريقك.');
  }
  const actor = String((emp && emp.name) || payload.userName || '').trim();
  writeExpensesIndex_(dateKey, governorate || meta['المحافظة'], owner, {
    'الحالة': EXPENSES_STATUS_REJECTED,
    'سبب الرفض': reason,
    'معتمد/رافض': actor,
    'آخر تعديل': new Date().toISOString(),
    'آخر معدِّل': actor
  });
  SpreadsheetApp.flush();
  return { status: 'success', dateKey: dateKey, message: 'تم رفض ورقة المصاريف.' };
}

// ===============================================================
// السلف المالية وسلف المواد
// ===============================================================

const SALARY_ADVANCES_SHEET_NAME = 'SalaryAdvances';
const SALARY_ADVANCES_HEADERS = ['date', 'employeeId', 'employeeName', 'type', 'amount', 'notes', 'createdById', 'createdByName', 'createdAt', 'installments', 'id', 'approvalStatus', 'approvedBy', 'approvedAt', 'rejectionReason', 'rejectionBy', 'lastEditedBy', 'lastEditedAt', 'clientRequestId'];

// أنواع السجل المسموح بها. 'loan' = قرض، وهو الوحيد الذي يحمل عدد دفعات.
const SALARY_ADVANCE_TYPES = ['advance', 'deduction', 'loan'];

// أقصى عدد دفعات للقرض. الحد مذكور في موضعين (هذا، وmax في حقل HTML) فجُمع هنا
// ونصون تطابقهما باختبار.
const SALARY_ADVANCE_MAX_INSTALLMENTS = 10;

/**
 * يقرأ صف العناوين ويحلّ ترتيب الأعمدة بالاسم بدل الاعتماد على مواضع ثابتة.
 * لولا هذا لقرأ أي عمود جديد (مثل installments) من خانة notes عند ورقة أُضيف
 * عمودها في منتصف القائمة لا في آخرها.
 */
function salaryAdvancesHeaderIndex_(sheet) {
  const lastCol = Math.max(1, sheet.getLastColumn());
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0]
    .map(v => String(v == null ? '' : v).trim());
  return (name, fallback) => {
    const i = headers.indexOf(name);
    return i === -1 ? fallback : i;
  };
}

function salaryAdvanceDateKey_(value) {
  if (value instanceof Date && !isNaN(value.getTime())) {
    return Utilities.formatDate(value, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return String(value == null ? '' : value).trim().slice(0, 10);
}

function ensureSalaryAdvancesSheet_() {
  let sheet = aSheet.getSheetByName(SALARY_ADVANCES_SHEET_NAME);
  if (!sheet) {
    sheet = aSheet.insertSheet(SALARY_ADVANCES_SHEET_NAME);
    sheet.getRange(1, 1, 1, SALARY_ADVANCES_HEADERS.length).setValues([SALARY_ADVANCES_HEADERS]);
    sheet.setFrozenRows(1);
    return sheet;
  }
  // ترقية للأوراق الموجودة مسبقاً: أضف العناوين الناقصة في آخر الصف.
  // بدون هذا يكتب appendRow قيمة تحت خانة بلا عنوان، فتنحرف كل الأعمدة بعد
  // السطر الأول — وتظهر الدفعات في خانة createdAt.
  const lastCol = Math.max(1, sheet.getLastColumn());
  const existing = sheet.getRange(1, 1, 1, lastCol).getValues()[0]
    .map(v => String(v == null ? '' : v).trim());
  const hasAnyHeader = existing.some(h => h !== '');
  if (!hasAnyHeader) {
    sheet.getRange(1, 1, 1, SALARY_ADVANCES_HEADERS.length).setValues([SALARY_ADVANCES_HEADERS]);
    sheet.setFrozenRows(1);
    return sheet;
  }
  const missing = SALARY_ADVANCES_HEADERS.filter(h => existing.indexOf(h) === -1);
  if (missing.length) {
    sheet.getRange(1, existing.length + 1, 1, missing.length).setValues([missing]);
  }
  return sheet;
}

function getEmployeeNameById_(employeeId) {
  const emp = getEmployeeByIdOrUsername_(employeeId);
  return emp ? emp.name : '';
}

function saveSalaryAdvance(payload, requester) {
  payload = payload || {};
  const req = requester || {};
  const requesterId = String(req.id || '').trim();
  const requesterRole = String(req.systemRole || '').trim().toLowerCase();
  if (!requesterId) throw new Error('تعذر التحقق من هوية المستخدم');

  const requestedId = String(payload.employeeId || '').trim();
  const employeeId = (requesterRole === 'admin' || requesterRole === 'manager') ? requestedId : requesterId;
  if (!employeeId) throw new Error('معرّف الموظف مطلوب');
  if (requesterRole !== 'admin' && requesterRole !== 'manager' && requestedId && requestedId !== requesterId) {
    throw new Error('لا يمكنك تسجيل سلفة باسم موظف آخر');
  }
  if (requesterRole === 'manager' && employeeId !== requesterId) {
    const teamIds = (getManagerTeamIds(requesterId) || []).map(String);
    if (!teamIds.includes(employeeId)) throw new Error('هذا الموظف لا يتبعك');
  }

  const amount = Number(payload.amount);
  const type = String(payload.type || 'advance').trim();
  const notes = String(payload.notes || '').trim();
  const date = String(payload.date || '').trim();
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('المبلغ يجب أن يكون رقماً أكبر من صفر');
  if (SALARY_ADVANCE_TYPES.indexOf(type) === -1) throw new Error('النوع يجب أن يكون advance أو deduction أو loan');
  if (type !== 'advance' && requesterRole !== 'admin' && requesterRole !== 'manager') {
    throw new Error('القرض والخصم متاحان للمدير أو الإداري فقط');
  }
  if (!date) throw new Error('التاريخ مطلوب');

  let installments = 0;
  const rawInstallments = payload.installments;
  if (type === 'loan' && rawInstallments !== undefined && rawInstallments !== null && String(rawInstallments).trim() !== '') {
    installments = Number(rawInstallments);
    if (!Number.isInteger(installments) || installments < 1 || installments > SALARY_ADVANCE_MAX_INSTALLMENTS) {
      throw new Error('عدد الدفعات يجب أن يكون عدداً صحيحاً بين 1 و ' + SALARY_ADVANCE_MAX_INSTALLMENTS);
    }
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheet = ensureSalaryAdvancesSheet_();
    const col = salaryAdvancesHeaderIndex_(sheet);
    const clientReqId = String(payload.clientRequestId || payload.requestId || '').trim();
    const idemKey = clientReqId ? ('salAdv:' + requesterId + ':' + clientReqId) : '';
    const scriptCache = CacheService.getScriptCache();
    if (idemKey) {
      try {
        if (scriptCache.get(idemKey)) {
          return { status: 'success', message: 'تم حفظ السلفة بنجاح.', duplicate: true };
        }
      } catch (e) { /* إذا تعذر الكاش نكمل مع حماية القفل */ }
    }
    const hdrRow = sheet.getRange(1, 1, 1, Math.max(1, sheet.getLastColumn())).getValues()[0].map(h => String(h || '').trim());
    const reqColIdx = hdrRow.indexOf('clientRequestId');
    if (clientReqId && sheet.getLastRow() > 1 && reqColIdx >= 0) {
      const existingReqRows = sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues();
      const idColIdx = col('id', 10);
      for (let i = 0; i < existingReqRows.length; i++) {
        if (String(existingReqRows[i][reqColIdx] || '').trim() === clientReqId) {
          const existingId = String(existingReqRows[i][idColIdx] || '').trim();
          return { status: 'success', message: 'تم حفظ السلفة مسبقاً.', duplicate: true, id: existingId };
        }
      }
    }

    const width = Math.max(sheet.getLastColumn(), SALARY_ADVANCES_HEADERS.length);
    const row = new Array(width).fill('');
    const now = new Date().toISOString();
    row[col('date', 0)] = date;
    row[col('employeeId', 1)] = employeeId;
    row[col('employeeName', 2)] = getEmployeeNameById_(employeeId);
    row[col('type', 3)] = type;
    row[col('amount', 4)] = amount;
    row[col('notes', 5)] = notes;
    row[col('createdById', 6)] = requesterId;
    row[col('createdByName', 7)] = String(req.name || '');
    row[col('createdAt', 8)] = now;
    row[col('installments', 9)] = installments;
    const advanceId = 'SA-' + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
    row[col('id', 10)] = advanceId;
    const initialApproval = (requesterRole === 'admin' || requesterRole === 'manager') ? 'approved' : 'pending';
    row[col('approvalStatus', 11)] = initialApproval;
    if (initialApproval === 'approved') {
      row[col('approvedBy', 12)] = String(req.name || '');
      row[col('approvedAt', 13)] = now;
    }
    row[col('lastEditedBy', 16)] = String(req.name || '');
    row[col('lastEditedAt', 17)] = now;
    row[col('clientRequestId', 18)] = clientReqId;

    sheet.appendRow(row);
    // يُكتب مفتاح منع التكرار بعد نجاح appendRow، حتى لا يُمنع المستخدم من
    // إعادة المحاولة إذا فشلت الكتابة الفعلية إلى الشيت.
    if (idemKey) {
      try { scriptCache.put(idemKey, advanceId, 21600); } catch (e) {}
    }
    SpreadsheetApp.flush();
    return { status: 'success', message: 'تم حفظ السلفة بنجاح.', id: advanceId };
  } finally {
    lock.releaseLock();
  }
}

/** تعديل سجل السلفة: قفل متزامن + إعادة قراءة السجل + كتابة الصف دفعة واحدة. */
function updateSalaryAdvance(payload, requester) {
  payload = payload || {};
  const req = requester || {};
  const requesterId = String(req.id || '').trim();
  const requesterRole = String(req.systemRole || '').trim().toLowerCase();
  if (!requesterId) throw new Error('تعذر التحقق من هوية المستخدم');

  const advanceId = String(payload.id || '').trim();
  if (!advanceId) throw new Error('معرّف السلفة مطلوب للتعديل.');

  const amount = Number(payload.amount);
  const type = String(payload.type || 'advance').trim();
  const notes = String(payload.notes || '').trim();
  const date = String(payload.date || '').trim();
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('المبلغ يجب أن يكون رقماً أكبر من صفر');
  if (SALARY_ADVANCE_TYPES.indexOf(type) === -1) throw new Error('النوع يجب أن يكون advance أو deduction أو loan');
  if (type !== 'advance' && requesterRole !== 'admin' && requesterRole !== 'manager') {
    throw new Error('القرض والخصم متاحان للمدير أو الإداري فقط');
  }
  if (!date) throw new Error('التاريخ مطلوب');

  let installments = 0;
  const rawInstallments = payload.installments;
  if (type === 'loan' && rawInstallments !== undefined && rawInstallments !== null && String(rawInstallments).trim() !== '') {
    installments = Number(rawInstallments);
    if (!Number.isInteger(installments) || installments < 1 || installments > SALARY_ADVANCE_MAX_INSTALLMENTS) {
      throw new Error('عدد الدفعات يجب أن يكون عدداً صحيحاً بين 1 و ' + SALARY_ADVANCE_MAX_INSTALLMENTS);
    }
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheet = ensureSalaryAdvancesSheet_();
    const col = salaryAdvancesHeaderIndex_(sheet);
    // لا نعتمد على رقم الصف القادم من المتصفح وحده؛ قد يتغير بعد إضافة/فرز صفوف.
    const rowIndex = findSalaryAdvanceRow_(sheet, advanceId, Number(payload.rowIndex) || 0);
    if (rowIndex < 2) throw new Error('لم يتم العثور على سجل السلفة. حدّث الصفحة وحاول مجدداً.');

    const width = Math.max(sheet.getLastColumn(), SALARY_ADVANCES_HEADERS.length);
    const currentRow = sheet.getRange(rowIndex, 1, 1, width).getValues()[0];
    const valueAt = (name, fallback) => currentRow[col(name, fallback)];
    const employeeIdExisting = String(valueAt('employeeId', 1) || '').trim();
    // السجلات القديمة التي لا تحتوي حالة تُعامل كمعتمدة، مثل getSalaryAdvances.
    const statusExisting = String(valueAt('approvalStatus', 11) || 'approved').trim().toLowerCase();

    if (requesterRole === 'admin') {
      // الإداري يستطيع تعديل جميع السجلات.
    } else if (requesterRole === 'manager') {
      const teamSet = new Set((getManagerTeamIds(requesterId) || []).map(id => String(id).trim()).filter(Boolean));
      teamSet.add(requesterId);
      if (!teamSet.has(employeeIdExisting)) throw new Error('لا يمكنك تعديل سلفة خارج فريقك.');
    } else {
      if (employeeIdExisting !== requesterId) throw new Error('لا يمكنك تعديل سلفة موظف آخر.');
      if (statusExisting === 'approved') throw new Error('لا يمكن تعديل سلفة معتمدة. اطلب من المدير.');
    }

    let employeeId = employeeIdExisting;
    const requestedId = String(payload.employeeId || '').trim();
    if (requestedId && (requesterRole === 'admin' || requesterRole === 'manager')) {
      if (requesterRole === 'manager' && requestedId !== requesterId) {
        const teamIds = (getManagerTeamIds(requesterId) || []).map(String);
        if (!teamIds.includes(requestedId)) throw new Error('هذا الموظف لا يتبعك');
      }
      employeeId = requestedId;
    }

    currentRow[col('date', 0)] = date;
    currentRow[col('employeeId', 1)] = employeeId;
    currentRow[col('employeeName', 2)] = getEmployeeNameById_(employeeId) || String(valueAt('employeeName', 2) || '');
    currentRow[col('type', 3)] = type;
    currentRow[col('amount', 4)] = amount;
    currentRow[col('notes', 5)] = notes;
    currentRow[col('installments', 9)] = type === 'loan' ? installments : 0;

    if (requesterRole === 'user' && statusExisting === 'rejected') {
      currentRow[col('approvalStatus', 11)] = 'pending';
      currentRow[col('rejectionReason', 14)] = '';
      currentRow[col('rejectionBy', 15)] = '';
    }
    const now = new Date().toISOString();
    currentRow[col('lastEditedBy', 16)] = String(req.name || '');
    currentRow[col('lastEditedAt', 17)] = now;

    // كتابة واحدة للصف كله تمنع بقاء بعض الحقول قديمة إذا تعثرت عدة setValue متتالية.
    sheet.getRange(rowIndex, 1, 1, width).setValues([currentRow]);
    SpreadsheetApp.flush();

    // قراءة تحقق بعد الكتابة قبل إرجاع نجاح للواجهة.
    const saved = sheet.getRange(rowIndex, 1, 1, width).getValues()[0];
    if (String(saved[col('id', 10)] || '').trim() !== advanceId ||
        Number(saved[col('amount', 4)]) !== amount ||
        salaryAdvanceDateKey_(saved[col('date', 0)]) !== date) {
      throw new Error('لم يتم تأكيد حفظ التعديل في Google Sheets. أعد المحاولة بعد تحديث الصفحة.');
    }

    return { status: 'success', message: 'تم تعديل السلفة بنجاح.', id: advanceId, lastEditedBy: String(req.name || '') };
  } finally {
    lock.releaseLock();
  }
}

function getSalaryAdvances(requester) {
  const sheet = ensureSalaryAdvancesSheet_();
  if (sheet.getLastRow() < 2) return { status: 'success', advances: [] };
  const col = salaryAdvancesHeaderIndex_(sheet);
  const width = Math.max(1, sheet.getLastColumn());
  const dataRowCount = Math.max(0, sheet.getLastRow() - 1);
  if (!dataRowCount) return { status: 'success', advances: [] };
  const data = sheet.getRange(2, 1, dataRowCount, width).getValues();
  const at = (row, name, fallback) => {
    const v = row[col(name, fallback)];
    return v === undefined ? '' : v;
  };
  let advances = data.map(function (row, idx) {
    var status = String(at(row, 'approvalStatus', 11) || '').trim().toLowerCase();
    if (!status) status = 'approved'; // سجلات قديمة بلا حالة تُعتبر معتمدة
    return {
      rowIndex: idx + 2,
      id: String(at(row, 'id', 10) || ''),
      date: salaryAdvanceDateKey_(at(row, 'date', 0)),
      employeeId: String(at(row, 'employeeId', 1) || ''),
      employeeName: String(at(row, 'employeeName', 2) || ''),
      type: String(at(row, 'type', 3) || ''),
      amount: Number(at(row, 'amount', 4)) || 0,
      notes: String(at(row, 'notes', 5) || ''),
      createdByName: String(at(row, 'createdByName', 7) || ''),
      createdAt: String(at(row, 'createdAt', 8) || ''),
      installments: Number(at(row, 'installments', 9)) || 0,
      approvalStatus: status,
      approvedBy: String(at(row, 'approvedBy', 12) || ''),
      approvedAt: String(at(row, 'approvedAt', 13) || ''),
      rejectionReason: String(at(row, 'rejectionReason', 14) || ''),
      rejectionBy: String(at(row, 'rejectionBy', 15) || ''),
      lastEditedBy: String(at(row, 'lastEditedBy', 16) || ''),
      lastEditedAt: String(at(row, 'lastEditedAt', 17) || '')
    };
  }).filter(function (a) {
    return a.employeeId || a.amount || a.date;
  });
  advances = advances.reverse();
  const req = requester || {};
  const role = String(req.systemRole || '').trim().toLowerCase();
  const requesterId = String(req.id || '').trim();
  if (role === 'admin') {
    return { status: 'success', advances };
  }
  if (role === 'manager') {
    const teamIds = getManagerTeamIds(requesterId) || [];
    const teamSet = new Set(teamIds.map(id => String(id).trim()).filter(Boolean));
    teamSet.add(requesterId);
    advances = advances.filter(a => teamSet.has(String(a.employeeId).trim()));
  } else {
    advances = advances.filter(a => String(a.employeeId).trim() === requesterId);
  }
  return { status: 'success', advances, currency: getReportSettingsCurrency_() };
}

function findSalaryAdvanceRow_(sheet, advanceId, rowIndexHint) {
  const col = salaryAdvancesHeaderIndex_(sheet);
  const idCol = col('id', 10);
  const last = sheet.getLastRow();
  if (last < 2) return -1;
  if (rowIndexHint && rowIndexHint >= 2 && rowIndexHint <= last) {
    const idAtHint = String(sheet.getRange(rowIndexHint, idCol + 1).getValue() || '').trim();
    if (idAtHint && idAtHint === String(advanceId || '').trim()) return rowIndexHint;
  }
  if (!advanceId) return -1;
  const ids = sheet.getRange(2, idCol + 1, last, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0] || '').trim() === String(advanceId).trim()) return i + 2;
  }
  return -1;
}

function assertCanDecideSalaryAdvance_(requester, employeeId) {
  const req = requester || {};
  const role = String(req.systemRole || '').trim().toLowerCase();
  const requesterId = String(req.id || '').trim();
  if (role === 'admin' || role === 'auditor') return;
  if (role !== 'manager') throw new Error('الاعتماد والرفض متاحان للمدير أو الإداري فقط.');
  const teamIds = getManagerTeamIds(requesterId) || [];
  const teamSet = new Set(teamIds.map(id => String(id).trim()).filter(Boolean));
  teamSet.add(requesterId);
  if (!teamSet.has(String(employeeId || '').trim())) {
    throw new Error('لا يمكنك اعتماد/رفض سلفة خارج فريقك.');
  }
}

function approveSalaryAdvance(payload, requester) {
  payload = payload || {};
  const advanceId = String(payload.id || '').trim();
  if (!advanceId) throw new Error('معرّف السلفة مطلوب.');
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheet = ensureSalaryAdvancesSheet_();
    const col = salaryAdvancesHeaderIndex_(sheet);
    const rowIndex = findSalaryAdvanceRow_(sheet, advanceId, Number(payload.rowIndex) || 0);
    if (rowIndex < 2) throw new Error('لم يتم العثور على سجل السلفة.');
    const width = Math.max(sheet.getLastColumn(), SALARY_ADVANCES_HEADERS.length);
    const row = sheet.getRange(rowIndex, 1, 1, width).getValues()[0];
    const employeeId = String(row[col('employeeId', 1)] || '').trim();
    assertCanDecideSalaryAdvance_(requester, employeeId);
    const by = String((requester && requester.name) || payload.approvedBy || '').trim();
    const now = new Date().toISOString();
    row[col('approvalStatus', 11)] = 'approved';
    row[col('approvedBy', 12)] = by;
    row[col('approvedAt', 13)] = now;
    row[col('rejectionReason', 14)] = '';
    row[col('rejectionBy', 15)] = '';
    row[col('lastEditedBy', 16)] = by;
    row[col('lastEditedAt', 17)] = now;
    sheet.getRange(rowIndex, 1, 1, width).setValues([row]);
    SpreadsheetApp.flush();
    return { status: 'success', message: 'تم اعتماد السلفة.', id: advanceId };
  } finally {
    lock.releaseLock();
  }
}

function rejectSalaryAdvance(payload, requester) {
  payload = payload || {};
  const reason = String(payload.reason || '').trim();
  if (!reason) throw new Error('يرجى كتابة سبب الرفض.');
  const advanceId = String(payload.id || '').trim();
  if (!advanceId) throw new Error('معرّف السلفة مطلوب.');
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheet = ensureSalaryAdvancesSheet_();
    const col = salaryAdvancesHeaderIndex_(sheet);
    const rowIndex = findSalaryAdvanceRow_(sheet, advanceId, Number(payload.rowIndex) || 0);
    if (rowIndex < 2) throw new Error('لم يتم العثور على سجل السلفة.');
    const width = Math.max(sheet.getLastColumn(), SALARY_ADVANCES_HEADERS.length);
    const row = sheet.getRange(rowIndex, 1, 1, width).getValues()[0];
    const employeeId = String(row[col('employeeId', 1)] || '').trim();
    assertCanDecideSalaryAdvance_(requester, employeeId);
    const by = String((requester && requester.name) || payload.rejectionBy || '').trim();
    const now = new Date().toISOString();
    row[col('approvalStatus', 11)] = 'rejected';
    row[col('rejectionReason', 14)] = reason;
    row[col('rejectionBy', 15)] = by;
    row[col('approvedBy', 12)] = '';
    row[col('approvedAt', 13)] = '';
    row[col('lastEditedBy', 16)] = by;
    row[col('lastEditedAt', 17)] = now;
    sheet.getRange(rowIndex, 1, 1, width).setValues([row]);
    SpreadsheetApp.flush();
    return { status: 'success', message: 'تم رفض السلفة.', id: advanceId };
  } finally {
    lock.releaseLock();
  }
}

// ===============================================================
// V83: تسخين السكربت — يقلل «البداية الباردة» لـ Apps Script (أبطأ جزء في أول طلب).
// اختياري: شغّل installKeepWarmTrigger() مرة واحدة من محرر Apps Script.
// لإيقافه شغّل removeKeepWarmTrigger(). لا يغيّر أي بيانات.
// ===============================================================
function keepWarm_() {
  try { getEmployeeAuthRows_(); } catch (e) {}
  try { warmInitialDataCache_(); } catch (e) {}
}

function installKeepWarmTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'keepWarm_')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('keepWarm_').timeBased().everyMinutes(5).create();
  return { status: 'success', message: 'تم تفعيل تسخين السكربت كل 5 دقائق.' };
}

function removeKeepWarmTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'keepWarm_')
    .forEach(t => ScriptApp.deleteTrigger(t));
  return { status: 'success', message: 'تم إيقاف تسخين السكربت.' };
}

const PAYMENT_METHODS_SHEET_NAME = 'طرق_الصرف';
const DEFAULT_PAYMENT_METHODS = ['عرض مستهلك', 'هدايا', 'تذوق', 'عينات'];

function ensurePaymentMethodsSheet_() {
  let sheet = aSheet.getSheetByName(PAYMENT_METHODS_SHEET_NAME);
  if (!sheet) {
    sheet = aSheet.insertSheet(PAYMENT_METHODS_SHEET_NAME);
    sheet.getRange(1, 1).setValue('طريقة الصرف');
    sheet.getRange(2, 1, DEFAULT_PAYMENT_METHODS.length, 1)
      .setValues(DEFAULT_PAYMENT_METHODS.map(m => [m]));
    sheet.setFrozenRows(1);
    return sheet;
  }
  if (sheet.getLastRow() < 1) sheet.getRange(1, 1).setValue('طريقة الصرف');
  if (sheet.getLastRow() < 2) {
    sheet.getRange(2, 1, DEFAULT_PAYMENT_METHODS.length, 1)
      .setValues(DEFAULT_PAYMENT_METHODS.map(m => [m]));
  }
  return sheet;
}

function getPaymentMethods_() {
  const sheet = ensurePaymentMethodsSheet_();
  const values = sheet.getRange(2, 1, Math.max(sheet.getLastRow(), 1), 1).getValues();
  const seen = new Set();
  const list = [];
  values.forEach(row => {
    const val = String(row[0] || '').trim();
    if (!val || seen.has(val)) return;
    seen.add(val);
    list.push(val);
  });
  return list.length ? list : DEFAULT_PAYMENT_METHODS.slice();
}


const MONTHLY_PLANS_SHEET_NAME = 'monthly_plans';
const MONTHLY_PLANS_DETAILS_SHEET_NAME = 'monthly_plans_details';
const MONTHLY_PLANS_DETAILS_SHEET_ALIASES_ = ['monthly_plans_details', 'monthly_plans_detials'];

// رأس الخطة: مفتاح الاستعادة = monthKey + coordinator → planId
const MONTHLY_PLANS_HEADERS = [
  'planId', 'monthKey', 'coordinator', 'updatedBy', 'updatedAt'
];
// تفاصيل الزيارات مرتبطة بـ planId فقط (بدون planDetailsId)
const MONTHLY_PLANS_DETAILS_HEADERS = [
  'planId', 'date', 'governorate', 'marketName',
  'region', 'status', 'notes', 'team'
];

function canAccessMonthlyPlanCoordinator_(emp, coordinatorName) {
  const coord = String(coordinatorName || '').trim();
  if (!coord) return false;
  if (!emp || !emp.id) return false;
  return true;
}
function monthlyPlanAllowedNames_(emp) {
  if (!emp) return new Set();
  const role = String(emp.systemRole || emp.role || '').trim().toLowerCase();
  if (role === 'admin') return null;
  const users = getUsersLite();
  const id = String(emp.id || '').trim();
  const ids = role === 'manager' ? (getManagerTeamIds(id) || [id]) : [id];
  const idSet = new Set(ids.map(String));
  const names = new Set();
  users.forEach(u => {
    if (idSet.has(String(u.id))) {
      if (u.name) names.add(normalizeName_(u.name));
      if (u.username) names.add(normalizeName_(u.username));
    }
  });
  if (emp.name) names.add(normalizeName_(emp.name));
  if (emp.username) names.add(normalizeName_(emp.username));
  return names;
}
function monthlyPlanItemVisible_(item, allowedNames) {
  if (allowedNames === null) return true;
  if (!allowedNames || !allowedNames.size) return false;
  const team = String(item && item.team || '').trim();
  const created = String(item && (item.createdBy || item.updatedBy || item.owner || '') || '').trim();
  const hay = (team + ' ' + created).toLowerCase();
  for (const n of allowedNames) {
    if (n && hay.indexOf(n) !== -1) return true;
  }
  return false;
}


function normalizeMonthlyPlanDateTime_(value) {
  if (value instanceof Date && !isNaN(value.getTime())) return value;
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (!/\d{1,2}:\d{2}/.test(raw)) return value;
  const parsed = new Date(raw);
  return !isNaN(parsed.getTime()) ? parsed : value;
}

function formatMonthlyPlanDateTime_(value) {
  const dateValue = normalizeMonthlyPlanDateTime_(value);
  if (!(dateValue instanceof Date) || isNaN(dateValue.getTime())) return String(value || '');
  const timezone = aSheet.getSpreadsheetTimeZone() || Session.getScriptTimeZone() || 'Asia/Beirut';
  return Utilities.formatDate(dateValue, timezone, 'yyyy-MM-dd HH:mm');
}

function ensureMonthlyPlanDateTimeFormat_(sheet, headerName) {
  const lastCol = sheet.getLastColumn();
  if (!lastCol || sheet.getLastRow() < 2) return;
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h || '').trim());
  const columnIndex = headers.indexOf(headerName);
  if (columnIndex === -1) return;
  const range = sheet.getRange(2, columnIndex + 1, sheet.getLastRow(), 1);
  range.setValues(range.getValues().map(([value]) => [normalizeMonthlyPlanDateTime_(value)]));
  range.setNumberFormat('yyyy-mm-dd hh:mm');
}

function nextNumericId_(sheet, headers, idHeader) {
  const col = headers.indexOf(idHeader);
  if (col === -1 || sheet.getLastRow() < 2) return 1;
  const vals = sheet.getRange(2, col + 1, sheet.getLastRow(), 1).getValues();
  let max = 0;
  vals.forEach(function (row) {
    const n = Number(row[0]);
    if (isFinite(n) && n > max) max = n;
  });
  return max + 1;
}

function findMonthlyPlansDetailsSheet_() {
  for (var i = 0; i < MONTHLY_PLANS_DETAILS_SHEET_ALIASES_.length; i++) {
    var sh = aSheet.getSheetByName(MONTHLY_PLANS_DETAILS_SHEET_ALIASES_[i]);
    if (sh) return sh;
  }
  return null;
}

// حذف ورقة أرشيف المروّجين إن وُجدت — لم تعد مستخدمة
function removeMonthlyPlansPromotersArchiveSheet_() {
  var names = ['monthly_plans_promoters_archive', 'monthly_plans_promoters_Archive'];
  names.forEach(function (name) {
    var sh = aSheet.getSheetByName(name);
    if (sh) {
      try { aSheet.deleteSheet(sh); } catch (e) {}
    }
  });
}

function ensureMonthlyPlansDetailsSheet_() {
  var sheet = findMonthlyPlansDetailsSheet_();
  if (!sheet) {
    sheet = aSheet.insertSheet(MONTHLY_PLANS_DETAILS_SHEET_NAME);
    sheet.getRange(1, 1, 1, MONTHLY_PLANS_DETAILS_HEADERS.length).setValues([MONTHLY_PLANS_DETAILS_HEADERS]);
    sheet.setFrozenRows(1);
    return sheet;
  }
  if (sheet.getLastRow() < 1) {
    sheet.getRange(1, 1, 1, MONTHLY_PLANS_DETAILS_HEADERS.length).setValues([MONTHLY_PLANS_DETAILS_HEADERS]);
    sheet.setFrozenRows(1);
    return sheet;
  }

  var headerWidth = Math.max(sheet.getLastColumn(), 1);
  var existing = sheet.getRange(1, 1, 1, headerWidth).getValues()[0].map(function (h) {
    return String(h || '').trim();
  });

  // حذف planDetailsId إن وُجد
  var pdCol = existing.indexOf('planDetailsId');
  if (pdCol !== -1) {
    sheet.deleteColumn(pdCol + 1);
    headerWidth = Math.max(sheet.getLastColumn(), 1);
    existing = sheet.getRange(1, 1, 1, headerWidth).getValues()[0].map(function (h) {
      return String(h || '').trim();
    });
  }

  var missing = MONTHLY_PLANS_DETAILS_HEADERS.filter(function (h) {
    return existing.indexOf(h) === -1;
  });
  if (missing.length) {
    sheet.getRange(1, existing.length + 1, 1, missing.length).setValues([missing]);
    existing = existing.concat(missing);
  }

  var planIdCol = existing.indexOf('planId');
  if (planIdCol !== -1 && sheet.getLastRow() >= 2) {
    sheet.getRange(2, planIdCol + 1, sheet.getLastRow(), 1).setNumberFormat('0');
  }
  return sheet;
}

function ensureMonthlyPlansSheet_() {
  removeMonthlyPlansPromotersArchiveSheet_();

  var sheet = aSheet.getSheetByName(MONTHLY_PLANS_SHEET_NAME);
  if (!sheet) {
    sheet = aSheet.insertSheet(MONTHLY_PLANS_SHEET_NAME);
    sheet.getRange(1, 1, 1, MONTHLY_PLANS_HEADERS.length).setValues([MONTHLY_PLANS_HEADERS]);
    sheet.setFrozenRows(1);
    return sheet;
  }
  if (sheet.getLastRow() < 1) {
    sheet.getRange(1, 1, 1, MONTHLY_PLANS_HEADERS.length).setValues([MONTHLY_PLANS_HEADERS]);
    sheet.setFrozenRows(1);
    return sheet;
  }

  var headerWidth = Math.max(sheet.getLastColumn(), 1);
  var existing = sheet.getRange(1, 1, 1, headerWidth).getValues()[0].map(function (h) {
    return String(h || '').trim();
  });

  // حذف sourceKey إن وُجد
  var sourceKeyCol = existing.indexOf('sourceKey');
  if (sourceKeyCol !== -1) {
    sheet.deleteColumn(sourceKeyCol + 1);
    headerWidth = Math.max(sheet.getLastColumn(), 1);
    existing = sheet.getRange(1, 1, 1, headerWidth).getValues()[0].map(function (h) {
      return String(h || '').trim();
    });
  }

  // ترحيل الشكل القديم مرة واحدة إن لزم
  migrateLegacyMonthlyPlanDetails_(sheet, existing);

  headerWidth = Math.max(sheet.getLastColumn(), 1);
  existing = sheet.getRange(1, 1, 1, headerWidth).getValues()[0].map(function (h) {
    return String(h || '').trim();
  });

  // حذف أعمدة التفاصيل من الرأس
  var detailCols = ['date', 'governorate', 'region', 'marketName', 'campaign', 'status', 'notes', 'promoters', 'planDetailsId'];
  var colsToDelete = [];
  detailCols.forEach(function (name) {
    var c = existing.indexOf(name);
    if (c !== -1) colsToDelete.push(c + 1);
  });
  colsToDelete.sort(function (a, b) { return b - a; });
  colsToDelete.forEach(function (col1based) {
    sheet.deleteColumn(col1based);
  });

  headerWidth = Math.max(sheet.getLastColumn(), 1);
  existing = sheet.getRange(1, 1, 1, headerWidth).getValues()[0].map(function (h) {
    return String(h || '').trim();
  });

  var missing = MONTHLY_PLANS_HEADERS.filter(function (h) {
    return existing.indexOf(h) === -1;
  });
  if (missing.length) {
    sheet.getRange(1, existing.length + 1, 1, missing.length).setValues([missing]);
    existing = existing.concat(missing);
  }

  // planId رقمي + إزالة تكرار (monthKey+coordinator)
  dedupeMonthlyPlanHeaders_(sheet, existing);

  ensureMonthlyPlanDateTimeFormat_(sheet, 'updatedAt');
  return sheet;
}

// يبقي صفاً واحداً لكل monthKey+coordinator (آخر صف يفوز)
function dedupeMonthlyPlanHeaders_(sheet, existingHeaders) {
  if (sheet.getLastRow() < 2) return;
  var lastCol = Math.max(sheet.getLastColumn(), MONTHLY_PLANS_HEADERS.length);
  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
    return String(h || '').trim();
  });
  var idx = function (name) { return headers.indexOf(name); };
  if (idx('monthKey') === -1 || idx('coordinator') === -1) return;

  var rows = sheet.getRange(2, 1, sheet.getLastRow(), lastCol).getValues();
  var map = {}; // key -> row array
  var order = [];
  rows.forEach(function (r) {
    var mk = String(r[idx('monthKey')] || '').trim();
    var co = String(r[idx('coordinator')] || '').trim();
    if (!mk && !co) return;
    var key = mk + '\t' + co;
    if (!map[key]) order.push(key);
    map[key] = r;
  });

  // تأكد planId فريد رقمي
  var usedIds = {};
  var nextId = 1;
  order.forEach(function (key) {
    var r = map[key];
    var pid = Number(r[idx('planId')]);
    if (!isFinite(pid) || pid <= 0 || usedIds[pid]) {
      while (usedIds[nextId]) nextId++;
      pid = nextId++;
      if (idx('planId') !== -1) r[idx('planId')] = pid;
    }
    usedIds[pid] = true;
    map[key] = r;
  });

  var unique = order.map(function (k) { return map[k]; });
  sheet.getRange(2, 1, sheet.getLastRow(), lastCol).clearContent();
  if (unique.length) {
    // اكتب فقط أعمدة الرأس المعروفة بالترتيب الصحيح
    var out = unique.map(function (r) {
      return MONTHLY_PLANS_HEADERS.map(function (h) {
        var c = idx(h);
        return c === -1 ? '' : r[c];
      });
    });
    sheet.getRange(1, 1, 1, MONTHLY_PLANS_HEADERS.length).setValues([MONTHLY_PLANS_HEADERS]);
    sheet.getRange(2, 1, out.length, MONTHLY_PLANS_HEADERS.length).setValues(out);
    sheet.getRange(2, 1, out.length, 1).setNumberFormat('0');
  }
}

function migrateLegacyMonthlyPlanDetails_(sheet, existingHeaders) {
  var hasDetailCols = ['governorate', 'region', 'marketName', 'campaign'].some(function (h) {
    return existingHeaders.indexOf(h) !== -1;
  });
  if (!hasDetailCols || sheet.getLastRow() < 2) return;

  var detailsSheet = ensureMonthlyPlansDetailsSheet_();
  var lastCol = Math.max(sheet.getLastColumn(), existingHeaders.length);
  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
    return String(h || '').trim();
  });
  var idx = function (name) { return headers.indexOf(name); };
  var rows = sheet.getRange(2, 1, sheet.getLastRow(), lastCol).getValues();

  var dLastCol = Math.max(detailsSheet.getLastColumn(), MONTHLY_PLANS_DETAILS_HEADERS.length);
  var dHeaders = detailsSheet.getRange(1, 1, 1, dLastCol).getValues()[0].map(function (h) {
    return String(h || '').trim();
  });
  // إذا كانت التفاصيل تحتوي مسبقاً بيانات لنفس planIds لا تُكرر الترحيل بالكامل
  var existingDetailPlanIds = {};
  if (detailsSheet.getLastRow() >= 2) {
    var pCol = dHeaders.indexOf('planId');
    if (pCol !== -1) {
      detailsSheet.getRange(2, pCol + 1, detailsSheet.getLastRow(), 1).getValues().forEach(function (row) {
        var n = Number(row[0]);
        if (isFinite(n) && n > 0) existingDetailPlanIds[n] = true;
      });
    }
  }

  var nextPlanId = nextNumericId_(sheet, headers, 'planId');
  var planKeyToId = {};
  var headerOut = [];
  var detailOut = [];

  rows.forEach(function (r) {
    var monthKey = String(r[idx('monthKey')] || '').trim();
    var coordinator = String(r[idx('coordinator')] || '').trim();
    if (!monthKey && !coordinator) return;

    var key = monthKey + '|' + coordinator;
    var planId = planKeyToId[key];
    if (!planId) {
      var existingPid = Number(r[idx('planId')]);
      planId = (isFinite(existingPid) && existingPid > 0) ? existingPid : nextPlanId++;
      planKeyToId[key] = planId;
      var updatedBy = idx('updatedBy') !== -1 ? String(r[idx('updatedBy')] || '').trim() : '';
      var updatedAt = idx('updatedAt') !== -1 ? r[idx('updatedAt')] : '';
      headerOut.push([planId, monthKey, coordinator, updatedBy, updatedAt || new Date()]);
    }

    // لا تُضف تفاصيل إن وُجدت مسبقاً لهذا planId
    if (existingDetailPlanIds[planId]) return;

    var rawDate = idx('date') !== -1 ? r[idx('date')] : '';
    var dateStr = Object.prototype.toString.call(rawDate) === '[object Date]' && !isNaN(rawDate.getTime())
      ? Utilities.formatDate(rawDate, Session.getScriptTimeZone() || 'Asia/Beirut', 'yyyy-MM-dd')
      : String(rawDate || '').trim();
    var gov = idx('governorate') !== -1 ? String(r[idx('governorate')] || '').trim() : '';
    var reg = idx('region') !== -1 ? String(r[idx('region')] || '').trim() : '';
    var market = idx('marketName') !== -1 ? String(r[idx('marketName')] || '').trim() : '';
    var campaign = idx('campaign') !== -1 ? String(r[idx('campaign')] || '').trim() : '';
    var status = idx('status') !== -1 ? String(r[idx('status')] || 'مخطط').trim() : 'مخطط';
    var notes = idx('notes') !== -1 ? String(r[idx('notes')] || '').trim() : '';
    if (!dateStr && !gov && !reg && !market && !campaign) return;

    detailOut.push([planId, dateStr, gov, reg, market, campaign, status || 'مخطط', notes]);
  });

  if (sheet.getLastRow() >= 2) {
    sheet.getRange(2, 1, sheet.getLastRow(), lastCol).clearContent();
  }
  sheet.getRange(1, 1, 1, MONTHLY_PLANS_HEADERS.length).setValues([MONTHLY_PLANS_HEADERS]);
  if (headerOut.length) {
    // إزالة تكرار الرأس
    var seen = {};
    var uniqueHeaders = [];
    headerOut.forEach(function (row) {
      var k = row[1] + '|' + row[2];
      if (seen[k]) return;
      seen[k] = true;
      uniqueHeaders.push(row);
    });
    sheet.getRange(2, 1, uniqueHeaders.length, MONTHLY_PLANS_HEADERS.length).setValues(uniqueHeaders);
    sheet.getRange(2, 1, uniqueHeaders.length, 1).setNumberFormat('0');
  }

  if (detailOut.length) {
    if (detailsSheet.getLastRow() < 1) {
      detailsSheet.getRange(1, 1, 1, MONTHLY_PLANS_DETAILS_HEADERS.length).setValues([MONTHLY_PLANS_DETAILS_HEADERS]);
    }
    var dStart = Math.max(detailsSheet.getLastRow(), 1) + 1;
    detailsSheet.getRange(dStart, 1, detailOut.length, MONTHLY_PLANS_DETAILS_HEADERS.length).setValues(detailOut);
    detailsSheet.getRange(dStart, 1, detailOut.length, 1).setNumberFormat('0');
  }
  SpreadsheetApp.flush();
}

function getMonthlyPlan_(monthKey, coordinator, emp) {
  var mKey = String(monthKey || '').trim();
  var coord = String(coordinator || '').trim();
  if (coord && emp && !canAccessMonthlyPlanCoordinator_(emp, coord)) {
    throw new Error('ليس لديك صلاحية عرض خطة هذا المنسق.');
  }

  var headerSheet = ensureMonthlyPlansSheet_();
  var detailsSheet = ensureMonthlyPlansDetailsSheet_();

  var lastRow = headerSheet.getLastRow();
  if (!mKey || lastRow < 2) {
    return { status: 'success', monthKey: mKey, coordinator: coord, planId: null, items: [] };
  }

  var hLastCol = Math.max(headerSheet.getLastColumn(), MONTHLY_PLANS_HEADERS.length);
  var hHeaders = headerSheet.getRange(1, 1, 1, hLastCol).getValues()[0].map(function (h) {
    return String(h || '').trim();
  });
  var hidx = function (name) { return hHeaders.indexOf(name); };
  var hRows = headerSheet.getRange(2, 1, lastRow, hLastCol).getValues();

  var planId = null;
  var headerMeta = null;
  hRows.forEach(function (r) {
    var rowMonth = String(r[hidx('monthKey')] || '').trim();
    var rowCoord = String(r[hidx('coordinator')] || '').trim();
    if (rowMonth !== mKey) return;
    if (coord && rowCoord !== coord) return;
    if (!coord && emp && String(emp.systemRole || '').trim().toLowerCase() === 'manager') {
      if (rowCoord && !canAccessMonthlyPlanCoordinator_(emp, rowCoord)) return;
    }
    var pid = Number(r[hidx('planId')]);
    if (isFinite(pid) && pid > 0) {
      planId = pid;
      headerMeta = {
        planId: pid,
        monthKey: rowMonth,
        coordinator: rowCoord,
        updatedBy: String(r[hidx('updatedBy')] || '').trim(),
        updatedAt: formatMonthlyPlanDateTime_(r[hidx('updatedAt')])
      };
    }
  });

  if (!planId) {
    return { status: 'success', monthKey: mKey, coordinator: coord, planId: null, items: [] };
  }

  var items = [];
  var dLast = detailsSheet.getLastRow();
  if (dLast >= 2) {
    var dLastCol = Math.max(detailsSheet.getLastColumn(), MONTHLY_PLANS_DETAILS_HEADERS.length);
    var dHeaders = detailsSheet.getRange(1, 1, 1, dLastCol).getValues()[0].map(function (h) {
      return String(h || '').trim();
    });
    var didx = function (name) { return dHeaders.indexOf(name); };
    var dRows = detailsSheet.getRange(2, 1, dLast, dLastCol).getValues();
    dRows.forEach(function (r) {
      if (Number(r[didx('planId')]) !== planId) return;
      var rawDate = r[didx('date')];
      var dateStr = Object.prototype.toString.call(rawDate) === '[object Date]' && !isNaN(rawDate.getTime())
        ? Utilities.formatDate(rawDate, Session.getScriptTimeZone() || 'Asia/Beirut', 'yyyy-MM-dd')
        : String(rawDate || '').trim();
      items.push({
        planId: planId,
        monthKey: mKey,
        coordinator: coord,
        date: dateStr,
        governorate: String(r[didx('governorate')] || '').trim(),
        marketName: String(r[didx('marketName')] || '').trim(),
        region: String(r[didx('region')] || r[didx('campaign')] || '').trim(), // المكان
        status: String(r[didx('status')] || 'مخطط').trim(),
        notes: String(r[didx('notes')] || '').trim(),
        team: String(r[didx('team')] || '').trim(),
        updatedBy: headerMeta ? headerMeta.updatedBy : '',
        updatedAt: headerMeta ? headerMeta.updatedAt : ''
      });
    });
  }

  var allowedNames = monthlyPlanAllowedNames_(emp);
  if (allowedNames !== null) {
    items = items.filter(function (it) { return monthlyPlanItemVisible_(it, allowedNames); });
  }
  items.sort(function (a, b) { return String(a.date).localeCompare(String(b.date)); });
  return {
    status: 'success',
    monthKey: mKey,
    coordinator: coord,
    planId: planId,
    items: items
  };
}

function saveMonthlyPlan_(payload, emp) {
  payload = payload || {};
  var mKey = String(payload.monthKey || '').trim();
  var coord = String(payload.coordinator || '').trim();
  if (!/^\d{4}-\d{2}$/.test(mKey)) throw new Error('يرجى اختيار شهر صحيح (YYYY-MM).');
  if (!coord) throw new Error('يرجى اختيار المحافظة.');
  if (emp && !canAccessMonthlyPlanCoordinator_(emp, coord)) {
    throw new Error('ليس لديك صلاحية تعديل خطة هذا المنسق.');
  }

  var incoming = Array.isArray(payload.items) ? payload.items : [];
  // صيغة واضحة: date + governorate + marketName(نقطة) + region(مكان) + team(فريق)
  var requiredFields = [
    ['date', 'التاريخ'],
    ['governorate', 'المحافظة'],
    ['marketName', 'النقطة']
  ];
  incoming.forEach(function (it, rowIndex) {
    if (!it) return;
    // تجاهل صفوف فارغة
    if (!String(it.date || '').trim() && !String(it.marketName || '').trim()) return;
    var missing = requiredFields
      .filter(function (pair) { return !String(it[pair[0]] || '').trim(); })
      .map(function (pair) { return pair[1]; });
    if (missing.length) {
      throw new Error('السطر ' + (rowIndex + 1) + ': الحقول المطلوبة هي ' + missing.join('، ') + '.');
    }
  });

  // صفوف فعّالة فقط (بدون فراغات)
  var activeItems = incoming.filter(function (it) {
    if (!it) return false;
    // لا تحفظ صيغة MPXLSX القديمة
    if (String(it.notes || '').indexOf('MPXLSX:') === 0) return false;
    if (String(it.marketName || '').trim() === '__MPXLSX__') return false;
    return String(it.date || '').trim() && String(it.marketName || '').trim();
  });

  var headerSheet = ensureMonthlyPlansSheet_();
  var detailsSheet = ensureMonthlyPlansDetailsSheet_();

  var hLastRow = headerSheet.getLastRow();
  var hLastCol = Math.max(headerSheet.getLastColumn(), MONTHLY_PLANS_HEADERS.length);
  var hHeaders = headerSheet.getRange(1, 1, 1, hLastCol).getValues()[0].map(function (h) {
    return String(h || '').trim();
  });
  var hidx = function (name) { return hHeaders.indexOf(name); };

  // صف رأس واحد فقط لكل monthKey+coordinator
  var planId = null;
  var headerRowNumber = -1;
  if (hLastRow >= 2) {
    var hRows = headerSheet.getRange(2, 1, hLastRow, hLastCol).getValues();
    for (var i = 0; i < hRows.length; i++) {
      var rMonth = String(hRows[i][hidx('monthKey')] || '').trim();
      var rCoord = String(hRows[i][hidx('coordinator')] || '').trim();
      if (rMonth === mKey && rCoord === coord) {
        var pid = Number(hRows[i][hidx('planId')]);
        if (isFinite(pid) && pid > 0) planId = pid;
        headerRowNumber = i + 2;
        break;
      }
    }
  }
  if (!planId) {
    planId = nextNumericId_(headerSheet, hHeaders, 'planId');
  }

  var now = new Date();
  var actor = (emp && emp.name) || String(payload.updatedBy || '').trim();
  var headerValues = [planId, mKey, coord, actor, now];

  if (headerRowNumber >= 2) {
    headerSheet.getRange(headerRowNumber, 1, 1, MONTHLY_PLANS_HEADERS.length).setValues([headerValues]);
  } else {
    if (headerSheet.getLastRow() < 1) {
      headerSheet.getRange(1, 1, 1, MONTHLY_PLANS_HEADERS.length).setValues([MONTHLY_PLANS_HEADERS]);
    }
    var appendAt = Math.max(headerSheet.getLastRow(), 1) + 1;
    headerSheet.getRange(appendAt, 1, 1, MONTHLY_PLANS_HEADERS.length).setValues([headerValues]);
  }
  if (hidx('planId') !== -1) {
    if (headerSheet.getLastRow() >= 2) headerSheet.getRange(2, hidx('planId') + 1, headerSheet.getLastRow(), 1).setNumberFormat('0');
  }
  ensureMonthlyPlanDateTimeFormat_(headerSheet, 'updatedAt');

  // استبدال تفاصيل هذا planId بالكامل (يمنع التكرار)
  var dLastRow = detailsSheet.getLastRow();
  var dLastCol = Math.max(detailsSheet.getLastColumn(), MONTHLY_PLANS_DETAILS_HEADERS.length);
  var dHeaders = detailsSheet.getRange(1, 1, 1, dLastCol).getValues()[0].map(function (h) {
    return String(h || '').trim();
  });
  // تأكد من وجود الأعمدة المطلوبة
  MONTHLY_PLANS_DETAILS_HEADERS.forEach(function (h) {
    if (dHeaders.indexOf(h) === -1) {
      detailsSheet.getRange(1, dHeaders.length + 1).setValue(h);
      dHeaders.push(h);
      dLastCol = dHeaders.length;
    }
  });
  var didx = function (name) { return dHeaders.indexOf(name); };

  var keptDetailRows = [];
  if (dLastRow >= 2) {
    var dRows = detailsSheet.getRange(2, 1, dLastRow, dLastCol).getValues();
    keptDetailRows = dRows.filter(function (r) {
      return Number(r[didx('planId')]) !== planId;
    });
  }

  var newDetailRows = activeItems.map(function (it) {
    var rowArr = new Array(dLastCol).fill('');
    var mapVal = {
      planId: planId,
      date: String(it.date || '').trim(),
      governorate: String(it.governorate || '').trim(),
      marketName: String(it.marketName || '').trim(),
      region: String(it.region || it.place || it.campaign || '').trim(), // المكان
      status: String(it.status || 'مخطط').trim() || 'مخطط',
      notes: String(it.notes || '').trim(),
      team: String(it.team || '').trim() || String(actor || '').trim()
    };
    MONTHLY_PLANS_DETAILS_HEADERS.forEach(function (h) {
      var colPos = didx(h);
      if (colPos !== -1) rowArr[colPos] = mapVal[h];
    });
    return rowArr;
  });

  var finalDetails = keptDetailRows.concat(newDetailRows);
  if (dLastRow >= 2) {
    detailsSheet.getRange(2, 1, dLastRow, dLastCol).clearContent();
  }
  if (finalDetails.length) {
    detailsSheet.getRange(2, 1, finalDetails.length, dLastCol).setValues(finalDetails);
    var pCol = didx('planId');
    if (pCol !== -1) {
      detailsSheet.getRange(2, pCol + 1, finalDetails.length, 1).setNumberFormat('0');
    }
  }

  SpreadsheetApp.flush();
  return {
    status: 'success',
    monthKey: mKey,
    coordinator: coord,
    planId: planId,
    savedCount: newDetailRows.length,
    sheetName: MONTHLY_PLANS_SHEET_NAME,
    detailsSheetName: detailsSheet.getName()
  };
}


// ============================================================================
// HAMWI Marketing Reporting + Ads Center — v104
// Country: Lebanon | Reporting currency: USD | Cash sale assumption: cash
// These additions are isolated from the existing report/salary/attendance flows.
// ============================================================================
const HAMWI_MARKETING_SCHEMA_VERSION_ = 'v105-ads-lookups-locations';
const HAMWI_AD_CAMPAIGNS_SHEET_ = 'AdsCampaigns';
const HAMWI_ADS_SHEET_ = 'Ads';
const HAMWI_REPORT_SETTINGS_SHEET_ = 'ReportSettings';
const HAMWI_LEBANON_GOVS_ = ['بيروت','جبل لبنان','الشمال','طرابلس','عكار','البقاع','بعلبك الهرمل','الجنوب','النبطية','القلمون'];
const HAMWI_SYRIA_GOVS_ = ['دمشق','ريف دمشق','حمص','حماة','حماه','اللاذقية','طرطوس','حلب','إدلب','الرقة','دير الزور','الحسكة','السويداء','درعا','القنيطرة'];
const HAMWI_AD_CAMPAIGN_HEADERS_ = ['campaignId','name','objective','product','channel','budgetUSD','startDate','endDate','notes','status','createdById','createdByName','createdAt','updatedAt'];
const HAMWI_AD_HEADERS_ = ['adId','formCode','campaignId','reach','impressions','engagement','clicks','requestDate','country','governorate','region','centerName','centerType','detailedAddress','projectDesc','adType','placement','adStatusType','vendorCompany','paymentMethod','executionDays','material','dimensions','areaSqm','meterPrice','quantity','unitPrice','totalCost','currency','transportCost','imageUrl','imageUrlsJson','notes','status','createdById','createdByName','createdAt','updatedAt'];

function marketingRequireManager_(emp) {
  const role = String(emp && emp.systemRole || '').trim().toLowerCase();
  if (role !== 'admin' && role !== 'manager') throw new Error('هذه الخدمة متاحة للمدير والإداري فقط.');
}
function marketingEnsureHeaders_(sheetName, headers) {
  let sheet = aSheet.getSheetByName(sheetName);
  if (!sheet) sheet = aSheet.insertSheet(sheetName);
  if (sheet.getLastRow() === 0 || !sheet.getLastColumn()) {
    sheet.getRange(1,1,1,headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    return sheet;
  }
  let current = sheet.getRange(1,1,1,Math.max(1,sheet.getLastColumn())).getValues()[0].map(v=>String(v||'').trim());
  headers.forEach(h=>{
    if (current.indexOf(h) < 0) {
      const col = sheet.getLastColumn()+1;
      sheet.getRange(1,col).setValue(h);
      current.push(h);
    }
  });
  sheet.setFrozenRows(1);
  return sheet;
}
function marketingHeaderMap_(sheet) {
  const headers = sheet.getRange(1,1,1,Math.max(1,sheet.getLastColumn())).getValues()[0].map(v=>String(v||'').trim());
  const map = {};
  headers.forEach((h,i)=>{ if(h) map[h]=i; });
  return {headers:headers,map:map};
}
function marketingValue_(row, map, key) { return map[key] === undefined ? '' : row[map[key]]; }
function marketingDateKey_(value) {
  if (value === null || value === undefined || value === '') return '';
  const tz = 'Asia/Beirut';
  if (Object.prototype.toString.call(value) === '[object Date]' && !isNaN(value.getTime())) return Utilities.formatDate(value,tz,'yyyy-MM-dd');
  if (typeof value === 'number' && isFinite(value)) {
    if (value >= 20000 && value <= 100000) {
      const serialDate = new Date(Date.UTC(1899,11,30) + Math.round(value) * 86400000);
      if (!isNaN(serialDate.getTime())) return Utilities.formatDate(serialDate,tz,'yyyy-MM-dd');
    }
    if (value > 100000000000) {
      const epochDate = new Date(value);
      if (!isNaN(epochDate.getTime())) return Utilities.formatDate(epochDate,tz,'yyyy-MM-dd');
    }
  }
  const raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const d = new Date(value);
  return isNaN(d.getTime()) ? '' : Utilities.formatDate(d,tz,'yyyy-MM-dd');
}
function inferMarketingCountry_(governorate) {
  const value = String(governorate||'').trim();
  if (!value) return '';
  if (/دمشق|سوريا|سورية/i.test(value) || HAMWI_SYRIA_GOVS_.indexOf(value) >= 0) return 'Syria';
  const locations = aSheet.getSheetByName('Locations');
  if (locations && locations.getLastRow()>1) {
    const known = locations.getRange(2,1,locations.getLastRow()-1,1).getValues().flat().map(x=>String(x||'').trim());
    if (known.indexOf(value)>=0) return 'Lebanon';
  }
  return HAMWI_LEBANON_GOVS_.indexOf(value)>=0 ? 'Lebanon' : '';
}
function ensureMarketingSchema_() {
  const props = PropertiesService.getScriptProperties();
  const requiredCoreSheets = [
    HAMWI_ADS_SHEET_,
    HAMWI_AD_CAMPAIGNS_SHEET_,
    HAMWI_REPORT_SETTINGS_SHEET_,
    'AdProjectDescriptions',
    'AdBrandTypes',
    'AdPlacements',
    'AdStatusTypes',
    'AdPaymentMethods'
  ];
  const allExist = requiredCoreSheets.every(name => !!aSheet.getSheetByName(name));
  if (allExist && props.getProperty('HAMWI_MARKETING_SCHEMA') === HAMWI_MARKETING_SCHEMA_VERSION_) return true;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw new Error('قاعدة البيانات مشغولة الآن. أعد المحاولة بعد قليل.');
  try {
    const reportSh = marketingEnsureHeaders_('Reports',['country']);
    const reportInfo = marketingHeaderMap_(reportSh);
    if (reportInfo.map.country !== undefined && reportSh.getLastRow()>1) {
      const col=reportInfo.map.country+1;
      const govCol=reportInfo.map.governorate===undefined?0:reportInfo.map.governorate+1;
      const vals=reportSh.getRange(2,1,reportSh.getLastRow()-1,reportSh.getLastColumn()).getValues();
      const updates=vals.map(row=>{
        const existing=String(row[col-1]||'').trim();
        if(existing) return [existing];
        return [inferMarketingCountry_(row[govCol-1])];
      });
      if(updates.length) reportSh.getRange(2,col,updates.length,1).setValues(updates);
    }
    const salesSh=marketingEnsureHeaders_('sales',['reportId','product','price','quantity','paymentMethod','currency']);
    const salesInfo=marketingHeaderMap_(salesSh);
    if(salesSh.getLastRow()>1) {
      const data=salesSh.getRange(2,1,salesSh.getLastRow()-1,salesSh.getLastColumn()).getValues();
      const pm=salesInfo.map.paymentMethod+1, cur=salesInfo.map.currency+1;
      const pms=data.map(r=>[String(r[pm-1]||'').trim()||'cash']);
      const curs=data.map(r=>[String(r[cur-1]||'').trim()||'UNVERIFIED']);
      salesSh.getRange(2,pm,pms.length,1).setValues(pms);
      salesSh.getRange(2,cur,curs.length,1).setValues(curs);
    }
    const compSh=marketingEnsureHeaders_('salesOfCompetitor',['reportId','product','price','quantity','paymentMethod','currency']);
    if(compSh.getLastRow()>1) {
      const inf=marketingHeaderMap_(compSh); const data=compSh.getRange(2,1,compSh.getLastRow()-1,compSh.getLastColumn()).getValues();
      data.forEach((r,i)=>{ if(inf.map.currency!==undefined && !String(r[inf.map.currency]||'').trim()) compSh.getRange(i+2,inf.map.currency+1).setValue('UNVERIFIED'); if(inf.map.paymentMethod!==undefined && !String(r[inf.map.paymentMethod]||'').trim()) compSh.getRange(i+2,inf.map.paymentMethod+1).setValue('cash'); });
    }
    const productsSh=marketingEnsureHeaders_('Products',['unit','weightGrams','unitsPerPack','currency']);
    const productsInfo=marketingHeaderMap_(productsSh);
    if(productsSh.getLastRow()>1 && productsInfo.map.currency!==undefined){const c=productsInfo.map.currency+1;const rows=productsSh.getRange(2,1,productsSh.getLastRow()-1,productsSh.getLastColumn()).getValues();const fill=rows.map(r=>[String(r[c-1]||'').trim()||'UNVERIFIED']);productsSh.getRange(2,c,fill.length,1).setValues(fill);}
    marketingEnsureHeaders_('Locations',['siteType']);
    const competitorProductsSh=marketingEnsureHeaders_('ProductsOfCompetitor',['currency']);
    if(competitorProductsSh.getLastRow()>1){const pi=marketingHeaderMap_(competitorProductsSh);const cc=pi.map.currency+1;const rows=competitorProductsSh.getRange(2,1,competitorProductsSh.getLastRow()-1,competitorProductsSh.getLastColumn()).getValues();const fill=rows.map(r=>[String(r[cc-1]||'').trim()||'UNVERIFIED']);competitorProductsSh.getRange(2,cc,fill.length,1).setValues(fill);}
    const expIndex=marketingEnsureHeaders_(EXPENSES_INDEX_SHEET_NAME,EXPENSES_INDEX_HEADERS);
    const expInfo=marketingHeaderMap_(expIndex);
    if(expIndex.getLastRow()>1 && expInfo.map.currency!==undefined){const c=expInfo.map.currency+1;const rows=expIndex.getRange(2,1,expIndex.getLastRow()-1,expIndex.getLastColumn()).getValues();const fill=rows.map(r=>[String(r[c-1]||'').trim()||'UNVERIFIED']);expIndex.getRange(2,c,fill.length,1).setValues(fill);}
    marketingEnsureHeaders_(HAMWI_AD_CAMPAIGNS_SHEET_,HAMWI_AD_CAMPAIGN_HEADERS_);
    marketingEnsureHeaders_(HAMWI_ADS_SHEET_,HAMWI_AD_HEADERS_);
    const settings=marketingEnsureHeaders_(HAMWI_REPORT_SETTINGS_SHEET_,['setting','value','description']);
    const existing=settings.getLastRow()>1?settings.getRange(2,1,settings.getLastRow()-1,2).getValues():[];
    const keys=new Set(existing.map(r=>String(r[0]||'')));
    const defaults=[
      ['country','Lebanon','نطاق التقارير المعتمد'],
      ['currency','USD','عملة عرض المحصلات والأسعار النقدية حسب اعتماد الإدارة'],
      ['timeZone','Asia/Beirut','المنطقة الزمنية للتقارير'],
      ['defaultPaymentMethod','cash','طريقة التحصيل الافتراضية للمبيعات'],
      ['weekStartsOn','Monday','بداية الأسبوع يوم الاثنين'],
      ['reportingVersion','v104','نسخة نظام التقارير'],
      ['legacyCurrencyPolicy','needs_review','لا تُعامل السجلات القديمة ذات العملة الفارغة كدولار قبل تأكيدها']
    ];
    const missing=defaults.filter(r=>!keys.has(r[0]));
    if(missing.length) settings.getRange(settings.getLastRow()+1,1,missing.length,3).setValues(missing);
    const versionRow=existing.findIndex(r=>String(r[0]||'')==='reportingVersion');
    if(versionRow>=0) settings.getRange(versionRow+2,2).setValue('v104');
    const adTypes=marketingEnsureHeaders_('AdTypes',['adType','description']);
    if(adTypes.getLastRow()<2) adTypes.getRange(2,1,8,2).setValues([
      ['رقمي','إعلانات المنصات الرقمية ووسائل التواصل'],['مولات','واجهات ومساحات المولات'],['نقاط بيع','مواد العرض داخل نقاط البيع'],['خارجي','لوحات وبنرات خارجية'],['مطبوعات','بروشورات ومواد مطبوعة'],['ميداني','تنفيذ حملات ميدانية'],['رعاية','رعاية فعاليات وأنشطة'],['أخرى','أنواع أخرى']
    ]);

    const ensureLookupSheet_ = (sheetName, colHeader, defaultValues) => {
      const sh = marketingEnsureHeaders_(sheetName, [colHeader, 'active']);
      if (sh.getLastRow() < 2 && Array.isArray(defaultValues) && defaultValues.length) {
        sh.getRange(2, 1, defaultValues.length, 2).setValues(defaultValues.map(v => [v, 'yes']));
      }
      return sh;
    };
    ensureLookupSheet_('AdProjectDescriptions', 'name', [
      'أرمة خارجية', 'لوحة داخلية', 'واجهة', 'ستاند ثابت', 'ستاند خشب',
      'ستاند متحرك', 'تلبيس بلوك', 'شادر', 'شمسية', 'سيارة'
    ]);
    ensureLookupSheet_('AdBrandTypes', 'name', [
      'بن الحموي', 'سيتي كافيه', 'سيتي كافيه آيس', 'اونو سيريسو',
      'بن الحموي وسيتي كافيه', 'بن الحموي وسيتي كافيه آيس'
    ]);
    ensureLookupSheet_('AdPlacements', 'name', ['خارجي', 'داخلي']);
    ensureLookupSheet_('AdStatusTypes', 'name', ['موقع جديد', 'صيانة اعلان', 'تجديد اعلان']);
    ensureLookupSheet_('AdPaymentMethods', 'name', ['كاش', 'بنك', 'أخرى']);
    props.setProperty('HAMWI_MARKETING_SCHEMA',HAMWI_MARKETING_SCHEMA_VERSION_);
    invalidateCachesForScope_('reports');
    bumpDataVersion_('reports');
    return true;
  } finally { lock.releaseLock(); }
}
function marketingReadObjects_(sheet) {
  if(!sheet || sheet.getLastRow()<2) return [];
  const info=marketingHeaderMap_(sheet); const rows=sheet.getRange(2,1,sheet.getLastRow()-1,info.headers.length).getValues();
  return rows.map(row=>{ const o={}; info.headers.forEach((h,i)=>{if(h)o[h]=row[i];}); return o; });
}
function marketingUserAllowedIds_(emp) {
  const role=String(emp.systemRole||'').toLowerCase();
  if(role==='admin') return null;
  const ids=getTeamMemberIds(emp.id,role)||[]; ids.push(String(emp.id)); return new Set(ids.map(String));
}
function getAdsCenterData_(emp) {
  marketingRequireManager_(emp); ensureMarketingSchema_();
  const allowed=marketingUserAllowedIds_(emp);
  let campaigns=marketingReadObjects_(aSheet.getSheetByName(HAMWI_AD_CAMPAIGNS_SHEET_));
  let ads=marketingReadObjects_(aSheet.getSheetByName(HAMWI_ADS_SHEET_));
  if(allowed){campaigns=campaigns.filter(x=>allowed.has(String(x.createdById||'')));ads=ads.filter(x=>allowed.has(String(x.createdById||'')));}
  const names={};campaigns.forEach(c=>names[String(c.campaignId)]=c.name);
  ads.forEach(a=>{
    a.campaignName=names[String(a.campaignId)]||'';
    a.requestDate=marketingDateKey_(a.requestDate||a.adDate);
    a.adDate=a.requestDate;
    if (!a.imageUrls && a.imageUrlsJson) {
      try { a.imageUrls = JSON.parse(a.imageUrlsJson); } catch (e) { a.imageUrls = []; }
    }
  });
  campaigns.forEach(c=>{c.startDate=marketingDateKey_(c.startDate);c.endDate=marketingDateKey_(c.endDate);});
  ads=ads.filter(x=>String(x.status||'active')!=='archived').sort((a,b)=>String(b.requestDate||b.adDate).localeCompare(String(a.requestDate||a.adDate))).slice(0,500);
  campaigns=campaigns.filter(x=>String(x.status||'active')!=='archived').sort((a,b)=>String(b.createdAt||'').localeCompare(String(a.createdAt||'')));

  // قراءة البلد من ReportSettings
  const settingsRows = marketingReadObjects_(aSheet.getSheetByName(HAMWI_REPORT_SETTINGS_SHEET_));
  const countrySettingRow = settingsRows.find(r => String(r.setting || '').trim() === 'country');
  const rawCountry = String((countrySettingRow && countrySettingRow.value) || 'Syria').trim();
  const countryMapAr = {
    'syria': 'سوريا', 'سوريا': 'سوريا',
    'lebanon': 'لبنان', 'لبنان': 'لبنان',
    'iraq': 'العراق', 'العراق': 'العراق',
    'jordan': 'الاردن', 'الأردن': 'الاردن', 'الاردن': 'الاردن',
    'egypt': 'مصر', 'مصر': 'مصر',
    'turkey': 'تركيا', 'تركيا': 'تركيا',
    'saudi arabia': 'السعودية', 'السعودية': 'السعودية'
  };
  const countryDisplay = countryMapAr[rawCountry.toLowerCase()] || rawCountry;

  // قراءة المحافظات والمناطق وأسماء المراكز من صفحة Locations
  const locSheet = aSheet.getSheetByName('Locations');
  const locations = [];
  if (locSheet && locSheet.getLastRow() > 1) {
    const locVals = locSheet.getRange(2, 1, locSheet.getLastRow() - 1, Math.min(4, locSheet.getLastColumn())).getValues();
    locVals.forEach(r => {
      const gov = String(r[0] || '').trim();
      const region = String(r[1] || '').trim();
      const market = String(r[2] || '').trim();
      const siteType = String(r[3] || '').trim();
      if (gov || region || market) {
        locations.push({ gov: gov, region: region, market: market, siteType: siteType });
      }
    });
  }

  const readLookupList_ = (sheetName) => {
    const rows = marketingReadObjects_(aSheet.getSheetByName(sheetName));
    return rows
      .filter(r => String(r.active || 'yes').trim().toLowerCase() !== 'no')
      .map(r => String(r.name || r.adType || '').trim())
      .filter(Boolean);
  };

  return {
    status: 'success',
    campaigns: campaigns,
    ads: ads,
    currency: 'دولار أمريكي',
    country: countryDisplay,
    countryRaw: rawCountry,
    locations: locations,
    lookups: {
      projectDescriptions: readLookupList_('AdProjectDescriptions'),
      adTypes: readLookupList_('AdBrandTypes'),
      placements: readLookupList_('AdPlacements'),
      statusTypes: readLookupList_('AdStatusTypes'),
      paymentMethods: readLookupList_('AdPaymentMethods')
    }
  };
}
function saveAdsCampaign_(payload,emp) {
  marketingRequireManager_(emp); ensureMarketingSchema_(); payload=payload||{};
  const name=String(payload.name||'').trim(); if(!name) throw new Error('اسم الحملة مطلوب.');
  const start=marketingDateKey_(payload.startDate), end=marketingDateKey_(payload.endDate);
  if(start&&end&&end<start) throw new Error('تاريخ نهاية الحملة يجب أن يكون بعد تاريخ البداية.');
  const sheet=aSheet.getSheetByName(HAMWI_AD_CAMPAIGNS_SHEET_);const headers=marketingHeaderMap_(sheet).headers;
  const id='CMP-'+Utilities.getUuid();const now=new Date().toISOString();
  const row=headers.map(h=>({campaignId:id,name:name,objective:String(payload.objective||''),product:String(payload.product||''),channel:String(payload.channel||''),budgetUSD:Math.max(0,Number(payload.budgetUSD)||0),startDate:start,endDate:end,notes:String(payload.notes||''),status:'active',createdById:String(emp.id),createdByName:String(emp.name||''),createdAt:now,updatedAt:now}[h]??''));
  const lock=LockService.getScriptLock();if(!lock.tryLock(10000))throw new Error('الخادم مشغول، أعد المحاولة.');
  try{sheet.appendRow(row);SpreadsheetApp.flush();bumpDataVersion_('reports');return {status:'success',campaignId:id};}finally{lock.releaseLock();}
}
function saveAd_(payload,emp) {
  marketingRequireManager_(emp); ensureMarketingSchema_(); payload=payload||{};
  const centerName=String(payload.centerName||payload.adName||'').trim();
  const adType=String(payload.adType||'').trim();
  if(!centerName||!adType) throw new Error('اسم المركز ونوع الإعلان مطلوبان.');
  const requestDate=marketingDateKey_(payload.requestDate||payload.adDate);
  if(!requestDate) throw new Error('تاريخ الطلب مطلوب.');
  let campaignId=String(payload.campaignId||'').trim();
  const campaignName=String(payload.campaignName||'').trim();
  const campaignObjective=String(payload.campaignObjective||payload.objective||'').trim();
  const campaignBudgetRaw=payload.campaignBudgetUSD;
  const campaignBudget=Number(campaignBudgetRaw);
  let selectedCampaign=null;
  if(!campaignId){
    if(!campaignName) throw new Error('اسم الحملة الإعلانية مطلوب.');
    if(!campaignObjective) throw new Error('هدف الحملة مطلوب.');
    if(campaignBudgetRaw===undefined || campaignBudgetRaw===null || String(campaignBudgetRaw).trim()==='' || !Number.isFinite(campaignBudget) || campaignBudget<0) throw new Error('ميزانية الحملة بالدولار مطلوبة ويجب أن تكون صفرًا أو أكبر.');
  }
  if(campaignId){
    const campaignSheet=aSheet.getSheetByName(HAMWI_AD_CAMPAIGNS_SHEET_);
    const campaignRows=marketingReadObjects_(campaignSheet);
    selectedCampaign=campaignRows.find(c=>String(c.campaignId||'')===campaignId && String(c.status||'active')!=='archived');
    if(!selectedCampaign) throw new Error('الحملة المحددة غير موجودة أو مؤرشفة.');
    const allowedCampaignIds=marketingUserAllowedIds_(emp);
    if(allowedCampaignIds && !allowedCampaignIds.has(String(selectedCampaign.createdById||''))) throw new Error('لا تملك صلاحية ربط الإعلان بهذه الحملة.');
  }

  const dataUrls=[];
  if(Array.isArray(payload.imageDataUrls)){
    payload.imageDataUrls.forEach(u=>{ if(String(u||'').trim()) dataUrls.push(String(u).trim()); });
  }
  if(!dataUrls.length && String(payload.imageDataUrl||'').trim()){
    dataUrls.push(String(payload.imageDataUrl).trim());
  }

  const imageUrls=[];
  if(dataUrls.length){
    const folders=DriveApp.getFoldersByName('HAMWI_Ads_Images');
    const folder=folders.hasNext()?folders.next():DriveApp.createFolder('HAMWI_Ads_Images');
    for(let i=0;i<dataUrls.length;i++){
      const match=dataUrls[i].match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=]+)$/);
      if(!match) throw new Error('صيغة الصورة غير مدعومة.');
      const bytes=Utilities.base64Decode(match[2]);
      if(bytes.length>3*1024*1024) throw new Error('حجم الصورة يتجاوز 3MB.');
      const ext=match[1].split('/')[1].replace('jpeg','jpg');
      const blob=Utilities.newBlob(bytes,match[1],'COM_TM_AD_'+Date.now()+'_'+(i+1)+'.'+ext);
      const file=folder.createFile(blob);
      try{if(emp.username&&String(emp.username).indexOf('@')>0)file.addViewer(String(emp.username));}catch(e){}
      imageUrls.push(file.getUrl());
    }
  }

  const qty=Math.max(1,Math.floor(Number(payload.quantity??payload.adCount)||1));
  const areaSqm=Math.max(0,Number(payload.areaSqm)||0);
  const meterPrice=Math.max(0,Number(payload.meterPrice)||0);
  const unitPrice=Math.max(0,Number(payload.unitPrice)||0);
  const transportCost=Math.max(0,Number(payload.transportCost)||0);
  const rawTotal=Number(payload.totalCost??payload.spendUSD);
  const computedTotal=((unitPrice>0?unitPrice:(meterPrice*areaSqm))*qty)+transportCost;
  const totalCost=Number.isFinite(rawTotal)&&rawTotal>0?rawTotal:Math.max(0,computedTotal);

  const sheet=marketingEnsureHeaders_(HAMWI_ADS_SHEET_,HAMWI_AD_HEADERS_),headers=marketingHeaderMap_(sheet).headers;
  const id='AD-'+Utilities.getUuid(),now=new Date().toISOString();
  const values={
    adId:id,
    formCode:String(payload.formCode||'COM-TM-AD-F0201'),
    campaignId:campaignId,
    reach:payload.reach===undefined||payload.reach===null||String(payload.reach).trim()===''?'':Math.max(0,Math.floor(Number(payload.reach)||0)),
    impressions:payload.impressions===undefined||payload.impressions===null||String(payload.impressions).trim()===''?'':Math.max(0,Math.floor(Number(payload.impressions)||0)),
    engagement:payload.engagement===undefined||payload.engagement===null||String(payload.engagement).trim()===''?'':Math.max(0,Math.floor(Number(payload.engagement)||0)),
    clicks:payload.clicks===undefined||payload.clicks===null||String(payload.clicks).trim()===''?'':Math.max(0,Math.floor(Number(payload.clicks)||0)),
    requestDate:requestDate,
    country:String(payload.country||'').trim(),
    governorate:String(payload.governorate||'').trim(),
    region:String(payload.region||'').trim(),
    centerName:centerName,
    centerType:String(payload.centerType||'').trim(),
    detailedAddress:String(payload.detailedAddress||'').trim(),
    projectDesc:String(payload.projectDesc||'').trim(),
    adType:adType,
    placement:String(payload.placement||'').trim(),
    adStatusType:String(payload.adStatusType||'').trim(),
    vendorCompany:String(payload.vendorCompany||'').trim(),
    paymentMethod:String(payload.paymentMethod||'كاش').trim(),
    executionDays:Math.max(1,Math.floor(Number(payload.executionDays)||1)),
    material:String(payload.material||'').trim(),
    dimensions:String(payload.dimensions||'').trim(),
    areaSqm:areaSqm,
    meterPrice:meterPrice,
    quantity:qty,
    unitPrice:unitPrice,
    totalCost:totalCost,
    currency:String(payload.currency||'دولار أمريكي').trim(),
    transportCost:transportCost,
    imageUrl:imageUrls[0]||'',
    imageUrlsJson:JSON.stringify(imageUrls),
    notes:String(payload.notes||'').trim(),
    status:'active',
    createdById:String(emp.id),
    createdByName:String(emp.name||''),
    createdAt:now,
    updatedAt:now
  };
  const lock=LockService.getScriptLock();if(!lock.tryLock(10000))throw new Error('الخادم مشغول، أعد المحاولة.');
  try{
    if(!campaignId){
      const campaignSheet=marketingEnsureHeaders_(HAMWI_AD_CAMPAIGNS_SHEET_,HAMWI_AD_CAMPAIGN_HEADERS_);
      const campaignInfo=marketingHeaderMap_(campaignSheet);
      const campaignRows=marketingReadObjects_(campaignSheet);
      const nameKey=campaignName.toLocaleLowerCase();
      const existing=campaignRows.find(c=>String(c.name||'').trim().toLocaleLowerCase()===nameKey && String(c.createdById||'')===String(emp.id||'') && String(c.status||'active')!=='archived');
      if(existing){
        const oldObjective=String(existing.objective||'').trim();
        const oldBudget=Number(existing.budgetUSD)||0;
        if(oldObjective!==campaignObjective || Math.abs(oldBudget-campaignBudget)>0.009){
          throw new Error('يوجد حملة بنفس الاسم ولكن بهدف أو ميزانية مختلفة. استخدم اسمًا مختلفًا أو صحّح بيانات الحملة.');
        }
        campaignId=String(existing.campaignId||'');
      } else {
        campaignId='CMP-'+Utilities.getUuid();
        const campaignNow=new Date().toISOString();
        const campaignValues={
          campaignId:campaignId,name:campaignName,objective:campaignObjective,
          product:String(payload.projectDesc||''),channel:String(payload.adType||payload.placement||''),
          budgetUSD:campaignBudget,startDate:requestDate,endDate:'',notes:'تم إنشاء الحملة تلقائيًا من طلب تنفيذ إعلان.',
          status:'active',createdById:String(emp.id),createdByName:String(emp.name||''),createdAt:campaignNow,updatedAt:campaignNow
        };
        campaignSheet.appendRow(campaignInfo.headers.map(h=>campaignValues[h]===undefined?'':campaignValues[h]));
      }
    }
    values.campaignId=campaignId;
    const row=headers.map(h=>values[h]===undefined?'':values[h]);
    sheet.appendRow(row);
    SpreadsheetApp.flush();
    bumpDataVersion_('reports');
    return {status:'success',adId:id,campaignId:campaignId,imageUrl:values.imageUrl,imageUrls:imageUrls};
  }finally{lock.releaseLock();}
}

function archiveAdsRecord_(payload,emp) {
  marketingRequireManager_(emp);ensureMarketingSchema_();const id=String(payload&&payload.adId||'').trim();if(!id)throw new Error('معرّف الإعلان غير صالح.');
  const sh=aSheet.getSheetByName(HAMWI_ADS_SHEET_),info=marketingHeaderMap_(sh);if(info.map.adId===undefined||info.map.status===undefined)throw new Error('بنية سجل الإعلانات غير مكتملة.');
  if(sh.getLastRow()<2) throw new Error('الإعلان غير موجود.');
  const data=sh.getRange(2,1,sh.getLastRow()-1,info.headers.length).getValues();
  for(let i=0;i<data.length;i++){if(String(data[i][info.map.adId])===id){const allowed=marketingUserAllowedIds_(emp);if(allowed&&!allowed.has(String(data[i][info.map.createdById]||'')))throw new Error('لا تملك صلاحية أرشفة هذا الإعلان.');sh.getRange(i+2,info.map.status+1).setValue('archived');sh.getRange(i+2,info.map.updatedAt+1).setValue(new Date().toISOString());bumpDataVersion_('reports');return {status:'success'};}}
  throw new Error('الإعلان غير موجود.');
}
function marketingIsLebanonReport_(r) {
  const country=String(r.country||'').trim().toLowerCase();
  if(country==='lebanon' || country==='لبنان') return true;
  if(country && country!=='lebanon' && country!=='لبنان') return false;
  const gov=String(r.governorate||'').trim();
  if(/دمشق|سوريا|سورية/i.test(gov) || HAMWI_SYRIA_GOVS_.indexOf(gov)>=0)return false;
  const locations=aSheet.getSheetByName('Locations');
  if(locations&&locations.getLastRow()>1){const known=locations.getRange(2,1,locations.getLastRow()-1,1).getValues().flat().map(x=>String(x||'').trim());if(known.indexOf(gov)>=0)return true;}
  return HAMWI_LEBANON_GOVS_.indexOf(gov)>=0;
}
function marketingBetween_(key,from,to){return !!key && (!from||key>=from) && (!to||key<=to);}
function marketingCurrencyIsUsd_(currency) {
  const value = String(currency || '').trim().toUpperCase();
  return ['USD','US$','$','دولار أمريكي','الدولار الأمريكي','دولار'].indexOf(value) >= 0;
}

function marketingSaleCountsAsUsdCash_(sale) {
  const payment = String(sale && sale.paymentMethod || 'cash').trim().toLowerCase();
  return payment === 'cash' && marketingCurrencyIsUsd_(sale && sale.currency);
}
function marketingSummarizeReports_(reports) {
  const byGov={},byProduct={},byEvent={},byCampaign={},byPoint={},bySiteType={},byCompetitorProduct={},bySampleItem={};
  let salesUSD=0,salesQuantity=0,competitorSalesUSD=0,competitorSalesQuantity=0;
  let tastingQuantity=0,sampleQuantity=0,giftQuantity=0,displayQuantity=0,unclassifiedExpenseQuantity=0,unclassifiedExpenseLines=0,weightedKg=0,weightedRows=0,unweightedRows=0,zeroPriceRows=0,competitorLines=0;
  let unverifiedCurrencyRows=0,nonCashRows=0,unverifiedCompetitorCurrencyRows=0;
  const weightSheet=aSheet.getSheetByName('Products');
  const productRows=weightSheet&&weightSheet.getLastRow()>1?weightSheet.getDataRange().getValues():[];
  const productWeights={};
  if(productRows.length){
    const h=productRows[0].map(x=>String(x||'').trim());
    const nameIdx=h.indexOf('product'),gramsIdx=h.indexOf('weightGrams');
    for(let i=1;i<productRows.length;i++){
      const n=String(productRows[i][nameIdx>=0?nameIdx:1]||'').trim();
      const g=Number(productRows[i][gramsIdx>=0?gramsIdx:-1])||0;
      if(n&&g>0)productWeights[n]=g;
    }
  }
  const locationSheet=aSheet.getSheetByName('Locations');
  const locationTypeMap={};
  if(locationSheet&&locationSheet.getLastRow()>1){
    const ldata=locationSheet.getDataRange().getValues(),lh=ldata[0].map(x=>String(x||'').trim());
    const marketIdx=lh.indexOf('market'),typeIdx=lh.indexOf('siteType');
    for(let i=1;i<ldata.length;i++){
      const market=String(ldata[i][marketIdx>=0?marketIdx:2]||'').trim();
      const siteType=String(typeIdx>=0&&ldata[i][typeIdx]||'').trim();
      if(market&&siteType)locationTypeMap[market]=siteType;
    }
  }
  const unclassifiedUsed={};
  reports.forEach(r=>{
    const gov=String(r.governorate||'غير محدد');
    const event=String(r.event||'غير محدد');
    const camp=String(r.campaign||'غير محدد');
    const point=String(r.market||r.region||'غير محدد');
    if(!byGov[gov])byGov[gov]={name:gov,reportCount:0,salesUSD:0};byGov[gov].reportCount++;
    if(!byEvent[event])byEvent[event]={name:event,reportCount:0,salesUSD:0};byEvent[event].reportCount++;
    if(!byCampaign[camp])byCampaign[camp]={name:camp,reportCount:0,salesUSD:0};byCampaign[camp].reportCount++;
    if(!byPoint[point])byPoint[point]={name:point,governorate:gov,reportCount:0,salesUSD:0};byPoint[point].reportCount++;
    const siteType=String(locationTypeMap[point]||'غير مصنف');
    if(siteType==='غير مصنف')unclassifiedUsed[point]=true;
    if(!bySiteType[siteType])bySiteType[siteType]={name:siteType,reportCount:0,salesUSD:0};bySiteType[siteType].reportCount++;
    (r.sales||[]).forEach(s=>{
      const qty=Number(s.quantity)||0,price=Number(s.price)||0,name=String(s.product||'غير محدد');
      const payment=String(s.paymentMethod||'cash').trim().toLowerCase();
      if(payment!=='cash'){nonCashRows++;return;}
      salesQuantity+=qty;
      if(price<=0)zeroPriceRows++;
      if(!byProduct[name])byProduct[name]={name:name,salesUSD:0,quantity:0,weightKg:0};
      byProduct[name].quantity+=qty;
      const g=Number(productWeights[name])||0;
      if(g>0){const kg=qty*g/1000;weightedKg+=kg;weightedRows++;byProduct[name].weightKg+=kg;}
      else if(qty)unweightedRows++;
      if(marketingSaleCountsAsUsdCash_(s)){
        const amount=qty*price;salesUSD+=amount;byProduct[name].salesUSD+=amount;
        byGov[gov].salesUSD+=amount;byEvent[event].salesUSD+=amount;byCampaign[camp].salesUSD+=amount;byPoint[point].salesUSD+=amount;bySiteType[siteType].salesUSD+=amount;
      } else {
        unverifiedCurrencyRows++;
      }
    });
    (r.salesOfCompetitor||[]).forEach(s=>{
      const qty=Number(s.quantity)||0,price=Number(s.price)||0,name=String(s.product||'غير محدد');
      const payment=String(s.paymentMethod||'cash').trim().toLowerCase();
      if(payment!=='cash')return;
      competitorSalesQuantity+=qty;competitorLines++;
      if(!byCompetitorProduct[name])byCompetitorProduct[name]={name:name,salesUSD:0,quantity:0};
      byCompetitorProduct[name].quantity+=qty;
      if(marketingSaleCountsAsUsdCash_(s)){const amount=qty*price;competitorSalesUSD+=amount;byCompetitorProduct[name].salesUSD+=amount;}
      else unverifiedCompetitorCurrencyRows++;
    });
    (r.expenses||[]).forEach(e=>{
      const qty=Number(e.quantity)||0,name=String(e.item||'مواد غير محددة');
      const method=String(e.paymentMethod||'').trim();
      if(method==='تذوق')tastingQuantity+=qty;
      else if(method==='عينات')sampleQuantity+=qty;
      else if(method==='هدايا')giftQuantity+=qty;
      else if(method==='عرض مستهلك')displayQuantity+=qty;
      else {unclassifiedExpenseQuantity+=qty;unclassifiedExpenseLines++;}
      if(!bySampleItem[name])bySampleItem[name]={name:name,quantity:0,tasting:0,samples:0,gifts:0,display:0,unclassified:0};
      bySampleItem[name].quantity+=qty;
      if(method==='تذوق')bySampleItem[name].tasting+=qty;
      else if(method==='عينات')bySampleItem[name].samples+=qty;
      else if(method==='هدايا')bySampleItem[name].gifts+=qty;
      else if(method==='عرض مستهلك')bySampleItem[name].display+=qty;
      else bySampleItem[name].unclassified+=qty;
    });
  });
  const sort=(obj,key)=>Object.keys(obj).map(k=>obj[k]).sort((a,b)=>(Number(b[key])||0)-(Number(a[key])||0));
  return {
    reportCount:reports.length,pointCount:Object.keys(byPoint).filter(k=>k!=='غير محدد').length,
    salesUSD:salesUSD,salesQuantity:salesQuantity,
    competitorSalesUSD:competitorSalesUSD,competitorSalesQuantity:competitorSalesQuantity,competitorLines:competitorLines,
    tastingQuantity:tastingQuantity,sampleQuantity:sampleQuantity,giftQuantity:giftQuantity,displayQuantity:displayQuantity,unclassifiedExpenseQuantity:unclassifiedExpenseQuantity,unclassifiedExpenseLines:unclassifiedExpenseLines,
    totalWeightKg:weightedRows?weightedKg:null,weightedSalesLines:weightedRows,unweightedSalesLines:unweightedRows,zeroPriceRows:zeroPriceRows,
    unverifiedCurrencyRows:unverifiedCurrencyRows,nonCashRows:nonCashRows,unverifiedCompetitorCurrencyRows:unverifiedCompetitorCurrencyRows,
    byGovernorate:sort(byGov,'salesUSD'),byProduct:sort(byProduct,'salesUSD'),
    byEvent:sort(byEvent,'reportCount'),byCampaign:sort(byCampaign,'salesUSD'),
    bySiteType:sort(bySiteType,'salesUSD'),unclassifiedLocations:Object.keys(unclassifiedUsed).length,
    topPoints:sort(byPoint,'salesUSD').slice(0,20),
    byCompetitorProduct:sort(byCompetitorProduct,'salesUSD'),bySampleItem:sort(bySampleItem,'quantity')
  };
}

function marketingSummarizeAds_(from,to,emp,filters) {
  filters=filters||{};
  const allowed=marketingUserAllowedIds_(emp);
  const campaigns=marketingReadObjects_(aSheet.getSheetByName(HAMWI_AD_CAMPAIGNS_SHEET_));
  const ads=marketingReadObjects_(aSheet.getSheetByName(HAMWI_ADS_SHEET_));
  const activeCampaigns=campaigns.filter(c=>String(c.status||'active')!=='archived'&&(!allowed||allowed.has(String(c.createdById||''))));
  const campaignMap={};
  activeCampaigns.forEach(c=>campaignMap[String(c.campaignId)]=c);
  const requestedCampaign=String(filters.campaignFilter||'').trim();
  const matchingAdCampaign= requestedCampaign ? activeCampaigns.find(c=>String(c.name||'').trim()===requestedCampaign) : null;
  const campaignFilterUnmatched=!!requestedCampaign&&!matchingAdCampaign;
  const rows=ads.filter(a=>{
    const date=marketingDateKey_(a.requestDate||a.adDate);
    if(String(a.status||'active')==='archived'||(allowed&&!allowed.has(String(a.createdById||'')))||!marketingBetween_(date,from,to)) return false;
    if(filters.govFilter && String(a.governorate||'').trim()!==String(filters.govFilter).trim()) return false;
    if(matchingAdCampaign && String(a.campaignId||'')!==String(matchingAdCampaign.campaignId)) return false;
    return true;
  });
  const byType={},byGov={},byProduct={};
  let count=0,spend=0,reach=0,impressions=0,engagement=0,clicks=0,unverifiedCurrencyRows=0;
  const metricAvailability={reach:false,impressions:false,engagement:false,clicks:false};
  rows.forEach(a=>{
    const qty=Math.max(0,Number(a.quantity!==undefined&&a.quantity!==''?a.quantity:a.adCount)||0);
    count+=qty;
    const currency=String(a.currency||'').trim();
    const rawSpend=Number(a.totalCost!==undefined&&a.totalCost!==''?a.totalCost:a.spendUSD)||0;
    const spendUsd=marketingCurrencyIsUsd_(currency)?rawSpend:0;
    if(rawSpend>0&&!marketingCurrencyIsUsd_(currency))unverifiedCurrencyRows++;
    spend+=spendUsd;
    ['reach','impressions','engagement','clicks'].forEach(key=>{
      if(a[key]!==undefined&&a[key]!==null&&String(a[key]).trim()!==''){
        metricAvailability[key]=true;
      }
    });
    reach+=Math.max(0,Number(a.reach)||0);
    impressions+=Math.max(0,Number(a.impressions)||0);
    engagement+=Math.max(0,Number(a.engagement)||0);
    clicks+=Math.max(0,Number(a.clicks)||0);
    const type=String(a.projectDesc||a.placement||'غير محدد');
    const gov=String(a.governorate||'غير محدد');
    const prod=String(a.product||a.adType||'غير محدد');
    [[byType,type],[byGov,gov],[byProduct,prod]].forEach(pair=>{
      if(!pair[0][pair[1]])pair[0][pair[1]]={name:pair[1],adCount:0,spendUSD:0};
      pair[0][pair[1]].adCount+=qty;
      pair[0][pair[1]].spendUSD+=spendUsd;
    });
  });
  const uniqueCampaigns=new Set(rows.map(a=>String(a.campaignId||'')).filter(x=>x&&campaignMap[x]));
  const unlinkedCampaignAds=rows.filter(a=>!String(a.campaignId||'').trim()).length;
  const byCampaign=Array.from(uniqueCampaigns).map(id=>{
    const campaign=campaignMap[id]||{};
    const campaignRows=rows.filter(a=>String(a.campaignId||'')===id);
    const campaignAdCount=campaignRows.reduce((sum,a)=>sum+Math.max(0,Number(a.quantity!==undefined&&a.quantity!==''?a.quantity:a.adCount)||0),0);
    const campaignSpend=campaignRows.reduce((sum,a)=>{
      const currency=String(a.currency||'').trim();
      const cost=Number(a.totalCost!==undefined&&a.totalCost!==''?a.totalCost:a.spendUSD)||0;
      return sum+(marketingCurrencyIsUsd_(currency)?cost:0);
    },0);
    return {campaignId:id,name:String(campaign.name||'حملة بدون اسم'),adCount:campaignAdCount,spendUSD:campaignSpend,budgetUSD:Math.max(0,Number(campaign.budgetUSD)||0),startDate:marketingDateKey_(campaign.startDate),endDate:marketingDateKey_(campaign.endDate)};
  }).sort((a,b)=>b.adCount-a.adCount);
  const sort=obj=>Object.keys(obj).map(k=>obj[k]).sort((a,b)=>b.adCount-a.adCount);
  return {
    adCount:count,campaignCount:uniqueCampaigns.size,adRecords:rows.length,spendUSD:spend,
    reach:reach,impressions:impressions,engagement:engagement,clicks:clicks,
    unverifiedCurrencyRows:unverifiedCurrencyRows,unlinkedCampaignAds:unlinkedCampaignAds,metricAvailability:metricAvailability,campaignFilterUnmatched:campaignFilterUnmatched,
    byType:sort(byType),byGovernorate:sort(byGov),byProduct:sort(byProduct),byCampaign:byCampaign,
    campaigns:activeCampaigns.filter(c=>uniqueCampaigns.has(String(c.campaignId))),
    rows:rows.slice(0,250).map(a=>Object.assign({},a,{
      adDate:marketingDateKey_(a.requestDate||a.adDate),
      requestDate:marketingDateKey_(a.requestDate||a.adDate),
      campaignName:(campaignMap[String(a.campaignId)]||{}).name||''
    }))
  };
}
function marketingCountUnverifiedProductPrices_() {
  const sheet=aSheet.getSheetByName('Products');
  if(!sheet||sheet.getLastRow()<2)return 0;
  const info=marketingHeaderMap_(sheet);
  if(info.map.product===undefined||info.map.price===undefined||info.map.currency===undefined)return 0;
  const rows=sheet.getRange(2,1,sheet.getLastRow()-1,sheet.getLastColumn()).getValues();
  return rows.filter(r=>String(r[info.map.product]||'').trim()&&(Number(r[info.map.price])||0)>0&&!marketingCurrencyIsUsd_(r[info.map.currency])).length;
}

function marketingSummarizeOperationalExpenses_(from,to) {
  const sheet=aSheet.getSheetByName(EXPENSES_INDEX_SHEET_NAME);
  const result={approvedUSD:0,draftUSD:0,rejectedUSD:0,approvedCount:0,draftCount:0,rejectedCount:0,unverifiedCurrencyRows:0,rows:[]};
  if(!sheet||sheet.getLastRow()<2)return result;
  const info=marketingHeaderMap_(sheet),dateCol=info.map['التاريخ'],govCol=info.map['المحافظة'],amountCol=info.map['الإجمالي'],statusCol=info.map['الحالة'],currencyCol=info.map.currency;
  const data=sheet.getRange(2,1,sheet.getLastRow()-1,sheet.getLastColumn()).getValues();
  data.forEach(r=>{
    const date=expensesDateKey_(dateCol===undefined?'':r[dateCol]);if(!marketingBetween_(date,from,to))return;
    const gov=String(govCol===undefined?'':r[govCol]||'');
    if(inferMarketingCountry_(gov)!=='Lebanon')return;
    const currency=String(currencyCol===undefined?'UNVERIFIED':r[currencyCol]||'UNVERIFIED').toUpperCase();
    if(!marketingCurrencyIsUsd_(currency)){result.unverifiedCurrencyRows++;return;}
    const amount=Number(amountCol===undefined?0:r[amountCol])||0;
    const status=String(statusCol===undefined?'مسودة':r[statusCol]||'مسودة');
    if(status===EXPENSES_STATUS_APPROVED){result.approvedUSD+=amount;result.approvedCount++;}
    else if(status===EXPENSES_STATUS_REJECTED){result.rejectedUSD+=amount;result.rejectedCount++;}
    else {result.draftUSD+=amount;result.draftCount++;}
    result.rows.push({date:date,governorate:gov,amountUSD:amount,status:status});
  });
  return result;
}

function marketingPreviousRange_(from,to,periodType) {
  const f=new Date(from+'T12:00:00Z'),t=new Date(to+'T12:00:00Z');
  const type=String(periodType||'custom');
  if(type==='daily'){
    const p=new Date(f);p.setUTCDate(p.getUTCDate()-1);const k=marketingDateKey_(p);return {from:k,to:k};
  }
  if(type==='weekly'){
    const p1=new Date(f),p2=new Date(t);p1.setUTCDate(p1.getUTCDate()-7);p2.setUTCDate(p2.getUTCDate()-7);return {from:marketingDateKey_(p1),to:marketingDateKey_(p2)};
  }
  if(type==='monthly'){
    const pTo=new Date(f.getTime()-86400000);
    const pFrom=new Date(Date.UTC(pTo.getUTCFullYear(),pTo.getUTCMonth(),1));
    return {from:marketingDateKey_(pFrom),to:marketingDateKey_(pTo)};
  }
  if(type==='yearly'){
    const year=f.getUTCFullYear()-1;
    return {from:year+'-01-01',to:year+'-12-31'};
  }
  const span=Math.round((t-f)/86400000)+1;
  const pTo=new Date(f.getTime()-86400000),pFrom=new Date(pTo.getTime()-(span-1)*86400000);
  return {from:marketingDateKey_(pFrom),to:marketingDateKey_(pTo)};
}
function marketingPercentChange_(current,previous) {
  const c=Number(current)||0,p=Number(previous)||0;
  if(p>0)return Math.round(((c-p)/p)*1000)/10;
  return c>0?null:0;
}
function getMarketingReportData_(payload,emp) {
  marketingRequireManager_(emp);ensureMarketingSchema_();payload=payload||{};
  const from=marketingDateKey_(payload.dateFrom),to=marketingDateKey_(payload.dateTo);
  if(!from||!to||to<from)throw new Error('حدد فترة تقرير صحيحة.');
  const periodType=String(payload.periodType||'custom');
  const all=getReports(emp.id,emp.systemRole,emp.name,'all');
  const scopedAll=(Array.isArray(all)?all:[]).filter(r=>typeof isReportInManagerScope_==='function'?isReportInManagerScope_(r,emp):true);
  const eligible=scopedAll.filter(marketingIsLebanonReport_);
  const filters={campaignFilter:String(payload.campaignFilter||'').trim(),govFilter:String(payload.govFilter||'').trim(),approvalFilter:String(payload.approvalFilter||'all').trim()};
  const matchesReportFilters = r => {
    if(filters.campaignFilter && String(r.campaign||'').trim()!==filters.campaignFilter) return false;
    if(filters.govFilter && String(r.governorate||'').trim()!==filters.govFilter) return false;
    if(filters.approvalFilter==='approved') { const st=String(r.approvalStatus||'').trim().toLowerCase(); if(st!=='approved'&&st!=='معتمد') return false; }
    return true;
  };
  const currentReports=eligible.filter(r=>marketingBetween_(marketingDateKey_(r.date),from,to)&&matchesReportFilters(r));
  const reportSummary=marketingSummarizeReports_(currentReports);
  const ads=marketingSummarizeAds_(from,to,emp,filters);
  const operatingExpenses=marketingSummarizeOperationalExpenses_(from,to);
  const unverifiedProductPrices=marketingCountUnverifiedProductPrices_();
  const prevRange=marketingPreviousRange_(from,to,periodType),prevFrom=prevRange.from,prevTo=prevRange.to;
  const prevReports=eligible.filter(r=>marketingBetween_(marketingDateKey_(r.date),prevFrom,prevTo)&&matchesReportFilters(r));
  const prevR=marketingSummarizeReports_(prevReports),prevA=marketingSummarizeAds_(prevFrom,prevTo,emp,filters);
  const prevExpenses=marketingSummarizeOperationalExpenses_(prevFrom,prevTo);
  const summary={
    reportCount:reportSummary.reportCount,pointCount:reportSummary.pointCount,
    salesUSD:reportSummary.salesUSD,salesQuantity:reportSummary.salesQuantity,
    competitorSalesUSD:reportSummary.competitorSalesUSD,competitorSalesQuantity:reportSummary.competitorSalesQuantity,
    tastingQuantity:reportSummary.tastingQuantity,sampleQuantity:reportSummary.sampleQuantity,giftQuantity:reportSummary.giftQuantity,displayQuantity:reportSummary.displayQuantity,unclassifiedExpenseQuantity:reportSummary.unclassifiedExpenseQuantity,unclassifiedExpenseLines:reportSummary.unclassifiedExpenseLines,totalWeightKg:reportSummary.totalWeightKg,
    approvedExpensesUSD:operatingExpenses.approvedUSD,draftExpensesUSD:operatingExpenses.draftUSD,rejectedExpensesUSD:operatingExpenses.rejectedUSD,unverifiedExpenseCurrencyRows:operatingExpenses.unverifiedCurrencyRows,
    adCount:ads.adCount,campaignCount:ads.campaignCount,adRecords:ads.adRecords,adSpendUSD:ads.spendUSD,unverifiedAdCurrencyRows:ads.unverifiedCurrencyRows,unlinkedCampaignAds:ads.unlinkedCampaignAds,
    reach:ads.reach,impressions:ads.impressions,engagement:ads.engagement,clicks:ads.clicks,adMetricAvailability:ads.metricAvailability
  };
  const previous={
    reportCount:prevR.reportCount,pointCount:prevR.pointCount,salesUSD:prevR.salesUSD,salesQuantity:prevR.salesQuantity,
    competitorSalesUSD:prevR.competitorSalesUSD,competitorSalesQuantity:prevR.competitorSalesQuantity,
    unverifiedCurrencyRows:prevR.unverifiedCurrencyRows,unverifiedExpenseCurrencyRows:prevExpenses.unverifiedCurrencyRows,
    approvedExpensesUSD:prevExpenses.approvedUSD,adCount:prevA.adCount,campaignCount:prevA.campaignCount,adSpendUSD:prevA.spendUSD,unverifiedAdCurrencyRows:prevA.unverifiedCurrencyRows
  };
  const comparisons={
    reportCount:marketingPercentChange_(summary.reportCount,previous.reportCount),
    salesUSD:(reportSummary.unverifiedCurrencyRows||prevR.unverifiedCurrencyRows)?null:marketingPercentChange_(summary.salesUSD,previous.salesUSD),
    competitorSalesUSD:(reportSummary.unverifiedCompetitorCurrencyRows||prevR.unverifiedCompetitorCurrencyRows)?null:marketingPercentChange_(summary.competitorSalesUSD,previous.competitorSalesUSD),
    adCount:marketingPercentChange_(summary.adCount,previous.adCount),
    campaignCount:marketingPercentChange_(summary.campaignCount,previous.campaignCount),
    adSpendUSD:(summary.unverifiedAdCurrencyRows||previous.unverifiedAdCurrencyRows)?null:marketingPercentChange_(summary.adSpendUSD,previous.adSpendUSD),
    approvedExpensesUSD:(operatingExpenses.unverifiedCurrencyRows||prevExpenses.unverifiedCurrencyRows)?null:marketingPercentChange_(summary.approvedExpensesUSD,previous.approvedExpensesUSD)
  };
  const quality=[];
  if(reportSummary.zeroPriceRows)quality.push('يوجد '+reportSummary.zeroPriceRows+' سطر مبيعات بسعر صفر أو فارغ؛ راجعها قبل اعتماد الإيراد.');
  if(unverifiedProductPrices)quality.push('يوجد '+unverifiedProductPrices+' سعرًا أساسيًا في Products لم تُؤكد عملته USD؛ راجع عمود currency قبل الاعتماد على الأسعار الجديدة.');
  if(reportSummary.unverifiedCurrencyRows)quality.push('يوجد '+reportSummary.unverifiedCurrencyRows+' سطر مبيعات بعملة غير مؤكدة؛ لم تُحتسب قيمته ضمن إجمالي USD. راجع عمود currency في sales وحدد USD بعد التأكد.');
  if(reportSummary.nonCashRows)quality.push('يوجد '+reportSummary.nonCashRows+' سطر مبيعات غير نقدي؛ استُبعد من محصلة النقدي وفق إعداد all_cash.');
  if(reportSummary.unverifiedCompetitorCurrencyRows)quality.push('يوجد '+reportSummary.unverifiedCompetitorCurrencyRows+' سطر مبيعات منافس بعملة غير مؤكدة؛ لم يُحتسب ضمن USD.');
  if(operatingExpenses.unverifiedCurrencyRows)quality.push('يوجد '+operatingExpenses.unverifiedCurrencyRows+' سجل مصروف بعملة غير مؤكدة؛ لم يُحتسب ضمن USD.');
  if(reportSummary.unweightedSalesLines)quality.push('يوجد '+reportSummary.unweightedSalesLines+' سطر مبيعات لمنتجات بلا وزن وحدة معرف؛ لا يمكن احتساب الوزن الإجمالي بدقة قبل استكمال Products.weightGrams.');
  if(reportSummary.unclassifiedLocations)quality.push('يوجد '+reportSummary.unclassifiedLocations+' موقعًا بلا تصنيف نوع الموقع (مول/سوبرماركت/متجر/أخرى) في Locations؛ ستظهر هذه النقاط ضمن غير مصنف.');
  if(reportSummary.unclassifiedExpenseLines)quality.push('يوجد '+reportSummary.unclassifiedExpenseLines+' بند مواد مصروفة دون تصنيف (تذوق/عينات/هدايا/عرض مستهلك)؛ تظهر كمواد غير مصنفة ولا تُضاف إلى فئة محددة قبل مراجعتها.');
  if(!reportSummary.competitorLines)quality.push('لا توجد سجلات مبيعات منافسين خلال الفترة المحددة.');
  if(!ads.adRecords)quality.push('لا توجد سجلات إعلانات خلال الفترة المحددة؛ أضف سجلات في مركز الإعلانات ليظهر عدد الإعلانات.');
  if(ads.unverifiedCurrencyRows)quality.push('يوجد '+ads.unverifiedCurrencyRows+' سجل إعلان بعملة غير مؤكدة؛ لم تُحتسب كلفته ضمن الإنفاق بالدولار.');
  if(ads.unlinkedCampaignAds)quality.push('يوجد '+ads.unlinkedCampaignAds+' سجل إعلان غير مربوط بحملة؛ لن يدخل في عدد الحملات المرتبطة. اربطه بحملة من مركز الإعلانات.');
  if(ads.campaignFilterUnmatched)quality.push('قيمة فلتر الحملة المختارة لا تطابق اسم حملة في مركز الإعلانات؛ تم إبقاء سجلات الإعلانات ضمن بقية المرشحات بدل إخفائها بالكامل.');
  if(ads.adRecords && !Object.keys(ads.metricAvailability||{}).some(k=>ads.metricAvailability[k]))quality.push('بيانات الوصول والمشاهدات والتفاعل والنقرات غير مدخلة في سجلات الإعلانات للفترة؛ ستظهر كغير متاحة بدلًا من صفر.');
  if(!currentReports.length)quality.push('لا توجد تقارير ميدانية لبنانية ضمن الفترة المحددة.');
  if(filters.approvalFilter==='approved') quality.push('تم تطبيق فلتر التقارير المعتمدة على التقارير التشغيلية؛ سجلات الإعلانات مستقلة ولا تحتوي حاليًا على حالة اعتماد مماثلة.');
  quality.push('تم عرض قيم المبيعات بالدولار وفق إعداد التقرير USD دون إجراء تحويل عملات على القيم الأصلية.');
  return {
    status:'success',country:'Lebanon',currency:'USD',periodType:periodType,dateFrom:from,dateTo:to,
    previousDateFrom:prevFrom,previousDateTo:prevTo,summary:summary,previous:previous,comparisons:comparisons,
    byGovernorate:reportSummary.byGovernorate,byProduct:reportSummary.byProduct,byEvent:reportSummary.byEvent,bySiteType:reportSummary.bySiteType,
    byCampaign:reportSummary.byCampaign,topPoints:reportSummary.topPoints,
    byCompetitorProduct:reportSummary.byCompetitorProduct,bySampleItem:reportSummary.bySampleItem,
    adsByType:ads.byType,adsByGovernorate:ads.byGovernorate,adsByProduct:ads.byProduct,adsByCampaign:ads.byCampaign,
    adsCampaigns:ads.campaigns,adsRows:ads.rows,operatingExpenses:operatingExpenses,adsMetricAvailability:ads.metricAvailability,
    qualityWarnings:quality,
    qualityMetrics:{zeroPriceRows:reportSummary.zeroPriceRows,unweightedSalesLines:reportSummary.unweightedSalesLines,weightedSalesLines:reportSummary.weightedSalesLines,totalWeightKg:reportSummary.totalWeightKg,competitorLines:reportSummary.competitorLines,unverifiedCurrencyRows:reportSummary.unverifiedCurrencyRows,unverifiedExpenseCurrencyRows:operatingExpenses.unverifiedCurrencyRows,unverifiedProductPrices:unverifiedProductPrices,unclassifiedExpenseLines:reportSummary.unclassifiedExpenseLines,unclassifiedExpenseQuantity:reportSummary.unclassifiedExpenseQuantity}
  };
}
// Google Slides is used as the render engine; slide geometry is 720x405 points (16:9).
function marketingAddText_(slide,text,x,y,w,h,opts) {
  opts=opts||{};
  const shape=slide.insertTextBox(String(text==null?'':text), Math.max(0,Number(x)||0), Math.max(0,Number(y)||0), Math.max(8,Number(w)||8), Math.max(8,Number(h)||8));
  try {
    const tr=shape.getText();
    if (!tr) return shape;
    try { tr.getTextStyle().setFontFamily('Arial').setFontSize(opts.size||13).setForegroundColor(opts.color||'#17283B').setBold(!!opts.bold); } catch (eStyle) {}
    try { tr.getParagraphStyle().setParagraphAlignment(opts.align||SlidesApp.ParagraphAlignment.END); } catch (eAlign) {}
  } catch (eText) {}
  return shape;
}
function marketingAddRect_(slide,x,y,w,h,color) {
  const sh=slide.insertShape(SlidesApp.ShapeType.RECTANGLE,x,y,w,h);
  try { sh.getFill().setSolidFill(color || '#FFFFFF'); } catch (e1) {}
  // نفس آلية التقارير التنفيذية: getBorder وليس getLine
  try { sh.getBorder().setTransparent(); } catch (e2) {}
  return sh;
}
function marketingPeriodLabel_(periodType) {
  return ({daily:'يومي',weekly:'أسبوعي',monthly:'شهري',yearly:'سنوي'})[String(periodType||'')]||'مخصص';
}
function marketingNewSlide_(pres,title,subtitle) {
  const slide=pres.appendSlide(SlidesApp.PredefinedLayout.BLANK);
  slide.getBackground().setSolidFill('#F4F6F8');
  marketingAddRect_(slide,0,0,720,18,'#0C253B');
  marketingAddText_(slide,title,35,27,650,38,{size:23,bold:true,color:'#0C253B'});
  if(subtitle)marketingAddText_(slide,subtitle,35,66,650,22,{size:9,color:'#64748B'});
  marketingAddRect_(slide,35,96,650,3,'#C6A15B');
  marketingAddText_(slide,'HAMWI  |  تقرير تشغيلي · لبنان · USD',35,382,650,14,{size:7,color:'#64748B'});
  return slide;
}
function marketingAddKpi_(slide,x,y,label,value,color,w) {
  const width=w||150;
  marketingAddRect_(slide,x,y,width,72,'#FFFFFF');
  marketingAddRect_(slide,x,y,width,4,color||'#C6A15B');
  marketingAddText_(slide,label,x+8,y+9,width-16,20,{size:9,color:'#64748B',bold:true});
  marketingAddText_(slide,value,x+8,y+31,width-16,32,{size:18,color:'#0C253B',bold:true});
}
function marketingMoney_(n) { return Number(n||0).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})+' USD'; }
function marketingChangeLabel_(n) {
  if(n===null||n===undefined)return 'جديد · لا توجد قاعدة مقارنة';
  const v=Number(n)||0;return (v>0?'+':'')+v.toLocaleString('en-US')+'%';
}
function marketingTableText_(rows,limit,valueKey) {
  if(!rows||!rows.length)return 'لا توجد بيانات مسجلة ضمن الفترة.';
  return rows.slice(0,limit||12).map((r,i)=>{
    const count=r.reportCount!==undefined?'تقارير: '+r.reportCount:(r.adCount!==undefined?'إعلانات: '+r.adCount:(r.quantity!==undefined?'كمية: '+Number(r.quantity).toLocaleString('en-US'):''));
    let amount='';
    if(valueKey==='salesUSD')amount='مبيعات: '+marketingMoney_(r.salesUSD);
    else if(valueKey==='spendUSD')amount='إنفاق: '+marketingMoney_(r.spendUSD);
    const weight=Number(r.weightKg)>0?' · وزن: '+Number(r.weightKg).toLocaleString('en-US',{maximumFractionDigits:2})+' كغ':'';
    return String(i+1)+'. '+String(r.name||'غير محدد')+'  |  '+count+(amount?'  |  '+amount:'')+weight;
  }).join('\n');
}
function marketingDriveFileIdFromUrl_(url) {
  const value = String(url || '').trim();
  const byPath = value.match(/\/d\/([A-Za-z0-9_-]{10,})/);
  if (byPath) return byPath[1];
  const byQuery = value.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
  return byQuery ? byQuery[1] : '';
}
function marketingInsertAdImage_(slide, imageUrl, x, y, width, height, caption) {
  const fileId = marketingDriveFileIdFromUrl_(imageUrl);
  if (!fileId) return false;
  try {
    const blob = DriveApp.getFileById(fileId).getBlob();
    const image = slide.insertImage(blob, x, y, width, height);
    image.setDescription(String(caption || 'HAMWI Ad Image'));
    return true;
  } catch (e) {
    return false;
  }
}

function buildMarketingSlides_(data,periodType) {
  const pres=(typeof createSlidesPresentationSafe_==='function'?createSlidesPresentationSafe_:SlidesApp.create)('HAMWI '+marketingPeriodLabel_(periodType)+' Report '+data.dateFrom+' to '+data.dateTo);
  const cover=pres.getSlides()[0];
  cover.getPageElements().forEach(e=>e.remove());
  cover.getBackground().setSolidFill('#0C253B');
  marketingAddRect_(cover,0,0,720,15,'#C6A15B');
  marketingAddText_(cover,'HAMWI',52,66,610,42,{size:30,bold:true,color:'#C6A15B'});
  marketingAddText_(cover,'تقرير الأداء التشغيلي والتسويقي',52,130,615,62,{size:27,bold:true,color:'#FFFFFF'});
  marketingAddText_(cover,'لبنان  |  '+marketingPeriodLabel_(periodType)+'  |  '+data.dateFrom+' — '+data.dateTo,52,208,615,32,{size:14,color:'#E5E7EB'});
  marketingAddText_(cover,'المبيعات النقدية · الترويج · التذوق · الإعلانات · الانتشار الجغرافي',52,260,615,45,{size:13,color:'#D6DEE7'});
  marketingAddText_(cover,'عملة التقرير: USD',52,335,615,24,{size:12,bold:true,color:'#C6A15B'});
  marketingAddText_(cover,'أُنشئ تلقائيًا من قاعدة بيانات HAMWI',52,365,615,18,{size:8,color:'#D6DEE7'});

  const s=data.summary||{},c=data.comparisons||{};
  let sl=marketingNewSlide_(pres,'الملخص التنفيذي','المؤشرات الأساسية ومقارنة الفترة السابقة');
  marketingAddKpi_(sl,35,118,'التقارير الميدانية',String(s.reportCount||0),'#C6A15B',150);
  marketingAddKpi_(sl,202,118,'المبيعات النقدية',marketingMoney_(s.salesUSD),'#16A36A',150);
  marketingAddKpi_(sl,369,118,'الكميات المباعة',Number(s.salesQuantity||0).toLocaleString('en-US'),'#2E79B9',150);
  marketingAddKpi_(sl,536,118,'عدد الإعلانات',Number(s.adCount||0).toLocaleString('en-US'),'#C06B42',150);
  marketingAddText_(sl,'نقاط فريدة: '+(s.pointCount||0)+'  |  حملات إعلانية: '+(s.campaignCount||0)+'  |  تذوق: '+(s.tastingQuantity||0)+'  |  عينات: '+(s.sampleQuantity||0)+'  |  هدايا: '+(s.giftQuantity||0)+'  |  عرض مستهلك: '+(s.displayQuantity||0)+'  |  الوزن: '+(s.totalWeightKg===null?'غير مكتمل':Number(s.totalWeightKg||0).toLocaleString('en-US',{maximumFractionDigits:2})+' كغ'),40,208,640,48,{size:10,bold:true});
  marketingAddText_(sl,'مقارنة الفترة السابقة ('+data.previousDateFrom+' إلى '+data.previousDateTo+')\nالمبيعات: '+marketingChangeLabel_(c.salesUSD)+'   ·   التقارير: '+marketingChangeLabel_(c.reportCount)+'   ·   الإعلانات: '+marketingChangeLabel_(c.adCount),40,252,640,72,{size:11,color:'#334155'});
  marketingAddText_(sl,'تنبيه: جميع القيم المالية معروضة بالدولار وفق إعداد التقرير، دون تحويل تلقائي للعملات.',40,335,640,28,{size:8,color:'#64748B'});

  sl=marketingNewSlide_(pres,'الانتشار الجغرافي ونوع الموقع','التوزيع حسب المحافظة وتصنيف نقاط البيع');
  marketingAddText_(sl,'حسب المحافظة\n'+marketingTableText_(data.byGovernorate,9,'salesUSD'),42,118,308,245,{size:10});
  marketingAddText_(sl,'حسب نوع الموقع\n'+marketingTableText_(data.bySiteType,9,'salesUSD'),370,118,308,245,{size:10});

  sl=marketingNewSlide_(pres,'محصلات المنتجات','ترتيب المنتجات حسب قيمة المبيعات والكميات والوزن المتاح');
  marketingAddText_(sl,marketingTableText_(data.byProduct,14,'salesUSD'),42,118,635,245,{size:10});
  if(data.qualityMetrics&&data.qualityMetrics.unweightedSalesLines)marketingAddText_(sl,'ملاحظة: وزن بعض المنتجات غير متاح لعدم استكمال الوزن في Products.',42,350,635,22,{size:8,color:'#B45309'});

  sl=marketingNewSlide_(pres,'المسارات والأنشطة','عدد التقارير وقيمة المبيعات حسب نوع النشاط والحملة');
  marketingAddText_(sl,'حسب نوع النشاط\n'+marketingTableText_(data.byEvent,7,'salesUSD'),42,118,308,245,{size:10});
  marketingAddText_(sl,'حسب الحملة / العلامة\n'+marketingTableText_(data.byCampaign,7,'salesUSD'),370,118,308,245,{size:10});

  sl=marketingNewSlide_(pres,'محصلات الإعلانات','عدد الإعلانات الفعلي وسجلات التنفيذ والإنفاق المصرح به');
  marketingAddKpi_(sl,35,118,'عدد الإعلانات',String(s.adCount||0),'#C06B42',150);
  marketingAddKpi_(sl,202,118,'الحملات',String(s.campaignCount||0),'#C6A15B',150);
  marketingAddKpi_(sl,369,118,'سجلات التنفيذ',String(s.adRecords||0),'#2E79B9',150);
  marketingAddKpi_(sl,536,118,'الإنفاق',marketingMoney_(s.adSpendUSD),'#16A36A',150);
  marketingAddText_(sl,'حسب نوع الإعلان\n'+marketingTableText_(data.adsByType,7,'spendUSD'),42,218,308,145,{size:9});
  marketingAddText_(sl,'حسب المحافظة\n'+marketingTableText_(data.adsByGovernorate,7,'spendUSD'),370,218,308,145,{size:9});
  const adMetricAvailability=s.adMetricAvailability||{};
  const adMetricLabel=(key,label,value)=>label+': '+(adMetricAvailability[key]?Number(value||0).toLocaleString('en-US'):'غير مدخل');
  marketingAddText_(sl,[adMetricLabel('reach','الوصول',s.reach),adMetricLabel('impressions','المشاهدات',s.impressions),adMetricLabel('engagement','التفاعل',s.engagement),adMetricLabel('clicks','النقرات',s.clicks)].join('  |  '),42,365,635,14,{size:7,color:'#64748B'});

  sl=marketingNewSlide_(pres,'توثيق الإعلانات المنفذة','صور الحملات والإعلانات المرفوعة في مركز الإعلانات خلال الفترة');
  const adImages=(data.adsRows||[]).filter(a=>String(a.imageUrl||'').trim()).slice(0,4);
  if(!adImages.length){
    marketingAddText_(sl,'لا توجد صور إعلانات مرفوعة خلال الفترة المحددة. عند إضافة صورة إلى سجل الإعلان ستظهر هنا تلقائيًا.',42,150,635,85,{size:15,bold:true,color:'#64748B'});
  } else {
    const slots=[{x:38,y:116,w:304,h:108},{x:378,y:116,w:304,h:108},{x:38,y:246,w:304,h:108},{x:378,y:246,w:304,h:108}];
    adImages.forEach((ad,i)=>{
      const slot=slots[i];
      marketingAddRect_(sl,slot.x,slot.y,slot.w,slot.h,'#FFFFFF');
      const ok=marketingInsertAdImage_(sl,ad.imageUrl,slot.x+7,slot.y+7,slot.w-14,slot.h-14,ad.centerName||ad.campaignName||'إعلان HAMWI');
      if(!ok)marketingAddText_(sl,'تعذر تحميل صورة الإعلان',slot.x+12,slot.y+38,slot.w-24,28,{size:10,color:'#B91C1C'});
      marketingAddText_(sl,String(ad.centerName||ad.campaignName||'إعلان')+' · '+String(ad.adDate||''),slot.x,slot.y+slot.h+3,slot.w,16,{size:8,color:'#334155'});
    });
  }

  sl=marketingNewSlide_(pres,'المبيعات المنافسة والعينات','عرض مبيعات المنافس منفصلة عن مواد التذوق والعينات');
  marketingAddKpi_(sl,42,118,'مبيعات المنافس',marketingMoney_(s.competitorSalesUSD),'#C06B42',190);
  marketingAddKpi_(sl,265,118,'كمية المنافس',Number(s.competitorSalesQuantity||0).toLocaleString('en-US'),'#2E79B9',190);
  marketingAddKpi_(sl,488,118,'التذوق + العينات + الهدايا',Number((s.tastingQuantity||0)+(s.sampleQuantity||0)+(s.giftQuantity||0)).toLocaleString('en-US'),'#16A36A',190);
  marketingAddText_(sl,'منتجات المنافس\n'+marketingTableText_(data.byCompetitorProduct,7,'salesUSD'),42,218,308,145,{size:9});
  marketingAddText_(sl,'تصنيف المواد المصروفة\nتذوق: '+(s.tastingQuantity||0)+'  |  عينات: '+(s.sampleQuantity||0)+'  |  هدايا: '+(s.giftQuantity||0)+'  |  عرض مستهلك: '+(s.displayQuantity||0)+'  |  غير مصنف: '+(s.unclassifiedExpenseQuantity||0)+'\n\n'+marketingTableText_(data.bySampleItem,6,''),370,218,308,145,{size:8});

  sl=marketingNewSlide_(pres,'المصاريف التشغيلية','المصاريف المعتمدة منفصلة عن المسودات والمرفوضات');
  const ex=data.operatingExpenses||{};
  marketingAddKpi_(sl,42,128,'مصاريف معتمدة',marketingMoney_(ex.approvedUSD),'#16A36A',190);
  marketingAddKpi_(sl,265,128,'مصاريف مسودة',marketingMoney_(ex.draftUSD),'#C6A15B',190);
  marketingAddKpi_(sl,488,128,'مصاريف مرفوضة',marketingMoney_(ex.rejectedUSD),'#C06B42',190);
  marketingAddText_(sl,'عدد السجلات المعتمدة: '+(ex.approvedCount||0)+'  |  المسودات: '+(ex.draftCount||0)+'  |  المرفوضة: '+(ex.rejectedCount||0),42,235,635,38,{size:12,bold:true});
  marketingAddText_(sl,'لا تُجمع مواد التذوق والهدايا مع المصاريف النقدية التشغيلية في هذا المؤشر.',42,292,635,35,{size:9,color:'#64748B'});

  sl=marketingNewSlide_(pres,'أعلى نقاط الأداء','أعلى النقاط حسب المبيعات النقدية المسجلة');
  marketingAddText_(sl,marketingTableText_(data.topPoints,14,'salesUSD'),42,118,635,245,{size:10});

  sl=marketingNewSlide_(pres,'جودة البيانات والتنبيهات','ملاحظات يجب مراجعتها قبل اعتماد التقرير');
  marketingAddText_(sl,(data.qualityWarnings||[]).map((x,i)=>(i+1)+'. '+x).join('\n'),42,118,635,235,{size:10});
  marketingAddText_(sl,'ملاحظة وزن: لا يظهر إجمالي الوزن بالكيلو إلا بعد إدخال وزن الوحدة (weightGrams) للمنتجات في ورقة Products.',42,345,635,28,{size:8,color:'#64748B'});
  pres.saveAndClose();
  return pres.getId();
}
function createSlidesPresentationSafe_(title) {
  try {
    return SlidesApp.create(String(title || 'HAMWI Report'));
  } catch (e) {
    const msg = String(e && e.message || e);
    if (/permission|presentations|authorization|authorize|does not have permission/i.test(msg)) {
      throw new Error('نقص تفويض Google Slides. شغّل AUTHORIZE_SLIDES_AND_DRIVE من محرر Apps Script بحساب مالك النشر ثم Deploy نسخة جديدة (Execute as: Me). التفاصيل: ' + msg);
    }
    throw e;
  }
}

function generateMarketingPptx_(payload, emp) {
  marketingRequireManager_(emp);
  payload = payload || {};
  const periodType = String(payload.periodType || 'custom');
  const data = getMarketingReportData_(payload, emp);
  if (!data || data.status !== 'success') {
    throw new Error((data && data.message) || 'تعذر تجهيز بيانات التقرير.');
  }
  let slideId = '';
  try {
    slideId = buildMarketingSlides_(data, periodType);
  } catch (e) {
    throw new Error('تعذر بناء شرائح Google Slides: ' + (e && e.message ? e.message : 'خطأ غير معروف'));
  }
  if (!slideId) throw new Error('تعذر إنشاء ملف الشرائح.');

  const DEFAULT_FOLDER_ID = '1Q1jEg74IPyMSOSI9fsmGyr80nMqTZgLd';
  const targetFolderId = String(
    payload.targetFolderId ||
    (PropertiesService.getScriptProperties().getProperty('EXEC_SLIDES_FOLDER_ID') || DEFAULT_FOLDER_ID)
  ).trim();
  try {
    if (targetFolderId) {
      const file = DriveApp.getFileById(slideId);
      const folder = DriveApp.getFolderById(targetFolderId);
      folder.addFile(file);
      const parents = file.getParents();
      while (parents.hasNext()) {
        const parent = parents.next();
        if (parent.getId() !== targetFolderId) {
          try { parent.removeFile(file); } catch (eRem) {}
        }
      }
    }
  } catch (eFolder) {}
  try {
    if (emp && emp.username && String(emp.username).indexOf('@') > 0) {
      DriveApp.getFileById(slideId).addViewer(String(emp.username));
    }
  } catch (eViewer) {}

  const slidesUrl = 'https://docs.google.com/presentation/d/' + encodeURIComponent(slideId) + '/edit';
  const title = 'HAMWI_Report_Lebanon_' + data.dateFrom + '_' + data.dateTo;
  let pptxExport = null;
  if (payload.exportPptx !== false && typeof execSlidesExportPptx_ === 'function') {
    try { pptxExport = execSlidesExportPptx_(slideId, title, targetFolderId, emp); } catch (ePptx) { pptxExport = null; }
  }
  return {
    status: 'success',
    presentationId: slideId,
    url: slidesUrl,
    presentationUrl: slidesUrl,
    downloadUrl: (pptxExport && pptxExport.downloadUrl) || slidesUrl,
    openUrl: slidesUrl,
    fileId: (pptxExport && pptxExport.fileId) || slideId,
    fileName: (pptxExport && pptxExport.fileName) || (title + '.gslides'),
    title: title,
    periodType: periodType,
    mode: 'marketing-slides',
    exportMode: pptxExport ? 'pptx' : 'slides',
    currency: 'USD',
    slides: 11,
    folderId: targetFolderId,
    message: pptxExport
      ? 'تم إنشاء Google Slides وتجهيز ملف PowerPoint.'
      : 'تم إنشاء Google Slides بنجاح. (تصدير PowerPoint غير متاح حالياً — افتح العرض من الرابط)'
  };
}


// ===== v6 Executive Report compatibility layer (retained alongside Ads/Reporting Center) =====

/** ثيمات Google Slides حسب نوع الفترة */
function execSlideTheme_(periodType) {
  const t = String(periodType || 'daily').toLowerCase();
  if (t === 'weekly') {
    return {
      name: 'أسبوعي',
      primary: '#0F3D5E',
      accent: '#2DD4BF',
      soft: '#E6F7F5',
      dark: '#0B1C2C',
      gold: '#5EEAD4',
      card: '#FFFFFF',
      muted: '#64748B',
      coverSub: 'الملخص الأسبوعي للأداء الميداني'
    };
  }
  if (t === 'monthly') {
    return {
      name: 'شهري',
      primary: '#3B1D6D',
      accent: '#C4A35A',
      soft: '#F3EEFA',
      dark: '#1A1030',
      gold: '#E8C97A',
      card: '#FFFFFF',
      muted: '#6B7280',
      coverSub: 'التقرير الشهري التشغيلي والميداني'
    };
  }
  if (t === 'yearly') {
    return {
      name: 'سنوي',
      primary: '#064E3B',
      accent: '#F59E0B',
      soft: '#ECFDF5',
      dark: '#022C22',
      gold: '#FBBF24',
      card: '#FFFFFF',
      muted: '#64748B',
      coverSub: 'الملخص السنوي الاستراتيجي لفريق الترويج'
    };
  }
  // daily default — هوية HAMWI الخمري/الذهبي
  return {
    name: 'يومي',
    primary: '#6B1E2A',
    accent: '#C4A35A',
    soft: '#F7F3EE',
    dark: '#1F1215',
    gold: '#D4AF37',
    card: '#FFFFFF',
    muted: '#6B7280',
    coverSub: 'الملخص التنفيذي والنتائج التفصيلية'
  };
}

function execSlidesAddRect_(slide, x, y, w, h, color) {
  const safeW = Math.max(1, Number(w) || 1);
  const safeH = Math.max(1, Number(h) || 1);
  const sh = slide.insertShape(SlidesApp.ShapeType.RECTANGLE, Math.max(0, Number(x) || 0), Math.max(0, Number(y) || 0), safeW, safeH);
  try { sh.getFill().setSolidFill(String(color || '#FFFFFF')); } catch (e1) {}
  try { sh.getBorder().setTransparent(); } catch (e2) {}
  return sh;
}

function execSlidesAddText_(slide, text, x, y, w, h, opts) {
  opts = opts || {};
  const safeW = Math.max(10, Number(w) || 10);
  const safeH = Math.max(10, Number(h) || 10);
  const safeX = Math.max(0, Number(x) || 0);
  const safeY = Math.max(0, Number(y) || 0);
  const box = slide.insertShape(SlidesApp.ShapeType.TEXT_BOX, safeX, safeY, safeW, safeH);
  try {
    // بعض الأشكال/العناصر الافتراضية لا تدعم النص — نتجاهلها بأمان
    if (!box || typeof box.getText !== 'function') return box;
    const tr = box.getText();
    if (!tr || typeof tr.setText !== 'function') return box;
    tr.setText(String(text == null ? '' : text));
    try {
      const style = tr.getTextStyle();
      style.setFontFamily(opts.font || 'Arial');
      style.setFontSize(opts.size || 12);
      if (opts.color) style.setForegroundColor(opts.color);
      if (opts.bold) style.setBold(true);
    } catch (eStyle) {}
    try {
      const align = opts.align === 'center'
        ? (SlidesApp.ParagraphAlignment.CENTER)
        : (opts.align === 'start' ? SlidesApp.ParagraphAlignment.START : SlidesApp.ParagraphAlignment.END);
      tr.getParagraphStyle().setParagraphAlignment(align);
    } catch (eAlign) {}
  } catch (eText) {
    // لا تُسقط إنشاء العرض بسبب عنصر نص واحد
  }
  return box;
}

function execSlidesAddKpi_(slide, x, y, w, h, label, value, theme) {
  execSlidesAddRect_(slide, x, y, w, h, theme.card);
  execSlidesAddRect_(slide, x, y, w, 5, theme.accent);
  execSlidesAddText_(slide, value, x + 8, y + 18, w - 16, 36, {
    size: 22, bold: true, color: theme.primary, align: 'center'
  });
  execSlidesAddText_(slide, label, x + 8, y + 58, w - 16, 28, {
    size: 11, color: theme.muted, align: 'center'
  });
}

/**
 * إنشاء عرض Google Slides كامل برمجياً — تصميم مختلف لكل فترة
 * (يومي / أسبوعي / شهري / سنوي)
 */
function buildExecutiveSlidesProgrammatic_(slideData, periodType, currencySymbol) {
  const d = slideData || {};
  const theme = execSlideTheme_(periodType);
  const cur = String(currencySymbol || d.currencySymbol || '$');
  const periodLabel = String(d.periodLabel || theme.name);
  const title = String(d.presentationTitle || ('تقرير الترويج ' + theme.name + ' — HAMWI'));

  const pres = (typeof SlidesApp !== 'undefined')
    ? SlidesApp.create(title)
    : null;
  if (!pres) throw new Error('SlidesApp غير متاح في هذه البيئة');

  // تنظيف الشريحة الأولى من العناصر الافتراضية (Title placeholders) لتجنب أخطاء "has no text"
  try {
    const first = pres.getSlides()[0];
    first.getPageElements().forEach(function (el) {
      try { el.remove(); } catch (eRem) {}
    });
  } catch (eClear) {}

  // ---- 1) غلاف ----
  {
    const slide = pres.getSlides()[0];
    execSlidesAddRect_(slide, 0, 0, 720, 405, theme.primary);
    execSlidesAddRect_(slide, 0, 0, 14, 405, theme.accent);
    execSlidesAddText_(slide, 'HAMWI L.T.D.', 40, 70, 640, 28, {
      size: 16, color: theme.gold, bold: true, align: 'end'
    });
    execSlidesAddText_(slide, 'لبنان  |  قطاع الترويج والمبيعات', 40, 110, 640, 26, {
      size: 14, color: '#E5E7EB', align: 'end'
    });
    execSlidesAddText_(slide, 'تقرير الأداء التشغيلي والميداني', 40, 160, 640, 30, {
      size: 16, color: theme.soft, align: 'end'
    });
    execSlidesAddText_(slide, 'التقرير ' + theme.name + ' لعمل فريق الترويج', 40, 200, 640, 42, {
      size: 26, color: '#FFFFFF', bold: true, align: 'end'
    });
    execSlidesAddText_(slide, periodLabel + '  |  ' + theme.coverSub, 40, 255, 640, 28, {
      size: 13, color: theme.soft, align: 'end'
    });
    execSlidesAddRect_(slide, 0, 365, 720, 40, theme.accent);
    execSlidesAddText_(slide, 'الحموي ذ.م.م | HAMWI L.T.D.', 40, 372, 640, 26, {
      size: 13, color: theme.dark, bold: true, align: 'center'
    });
  }

  // ---- 2) مؤشرات ----
  {
    const slide = pres.appendSlide(SlidesApp.PredefinedLayout.BLANK);
    execSlidesAddRect_(slide, 0, 0, 720, 48, theme.primary);
    execSlidesAddText_(slide, 'المؤشرات الإجمالية — ' + periodLabel, 24, 10, 560, 30, {
      size: 16, color: '#FFFFFF', bold: true, align: 'end'
    });
    execSlidesAddText_(slide, 'HAMWI', 600, 12, 100, 26, {
      size: 12, color: theme.gold, bold: true, align: 'start'
    });
    const kpis = [
      [d.kpiPoints || d.points || '0', 'نقاط الترويج'],
      [d.kpiCash || d.totalCash || '0', 'محصلة البيع (' + cur + ')'],
      [d.kpiWeight || d.totalWeight || '0', 'محصلة البيع (كغ)'],
      [d.kpiTasting || d.tasting || '0', 'تذوق / عينات']
    ];
    kpis.forEach(function (k, i) {
      const x = 24 + i * 174;
      execSlidesAddKpi_(slide, x, 70, 164, 95, k[1], k[0], theme);
    });
    execSlidesAddText_(slide, 'ملخص المحصلات الرئيسية للفترة المحددة', 24, 185, 670, 24, {
      size: 12, color: theme.muted, align: 'end'
    });
    // geo row as text block
    const geoText = String(d.geoSummary || d.s3GeoText || '—');
    execSlidesAddRect_(slide, 24, 220, 672, 150, theme.soft);
    execSlidesAddText_(slide, 'التوزيع الجغرافي / النقاط', 36, 230, 640, 24, {
      size: 13, color: theme.primary, bold: true, align: 'end'
    });
    execSlidesAddText_(slide, geoText, 36, 260, 640, 95, {
      size: 12, color: theme.dark, align: 'end'
    });
  }

  // ---- 3) إيرادات ----
  {
    const slide = pres.appendSlide(SlidesApp.PredefinedLayout.BLANK);
    execSlidesAddRect_(slide, 0, 0, 720, 48, theme.primary);
    execSlidesAddText_(slide, 'تحليل الإيرادات النقدية', 24, 10, 670, 30, {
      size: 16, color: '#FFFFFF', bold: true, align: 'end'
    });
    execSlidesAddRect_(slide, 24, 70, 330, 120, theme.soft);
    execSlidesAddText_(slide, 'مجموع المولات', 36, 80, 300, 22, {
      size: 12, color: theme.muted, align: 'end'
    });
    execSlidesAddText_(slide, String(d.mallsSalesText || d.mallsRevenue || '0'), 36, 110, 300, 40, {
      size: 22, color: theme.primary, bold: true, align: 'end'
    });
    execSlidesAddRect_(slide, 366, 70, 330, 120, theme.soft);
    execSlidesAddText_(slide, 'الترويج والبيع غير المباشر', 378, 80, 300, 22, {
      size: 12, color: theme.muted, align: 'end'
    });
    execSlidesAddText_(slide, String(d.indirectSalesText || d.fieldRevenue || '0'), 378, 110, 300, 40, {
      size: 22, color: theme.primary, bold: true, align: 'end'
    });
    execSlidesAddText_(slide, String(d.s4TotalText || ('الإجمالي: ' + (d.kpiCash || '0') + ' ' + cur)), 24, 210, 670, 28, {
      size: 14, color: theme.dark, bold: true, align: 'end'
    });
    execSlidesAddText_(slide, String(d.revenueBreakdown || d.campaignBreakdown || ''), 24, 250, 670, 120, {
      size: 12, color: theme.dark, align: 'end'
    });
  }

  // ---- 4) جداول النقاط ----
  {
    const slide = pres.appendSlide(SlidesApp.PredefinedLayout.BLANK);
    execSlidesAddRect_(slide, 0, 0, 720, 48, theme.primary);
    execSlidesAddText_(slide, 'سجل النقاط التفصيلي', 24, 10, 670, 30, {
      size: 16, color: '#FFFFFF', bold: true, align: 'end'
    });
    const lines = [];
    const rows = Array.isArray(d.s6TableRows) ? d.s6TableRows : (Array.isArray(d.topPointsRows) ? d.topPointsRows : []);
    rows.slice(0, 10).forEach(function (r, i) {
      if (Array.isArray(r)) lines.push((i + 1) + '. ' + r.join('  |  '));
      else lines.push((i + 1) + '. ' + String(r));
    });
    if (!lines.length) lines.push('لا توجد نقاط مسجّلة في هذه الفترة.');
    execSlidesAddText_(slide, lines.join('\n'), 24, 70, 670, 300, {
      size: 12, color: theme.dark, align: 'end'
    });
  }

  // ---- 5) استخلاصات (+ شريحة إضافية للسنوي) ----
  {
    const slide = pres.appendSlide(SlidesApp.PredefinedLayout.BLANK);
    execSlidesAddRect_(slide, 0, 0, 720, 48, theme.primary);
    execSlidesAddText_(slide, 'استخلاصات الأداء', 24, 10, 670, 30, {
      size: 16, color: '#FFFFFF', bold: true, align: 'end'
    });
    const insights = [];
    ['summary1', 'summary2', 'summary3', 'summary4', 'summary5', 'summary6'].forEach(function (k) {
      if (d[k]) insights.push(String(d[k]));
    });
    if (Array.isArray(d.insights)) d.insights.forEach(function (x) { insights.push(String(x)); });
    if (!insights.length) insights.push('لا توجد استخلاصات كافية لهذه الفترة.');
    insights.slice(0, 6).forEach(function (t, i) {
      const y = 70 + i * 48;
      execSlidesAddRect_(slide, 24, y, 672, 42, theme.soft);
      execSlidesAddRect_(slide, 680, y, 10, 42, theme.accent);
      execSlidesAddText_(slide, (i + 1) + '. ' + t, 36, y + 8, 640, 28, {
        size: 13, color: theme.dark, align: 'end'
      });
    });
  }

  // yearly extra strategic slide
  if (String(periodType).toLowerCase() === 'yearly') {
    const slide = pres.appendSlide(SlidesApp.PredefinedLayout.BLANK);
    execSlidesAddRect_(slide, 0, 0, 720, 48, theme.primary);
    execSlidesAddText_(slide, 'الملخص السنوي الاستراتيجي', 24, 10, 670, 30, {
      size: 16, color: '#FFFFFF', bold: true, align: 'end'
    });
    execSlidesAddText_(slide, String(d.yearlyNarrative || d.strategicSummary ||
      'يعكس هذا التقرير الأداء التراكمي على مدار السنة التشغيلية لفريق الترويج.'), 24, 80, 670, 280, {
      size: 14, color: theme.dark, align: 'end'
    });
  }

  // ---- ختام ----
  {
    const slide = pres.appendSlide(SlidesApp.PredefinedLayout.BLANK);
    execSlidesAddRect_(slide, 0, 0, 720, 405, theme.primary);
    execSlidesAddRect_(slide, 0, 0, 14, 405, theme.accent);
    execSlidesAddText_(slide, 'شكراً لمتابعتكم', 40, 150, 640, 50, {
      size: 32, color: '#FFFFFF', bold: true, align: 'center'
    });
    execSlidesAddText_(slide, 'الحموي ذ.م.م | HAMWI L.T.D. — فريق الترويج والمبيعات', 40, 220, 640, 30, {
      size: 14, color: theme.gold, align: 'center'
    });
    execSlidesAddText_(slide, periodLabel, 40, 270, 640, 28, {
      size: 13, color: theme.soft, align: 'center'
    });
  }

  return pres.getId();
}


// ============================================================================
// HAMWI SMART GOOGLE SLIDES ENGINE v2
// تصميم ديناميكي حسب حجم البيانات، مع ثيمات وأقسام قابلة للتحكم من الواجهة.
// لا يعتمد على أرقام الأشكال داخل قالب ثابت؛ بل يبني الشرائح والعناصر من البيانات.
// ============================================================================
function execSlidesNormalizeHex_(value, fallback) {
  const raw = String(value || '').trim();
  return /^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toUpperCase() : String(fallback || '#C4A35A');
}

function execSlidesChunkRows_(rows, size) {
  const list = Array.isArray(rows) ? rows : [];
  const chunkSize = Math.max(1, Math.min(30, Number(size) || 8));
  const chunks = [];
  for (let i = 0; i < list.length; i += chunkSize) chunks.push(list.slice(i, i + chunkSize));
  return chunks.length ? chunks : [[]];
}

function execSlidesNormalizeSections_(sections) {
  const allowed = ['summary','comparison','charts','geography','revenue','weights','mallPoints','fieldPoints','brands','competitor','expenses','insights','advertising','quality','annual'];
  // Legacy callers that do not send a section list keep the historical all-sections default.
  // An explicit empty array is different: it means the user unchecked every section.
  if (sections === undefined || sections === null || !Array.isArray(sections)) return allowed.slice();
  const selected = sections.map(x => String(x || '').trim()).filter(x => allowed.indexOf(x) >= 0);
  return Array.from(new Set(selected));
}

function execSlidesIsAdvertisingWarning_(value) {
  return /إعلان|الإعلانات|إعلاني|مركز الإعلانات|الوصول|المشاهدات|التفاعل|النقرات|حملة إعلانية|حملات إعلانية|\badvertis(?:ing|ement|ements)?\b|\bad\s*(?:count|spend|records?|campaigns?|reach|impressions?|engagement|clicks)\b/i.test(String(value || ''));
}
function execSlidesIsCompetitorWarning_(value) {
  return /منافس|المنافسين/i.test(String(value || ''));
}
function execSlidesIsExpenseWarning_(value) {
  return /مصاريف|مصروف|المصروفات/i.test(String(value || ''));
}
function execSlidesIsQualityWarning_(value) {
  return /جودة البيانات|تنبيه الجودة|مراجعة البيانات|بيانات ناقصة|غير مكتمل|سجل يتيم|سجلات غير مرتبطة|تقرير يتيم|وزن غير محدد|بدون وزن|عملة غير مؤكدة|عملة غير موثقة|سعر صفري|قيمة غير صالحة|تنبيه جودة|data quality|quality warning|missing data|incomplete data|orphan record|invalid value|unverified currency|missing weight/i.test(String(value || ''));
}
function execSlidesFilterTextBySections_(value, sectionSet) {
  const raw = String(value === undefined || value === null ? '' : value);
  if (!raw) return '';
  return raw.split(/\n+/).map(function(line) { return String(line || '').trim(); }).filter(function(line) {
    if (!line) return false;
    if (!sectionSet.has('advertising') && execSlidesIsAdvertisingWarning_(line)) return false;
    if (!sectionSet.has('competitor') && execSlidesIsCompetitorWarning_(line)) return false;
    if (!sectionSet.has('expenses') && execSlidesIsExpenseWarning_(line)) return false;
    if (!sectionSet.has('quality') && execSlidesIsQualityWarning_(line)) return false;
    return true;
  }).join('\n');
}
function execSlidesFilterComparisonRows_(rows, sectionSet) {
  return (Array.isArray(rows) ? rows : []).filter(function(row) {
    const key = String(row && row.key || '').toLowerCase();
    const label = String(row && row.label || '');
    if (!sectionSet.has('advertising') && (/^ad(count|spend|records|campaign|reach|impressions|engagement|clicks)/.test(key) || execSlidesIsAdvertisingWarning_(label))) return false;
    if (!sectionSet.has('competitor') && (/competitor/i.test(key) || execSlidesIsCompetitorWarning_(label))) return false;
    if (!sectionSet.has('expenses') && (/(expense|operatingcost)/i.test(key) || execSlidesIsExpenseWarning_(label))) return false;
    return true;
  });
}

function execSlidesSmartTheme_(periodType, design) {
  design = design || {};
  const presets = {
    hamwi: { primary:'#681F2B', accent:'#C6A15B', background:'#F6F2ED', card:'#FFFFFF', ink:'#20242B', muted:'#6B7280', soft:'#EFE6DF', good:'#18845B', bad:'#B54747', name:'HAMWI الكلاسيكي' },
    navy: { primary:'#102F4A', accent:'#35B8A5', background:'#F1F5F8', card:'#FFFFFF', ink:'#17283B', muted:'#64748B', soft:'#E4F2F1', good:'#16845B', bad:'#B54747', name:'كحلي وفيروزي' },
    emerald: { primary:'#064E3B', accent:'#E0A52E', background:'#F2F7F3', card:'#FFFFFF', ink:'#17352B', muted:'#64756B', soft:'#E5F1E8', good:'#16845B', bad:'#B54747', name:'زمردي وذهبي' },
    minimal: { primary:'#263445', accent:'#B68B4A', background:'#F5F6F7', card:'#FFFFFF', ink:'#1F2937', muted:'#667085', soft:'#EAEDF0', good:'#16845B', bad:'#B54747', name:'رسمي هادئ' }
  };
  const key = String(design.theme || 'hamwi').toLowerCase();
  const base = Object.assign({}, presets[key] || presets.hamwi);
  base.primary = execSlidesNormalizeHex_(design.primaryColor, base.primary);
  base.accent = execSlidesNormalizeHex_(design.accentColor, base.accent);
  base.background = execSlidesNormalizeHex_(design.backgroundColor, base.background);
  base.card = execSlidesNormalizeHex_(design.cardColor, base.card);
  base.ink = execSlidesNormalizeHex_(design.textColor, base.ink);
  const density = String(design.density || 'balanced').toLowerCase();
  base.density = ['compact','balanced','spacious'].indexOf(density) >= 0 ? density : 'balanced';
  base.tableRows = base.density === 'compact' ? 10 : (base.density === 'spacious' ? 6 : 8);
  base.bodySize = base.density === 'compact' ? 9 : (base.density === 'spacious' ? 12 : 10);
  base.rowHeight = base.density === 'compact' ? 22 : (base.density === 'spacious' ? 34 : 28);
  const layout = String(design.layout || 'executive').toLowerCase();
  base.layout = ['executive','analytics','editorial','modern'].indexOf(layout) >= 0 ? layout : 'executive';
  base.chartStyle = String(design.chartStyle || (base.layout === 'analytics' ? 'bold' : 'clean'));
  base.includeCharts = design.includeCharts !== false;
  base.periodType = periodType || 'daily';
  return base;
}

function execSlidesSafeNumber_(value) {
  const n = Number(value);
  return isFinite(n) ? n : 0;
}

function buildAdaptiveExecutiveSlides_(slideData, periodType, design, marketingData, targetFolderId, comparisonData) {
  const d = slideData || {};
  const currency = String(d.currencySymbol || d.currency || 'USD');
  const theme = execSlidesSmartTheme_(periodType, design);
  const sections = execSlidesNormalizeSections_(design && design.sections);
  const siteReadings = (d && d.siteReadings) || (design && design.siteReadings) || null;
  if (siteReadings && Array.isArray(d.insights)) {
    const opsNote = `قراءات الموقع للفترة: الدوام (${siteReadings.attendanceCount || 0}) · حركات المواد (${siteReadings.movementCount || 0}) · المصروفات (${Number(siteReadings.expensesTotal || 0).toLocaleString()} ${currency} عبر ${siteReadings.expensesCount || 0} يوم)`;
    if (d.insights.indexOf(opsNote) === -1) d.insights = d.insights.concat([opsNote]);
  }
  if (!sections.length) throw new Error('لم يتم اختيار أي قسم. حدد قسمًا واحدًا على الأقل قبل إنشاء العرض.');
  const sectionSet = new Set(sections);
  const periodLabel = String(d.periodLabel || d.periodText || 'الفترة المحددة');
  const title = String((design && design.title) || d.presentationTitle || ('تقرير HAMWI التنفيذي — ' + periodLabel)).slice(0, 140);
  const subtitle = String((design && design.subtitle) || d.s1Subtitle || 'تقرير الأداء التشغيلي والميداني').slice(0, 180);
  const pres = SlidesApp.create(title);
  const slides = pres.getSlides();
  const firstSlide = slides[0];
  firstSlide.getPageElements().forEach(function(el){ try { el.remove(); } catch(e){} });
  let slideNo = 0;
  const W = 720, H = 405;

  function addRect(slide, x, y, w, h, color, round) {
    const shape = slide.insertShape(round ? SlidesApp.ShapeType.ROUND_RECTANGLE : SlidesApp.ShapeType.RECTANGLE, x, y, Math.max(1,w), Math.max(1,h));
    try { shape.getFill().setSolidFill(color); } catch(e){}
    try { shape.getBorder().setTransparent(); } catch(e){}
    return shape;
  }
  function addText(slide, text, x, y, w, h, opts) {
    opts = opts || {};
    const shape = slide.insertShape(SlidesApp.ShapeType.TEXT_BOX, x, y, Math.max(8,w), Math.max(8,h));
    try {
      const tr = shape.getText();
      const rawText = String(text === undefined || text === null ? '' : text);
      tr.setText(rawText);
      const style = tr.getTextStyle();
      style.setFontFamily(opts.font || 'Arial');
      const requestedSize = Number(opts.size || theme.bodySize);
      const longestLine = rawText.split('\n').reduce((m,line)=>Math.max(m,String(line).length),0);
      const approximateCapacity = Math.max(8, Math.floor(Math.max(8,w) / Math.max(4,requestedSize * 0.58)));
      const fittedSize = longestLine > approximateCapacity ? Math.max(6, requestedSize * (approximateCapacity / longestLine)) : requestedSize;
      style.setFontSize(Math.round(fittedSize * 10) / 10);
      style.setForegroundColor(opts.color || theme.ink);
      style.setBold(!!opts.bold);
      try { tr.getParagraphStyle().setParagraphAlignment(opts.align === 'center' ? SlidesApp.ParagraphAlignment.CENTER : (opts.align === 'start' ? SlidesApp.ParagraphAlignment.START : SlidesApp.ParagraphAlignment.END)); } catch(e2){}
    } catch(e){}
    return shape;
  }
  function newSlide(slideTitle, slideSubtitle, useFirst) {
    const slide = useFirst ? firstSlide : pres.appendSlide(SlidesApp.PredefinedLayout.BLANK);
    try { slide.getBackground().setSolidFill(theme.background); } catch(e){}
    if (useFirst) {
      addRect(slide,0,0,W,H,theme.background,false);
      addRect(slide,0,0,W,7,theme.accent,false);
      addRect(slide,0,0,12,H,theme.primary,false);
      addText(slide,'HAMWI  /  MANAGEMENT INTELLIGENCE',34,17,640,15,{size:8,color:theme.muted,bold:true,align:'start'});
      addRect(slide,34,48,652,1,theme.soft,false);
      addText(slide,slideTitle,34,79,652,78,{size:28,color:theme.primary,bold:true,align:'end'});
      addText(slide,slideSubtitle,34,168,652,42,{size:13,color:theme.ink,align:'end'});
      addRect(slide,452,238,234,4,theme.accent,false);
      addText(slide,periodLabel,34,264,652,24,{size:12,color:theme.muted,align:'end'});
      addText(slide,'USD  |  '+String(d.dateFrom||'')+' — '+String(d.dateTo||''),34,305,652,20,{size:9,color:theme.primary,bold:true,align:'end'});
      addRect(slide,34,351,652,1,theme.soft,false);
      addText(slide,'HAMWI L.T.D.  •  تقرير تم إنشاؤه من بيانات الموقع',34,362,652,16,{size:7,color:theme.muted,align:'end'});
    } else {
      slideNo++;
      // Shared content canvas: a quiet, high-contrast panel that keeps charts and tables aligned.
      if (theme.layout === 'editorial') {
        addRect(slide,0,0,W,H,theme.background,false);
        addRect(slide,25,18,4,61,theme.accent,false);
        addText(slide,'HAMWI  /  INSIGHT SERIES',42,14,270,13,{size:7,color:theme.muted,bold:true,align:'start'});
        addText(slide,slideTitle,28,32,660,31,{size:19,color:theme.primary,bold:true,align:'end'});
        addRect(slide,28,72,664,2,theme.accent,false);
        if(slideSubtitle) addText(slide,slideSubtitle,28,79,660,16,{size:8,color:theme.muted,align:'end'});
      } else if (theme.layout === 'modern') {
        addRect(slide,0,0,W,H,theme.background,false);
        addRect(slide,18,12,684,67,theme.primary,true);
        addRect(slide,18,12,7,67,theme.accent,false);
        addText(slide,'HAMWI  /  '+String(slideNo).padStart(2,'0'),39,19,105,12,{size:7,color:theme.accent,bold:true,align:'start'});
        addText(slide,slideTitle,39,34,642,24,{size:17,color:'#FFFFFF',bold:true,align:'end'});
        if(slideSubtitle) addText(slide,slideSubtitle,30,83,660,13,{size:8,color:theme.muted,align:'end'});
      } else if (theme.layout === 'analytics') {
        addRect(slide,0,0,W,H,theme.background,false);
        addRect(slide,0,0,W,80,'#10283D',false);
        addRect(slide,0,0,8,80,theme.accent,false);
        addRect(slide,25,16,39,37,theme.accent,true);
        addText(slide,String(slideNo).padStart(2,'0'),28,25,33,16,{size:10,color:'#10283D',bold:true,align:'center'});
        addText(slide,'HAMWI  /  DATA & PERFORMANCE',80,10,605,12,{size:7,color:'#B9CAD8',bold:true,align:'start'});
        addText(slide,slideTitle,80,27,605,27,{size:18,color:'#FFFFFF',bold:true,align:'end'});
        if(slideSubtitle) addText(slide,slideSubtitle,80,57,605,14,{size:8,color:'#C8D6E2',align:'end'});
        addRect(slide,24,86,672,2,theme.accent,false);
      } else {
        addRect(slide,0,0,W,H,theme.background,false);
        addRect(slide,0,0,W,82,theme.card,false);
        addRect(slide,0,0,W,5,theme.accent,false);
        addText(slide,'HAMWI  /  EXECUTIVE BRIEF',28,10,280,12,{size:7,color:theme.muted,bold:true,align:'start'});
        addText(slide,slideTitle,28,27,660,28,{size:18,color:theme.primary,bold:true,align:'end'});
        if (slideSubtitle) addText(slide,slideSubtitle,28,59,660,15,{size:8,color:theme.muted,align:'end'});
        addRect(slide,24,88,672,2,theme.soft,false);
      }
      // Light content frame and a slim accent marker create consistent spacing without crowding tables.
      addRect(slide,22,101,676,270,theme.card,true);
      addRect(slide,693,101,5,270,theme.accent,false);
      addRect(slide,24,383,672,1,theme.soft,false);
      addText(slide,'HAMWI  |  '+periodLabel+'  |  '+String(slideNo).padStart(2,'0'),24,386,672,13,{size:7,color:theme.muted,align:'end'});
    }
    return slide;
  }
  function addKpi(slide, x, y, w, label, value, accent) {
    addRect(slide,x,y,w,82,theme.card,true);
    addRect(slide,x,y,w,4,accent || theme.accent,false);
    addRect(slide,x+w-13,y+13,3,53,accent || theme.accent,false);
    addText(slide,label,x+18,y+12,w-28,20,{size:8,color:theme.muted,bold:true,align:'center'});
    addText(slide,value,x+18,y+35,w-28,34,{size:18,color:theme.primary,bold:true,align:'center'});
  }
  function fmt(value, decimals) {
    const n = execSlidesSafeNumber_(value);
    return n.toLocaleString('en-US',{minimumFractionDigits:decimals || 0,maximumFractionDigits:decimals || 0});
  }
  function addHorizontalChart(slide, rows, opts) {
    opts = opts || {};
    const list = (Array.isArray(rows) ? rows : []).filter(r => r && r.value !== null && r.value !== undefined && isFinite(Number(r.value)) && Number(r.value) > 0)
      .sort((a,b)=>Number(b.value)-Number(a.value)).slice(0, Math.max(3, Math.min(8, Number(opts.limit)||7)));
    if (!list.length) return false;
    const max = Math.max(1, ...list.map(r=>Number(r.value)||0));
    const top = Number(opts.top)||116;
    const rowH = Math.max(24, Math.min(34, Math.floor((Number(opts.height)||238)/list.length)));
    const labelX = 38, labelW = 188, trackX = 236, trackW = 350, valueX = 596, valueW = 82;
    addRect(slide, trackX, top-14, trackW, 1, theme.soft, false);
    list.forEach((r,i)=>{
      const y=top+i*rowH, v=Number(r.value)||0;
      addText(slide,String(r.label||'—'),labelX,y,labelW,rowH-3,{size:9,color:theme.ink,bold:true,align:'end'});
      addRect(slide,trackX,y+6,trackW,13,theme.soft,false);
      const barW=Math.max(2,Math.min(trackW,trackW*v/max));
      addRect(slide,trackX+trackW-barW,y+6,barW,13,opts.color||theme.accent,false);
      addText(slide,opts.format?opts.format(v):fmt(v),valueX,y,valueW,rowH-3,{size:8,color:theme.primary,bold:true,align:'start'});
    });
    return true;
  }
  function addComparisonChart(slide, rows, labelA, labelB) {
    const list=(Array.isArray(rows)?rows:[]).filter(r=>r && (Number(r.valueA)>0 || Number(r.valueB)>0)).slice(0,7);
    if(!list.length) return false;
    const max=Math.max(1,...list.reduce((a,r)=>a.concat([Number(r.valueA)||0,Number(r.valueB)||0]),[]));
    addRect(slide,455,91,12,8,theme.accent,false); addText(slide,String(labelA||'الفترة الأولى'),472,86,90,18,{size:8,color:theme.muted,align:'start'});
    addRect(slide,570,91,12,8,theme.good,false); addText(slide,String(labelB||'الفترة الثانية'),587,86,95,18,{size:8,color:theme.muted,align:'start'});
    const top=119,rowH=Math.max(28,Math.min(36,Math.floor(235/list.length)));
    list.forEach((r,i)=>{
      const y=top+i*rowH, a=Number(r.valueA)||0, b=Number(r.valueB)||0;
      addText(slide,String(r.label||'—'),35,y,165,rowH-3,{size:9,color:theme.ink,bold:true,align:'end'});
      addRect(slide,210,y+3,355,8,theme.soft,false); addRect(slide,210,y+3,Math.max(a>0?2:0,355*a/max),8,theme.accent,false);
      addRect(slide,210,y+16,355,8,theme.soft,false); addRect(slide,210,y+16,Math.max(b>0?2:0,355*b/max),8,theme.good,false);
      addText(slide,fmt(a),572,y,52,rowH-3,{size:8,color:theme.primary,align:'center'});
      addText(slide,fmt(b),626,y,54,rowH-3,{size:8,color:theme.good,bold:true,align:'start'});
    });
    return true;
  }
  function addBars(slide, rows, opts) {
    opts = opts || {};
    const list = (Array.isArray(rows) ? rows : []).slice(0, theme.tableRows);
    if (!list.length) { addText(slide,opts.emptyText || 'لا توجد بيانات ضمن الفترة المحددة.',42,150,635,50,{size:13,color:theme.muted,align:'center'}); return; }
    const max = Math.max(1,...list.map(r=>Math.max(0,execSlidesSafeNumber_(r.value))));
    const top = opts.top || 112;
    const availableHeight = Math.max(90, Number(opts.maxHeight) || 250);
    const rowH = Math.max(18, Math.min(Number(opts.rowHeight) || Math.min(31, theme.rowHeight+2), Math.floor(availableHeight / Math.max(1,list.length))));
    list.forEach((r,i)=>{
      const y = top + i*rowH;
      addText(slide,String(r.label || '-'),42,y,188,rowH-3,{size:9,color:theme.ink,bold:true,align:'end'});
      addRect(slide,240,y+5,350,12,theme.soft,false);
      const barW = Math.max(r.value > 0 ? 2 : 0, 350*Math.max(0,execSlidesSafeNumber_(r.value))/max);
      addRect(slide,590-barW,y+5,barW,12,opts.color || theme.accent,false);
      addText(slide,opts.format ? opts.format(r.value) : fmt(r.value),598,y,80,rowH-3,{size:9,color:theme.primary,bold:true,align:'start'});
    });
  }
  function addTablePages(sectionTitle, headers, rows, columnWeights) {
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return 0;
    const chunks = execSlidesChunkRows_(list, theme.tableRows);
    chunks.forEach((chunk, pageIndex)=>{
      const slide = newSlide(sectionTitle + (chunks.length>1 ? ' — صفحة '+(pageIndex+1)+'/'+chunks.length : ''), 'عرض ديناميكي؛ يتزايد عدد الصفحات تلقائيًا حسب عدد السجلات.');
      const x0=30, y0=112, totalW=660, headerH=30, rowH=theme.rowHeight;
      const weights = Array.isArray(columnWeights) && columnWeights.length===headers.length ? columnWeights : headers.map(()=>1);
      const sum = weights.reduce((a,b)=>a+Number(b||1),0);
      let x=x0;
      headers.forEach((h,ci)=>{
        const cw=totalW*(Number(weights[ci]||1)/sum);
        addRect(slide,x,y0,cw-2,headerH,theme.primary,false);
        addText(slide,h,x+4,y0+4,cw-10,headerH-7,{size:8,color:'#FFFFFF',bold:true,align:'center'});
        x+=cw;
      });
      chunk.forEach((row,ri)=>{
        let cx=x0; const y=y0+headerH+ri*rowH; const bg=ri%2===0?theme.card:theme.soft;
        headers.forEach((h,ci)=>{
          const cw=totalW*(Number(weights[ci]||1)/sum);
          addRect(slide,cx,y,cw-2,rowH-2,bg,false);
          const value=Array.isArray(row)?row[ci]:(row && row[h]!==undefined?row[h]:'');
          addText(slide,String(value===undefined||value===null?'':value),cx+4,y+3,cw-10,rowH-7,{size:8,color:theme.ink,align:ci===0?'end':'center'});
          cx+=cw;
        });
      });
    });
    return chunks.length;
  }

  // 1) غلاف مرن يختلف فعلياً حسب التصميم المختار
  addRect(firstSlide,0,0,W,H,theme.background,false);
  if (theme.layout === 'analytics') {
    addRect(firstSlide,0,0,250,H,theme.primary,false);
    addRect(firstSlide,250,0,10,H,theme.accent,false);
    addText(firstSlide,'HAMWI',38,45,190,34,{size:24,color:'#FFFFFF',bold:true,align:'start'});
    addText(firstSlide,'PERFORMANCE\nINTELLIGENCE',38,95,190,60,{size:13,color:theme.accent,bold:true,align:'start'});
    addRect(firstSlide,294,72,380,3,theme.accent,false);
    addText(firstSlide,title,292,108,382,90,{size:25,color:theme.primary,bold:true,align:'end'});
    addText(firstSlide,subtitle,292,205,382,52,{size:13,color:theme.ink,align:'end'});
    addText(firstSlide,periodLabel,292,278,382,28,{size:12,color:theme.muted,align:'end'});
    addText(firstSlide,'عملة التقرير: '+currency+'  |  '+String(d.dateFrom||'')+' — '+String(d.dateTo||''),292,329,382,24,{size:9,color:theme.primary,bold:true,align:'end'});
  } else if (theme.layout === 'editorial') {
    addRect(firstSlide,0,0,W,8,theme.primary,false); addRect(firstSlide,0,8,W,3,theme.accent,false);
    addText(firstSlide,'HAMWI  /  MANAGEMENT REPORT',46,42,628,22,{size:9,color:theme.muted,bold:true,align:'start'});
    addText(firstSlide,title,46,112,628,95,{size:31,color:theme.primary,bold:true,align:'end'});
    addRect(firstSlide,430,224,244,3,theme.accent,false);
    addText(firstSlide,subtitle,46,246,628,42,{size:14,color:theme.ink,align:'end'});
    addText(firstSlide,periodLabel+'  |  '+String(d.dateFrom||'')+' — '+String(d.dateTo||''),46,310,628,25,{size:11,color:theme.muted,align:'end'});
  } else if (theme.layout === 'modern') {
    addRect(firstSlide,0,0,W,H,theme.primary,false);
    addRect(firstSlide,0,0,16,H,theme.accent,false);
    addRect(firstSlide,52,48,616,310,theme.background,true);
    addText(firstSlide,'HAMWI L.T.D.',78,68,565,24,{size:12,color:theme.accent,bold:true,align:'end'});
    addText(firstSlide,title,78,118,565,86,{size:29,color:theme.primary,bold:true,align:'end'});
    addText(firstSlide,subtitle,78,218,565,46,{size:14,color:theme.ink,align:'end'});
    addText(firstSlide,periodLabel,78,282,565,24,{size:12,color:theme.muted,align:'end'});
    addText(firstSlide,'USD  |  '+String(d.dateFrom||'')+' — '+String(d.dateTo||''),78,320,565,20,{size:9,color:theme.primary,bold:true,align:'end'});
  } else {
    addRect(firstSlide,0,0,W,H,theme.background,false);
    addRect(firstSlide,0,0,W,7,theme.accent,false);
    addRect(firstSlide,W-12,0,12,H,theme.primary,false);
    addRect(firstSlide,40,42,640,320,theme.card,true);
    addRect(firstSlide,40,42,640,4,theme.accent,false);
    addText(firstSlide,'HAMWI  /  MANAGEMENT INTELLIGENCE',64,67,590,16,{size:8,color:theme.muted,bold:true,align:'start'});
    addText(firstSlide,'HAMWI L.T.D.',64,100,590,24,{size:13,color:theme.accent,bold:true,align:'end'});
    addText(firstSlide,title,64,142,590,77,{size:27,color:theme.primary,bold:true,align:'end'});
    addText(firstSlide,subtitle,64,229,590,39,{size:13,color:theme.ink,align:'end'});
    addRect(firstSlide,444,288,210,3,theme.accent,false);
    addText(firstSlide,periodLabel,64,301,590,21,{size:11,color:theme.muted,align:'end'});
    addText(firstSlide,'عملة التقرير: '+currency+'  |  '+String(d.dateFrom||'')+' — '+String(d.dateTo||''),64,328,590,18,{size:9,color:theme.primary,bold:true,align:'end'});
  }

  const kpiRows = [
    ['نقاط الترويج',String(d.kpiPoints || d.totalPoints || 0)],
    ['المبيعات النقدية',String(d.kpiCash || d.totalCash || ('0 '+currency))],
    ['الوزن المباع',String(d.kpiWeight || d.totalWeight || '0')+' كغ'],
    ['كاسات التذوق',String(d.kpiTasting || d.tasting || 0)]
  ];
  const hasSummaryData = [d.kpiPoints,d.totalPoints,d.kpiCash,d.totalCash,d.kpiWeight,d.totalWeight,d.kpiTasting,d.tasting].some(v=>v!==undefined&&v!==null&&String(v).trim()!==''&&Number(String(v).replace(/[^0-9.-]/g,''))>0) || [d.summary1,d.summary2,d.summary3,d.summary4].some(Boolean);
  if (sectionSet.has('summary') && hasSummaryData) {
    const sl=newSlide('الملخص التنفيذي','أهم مؤشرات الفترة المختارة');
    kpiRows.forEach((k,i)=>addKpi(sl,34+i*166,112,154,k[0],k[1],i===1?theme.good:theme.accent));
    addRect(sl,34,222,650,116,theme.card,theme.layout==='modern');
    addText(sl,'الخلاصة التشغيلية',48,232,620,22,{size:12,color:theme.primary,bold:true,align:'end'});
    const summaryText = [d.summary1,d.summary2,d.summary3,d.summary4].map(x=>execSlidesFilterTextBySections_(x,sectionSet)).filter(Boolean).join('\n');
    if(summaryText) addText(sl,summaryText,48,260,620,68,{size:10,color:theme.ink,align:'end'});
  }

  if (sectionSet.has('comparison') && comparisonData && Array.isArray(comparisonData.rows)) {
    const availableComparisonRows = execSlidesFilterComparisonRows_(comparisonData.rows, sectionSet)
      .filter(r=>Number(r.valueA)>0||Number(r.valueB)>0);
    if (availableComparisonRows.length) {
      const sl = newSlide('مقارنة الفترتين','مقارنة مباشرة بين الفترتين اللتين اخترتهما من إعدادات التقرير');
      addText(sl,String(comparisonData.labelA||'الفترة الأولى')+'  مقابل  '+String(comparisonData.labelB||'الفترة الثانية'),38,99,645,24,{size:11,color:theme.muted,bold:true,align:'end'});
      const customRows=availableComparisonRows.map(r=>{
        const pct=r.changePct===null||r.changePct===undefined?'غير متاح':((Number(r.changePct)>0?'+':'')+fmt(r.changePct,1)+'%');
        return {label:String(r.label||'')+' · '+pct,valueA:r.valueA,valueB:r.valueB};
      });
      addComparisonChart(sl,customRows,comparisonData.labelA,comparisonData.labelB);
      addText(sl,'القيم تعرض الوحدات الأصلية لكل مؤشر؛ النسبة محسوبة من الفترة الأولى إلى الثانية.',38,365,645,15,{size:7,color:theme.muted,align:'end'});
    }
  } else if (sectionSet.has('comparison') && marketingData && marketingData.summary) {
    const cur=marketingData.summary||{}, prev=marketingData.previous||{};
    const rows=[
      {key:'salesUSD',label:'المبيعات USD',valueA:prev.salesUSD,valueB:cur.salesUSD,change:marketingData.comparisons&&marketingData.comparisons.salesUSD},
      {key:'reportCount',label:'التقارير',valueA:prev.reportCount,valueB:cur.reportCount,change:marketingData.comparisons&&marketingData.comparisons.reportCount},
      {key:'adCount',label:'الإعلانات',valueA:prev.adCount,valueB:cur.adCount,change:marketingData.comparisons&&marketingData.comparisons.adCount},
      {key:'adSpendUSD',label:'الإنفاق الإعلاني USD',valueA:prev.adSpendUSD,valueB:cur.adSpendUSD,change:marketingData.comparisons&&marketingData.comparisons.adSpendUSD}
    ];
    const filteredRows=execSlidesFilterComparisonRows_(rows,sectionSet)
      .filter(r=>Number(r.valueA)>0||Number(r.valueB)>0)
      .map(r=>({label:r.label+' · '+(r.change===null||r.change===undefined?'غير متاح':((Number(r.change)>0?'+':'')+fmt(r.change,1)+'%')),valueA:r.valueA,valueB:r.valueB}));
    if(filteredRows.length) {
      const sl=newSlide('مقارنة الفترة السابقة','مقارنة تلقائية مع الفترة المماثلة السابقة');
      addComparisonChart(sl,filteredRows,marketingData.previousDateFrom+' — '+marketingData.previousDateTo,marketingData.dateFrom+' — '+marketingData.dateTo);
    }
  }

  if (sectionSet.has('competitor') && marketingData && ((marketingData.byCompetitorProduct||[]).length || Number((marketingData.summary||{}).competitorSalesUSD||0)>0 || Number((marketingData.summary||{}).competitorSalesQuantity||0)>0)) {
    const ms=marketingData.summary||{};
    const sl=newSlide('مبيعات المنافس','مبيعات المنافس معروضة بشكل مستقل عن مبيعات HAMWI');
    addKpi(sl,105,112,220,'قيمة مبيعات المنافس',fmt(ms.competitorSalesUSD,2)+' USD',theme.bad);
    addKpi(sl,395,112,220,'كمية مبيعات المنافس',fmt(ms.competitorSalesQuantity),theme.accent);
    const cRows=(marketingData.byCompetitorProduct||[]).map(x=>[x.name||'غير محدد',fmt(x.quantity),fmt(x.salesUSD,2)+' USD']);
    if(cRows.length) addTablePages('تفصيل مبيعات المنافس حسب المنتج',['المنتج','الكمية','المبيعات'],cRows,[2,1,1.2]);
    else addText(sl,'لا توجد سجلات مبيعات منافسين ضمن الفترة المحددة.',42,235,635,32,{size:12,color:theme.muted,align:'center'});
  }

  if (sectionSet.has('expenses') && marketingData && (((marketingData.operatingExpenses||{}).rows||[]).length || Number((marketingData.operatingExpenses||{}).approvedUSD||0)>0 || Number((marketingData.operatingExpenses||{}).draftUSD||0)>0 || Number((marketingData.operatingExpenses||{}).rejectedUSD||0)>0)) {
    const ex=marketingData.operatingExpenses||{};
    const sl=newSlide('المصاريف التشغيلية','المصاريف النقدية المعتمدة منفصلة عن مواد التذوق والهدايا');
    addKpi(sl,34,112,205,'مصاريف معتمدة',fmt(ex.approvedUSD,2)+' USD',theme.good);
    addKpi(sl,257,112,205,'مصاريف مسودة',fmt(ex.draftUSD,2)+' USD',theme.accent);
    addKpi(sl,480,112,205,'مصاريف مرفوضة',fmt(ex.rejectedUSD,2)+' USD',theme.bad);
    const exRows=(ex.rows||[]).slice(0,100).map(x=>[String(x.date||''),String(x.governorate||''),fmt(x.amountUSD,2)+' USD',String(x.status||'')]);
    if(exRows.length) addTablePages('تفاصيل المصاريف التشغيلية',['التاريخ','المحافظة','القيمة','الحالة'],exRows,[1,1,1,1]);
    else addText(sl,'لا توجد مصاريف تشغيلية مسجلة ضمن الفترة.',42,235,635,32,{size:12,color:theme.muted,align:'center'});
  }

  const geoRows = Array.isArray(d.geoRows) ? d.geoRows : Object.keys(d.govCounts||{}).map(k=>({label:k,value:d.govCounts[k]}));
  if (sectionSet.has('geography') && geoRows.length) {
    const chunks=execSlidesChunkRows_(geoRows,theme.tableRows);
    chunks.forEach((chunk,idx)=>{
      const sl=newSlide('التوزيع الجغرافي'+(chunks.length>1?' — '+(idx+1)+'/'+chunks.length:''),'عدد نقاط الترويج حسب المحافظة أو المنطقة');
      addBars(sl,chunk,{top:116,color:theme.accent,format:v=>fmt(v)+' نقطة'});
    });
  }

  const revenueRows = Array.isArray(d.revenueRows) ? d.revenueRows : [
    {label:'المولات',value:d.mallsRevenueValue||0},
    {label:'الترويج والبيع غير المباشر',value:d.fieldRevenueValue||0}
  ];

  // رسوم بيانية تلقائية قابلة للتحرير كعناصر داخل Google Slides.
  if (sectionSet.has('charts') && theme.includeCharts) {
    const chartJobs=[];
    if(revenueRows.some(x=>Number(x.value)>0)) chartJobs.push({title:'مقارنة الإيرادات حسب المسار',subtitle:'توزيع المبيعات النقدية بين المولات والترويج والبيع غير المباشر',rows:revenueRows.map(x=>({label:x.label,value:Number(x.value)||0})),format:v=>fmt(v,2)+' '+currency});
    if(geoRows.length) chartJobs.push({title:'النشاط حسب المحافظة',subtitle:'توزيع عدد نقاط وتقارير النشاط الجغرافي',rows:geoRows.map(x=>({label:x.label||x.name,value:Number(x.value??x.reportCount)||0})),format:v=>fmt(v)+' نقطة'});
    if(marketingData && Array.isArray(marketingData.byProduct) && marketingData.byProduct.some(x=>Number(x.salesUSD)>0)) chartJobs.push({title:'أعلى المنتجات مبيعًا',subtitle:'ترتيب المنتجات حسب قيمة المبيعات المسجلة بالدولار',rows:marketingData.byProduct.map(x=>({label:x.name,value:Number(x.salesUSD)||0})),format:v=>fmt(v,2)+' USD'});
    if(sectionSet.has('advertising') && marketingData && Array.isArray(marketingData.adsByType) && marketingData.adsByType.some(x=>Number(x.adCount)>0)) chartJobs.push({title:'الإعلانات حسب النوع',subtitle:'عدد سجلات الإعلانات الفعلية بحسب النوع',rows:marketingData.adsByType.map(x=>({label:x.name||x.type||'غير محدد',value:Number(x.adCount)||0})),format:v=>fmt(v)+' إعلان'});
    chartJobs.forEach(job=>{const sl=newSlide(job.title,job.subtitle);addHorizontalChart(sl,job.rows,{format:job.format,limit:theme.layout==='analytics'?8:6,height:240,color:theme.layout==='analytics'?theme.good:theme.accent});});
  }

  if (sectionSet.has('revenue') && revenueRows.some(x=>Number(x.value)>0)) {
    const sl=newSlide('تحليل الإيرادات النقدية','القيم المسجلة بالدولار الأمريكي أو العملة المحددة في التقرير');
    addKpi(sl,40,108,196,'إجمالي المبيعات',String(d.kpiCash||d.totalCash||'0 '+currency),theme.good);
    addKpi(sl,262,108,196,'مبيعات المولات',String(d.mallsSalesText||'0 '+currency),theme.accent);
    addKpi(sl,484,108,196,'الترويج والبيع غير المباشر',String(d.indirectSalesText||'0 '+currency),theme.primary);
    addBars(sl,revenueRows.map(x=>({label:x.label,value:x.value})),{top:225,color:theme.good,format:v=>fmt(v,2)+' '+currency,rowHeight:34});
  }

  if (sectionSet.has('weights')) {
    const rows = Array.isArray(d.weightRows) ? d.weightRows : [];
    const hasWeightSummary=[d.kpiWeight,d.kpiTasting,d.tastingSachets].some(v=>Number(v||0)>0);
    if (rows.length) addTablePages('الأوزان والتذوق',['المنتج / النشاط','الوزن المباع','مواد التذوق','قيمة المبيعات'],rows,[2,1,1,1]);
    else if(hasWeightSummary) {
      const sl=newSlide('الأوزان والتذوق','الوزن والكميات المتاحة في التقرير');
      addKpi(sl,60,135,180,'إجمالي الوزن',String(d.kpiWeight||0)+' كغ',theme.accent);
      addKpi(sl,270,135,180,'كاسات التذوق',String(d.kpiTasting||0),theme.good);
      addKpi(sl,480,135,180,'ظروف / ساشيت',String(d.tastingSachets||0),theme.primary);
    }
  }

  const mallRows = Array.isArray(d.mallPointRows) ? d.mallPointRows : (Array.isArray(d.s6TableRows)?d.s6TableRows:[]);
  if (sectionSet.has('mallPoints')) addTablePages('سجل نقاط المولات',['الوزن','النقطة / المنطقة','الحملة','المنسق','المبيعات'],mallRows,[1,2,1,1,1.2]);
  const fieldRows = Array.isArray(d.fieldPointRows) ? d.fieldPointRows : (Array.isArray(d.s7TableRows)?d.s7TableRows:[]);
  if (sectionSet.has('fieldPoints')) addTablePages('سجل نقاط الترويج والبيع غير المباشر',['التذوق','النسبة','الوزن','النقطة','الحملة','المنسق','المبيعات'],fieldRows,[0.8,0.7,0.8,1.7,1,1,1]);

  if (sectionSet.has('brands')) {
    const bRows = Array.isArray(d.brandRows) ? d.brandRows : (Array.isArray(d.brandSummaryRows)?d.brandSummaryRows:[]);
    if (bRows.length) addTablePages(String(d.brandSummaryTitle||'ملخص الحملات والبراندات'),['البراند / الحملة','المبيعات','الوزن (كغ)','التذوق','متوسط المؤشر'],bRows,[2,1,1,1,1.2]);
  }

  const campaignRows = Array.isArray(d.campaignRows) ? d.campaignRows : [];
  if (campaignRows.length && sectionSet.has('revenue')) addTablePages('تحليل الأداء حسب الحملة',['الحملة','المبيعات','الوزن (كغ)','مبيعات المولات','مبيعات الترويج'],campaignRows,[1.8,1,1,1,1]);

  if (sectionSet.has('insights')) {
    const insights = Array.isArray(d.insights) ? d.insights : [];
    const list = insights.map(x=>typeof x==='string'?x:(String(x.title||'')+': '+String(x.text||'')))
      .map(x=>execSlidesFilterTextBySections_(x,sectionSet)).filter(Boolean);
    const chunks=list.length?execSlidesChunkRows_(list,6):[];
    chunks.forEach((chunk,idx)=>{
      const sl=newSlide('استخلاصات الأداء'+(chunks.length>1?' — '+(idx+1)+'/'+chunks.length:''),'ملاحظات مولدة من بيانات الفترة دون افتراض أسباب غير مثبتة');
      chunk.forEach((item,i)=>{
        const y=112+i*40;
        addRect(sl,34,y,650,34,i%2?theme.card:theme.soft,false);
        addRect(sl,674,y,10,34,theme.accent,false);
        addText(sl,(i+1)+'. '+item,46,y+5,618,24,{size:10,color:theme.ink,bold:i===0,align:'end'});
      });
    });
  }

  // بيانات الإعلانات من مركز التقارير التسويقية؛ لا تنشأ شريحة عند غياب السجلات.
  if (sectionSet.has('advertising') && marketingData && (Number((marketingData.summary||{}).adCount||0)>0 || Number((marketingData.summary||{}).adRecords||0)>0 || (marketingData.adsByType||[]).length || (marketingData.adsRows||[]).length)) {
    const ms=marketingData.summary||{};
    const sl=newSlide('محصلات الإعلانات','بيانات فعلية من مركز الإعلانات خلال الفترة نفسها');
    addKpi(sl,34,112,154,'عدد الإعلانات',fmt(ms.adCount),theme.accent);
    addKpi(sl,200,112,154,'عدد الحملات المرتبطة',fmt(ms.campaignCount),theme.primary);
    addKpi(sl,366,112,154,'سجلات التنفيذ',fmt(ms.adRecords),theme.good);
    addKpi(sl,532,112,154,'الإنفاق الإعلاني',fmt(ms.adSpendUSD,2)+' USD',theme.accent);
    const av=ms.adMetricAvailability||{};
    const metricLabel=(key,label,value)=>label+': '+(av[key]?fmt(value):'غير مدخل');
    const adMetricLine=[metricLabel('reach','الوصول',ms.reach),metricLabel('impressions','المشاهدات',ms.impressions),metricLabel('engagement','التفاعل',ms.engagement),metricLabel('clicks','النقرات',ms.clicks)].join('  |  ');
    addText(sl,adMetricLine,42,220,635,28,{size:9,color:theme.muted,bold:true,align:'end'});
    const adsByType=(marketingData.adsByType||[]).slice(0,5).map(x=>({label:x.name||x.adType||x.type||x.label||'غير محدد',value:x.adCount||x.count||0}));
    addBars(sl,adsByType,{top:250,maxHeight:108,color:theme.accent,format:v=>fmt(v)+' إعلان',rowHeight:21});
    const adProductRows=(marketingData.adsByProduct||[]).slice(0,50).map(x=>[String(x.name||'غير محدد'),fmt(x.adCount),fmt(x.spendUSD,2)+' USD']);
    if(adProductRows.length) addTablePages('توزيع الإعلانات حسب المنتج / العلامة',['المنتج / العلامة','عدد الإعلانات','الإنفاق'],adProductRows,[2,1,1.2]);
    const adCampaignRows=(marketingData.adsByCampaign||[]).slice(0,80).map(x=>[
      String(x.name||'حملة بدون اسم'),fmt(x.adCount),fmt(x.budgetUSD,2)+' USD',fmt(x.spendUSD,2)+' USD',String(x.startDate||'—')+' → '+String(x.endDate||'—')
    ]);
    if(adCampaignRows.length) addTablePages('محصلات الحملات الإعلانية',['الحملة','عدد الإعلانات','ميزانية الحملة','الإنفاق خلال الفترة','فترة الحملة'],adCampaignRows,[1.8,0.8,1,1,1.4]);
    const adsRows=(marketingData.adsRows||[]).filter(x=>String(x.imageUrl||'').trim()).slice(0,4);
    if (adsRows.length) {
      const imgSlide=newSlide('توثيق الإعلانات المنفذة','صور الإعلانات المرفوعة في مركز الإعلانات');
      const slots=[{x:38,y:112,w:304,h:112},{x:378,y:112,w:304,h:112},{x:38,y:252,w:304,h:112},{x:378,y:252,w:304,h:112}];
      adsRows.forEach((ad,i)=>{
        const slot=slots[i]; addRect(imgSlide,slot.x,slot.y,slot.w,slot.h,theme.card,false);
        const inserted=marketingInsertAdImage_(imgSlide,ad.imageUrl,slot.x+7,slot.y+7,slot.w-14,slot.h-14,ad.centerName||ad.campaignName||'إعلان HAMWI');
        if(!inserted) addText(imgSlide,'تعذر تحميل الصورة',slot.x+10,slot.y+40,slot.w-20,22,{size:9,color:theme.bad,align:'center'});
        addText(imgSlide,String(ad.centerName||ad.campaignName||'إعلان')+' · '+String(ad.adDate||''),slot.x,slot.y+slot.h+3,slot.w,16,{size:7,color:theme.muted,align:'end'});
      });
    }
  }

  const quality = [];
  if (Array.isArray(d.qualityWarnings)) quality.push.apply(quality,d.qualityWarnings);
  if (marketingData && Array.isArray(marketingData.qualityWarnings)) quality.push.apply(quality,marketingData.qualityWarnings);
  const visibleQuality = sectionSet.has('quality') ? quality.filter(function(item) {
    if (!sectionSet.has('advertising') && execSlidesIsAdvertisingWarning_(item)) return false;
    if (!sectionSet.has('competitor') && execSlidesIsCompetitorWarning_(item)) return false;
    if (!sectionSet.has('expenses') && execSlidesIsExpenseWarning_(item)) return false;
    return true;
  }) : [];
  if (sectionSet.has('quality') && visibleQuality.length) addTablePages('جودة البيانات والتنبيهات',['ملاحظة المراجعة'],visibleQuality.map(x=>[String(x)]),[1]);

  if (sectionSet.has('annual') && String(periodType).toLowerCase()==='yearly' && hasSummaryData) {
    const sl=newSlide('القراءة السنوية','الملخص الاستراتيجي للفترة السنوية');
    const annualText=execSlidesFilterTextBySections_(d.yearlyNarrative||d.strategicSummary||'يعرض التقرير المحصلات السنوية المسجلة للفترة، وتُعرض المؤشرات وفق البيانات المتاحة ضمن النطاق المحدد.',sectionSet);
    if(annualText) addText(sl,annualText,42,130,635,150,{size:16,color:theme.ink,align:'end'});
  }

  const end=newSlide('شكرًا لمتابعتكم','HAMWI L.T.D.  |  تقرير تم إنشاؤه تلقائيًا من بيانات الموقع');
  addRect(end,34,132,650,150,theme.primary,theme.layout==='modern');
  addRect(end,34,132,650,5,theme.accent,false);
  addText(end,'HAMWI',54,164,610,46,{size:32,color:theme.accent,bold:true,align:'center'});
  addText(end,'من البيانات إلى القرار',54,220,610,25,{size:13,color:'#FFFFFF',bold:true,align:'center'});
  const finalSlideCount = pres.getSlides().length;
  pres.saveAndClose();

  let folderWarning = '';
  if (targetFolderId) {
    try {
      const file=DriveApp.getFileById(pres.getId());
      const folder=DriveApp.getFolderById(targetFolderId);
      folder.addFile(file);
      try { const parents=file.getParents(); while(parents.hasNext()){const parent=parents.next();if(parent.getId()!==targetFolderId)parent.removeFile(file);} } catch(eMove){}
    } catch(eFolder) { folderWarning = 'تعذر نقل العرض إلى المجلد المحدد، لكنه حُفظ في Drive: '+String(eFolder.message||eFolder); }
  }
  return {presentationId:pres.getId(),slideCount:finalSlideCount,theme:theme.name,layout:theme.layout,folderWarning:folderWarning};
}

function execSlidesFillTemplateTokens_(deck, data) {
  const d=data||{};
  const tokens={
    '{{PRESENTATION_TITLE}}':d.presentationTitle||'', '{{PERIOD_LABEL}}':d.periodLabel||'',
    '{{DATE_FROM}}':d.dateFrom||'', '{{DATE_TO}}':d.dateTo||'', '{{CURRENCY}}':d.currency||d.currencySymbol||'USD',
    '{{KPI_POINTS}}':d.kpiPoints||d.totalPoints||'0', '{{KPI_CASH}}':d.kpiCash||d.totalCash||'0',
    '{{KPI_WEIGHT}}':d.kpiWeight||d.totalWeight||'0', '{{KPI_TASTING}}':d.kpiTasting||d.tasting||'0',
    '{{REVENUE_MALLS}}':d.mallsSalesText||'', '{{REVENUE_FIELD}}':d.indirectSalesText||'',
    '{{GEO_SUMMARY}}':d.geoSummary||'', '{{INSIGHT_1}}':d.summary1||'', '{{INSIGHT_2}}':d.summary2||'',
    '{{INSIGHT_3}}':d.summary3||'', '{{INSIGHT_4}}':d.summary4||'',
    '{{AD_COUNT}}':d.adCount||'', '{{CAMPAIGN_COUNT}}':d.campaignCount||'',
    '{{GEO_TABLE}}':Array.isArray(d.geoRows)?d.geoRows.map(x=>String(x.label||'')+': '+String(x.value||0)).join('\n'):'',
    '{{MALL_POINTS_TABLE}}':Array.isArray(d.mallPointRows)?d.mallPointRows.map(x=>Array.isArray(x)?x.join(' | '):'').join('\n'):'',
    '{{FIELD_POINTS_TABLE}}':Array.isArray(d.fieldPointRows)?d.fieldPointRows.map(x=>Array.isArray(x)?x.join(' | '):'').join('\n'):''
  };
  deck.getSlides().forEach(function(slide){
    slide.getShapes().forEach(function(shape){
      try {
        if(typeof shape.getText!=='function') return;
        const tr=shape.getText(); const original=tr.asString();
        if(!original || original.indexOf('{{')<0) return;
        let updated=original;
        Object.keys(tokens).forEach(k=>{updated=updated.split(k).join(String(tokens[k]));});
        if(updated!==original) tr.setText(updated);
      } catch(e){}
    });
    try {
      slide.getTables().forEach(function(table){
        for(let r=0;r<table.getNumRows();r++) for(let c=0;c<table.getNumColumns();c++) {
          try { const tr=table.getCell(r,c).getText(); const original=tr.asString(); if(original && original.indexOf('{{')>=0){ let updated=original; Object.keys(tokens).forEach(k=>{updated=updated.split(k).join(String(tokens[k]));}); if(updated!==original)tr.setText(updated); } } catch(eCell){}
        }
      });
    } catch(eTables){}
  });
  return Object.keys(tokens).length;
}


function execSlidesBuildCustomComparison_(range, emp, filters) {
  if (!range || !range.periodA || !range.periodB) return null;
  const aFrom=marketingDateKey_(range.periodA.dateFrom),aTo=marketingDateKey_(range.periodA.dateTo);
  const bFrom=marketingDateKey_(range.periodB.dateFrom),bTo=marketingDateKey_(range.periodB.dateTo);
  if(!aFrom||!aTo||!bFrom||!bTo||aTo<aFrom||bTo<bFrom) throw new Error('نطاق المقارنة غير صالح.');
  if(aFrom===bFrom&&aTo===bTo) throw new Error('اختر فترتين مختلفتين للمقارنة.');
  const f=filters||{};
  const a=getMarketingReportData_({dateFrom:aFrom,dateTo:aTo,periodType:'custom',campaignFilter:f.campaignFilter||'',govFilter:f.govFilter||'',approvalFilter:f.approvalFilter||'all'},emp);
  const b=getMarketingReportData_({dateFrom:bFrom,dateTo:bTo,periodType:'custom',campaignFilter:f.campaignFilter||'',govFilter:f.govFilter||'',approvalFilter:f.approvalFilter||'all'},emp);
  const fields=[
    {key:'salesUSD',label:'المبيعات النقدية',unit:'USD'},
    {key:'reportCount',label:'عدد التقارير',unit:'تقرير'},
    {key:'pointCount',label:'نقاط الترويج',unit:'نقطة'},
    {key:'adCount',label:'عدد الإعلانات',unit:'إعلان'},
    {key:'adSpendUSD',label:'الإنفاق الإعلاني',unit:'USD'},
    {key:'approvedExpensesUSD',label:'المصاريف المعتمدة',unit:'USD'},
    {key:'totalWeightKg',label:'الوزن المباع',unit:'كغ'},
    {key:'tastingQuantity',label:'مواد التذوق',unit:'وحدة'}
  ];
  const sa=a.summary||{},sb=b.summary||{};
  const rows=fields.map(fld=>{
    const va=Number(sa[fld.key]||0),vb=Number(sb[fld.key]||0);
    const change=va>0?Math.round(((vb-va)/va)*1000)/10:(vb>0?null:0);
    return {key:fld.key,label:fld.label,unit:fld.unit,valueA:va,valueB:vb,changePct:change};
  });
  return {
    type:String(range.type||'custom'),labelA:String(range.periodA.label||'الفترة الأولى'),labelB:String(range.periodB.label||'الفترة الثانية'),
    periodA:{dateFrom:aFrom,dateTo:aTo},periodB:{dateFrom:bFrom,dateTo:bTo},rows:rows,
    qualityWarnings:[].concat(a.qualityWarnings||[],b.qualityWarnings||[]).slice(0,20)
  };
}

function execSlidesExportPptx_(presentationId, title, targetFolderId, emp) {
  const id=String(presentationId||'').trim();
  if(!id) throw new Error('معرّف Google Slides غير متوفر لتصدير PowerPoint.');
  const exportUrl='https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(id)+'/export?mimeType='+encodeURIComponent('application/vnd.openxmlformats-officedocument.presentationml.presentation');
  const response=UrlFetchApp.fetch(exportUrl,{method:'get',headers:{Authorization:'Bearer '+ScriptApp.getOAuthToken()},muteHttpExceptions:true});
  if(response.getResponseCode()!==200) throw new Error('تم إنشاء Google Slides لكن تعذر تصدير PowerPoint. رمز الاستجابة: '+response.getResponseCode());
  const safeName=String(title||'HAMWI_Executive_Report').replace(/[\\/:*?"<>|]/g,'_').slice(0,120);
  const file=DriveApp.createFile(response.getBlob().setName(safeName+'.pptx'));
  if(targetFolderId){try{const folder=DriveApp.getFolderById(targetFolderId);folder.addFile(file);const parents=file.getParents();while(parents.hasNext()){const p=parents.next();if(p.getId()!==targetFolderId)p.removeFile(file);}}catch(e){}}
  try{if(emp&&emp.username&&String(emp.username).indexOf('@')>0)file.addViewer(String(emp.username));}catch(eViewer){}
  return {fileId:file.getId(),fileName:file.getName(),downloadUrl:'https://drive.google.com/uc?export=download&id='+file.getId()};
}


function generateExecutiveGoogleSlides_(payload, emp) {
  payload = payload || {};
  const role = String((emp && emp.systemRole) || '').trim().toLowerCase();
  if (role !== 'admin' && role !== 'manager') {
    throw new Error('توليد عرض Google Slides متاح فقط لحسابات admin و manager');
  }

  // —— المعرّفات الثابتة (القالب + مجلد الحفظ) ——
  const DEFAULT_TEMPLATE_ID = '1TdTo7XUHadcNFsFkoHLm5a_lIJonZZFeHagiW0kheSI';
  const DEFAULT_FOLDER_ID = '1Q1jEg74IPyMSOSI9fsmGyr80nMqTZgLd';

  const periodType = String(payload.periodType || (payload.slideData && payload.slideData.periodType) || 'daily').toLowerCase();
  const d = payload.slideData || {};
  const curSym = String(d.currencySymbol || d.currency || payload.currency || getReportSettingsCurrency_() || 'USD');

  // الوضع: template = نسخ من العرض الأساس، adaptive = بناء ديناميكي حسب الأقسام المختارة.
  const mode = String(payload.mode || 'adaptive').toLowerCase();

  // القالب الثابت لا يستطيع حذف الشرائح حسب اختيارات المستخدم؛ ارفض الطلب الجزئي بدل إظهار أقسام ألغيت من الواجهة.
  const requestedSections = (payload.design && Array.isArray(payload.design.sections))
    ? payload.design.sections
    : (Array.isArray(payload.sections) ? payload.sections : null);
  if (mode === 'template' && requestedSections) {
    const allowedSections = ['summary','comparison','charts','geography','revenue','weights','mallPoints','fieldPoints','brands','competitor','expenses','insights','advertising','quality','annual'];
    const normalizedRequested = Array.from(new Set(requestedSections.map(function(x) { return String(x || '').trim(); }).filter(function(x) { return allowedSections.indexOf(x) >= 0; })));
    if (!normalizedRequested.length) throw new Error('لم يتم اختيار أي قسم للتقرير. اختر قسمًا واحدًا على الأقل.');
    if (normalizedRequested.length !== allowedSections.length) {
      throw new Error('القالب الثابت لا يدعم إخفاء الأقسام. اختر المحرك الذكي Adaptive لتطبيق اختياراتك، أو حدّد جميع الأقسام لاستخدام القالب.');
    }
  }

  const templateId = String(
    payload.templateId ||
    PropertiesService.getScriptProperties().getProperty('EXEC_SLIDES_TEMPLATE_ID') ||
    DEFAULT_TEMPLATE_ID
  ).trim();

  const targetFolderId = String(
    payload.targetFolderId ||
    PropertiesService.getScriptProperties().getProperty('EXEC_SLIDES_FOLDER_ID') ||
    DEFAULT_FOLDER_ID
  ).trim();

  // المحرك الذكي هو المسار الافتراضي؛ القالب الثابت يبقى خيار توافق اختياري.
  if (mode === 'adaptive' || mode === 'smart' || mode === 'dynamic') {
    const design = Object.assign({}, payload.design || {});
    if (!Array.isArray(design.sections) && Array.isArray(payload.sections)) design.sections = payload.sections;
    // Keep an explicit empty selection empty; the slide builder validates it and never defaults it to all sections.
    const dateFrom = String(payload.dateFrom || d.dateFrom || '').trim();
    const dateTo = String(payload.dateTo || d.dateTo || '').trim();
    let marketingData = null;
    if (design.includeMarketingData !== false && dateFrom && dateTo) {
      try {
        marketingData = getMarketingReportData_({dateFrom:dateFrom,dateTo:dateTo,periodType:periodType,campaignFilter:payload.campaignFilter||'',govFilter:payload.govFilter||'',approvalFilter:payload.approvalFilter||'all'}, emp);
      } catch (eMarketing) {
        // لا نفشل التقرير التشغيلي إذا لم تكن وحدة الإعلانات متاحة أو لا توجد صلاحيات لها.
        marketingData = {qualityWarnings:['تعذر تحميل بيانات مركز الإعلانات: '+String(eMarketing.message||eMarketing)]};
      }
    }
    let comparisonData=null;
    if(payload.comparisonRange && design.includeComparison!==false) {
      comparisonData=execSlidesBuildCustomComparison_(payload.comparisonRange,emp,{campaignFilter:payload.campaignFilter||'',govFilter:payload.govFilter||'',approvalFilter:payload.approvalFilter||'all'});
    }
    let siteReadings = null;
    try { siteReadings = execCollectSiteOperationalReadings_(dateFrom, dateTo, emp); } catch(eSiteReadings) { siteReadings = null; }
    const enrichedSlideData = Object.assign({}, d, { siteReadings: siteReadings });
    const enrichedDesign = Object.assign({}, design, { siteReadings: siteReadings });
    const built = buildAdaptiveExecutiveSlides_(enrichedSlideData, periodType, enrichedDesign, marketingData, targetFolderId, comparisonData);
    const adaptiveUrl = 'https://docs.google.com/presentation/d/' + built.presentationId + '/edit';
    let pptxExport=null;
    if(payload.exportPptx===true) pptxExport=execSlidesExportPptx_(built.presentationId,String((design&&design.title)||d.presentationTitle||('HAMWI_Report_'+periodType)),targetFolderId,emp);
    try {
      const props = PropertiesService.getScriptProperties();
      if (templateId) props.setProperty('EXEC_SLIDES_TEMPLATE_ID', templateId);
      if (targetFolderId) props.setProperty('EXEC_SLIDES_FOLDER_ID', targetFolderId);
    } catch(ePropsAdaptive){}
    return {
      status:'success', presentationId:built.presentationId, url:adaptiveUrl,
      presentationUrl:adaptiveUrl, title:String((design && design.title) || d.presentationTitle || ('HAMWI — تقرير '+periodType)), periodType:periodType, mode:'adaptive',
      slideCount:built.slideCount, theme:built.theme, layout:built.layout||'executive', folderId:targetFolderId, folderWarning:built.folderWarning || '',
      downloadUrl:pptxExport&&pptxExport.downloadUrl||'',pptxFileName:pptxExport&&pptxExport.fileName||'',
      comparison:comparisonData?{type:comparisonData.type,labelA:comparisonData.labelA,labelB:comparisonData.labelB}:null,
      message:'تم إنشاء العرض بمحرك HAMWI التكيفي؛ أُضيفت الرسوم والصفحات التي تحتوي بيانات فقط.' + (pptxExport?' وتم تجهيز ملف PowerPoint.':'') + (built.folderWarning ? ' '+built.folderWarning : '')
    };
  }

  // حفظ المعرّفات في Script Properties للمرات القادمة
  try {
    const props = PropertiesService.getScriptProperties();
    if (templateId) props.setProperty('EXEC_SLIDES_TEMPLATE_ID', templateId);
    if (targetFolderId) props.setProperty('EXEC_SLIDES_FOLDER_ID', targetFolderId);
  } catch (eProp) {}

  // ——— مسار احتياطي برمجي ———
  if (mode === 'programmatic') {
    const presentationId = buildExecutiveSlidesProgrammatic_(d, periodType, curSym);
    const file = DriveApp.getFileById(presentationId);
    if (targetFolderId) {
      try {
        const folder = DriveApp.getFolderById(targetFolderId);
        folder.addFile(file);
        try {
          const parents = file.getParents();
          while (parents.hasNext()) {
            const p = parents.next();
            if (p.getId() !== targetFolderId) p.removeFile(file);
          }
        } catch (eMove) {}
      } catch (eFolder) {}
    }
    const openUrl = 'https://docs.google.com/presentation/d/' + presentationId + '/edit';
    return {
      status: 'success',
      presentationId: presentationId,
      url: openUrl,
      presentationUrl: openUrl,
      title: file.getName(),
      periodType: periodType,
      mode: 'programmatic',
      folderId: targetFolderId,
      message: 'تم إنشاء عرض Google Slides برمجياً'
    };
  }

  if (!templateId) throw new Error('معرّف قالب Google Slides غير محدد');

  const title = String(
    d.presentationTitle ||
    ('تقرير الترويج - ' + (d.periodLabel || periodType))
  );

  // 1) نسخ العرض الأساس إلى المجلد المطلوب
  const templateFile = DriveApp.getFileById(templateId);
  let copiedFile;
  if (targetFolderId) {
    try {
      copiedFile = templateFile.makeCopy(title, DriveApp.getFolderById(targetFolderId));
    } catch (eCopy) {
      copiedFile = templateFile.makeCopy(title);
      try {
        DriveApp.getFolderById(targetFolderId).addFile(copiedFile);
      } catch (eAdd) {}
    }
  } else {
    copiedFile = templateFile.makeCopy(title);
  }

  const presentationId = copiedFile.getId();
  const deck = (typeof SlidesApp !== 'undefined') ? (SlidesApp.openById(presentationId)) : null;
  if (!deck) throw new Error('تعذر فتح نسخة Google Slides');
  const slides = deck.getSlides();
  // يتيح للقالب استخدام علامات {{TOKEN}} بدل الاعتماد فقط على أرقام الأشكال.
  execSlidesFillTemplateTokens_(deck, d);

  // ——— أدوات تعبئة آمنة ———
  function safeSetText(shape, newText) {
    if (newText === undefined || newText === null) return false;
    try {
      if (!shape || typeof shape.getText !== 'function') return false;
      const tr = shape.getText();
      if (!tr || typeof tr.setText !== 'function') return false;
      tr.setText(String(newText));
      return true;
    } catch (e) {
      return false;
    }
  }

  function setShapeText(slideIdx, shapeIdx, newText) {
    try {
      const slide = slides[slideIdx];
      if (!slide) return;
      const shapes = slide.getShapes();
      const shape = shapes[shapeIdx];
      if (!shape) return;
      safeSetText(shape, newText);
    } catch (e) {}
  }

  /** تعبئة بالنص عبر البحث عن نص يحتوي مفتاحاً (بديل مرن لأرقام الأشكال) */
  function replaceInSlide(slideIdx, findText, replaceText) {
    try {
      const slide = slides[slideIdx];
      if (!slide) return;
      slide.getShapes().forEach(function (shape) {
        try {
          if (typeof shape.getText !== 'function') return;
          const tr = shape.getText();
          if (!tr) return;
          const cur = tr.asString();
          if (cur && cur.indexOf(findText) !== -1) {
            tr.setText(cur.split(findText).join(String(replaceText)));
          }
        } catch (e1) {}
      });
    } catch (e) {}
  }

  function fillTableRows(slideIdx, tableIdx, rows) {
    if (!Array.isArray(rows)) return;
    try {
      const slide = slides[slideIdx];
      if (!slide) return;
      const tables = slide.getTables();
      const table = tables[tableIdx || 0];
      if (!table) return;
      const totalRows = table.getNumRows();
      const numCols = table.getNumColumns();
      for (let r = 1; r < totalRows; r++) {
        const dataRow = rows[r - 1];
        for (let c = 0; c < numCols; c++) {
          const val = dataRow && dataRow[c] !== undefined ? String(dataRow[c]) : '';
          try {
            const cell = table.getCell(r, c);
            if (cell && typeof cell.getText === 'function') {
              const tr = cell.getText();
              if (tr && typeof tr.setText === 'function') tr.setText(val);
            }
          } catch (eCell) {}
        }
      }
      // صفوف زيادة في القالب تُفرَّغ (تم أعلاه بـ '')
    } catch (e) {}
  }

  function slideHasMeaningfulText(slide) {
    try {
      const shapes = slide.getShapes();
      for (let i = 0; i < shapes.length; i++) {
        try {
          if (typeof shapes[i].getText !== 'function') continue;
          const t = String(shapes[i].getText().asString() || '').replace(/\s+/g, ' ').trim();
          if (t && t.length > 2) return true;
        } catch (e1) {}
      }
      const tables = slide.getTables();
      for (let ti = 0; ti < tables.length; ti++) {
        const table = tables[ti];
        for (let r = 0; r < table.getNumRows(); r++) {
          for (let c = 0; c < table.getNumColumns(); c++) {
            try {
              const t = String(table.getCell(r, c).getText().asString() || '').replace(/\s+/g, ' ').trim();
              if (t && t.length > 1) return true;
            } catch (e2) {}
          }
        }
      }
    } catch (e) {}
    return false;
  }

  function removeEmptySlides_() {
    // من النهاية للبداية حتى لا تتغير الفهارس
    for (let i = slides.length - 1; i >= 0; i--) {
      try {
        if (!slideHasMeaningfulText(slides[i])) {
          // لا تحذف الشريحة الأولى (غلاف) أبداً
          if (i === 0) continue;
          slides[i].remove();
        }
      } catch (eRem) {}
    }
  }

  // ——— تعبئة ديناميكية حسب بيانات الواجهة ———
  // شريحة 0: غلاف
  if (d.s1Title) setShapeText(0, 3, d.s1Title);
  if (d.s1Subtitle) setShapeText(0, 4, d.s1Subtitle);
  if (d.presentationTitle) {
    // محاولة تعبئة أي صندوق عنوان ظاهر
    try {
      const s0 = slides[0];
      if (s0) {
        const shs = s0.getShapes();
        for (let i = 0; i < Math.min(shs.length, 8); i++) {
          try {
            const t = shs[i].getText && shs[i].getText().asString();
            if (t && (/تقرير|الترويج|HAMWI|يومي|أسبوعي|شهري|سنوي/i.test(t) || t.trim().length < 3)) {
              // لا تمسح شعارات ثابتة قصيرة جداً
            }
          } catch (eT) {}
        }
      }
    } catch (e0) {}
  }

  // شريحة 1: مؤشرات
  if (d.s2Title) setShapeText(1, 6, d.s2Title);
  if (d.totalPoints !== undefined) setShapeText(1, 9, String(d.totalPoints));
  if (d.totalSalesNum !== undefined) setShapeText(1, 11, String(d.totalSalesNum));
  if (d.totalWeightNum !== undefined) setShapeText(1, 13, String(d.totalWeightNum));
  if (d.tastingCupsNum !== undefined) setShapeText(1, 15, String(d.tastingCupsNum));
  if (d.tastingExtra1 !== undefined) setShapeText(1, 17, String(d.tastingExtra1));
  if (d.tastingExtra2 !== undefined) setShapeText(1, 18, String(d.tastingExtra2));
  // KPIs البرمجية أيضاً
  if (d.kpiPoints) setShapeText(1, 9, String(d.kpiPoints));
  if (d.kpiCash) setShapeText(1, 11, String(d.kpiCash).replace(/\s+\S+$/, '')); // رقم فقط إن أمكن

  // شريحة 2: توزيع جغرافي — ديناميكي
  if (d.s3TotalText) setShapeText(2, 6, d.s3TotalText);
  const govItems = Array.isArray(d.s3GovItems) ? d.s3GovItems : [];
  // الأزواج الافتراضية في القالب (اسم/عدد)
  const defaultGovSlots = [
    { nameShape: 9, countShape: 10 },
    { nameShape: 12, countShape: 13 },
    { nameShape: 15, countShape: 16 },
    { nameShape: 18, countShape: 19 },
    { nameShape: 21, countShape: 22 },
    { nameShape: 24, countShape: 25 }
  ];
  govItems.forEach(function (item, idx) {
    const slot = defaultGovSlots[idx] || {};
    const nameShape = item.nameShape !== undefined ? item.nameShape : slot.nameShape;
    const countShape = item.countShape !== undefined ? item.countShape : slot.countShape;
    if (nameShape !== undefined && item.name !== undefined) setShapeText(2, nameShape, item.name);
    if (countShape !== undefined && item.count !== undefined) setShapeText(2, countShape, String(item.count));
  });
  // إفراغ الخانات الزائدة في القالب إن كانت المحافظات أقل
  for (let gi = govItems.length; gi < defaultGovSlots.length; gi++) {
    setShapeText(2, defaultGovSlots[gi].nameShape, '');
    setShapeText(2, defaultGovSlots[gi].countShape, '');
  }
  // إذا وُجدت محافظات أكثر من خانات القالب → شريحة إضافية بجدول
  if (govItems.length > defaultGovSlots.length) {
    try {
      const extra = deck.appendSlide(SlidesApp.PredefinedLayout.BLANK);
      const titleBox = extra.insertShape(SlidesApp.ShapeType.TEXT_BOX, 30, 20, 660, 36);
      safeSetText(titleBox, 'توزيع نقاط إضافي حسب المحافظات');
      const extraRows = govItems.slice(defaultGovSlots.length);
      const numRows = Math.min(extraRows.length + 1, 15);
      const tbl = extra.insertTable(numRows, 2, 30, 70, 660, Math.min(300, 28 * numRows));
      safeSetText(tbl.getCell(0, 0), 'المحافظة / المنطقة');
      safeSetText(tbl.getCell(0, 1), 'عدد النقاط');
      for (let r = 0; r < extraRows.length && r + 1 < numRows; r++) {
        safeSetText(tbl.getCell(r + 1, 0), String(extraRows[r].name || ''));
        safeSetText(tbl.getCell(r + 1, 1), String(extraRows[r].count || 0));
      }
    } catch (eGovExtra) {}
  }

  // شريحة 3: إيرادات
  if (d.s4TotalText) setShapeText(3, 4, d.s4TotalText);
  if (d.mallsSalesText) setShapeText(3, 8, d.mallsSalesText);
  if (d.indirectSalesText) setShapeText(3, 10, d.indirectSalesText);
  if (Array.isArray(d.s4CampaignAmounts)) {
    d.s4CampaignAmounts.forEach(function (pair) {
      if (Array.isArray(pair) && pair.length >= 2) setShapeText(3, pair[0], pair[1]);
    });
  }

  // شريحة 4: أوزان
  if (d.s5TotalWeightText) setShapeText(4, 8, d.s5TotalWeightText);
  if (d.s5WeightHeading) setShapeText(4, 11, d.s5WeightHeading);
  if (Array.isArray(d.s5WeightItems)) {
    d.s5WeightItems.forEach(function (pair) {
      if (Array.isArray(pair) && pair.length >= 2) setShapeText(4, pair[0], pair[1]);
    });
  }

  // شرائح 5-6: جداول النقاط
  if (d.s6CountText) setShapeText(5, 1, d.s6CountText);
  if (Array.isArray(d.s6TableRows)) fillTableRows(5, 0, d.s6TableRows);
  if (d.s7CountText) setShapeText(6, 3, d.s7CountText);
  if (Array.isArray(d.s7TableRows)) fillTableRows(6, 0, d.s7TableRows);

  // شريحة 7: كفاءة
  if (d.s8CityRatio !== undefined) setShapeText(7, 11, String(d.s8CityRatio));
  if (d.s8HamwiRatio !== undefined) setShapeText(7, 13, String(d.s8HamwiRatio));
  if (d.s8CityCupsPerKg !== undefined) setShapeText(7, 15, String(d.s8CityCupsPerKg));
  if (d.s8HamwiCupsPerKg !== undefined) setShapeText(7, 17, String(d.s8HamwiCupsPerKg));

  // شريحة 8: استخلاصات
  if (d.summary1 !== undefined) setShapeText(8, 6, d.summary1);
  if (d.summary2 !== undefined) setShapeText(8, 7, d.summary2);
  if (d.summary3 !== undefined) setShapeText(8, 8, d.summary3);
  if (d.summary4 !== undefined) setShapeText(8, 9, d.summary4);

  // شريحة براندات إضافية عند الحاجة
  if (Array.isArray(d.brandSummaryRows) && d.brandSummaryRows.length > 0) {
    try {
      const bSlide = deck.appendSlide(SlidesApp.PredefinedLayout.BLANK);
      const titleBox = bSlide.insertShape(SlidesApp.ShapeType.TEXT_BOX, 30, 20, 660, 40);
      safeSetText(titleBox, String(d.brandSummaryTitle || 'ملخص الحملات والبراندات'));
      const headers = ['الحملة / البراند', 'المبيعات', 'الوزن (كغ)', 'التذوق', 'بيع / كغ تذوق'];
      const numRows = Math.min(d.brandSummaryRows.length + 1, 12);
      const tbl = bSlide.insertTable(numRows, headers.length, 30, 75, 660, 260);
      for (let c = 0; c < headers.length; c++) safeSetText(tbl.getCell(0, c), headers[c]);
      for (let r = 1; r < numRows; r++) {
        const row = d.brandSummaryRows[r - 1] || [];
        for (let c = 0; c < headers.length; c++) {
          safeSetText(tbl.getCell(r, c), String(row[c] !== undefined ? row[c] : ''));
        }
      }
    } catch (eBrand) {}
  }

  // حذف الشرائح الفارغة (بعد التعبئة)
  try { removeEmptySlides_(); } catch (eEmpty) {}

  const openUrl = 'https://docs.google.com/presentation/d/' + presentationId + '/edit';
  let templatePptx=null;
  if(payload.exportPptx===true) templatePptx=execSlidesExportPptx_(presentationId,title,targetFolderId,emp);
  return {
    status: 'success',
    presentationId: presentationId,
    url: openUrl,
    presentationUrl: openUrl,
    title: title,
    periodType: periodType,
    mode: 'template',
    templateId: templateId,
    folderId: targetFolderId,
    downloadUrl:templatePptx&&templatePptx.downloadUrl||'',pptxFileName:templatePptx&&templatePptx.fileName||'',
    message: 'تم إنشاء نسخة من عرض HAMWI وحفظها في المجلد المحدد' + (templatePptx?' مع تصدير PowerPoint.':'')
  };
}


function getExecutiveReportData(userId, userRole, userName, params) {
  params = params || {};
  const role = String(userRole || '').trim().toLowerCase();
  if (role !== 'admin' && role !== 'manager') throw new Error('التقرير التنفيذي متاح للمدير والإداري فقط.');
  ensureMarketingSchema_();
  const uid = String(userId || '').trim();
  const all = getReports(uid, role, userName || '', 'all');
  // التقارير التشغيلية في هذا الموقع مخصصة للبنان؛ نستبعد السجلات المعروفة من سوريا.
  const reports = (Array.isArray(all) ? all : []).filter(marketingIsLebanonReport_);

  let productsMeta = {};
  try {
    const db = getInitialData(false);
    if (db && db.products) productsMeta = db.products;
  } catch (e) {}

  const liveCurrency = getReportSettingsCurrency_();

  return {
    status: 'success',
    country: 'Lebanon',
    currency: liveCurrency,
    periodType: String(params.periodType || 'daily'),
    startDate: String(params.startDate || ''),
    endDate: String(params.endDate || ''),
    reports: reports,
    productsMeta: productsMeta
  };
}



// قائمة منسقي البيع المباشر من ورقة Employees (لا تعتمد على سجل المستخدمين المصغر).
function getDirectSalesEmployees_() {
  // متاح لكل مستخدم مصادق — أسماء المنسقين/الموظفين من عمود الاسم (B) وليست مقتصرة على admin.
  const sh = aSheet.getSheetByName('Employees');
  if (!sh || sh.getLastRow() < 2) return {status:'success', employees:[]};
  // مهم: getLastRow() بالكامل — السابق (getLastRow()-1) كان يستبعد آخر صف وقد يفرّغ القائمة.
  const last = sh.getLastRow();
  const lastCol = Math.max(7, sh.getLastColumn());
  const values = sh.getRange(2, 1, last, lastCol).getDisplayValues();
  const employees = values.map(row => ({
    id: String(row[0] || '').trim() || String(row[2] || '').trim(),
    name: String(row[1] || '').trim(),
    displayName: String(row[1] || '').trim(),
    username: String(row[2] || '').trim(),
    role: String(row[4] || '').trim().toLowerCase(),
    jobPosition: String(row[5] || '').trim()
  })).filter(x => x.name);
  return {status:'success', employees: employees};
}

// تقرير البيع المباشر — حفظ آمن كسجل مستقل دون تغيير بنية Reports الحالية.
function nextDirectSalesNumericId_() {
  // مثل رقم التقرير في صفحة Reports: Date.now() أرقام فقط (مثال 1797759452773)
  var id = String(Date.now());
  try {
    var sh = aSheet.getSheetByName('DirectSalesReports');
    if (sh && sh.getLastRow() >= 2) {
      var existing = sh.getRange(2, 1, sh.getLastRow(), 1).getValues().map(function (r) {
        return String(r[0] == null ? '' : r[0]).trim();
      });
      var guard = 0;
      while (existing.indexOf(id) !== -1 && guard < 20) {
        id = String(Date.now()) + String(Math.floor(Math.random() * 10));
        guard++;
      }
    }
  } catch (e) {}
  return id;
}

function ensureDirectSalesLineSheet_(name, headers) {
  var sh = aSheet.getSheetByName(name);
  if (!sh) sh = aSheet.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    sh.setFrozenRows(1);
  } else {
    var first = String(sh.getRange(1, 1).getValue() || '').trim().toLowerCase();
    if (!first) {
      sh.getRange(1, 1, 1, headers.length).setValues([headers]);
      sh.setFrozenRows(1);
    }
  }
  return sh;
}

function saveDirectSalesReport_(payload, emp) {
  if (!emp || !emp.id) throw new Error('جلسة المستخدم غير صالحة.');
  const rows = Array.isArray(payload.items) ? payload.items : [];
  if (!String(payload.festival || '').trim()) throw new Error('اسم المهرجان مطلوب.');
  if (!rows.length) throw new Error('أضف صنفاً واحداً على الأقل.');
  if (!String(payload.dateFrom || '').trim() || !String(payload.dateTo || '').trim()) throw new Error('تاريخ بداية ونهاية التقرير مطلوبان.');
  if (!String(payload.coordinator || '').trim()) throw new Error('اسم المنسق مطلوب.');
  if (!rows.length || rows.some(x => !String(x.code || '').trim() || x.received == null || x.returned == null || x.gifts == null || x.price == null)) throw new Error('بيانات جميع مواد البيع مطلوبة.');
  const tastingRows = Array.isArray(payload.tastingExpenses) ? payload.tastingExpenses : [];
  if (!tastingRows.length || tastingRows.some(x => !String(x.code || '').trim() || x.withdraw == null || x.returned == null || x.issued == null)) throw new Error('بيانات جميع مواد التذوق مطلوبة.');
  const paymentRows = Array.isArray(payload.payments) ? payload.payments : [];
  if (!paymentRows.length || paymentRows.some(x => !String(x.date || '').trim() || x.amount == null || !String(x.notes || '').trim())) throw new Error('تاريخ ومبلغ وملاحظات كل دفعة مطلوبة.');
  const expenseRows = Array.isArray(payload.expenses) ? payload.expenses : [];
  if (!expenseRows.length || expenseRows.some(x => !String(x.name || '').trim() || x.amount == null)) throw new Error('اسم ومبلغ كل بند مصروف مطلوبان.');

  const sh = aSheet.getSheetByName('DirectSalesReports') || aSheet.insertSheet('DirectSalesReports');
  const headers = ['id','festival','dateFrom','dateTo','coordinator','itemsJson','expensesJson','pettyExpenses','expenseNotes','paymentsJson','salesTotal','paymentsTotal','balance','balanceStatus','createdAt','createdById','createdByName','tastingExpensesJson','sectionsJson','festivalPeopleJson'];
  if (sh.getLastRow() === 0) { sh.getRange(1,1,1,headers.length).setValues([headers]); sh.setFrozenRows(1); }
  else {
    const existingHeaders = sh.getRange(1,1,1,Math.max(1,sh.getLastColumn())).getValues()[0].map(String);
    ['tastingExpensesJson','sectionsJson','festivalPeopleJson'].forEach(function(h){ if(!existingHeaders.includes(h)){ sh.getRange(1,sh.getLastColumn()+1).setValue(h); existingHeaders.push(h); } });
  }
  // رقم التقرير أرقام فقط بنفس أسلوب Reports (Date.now)
  const id = nextDirectSalesNumericId_();
  const salesTotal = Number(payload.salesTotal || 0), paymentsTotal = Number(payload.paymentsTotal || 0), pettyExpenses = Number(payload.pettyExpenses || 0);
  sh.appendRow([id,String(payload.festival||''),String(payload.dateFrom||''),String(payload.dateTo||''),String(payload.coordinator||''),JSON.stringify(rows),JSON.stringify(payload.expenses||[]),pettyExpenses,String(payload.expenseNotes||''),JSON.stringify(payload.payments||[]),salesTotal,paymentsTotal,Number(payload.balance||0),String(payload.balanceStatus||''),new Date(),String(emp.id),String(emp.name||''),JSON.stringify(payload.tastingExpenses||[]),JSON.stringify(payload.sections||[]),JSON.stringify(Array.isArray(payload.festivalPeople)?payload.festivalPeople:[])]);

  // ===== صفحة المبيعات: idreport | item | quantity | price | notes =====
  const salesSheet = ensureDirectSalesLineSheet_('DirectSales_Sales', ['idreport','item','quantity','price','notes']);
  const salesLines = [];
  rows.forEach(function (item) {
    salesLines.push([
      id,
      String(item.name || item.code || ''),
      Number(item.sold != null ? item.sold : Math.max(0, Number(item.received||0) - Number(item.returned||0) - Number(item.gifts||0))),
      Number(item.price || 0),
      String(item.notes || item.unit || '')
    ]);
  });
  (Array.isArray(payload.sections) ? payload.sections : []).forEach(function (section) {
    (Array.isArray(section.items) ? section.items : []).forEach(function (item) {
      salesLines.push([
        id,
        String(item.name || item.code || ''),
        Number(item.sold != null ? item.sold : Math.max(0, Number(item.received||0) - Number(item.returned||0) - Number(item.gifts||0))),
        Number(item.price || 0),
        'قسم ' + String(section.section || '')
      ]);
    });
  });
  if (salesLines.length) {
    salesSheet.getRange(salesSheet.getLastRow() + 1, 1, salesLines.length, 5).setValues(salesLines);
  }

  // ===== صفحة المصاريف: idreport | item | quantity | notes (+ الهدايا) =====
  const expSheet = ensureDirectSalesLineSheet_('DirectSales_Expenses', ['idreport','item','quantity','notes']);
  const expLines = [];
  // الهدايا من مواد البيع → المصاريف
  rows.forEach(function (item) {
    const g = Number(item.gifts || 0);
    if (g > 0) {
      expLines.push([id, String(item.name || item.code || ''), g, 'هدايا']);
    }
  });
  (Array.isArray(payload.sections) ? payload.sections : []).forEach(function (section) {
    (Array.isArray(section.items) ? section.items : []).forEach(function (item) {
      const g = Number(item.gifts || 0);
      if (g > 0) {
        expLines.push([id, String(item.name || item.code || ''), g, 'هدايا - قسم ' + String(section.section || '')]);
      }
    });
  });
  if (expLines.length) {
    expSheet.getRange(expSheet.getLastRow() + 1, 1, expLines.length, 4).setValues(expLines);
  }

  // ===== صفحة المصاريف النثرية: idreport | item | quantity | notes =====
  const pettySheet = ensureDirectSalesLineSheet_('DirectSales_PettyExpenses', ['idreport','item','quantity','notes']);
  const pettyLines = [];
  expenseRows.forEach(function (ex) {
    pettyLines.push([
      id,
      String(ex.name || ''),
      Number(ex.amount || 0),
      String(ex.notes || payload.expenseNotes || 'مصروف نثري')
    ]);
  });
  // إن وُجد إجمالي نثري فقط بدون بنود تفصيلية
  if (!pettyLines.length && pettyExpenses > 0) {
    pettyLines.push([id, 'مصاريف نثرية', pettyExpenses, String(payload.expenseNotes || '')]);
  }
  if (pettyLines.length) {
    pettySheet.getRange(pettySheet.getLastRow() + 1, 1, pettyLines.length, 4).setValues(pettyLines);
  }

  // ===== صفحة الدفعات المسلمة: idreport | date | amount | notes =====
  const paySheet = ensureDirectSalesLineSheet_('DirectSales_Payments', ['idreport','date','amount','notes']);
  const payLines = paymentRows.map(function (p) {
    return [id, String(p.date || ''), Number(p.amount || 0), String(p.notes || '')];
  });
  if (payLines.length) {
    paySheet.getRange(paySheet.getLastRow() + 1, 1, payLines.length, 4).setValues(payLines);
  }

  // أوراق الأقسام التفصيلية (كما سبق)
  const sectionHeaders = ['reportId','sectionNo','festival','dateFrom','dateTo','coordinator','productCode','productName','unit','withdrawnFromPreviousReturn','returned','gifts','sold','price','total','createdAt','createdById'];
  (Array.isArray(payload.sections) ? payload.sections : []).slice(0,4).forEach(section => {
    const sectionNo = Number(section.section || 2);
    const sheetName = 'DirectSalesSection' + sectionNo;
    let sectionSheet = aSheet.getSheetByName(sheetName);
    if (!sectionSheet) sectionSheet = aSheet.insertSheet(sheetName);
    if (sectionSheet.getLastRow() === 0) { sectionSheet.getRange(1,1,1,sectionHeaders.length).setValues([sectionHeaders]); sectionSheet.setFrozenRows(1); }
    (Array.isArray(section.items) ? section.items : []).forEach(item => sectionSheet.appendRow([id,sectionNo,String(payload.festival||''),String(payload.dateFrom||''),String(payload.dateTo||''),String(payload.coordinator||''),String(item.code||''),String(item.name||''),String(item.unit||''),Number(item.received||0),Number(item.returned||0),Number(item.gifts||0),Number(item.sold||0),Number(item.price||0),Number(item.total||0),new Date(),String(emp.id)]));
  });
  // ===== صفحات مستقلة للتجميع التراكمي: معلومات التقرير، مواد التذوق، والمروجون =====
  // تُنشأ أوراق Google Sheets تلقائياً عند أول إرسال، وتضاف السجلات أسفل البيانات السابقة.
  const reportInfoSheet = ensureDirectSalesLineSheet_('DirectSales_ReportInfo', [
    'reportId','festival','dateFrom','dateTo','coordinator','festivalPeople','salesTotal','paymentsTotal',
    'pettyExpenses','balance','balanceStatus','createdAt','createdById','createdByName'
  ]);
  reportInfoSheet.appendRow([
    id,String(payload.festival||''),String(payload.dateFrom||''),String(payload.dateTo||''),
    String(payload.coordinator||''),JSON.stringify(Array.isArray(payload.festivalPeople)?payload.festivalPeople:[]),
    salesTotal,paymentsTotal,pettyExpenses,Number(payload.balance||0),String(payload.balanceStatus||''),
    new Date(),String(emp.id),String(emp.name||'')
  ]);

  const tastingSheet = ensureDirectSalesLineSheet_('DirectSales_TastingExpenses', [
    'reportId','festival','dateFrom','dateTo','coordinator','productCode','item','unit','withdraw','returned','issued','createdAt','createdById'
  ]);
  const tastingLines = tastingRows.map(function (item) {
    return [
      id,String(payload.festival||''),String(payload.dateFrom||''),String(payload.dateTo||''),
      String(payload.coordinator||''),String(item.code||''),String(item.name||item.code||''),
      String(item.unit||''),Number(item.withdraw||0),Number(item.returned||0),Number(item.issued||0),
      new Date(),String(emp.id)
    ];
  });
  if(tastingLines.length)tastingSheet.getRange(tastingSheet.getLastRow()+1,1,tastingLines.length,13).setValues(tastingLines);

  const promotersSheet = ensureDirectSalesLineSheet_('DirectSales_Promoters', [
    'reportId','festival','dateFrom','dateTo','coordinator','promoterName','createdAt','createdById','createdByName'
  ]);
  const promoterNames = [...new Set((Array.isArray(payload.festivalPeople)?payload.festivalPeople:[])
    .map(x=>String(x||'').trim()).filter(Boolean))];
  const promoterLines = promoterNames.length ? promoterNames.map(name=>[
    id,String(payload.festival||''),String(payload.dateFrom||''),String(payload.dateTo||''),
    String(payload.coordinator||''),name,new Date(),String(emp.id),String(emp.name||'')
  ]) : [[id,String(payload.festival||''),String(payload.dateFrom||''),String(payload.dateTo||''),
    String(payload.coordinator||''),'',new Date(),String(emp.id),String(emp.name||'')]];
  promotersSheet.getRange(promotersSheet.getLastRow()+1,1,promoterLines.length,9).setValues(promoterLines);

  return {status:'success',id,message:'تم حفظ تقرير البيع المباشر بنجاح.'};
}


function getReportSettingsCurrency_() {
  try {
    const sh = (typeof aSheet !== 'undefined' && aSheet && typeof aSheet.getSheetByName === 'function')
      ? aSheet.getSheetByName(HAMWI_REPORT_SETTINGS_SHEET_ || 'ReportSettings')
      : null;
    if (!sh || sh.getLastRow() < 2) return 'USD';
    const lastCol = Math.max(2, Math.min(5, sh.getLastColumn()));
    const rows = sh.getRange(2, 1, sh.getLastRow(), lastCol).getValues();
    for (let i = 0; i < rows.length; i++) {
      const key = String((rows[i] && rows[i][0]) || '').trim().toLowerCase();
      // يدعم مفتاح currency أو «العملة»
      if (key === 'currency' || key === 'العملة' || key === 'currencysymbol' || key === 'currency_symbol') {
        const val = String((rows[i] && rows[i][1]) || '').trim();
        if (val) return val;
      }
    }
    // صفوف key/value بأسماء أعمدة مختلفة في الصف الأول
    try {
      const headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h || '').trim().toLowerCase());
      const keyIdx = Math.max(0, headers.indexOf('key') >= 0 ? headers.indexOf('key') : headers.indexOf('setting'));
      const valIdx = headers.indexOf('value') >= 0 ? headers.indexOf('value') : 1;
      for (let i = 0; i < rows.length; i++) {
        const key = String((rows[i] && rows[i][keyIdx]) || '').trim().toLowerCase();
        if (key === 'currency' || key === 'العملة') {
          const val = String((rows[i] && rows[i][valIdx]) || '').trim();
          if (val) return val;
        }
      }
    } catch (e2) {}
  } catch (e) {}
  return 'USD';
}


function normalizeCurrencyCode_(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'USD';
  const up = s.toUpperCase();
  const map = {
    'USD': 'USD', '$': 'USD', 'US$': 'USD', 'دولار': 'USD', 'دولار أمريكي': 'USD', 'دولار امريكي': 'USD',
    'SYP': 'SYP', 'ل.س': 'SYP', 'ليرة سورية': 'SYP',
    'LBP': 'LBP', 'ل.ل': 'LBP', 'ليرة لبنانية': 'LBP',
    'EUR': 'EUR', '€': 'EUR', 'يورو': 'EUR',
    'GBP': 'GBP', '£': 'GBP', 'جنيه إسترليني': 'GBP', 'جنيه استرليني': 'GBP',
    'SAR': 'SAR', 'ر.س': 'SAR', 'ريال سعودي': 'SAR',
    'AED': 'AED', 'د.إ': 'AED', 'درهم إماراتي': 'AED', 'درهم اماراتي': 'AED',
    'IQD': 'IQD', 'د.ع': 'IQD', 'دينار عراقي': 'IQD',
    'JOD': 'JOD', 'د.أ': 'JOD', 'دينار أردني': 'JOD', 'دينار اردني': 'JOD',
    'TRY': 'TRY', '₺': 'TRY', 'ليرة تركية': 'TRY',
    'EGP': 'EGP', 'ج.م': 'EGP', 'جنيه مصري': 'EGP',
    'KWD': 'KWD', 'د.ك': 'KWD', 'دينار كويتي': 'KWD',
    'QAR': 'QAR', 'ر.ق': 'QAR', 'ريال قطري': 'QAR',
    'BHD': 'BHD', 'د.ب': 'BHD', 'دينار بحريني': 'BHD',
    'OMR': 'OMR', 'ر.ع': 'OMR', 'ريال عماني': 'OMR',
    'MAD': 'MAD', 'د.م.': 'MAD', 'درهم مغربي': 'MAD',
    'TND': 'TND', 'د.ت': 'TND', 'دينار تونسي': 'TND',
    'DZD': 'DZD', 'د.ج': 'DZD', 'دينار جزائري': 'DZD',
    'LYD': 'LYD', 'د.ل': 'LYD', 'دينار ليبي': 'LYD',
    'JPY': 'JPY', '¥': 'JPY', 'ين ياباني': 'JPY',
    'CNY': 'CNY', 'يوان صيني': 'CNY',
    'CHF': 'CHF', 'فرنك سويسري': 'CHF',
    'CAD': 'CAD', 'دولار كندي': 'CAD',
    'AUD': 'AUD', 'دولار أسترالي': 'AUD', 'دولار استرالي': 'AUD',
    'INR': 'INR', '₹': 'INR', 'روبية هندية': 'INR',
    'RUB': 'RUB', '₽': 'RUB', 'روبل روسي': 'RUB'
  };
  return map[up] || map[s] || s;
}


function isReportInManagerScope_(report, emp) {
  const role = String((emp && (emp.systemRole || emp.role)) || '').trim().toLowerCase();
  if (role === 'admin') return true;
  if (role !== 'manager') return true;
  const mgrId = String((emp && emp.id) || '').trim();
  const teamIds = new Set(typeof getTeamMemberIds === 'function' ? (getTeamMemberIds(mgrId, 'manager') || []) : []);
  const mgrName = String((emp && (emp.name || emp.username)) || '').trim();
  const mgrMap = typeof getEmployeeMgrMap === 'function' ? getEmployeeMgrMap() : {};
  const subNames = typeof collectSubordinateNames === 'function' ? collectSubordinateNames(mgrName, mgrMap) : new Set();
  const allowedNames = new Set(Array.from(subNames));
  const users = typeof getUsersLite === 'function' ? getUsersLite() : [];
  users.forEach(u => {
    if (teamIds.has(String(u.id || '').trim()) && u.nname) allowedNames.add(u.nname);
  });

  const ownerId = String((report && (report.userId || report.createdById || report.employeeId)) || '').trim();
  const ownerName = typeof normalizeName_ === 'function'
    ? normalizeName_(String((report && (report.createdByName || report.coordinator || report.employeeName)) || ''))
    : String((report && (report.createdByName || report.coordinator || report.employeeName)) || '').trim().toLowerCase();

  if (ownerId && teamIds.has(ownerId)) return true;
  if (ownerName && allowedNames.has(ownerName)) return true;
  return false;
}




function execCollectSiteOperationalReadings_(dateFrom, dateTo, emp) {
  const fromKey = String(dateFrom || '').slice(0, 10);
  const toKey = String(dateTo || '').slice(0, 10);
  const uid = emp ? String(emp.id || '') : '';
  const urole = emp ? String(emp.systemRole || emp.role || '') : '';
  const uname = emp ? String(emp.name || '') : '';
  const readings = {
    attendanceCount: 0,
    movementCount: 0,
    expensesTotal: 0,
    expensesCount: 0
  };
  try {
    if (typeof getAttendance === 'function' && emp) {
      const attRes = getAttendance(uid, urole, uname, 'all');
      const rows = (attRes && Array.isArray(attRes.records)) ? attRes.records : (Array.isArray(attRes && attRes.data) ? attRes.data : (Array.isArray(attRes) ? attRes : []));
      readings.attendanceCount = rows.filter(r => {
        const dk = String((r && (r.date || r.createdAt || r.timestamp)) || '').slice(0, 10);
        return (!fromKey || dk >= fromKey) && (!toKey || dk <= toKey);
      }).length;
    }
  } catch (eAtt) {}
  try {
    if (typeof getUserFestivalMovements === 'function' && emp) {
      const movRes = getUserFestivalMovements(uid, urole, 'all');
      const mRows = (movRes && Array.isArray(movRes.movements)) ? movRes.movements : (Array.isArray(movRes && movRes.data) ? movRes.data : (Array.isArray(movRes) ? movRes : []));
      readings.movementCount = mRows.filter(r => {
        const dk = String((r && (r.date || r.createdAt)) || '').slice(0, 10);
        return (!fromKey || dk >= fromKey) && (!toKey || dk <= toKey);
      }).length;
    }
  } catch (eMov) {}
  try {
    if (typeof getExpensesList === 'function' && emp) {
      const expRes = getExpensesList(emp);
      const days = (expRes && Array.isArray(expRes.days)) ? expRes.days : [];
      days.forEach(d => {
        const dk = String((d && d.dateKey) || '').slice(0, 10);
        if ((!fromKey || dk >= fromKey) && (!toKey || dk <= toKey)) {
          readings.expensesCount += 1;
          readings.expensesTotal += Number(d.total) || 0;
        }
      });
    }
  } catch (eExp) {}
  return readings;
}


// =====================================================================
// الطلبيات (Orders) — محافظة + بيان + منفّذ + مواد
// =====================================================================
const ORDERS_SHEET_NAME = 'Orders';
const ORDERS_HEADERS = ['id','createdAt','governorate','statement','executorId','executorName','itemsJson','createdById','createdByName'];

function ensureOrdersSheet_() {
  let sh = aSheet.getSheetByName(ORDERS_SHEET_NAME);
  if (!sh) {
    sh = aSheet.insertSheet(ORDERS_SHEET_NAME);
    sh.getRange(1,1,1,ORDERS_HEADERS.length).setValues([ORDERS_HEADERS]);
    sh.setFrozenRows(1);
    return sh;
  }
  if (sh.getLastRow() === 0) {
    sh.getRange(1,1,1,ORDERS_HEADERS.length).setValues([ORDERS_HEADERS]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function saveOrder_(payload, emp) {
  payload = payload || {};
  const governorate = String(payload.governorate || '').trim();
  const statement = String(payload.statement || '').trim();
  let executorId = String(payload.executorId || '').trim();
  let executorName = String(payload.executorName || '').trim();
  const items = Array.isArray(payload.items) ? payload.items : [];
  if (!governorate) throw new Error('المحافظة مطلوبة');
  if (!statement) throw new Error('بيان الطلبية مطلوب');
  if (!items.length) throw new Error('أضف مادة واحدة على الأقل');

  const role = String(emp && emp.systemRole || '').trim().toLowerCase();
  if (role !== 'admin' && role !== 'manager') {
    executorId = String(emp.id || '').trim();
    executorName = String(emp.name || emp.username || '').trim();
  } else if (role === 'manager') {
    const team = new Set((getManagerTeamIds(String(emp.id || '')) || []).map(String));
    if (executorId && !team.has(executorId)) throw new Error('المنفّذ خارج فريقك');
    if (!executorId) {
      executorId = String(emp.id || '').trim();
      executorName = String(emp.name || '').trim();
    }
  }
  if (!executorId && !executorName) throw new Error('منفّذ الطلبية مطلوب');

  const cleanItems = items.map(it => ({
    name: String(it.name || it.product || '').trim(),
    unit: String(it.unit || '').trim() || 'قطعة',
    quantity: Number(it.quantity) || 0,
    barcode: String(it.barcode || '').trim(),
    category: String(it.category || '').trim()
  })).filter(it => it.name && it.quantity > 0);
  if (!cleanItems.length) throw new Error('الكميات غير صحيحة');

  const sh = ensureOrdersSheet_();
  const id = 'ord-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
  const now = new Date();
  sh.appendRow([
    id, now, governorate, statement, executorId, executorName,
    JSON.stringify(cleanItems),
    String(emp && emp.id || ''),
    String(emp && emp.name || '')
  ]);
  sh.getRange(sh.getLastRow(), 2).setNumberFormat('yyyy-mm-dd hh:mm:ss');
  return { status: 'success', id: id, message: 'تم حفظ الطلبية بنجاح' };
}

function getOrders_(emp) {
  const sh = ensureOrdersSheet_();
  if (sh.getLastRow() < 2) return { status: 'success', orders: [] };
  const values = sh.getDataRange().getValues();
  const headers = values[0].map(h => String(h || '').trim());
  const idx = name => headers.indexOf(name);
  const role = String(emp && emp.systemRole || '').trim().toLowerCase();
  const id = String(emp && emp.id || '').trim();
  let allowedIds = null;
  if (role === 'manager') allowedIds = new Set((getManagerTeamIds(id) || []).map(String));
  else if (role !== 'admin') allowedIds = new Set([id]);

  const orders = [];
  for (let i = 1; i < values.length; i++) {
    const r = values[i];
    const createdById = String(r[idx('createdById')] || '').trim();
    const executorId = String(r[idx('executorId')] || '').trim();
    if (allowedIds) {
      if (!allowedIds.has(createdById) && !allowedIds.has(executorId)) continue;
    }
    let items = [];
    try { items = JSON.parse(String(r[idx('itemsJson')] || '[]')); } catch (e) { items = []; }
    const createdAt = r[idx('createdAt')];
    orders.push({
      id: String(r[idx('id')] || ''),
      createdAt: createdAt instanceof Date ? Utilities.formatDate(createdAt, Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm') : String(createdAt || ''),
      governorate: String(r[idx('governorate')] || ''),
      statement: String(r[idx('statement')] || ''),
      executorId: executorId,
      executorName: String(r[idx('executorName')] || ''),
      items: items,
      createdById: createdById,
      createdByName: String(r[idx('createdByName')] || '')
    });
  }
  orders.reverse();
  return { status: 'success', orders: orders };
}
