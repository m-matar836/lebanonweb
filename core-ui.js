// ===================================================================
//   core-ui.js — دوال واجهة المستخدم المشتركة
//   تم فصلها من core.js لأغراض الصيانة والتنظيم
// ===================================================================

// ===================================================================
//                     DARK MODE
// ===================================================================
function initDarkMode() {
    const toggles = document.querySelectorAll('.dark-mode-toggle');
    if (!toggles.length) return;
    const saved = localStorage.getItem('theme');
    if (saved === 'dark' || (!saved && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
        document.documentElement.setAttribute('data-theme', 'dark');
    }
    const applyToggle = () => {
        const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
        document.documentElement.setAttribute('data-theme', isDark ? 'light' : 'dark');
        localStorage.setItem('theme', isDark ? 'light' : 'dark');
    };
    toggles.forEach((toggle) => {
        if (toggle.dataset.themeBound === '1') return;
        toggle.dataset.themeBound = '1';
        toggle.addEventListener('click', applyToggle);
    });
}

// ===================================================================
//                     PWA INSTALL PROMPT
// ===================================================================
let deferredInstallPrompt = null;
let pwaInstallInitDone = false;

function isPwaRunningInstalled() {
    return window.matchMedia('(display-mode: standalone)').matches ||
        window.navigator.standalone === true;
}

function isPwaMobileBrowser() {
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '') ||
        !!(navigator.userAgentData && navigator.userAgentData.mobile);
}

function getPwaManualInstallHelp() {
    const ua = navigator.userAgent || '';
    if (/iPhone|iPad|iPod/i.test(ua)) {
        return 'للتثبيت على iPhone: اضغط زر المشاركة في Safari، ثم اختر «إضافة إلى الشاشة الرئيسية»، وبعدها اضغط «إضافة».';
    }
    if (/Android/i.test(ua)) {
        return 'للتثبيت على Android: افتح قائمة المتصفح (⋮) ثم اختر «تثبيت التطبيق» أو «إضافة إلى الشاشة الرئيسية».';
    }
    return 'افتح قائمة المتصفح واختر «تثبيت التطبيق» أو «إضافة إلى الشاشة الرئيسية».';
}

function showPwaInstallBanner() {
    if (!isPwaMobileBrowser() || isPwaRunningInstalled()) return;
    if (!document.body || document.getElementById('installBanner')) return;

    // يظهر مرة في الجلسة، ويعود في جلسة/زيارة جديدة ما لم يكن التطبيق مثبتاً.
    try {
        if (sessionStorage.getItem('installBannerDismissed') === '1' ||
            sessionStorage.getItem('installBannerShown') === '1') return;
    } catch (e) {}

    const banner = document.createElement('div');
    banner.id = 'installBanner';
    banner.setAttribute('role', 'region');
    banner.setAttribute('aria-label', 'تثبيت لوحة التحكم');
    banner.innerHTML = `
        <span class="install-icon"><i class="fa-solid fa-mobile-screen-button"></i></span>
        <div style="flex:1;min-width:0;">
            <div style="font-weight:700;font-size:.95rem;">ثبّت لوحة التحكم على جهازك</div>
            <div class="small text-muted">وصول أسرع من الشاشة الرئيسية، مع إمكانية استخدامها دون إنترنت.</div>
        </div>
        <button id="installConfirmBtn" class="btn btn-sm btn-primary" type="button">تثبيت</button>
        <button id="installCloseBtn" class="btn btn-sm btn-outline-secondary" type="button" aria-label="إغلاق"><i class="fa-solid fa-xmark"></i></button>`;
    document.body.appendChild(banner);
    try { sessionStorage.setItem('installBannerShown', '1'); } catch (e) {}

    const closeBanner = () => {
        try { sessionStorage.setItem('installBannerDismissed', '1'); } catch (e) {}
        banner.remove();
    };
    banner.querySelector('#installCloseBtn').addEventListener('click', closeBanner);

    banner.querySelector('#installConfirmBtn').addEventListener('click', async () => {
        if (deferredInstallPrompt) {
            const promptEvent = deferredInstallPrompt;
            deferredInstallPrompt = null;
            try {
                await promptEvent.prompt();
                await promptEvent.userChoice;
            } catch (err) {
                console.warn('PWA install prompt could not be opened:', err);
            }
            banner.remove();
            return;
        }

        // iOS لا يرسل beforeinstallprompt، وبعض نسخ المتصفحات لا ترسله أيضاً.
        let help = banner.querySelector('.install-help');
        if (!help) {
            help = document.createElement('div');
            help.className = 'install-help small';
            help.style.cssText = 'flex-basis:100%;padding:8px 4px 2px;line-height:1.8;text-align:right;';
            banner.appendChild(help);
        }
        help.textContent = getPwaManualInstallHelp();
        const button = banner.querySelector('#installConfirmBtn');
        button.textContent = 'طريقة التثبيت';
    });
}


