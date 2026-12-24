const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const root = path.join(__dirname, '..');
const code = fs.readFileSync(path.join(root, 'Code.gs'), 'utf8');

function buildAdsSummarySandbox(adCampaigns, adRows) {
  const start = code.indexOf('function marketingSummarizeAds_(from,to,emp,filters) {');
  const end = code.indexOf('\nfunction marketingCountUnverifiedProductPrices_()', start);
  assert.ok(start >= 0 && end > start, 'Advertising summarizer should exist');
  const data = { AdsCampaigns: adCampaigns || [], Ads: adRows || [] };
  const sandbox = {
    HAMWI_AD_CAMPAIGNS_SHEET_: 'AdsCampaigns',
    HAMWI_ADS_SHEET_: 'Ads',
    aSheet: { getSheetByName(name) { return name; } },
    marketingReadObjects_(name) { return data[name] || []; },
    marketingUserAllowedIds_() { return null; },
    marketingDateKey_(value) { return String(value || '').slice(0, 10); },
    marketingBetween_(value, from, to) { return !!value && value >= from && value <= to; },
    marketingCurrencyIsUsd_(value) { return ['USD', 'US$', '$', 'دولار أمريكي', 'الدولار الأمريكي', 'دولار'].includes(String(value || '').trim().toUpperCase()); }
  };
  vm.createContext(sandbox);
  vm.runInContext(code.slice(start, end), sandbox, { timeout: 5000 });
  return sandbox;
}

test('ads summary reads requestDate, quantity and totalCost from the actual Ads sheet schema', () => {
  const sandbox = buildAdsSummarySandbox(
    [{ campaignId: 'CMP-1', name: 'حملة الشتاء', budgetUSD: 500, startDate: '2026-12-01', endDate: '2026-12-31', status: 'active', createdById: '1' }],
    [
      { adId: 'AD-1', requestDate: '2026-12-05', campaignId: 'CMP-1', quantity: 4, totalCost: 125.5, currency: 'دولار أمريكي', projectDesc: 'لوحة خارجية', adType: 'بن الحموي', governorate: 'بيروت', reach: '700', impressions: '1200', engagement: '', clicks: '18', status: 'active' },
      { adId: 'AD-2', requestDate: '2026-12-04', campaignId: '', quantity: 2, totalCost: 60, currency: '', projectDesc: 'واجهة', adType: 'سيتي كافيه', governorate: 'جبل لبنان', reach: '', impressions: '', engagement: '', clicks: '', status: 'active' }
    ]
  );
  const result = sandbox.marketingSummarizeAds_('2026-12-01', '2026-12-07', { id: '1', systemRole: 'admin' }, {});
  assert.equal(result.adCount, 6);
  assert.equal(result.adRecords, 2);
  assert.equal(result.campaignCount, 1);
  assert.equal(result.spendUSD, 125.5, 'non-USD historical spend must not be included');
  assert.equal(result.unverifiedCurrencyRows, 1);
  assert.equal(result.unlinkedCampaignAds, 1);
  assert.equal(result.rows[0].adDate, '2026-12-05');
  assert.equal(result.rows[0].campaignName, 'حملة الشتاء');
  assert.equal(result.metricAvailability.reach, true);
  assert.equal(result.metricAvailability.engagement, false);
  assert.equal(result.byType[0].name, 'لوحة خارجية');
  assert.equal(result.byProduct[0].name, 'بن الحموي');
  assert.equal(result.byCampaign[0].budgetUSD, 500);
  assert.equal(result.byCampaign[0].spendUSD, 125.5);
  assert.equal(result.byCampaign[0].adCount, 4);
});

