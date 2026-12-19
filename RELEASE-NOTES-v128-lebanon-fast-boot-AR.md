# lebanonweb v128 fast_boot

نُقلت تحسينات syriaweb v128 refresh_session_fast_boot إلى مشروع لبنان مع الإبقاء على:
- SCRIPT_URL الخاص بلبنان
- بقية ملفات الأعمال (Code.gs / الصفحات) كما في lebanonweb-main

## التغييرات
1. index.html: منطق الإقلاع الجديد — عند وجود جلسة لا تُعرض شاشة الدخول بسبب بطء التحميل؛ رسالة أن الجلسة محفوظة + زر إعادة تحميل؛ مهلة أطول.
2. service-worker.js: تثبيت القشرة المحلية فقط دون انتظار CDN؛ كاش v128 باسم lebanon.

## بعد النشر
1. ارفع الملفات وDeploy Web App بنسخة جديدة
2. Hard Refresh أو Unregister Service Worker مرة
3. دخول مع تفعيل «تذكرني»