/** زر تثبيت واحد من السايدبار */
function updateSidebarInstallUi(state) {
    const btn = document.getElementById('sidebarInstallPwaBtn');
    const label = document.getElementById('sidebarInstallPwaLabel');
    const help = document.getElementById('sidebarInstallPwaHelp');
    if (!btn) return;
    if (isPwaRunningInstalled()) {
        document.body.classList.add('pwa-installed');
        btn.classList.add('d-none');
        if (help) help.classList.add('d-none');
        return;
    }
    btn.classList.remove('d-none');
    if (state === 'ready' && label) label.textContent = 'تثبيت التطبيق الآن';
    else if (state === 'help' && label) label.textContent = 'طريقة التثبيت';
    else if (label) label.textContent = 'تثبيت التطبيق على الجوال';
}

async function triggerPwaInstall() {
    const help = document.getElementById('sidebarInstallPwaHelp');
    if (isPwaRunningInstalled()) {
        if (help) {
            help.textContent = 'التطبيق مثبت بالفعل على هذا الجهاز.';
            help.classList.remove('d-none');
        }
        updateSidebarInstallUi();
        return;
    }
    if (deferredInstallPrompt) {
        const promptEvent = deferredInstallPrompt;
        try {
            await promptEvent.prompt();
            const choice = await promptEvent.userChoice;
            if (choice && choice.outcome === 'accepted') {
                deferredInstallPrompt = null;
                document.body.classList.add('pwa-installed');
                updateSidebarInstallUi();
                if (help) help.classList.add('d-none');
            }
        } catch (err) {
            console.warn('PWA install prompt could not be opened:', err);
            if (help) {
                help.textContent = getPwaManualInstallHelp();
                help.classList.remove('d-none');
            }
            updateSidebarInstallUi('help');
        }
        return;
    }
    // لا يتوفر beforeinstallprompt (iOS أو شروط Chrome) → إرشاد يدوي تحت الزر
    if (help) {
        help.textContent = getPwaManualInstallHelp();
        help.classList.remove('d-none');
    }
    updateSidebarInstallUi('help');
}

function bindSidebarInstallButtons() {
    const el = document.getElementById('sidebarInstallPwaBtn');
    if (el && el.dataset.pwaBound !== '1') {
        el.dataset.pwaBound = '1';
        el.addEventListener('click', (e) => {
            e.preventDefault();
            triggerPwaInstall();
        });
    }
    updateSidebarInstallUi(deferredInstallPrompt ? 'ready' : null);
}

