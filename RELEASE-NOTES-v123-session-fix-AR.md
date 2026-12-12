# HAMWI v123 — session + tests fix

- توحيد كاش Service Worker: `festival-app-v123-notifications-read-fix`
- عند فشل تجديد الصلاحيات/انتهاء التفويض: استدعاء `clearCsrfToken()` بشكل آمن
- الجلسة لا تنتهي تلقائياً (`SESSION_TIMEOUT_MS = 0` + `startSessionTimeout` لا يجدول خروجاً)
- إضافة OAuth scope: `script.scriptapp`
