# HAMWI v123 Merged (cl + gr)

- الأساس: `HAMWI_V123_exec_slides_full_offline_clean-cl` (الأكمل: توثيق + اختبارات + شرائح)
- دمج إصلاحات: `HAMWI_V123_notif_currency_fix-gr`

## إصلاحات مدمجة
1. إشعارات: إلغاء `getLastRow()-1` حتى يُحدَّث آخر إشعار
2. توحيد `read` / `isRead` في الخادم والواجهة
3. تمييز كمقروء فوري محلياً + شارة غير المقروء
4. تثبيت تعريف العملة مبكراً في توليد الشرائح (منع TDZ)

## ملاحظة
ارفع New version ثم Ctrl+F5.
