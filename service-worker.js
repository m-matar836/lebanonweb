// Service Worker — Smart cache / offline-first / fast navigation
// ===================================================================
// CACHE_NAME يحمل إصداراً عمداً: عند رفعه يحذف الـinstall الكاش القديم wholesale
// بدل أن نترك أول صفحة تُحمَّل تخدم نسخة قديمة من القشرة.
// v124: استراتيجية تخزين مؤقت متقدمة — Cache-first للقشرة الثابتة,
//       Network-first مع fallback للكاش لطلبات API,
//       stale-while-revalidate للموارد الخارجية (CDN).
// ===================================================================
const CACHE_NAME = 'festival-app-v174-sup-inv';
const SHELL_CACHE = 'festival-shell-v174-sup-inv';
const API_CACHE = 'festival-api-v174-sup-inv';

// القشرة الثابتة — تُعرض فوراً من الكاش، وتُحدث في الخلفية.
const APP_SHELL = [
  './index.html',
  './style.css',
  './core.js',
  './page-monthly-plan.js',
  './page-orders.js',
  './page-login.js',
  './page-reports.js',
  './page-direct-sales.js',
  './direct-sales-products.json',
  './page-expenses.js',
  './page-history.js',
  './page-dashboard.js',
  './page-movement.js',
  './page-attendance.js',
  './page-users.js',
  './page-permissions.js',
  './page-salary.js',
  './page-exec-report.js',
  './page-ads.js',
  './page-report-center.js',
  './page-notifications.js',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './icons/complaints/bean.svg',
  './icons/complaints/opinion.svg',
  './icons/complaints/site.svg',
  './icons/complaints/change-mind-icon.png',
  './icons/complaints/city-note-icon.png',
  './icons/complaints/hamwi-note-icon.png',
  './icons/complaints/soup.png'
];

// موارد CDN خارجية — stale-while-revalidate (تُعرض من الكاش إذا وجد، وتُحدث بالخلفية).
const CDN_RESOURCES = [
  'https://cdn.jsdelivr.net/npm/bootstrap@5.2.3/dist/css/bootstrap.min.css',
  'https://cdn.jsdelivr.net/npm/bootstrap@5.2.3/dist/js/bootstrap.bundle.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.1.1/css/all.min.css',
  'https://code.jquery.com/jquery-3.6.0.min.js',
  'https://cdn.jsdelivr.net/npm/select2@4.1.0-rc.0/dist/css/select2.min.css',
  'https://cdn.jsdelivr.net/npm/select2@4.1.0-rc.0/dist/js/select2.min.js',
  'https://cdn.jsdelivr.net/npm/select2-bootstrap-5-theme@1.3.0/dist/select2-bootstrap-5-theme.rtl.min.css',
  'https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js'
];

const SCRIPT_URL_PREFIX = 'https://script.google.com/macros/s/';

// هذه الاستجابات تختلف حسب المستخدم/الدور. نربط كاشها ببصمة SHA-256 لرمز الجلسة.
// const CACHEABLE_API_ACTIONS = new Set([...]); // يُعرّف في core.js ويُستخدم هنا عبر التحقق من action

function isLocalShellUrl(url) {
  const origin = self.location.origin;
  if (url.origin !== origin) return false;
  return /\.(?:js|css|html|json|svg|webmanifest)$/i.test(url.pathname);
}

function isCdnResource(url) {
  return CDN_RESOURCES.some(cdn => url.href.startsWith(cdn));
}

function isApiRequest(url) {
  return url.hostname.includes('script.google.com') && url.pathname.includes('/macros/s/');
}

function getApiAction(url) {
  try { return url.searchParams.get('action') || ''; } catch (e) { return ''; }
}

async function cacheNetworkResponse(cache, request) {
  try {
    const response = await fetch(request);
    if (response && (response.ok || response.type === 'opaque')) {
      await cache.put(request, response.clone());
    }
    return response;
  } catch (e) { return null; }
}

// ===================================================================
// INSTALL — تحميل القشرة الأساسية والموارد الثابتة.
// ===================================================================
self.addEventListener('install', event => {
  event.waitUntil(
    // تثبيت القشرة المحلية فقط: لا نعلّق تفعيل النسخة الجديدة على
    // تحميل مكتبات CDN الثمانية من الإنترنت. تُخزّن موارد CDN عند أول
    // طلب وتُحدّث لاحقاً باستراتيجية stale-while-revalidate أدناه.
    caches.open(SHELL_CACHE).then(cache =>
      Promise.all(APP_SHELL.map(url =>
        cache.add(new Request(url, { cache: 'reload' })).catch(() => {})
      ))
    ).then(() => self.skipWaiting())
  );
});