test('campaign and governorate filters are applied to ad records', () => {
  const sandbox = buildAdsSummarySandbox(
    [{ campaignId: 'CMP-1', name: 'حملة الشتاء', status: 'active', createdById: '1' }],
    [
      { requestDate: '2026-12-05', campaignId: 'CMP-1', quantity: 3, totalCost: 30, currency: 'USD', governorate: 'بيروت', projectDesc: 'لوحة', adType: 'بن الحموي', status: 'active' },
      { requestDate: '2026-12-05', campaignId: 'CMP-1', quantity: 5, totalCost: 50, currency: 'USD', governorate: 'الشمال', projectDesc: 'واجهة', adType: 'سيتي كافيه', status: 'active' }
    ]
  );
  const result = sandbox.marketingSummarizeAds_('2026-12-01', '2026-12-07', { id: '1', systemRole: 'admin' }, { campaignFilter: 'حملة الشتاء', govFilter: 'بيروت' });
  assert.equal(result.adCount, 3);
  assert.equal(result.spendUSD, 30);
  assert.equal(result.adRecords, 1);
});

test('Google Slides generator defaults to adaptive mode and returns a defined title', () => {
  const start = code.indexOf('function generateExecutiveGoogleSlides_(payload, emp) {');
  const end = code.indexOf('\nfunction getExecutiveReportData(', start);
  assert.ok(start >= 0 && end > start, 'Google Slides server action should exist');
  const sandbox = {
    PropertiesService: { getScriptProperties() { return { getProperty() { return ''; }, setProperty() {} }; } },
    getReportSettingsCurrency_() { return 'USD'; },
    execCollectSiteOperationalReadings_() { return { attendanceCount: 0, movementCount: 0 }; },
    buildAdaptiveExecutiveSlides_() { return { presentationId: 'new-slide-id', slideCount: 6, theme: 'HAMWI', folderWarning: '' }; },
    getMarketingReportData_() { throw new Error('Should not load marketing data when disabled'); }
  };
  vm.createContext(sandbox);
  vm.runInContext(code.slice(start, end), sandbox, { timeout: 5000 });
  const result = sandbox.generateExecutiveGoogleSlides_({ slideData: { presentationTitle: 'تقرير اختبار', currency: 'USD' }, design: { includeMarketingData: false } }, { systemRole: 'admin' });
  assert.equal(result.status, 'success');
  assert.equal(result.mode, 'adaptive');
  assert.equal(result.title, 'تقرير اختبار');
  assert.match(result.presentationUrl, /new-slide-id/);
  assert.throws(() => sandbox.generateExecutiveGoogleSlides_({ role: 'admin', slideData: {} }, null), /admin و manager/);
});

test('campaign objective and USD budget are integrated into the ad execution request (no standalone campaign manager)', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'page-ads.js'), 'utf8');
  assert.doesNotMatch(html, /id="adsCampaignForm"/);
  assert.doesNotMatch(html, /id="adsCampaignId"/);
  assert.match(html, /id="adsCampaignName"[^>]*required/);
  assert.match(html, /id="adsCampaignObjective"[^>]*required/);
  assert.match(html, /id="adsCampaignBudget"[^>]*required/);
  assert.doesNotMatch(html, /id="adsReach"|مؤشرات الإعلان/);
  assert.match(js, /campaignObjective: val\('adsCampaignObjective'\)/);
  assert.match(js, /campaignBudgetUSD: num\('adsCampaignBudget'\)/);
  assert.doesNotMatch(js, /optionalMetric|adsReach|adsImpressions|adsEngagement|adsClicks/);
});

test('fixed template rejects partial section selections instead of silently showing unchecked sections', () => {
  const start = code.indexOf('function generateExecutiveGoogleSlides_(payload, emp) {');
  const end = code.indexOf('\nfunction getExecutiveReportData(', start);
  const sandbox = {
    PropertiesService: { getScriptProperties() { return { getProperty() { return ''; }, setProperty() {} }; } },
    getReportSettingsCurrency_() { return 'USD'; }
  };
  vm.createContext(sandbox);
  vm.runInContext(code.slice(start, end), sandbox, { timeout: 5000 });
  assert.throws(
    () => sandbox.generateExecutiveGoogleSlides_({
      mode: 'template',
      sections: ['summary', 'revenue'],
      design: { sections: ['summary', 'revenue'] },
      slideData: { presentationTitle: 'اختبار القالب' }
    }, { systemRole: 'admin' }),
    /القالب الثابت لا يدعم إخفاء الأقسام/
  );
});
