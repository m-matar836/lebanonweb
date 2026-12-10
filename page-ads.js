// HAMWI Ads Request Form (COM-TM-AD-F0201)
(function () {
    'use strict';
    const $id = (id) => document.getElementById(id);
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const val = (id) => String($id(id)?.value || '').trim();
    const num = (id) => Math.max(0, Number(val(id)) || 0);
    const optionalMetric = (id) => val(id) === '' ? '' : Math.max(0, Math.floor(Number(val(id)) || 0));
    const todayIso = () => new Date().toISOString().slice(0, 10);
    const msg = (id, text, error = false) => {
        const el = $id(id);
        if (!el) return;
        el.textContent = text;
        el.className = 'small mt-2 ' + (error ? 'text-danger' : 'text-success');
    };

    let current = {
        ads: [],
        campaigns: [],
        country: 'سوريا',
        locations: [],
        lookups: {
            projectDescriptions: [],
            adTypes: [],
            placements: [],
            statusTypes: [],
            paymentMethods: []
        }
    };

    function fillSelect(el, items, placeholder, keepValue = true) {
        if (!el) return;
        const prev = keepValue ? el.value : '';
        const list = Array.from(new Set((Array.isArray(items) ? items : []).map(x => String(x || '').trim()).filter(Boolean)));
        el.innerHTML = (placeholder ? `<option value="">${esc(placeholder)}</option>` : '') +
            list.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
        if (prev && list.includes(prev)) el.value = prev;
    }

    function populateLocationsCascading() {
        const govEl = $id('adsGovernorate');
        const regEl = $id('adsRegion');
        const cenEl = $id('adsCenterName');
        const locs = Array.isArray(current.locations) ? current.locations : [];

        const govs = locs.map(l => l.gov).filter(Boolean);
        fillSelect(govEl, govs, 'اختر المحافظة...', true);

        const updateRegions = () => {
            const selGov = val('adsGovernorate');
            const filteredByGov = selGov ? locs.filter(l => l.gov === selGov) : locs;
            fillSelect(regEl, filteredByGov.map(l => l.region).filter(Boolean), 'اختر المنطقة...', true);
            updateCenters();
        };

        const updateCenters = () => {
            const selGov = val('adsGovernorate');
            const selReg = val('adsRegion');
            let filtered = locs;
            if (selGov) filtered = filtered.filter(l => l.gov === selGov);
            if (selReg) filtered = filtered.filter(l => l.region === selReg);
            fillSelect(cenEl, filtered.map(l => l.market).filter(Boolean), 'اختر اسم المركز...', true);
        };

        if (govEl && govEl.dataset.locBound !== '1') {
            govEl.dataset.locBound = '1';
            govEl.addEventListener('change', updateRegions);
        }
        if (regEl && regEl.dataset.locBound !== '1') {
            regEl.dataset.locBound = '1';
            regEl.addEventListener('change', updateCenters);
        }

        updateRegions();
    }

    function populateCampaignDropdown() {
        const el = $id('adsCampaignId');
        if (!el) return;
        const previous = el.value;
        const campaigns = Array.isArray(current.campaigns) ? current.campaigns : [];
        el.innerHTML = '<option value="">بدون ربط بحملة</option>' + campaigns.map(c =>
            `<option value="${esc(c.campaignId)}">${esc(c.name || 'حملة بدون اسم')}</option>`
        ).join('');
        if (previous && campaigns.some(c => String(c.campaignId) === previous)) el.value = previous;
    }

    function populateDynamicDropdowns() {
        // 1) البلد من ReportSettings (مقفل disabled)
        const countryEl = $id('adsCountry');
        if (countryEl) {
            const cVal = String(current.country || 'سوريا').trim();
            countryEl.innerHTML = `<option value="${esc(cVal)}" selected>${esc(cVal)}</option>`;
            countryEl.value = cVal;
            countryEl.disabled = true;
        }

        // 2) المحافظة والمنطقة واسم المركز من Locations
        populateLocationsCascading();

        // 3) القوائم المنسدلة من أوراق Google Sheets المنشأة تلقائياً
        const lk = current.lookups || {};
        fillSelect($id('adsProjectDesc'), lk.projectDescriptions, 'اختر وصف المشروع...');
        fillSelect($id('adsAdType'), lk.adTypes, 'اختر نوع الاعلان...');
        fillSelect($id('adsPlacement'), lk.placements, 'اختر توضع الاعلان...');
        fillSelect($id('adsStatusType'), lk.statusTypes, 'اختر حالة الاعلان...');
        fillSelect($id('adsPaymentMethod'), lk.paymentMethods, 'اختر طريقة الدفع...');

        const paySel = $id('adsPaymentMethod');
        const payOtherWrap = $id('adsPaymentOtherWrap');
        if (paySel && payOtherWrap) {
            payOtherWrap.style.display = paySel.value === 'أخرى' ? '' : 'none';
        }

        // 4) الحملات المسجلة، وربط الإعلان بالحملة عند الإمكان
        populateCampaignDropdown();

        // 5) العملة فقط دولار أمريكي
        const currEl = $id('adsCurrency');
        if (currEl) {
            currEl.innerHTML = '<option value="دولار أمريكي" selected>دولار أمريكي</option>';
            currEl.value = 'دولار أمريكي';
        }
    }

    function autoCalcTotalCost() {
        const qty = Math.max(1, Number($id('adsQuantity')?.value) || 1);
        const unitPrice = Number($id('adsUnitPrice')?.value) || 0;
        const meterPrice = Number($id('adsMeterPrice')?.value) || 0;
        const areaSqm = Number($id('adsAreaSqm')?.value) || 0;
        const transport = Number($id('adsTransportCost')?.value) || 0;
        const totalEl = $id('adsTotalCost');
        if (!totalEl) return;
        const effectiveUnit = unitPrice > 0 ? unitPrice : (meterPrice * areaSqm);
        const calc = (effectiveUnit * qty) + transport;
        if (calc > 0) totalEl.value = calc.toFixed(2);
    }

    async function loadAdsCenter() {
        const body = $id('adsTableBody');
        if (body) body.innerHTML = '<tr><td colspan="13" class="text-center text-muted">جاري تحميل البيانات...</td></tr>';
        try {
            const res = await apiGet('getAdsCenterData', { _refresh: 1 });
            if (res?.status !== 'success') throw new Error(res?.message || 'تعذر تحميل طلبات الإعلانات');
            current = {
                ads: Array.isArray(res.ads) ? res.ads : [],
                campaigns: Array.isArray(res.campaigns) ? res.campaigns : [],
                country: res.country || 'سوريا',
                locations: Array.isArray(res.locations) ? res.locations : [],
                lookups: res.lookups || current.lookups
            };
            populateDynamicDropdowns();
            renderAdsCenter();
        } catch (e) {
            if (body) body.innerHTML = '<tr><td colspan="13" class="text-center text-danger">' + esc(e.message) + '</td></tr>';
        }
    }

    function renderAdsCenter() {
        const ads = current.ads.filter(x => String(x.status || 'active') !== 'archived');
        const totalCount = ads.reduce((s, x) => s + (Number(x.quantity) || Number(x.adCount) || 1), 0);
        const totalCost = ads.reduce((s, x) => { const c=String(x.currency||'').trim().toUpperCase(); return s + (['USD','US$','$','دولار أمريكي','الدولار الأمريكي','دولار'].includes(c) ? (Number(x.totalCost) || Number(x.spendUSD) || 0) : 0); }, 0);
        const totalArea = ads.reduce((s, x) => s + (Number(x.areaSqm) || 0), 0);

        const kpis = $id('adsKpiRow');
        if (kpis) {
            kpis.innerHTML = [
                ['إجمالي الطلبات', ads.length.toLocaleString('en-US')],
                ['إجمالي العدد', totalCount.toLocaleString('en-US')],
                ['إجمالي المساحة (م²)', totalArea.toFixed(2)],
                ['إجمالي الكلفة (USD)', totalCost.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })]
            ].map(x => `<div class="col-6 col-lg-3"><div class="border rounded-3 p-3 h-100"><div class="small text-muted">${esc(x[0])}</div><div class="fs-4 fw-bold">${esc(x[1])}</div></div></div>`).join('');
        }

        const body = $id('adsTableBody');
        if (body) {
            body.innerHTML = ads.length ? ads.map(x => {
                const imgs = Array.isArray(x.imageUrls) && x.imageUrls.length
                    ? x.imageUrls.map((u, idx) => `<a target="_blank" rel="noopener" href="${esc(u)}">صورة ${idx + 1}</a>`).join(' | ')
                    : (x.imageUrl ? `<a target="_blank" rel="noopener" href="${esc(x.imageUrl)}">عرض الصورة</a>` : '—');
                return `<tr>
                    <td>${esc(x.requestDate || x.adDate || '—')}</td>
                    <td>${esc(x.campaignName || 'غير مربوط')}</td>
                    <td>${esc(x.country || current.country || '—')}</td>
                    <td>${esc([x.governorate, x.region].filter(Boolean).join(' / ') || '—')}</td>
                    <td>${esc(x.centerName || x.adName || '—')}</td>
                    <td>${esc(x.centerType || '—')}</td>
                    <td>${esc(x.projectDesc || '—')}</td>
                    <td>${esc(x.adType || '—')}</td>
                    <td>${esc([x.placement, x.adStatusType].filter(Boolean).join(' / ') || '—')}</td>
                    <td>${esc(Number(x.quantity ?? x.adCount) || 1)}</td>
                    <td>${esc((Number(x.totalCost ?? x.spendUSD) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }))}</td>
                    <td>دولار أمريكي</td>
                    <td>${imgs}</td>
                </tr>`;
            }).join('') : '<tr><td colspan="13" class="text-center text-muted">لا توجد طلبات تنفيذ إعلان مسجلة بعد.</td></tr>';
        }

        const status = $id('adsListStatus');
        if (status) status.textContent = 'آخر تحديث: ' + new Date().toLocaleString('ar-SY');
    }

    async function readImageFiles(filesList) {
        const files = Array.from(filesList || []).filter(Boolean);
        const results = [];
        for (const file of files.slice(0, 6)) {
            if (!/^image\//i.test(file.type)) throw new Error('يرجى اختيار ملفات صور صالحة فقط.');
            if (file.size > 3 * 1024 * 1024) throw new Error('حجم الصورة يجب ألا يتجاوز 3MB.');
            const dataUrl = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result || ''));
                reader.onerror = () => reject(new Error('تعذر قراءة ملف الصورة.'));
                reader.readAsDataURL(file);
            });
            results.push(dataUrl);
        }
        return results;
    }

    async function bindForms() {
        const campaignForm = $id('adsCampaignForm');
        if (campaignForm && campaignForm.dataset.bound !== '1') {
            campaignForm.dataset.bound = '1';
            campaignForm.addEventListener('submit', async e => {
                e.preventDefault();
                const btn = campaignForm.querySelector('[type=submit]');
                if (btn) btn.disabled = true;
                msg('adsCampaignStatus', 'جاري حفظ الحملة...');
                try {
                    const result = await apiPost('saveAdsCampaign', {
                        name: val('adsCampaignName'), objective: val('adsCampaignObjective'),
                        product: val('adsCampaignProduct'), channel: val('adsCampaignChannel'),
                        budgetUSD: num('adsCampaignBudget'), startDate: val('adsCampaignStart'),
                        endDate: val('adsCampaignEnd'), notes: ''
                    });
                    if (result?.status !== 'success') throw new Error(result?.message || 'تعذر حفظ الحملة.');
                    campaignForm.reset();
                    await loadAdsCenter();
                    if ($id('adsCampaignId') && result.campaignId) $id('adsCampaignId').value = result.campaignId;
                    msg('adsCampaignStatus', 'تم حفظ الحملة وربطها بالقائمة بنجاح.');
                } catch (err) {
                    msg('adsCampaignStatus', err.message || 'حدث خطأ أثناء حفظ الحملة.', true);
                } finally {
                    if (btn) btn.disabled = false;
                }
            });
        }

        const dateEl = $id('adsRequestDate');
        if (dateEl && !dateEl.value) dateEl.value = todayIso();

        const paySel = $id('adsPaymentMethod');
        const payOtherWrap = $id('adsPaymentOtherWrap');
        if (paySel && payOtherWrap && paySel.dataset.bound !== '1') {
            paySel.dataset.bound = '1';
            const toggleOther = () => {
                payOtherWrap.style.display = paySel.value === 'أخرى' ? '' : 'none';
            };
            paySel.addEventListener('change', toggleOther);
            toggleOther();
        }

        ['adsQuantity', 'adsUnitPrice', 'adsMeterPrice', 'adsAreaSqm', 'adsTransportCost'].forEach(id => {
            const el = $id(id);
            if (el && el.dataset.calcBound !== '1') {
                el.dataset.calcBound = '1';
                el.addEventListener('input', autoCalcTotalCost);
            }
        });

        ['adsExecutionDays', 'adsAreaSqm', 'adsMeterPrice', 'adsQuantity', 'adsUnitPrice', 'adsTotalCost'].forEach(id => {
            const el = $id(id);
            if (el && el.dataset.selectAllBound !== '1') {
                el.dataset.selectAllBound = '1';
                const selectAllText = () => {
                    try {
                        el.select();
                    } catch (e) {}
                };
                el.addEventListener('focus', () => setTimeout(selectAllText, 0));
                el.addEventListener('click', selectAllText);
                el.addEventListener('mouseup', (e) => {
                    if (document.activeElement === el) {
                        e.preventDefault();
                        selectAllText();
                    }
                });
            }
        });

        const form = $id('adsRecordForm');
        if (form && form.dataset.bound !== '1') {
            form.dataset.bound = '1';
            form.addEventListener('submit', async e => {
                e.preventDefault();
                const btn = form.querySelector('[type=submit]');
                if (btn) btn.disabled = true;
                msg('adsRecordStatus', 'جاري حفظ طلب تنفيذ الإعلان...');
                try {
                    const imageDataUrls = await readImageFiles($id('adsRecordImage')?.files);
                    const payMethod = val('adsPaymentMethod');
                    const finalPayment = payMethod === 'أخرى' ? (val('adsPaymentOther') || 'أخرى') : payMethod;
                    const countryVal = val('adsCountry') || current.country || 'سوريا';
                    const payload = {
                        formCode: 'COM-TM-AD-F0201',
                        requestDate: val('adsRequestDate'),
                        campaignId: val('adsCampaignId'),
                        reach: optionalMetric('adsReach'), impressions: optionalMetric('adsImpressions'),
                        engagement: optionalMetric('adsEngagement'), clicks: optionalMetric('adsClicks'),
                        country: countryVal,
                        governorate: val('adsGovernorate'),
                        region: val('adsRegion'),
                        centerName: val('adsCenterName'),
                        centerType: val('adsCenterType'),
                        detailedAddress: val('adsDetailedAddress'),
                        projectDesc: val('adsProjectDesc'),
                        adType: val('adsAdType'),
                        placement: val('adsPlacement'),
                        adStatusType: val('adsStatusType'),
                        vendorCompany: val('adsVendorCompany'),
                        paymentMethod: finalPayment,
                        executionDays: Math.max(1, Math.floor(num('adsExecutionDays'))),
                        material: val('adsMaterial'),
                        dimensions: val('adsDimensions'),
                        areaSqm: num('adsAreaSqm'),
                        meterPrice: num('adsMeterPrice'),
                        quantity: Math.max(1, Math.floor(num('adsQuantity'))),
                        unitPrice: num('adsUnitPrice'),
                        totalCost: num('adsTotalCost'),
                        currency: 'دولار أمريكي',
                        transportCost: num('adsTransportCost'),
                        notes: val('adsNotes'),
                        imageDataUrls: imageDataUrls,
                        imageDataUrl: imageDataUrls[0] || '',
                        adDate: val('adsRequestDate'),
                        adName: val('adsCenterName'),
                        adCount: Math.max(1, Math.floor(num('adsQuantity'))),
                        spendUSD: num('adsTotalCost')
                    };
                    const r = await apiPost('saveAd', payload);
                    if (r?.status !== 'success') throw new Error(r?.message || 'فشل حفظ طلب الإعلان');
                    form.reset();
                    if ($id('adsRequestDate')) $id('adsRequestDate').value = todayIso();
                    if ($id('adsQuantity')) $id('adsQuantity').value = '1';
                    if (payOtherWrap) payOtherWrap.style.display = 'none';
                    populateDynamicDropdowns();
                    msg('adsRecordStatus', 'تم حفظ طلب تنفيذ الإعلان بنجاح.');
                    await loadAdsCenter();
                } catch (err) {
                    msg('adsRecordStatus', err.message, true);
                } finally {
                    if (btn) btn.disabled = false;
                }
            });
        }

        const refresh = $id('adsRefreshBtn');
        if (refresh && refresh.dataset.bound !== '1') {
            refresh.dataset.bound = '1';
            refresh.addEventListener('click', loadAdsCenter);
        }

        window.addEventListener('spaViewRevisited', e => {
            if (e.detail?.route === 'ads') loadAdsCenter();
        });
    }

    async function handleAdsPage() {
        await bindForms();
        await loadAdsCenter();
    }

    if (typeof registerView === 'function') registerView('ads', handleAdsPage);
})();