// ===================================================================
// ACTIVATE — حذف الكاشات القديمة، المطالبة بالسيطرة على العملاء.
// ===================================================================
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== SHELL_CACHE && k !== API_CACHE).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// ===================================================================
// BACKGROUND SYNC — عندما يعاود الجهاز الاتصال، إبلاغ الصفحات المفتوحة.
// ===================================================================
self.addEventListener('sync', event => {
  if (event.tag === 'sync-pending') {
    event.waitUntil((async () => {
      const clients = await self.clients.matchAll({ type: 'window' });
      clients.forEach(client => client.postMessage({ type: 'SYNC_PENDING' }));
    })());
  }
});

// ===================================================================
// MESSAGE — مسح كاش الـ API عند طلب من الصفحة (refreshAppCache).
// ===================================================================
self.addEventListener('message', event => {
  if (!event.data || event.data.type !== 'CLEAR_APP_CACHE') return;
  const reply = (payload) => {
    const port = event.ports && event.ports[0];
    if (port && typeof port.postMessage === 'function') port.postMessage(payload);
  };
  event.waitUntil((async () => {
    try {
      const apiCache = await caches.open(API_CACHE);
      const requests = await apiCache.keys();
      await Promise.all(requests.map(req => apiCache.delete(req)));
      reply({ ok: true });
    } catch (error) {
      reply({ ok: false, error: String((error && error.message) || error) });
    }
  })());
});

// ===================================================================
// FETCH — استراتيجية تخزين مؤقت لكل نوع طلب.
// ===================================================================
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // 1. طلبات API (Google Apps Script) — Network-first مع fallback للكاش.
  if (isApiRequest(url)) {
    const action = getApiAction(url);
    const forceRefresh = url.searchParams.has('_refresh') || url.searchParams.get('forceRefresh') === '1';

    // طلبات forceRefresh تتجاوز الكاش تماماً وتجلب جديدة من الشبكة.
    if (forceRefresh) {
      event.respondWith((async () => {
        try {
          const fresh = await fetch(request);
          if (fresh && fresh.ok) {
            const cache = await caches.open(API_CACHE);
            await cache.put(request, fresh.clone());
          }
          return fresh;
        } catch (e) {
          const cache = await caches.open(API_CACHE);
          const cached = await cache.match(request);
          if (cached) return cached;
          return new Response(JSON.stringify({ status: 'error', message: 'لا يوجد اتصال بالإنترنت ولا توجد بيانات مخزنة' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' }
          });
        }
      })());
      return;
    }

    // API عادي: حاول الشبكة أولاً، وإذا فشلت عُد إلى الكاش.
    event.respondWith((async () => {
      try {
        const fresh = await fetch(request);
        if (fresh && fresh.ok) {
          const cache = await caches.open(API_CACHE);
          await cache.put(request, fresh.clone());
        }
        return fresh;
      } catch (e) {
        const cache = await caches.open(API_CACHE);
        const cached = await cache.match(request);
        if (cached) return cached;
        return new Response(JSON.stringify({ status: 'error', message: 'لا يوجد اتصال بالإنترنت ولا توجد بيانات مخزنة' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    })());
    return;
  }

  // 2. القشرة الثابتة المحلية (HTML, CSS, JS, JSON, SVG) — Cache-first.
  if (isLocalShellUrl(url) || request.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL_CACHE);
      const cached = await cache.match(request);
      if (cached) return cached;
      try {
        const fresh = await fetch(request);
        if (fresh && fresh.ok) await cache.put(request, fresh.clone());
        return fresh;
      } catch (e) {
        if (request.mode === 'navigate') {
          return cache.match('./index.html') || new Response('', { status: 503 });
        }
        return new Response('', { status: 503 });
      }
    })());
    return;
  }

  // 3. موارد CDN الخارجية — Stale-while-revalidate.
  if (isCdnResource(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL_CACHE);
      const cached = await cache.match(request);
      const refresh = cacheNetworkResponse(cache, request);
      if (cached) {
        event.waitUntil(refresh.catch(() => {}));
        return cached;
      }
      const fresh = await refresh;
      if (fresh) return fresh;
      return new Response('', { status: 503 });
    })());
    return;
  }

  // 4. أي طلب آخر — Network-first.
  event.respondWith(
    fetch(request).catch(() => {
      return new Response('', { status: 503 });
    })
  );
});
