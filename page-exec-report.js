
function resolveExecDateRange(period) {
  period = period || (typeof window.getExecSelectedPeriod === 'function' ? window.getExecSelectedPeriod() : 'daily');
  const pad = (n) => String(n).padStart(2, '0');
  const iso = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  if (period === 'yearly') {
    const y = Number(document.getElementById('execYearlyYear')?.value) || new Date().getFullYear();
    return { startDate: y + '-01-01', endDate: y + '-12-31', periodLabel: 'سنوي ' + y };
  }
  if (period === 'monthly') {
    const m = String(document.getElementById('execMonthlyInput')?.value || document.getElementById('execMonthlyMonth')?.value || '').trim();
    if (/^\d{4}-\d{2}$/.test(m)) {
      const [yy, mm] = m.split('-').map(Number);
      const last = new Date(yy, mm, 0).getDate();
      return { startDate: m + '-01', endDate: m + '-' + pad(last), periodLabel: 'شهري ' + m };
    }
  }
  if (period === 'weekly') {
    const s = String(document.getElementById('execWeeklyStart')?.value || '').trim();
    if (s) {
      const d0 = new Date(s + 'T12:00:00');
      const d1 = new Date(d0); d1.setDate(d0.getDate() + 6);
      return { startDate: iso(d0), endDate: iso(d1), periodLabel: 'أسبوعي ' + iso(d0) + ' → ' + iso(d1) };
    }
  }
  const day = String(document.getElementById('execDailyDate')?.value || '').trim();
  if (day) return { startDate: day, endDate: day, periodLabel: 'يومي ' + day };
  const t = new Date();
  const today = iso(t);
  return { startDate: today, endDate: today, periodLabel: 'يومي ' + today };
}
window.resolveExecDateRange = resolveExecDateRange;

// ===================================================================
//   مركز التقارير التنفيذية (يومي / أسبوعي / شهري) -> توليد PowerPoint (.pptx)
//   معتمد على قالب وهوية وألوان وشرائح ملف HAMWI المرجعي (10 شرائح)
// ===================================================================

const PPTXGEN_CDN_URL = 'https://cdn.jsdelivr.net/npm/pptxgenjs@3.12.0/dist/pptxgen.bundle.js';
let pptxLibPromise = null;

// أيقونات القالب المرجعي المدمجة مباشرة
const HAMWI_TEMPLATE_ICONS = {
    
};

function ensurePptxGenLib() {
    if (typeof PptxGenJS !== 'undefined') return Promise.resolve(true);
    if (pptxLibPromise) return pptxLibPromise;
    pptxLibPromise = new Promise((resolve) => {
        const s = document.createElement('script');
        s.src = PPTXGEN_CDN_URL;
        s.async = true;
        s.onload = () => resolve(typeof PptxGenJS !== 'undefined');
        s.onerror = () => resolve(false);
        document.head.appendChild(s);
    });
    return pptxLibPromise;
}

function parseItemWeightKg(productName) {
    const str = String(productName || '').trim();
    if (!str) return 0;

    const packMatch = str.match(/(\d+(?:[.,]\d+)?)\s*(غ|جم|كغ|kg|g)\s*[×x*]\s*(\d+)/i);
    if (packMatch) {
        let unitVal = parseFloat(packMatch[1].replace(',', '.'));
        const unit = packMatch[2].toLowerCase();
        const mult = parseFloat(packMatch[3]);
        if (unit === 'غ' || unit === 'جم' || unit === 'g') unitVal = unitVal / 1000;
        const rest = str.slice(packMatch.index + packMatch[0].length);
        const extraMult = rest.match(/^[×x*]\s*(\d+)/i);
        return unitVal * mult * (extraMult ? parseFloat(extraMult[1]) : 1);
    }

    const kgMatch = str.match(/(\d+(?:[.,]\d+)?)\s*(كغ|kg)\b/i);
    if (kgMatch) return parseFloat(kgMatch[1].replace(',', '.'));

    const gMatch = str.match(/(\d+(?:[.,]\d+)?)\s*(غ|جم|g)\b/i);
    if (gMatch) return parseFloat(gMatch[1].replace(',', '.')) / 1000;

    return 0;
}