function initPwaInstall() {
    if (pwaInstallInitDone) return;
    pwaInstallInitDone = true;

    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
        updateSidebarInstallUi('ready');
        const bannerBtn = document.querySelector('#installConfirmBtn');
        if (bannerBtn) bannerBtn.textContent = 'تثبيت الآن';
    });

    window.addEventListener('appinstalled', () => {
        deferredInstallPrompt = null;
        try { document.body.classList.add('pwa-installed'); } catch (e) {}
        const banner = document.getElementById('installBanner');
        if (banner) banner.remove();
        updateSidebarInstallUi();
    });

    bindSidebarInstallButtons();
    window.setTimeout(bindSidebarInstallButtons, 800);

    // لا نعرض بطاقة عائمة مكررة — الزر الوحيد في السايدبار
    // (يبقى showPwaInstallBanner متاحاً إن استُدعي يدوياً لاحقاً)
    if (isPwaRunningInstalled()) {
        document.body.classList.add('pwa-installed');
        return;
    }
}

try { window.triggerPwaInstall = triggerPwaInstall; } catch (e) {}

// ===================================================================
//                     SESSION LOG (دفتر الجلسات)
// ===================================================================
function recordLoginSession(userName) {
    try {
        const sessions = JSON.parse(localStorage.getItem('loginSessions') || '[]');
        const now = new Date();
        const device = { ua: navigator.userAgent, t: now.getTime(), name: userName || '', time: now.toLocaleString('ar-EG') };
        const currentDevice = navigator.userAgent.replace(/\d+/g, '#');
        const isNewDevice = !sessions.some(s => s.ua && s.ua.replace(/\d+/g, '#') === currentDevice);
        sessions.unshift(device);
        localStorage.setItem('loginSessions', JSON.stringify(sessions.slice(0, 6)));
        return isNewDevice && sessions.length > 1;
    } catch (e) { return false; }
}

// ===================================================================
//                     SESSION TIMEOUT
// ===================================================================
const SESSION_TIMEOUT_MS = 0; // 0 = لا انتهاء تلقائي للجلسة (الخروج يدوي فقط)
const SESSION_WARNING_MS = 10 * 60 * 1000;
let sessionTimer = null;
let sessionWarningTimer = null;

// «تذكرني»: the user asked to stay signed in, so no idle timeout runs for them.
const REMEMBER_SESSION_KEY = 'rememberSession';

function isRememberedSession() {
    try { return localStorage.getItem(REMEMBER_SESSION_KEY) === '1'; } catch (e) { return false; }
}

function setRememberedSession(on) {
    try {
        if (on) localStorage.setItem(REMEMBER_SESSION_KEY, '1');
        else localStorage.removeItem(REMEMBER_SESSION_KEY);
    } catch (e) { /* التخزين ممتلئ */ }
}

function startSessionTimeout() {
    clearTimeout(sessionTimer);
    clearTimeout(sessionWarningTimer);
    const existingBanner = document.querySelector('.session-timeout-banner');
    if (existingBanner) existingBanner.remove();
    // الجلسة لا تنتهي تلقائياً بانتهاء الوقت (إلا عند الضغط الصريح على تسجيل الخروج).
    return;
}

function showSessionWarning(durationMs) {
    const existing = document.querySelector('.session-timeout-banner');
    if (existing) return;
    const minutes = Math.ceil(durationMs / 60000);
    const banner = document.createElement('div');
    banner.className = 'session-timeout-banner';
    banner.innerHTML = `<i class="fa-solid fa-clock"></i> ستنتهي جلستك خلال ${minutes} دقيقة. <button id="extendSessionBtn">تمديد الجلسة</button>`;
    document.body.appendChild(banner);
    document.getElementById('extendSessionBtn').addEventListener('click', () => {
        banner.remove();
        clearTimeout(sessionTimer);
        clearTimeout(sessionWarningTimer);
        const now = Date.now();
        if (localStorage.getItem('currentUser')) localStorage.setItem('loginTimestamp', now);
        else sessionStorage.setItem('loginTimestamp', now);
        startSessionTimeout();
    });
}

