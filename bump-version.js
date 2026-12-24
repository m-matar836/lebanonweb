#!/usr/bin/env node
/**
 * bump-version.js — ارفع رقم إصدار الموقع في الملفات الثلاثة بنقرة واحدة
 *
 * الاستخدام:
 *   node bump-version.js          → يرفع الرقم تلقائياً (v162 → v163)
 *   node bump-version.js 170      → يضع الرقم يدوياً (v170)
 *   node bump-version.js --dry    → يعرض التغييرات بدون حفظ
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const FILES = {
  version: path.join(ROOT, 'site-version.json'),
  sw: path.join(ROOT, 'service-worker.js'),
  html: path.join(ROOT, 'index.html'),
};

function readVersion() {
  const raw = fs.readFileSync(FILES.version, 'utf8');
  const data = JSON.parse(raw);
  const m = String(data.build || '').match(/^v(\d+)$/i);
  if (!m) throw new Error('لا يمكن قراءة رقم الإصدار من site-version.json (المتوقع مثل v162)');
  return { num: parseInt(m[1], 10), raw: data };
}

function nextNum(current, arg) {
  if (!arg || arg === '--dry') return current + 1;
  const n = parseInt(String(arg).replace(/^v/i, ''), 10);
  if (!Number.isFinite(n) || n < 1) throw new Error('رقم إصدار غير صالح: ' + arg);
  return n;
}

function stamp() {
  // توقيت محلي تقريباً +03:00 كما في الملفات السابقة
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  // نستخدم UTC+3 يدوياً للاتساق مع المشروع
  const t = new Date(d.getTime() + 3 * 60 * 60 * 1000);
  return (
    t.getUTCFullYear() +
    '-' +
    pad(t.getUTCMonth() + 1) +
    '-' +
    pad(t.getUTCDate()) +
    'T' +
    pad(t.getUTCHours()) +
    ':' +
    pad(t.getUTCMinutes()) +
    ':' +
    pad(t.getUTCSeconds()) +
    '+03:00'
  );
}

function replaceAll(str, pairs) {
  let out = str;
  for (const [from, to] of pairs) {
    if (!out.includes(from)) {
      throw new Error('النص المتوقع غير موجود:\n  ' + from);
    }
    out = out.split(from).join(to);
  }
  return out;
}

function main() {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  const manual = args.find((a) => a !== '--dry');

  const { num: oldNum, raw } = readVersion();
  const newNum = nextNum(oldNum, manual);
  const oldV = 'v' + oldNum;
  const newV = 'v' + newNum;

  if (newNum === oldNum) {
    console.log('الإصدار الحالي أصلاً ' + oldV + ' — لا تغيير.');
    process.exit(0);
  }

  console.log('رفع الإصدار: ' + oldV + '  →  ' + newV + (dry ? '  (تجريبي — بدون حفظ)' : ''));
  console.log('');

  // 1) site-version.json
  const versionOut = {
    build: newV,
    updatedAt: stamp(),
    updatePolicy: raw.updatePolicy || 'poll-5-seconds-no-store',
  };
  const versionText = JSON.stringify(versionOut, null, 2) + '\n';

  // 2) service-worker.js
  let sw = fs.readFileSync(FILES.sw, 'utf8');
  sw = replaceAll(sw, [
    ["const CACHE_NAME = 'festival-app-" + oldV + "-instant-update';", "const CACHE_NAME = 'festival-app-" + newV + "-instant-update';"],
    ["const SHELL_CACHE = 'festival-shell-" + oldV + "';", "const SHELL_CACHE = 'festival-shell-" + newV + "';"],
    ["const API_CACHE = 'festival-api-" + oldV + "';", "const API_CACHE = 'festival-api-" + newV + "';"],
  ]);

  // 3) index.html
  let html = fs.readFileSync(FILES.html, 'utf8');
  html = replaceAll(html, [
    ["service-worker.js?v=" + oldNum, "service-worker.js?v=" + newNum],
    ["manifest.build !== '" + oldV + "'", "manifest.build !== '" + newV + "'"],
  ]);

  if (dry) {
    console.log('site-version.json → build: ' + newV);
    console.log('service-worker.js  → CACHE_NAME / SHELL_CACHE / API_CACHE = ' + newV);
    console.log('index.html         → ?v=' + newNum + '  و  !== \'' + newV + '\'');
    console.log('');
    console.log('لم يُحفظ شيء. شغّل بدون --dry للتطبيق.');
    return;
  }

  fs.writeFileSync(FILES.version, versionText, 'utf8');
  fs.writeFileSync(FILES.sw, sw, 'utf8');
  fs.writeFileSync(FILES.html, html, 'utf8');

  console.log('✓ site-version.json');
  console.log('✓ service-worker.js');
  console.log('✓ index.html');
  console.log('');
  console.log('تم. ارفع الملفات الثلاثة (أو المجلد كامل) إلى السيرفر.');
  console.log('المستخدمون راح يشوفوا التحديث خلال 5–10 ثوانٍ تلقائياً.');
}

try {
  main();
} catch (e) {
  console.error('خطأ:', e.message || e);
  process.exit(1);
}