function normalizeDateIso(val) {
    if (!val) return '';
    if (val instanceof Date && !isNaN(val.getTime())) {
        return val.toISOString().slice(0, 10);
    }
    const s = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    const slashMatch = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (slashMatch) {
        const d = slashMatch[1].padStart(2, '0');
        const m = slashMatch[2].padStart(2, '0');
        const y = slashMatch[3];
        return `${y}-${m}-${d}`;
    }
    const parsed = new Date(s);
    if (!isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
    return '';
}

function formatArabicDateDisplay(isoStr) {
    if (!isoStr) return '-';
    const parts = isoStr.split('-');
    if (parts.length !== 3) return isoStr;
    return `${Number(parts[2])} - ${Number(parts[1])} - ${parts[0]}`;
}

function getArabicWeekdayName(isoStr) {
    if (!isoStr) return '';
    const dt = new Date(isoStr + 'T00:00:00');
    if (isNaN(dt.getTime())) return '';
    const days = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
    return days[dt.getDay()] || '';
}

function getPeriodRange(periodType, dailyDate, weeklyStart, monthlyVal, yearlyVal) {
    if (periodType === 'yearly') {
        const y = parseInt(String(yearlyVal || (document.getElementById('execYearlyYear') && document.getElementById('execYearlyYear').value) || new Date().getFullYear()), 10) || new Date().getFullYear();
        return {
            start: y + '-01-01',
            end: y + '-12-31',
            label: 'سنة ' + y,
            shortDateLabel: String(y),
            reportTitle: 'التقرير السنوي لعمل فريق الترويج',
            summaryTitle: 'استخلاصات الأداء السنوي'
        };
    }
    if (periodType === 'weekly') {
        const start = normalizeDateIso(weeklyStart) || new Date().toISOString().slice(0, 10);
        const dt = new Date(start + 'T00:00:00');
        const endDt = new Date(dt);
        endDt.setDate(endDt.getDate() + 6);
        const end = endDt.toISOString().slice(0, 10);
        return {
            start,
            end,
            label: `الأسبوع (${formatArabicDateDisplay(start)} إلى ${formatArabicDateDisplay(end)})`,
            shortDateLabel: `${formatArabicDateDisplay(start)} إلى ${formatArabicDateDisplay(end)}`,
            reportTitle: 'التقرير الأسبوعي لعمل فريق الترويج',
            summaryTitle: 'استخلاصات الأداء الأسبوعي'
        };
    }
    if (periodType === 'monthly') {
        const ym = String(monthlyVal || new Date().toISOString().slice(0, 7));
        const [yStr, mStr] = ym.split('-');
        const y = parseInt(yStr, 10) || new Date().getFullYear();
        const m = parseInt(mStr, 10) || (new Date().getMonth() + 1);
        const start = `${y}-${String(m).padStart(2, '0')}-01`;
        const lastDay = new Date(y, m, 0).getDate();
        const end = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
        return {
            start,
            end,
            label: `شهر ${m} - ${y}`,
            shortDateLabel: `${m} - ${y}`,
            reportTitle: 'التقرير الشهري لعمل فريق الترويج',
            summaryTitle: 'استخلاصات الأداء الشهري'
        };
    }
    const day = normalizeDateIso(dailyDate) || new Date().toISOString().slice(0, 10);
    const wd = getArabicWeekdayName(day);
    return {
        start: day,
        end: day,
        label: `ليوم ${formatArabicDateDisplay(day)}`,
        shortDateLabel: wd ? `${wd} : ${formatArabicDateDisplay(day)}` : formatArabicDateDisplay(day),
        reportTitle: 'التقرير اليومي لعمل فريق الترويج',
        summaryTitle: 'استخلاصات الأداء اليومي'
    };
}

function normalizeCampaignName_(rawCampaign, salesList) {
    const raw = String(rawCampaign || '').trim();
    const compact = raw.replace(/\s+/g, ' ').replace(/[إأآا]/g, 'ا').replace(/ى/g, 'ي').toLowerCase();
    const hasIcedProduct = Array.isArray(salesList) && salesList.some(s => {
        const p = String((s && s.product) || '').replace(/[إأآا]/g, 'ا').replace(/ى/g, 'ي').toLowerCase();
        return /ايس كوفي|ice coffee|iced coffee|ايس/.test(p);
    });
    if (/ايس كوفي|ice coffee|iced coffee/.test(compact) || (!raw && hasIcedProduct) || (/ايس/.test(compact) && hasIcedProduct)) {
        return 'آيس كوفي';
    }
    if (!raw) return 'غير محدد';
    return raw.replace(/\s+/g, ' ');
}

function aggregateExecutiveMetrics(allReports, options) {
    const { periodType, dailyDate, weeklyStart, monthlyVal, campaignFilter, govFilter, approvalFilter } = options;
    const period = getPeriodRange(periodType, dailyDate, weeklyStart, monthlyVal);

    const filtered = (Array.isArray(allReports) ? allReports : []).filter(r => {
        const rDate = normalizeDateIso(r.date || r.reportDate || r.createdAt);
        if (!rDate || rDate < period.start || rDate > period.end) return false;
        if (campaignFilter && normalizeCampaignName_(r.campaign, r.sales) !== normalizeCampaignName_(campaignFilter, r.sales)) return false;
        if (govFilter && String(r.governorate || '').trim() !== govFilter) return false;
        if (approvalFilter === 'approved') {
            const st = String(r.approvalStatus || '').trim().toLowerCase();
            if (st !== 'approved' && st !== 'معتمد') return false;
        }
        return true;
    });

    let totalCashSales = 0;
    let totalWeightKg = 0;
    let mallsRevenue = 0;
    let nonMallsRevenue = 0;
    let mallsWeightKg = 0;
    let nonMallsWeightKg = 0;
    let tastingCups = 0;
    let tastingWeightKg = 0;
    let tastingSachets = 0;

    const govCounts = {};
    const campaignRevenue = {};
    const campaignWeight = {};
    const campaignMallsRev = {};
    const campaignFieldRev = {};
    const tastingByCampaign = {};
    const pointsMap = {};

    filtered.forEach(r => {
        const gov = String(r.governorate || 'غير محدد').trim();
        const market = String(r.market || r.region || 'نقطة ترويج').trim();
        const campaign = normalizeCampaignName_(r.campaign, r.sales);
        const coordinator = String(r.coordinator || r.createdByName || '-').trim();
        const eventType = String(r.event || '').trim();
        const isMall = /مول|mall/i.test(market) || /مول|mall/i.test(eventType);

        govCounts[gov] = (govCounts[gov] || 0) + 1;

        let repSales = 0;
        let repWeight = 0;
        let repTastingQty = 0;

        (r.sales || []).forEach(s => {
            const qty = Number(s.quantity) || 0;
            const price = Number(s.price) || 0;
            const lineRev = qty * price;
            const lineKg = qty * parseItemWeightKg(s.product);
            repSales += lineRev;
            repWeight += lineKg;

            campaignRevenue[campaign] = (campaignRevenue[campaign] || 0) + lineRev;
            campaignWeight[campaign] = (campaignWeight[campaign] || 0) + lineKg;
            if (isMall) {
                campaignMallsRev[campaign] = (campaignMallsRev[campaign] || 0) + lineRev;
            } else {
                campaignFieldRev[campaign] = (campaignFieldRev[campaign] || 0) + lineRev;
            }
        });

        (r.expenses || []).forEach(ex => {
            const qty = Number(ex.quantity) || 0;
            const itemName = String(ex.item || '').trim();
            const method = String(ex.paymentMethod || '').trim();
            const isTasting = /تذوق|عينات|كوب|كاس|كأس|ظرف/i.test(method) || /تذوق|عينات|كوب|كاس|كأس|ظرف/i.test(itemName);
            if (!isTasting) return;

            repTastingQty += qty;
            if (/كوب|كاس|كأس/i.test(itemName)) {
                tastingCups += qty;
            } else if (/ظرف|ساشيت/i.test(itemName)) {
                tastingSachets += qty;
            } else {
                const kg = qty * parseItemWeightKg(itemName);
                tastingWeightKg += kg || qty;
            }
            tastingByCampaign[campaign] = (tastingByCampaign[campaign] || 0) + qty;
        });

        totalCashSales += repSales;
        totalWeightKg += repWeight;
        if (isMall) {
            mallsRevenue += repSales;
            mallsWeightKg += repWeight;
        } else {
            nonMallsRevenue += repSales;
            nonMallsWeightKg += repWeight;
        }

        const pKey = `${market}__${gov}__${campaign}`;
        if (!pointsMap[pKey]) {
            pointsMap[pKey] = {
                market,
                gov,
                campaign,
                coordinator,
                isMall,
                sales: 0,
                weightKg: 0,
                tastingQty: 0
            };
        }
        pointsMap[pKey].sales += repSales;
        pointsMap[pKey].weightKg += repWeight;
        pointsMap[pKey].tastingQty += repTastingQty;
    });

    const allPoints = Object.values(pointsMap).sort((a, b) => b.sales - a.sales);
    const mallPoints = allPoints.filter(p => p.isMall);
    const fieldPoints = allPoints.filter(p => !p.isMall);

    const mallsSharePct = totalCashSales > 0 ? ((mallsRevenue / totalCashSales) * 100).toFixed(1) : '0.0';
    const topPoint = allPoints[0] || null;
    const topFieldPoint = fieldPoints[0] || null;
    const topCampaignEntry = Object.entries(campaignRevenue).sort((a, b) => b[1] - a[1])[0] || null;

    const insights = [];
    if (allPoints.length === 0) {
        insights.push({ title: 'لا توجد بيانات', text: 'لا توجد تقارير مسجلة ضمن الفترة والمرشحات المحددة.' });
    } else {
        insights.push({
            title: 'صدارة المولات',
            text: `استحوذت المولات على ${mallsSharePct}% من إجمالي المبيعات النقدية (${Math.round(mallsRevenue).toLocaleString()}).`
        });
        if (topPoint) {
            insights.push({
                title: 'أعلى نقطة مبيعاً',
                text: `نقطة ${topPoint.market} (${topPoint.gov}) حققت ${Math.round(topPoint.sales).toLocaleString()} ووزناً ${topPoint.weightKg.toFixed(1)} كغ.`
            });
        }
        if (topCampaignEntry) {
            const cName = topCampaignEntry[0];
            const cRev = topCampaignEntry[1];
            const cKg = campaignWeight[cName] || 0;
            insights.push({
                title: `أداء ${cName}`,
                text: `تصدّر ${cName} المبيعات بـ ${cKg.toFixed(1)} كغ وقيمة ${Math.round(cRev).toLocaleString()}.`
            });
        }
        if (topFieldPoint) {
            insights.push({
                title: 'كفاءة الترويج المباشر',
                text: `حققت نقطة ${topFieldPoint.market} أعلى مبيعات غير مباشرة بـ ${Math.round(topFieldPoint.sales).toLocaleString()}.`
            });
        }
    }

    const allBrands = Array.from(new Set([
        ...Object.keys(campaignRevenue),
        ...Object.keys(campaignWeight),
        ...Object.keys(tastingByCampaign)
    ]));

    const brandMetrics = allBrands.map(brand => {
        const rev = Number(campaignRevenue[brand] || 0);
        const kg = Number(campaignWeight[brand] || 0);
        const tastingUnits = Number(tastingByCampaign[brand] || 0);
        // Average sales value per 1 kg of tasting/expense unit (or per 1 kg sold if no tasting units)
        const salesPerTastingKg = tastingUnits > 0 ? (rev / tastingUnits) : (kg > 0 ? (rev / kg) : 0);
        const tastingCupsPerKgSold = kg > 0 ? (tastingUnits / kg) : 0;
        const avgPricePerKg = kg > 0 ? (rev / kg) : 0;
        return {
            brand,
            revenue: rev,
            weightKg: kg,
            tastingUnits,
            salesPerTastingKg,
            tastingCupsPerKgSold,
            avgPricePerKg
        };
    }).sort((a, b) => b.revenue - a.revenue);

    return {
        period,
        periodType,
        totalPoints: allPoints.length,
        totalReportsCount: filtered.length,
        totalCashSales,
        totalWeightKg,
        mallsRevenue,
        nonMallsRevenue,
        mallsWeightKg,
        nonMallsWeightKg,
        tastingCups,
        tastingWeightKg,
        tastingSachets,
        govCounts,
        campaignRevenue,
        campaignWeight,
        campaignMallsRev,
        campaignFieldRev,
        tastingByCampaign,
        brandMetrics,
        icedCoffee: {
            revenue: Number(campaignRevenue['آيس كوفي'] || 0),
            weightKg: Number(campaignWeight['آيس كوفي'] || 0),
            mallsRevenue: Number(campaignMallsRev['آيس كوفي'] || 0),
            fieldRevenue: Number(campaignFieldRev['آيس كوفي'] || 0),
            tastingUnits: Number(tastingByCampaign['آيس كوفي'] || 0)
        },
        allPoints,
        mallPoints,
        fieldPoints,
        insights,
        generatedAtLabel: formatArabicDateDisplay(new Date().toISOString().slice(0, 10))
    };
}

function addIconIfAvailable(slide, pptx, iconIdx, x, y, w, h) {
    const src = HAMWI_TEMPLATE_ICONS[iconIdx];
    if (!src) return;
    try {
        slide.addImage({ data: src, x, y, w, h });
    } catch (e) {}
}

async function buildAndDownloadExecPptx(metrics) {
    const ok = await ensurePptxGenLib();
    if (!ok || typeof PptxGenJS === 'undefined') {
        throw new Error('تعذر تحميل مكتبة PptxGenJS لتوليد ملف PowerPoint. تحقق من الاتصال بالإنترنت.');
    }

    const pptx = new PptxGenJS();
    pptx.layout = 'LAYOUT_16x9';
    pptx.rtlMode = true;
    pptx.author = 'HAMWI Executive Reports Center';
    pptx.company = 'HAMWI L.T.D.';
    pptx.subject = metrics.period.reportTitle;

    // ألوان القالب المرجعي المعتمدة بدقة
    const C_BURGUNDY_DARK = '5A131A';
    const C_BURGUNDY_MID  = '7D222B';
    const C_RED_PRIMARY   = 'B31B2C';
    const C_AMBER         = 'C87A28';
    const C_GOLD_LIGHT    = 'E6A15C';
    const C_ROSE_SOFT     = 'F4C7CC';
    const C_CREAM_BG      = 'FDFBF7';
    const C_CREAM_CARD    = 'F5EFE6';
    const C_CREAM_WARM    = 'FBF5ED';
    const C_ROSE_TINT     = 'FDF2F3';
    const C_GREEN_STAT    = '2B7A4B';
    const C_TEXT_DARK     = '1F1916';
    const C_TEXT_MUTED    = '6E5D54';
    const C_WHITE         = 'FFFFFF';

    const FONT_MAIN = 'Cairo';

    function addHeaderBar(slide, bgHex, titleText, badgeText) {
        slide.background = { color: bgHex || C_CREAM_BG };
        slide.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 13.333, h: 0.95, fill: { color: C_BURGUNDY_DARK } });
        slide.addShape(pptx.ShapeType.rect, { x: 0, y: 0.95, w: 13.333, h: 0.06, fill: { color: C_AMBER } });
        slide.addText(titleText, {
            x: 0.6, y: 0.16, w: 9.8, h: 0.62,
            fontFace: FONT_MAIN, fontSize: 22, bold: true, color: C_WHITE, align: 'right'
        });
        slide.addText(badgeText, {
            x: 10.5, y: 0.22, w: 2.3, h: 0.48,
            fontFace: FONT_MAIN, fontSize: 12, bold: true, color: C_GOLD_LIGHT, align: 'left'
        });
    }

    // ==================== شريحة 1: الغلاف ====================
    const s1 = pptx.addSlide();
    s1.background = { color: C_BURGUNDY_DARK };
    s1.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 0.28, h: 7.5, fill: { color: C_AMBER } });
    s1.addText('قطاع الترويج والمبيعات', {
        x: 0.8, y: 0.62, w: 11.1, h: 0.45,
        fontFace: FONT_MAIN, fontSize: 15, bold: true, color: C_GOLD_LIGHT, align: 'right'
    });
    addIconIfAvailable(s1, pptx, 1, 12.04, 0.60, 0.54, 0.54);
    addIconIfAvailable(s1, pptx, 2, 12.18, 0.73, 0.27, 0.27);

    s1.addText('تقرير الأداء التشغيلي والميداني', {
        x: 0.8, y: 1.55, w: 11.7, h: 0.6,
        fontFace: FONT_MAIN, fontSize: 18, bold: true, color: C_ROSE_SOFT, align: 'right'
    });
    s1.addText(metrics.period.reportTitle, {
        x: 0.8, y: 2.2, w: 11.7, h: 1.0,
        fontFace: FONT_MAIN, fontSize: 34, bold: true, color: C_WHITE, align: 'right'
    });
    s1.addShape(pptx.ShapeType.roundRect, {
        x: 0.8, y: 3.55, w: 11.7, h: 0.95,
        fill: { color: C_BURGUNDY_MID }, line: { color: C_AMBER, width: 1.5 }
    });
    s1.addText(`${metrics.period.shortDateLabel}   |   الملخص التنفيذي والنتائج التفصيلية`, {
        x: 1.0, y: 3.78, w: 11.3, h: 0.5,
        fontFace: FONT_MAIN, fontSize: 15, bold: true, color: C_WHITE, align: 'right'
    });
    s1.addText('HAMWI  —  الحموي ذ.م.م | HAMWI L.T.D.', {
        x: 0.8, y: 6.5, w: 11.7, h: 0.45,
        fontFace: FONT_MAIN, fontSize: 14, bold: true, color: C_GOLD_LIGHT, align: 'right'
    });

    // ==================== شريحة 2: المؤشرات الإجمالية ====================
    const s2 = pptx.addSlide();
    addHeaderBar(s2, C_CREAM_BG, `المؤشرات الإجمالية (${metrics.period.label})`, 'HAMWI L.T.D.');
    s2.addText('ملخص المحصلات الرئيسية', {
        x: 0.65, y: 1.15, w: 12.0, h: 0.4,
        fontFace: FONT_MAIN, fontSize: 16, bold: true, color: C_BURGUNDY_DARK, align: 'right'
    });

    const kpiCards = [
        { label: 'إجمالي نقاط الترويج', val: String(metrics.totalPoints), color: C_RED_PRIMARY, iconIdx: 3 },
        { label: 'محصلة البيع كاش', val: Math.round(metrics.totalCashSales).toLocaleString(), color: C_BURGUNDY_DARK, iconIdx: 4 },
        { label: 'محصلة البيع كغ', val: `${metrics.totalWeightKg.toFixed(1)} كغ`, color: C_AMBER, iconIdx: 5 },
        { label: 'كاسات تذوق مصروفة', val: Math.round(metrics.tastingCups).toLocaleString(), color: C_RED_PRIMARY, iconIdx: 6 }
    ];
    kpiCards.forEach((c, idx) => {
        const xPos = 9.95 - idx * 3.1;
        s2.addShape(pptx.ShapeType.roundRect, {
            x: xPos, y: 1.65, w: 2.8, h: 2.1,
            fill: { color: C_WHITE }, line: { color: C_CREAM_CARD, width: 1.5 }
        });
        s2.addShape(pptx.ShapeType.rect, { x: xPos, y: 1.65, w: 2.8, h: 0.1, fill: { color: c.color } });
        addIconIfAvailable(s2, pptx, c.iconIdx, xPos + 1.2, 1.85, 0.36, 0.36);
        s2.addText(c.val, {
            x: xPos + 0.15, y: 2.3, w: 2.5, h: 0.65,
            fontFace: FONT_MAIN, fontSize: 25, bold: true, color: c.color, align: 'center'
        });
        s2.addText(c.label, {
            x: xPos + 0.15, y: 3.05, w: 2.5, h: 0.5,
            fontFace: FONT_MAIN, fontSize: 13, bold: true, color: C_TEXT_MUTED, align: 'center'
        });
    });

    s2.addShape(pptx.ShapeType.roundRect, {
        x: 0.65, y: 4.05, w: 12.0, h: 2.75,
        fill: { color: C_CREAM_CARD }, line: { color: C_GOLD_LIGHT, width: 1 }
    });
    s2.addText('تفصيل مواد التذوق الإضافية المصروفة:', {
        x: 0.9, y: 4.25, w: 11.5, h: 0.45,
        fontFace: FONT_MAIN, fontSize: 16, bold: true, color: C_BURGUNDY_DARK, align: 'right'
    });
    s2.addText([
        `• أوزان / كميات تذوق إضافية: ${metrics.tastingWeightKg.toFixed(1)} كغ`,
        `• ظروف / ساشيت تذوق مصروفة: ${Math.round(metrics.tastingSachets)} ظرف`,
        `• عدد التقارير المشمولة ضمن الفترة: ${metrics.totalReportsCount} تقرير`
    ].join('\n'), {
        x: 0.9, y: 4.8, w: 11.5, h: 1.75,
        fontFace: FONT_MAIN, fontSize: 14, color: C_TEXT_DARK, align: 'right'
    });

    // ==================== شريحة 3: التوزيع الجغرافي ====================
    const s3 = pptx.addSlide();
    addHeaderBar(s3, C_CREAM_BG, 'التوزيع الجغرافي للانتشار الميداني', `الإجمالي : ${metrics.totalPoints} نقطة`);
    s3.addText('عدد نقاط الترويج حسب المحافظات والمولات', {
        x: 4.2, y: 1.15, w: 8.5, h: 0.4,
        fontFace: FONT_MAIN, fontSize: 15, bold: true, color: C_BURGUNDY_DARK, align: 'right'
    });

    const govRows = [[
        { text: 'نقطة', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'العدد', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'المحافظة / القطاع', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'right' } }
    ]];
    const sortedGovs = Object.entries(metrics.govCounts).sort((a, b) => b[1] - a[1]).slice(0, 10);
    sortedGovs.forEach(([gName, cnt], i) => {
        const bg = i % 2 === 0 ? C_WHITE : C_ROSE_TINT;
        govRows.push([
            { text: 'نقطة', options: { fill: bg, color: C_TEXT_MUTED, align: 'center' } },
            { text: String(cnt), options: { fill: bg, color: C_RED_PRIMARY, bold: true, align: 'center' } },
            { text: gName, options: { fill: bg, color: C_TEXT_DARK, bold: true, align: 'right' } }
        ]);
    });
    s3.addTable(govRows, { x: 4.2, y: 1.6, w: 8.5, h: 5.0, fontFace: FONT_MAIN, fontSize: 13, border: { color: 'E2D6C8', pt: 0.75 } });

    s3.addShape(pptx.ShapeType.roundRect, { x: 0.65, y: 1.6, w: 3.2, h: 2.3, fill: { color: C_WHITE }, line: { color: C_RED_PRIMARY, width: 1.5 } });
    s3.addText('المولات', { x: 0.75, y: 1.8, w: 3.0, h: 0.45, fontFace: FONT_MAIN, fontSize: 15, bold: true, color: C_TEXT_MUTED, align: 'center' });
    s3.addText(String(metrics.mallPoints.length), { x: 0.75, y: 2.35, w: 3.0, h: 0.75, fontFace: FONT_MAIN, fontSize: 30, bold: true, color: C_RED_PRIMARY, align: 'center' });
    s3.addText('نقطة', { x: 0.75, y: 3.15, w: 3.0, h: 0.4, fontFace: FONT_MAIN, fontSize: 13, color: C_TEXT_MUTED, align: 'center' });

    s3.addShape(pptx.ShapeType.roundRect, { x: 0.65, y: 4.25, w: 3.2, h: 2.3, fill: { color: C_WHITE }, line: { color: C_AMBER, width: 1.5 } });
    s3.addText('المحافظات والترويج', { x: 0.75, y: 4.45, w: 3.0, h: 0.45, fontFace: FONT_MAIN, fontSize: 15, bold: true, color: C_TEXT_MUTED, align: 'center' });
    s3.addText(String(metrics.fieldPoints.length), { x: 0.75, y: 5.0, w: 3.0, h: 0.75, fontFace: FONT_MAIN, fontSize: 30, bold: true, color: C_AMBER, align: 'center' });
    s3.addText('نقطة', { x: 0.75, y: 5.8, w: 3.0, h: 0.4, fontFace: FONT_MAIN, fontSize: 13, color: C_TEXT_MUTED, align: 'center' });

    // ==================== شريحة 4: تحليل الإيرادات النقدية ====================
    const s4 = pptx.addSlide();
    addHeaderBar(s4, C_WHITE, 'تحليل الإيرادات النقدية', `الإجمالي: ${Math.round(metrics.totalCashSales).toLocaleString()}`);

    s4.addShape(pptx.ShapeType.roundRect, { x: 6.9, y: 1.25, w: 5.8, h: 1.65, fill: { color: C_ROSE_TINT }, line: { color: C_RED_PRIMARY, width: 1.5 } });
    addIconIfAvailable(s4, pptx, 7, 12.1, 1.45, 0.35, 0.35);
    s4.addText('مجموع المولات', { x: 7.1, y: 1.4, w: 4.85, h: 0.45, fontFace: FONT_MAIN, fontSize: 15, bold: true, color: C_TEXT_MUTED, align: 'right' });
    s4.addText(`${Math.round(metrics.mallsRevenue).toLocaleString()}`, { x: 7.1, y: 1.95, w: 4.85, h: 0.65, fontFace: FONT_MAIN, fontSize: 24, bold: true, color: C_RED_PRIMARY, align: 'right' });

    s4.addShape(pptx.ShapeType.roundRect, { x: 0.65, y: 1.25, w: 5.8, h: 1.65, fill: { color: C_CREAM_WARM }, line: { color: C_AMBER, width: 1.5 } });
    addIconIfAvailable(s4, pptx, 8, 5.85, 1.45, 0.35, 0.35);
    s4.addText('مجموع الترويج والبيع غير المباشر', { x: 0.85, y: 1.4, w: 4.85, h: 0.45, fontFace: FONT_MAIN, fontSize: 15, bold: true, color: C_TEXT_MUTED, align: 'right' });
    s4.addText(`${Math.round(metrics.nonMallsRevenue).toLocaleString()}`, { x: 0.85, y: 1.95, w: 4.85, h: 0.65, fontFace: FONT_MAIN, fontSize: 24, bold: true, color: C_AMBER, align: 'right' });

    const campRows = [[
        { text: 'ترويج وبيع غير مباشر', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'المولات', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'الإجمالي النقدي', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'الحملة / الفئة', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'right' } }
    ]];
    Object.entries(metrics.campaignRevenue).sort((a, b) => b[1] - a[1]).slice(0, 7).forEach(([camp, rev], idx) => {
        const mRev = metrics.campaignMallsRev[camp] || 0;
        const fRev = metrics.campaignFieldRev[camp] || 0;
        const bg = idx % 2 === 0 ? C_WHITE : C_CREAM_WARM;
        campRows.push([
            { text: Math.round(fRev).toLocaleString(), options: { fill: bg, color: C_AMBER, bold: true, align: 'center' } },
            { text: Math.round(mRev).toLocaleString(), options: { fill: bg, color: C_RED_PRIMARY, bold: true, align: 'center' } },
            { text: Math.round(rev).toLocaleString(), options: { fill: bg, color: C_TEXT_DARK, bold: true, align: 'center' } },
            { text: camp, options: { fill: bg, color: C_TEXT_DARK, bold: true, align: 'right' } }
        ]);
    });
    s4.addTable(campRows, { x: 0.65, y: 3.15, w: 12.05, h: 3.6, fontFace: FONT_MAIN, fontSize: 13, border: { color: 'E2D6C8', pt: 0.75 } });

    // ==================== شريحة 5: الأوزان المباعة والعينات المصروفة ====================
    const s5 = pptx.addSlide();
    addHeaderBar(s5, C_WHITE, 'الأوزان المباعة والعينات المصروفة', `إجمالي الوزن : ${metrics.totalWeightKg.toFixed(1)} كغ`);

    s5.addShape(pptx.ShapeType.roundRect, { x: 6.9, y: 1.25, w: 5.8, h: 5.4, fill: { color: C_CREAM_BG }, line: { color: C_BURGUNDY_DARK, width: 1.2 } });
    s5.addText(`محصلة البيع بالكيلوغرام (${metrics.totalWeightKg.toFixed(1)} كغ)`, {
        x: 7.1, y: 1.45, w: 5.4, h: 0.5, fontFace: FONT_MAIN, fontSize: 16, bold: true, color: C_BURGUNDY_DARK, align: 'right'
    });
    const wLines = Object.entries(metrics.campaignWeight).sort((a, b) => b[1] - a[1]).map(([k, v]) => `• ${k}: ${v.toFixed(2)} كغ`);
    s5.addText(wLines.length ? wLines.join('\n') : 'لا توجد أوزان مسجلة ضمن الفترة', {
        x: 7.1, y: 2.05, w: 5.4, h: 4.3, fontFace: FONT_MAIN, fontSize: 14, color: C_TEXT_DARK, align: 'right'
    });

    s5.addShape(pptx.ShapeType.roundRect, { x: 0.65, y: 1.25, w: 5.8, h: 5.4, fill: { color: C_CREAM_CARD }, line: { color: C_AMBER, width: 1.2 } });
    s5.addText('مصاريف العينات ومواد التذوق المقدمة', {
        x: 0.85, y: 1.45, w: 5.4, h: 0.5, fontFace: FONT_MAIN, fontSize: 16, bold: true, color: C_AMBER, align: 'right'
    });
    const tLines = Object.entries(metrics.tastingByCampaign).sort((a, b) => b[1] - a[1]).map(([k, v]) => `• ${k}: ${v} وحدة`);
    s5.addText(tLines.length ? tLines.join('\n') : 'لا توجد مصاريف تذوق مسجلة ضمن الفترة', {
        x: 0.85, y: 2.05, w: 5.4, h: 4.3, fontFace: FONT_MAIN, fontSize: 14, color: C_TEXT_DARK, align: 'right'
    });

    // ==================== شريحة 6: سجل النقاط التفصيلي (1 / 2) - المولات ====================
    const s6 = pptx.addSlide();
    addHeaderBar(s6, C_CREAM_BG, 'سجل النقاط التفصيلي (1 / 2) — تفاصيل أداء نقاط المولات', `${metrics.mallPoints.length} نقاط ترويج`);
    const p6Rows = [[
        { text: 'محصلة المبيعات', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'وزن البيع', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'المنسقة المسؤولة', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'نوع الحملة', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'اسم النقطة والمنطقة', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'right' } }
    ]];
    (metrics.mallPoints.length ? metrics.mallPoints : metrics.allPoints).slice(0, 10).forEach((pt, idx) => {
        const bg = idx % 2 === 0 ? C_WHITE : C_ROSE_TINT;
        p6Rows.push([
            { text: Math.round(pt.sales).toLocaleString(), options: { fill: bg, color: C_RED_PRIMARY, bold: true, align: 'center' } },
            { text: `${pt.weightKg.toFixed(1)} كغ`, options: { fill: bg, color: C_TEXT_DARK, align: 'center' } },
            { text: pt.coordinator, options: { fill: bg, color: C_TEXT_DARK, align: 'center' } },
            { text: pt.campaign, options: { fill: bg, color: C_TEXT_DARK, align: 'center' } },
            { text: `${pt.market} (${pt.gov})`, options: { fill: bg, color: C_TEXT_DARK, bold: true, align: 'right' } }
        ]);
    });
    s6.addTable(p6Rows, { x: 0.65, y: 1.25, w: 12.05, h: 5.5, fontFace: FONT_MAIN, fontSize: 12, border: { color: 'E2D6C8', pt: 0.75 } });

    // ==================== شريحة 7: سجل النقاط التفصيلي (2 / 2) - المحافظات والترويج ====================
    const s7 = pptx.addSlide();
    addHeaderBar(s7, C_WHITE, 'سجل النقاط التفصيلي (2 / 2) — نقاط الترويج والبيع غير المباشر في المحافظات', `${metrics.fieldPoints.length} نقاط ترويج`);
    const p7Rows = [[
        { text: 'مصاريف التذوق', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'نسبة الترويج', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'وزن البيع', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'المنسق', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'الحملة', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'اسم النقطة', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'right' } },
        { text: 'محصلة المبيعات', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } }
    ]];
    (metrics.fieldPoints.length ? metrics.fieldPoints : metrics.allPoints).slice(0, 10).forEach((pt, idx) => {
        const promoPct = pt.sales > 0 ? `${Math.min(99.9, (pt.tastingQty / Math.max(1, pt.sales)) * 1000).toFixed(1)}%` : '0.0%';
        const bg = idx % 2 === 0 ? C_WHITE : C_CREAM_WARM;
        p7Rows.push([
            { text: `${pt.tastingQty} وحدة`, options: { fill: bg, color: C_TEXT_DARK, align: 'center' } },
            { text: promoPct, options: { fill: bg, color: C_GREEN_STAT, bold: true, align: 'center' } },
            { text: `${pt.weightKg.toFixed(1)} كغ`, options: { fill: bg, color: C_TEXT_DARK, align: 'center' } },
            { text: pt.coordinator, options: { fill: bg, color: C_TEXT_DARK, align: 'center' } },
            { text: pt.campaign, options: { fill: bg, color: C_TEXT_DARK, align: 'center' } },
            { text: `${pt.market} (${pt.gov})`, options: { fill: bg, color: C_TEXT_DARK, bold: true, align: 'right' } },
            { text: Math.round(pt.sales).toLocaleString(), options: { fill: bg, color: C_RED_PRIMARY, bold: true, align: 'center' } }
        ]);
    });
    s7.addTable(p7Rows, { x: 0.65, y: 1.25, w: 12.05, h: 5.5, fontFace: FONT_MAIN, fontSize: 11, border: { color: 'E2D6C8', pt: 0.75 } });

    // ==================== شريحة 8: مؤشرات كفاءة التذوق والتحويل ====================
    const s8 = pptx.addSlide();
    addHeaderBar(s8, C_CREAM_BG, 'مؤشرات كفاءة التذوق والتحويل', 'معدل استهلاك التذوق مقابل المبيعات');
    const totalTastingUnits = Math.max(1, metrics.tastingWeightKg + metrics.tastingCups + metrics.tastingSachets);
    const kgPerTastingUnit = (metrics.totalWeightKg / totalTastingUnits).toFixed(2);
    const cupsPerKgSold = metrics.totalWeightKg > 0 ? (metrics.tastingCups / metrics.totalWeightKg).toFixed(1) : '0.0';

    s8.addShape(pptx.ShapeType.roundRect, { x: 6.9, y: 1.4, w: 5.8, h: 5.1, fill: { color: C_WHITE }, line: { color: C_RED_PRIMARY, width: 1.5 } });
    addIconIfAvailable(s8, pptx, 9, 11.83, 3.31, 0.46, 0.46);
    addIconIfAvailable(s8, pptx, 11, 11.92, 3.42, 0.29, 0.23);
    s8.addText('وزن المبيعات (كغ) مقابل صرف (1 كغ) تذوق', {
        x: 7.1, y: 1.75, w: 5.4, h: 0.5, fontFace: FONT_MAIN, fontSize: 16, bold: true, color: C_BURGUNDY_DARK, align: 'right'
    });
    s8.addText(`${kgPerTastingUnit} كغ`, {
        x: 7.1, y: 2.55, w: 5.4, h: 0.85, fontFace: FONT_MAIN, fontSize: 32, bold: true, color: C_RED_PRIMARY, align: 'center'
    });

    s8.addShape(pptx.ShapeType.roundRect, { x: 0.65, y: 1.4, w: 5.8, h: 5.1, fill: { color: C_CREAM_CARD }, line: { color: C_AMBER, width: 1.5 } });
    addIconIfAvailable(s8, pptx, 10, 5.65, 3.31, 0.46, 0.46);
    addIconIfAvailable(s8, pptx, 12, 5.76, 3.42, 0.23, 0.23);
    s8.addText('عدد كاسات التذوق المصروفة لبيع (1 كغ)', {
        x: 0.85, y: 1.75, w: 5.4, h: 0.5, fontFace: FONT_MAIN, fontSize: 16, bold: true, color: C_BURGUNDY_DARK, align: 'right'
    });
    s8.addText(`${cupsPerKgSold} كاسة`, {
        x: 0.85, y: 2.55, w: 5.4, h: 0.85, fontFace: FONT_MAIN, fontSize: 32, bold: true, color: C_AMBER, align: 'center'
    });

    // ==================== شريحة جديدة: متوسط البيع والتذوق حسب البراند ====================
    const sBrand = pptx.addSlide();
    addHeaderBar(
        sBrand,
        C_CREAM_BG,
        'مؤشرات البراند: متوسط البيع مقابل التذوق وكاسات التذوق لكل 1 كغ',
        'تحليل حسب البراند'
    );

    const bList = Array.isArray(metrics.brandMetrics) ? metrics.brandMetrics : [];
    const totalTastingAll = Math.max(1, Number(metrics.tastingWeightKg || 0) + Number(metrics.tastingCups || 0) + Number(metrics.tastingSachets || 0));
    const overallSalesPerTastingKg = metrics.totalCashSales / totalTastingAll;
    const overallCupsPerKg = metrics.totalWeightKg > 0 ? (Number(metrics.tastingCups || 0) / metrics.totalWeightKg) : 0;

    // بطاقتا ملخص علويتان
    sBrand.addShape(pptx.ShapeType.roundRect, {
        x: 6.9, y: 1.18, w: 5.8, h: 1.35,
        fill: { color: C_ROSE_TINT }, line: { color: C_RED_PRIMARY, width: 1.5 }
    });
    sBrand.addText('متوسط البيع الإجمالي مقابل صرف (1 كغ) تذوق', {
        x: 7.1, y: 1.28, w: 5.4, h: 0.4,
        fontFace: FONT_MAIN, fontSize: 13, bold: true, color: C_TEXT_MUTED, align: 'right'
    });
    sBrand.addText(`${overallSalesPerTastingKg.toLocaleString(undefined, { maximumFractionDigits: 1 })}`, {
        x: 7.1, y: 1.72, w: 5.4, h: 0.6,
        fontFace: FONT_MAIN, fontSize: 24, bold: true, color: C_RED_PRIMARY, align: 'right'
    });

    sBrand.addShape(pptx.ShapeType.roundRect, {
        x: 0.65, y: 1.18, w: 5.8, h: 1.35,
        fill: { color: C_CREAM_WARM }, line: { color: C_AMBER, width: 1.5 }
    });
    sBrand.addText('متوسط كاسات التذوق المصروفة مقابل بيع (1 كغ)', {
        x: 0.85, y: 1.28, w: 5.4, h: 0.4,
        fontFace: FONT_MAIN, fontSize: 13, bold: true, color: C_TEXT_MUTED, align: 'right'
    });
    sBrand.addText(`${overallCupsPerKg.toFixed(1)} كاسة / كغ`, {
        x: 0.85, y: 1.72, w: 5.4, h: 0.6,
        fontFace: FONT_MAIN, fontSize: 24, bold: true, color: C_AMBER, align: 'right'
    });

    // جدول تفصيلي حسب البراند المباع بالتقرير
    const brandTableRows = [[
        { text: 'كاسات / وحدات التذوق لكل 1 كغ مباع', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'متوسط البيع مقابل صرف 1 كغ تذوق', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'وحدات التذوق المصروفة', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'الوزن المباع (كغ)', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'إجمالي المبيعات', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'center' } },
        { text: 'البراند / الحملة', options: { fill: C_BURGUNDY_DARK, color: C_WHITE, bold: true, align: 'right' } }
    ]];

    if (!bList.length) {
        brandTableRows.push([
            { text: '0.0', options: { fill: C_WHITE, color: C_TEXT_MUTED, align: 'center' } },
            { text: '0', options: { fill: C_WHITE, color: C_TEXT_MUTED, align: 'center' } },
            { text: '0', options: { fill: C_WHITE, color: C_TEXT_MUTED, align: 'center' } },
            { text: '0.000', options: { fill: C_WHITE, color: C_TEXT_MUTED, align: 'center' } },
            { text: '0', options: { fill: C_WHITE, color: C_TEXT_MUTED, align: 'center' } },
            { text: 'لا توجد بيانات براندات ضمن الفترة', options: { fill: C_WHITE, color: C_TEXT_MUTED, align: 'right' } }
        ]);
    } else {
        bList.slice(0, 8).forEach((item, idx) => {
            const bg = idx % 2 === 0 ? C_WHITE : C_CREAM_WARM;
            const cupsPerKgLabel = item.weightKg > 0 ? `${item.tastingCupsPerKgSold.toFixed(1)} / 1 كغ` : '-';
            const salesPerTasteLabel = item.salesPerTastingKg > 0
                ? `${item.salesPerTastingKg.toLocaleString(undefined, { maximumFractionDigits: 1 })}`
                : '0';
            brandTableRows.push([
                { text: cupsPerKgLabel, options: { fill: bg, color: C_AMBER, bold: true, align: 'center' } },
                { text: salesPerTasteLabel, options: { fill: bg, color: C_RED_PRIMARY, bold: true, align: 'center' } },
                { text: String(Math.round(item.tastingUnits)), options: { fill: bg, color: C_TEXT_DARK, align: 'center' } },
                { text: `${item.weightKg.toFixed(3)} كغ`, options: { fill: bg, color: C_TEXT_DARK, align: 'center' } },
                { text: Math.round(item.revenue).toLocaleString(), options: { fill: bg, color: C_TEXT_DARK, bold: true, align: 'center' } },
                { text: item.brand, options: { fill: bg, color: C_BURGUNDY_DARK, bold: true, align: 'right' } }
            ]);
        });
    }

    sBrand.addTable(brandTableRows, {
        x: 0.65, y: 2.75, w: 12.05, h: 4.0,
        fontFace: FONT_MAIN, fontSize: 12,
        border: { color: 'E2D6C8', pt: 0.75 }
    });

    // ==================== شريحة 9: استخلاصات الأداء ====================
    const s9 = pptx.addSlide();
    addHeaderBar(s9, C_WHITE, metrics.period.summaryTitle, 'أبرز النقاط والملاحظات الميدانية');
    const insightIcons = [13, 14, 15, 16];
    metrics.insights.slice(0, 4).forEach((ins, idx) => {
        const yCard = 1.25 + idx * 1.38;
        s9.addShape(pptx.ShapeType.roundRect, {
            x: 0.65, y: yCard, w: 12.05, h: 1.18,
            fill: { color: idx % 2 === 0 ? C_ROSE_TINT : C_CREAM_WARM },
            line: { color: idx % 2 === 0 ? C_RED_PRIMARY : C_AMBER, width: 1 }
        });
        addIconIfAvailable(s9, pptx, insightIcons[idx % insightIcons.length], 11.95, yCard + 0.42, 0.34, 0.34);
        s9.addText(`${ins.title}:  ${ins.text}`, {
            x: 0.9, y: yCard + 0.25, w: 10.9, h: 0.68,
            fontFace: FONT_MAIN, fontSize: 14, bold: true, color: C_TEXT_DARK, align: 'right'
        });
    });

    // ==================== شريحة 10: الشريحة الختامية ====================
    const s10 = pptx.addSlide();
    s10.background = { color: C_BURGUNDY_DARK };
    addIconIfAvailable(s10, pptx, 17, 6.33, 1.95, 0.67, 0.67);
    addIconIfAvailable(s10, pptx, 18, 6.50, 2.12, 0.33, 0.33);
    s10.addText('شكراً لمتابعتكم', {
        x: 0.8, y: 2.95, w: 11.7, h: 0.95,
        fontFace: FONT_MAIN, fontSize: 36, bold: true, color: C_WHITE, align: 'center'
    });
    s10.addText('الحموي ذ.م.م | HAMWI L.T.D. — فريق الترويج والمبيعات', {
        x: 0.8, y: 4.05, w: 11.7, h: 0.6,
        fontFace: FONT_MAIN, fontSize: 18, color: C_GOLD_LIGHT, align: 'center'
    });

    const safePeriod = String(metrics.period.start || 'report').replace(/[^0-9-]/g, '');
    const fileName = `تقرير_HAMWI_${metrics.periodType}_${safePeriod}.pptx`;
    await pptx.writeFile({ fileName });
    return fileName;
}

