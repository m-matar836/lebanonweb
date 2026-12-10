# HAMWI V121 — تحسين سرعة الموقع

أحدث تحديث: التنقل بين التبويبات أصبح فورياً ولا ينتظر الخادم، مع تحديد معدل تحديث البيانات عند العودة إلى الصفحات، وتأجيل مزامنة الخلفية إلى وقت خمول المتصفح. التفاصيل وخطوات النشر في `HAMWI-v121-Guide-AR.md` و`RELEASE-NOTES-v121-AR.md`.

---

# lebanonweb\n\n## V101 — إصلاح دورة حفظ السلفة\n- إصلاح استدعاء الإشعار: استخدام `window.showToast` بدلاً من `window.notify` غير المعرّفة.\n- جعل فشل الإشعار غير قادر على تعطيل تفريغ نموذج السلفة وتحديث سجلها بعد تأكيد الحفظ.\n- رفع إصدار Service Worker لإجبار المتصفح على تنزيل الملفات المعدّلة.\n

## Google Slides الذكي

الوضع الافتراضي في صفحة التقرير التنفيذي هو `adaptive`. يدعم إنشاء الشرائح من بيانات التقرير، تقسيم الجداول تلقائيًا، تخصيص الهوية والألوان والكثافة والأقسام، وربط الإعلانات بالحملات. راجع `DYNAMIC-GOOGLE-SLIDES-ENGINE-AR.md` قبل النشر.

اختبار المشروع: `npm test` (18 اختبارًا حاليًا). يلزم نشر `Code.gs` في مشروع Apps Script نفسه وتفويض Slides وDrive حتى يتم إنشاء عروض حقيقية في حساب Google المرتبط.


## Adaptive Presentation Upgrade v111
- Four selectable report layouts: Executive, Analytics, Editorial, and Modern.
- Automatically generated editable shape-based charts for revenue, governorates, products, and ads.
- Empty sections and empty tables are skipped instead of producing blank slides.
- Compare two dates, two months, or two years from the Executive Report Center.
- PowerPoint export uses the same generated Slides presentation, keeping PPTX and Google Slides consistent.


## Adaptive Pro Presentation v111
- Four selectable slide compositions (Executive, Analytics, Editorial, Modern) with separate visual layouts and palettes.
- Editable shape-based charts are generated only when numeric data is available.
- Empty sections and empty table pages are omitted automatically.
- Compare two individual dates, two calendar months, or two years; the deck displays period values and relative change.
- Google Slides and PPTX use the same generated presentation to keep content and visuals consistent.
- PowerPoint generation is routed through the same server-side Adaptive Slides engine; the old browser-only PPTX renderer is no longer used by the export button.
- Validation: `npm test` (18 tests), JavaScript syntax checks, and duplicate HTML ID check.


## V114 — صلاحيات الصفحات لكل موظف

أضيفت صفحة إدارية مستقلة لإدارة وصول الموظفين إلى صفحات التطبيق. راجع `PAGE-PERMISSIONS-ADMIN-AR.md` للتفاصيل والنشر.


## v115 — Admin page permissions and refresh stability
- `UserPagePermissions` is created automatically at first Admin login and when opening the permissions page.
- Admin navigation uses normalized server role values and is explicitly revealed for admin accounts.
- Expired permission refreshes no longer restore stale local user records after logout.
- SPA route refresh is single-flight and preserves deep-link query parameters.
- Login/app shell visibility no longer depends exclusively on Bootstrap CSS loading.
See `RELEASE-NOTES-v115-AR.md` and `ADMIN-PERMISSIONS-SETUP-AR.md`.