// ===================================================================
// مؤشر تحميل التنقل بين التبويبات
// ===================================================================
let navLoadingEl = null;
const NAV_LOADING_DELAY_MS = 250;
let navLoadingTimer = null;
function showNavLoading() {
    if (navLoadingTimer) return;
    navLoadingTimer = setTimeout(() => {
        if (!navLoadingEl) {
            navLoadingEl = document.createElement('div');
            navLoadingEl.id = 'nav-loading-indicator';
            navLoadingEl.style.cssText = `
                position:fixed;top:0;right:0;left:0;height:4px;
                background:linear-gradient(90deg, var(--primary-2, #6366f1), var(--primary, #4f46e5));
                z-index:10000;transform:scaleX(0);transform-origin:right;
                transition:transform .25s ease, opacity .2s ease;
            `;
            document.documentElement.appendChild(navLoadingEl);
        }
        requestAnimationFrame(() => {
            if (navLoadingEl) navLoadingEl.style.transform = 'scaleX(1)';
        });
    }, NAV_LOADING_DELAY_MS);
}
function hideNavLoading() {
    if (navLoadingTimer) { clearTimeout(navLoadingTimer); navLoadingTimer = null; }
    if (navLoadingEl) {
        navLoadingEl.style.transform = 'scaleX(0)';
        setTimeout(() => { if (navLoadingEl && navLoadingEl.parentNode) navLoadingEl.remove(); navLoadingEl = null; }, 250);
    }
}

// ===================================================================
// حالة تحميل داخل كل صفحة
// ===================================================================
let pageLoadingEl = null;
function showPageLoading() {
    if (pageLoadingEl) return;
    pageLoadingEl = document.createElement('div');
    pageLoadingEl.id = 'page-loading-indicator';
    pageLoadingEl.style.cssText = `
        position:fixed;top:4px;right:0;left:0;height:3px;
        background:linear-gradient(90deg, var(--primary-2, #6366f1), var(--primary, #4f46e5));
        z-index:10001;transform:scaleX(0);transform-origin:right;
        transition:transform .2s ease;
    `;
    document.documentElement.appendChild(pageLoadingEl);
    requestAnimationFrame(() => { if (pageLoadingEl) pageLoadingEl.style.transform = 'scaleX(1)'; });
}
function hidePageLoading() {
    if (pageLoadingEl) {
        pageLoadingEl.style.transform = 'scaleX(0)';
        setTimeout(() => { if (pageLoadingEl && pageLoadingEl.parentNode) pageLoadingEl.remove(); pageLoadingEl = null; }, 200);
    }
}

// ===================================================================
// إشعار Toast موحد — متاح لكل الصفحات عبر window.showToast.
// ===================================================================
window.showToast = function (message, isError = false, durationMs = 3500) {
    const container = document.getElementById('toast-notification');
    const messageEl = container ? container.querySelector('.toast-message') : null;
    if (!container || !messageEl) return;
    messageEl.textContent = String(message ?? '');
    messageEl.classList.toggle('error', isError === true);
    container.classList.add('show');
    clearTimeout(container.dataset.toastTimer);
    container.dataset.toastTimer = setTimeout(() => {
        container.classList.remove('show');
    }, Number(durationMs) || 3500);
};

// ===================================================================
// رسائل أخطاء شبكة موحدة
// ===================================================================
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

// ===================================================================
// دالة إضافة علامات HTML لمنع XSS
// ===================================================================
function escapeHtmlGlobal(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
    }[char]));
}


/* v155: تحديد كامل النص داخل حقول الأرقام عند التركيز (كل الصفحات) */
(function bindWideFieldSelectAll(){
  if (window.__hamwiNumSelectAllBound) return;
  window.__hamwiNumSelectAllBound = true;
  document.addEventListener('focusin', function (e) {
    var t = e.target;
    if (!t || !t.matches) return;
    if (t.matches('input[type="number"], input[inputmode="decimal"], input[inputmode="numeric"]')) {
      try { setTimeout(function(){ try { t.select(); } catch (err) {} }, 0); } catch (err) {}
    }
  }, true);
})();