const execState = {
    currentPeriod: 'daily',
    cachedReports: [],
    delegationBound: false,
    exportPptxRequested: false
};

function getExecCurrentUser() {
    if (typeof getStoredUser === 'function') return getStoredUser();
    try {
        return JSON.parse(localStorage.getItem('currentUser')) || JSON.parse(sessionStorage.getItem('currentUser')) || null;
    } catch (e) { return null; }
}

function collectExecOptions() {
    const todayIso = new Date().toISOString().slice(0, 10);
    const monthIso = todayIso.slice(0, 7);
    return {
        periodType: execState.currentPeriod,
        dailyDate: document.getElementById('execDailyDate')?.value || todayIso,
        weeklyStart: document.getElementById('execWeeklyStart')?.value || todayIso,
        monthlyVal: document.getElementById('execMonthlyInput')?.value || monthIso,
        campaignFilter: document.getElementById('execCampaignFilter')?.value || '',
        govFilter: document.getElementById('execGovFilter')?.value || '',
        approvalFilter: document.getElementById('execApprovalFilter')?.value || 'all'
    };
}

function populateExecFilters(reports) {
    const campSel = document.getElementById('execCampaignFilter');
    const govSel = document.getElementById('execGovFilter');
    const prevCamp = campSel ? campSel.value : '';
    const prevGov = govSel ? govSel.value : '';

    const campaigns = new Set();
    const govs = new Set();
    (Array.isArray(reports) ? reports : []).forEach(r => {
        if (r.campaign) campaigns.add(String(r.campaign).trim());
        if (r.governorate) govs.add(String(r.governorate).trim());
    });

    if (campSel) {
        campSel.innerHTML = '<option value="">كل الحملات</option>' + Array.from(campaigns).sort().map(c => `<option value="${c}">${c}</option>`).join('');
        campSel.value = prevCamp;
    }
    if (govSel) {
        govSel.innerHTML = '<option value="">كل المحافظات</option>' + Array.from(govs).sort().map(g => `<option value="${g}">${g}</option>`).join('');
        govSel.value = prevGov;
    }
}

function renderExecPreview() {
    const metrics = aggregateExecutiveMetrics(execState.cachedReports, collectExecOptions());
    const ptsEl = document.getElementById('execKpiPoints');
    const cashEl = document.getElementById('execKpiCash');
    const wtEl = document.getElementById('execKpiWeight');
    const tstEl = document.getElementById('execKpiTasting');
    if (ptsEl) ptsEl.textContent = String(metrics.totalPoints);
    const activeCurSym = (typeof getAppCurrencySymbol === 'function') ? getAppCurrencySymbol(execState.lastData || execState) : '$';
    const cashLblEl = document.getElementById('execKpiCashLabel');
    if (cashLblEl) cashLblEl.innerHTML = `محصلة البيع كاش (${activeCurSym})`;
    if (cashEl) cashEl.textContent = `${Math.round(metrics.totalCashSales).toLocaleString()} ${activeCurSym}`;
    if (wtEl) wtEl.textContent = `${metrics.totalWeightKg.toFixed(1)} كغ`;
    if (tstEl) tstEl.textContent = String(Math.round(metrics.tastingCups));

    const brandSummaryEl = document.getElementById('execBrandSummaryBody');
    if (brandSummaryEl && Array.isArray(metrics.brandMetrics)) {
        brandSummaryEl.innerHTML = metrics.brandMetrics.length
            ? metrics.brandMetrics.map(b => `
                <tr>
                    <td class="fw-bold">${b.brand}</td>
                    <td>${Math.round(b.revenue).toLocaleString()}</td>
                    <td>${b.weightKg.toFixed(3)}</td>
                    <td>${Math.round(b.tastingUnits)}</td>
                    <td>${b.salesPerTastingKg.toLocaleString(undefined, { maximumFractionDigits: 1 })}</td>
                    <td>${b.weightKg > 0 ? b.tastingCupsPerKgSold.toFixed(1) : '-'}</td>
                </tr>
            `).join('')
            : '<tr><td colspan="6" class="text-center text-muted">لا توجد بيانات براندات ضمن الفترة.</td></tr>';
    }

    const listEl = document.getElementById('execInsightsList');
    if (listEl) {
        listEl.innerHTML = metrics.insights.map(item => `<li><strong>${item.title}:</strong> ${item.text}</li>`).join('');
    }

    const tbody = document.getElementById('execPointsPreviewBody');
    if (tbody) {
        if (!metrics.allPoints.length) {
            tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted">لا توجد نقاط ضمن الفترة المختارة.</td></tr>';
        } else {
            tbody.innerHTML = metrics.allPoints.map(pt => `
                <tr>
                    <td>${pt.market}</td>
                    <td>${pt.gov}</td>
                    <td>${pt.campaign}</td>
                    <td>${pt.coordinator}</td>
                    <td>${pt.weightKg.toFixed(1)}</td>
                    <td class="fw-bold">${Math.round(pt.sales).toLocaleString()}</td>
                </tr>
            `).join('');
        }
    }
    return metrics;
}

async function fetchExecReports(forceRemote = false) {
    const statusEl = document.getElementById('execStatusMsg');
    const todayIso = new Date().toISOString().slice(0, 10);
    const dailyInput = document.getElementById('execDailyDate');
    if (statusEl) statusEl.textContent = 'جارٍ تحميل البيانات...';

    let loaded = false;
    try {
        if (navigator.onLine && typeof apiGet === 'function') {
            const res = await apiGet('getExecutiveReportData', {
                periodType: execState.currentPeriod,
                startDate: dailyInput ? dailyInput.value : todayIso
            });
            if (res && res.status === 'success' && Array.isArray(res.reports)) {
                execState.cachedReports = res.reports;
                loaded = true;
            }
        }
    } catch (e) {
        console.warn('getExecutiveReportData fallback:', e);
    }

    if (!loaded || !execState.cachedReports.length) {
        try {
            if (typeof getDbData === 'function') {
                const db = await getDbData(forceRemote);
                if (db && Array.isArray(db.reports)) {
                    execState.cachedReports = db.reports;
                    loaded = true;
                }
            }
        } catch (e) {}
    }

    if (!loaded || !execState.cachedReports.length) {
        try {
            const u = getExecCurrentUser();
            if (navigator.onLine && typeof apiGet === 'function' && u) {
                const reps = await apiGet('getReports', {
                    userId: String(u.id || ''),
                    role: String(u.role || ''),
                    targetUserId: 'all'
                });
                if (Array.isArray(reps)) {
                    execState.cachedReports = reps;
                }
            }
        } catch (e) {}
    }

    populateExecFilters(execState.cachedReports);
    if (statusEl) statusEl.textContent = `تم تحميل ${execState.cachedReports.length} تقريراً.`;
}


function buildExecComparisonRangeFromUI() {
    const mode=document.getElementById('execCompareMode')?.value||'previous';
    if(mode==='previous') return null;
    const monthRange=(value)=>{
        const m=String(value||'').match(/^(\d{4})-(\d{2})$/);if(!m)throw new Error('حدد الشهرين المطلوب مقارنتهما.');
        const y=Number(m[1]),mm=Number(m[2]);if(mm<1||mm>12)throw new Error('قيمة الشهر غير صحيحة.');
        const last=new Date(y,mm,0).getDate();return {dateFrom:`${y}-${String(mm).padStart(2,'0')}-01`,dateTo:`${y}-${String(mm).padStart(2,'0')}-${String(last).padStart(2,'0')}`,label:`${m[2]}/${y}`};
    };
    let a,b;
    if(mode==='dates'){
        const da=document.getElementById('execCompareDateA')?.value||'',db=document.getElementById('execCompareDateB')?.value||'';
        if(!/^\d{4}-\d{2}-\d{2}$/.test(da)||!/^\d{4}-\d{2}-\d{2}$/.test(db))throw new Error('اختر التاريخين المطلوب مقارنتهما.');
        a={dateFrom:da,dateTo:da,label:formatArabicDateDisplay(da)};b={dateFrom:db,dateTo:db,label:formatArabicDateDisplay(db)};
    }else if(mode==='months'){
        a=monthRange(document.getElementById('execCompareMonthA')?.value);b=monthRange(document.getElementById('execCompareMonthB')?.value);
    }else if(mode==='years'){
        const ya=Number(document.getElementById('execCompareYearA')?.value),yb=Number(document.getElementById('execCompareYearB')?.value);
        if(!Number.isInteger(ya)||!Number.isInteger(yb)||ya<2000||yb>2100||ya>2100||yb<2000)throw new Error('أدخل سنتين صحيحتين بين 2000 و2100.');
        a={dateFrom:`${ya}-01-01`,dateTo:`${ya}-12-31`,label:String(ya)};b={dateFrom:`${yb}-01-01`,dateTo:`${yb}-12-31`,label:String(yb)};
    }
    if(!a||!b) return null;
    if(a.dateFrom===b.dateFrom&&a.dateTo===b.dateTo)throw new Error('اختر فترتين مختلفتين للمقارنة.');
    return {type:mode,periodA:a,periodB:b};
}

function initExecComparisonControls() {
    const today=new Date();
    const iso=(d)=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    const month=(d)=>iso(d).slice(0,7);
    const prevDay=new Date(today);prevDay.setDate(prevDay.getDate()-1);
    const prevMonth=new Date(today.getFullYear(),today.getMonth()-1,1);
    const ids={execCompareDateA:iso(today),execCompareDateB:iso(prevDay),execCompareMonthA:month(today),execCompareMonthB:month(prevMonth),execCompareYearA:String(today.getFullYear()),execCompareYearB:String(today.getFullYear()-1)};
    Object.entries(ids).forEach(([id,value])=>{const el=document.getElementById(id);if(el&&!el.value)el.value=value;});
    const mode=document.getElementById('execCompareMode');
    const update=()=>{
        const v=mode?.value||'previous';
        document.getElementById('execCompareDatesGroup')?.classList.toggle('d-none',v!=='dates');
        document.getElementById('execCompareMonthsGroup')?.classList.toggle('d-none',v!=='months');
        document.getElementById('execCompareYearsGroup')?.classList.toggle('d-none',v!=='years');
    };
    if(mode&&mode.dataset.bound!=='1'){mode.dataset.bound='1';mode.addEventListener('change',update);}
    update();
}

function bindExecDelegationOnce() {
    if (execState.delegationBound) return;
    execState.delegationBound = true;

    document.addEventListener('click', async (ev) => {
        const periodBtn = ev.target.closest('#view-exec-report .exec-period-btn');
        if (periodBtn) {
            ev.preventDefault();
            document.querySelectorAll('#view-exec-report .exec-period-btn').forEach(b => {
                b.classList.remove('btn-primary', 'active');
                b.classList.add('btn-outline-primary');
            });
            periodBtn.classList.remove('btn-outline-primary');
            periodBtn.classList.add('btn-primary', 'active');
            execState.currentPeriod = periodBtn.getAttribute('data-period') || 'daily';

            document.getElementById('execDailyDateGroup')?.classList.toggle('d-none', execState.currentPeriod !== 'daily');
            document.getElementById('execWeeklyStartGroup')?.classList.toggle('d-none', execState.currentPeriod !== 'weekly');
            document.getElementById('execMonthlyGroup')?.classList.toggle('d-none', execState.currentPeriod !== 'monthly');
            document.getElementById('execYearlyYearGroup')?.classList.toggle('d-none', execState.currentPeriod !== 'yearly');
            const yIn = document.getElementById('execYearlyYear');
            if (yIn && !yIn.value) yIn.value = String(new Date().getFullYear());
            document.querySelectorAll('.exec-design-card').forEach(card => {
                card.classList.toggle('is-active', card.getAttribute('data-period') === execState.currentPeriod);
            });
            applyExecPeriodDesignPreset_(execState.currentPeriod);
            return;
        }

        const previewBtn = ev.target.closest('#execPreviewBtn');
        if (previewBtn) {
            ev.preventDefault();
            await fetchExecReports(true);
            renderExecPreview();
            return;
        }

                        const slidesBtn = ev.target.closest('#execGenerateSlidesBtn');
        if (slidesBtn) {
            ev.preventDefault();
            const statusEl = document.getElementById('execStatusMsg');
            const exportingPptxNow = !!execState.exportPptxRequested;
            slidesBtn.disabled = true;
            const origSlidesHtml = slidesBtn.innerHTML;
            slidesBtn.innerHTML = exportingPptxNow ? '<i class="fa-solid fa-spinner fa-spin me-1"></i> جارٍ إنشاء الشرائح وتصدير PowerPoint...' : '<i class="fa-solid fa-spinner fa-spin me-1"></i> جارٍ إنشاء Google Slides...';
            try {
                if (!execState.cachedReports.length) await fetchExecReports(false);
                const metrics = renderExecPreview();
                const templateIdInput = (document.getElementById('execSlidesTemplateId')?.value || '').trim();
                const checkedSections = Array.from(document.querySelectorAll('.exec-slide-sec-cb:checked')).map(cb => cb.value);
                if (!checkedSections.length) {
                    throw new Error('لم تختر أي قسم للعرض. حدد قسمًا واحدًا على الأقل، أو استخدم زر تحديد الكل.');
                }

                // ترتيب ديناميكي: المولات أولاً ثم كل المحافظات الموجودة فعلياً في البيانات
                const defaultGovShapePairs = [
                    { nameShape: 9, countShape: 10 },
                    { nameShape: 12, countShape: 13 },
                    { nameShape: 15, countShape: 16 },
                    { nameShape: 18, countShape: 19 },
                    { nameShape: 21, countShape: 22 },
                    { nameShape: 24, countShape: 25 }
                ];
                const govOrder = [];
                govOrder.push({
                    label: 'المولات',
                    count: (metrics.mallPoints && metrics.mallPoints.length) || 0,
                    nameShape: 9,
                    countShape: 10
                });
                const usedGov = new Set(['المولات']);
                const counts = metrics.govCounts || {};
                Object.keys(counts).sort().forEach(function (gName) {
                    if (!gName || usedGov.has(gName)) return;
                    usedGov.add(gName);
                    const slot = defaultGovShapePairs[govOrder.length] || {};
                    govOrder.push({
                        label: gName,
                        count: counts[gName] || 0,
                        nameShape: slot.nameShape,
                        countShape: slot.countShape
                    });
                });
                // إن لم تُوجد محافظات في البيانات، أبقِ القائمة اللبنانية الافتراضية كشبكة فارغة
                if (govOrder.length === 1) {
                    ['بيروت', 'جبل لبنان', 'الشمال', 'الجنوب', 'البقاع', 'النبطية'].forEach(function (gName, i) {
                        const slot = defaultGovShapePairs[i + 1] || {};
                        govOrder.push({
                            label: gName,
                            count: 0,
                            nameShape: slot.nameShape,
                            countShape: slot.countShape
                        });
                    });
                }

                const revMap = metrics.campaignRevenue || {};
                const wtMap = metrics.campaignWeight || {};
                const mallsMap = metrics.campaignMallsRev || {};
                const fieldMap = metrics.campaignFieldRev || {};

                const __cSym = (typeof getAppCurrencySymbol === 'function')
                    ? getAppCurrencySymbol(execState.lastData || execState)
                    : '$';
                const cityKg = Number(wtMap['سيتي كافيه'] || 0);
                const hamwiKg = Number(wtMap['بن الحموي'] || 0);
                const totalCash = Math.round(metrics.totalCashSales || 0);
                const totalKgRounded = Math.round(metrics.totalWeightKg || 0);
                const mallsRevRounded = Math.round(metrics.mallsRevenue || 0);
                const indirectRevRounded = Math.round(metrics.nonMallsRevenue || 0);

                const s6Rows = metrics.mallPoints.slice(0, 6).map(pt => [
                    `${pt.weightKg.toFixed(1)} كغ`,
                    `${pt.market} (${pt.gov})`,
                    pt.campaign,
                    pt.coordinator,
                    `${Math.round(pt.sales).toLocaleString()} ${__cSym}`
                ]);

                const s7Rows = metrics.fieldPoints.slice(0, 7).map(pt => {
                    const pct = totalCash > 0 ? `${((pt.sales / totalCash) * 100).toFixed(1)}%` : '0.0%';
                    return [
                        `${pt.tastingQty} وحدة`,
                        pct,
                        `${pt.weightKg.toFixed(1)} كغ`,
                        `${pt.market} (${pt.gov})`,
                        pt.campaign,
                        pt.coordinator,
                        `${Math.round(pt.sales).toLocaleString()} ${__cSym}`
                    ];
                });

                const brandSummaryRows = (metrics.brandMetrics || []).map(b => [
                    b.brand,
                    `${Math.round(b.revenue).toLocaleString()} ${__cSym}`,
                    `${Number(b.weightKg || 0).toFixed(2)} كغ`,
                    `${Math.round(b.tastingUnits || 0).toLocaleString()}`,
                    b.salesPerTastingKg ? `${Math.round(b.salesPerTastingKg).toLocaleString()} ${__cSym}` : '-'
                ]);

                const slideData = {
                    currencySymbol: __cSym,
                    currency: __cSym,
                    periodType: execState.currentPeriod || 'daily',
                    kpiPoints: String(metrics.totalPoints || 0),
                    kpiCash: totalCash.toLocaleString() + ' ' + __cSym,
                    kpiWeight: totalKgRounded.toLocaleString(),
                    kpiTasting: String(Math.round(metrics.tastingCups || 0)),
                    mallsRevenue: mallsRevRounded.toLocaleString() + ' ' + __cSym,
                    fieldRevenue: indirectRevRounded.toLocaleString() + ' ' + __cSym,
                    geoSummary: govOrder.map(g => g.label + ': ' + g.count + ' نقطة').join('  |  '),
                    campaignBreakdown: Object.keys(revMap).slice(0, 8).map(k => k + ': ' + Math.round(revMap[k] || 0).toLocaleString() + ' ' + __cSym).join('\n'),
                    presentationTitle: `${metrics.period.reportTitle} (${metrics.period.shortDateLabel})`,
                    periodLabel: metrics.period.label,
                    s1Title: `${metrics.period.reportTitle} – لبنان`,
                    s1Subtitle: `${metrics.period.label}  |  الملخص التنفيذي والنتائج التفصيلية`,

                    s2Title: `المؤشرات الإجمالية (${metrics.period.shortDateLabel})`,
                    totalPoints: metrics.totalPoints,
                    totalSalesNum: totalCash.toLocaleString(),
                    totalWeightNum: totalKgRounded.toLocaleString(),
                    tastingCupsNum: Math.round(metrics.tastingCups || 0).toLocaleString(),
                    tastingExtra1: `سيتي كافيه : ${Number(metrics.tastingWeightKg || 0).toFixed(1)} كغ`,
                    tastingExtra2: `ظروف/تذوق : ${Math.round(metrics.tastingSachets || 0)} ظرف`,

                    s3TotalText: `الإجمالي : ${metrics.totalPoints} نقطة`,
                    s3GovItems: govOrder.map(g => ({
                        nameShape: g.nameShape,
                        countShape: g.countShape,
                        name: g.label,
                        count: g.count
                    })),

                    s4TotalText: `الإجمالي: ${totalCash.toLocaleString()} ${__cSym}`,
                    mallsSalesText: `${mallsRevRounded.toLocaleString()} ${__cSym}`,
                    indirectSalesText: `${indirectRevRounded.toLocaleString()} ${__cSym}`,
                    s4CampaignAmounts: [
                        [14, `${Math.round(mallsMap['بن الحموي'] || 0).toLocaleString()} ${__cSym}`],
                        [16, `${Math.round(mallsMap['سيتي كافيه'] || 0).toLocaleString()} ${__cSym}`],
                        [18, `${Math.round(mallsMap['قهوة عربية'] || 0).toLocaleString()} ${__cSym}`],
                        [20, `${Math.round(mallsMap['أونو'] || 0).toLocaleString()} ${__cSym}`],
                        [22, `${Math.round(fieldMap['سيتي كافيه'] || 0).toLocaleString()} ${__cSym}`],
                        [23, `${Math.round(fieldMap['قهوة عربية'] || 0).toLocaleString()} ${__cSym}`],
                        [24, `${Math.round(fieldMap['أونو'] || 0).toLocaleString()} ${__cSym}`]
                    ],

                    s5TotalWeightText: `إجمالي الوزن : ${totalKgRounded.toLocaleString()} كغ`,
                    s5WeightHeading: `محصلة البيع )كغ( (${totalKgRounded.toLocaleString()} كغ)`,
                    s5WeightItems: [
                        [13, `${Math.round(wtMap['بن الحموي'] || 0)} كغ`],
                        [15, `${Math.round(wtMap['سيتي كافيه'] || 0)} كغ`],
                        [17, `${Math.round(wtMap['قهوة عربية'] || 0)} كغ`],
                        [19, `${Math.round(wtMap['أونو'] || 0)} كغ`],
                        [21, `${Math.round(metrics.tastingCups || 0).toLocaleString()} كاسة`],
                        [23, `${Number(metrics.tastingWeightKg || 0).toFixed(1)} كغ`],
                        [25, `${Math.round(metrics.tastingSachets || 0)} ظرف`]
                    ],

                    s6CountText: `${metrics.mallPoints.length} نقاط ترويج`,
                    s6TableRows: s6Rows,

                    s7CountText: `${metrics.fieldPoints.length} نقاط ترويج`,
                    s7TableRows: s7Rows,

                    s8CityRatio: cityKg > 0 ? (cityKg / Math.max(1, Number(metrics.tastingWeightKg || 1))).toFixed(1) : '-',
                    s8HamwiRatio: hamwiKg > 0 ? (hamwiKg / Math.max(1, Number(metrics.tastingWeightKg || 1))).toFixed(1) : '-',
                    s8CityCupsPerKg: cityKg > 0 ? Math.round((metrics.tastingCups || 0) / cityKg) : '-',
                    s8HamwiCupsPerKg: hamwiKg > 0 ? Math.round((metrics.tastingCups || 0) / hamwiKg) : '-',

                    summary1: (metrics.insights[0] && `${metrics.insights[0].title}: ${metrics.insights[0].text}`) || '',
                    summary2: (metrics.insights[1] && `${metrics.insights[1].title}: ${metrics.insights[1].text}`) || '',
                    summary3: (metrics.insights[2] && `${metrics.insights[2].title}: ${metrics.insights[2].text}`) || '',
                    summary4: (metrics.insights[3] && `${metrics.insights[3].title}: ${metrics.insights[3].text}`) || '',

                    brandSummaryTitle: `ملخص الحملات والبراندات (${metrics.period.shortDateLabel}) — محصلة الآيس كوفي: ${Math.round(revMap['آيس كوفي'] || 0).toLocaleString()} ${__cSym}`,
                    brandSummaryRows: brandSummaryRows,
                    dateFrom: metrics.period.start,
                    dateTo: metrics.period.end,
                    country: 'Lebanon',
                    currency: __cSym,
                    mallsRevenueValue: Number(metrics.mallsRevenue || 0),
                    fieldRevenueValue: Number(metrics.nonMallsRevenue || 0),
                    tastingSachets: Number(metrics.tastingSachets || 0),
                    geoRows: Object.keys(metrics.govCounts || {}).map(name => ({ label: name, value: Number(metrics.govCounts[name] || 0) })).sort((a,b) => b.value - a.value),
                    revenueRows: [
                        { label: 'المولات', value: Number(metrics.mallsRevenue || 0) },
                        { label: 'الترويج والبيع غير المباشر', value: Number(metrics.nonMallsRevenue || 0) }
                    ],
                    weightRows: (metrics.brandMetrics || []).map(b => [b.brand, `${Number(b.weightKg || 0).toFixed(2)} كغ`, Math.round(b.tastingUnits || 0).toLocaleString(), `${Math.round(b.revenue || 0).toLocaleString()} ${__cSym}`]),
                    mallPointRows: (metrics.mallPoints || []).slice(0, 150).map(pt => [
                        `${Number(pt.weightKg || 0).toFixed(1)} كغ`, `${pt.market} (${pt.gov})`, pt.campaign, pt.coordinator,
                        `${Math.round(pt.sales || 0).toLocaleString()} ${__cSym}`
                    ]),
                    fieldPointRows: (metrics.fieldPoints || []).slice(0, 150).map(pt => [
                        `${Math.round(pt.tastingQty || 0)} وحدة`,
                        `${totalCash > 0 ? ((pt.sales / totalCash) * 100).toFixed(1) : '0.0'}%`,
                        `${Number(pt.weightKg || 0).toFixed(1)} كغ`, `${pt.market} (${pt.gov})`, pt.campaign, pt.coordinator,
                        `${Math.round(pt.sales || 0).toLocaleString()} ${__cSym}`
                    ]),
                    brandRows: brandSummaryRows.slice(0, 80),
                    campaignRows: Object.keys(revMap).slice(0, 80).map(name => [
                        name,
                        `${Math.round(revMap[name] || 0).toLocaleString()} ${__cSym}`,
                        `${Number(wtMap[name] || 0).toFixed(2)} كغ`,
                        `${Math.round(mallsMap[name] || 0).toLocaleString()} ${__cSym}`,
                        `${Math.round(fieldMap[name] || 0).toLocaleString()} ${__cSym}`
                    ]).sort((a,b) => Number(String(b[1]).replace(/[^0-9.-]/g,'')) - Number(String(a[1]).replace(/[^0-9.-]/g,''))),
                    insights: metrics.insights || [],
                    qualityWarnings: ((metrics.mallPoints || []).length > 150 || (metrics.fieldPoints || []).length > 150) ? ['تم إظهار أول 150 نقطة من كل فئة لتجنب تضخم طلب التصدير؛ يمكن تخصيص تقرير تفصيلي موسع عند الحاجة.'] : [],
                    yearlyNarrative: metrics.period.periodType === 'yearly' ? `الملخص السنوي لعام ${metrics.period.start.slice(0,4)}؛ إجمالي النقاط ${metrics.totalPoints}، والمبيعات النقدية ${totalCash.toLocaleString()} ${__cSym}.` : ''
                };

                if (typeof apiPost !== 'function') {
                    throw new Error('دالة apiPost غير متوفرة في الواجهة.');
                }

                const slidesMode = document.getElementById('execSlidesMode')?.value || 'adaptive';
                const activePeriodNow = (execState.currentPeriod || (typeof window.getExecSelectedPeriod === 'function' ? window.getExecSelectedPeriod() : 'daily'));
                const design = {
                    periodType: activePeriodNow,
                    templateStyle: `${activePeriodNow}-${document.getElementById('execSlidesLayout')?.value || 'executive'}`,
                    layout: document.getElementById('execSlidesLayout')?.value || 'executive',
                    theme: document.getElementById('execSlidesTheme')?.value || 'hamwi',
                    density: document.getElementById('execSlidesDensity')?.value || 'balanced',
                    chartStyle: document.getElementById('execSlidesLayout')?.value === 'analytics' ? 'bold' : 'clean',
                    includeCharts: !!document.getElementById('execSlidesIncludeCharts')?.checked,
                    title: (document.getElementById('execSlidesTitle')?.value || '').trim(),
                    primaryColor: document.getElementById('execSlidesPrimaryColor')?.value || '#681F2B',
                    accentColor: document.getElementById('execSlidesAccentColor')?.value || '#C6A15B',
                    backgroundColor: document.getElementById('execSlidesBackgroundColor')?.value || '#F6F2ED',
                    includeMarketingData: !!document.getElementById('execSlidesIncludeMarketing')?.checked,
                    sections: checkedSections
                };
                const comparisonRange = buildExecComparisonRangeFromUI();
                const exportPptx = !!execState.exportPptxRequested;
                const res = await apiPost('generateExecutiveGoogleSlides', {
                    mode: slidesMode,
                    exportPptx: exportPptx,
                    comparisonRange: comparisonRange,
                    periodType: (execState.currentPeriod || (typeof window.getExecSelectedPeriod === 'function' ? window.getExecSelectedPeriod() : 'daily')),
                    dateFrom: metrics.period.start,
                    dateTo: metrics.period.end,
                    campaignFilter: collectExecOptions().campaignFilter,
                    govFilter: collectExecOptions().govFilter,
                    approvalFilter: collectExecOptions().approvalFilter,
                    templateId: templateIdInput || undefined,
                    targetFolderId: ((document.getElementById('execSlidesFolderId') && document.getElementById('execSlidesFolderId').value) || '1Q1jEg74IPyMSOSI9fsmGyr80nMqTZgLd'),
                    sections: checkedSections,
                    design: design,
                    slideData: slideData
                });

                const slidesUrl = (res && (res.presentationUrl || res.url)) || '';
                if (!res || res.status !== 'success' || !slidesUrl) {
                    throw new Error((res && res.message) || 'تعذر إنشاء ملف Google Slides.');
                }

                if (exportPptx && res.downloadUrl) {
                    if (statusEl) statusEl.innerHTML = `تم إنشاء العرض التكيفي (${res.slideCount || '—'} شريحة) وتصديره إلى PowerPoint: <a href="${slidesUrl}" target="_blank" rel="noopener">Google Slides</a> · <a href="${res.downloadUrl}" target="_blank" rel="noopener">تحميل PPTX</a>`;
                    window.open(res.downloadUrl, '_blank', 'noopener');
                } else {
                    if (statusEl) statusEl.innerHTML = `تم إنشاء Google Slides التكيفي (${res.slideCount || '—'} شريحة · ${res.theme || res.periodType || ''}): <a href="${slidesUrl}" target="_blank" rel="noopener">${res.title || 'فتح العرض'}</a>`;
                    window.open(slidesUrl, '_blank', 'noopener');
                }
            } catch (err) {
                console.error(err);
                if (statusEl) statusEl.textContent = err.message || 'حدث خطأ أثناء إنشاء Google Slides.';
                alert(err.message || 'حدث خطأ أثناء إنشاء ملف Google Slides.');
            } finally {
                execState.exportPptxRequested = false;
                slidesBtn.disabled = false;
                slidesBtn.innerHTML = origSlidesHtml;
            }
            return;
        }

        const genBtn = ev.target.closest('#execGeneratePptxBtn');
        if (genBtn) {
            ev.preventDefault();
            const slidesBtn=document.getElementById('execGenerateSlidesBtn');
            if(!slidesBtn){alert('زر إنشاء Google Slides غير موجود.');return;}
            if(slidesBtn.disabled)return;
            execState.exportPptxRequested=true;
            slidesBtn.click();
        }
    });

    document.addEventListener('change', (ev) => {
        if (!ev.target.closest('#view-exec-report')) return;
        if (ev.target.matches('#execDailyDate, #execWeeklyStart, #execMonthlyInput, #execCampaignFilter, #execGovFilter, #execApprovalFilter, #execCompareMode, #execCompareDateA, #execCompareDateB, #execCompareMonthA, #execCompareMonthB, #execCompareYearA, #execCompareYearB')) {
            renderExecPreview();
        }
    });

    window.addEventListener('spaViewRevisited', async (event) => {
        if (event.detail && event.detail.route === 'exec-report') {
            initExecComparisonControls();
            if (event.detail.allowRefresh !== false) {
                await fetchExecReports(true);
                renderExecPreview();
            }
        }
    });

    window.addEventListener('appDataRefreshed', async () => {
        if (window.location.hash.includes('exec-report')) {
            await fetchExecReports(true);
            renderExecPreview();
        }
    });
}

async function handleExecReportPage() {
    const currentUser = getExecCurrentUser();
    if (!currentUser) {
        if (typeof navigateTo === 'function') navigateTo('login');
        return;
    }
    const role = String(currentUser.role || '').trim().toLowerCase();
    if (role !== 'admin' && role !== 'manager') {
        if (typeof navigateTo === 'function') navigateHome();
        return;
    }

    const todayIso = new Date().toISOString().slice(0, 10);
    const monthIso = todayIso.slice(0, 7);
    const dailyInput = document.getElementById('execDailyDate');
    const weeklyInput = document.getElementById('execWeeklyStart');
    const monthlyInput = document.getElementById('execMonthlyInput');
    if (dailyInput && !dailyInput.value) dailyInput.value = todayIso;
    if (weeklyInput && !weeklyInput.value) weeklyInput.value = todayIso;
    if (monthlyInput && !monthlyInput.value) monthlyInput.value = monthIso;

    bindExecDelegationOnce();
    initExecComparisonControls();
    await fetchExecReports(false);
    renderExecPreview();
}

if (typeof registerView === 'function') {
    registerView('exec-report', handleExecReportPage);
}


window.addEventListener('hamwiCurrencyChanged', function(ev) {
  try {
    if (typeof applyCurrencyToDom === 'function') applyCurrencyToDom(ev && ev.detail && ev.detail.symbol);
    if (typeof execState !== 'undefined' && execState && execState.lastData) {
      if (typeof renderExecutiveDashboard === 'function') renderExecutiveDashboard();
    }
  } catch (e) {}
});
window.addEventListener('spaViewRevisited', function(ev) {
  if (ev && ev.detail && ev.detail.route === 'exec-report' && ev.detail.allowRefresh !== false && typeof refreshCurrencyFromReportSettings === 'function') {
    refreshCurrencyFromReportSettings();
  }
});



function updateExecSlideSectionSelection_() {
  const boxes = Array.from(document.querySelectorAll('.exec-slide-sec-cb'));
  const selected = boxes.filter(x => x.checked).length;
  const modeSelect = document.getElementById('execSlidesMode');
  const isTemplate = !!(modeSelect && modeSelect.value === 'template');
  const allSelected = boxes.length > 0 && selected === boxes.length;
  const count = document.getElementById('execSlideSectionCount');
  if (count) count.textContent = selected + ' من ' + boxes.length + ' أقسام محددة';

  // The fixed Google Slides template is intentionally all-or-nothing.
  // Disable selection controls there so the UI never promises filtering the template.
  boxes.forEach(box => {
    box.disabled = isTemplate;
    const label = box.closest('.form-check');
    if (label) label.classList.toggle('is-disabled', isTemplate);
  });
  ['execSlideSectionsSelectAll', 'execSlideSectionsClearAll'].forEach(id => {
    const button = document.getElementById(id);
    if (button) button.disabled = isTemplate;
  });
  document.querySelectorAll('.exec-layout-card').forEach(card => { card.disabled = isTemplate; });
  ['execSlidesTheme','execSlidesDensity','execSlidesPrimaryColor','execSlidesAccentColor','execSlidesBackgroundColor','execSlidesIncludeMarketing','execSlidesIncludeCharts'].forEach(id => {
    const control = document.getElementById(id);
    if (control) control.disabled = isTemplate;
  });

  const hint = document.getElementById('execSlideSectionsHint');
  if (hint) {
    hint.textContent = isTemplate
      ? 'وضع القالب الثابت يستخدم تصميم الشرائح وترتيبها الأصلي ولا يدعم إخفاء الأقسام أو تغيير التخطيط. ارجع إلى Adaptive للتحكم بالأقسام والألوان والرسوم، أو استخدم القالب عندما تكون جميع الأقسام محددة.'
      : 'يمكنك إلغاء أي قسم؛ سيُحذف محتواه بالكامل من العرض، بما في ذلك العنوان والجداول والرسوم والتنبيهات والنصوص التابعة له. تُضاف صفحات جديدة تلقائيًا عند زيادة البيانات.';
    hint.classList.toggle('text-warning', isTemplate && !allSelected);
  }

  const canGenerate = selected > 0 && (!isTemplate || allSelected);
  const generate = document.getElementById('execGenerateSlidesBtn');
  const generatePptx = document.getElementById('execGeneratePptxBtn');
  [generate, generatePptx].forEach(button => {
    if (!button) return;
    button.dataset.sectionsReady = canGenerate ? '1' : '0';
    button.disabled = !canGenerate;
    button.title = !selected
      ? 'حدد قسمًا واحدًا على الأقل لإنشاء العرض'
      : (isTemplate && !allSelected ? 'القالب الثابت لا يدعم إخفاء الأقسام؛ اختر Adaptive أو حدّد جميع الأقسام' : '');
  });
}

/* —— دعم سنوي + تصميمات Google Slides حسب الفترة —— */
(function enhanceExecReportPeriods() {
  function setPeriodUI(period) {
    const map = {
      daily: ['execDailyDateGroup'],
      weekly: ['execWeeklyStartGroup','execWeeklyGroup'],
      monthly: ['execMonthlyGroup','execMonthlyMonthGroup'],
      yearly: ['execYearlyYearGroup']
    };
    ['execDailyDateGroup','execWeeklyStartGroup','execMonthlyMonthGroup','execYearlyYearGroup'].forEach(id => {
      const el = document.getElementById(id);
      if (!el) return;
      el.classList.toggle('d-none', !(map[period] || []).includes(id));
    });
    document.querySelectorAll('.exec-period-btn').forEach(btn => {
      const on = btn.getAttribute('data-period') === period;
      btn.classList.toggle('active', on);
      btn.classList.toggle('btn-primary', on);
      btn.classList.toggle('btn-outline-primary', !on);
    });
    document.querySelectorAll('.exec-design-card').forEach(card => {
      card.classList.toggle('is-active', card.getAttribute('data-period') === period);
    });
    const yIn = document.getElementById('execYearlyYear');
    if (yIn && !yIn.value) yIn.value = String(new Date().getFullYear());
  }

  document.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.exec-period-btn, .exec-design-card');
    if (!btn) return;
    const view = document.getElementById('view-exec-report');
    if (!view || view.classList.contains('d-none')) return;
    const period = btn.getAttribute('data-period');
    if (!period) return;
    setPeriodUI(period);
    try {
      window.__execSelectedPeriod = period;
      window.dispatchEvent(new CustomEvent('execPeriodChanged', { detail: { period } }));
    } catch (e) {}
  });

  document.addEventListener('click', (ev) => {
    const card=ev.target.closest('.exec-layout-card');
    if(!card)return;
    const view=document.getElementById('view-exec-report');
    if(!view||view.classList.contains('d-none'))return;
    const layout=card.getAttribute('data-layout')||'executive';
    document.querySelectorAll('.exec-layout-card').forEach(x=>{const active=x===card;x.classList.toggle('is-active',active);x.setAttribute('aria-pressed',active?'true':'false');});
    const hidden=document.getElementById('execSlidesLayout');if(hidden)hidden.value=layout;
    const presets={
      executive:{theme:'hamwi',density:'balanced',colors:['#681F2B','#C6A15B','#F6F2ED']},
      analytics:{theme:'navy',density:'compact',colors:['#102F4A','#35B8A5','#F1F5F8']},
      editorial:{theme:'minimal',density:'spacious',colors:['#263445','#B68B4A','#F5F6F7']},
      modern:{theme:'emerald',density:'balanced',colors:['#064E3B','#E0A52E','#F2F7F3']}
    };
    const p=presets[layout]||presets.executive;
    const theme=document.getElementById('execSlidesTheme');if(theme)theme.value=p.theme;
    const density=document.getElementById('execSlidesDensity');if(density)density.value=p.density;
    ['execSlidesPrimaryColor','execSlidesAccentColor','execSlidesBackgroundColor'].forEach((id,i)=>{const input=document.getElementById(id);if(input)input.value=p.colors[i];});
    const charts=document.getElementById('execSlidesIncludeCharts');if(charts)charts.checked=true;
  });

  // Section controls: all/none are explicit; an empty selection is never treated as default-all.
  document.addEventListener('click', (ev) => {
    const selectAll = ev.target.closest('#execSlideSectionsSelectAll');
    const clearAll = ev.target.closest('#execSlideSectionsClearAll');
    if (selectAll || clearAll) {
      ev.preventDefault();
      document.querySelectorAll('.exec-slide-sec-cb').forEach(cb => { cb.checked = !!selectAll; });
      updateExecSlideSectionSelection_();
    }
  });

  // وضع إنشاء الشرائح يُقرأ مباشرة من إعدادات الصفحة؛ لا نفرض وضعًا آخر عبر مستمع خفي.
  document.addEventListener('change', (ev) => {
    if (ev.target && ev.target.matches('.exec-slide-sec-cb')) updateExecSlideSectionSelection_();
    if (ev.target && ev.target.id === 'execSlidesMode') {
      const isTemplate = ev.target.value === 'template';
      const templateInput = document.getElementById('execSlidesTemplateId');
      if (templateInput) templateInput.disabled = !isTemplate;
      updateExecSlideSectionSelection_();
    }
    if (ev.target && ev.target.id === 'execSlidesTheme') {
      const palettes = {
        hamwi: ['#681F2B','#C6A15B','#F6F2ED'],
        navy: ['#102F4A','#35B8A5','#F1F5F8'],
        emerald: ['#064E3B','#E0A52E','#F2F7F3'],
        minimal: ['#263445','#B68B4A','#F5F6F7']
      };
      const p = palettes[ev.target.value] || palettes.hamwi;
      ['execSlidesPrimaryColor','execSlidesAccentColor','execSlidesBackgroundColor'].forEach((id, i) => {
        const input = document.getElementById(id);
        if (input) input.value = p[i];
      });
    }
  });

  window.getExecSelectedPeriod = function () {
    return window.__execSelectedPeriod ||
      (document.querySelector('.exec-period-btn.active')?.getAttribute('data-period')) ||
      'daily';
  };

  // تهيئة عند فتح الصفحة
  window.addEventListener('spaViewRevisited', (e) => {
    if (e?.detail?.route === 'exec-report') {
      setPeriodUI(window.getExecSelectedPeriod());
      if(typeof initExecComparisonControls==='function') initExecComparisonControls();
      updateExecSlideSectionSelection_();
      const modeSelect = document.getElementById('execSlidesMode');
      const templateInput = document.getElementById('execSlidesTemplateId');
      if (modeSelect && templateInput) templateInput.disabled = modeSelect.value !== 'template';
      updateExecSlideSectionSelection_();
    }
  });
})();


function applyExecPeriodDesignPreset_(period) {
    const p = String(period || 'daily').toLowerCase();
    const presets = {
        daily:   { layout: 'executive', theme: 'hamwi',   density: 'balanced', colors: ['#681F2B', '#C6A15B', '#F6F2ED'], styleLabel: 'التنفيذي الفاخر (يومي)' },
        weekly:  { layout: 'analytics', theme: 'navy',    density: 'compact',  colors: ['#102F4A', '#35B8A5', '#F1F5F8'], styleLabel: 'التحليلي المتقدم (أسبوعي)' },
        monthly: { layout: 'editorial', theme: 'minimal', density: 'spacious', colors: ['#263445', '#B68B4A', '#F5F6F7'], styleLabel: 'التحريري الراقي (شهري)' },
        yearly:  { layout: 'modern',    theme: 'emerald', density: 'balanced', colors: ['#064E3B', '#E0A52E', '#F2F7F3'], styleLabel: 'السنوي الاستراتيجي (سنوي)' }
    };
    const cfg = presets[p] || presets.daily;
    const layoutEl = document.getElementById('execSlidesLayout');
    if (layoutEl) layoutEl.value = cfg.layout;
    document.querySelectorAll('.exec-layout-card').forEach(card => {
        const active = card.getAttribute('data-layout') === cfg.layout;
        card.classList.toggle('is-active', active);
        card.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    const themeEl = document.getElementById('execSlidesTheme');
    if (themeEl) themeEl.value = cfg.theme;
    const densityEl = document.getElementById('execSlidesDensity');
    if (densityEl) densityEl.value = cfg.density;
    ['execSlidesPrimaryColor', 'execSlidesAccentColor', 'execSlidesBackgroundColor'].forEach((id, idx) => {
        const inp = document.getElementById(id);
        if (inp) inp.value = cfg.colors[idx];
    });
    const badge = document.getElementById('execActiveDesignBadge');
    if (badge) badge.textContent = cfg.styleLabel;
    try {
        if (typeof renderExecPreview === 'function') renderExecPreview();
    } catch (e) {}
}
