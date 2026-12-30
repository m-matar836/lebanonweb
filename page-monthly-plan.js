// ===================================================================
//   الصفحة: الخطة الشهرية للمحافظة — جدول Excel (خطة ختامية فقط)
// ===================================================================

async function handleMonthlyPlanPage(event) {
    // Navigation revisit cooldown: avoid reloading data and rebuilding the grid on rapid tab switches.
    if (event && event.detail && event.detail.allowRefresh === false) return;
    const monthInput = document.getElementById('mpMonthInput');
    const coordSelect = document.getElementById('mpCoordinatorSelect');
    const loadBtn = document.getElementById('mpLoadBtn');
    const excelGrid = document.getElementById('mpExcelGrid');
    const excelStatus = document.getElementById('mpExcelStatus');
    const statusMsg = document.getElementById('mpStatusMsg');
    if (!monthInput || !coordSelect || !excelGrid) return;

    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
    const notify = (msg, isErr) => {
        if (statusMsg) {
            statusMsg.textContent = msg || '';
            statusMsg.className = 'small mt-2 ' + (isErr ? 'text-danger' : 'text-muted');
        }
        if (excelStatus && msg) excelStatus.textContent = msg;
    };
    const currentMonthKey = () => {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    };
    const normName = (v) => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();

    if (!monthInput.value) monthInput.value = currentMonthKey();

    // محافظات
    const loadGovernorates = async () => {
        const set = new Set();
        try {
            const db = typeof getDbData === 'function' ? await getDbData() : (window.appData || null);
            const locs = db?.locations || [];
            (Array.isArray(locs) ? locs : []).forEach((l) => {
                const g = String(l.governorate || l.gov || l.city || l.name || '').trim();
                if (g) set.add(g);
            });
        } catch (e) {}
        try {
            const cached = JSON.parse(localStorage.getItem('hamwi_mp_governorates_cache') || '[]');
            (Array.isArray(cached) ? cached : []).forEach((g) => { if (String(g || '').trim()) set.add(String(g).trim()); });
        } catch (e) {}
        ['دمشق','ريف دمشق','حلب','حمص','حماة','اللاذقية','طرطوس','إدلب','درعا','السويداء','القنيطرة','دير الزور','الحسكة','الرقة']
            .forEach((g) => set.add(g));
        const list = [...set].sort((a, b) => a.localeCompare(b, 'ar'));
        try { localStorage.setItem('hamwi_mp_governorates_cache', JSON.stringify(list)); } catch (e) {}
        return list;
    };

    const governorates = await loadGovernorates();
    const prevGov = String(coordSelect.value || '').trim();
    coordSelect.innerHTML = '<option value="">اختر المحافظة...</option>' +
        governorates.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join('');
    if (prevGov && governorates.some((g) => normName(g) === normName(prevGov))) {
        coordSelect.value = governorates.find((g) => normName(g) === normName(prevGov));
    }

    let excelPointCount = 1;
    let excelRows = {};
    const excelKey = () => `hamwi_mp_excel_v2_${String(monthInput.value || '')}_${String(coordSelect.value || '')}`;

    const ensureExcelDay = (day) => {
        const date = `${String(monthInput.value || currentMonthKey())}-${String(day).padStart(2, '0')}`;
        if (!excelRows[date]) excelRows[date] = { date, final: [] };
        if (!Array.isArray(excelRows[date].final)) excelRows[date].final = [];
        while (excelRows[date].final.length < excelPointCount) excelRows[date].final.push({ point: '', place: '' });
        excelRows[date].final = excelRows[date].final.slice(0, excelPointCount);
        return excelRows[date];
    };

    const readExcelGrid = () => {
        excelGrid.querySelectorAll('.mp-excel-cell').forEach((el) => {
            const date = el.dataset.date;
            const idx = Number(el.dataset.index);
            const field = el.dataset.field;
            if (!date || !Number.isFinite(idx)) return;
            if (!excelRows[date]) excelRows[date] = { date, final: [] };
            while (excelRows[date].final.length <= idx) excelRows[date].final.push({ point: '', place: '' });
            excelRows[date].final[idx][field] = el.value;
        });
        try {
            localStorage.setItem(excelKey(), JSON.stringify({ rows: excelRows, pointCount: excelPointCount }));
        } catch (e) {}
    };

    const renderExcelGrid = () => {
        const month = String(monthInput.value || currentMonthKey());
        const [yy, mm] = month.split('-').map(Number);
        const days = new Date(yy, mm, 0).getDate();
        let top = `<tr><th rowspan="3" class="mp-sticky-col" style="min-width:110px">التاريخ</th><th colspan="${excelPointCount * 2}" class="text-center bg-light">خطة ختامية</th></tr><tr>`;
        for (let i = 1; i <= excelPointCount; i++) top += `<th colspan="2" class="text-center">فريق ${i}</th>`;
        top += '</tr><tr>';
        for (let i = 1; i <= excelPointCount; i++) top += '<th>النقطة</th><th>المكان</th>';
        top += '</tr>';
        excelGrid.querySelector('thead').innerHTML = top;

        const body = [];
        for (let d = 1; d <= days; d++) {
            const data = ensureExcelDay(d);
            let row = `<tr><th class="mp-sticky-col">${esc(data.date)}</th>`;
            for (let i = 0; i < excelPointCount; i++) {
                const v = data.final[i] || { point: '', place: '' };
                row += `<td><input class="form-control form-control-sm mp-excel-cell" data-date="${esc(data.date)}" data-index="${i}" data-field="point" value="${esc(v.point || '')}" placeholder="النقطة"></td>`;
                row += `<td><input class="form-control form-control-sm mp-excel-cell" data-date="${esc(data.date)}" data-index="${i}" data-field="place" value="${esc(v.place || '')}" placeholder="المكان"></td>`;
            }
            row += '</tr>';
            body.push(row);
        }
        excelGrid.querySelector('tbody').innerHTML = body.join('');
    };

    /** صفوف واضحة للشيت: تاريخ، محافظة، فريق، نقطة، مكان */
    const buildClearItems = () => {
        readExcelGrid();
        const gov = String(coordSelect.value || '').trim();
        const items = [];
        Object.keys(excelRows).sort().forEach((date) => {
            const day = excelRows[date];
            const teams = Array.isArray(day.final) ? day.final : [];
            teams.forEach((t, idx) => {
                const point = String(t.point || '').trim();
                const place = String(t.place || '').trim();
                if (!point && !place) return;
                let actorName = '';
                try {
                    const u = JSON.parse(localStorage.getItem('currentUser') || sessionStorage.getItem('currentUser') || 'null');
                    actorName = String(u?.name || u?.username || '').trim();
                } catch (e) {}
                items.push({
                    date,
                    governorate: gov,
                    marketName: point || '—',
                    region: place || '—',
                    status: 'مخطط',
                    notes: 'خطة ختامية',
                    team: actorName ? `${actorName} · فريق ${idx + 1}` : `فريق ${idx + 1}`
                });
            });
        });
        return items;
    };

    const exportMonthlyPlanExcel = () => {
        try {
            readExcelGrid();
            const month = String(monthInput.value || currentMonthKey());
            const gov = String(coordSelect.value || 'خطة').trim() || 'خطة';
            const [yy, mm] = month.split('-').map(Number);
            const daysCount = new Date(yy, mm, 0).getDate();

            let table = '<table border="1">';
            table += `<tr><td>التاريخ</td><td colspan="${excelPointCount * 2}">خطة ختامية</td></tr>`;
            table += `<tr>${'<td></td>'.repeat(1 + excelPointCount * 2)}</tr>`;
            table += '<tr><td></td>';
            for (let i = 1; i <= excelPointCount; i++) table += `<td colspan="2" align="center">فريق ${i}</td>`;
            table += '</tr><tr><td></td>';
            for (let i = 1; i <= excelPointCount; i++) table += '<td>النقطة</td><td>المكان</td>';
            table += '</tr>';

            for (let d = 1; d <= daysCount; d++) {
                const data = ensureExcelDay(d);
                table += `<tr><td>${data.date}</td>`;
                for (let i = 0; i < excelPointCount; i++) {
                    const v = data.final[i] || {};
                    table += `<td>${esc(v.point || '')}</td><td>${esc(v.place || '')}</td>`;
                }
                table += '</tr>';
            }
            table += '</table>';

            const htmlDoc = `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body dir="rtl">${table}</body></html>`;
            const blob = new Blob(['\ufeff', htmlDoc], { type: 'application/vnd.ms-excel;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `خطة-ختامية-${gov}-${month}.xls`;
            a.style.display = 'none';
            document.body.appendChild(a);
            a.click();
            setTimeout(() => { try { URL.revokeObjectURL(url); a.remove(); } catch (e) {} }, 800);
            notify(`تم تصدير ملف Excel: خطة-ختامية-${gov}-${month}.xls`);
        } catch (err) {
            console.warn(err);
            notify('تعذر تصدير Excel: ' + (err.message || err), true);
        }
    };

    const loadFromServerOrCache = async () => {
        const mKey = String(monthInput.value || '').trim();
        const gov = String(coordSelect.value || '').trim();
        if (!mKey) { notify('اختر الشهر أولاً.', true); return; }
        if (!gov) { notify('اختر المحافظة أولاً.', true); return; }

        excelRows = {};
        excelPointCount = 1;

        // كاش محلي
        try {
            const cached = JSON.parse(localStorage.getItem(excelKey()) || 'null');
            if (cached && cached.rows) {
                excelRows = cached.rows;
                excelPointCount = Math.max(1, Number(cached.pointCount) || 1);
            }
        } catch (e) {}

        if (navigator.onLine) {
            try {
                const res = await apiGet('getMonthlyPlan', { monthKey: mKey, coordinator: gov });
                const items = Array.isArray(res?.items) ? res.items : [];
                // تجاهل صيغة MPXLSX القديمة وابنِ من الصفوف الواضحة
                const clear = items.filter((x) => !String(x.notes || '').startsWith('MPXLSX:') && String(x.marketName || '') !== '__MPXLSX__');
                if (clear.length) {
                    excelRows = {};
                    excelPointCount = 1;
                    clear.forEach((it) => {
                        const date = String(it.date || '').slice(0, 10);
                        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
                        if (!excelRows[date]) excelRows[date] = { date, final: [] };
                        const teamMatch = String(it.team || '').match(/(\d+)/);
                        let teamIdx = teamMatch ? Math.max(0, parseInt(teamMatch[1], 10) - 1) : excelRows[date].final.length;
                        while (excelRows[date].final.length <= teamIdx) excelRows[date].final.push({ point: '', place: '' });
                        excelRows[date].final[teamIdx] = {
                            point: String(it.marketName || '').trim() === '—' ? '' : String(it.marketName || '').trim(),
                            place: String(it.region || it.campaign || '').trim() === '—' ? '' : String(it.region || it.campaign || '').trim()
                        };
                        excelPointCount = Math.max(excelPointCount, excelRows[date].final.length);
                    });
                    notify(`تم تحميل ${clear.length} صف من Google Sheets.`);
                } else {
                    notify('لا توجد خطة محفوظة بوضوح لهذه المحافظة/الشهر — يمكنك التعبئة والحفظ.');
                }
            } catch (err) {
                notify('تعذر التحميل من السيرفر، تم استخدام النسخة المحلية إن وُجدت. ' + (err.message || ''), true);
            }
        } else {
            notify('وضع دون اتصال: تم استخدام النسخة المحلية إن وُجدت.');
        }

        renderExcelGrid();
        readExcelGrid();
    };

    // ربط الأحداث مرة واحدة
    if (excelGrid.dataset.mpBound !== '1') {
        excelGrid.dataset.mpBound = '1';
        excelGrid.addEventListener('input', () => readExcelGrid());
        excelGrid.addEventListener('change', () => readExcelGrid());

        // تحديد مجال نسخ/لصق بالسحب بالماوس أو لمس الشاشة (هاتف/تابلت).
        let mpRangeStart = null, mpRangeEnd = null, mpSelecting = false, mpTouchPickMode = false, mpTouchFirstPick = true, mpRangePurpose = 'target', mpSourceRange = null, copiedPointPlace = null;
        const mpTouchPickBtn = document.getElementById('mpTouchRangeMode');
        const mpBeginRangePick = (purpose) => {mpRangePurpose=purpose;mpTouchPickMode=true;mpTouchFirstPick=true;mpSelecting=false;mpRangeStart=null;mpRangeEnd=null;mpPaintRange();if(mpTouchPickBtn)mpTouchPickBtn.textContent='اضغط على خلية بداية ثم خلية نهاية';notify(purpose==='source'?'حدد مجال المصدر: اضغط/اسحب من أول خلية إلى آخر خلية.':'حدد مجال اللصق: اضغط/اسحب من أول خلية إلى آخر خلية.');};
        mpTouchPickBtn?.addEventListener('click',()=>mpBeginRangePick('target'));
        document.getElementById('mpPickSourceRange')?.addEventListener('click',()=>mpBeginRangePick('source'));
        const mpCellCoords = (el) => {
            const input = el?.closest?.('.mp-excel-cell');
            if (!input) return null;
            const date = String(input.dataset.date || ''), idx = Number(input.dataset.index);
            const row = Number(date.slice(-2));
            if (!Number.isFinite(row) || !Number.isFinite(idx)) return null;
            return { row, team: idx + 1 };
        };
        const mpPaintRange = () => {
            excelGrid.querySelectorAll('.mp-excel-cell').forEach(el => el.classList.remove('mp-range-selected'));
            if (!mpRangeStart || !mpRangeEnd) return;
            const r1=Math.min(mpRangeStart.row,mpRangeEnd.row),r2=Math.max(mpRangeStart.row,mpRangeEnd.row);
            const t1=Math.min(mpRangeStart.team,mpRangeEnd.team),t2=Math.max(mpRangeStart.team,mpRangeEnd.team);
            excelGrid.querySelectorAll('.mp-excel-cell').forEach(el=>{const c=mpCellCoords(el);if(c&&c.row>=r1&&c.row<=r2&&c.team>=t1&&c.team<=t2)el.classList.add('mp-range-selected');});
            const set=(id,v)=>{const x=document.getElementById(id);if(x)x.value=v;};
            if(mpRangePurpose==='source'){mpSourceRange={r1,r2,t1,t2};notify(`تم تحديد مجال المصدر: الأسطر ${r1}–${r2} والفرق ${t1}–${t2}.`);}else{set('mpPasteRowFrom',r1);set('mpPasteRowTo',r2);set('mpPasteTeamFrom',t1);set('mpPasteTeamTo',t2);}
            notify(`تم تحديد المجال باللمس/السحب: الأسطر ${r1}–${r2} والفرق ${t1}–${t2}.`);
        };
        excelGrid.addEventListener('pointerdown',e=>{const c=mpCellCoords(e.target);if(!c)return;if(mpTouchPickMode&&e.pointerType!=='mouse'){if(mpTouchFirstPick){mpRangeStart=c;mpRangeEnd=c;mpTouchFirstPick=false;notify('تم اختيار بداية المجال، اضغط على الخلية الأخيرة.');}else{mpRangeEnd=c;mpTouchPickMode=false;if(mpTouchPickBtn)mpTouchPickBtn.textContent='تحديد مجال اللصق';}mpPaintRange();return;}if(mpTouchPickMode){mpTouchPickMode=false;mpSelecting=true;mpRangeStart=c;mpRangeEnd=c;if(mpTouchPickBtn)mpTouchPickBtn.textContent='تحديد مجال اللصق';mpPaintRange();return;}mpSelecting=true;mpRangeStart=c;mpRangeEnd=c;mpPaintRange();});
        excelGrid.addEventListener('pointerover',e=>{if(!mpSelecting)return;const c=mpCellCoords(e.target);if(c){mpRangeEnd=c;mpPaintRange();}});
        window.addEventListener('pointerup',()=>{if(mpSelecting){mpSelecting=false;mpPaintRange();}});
        excelGrid.addEventListener('touchmove',e=>{if(!mpSelecting)return;const t=e.touches?.[0];if(!t)return;const el=document.elementFromPoint(t.clientX,t.clientY);const c=mpCellCoords(el);if(c){mpRangeEnd=c;mpPaintRange();}},{passive:true});

        document.getElementById('mpExcelAddPointBtn')?.addEventListener('click', () => {
            readExcelGrid();
            excelPointCount += 1;
            renderExcelGrid();
            readExcelGrid();
            notify(`تم فتح نقطة جديدة — عدد الفرق: ${excelPointCount}`);
        });
        document.getElementById('mpExcelRemovePointBtn')?.addEventListener('click', () => {
            if (excelPointCount <= 1) {
                notify('يجب الإبقاء على فريق 1 على الأقل.', true);
                return;
            }
            readExcelGrid();
            excelPointCount -= 1;
            Object.keys(excelRows).forEach((date) => {
                if (Array.isArray(excelRows[date].final)) excelRows[date].final = excelRows[date].final.slice(0, excelPointCount);
            });
            renderExcelGrid();
            readExcelGrid();
            notify(`تم حذف آخر نقطة — عدد الفرق: ${excelPointCount}`);
        });
        document.getElementById('mpCopyPointPlace')?.addEventListener('click', () => {
            readExcelGrid();
            if(!mpSourceRange){notify('حدد خلية المصدر أولاً من زر تحديد خلية المصدر.',true);return;}
            const date=`${String(monthInput.value||currentMonthKey())}-${String(mpSourceRange.r1).padStart(2,'0')}`;
            const v=excelRows[date]?.final?.[mpSourceRange.t1-1]||{point:'',place:''};
            copiedPointPlace={point:String(v.point||''),place:String(v.place||'')};
            notify(`تم نسخ النقطة والمكان من اليوم ${mpSourceRange.r1} والفريق ${mpSourceRange.t1}.`);
        });
        document.getElementById('mpPastePointPlace')?.addEventListener('click', () => {
            if(!copiedPointPlace){notify('حدد المصدر وانسخ النقطة والمكان أولاً.',true);return;}
            if(!mpRangeStart||!mpRangeEnd||mpRangePurpose!=='target'){notify('حدد مجال اللصق على الجدول أولاً.',true);return;}
            readExcelGrid();
            const r1=Math.min(mpRangeStart.row,mpRangeEnd.row),r2=Math.max(mpRangeStart.row,mpRangeEnd.row);
            const t1=Math.min(mpRangeStart.team,mpRangeEnd.team),t2=Math.max(mpRangeStart.team,mpRangeEnd.team);
            for(let row=r1;row<=r2;row++){const day=ensureExcelDay(row);for(let team=t1;team<=t2;team++)day.final[team-1]={point:copiedPointPlace.point,place:copiedPointPlace.place};}
            renderExcelGrid();readExcelGrid();notify(`تم اللصق على المجال المحدد (${r1}–${r2} / الفرق ${t1}–${t2}) وحفظ البيانات.`);
        });
        document.getElementById('mpExcelExportBtn')?.addEventListener('click', (e) => {
            e.preventDefault();
            exportMonthlyPlanExcel();
        });
        document.getElementById('mpExcelSaveBtn')?.addEventListener('click', async () => {
            const btn = document.getElementById('mpExcelSaveBtn');
            const mKey = String(monthInput.value || '').trim();
            const gov = String(coordSelect.value || '').trim();
            if (!mKey || !gov) { notify('اختر الشهر والمحافظة أولاً.', true); return; }
            const items = buildClearItems();
            readExcelGrid();
            if (!items.length) {
                notify('لا توجد بيانات للإرسال — املأ النقطة أو المكان في يوم واحد على الأقل.', true);
                return;
            }
            if (!navigator.onLine) {
                notify('تم حفظ المسودة محلياً. الاتصال مطلوب للإرسال إلى Google Sheets.', true);
                if (btn) {
                    btn.classList.remove('btn-success');
                    btn.classList.add('btn-warning');
                    btn.innerHTML = '<i class="fa-solid fa-wifi me-1"></i>مسودة محلية — انتظر الاتصال';
                    setTimeout(() => {
                        btn.classList.remove('btn-warning');
                        btn.classList.add('btn-success');
                        btn.innerHTML = '<i class="fa-solid fa-floppy-disk me-1"></i>حفظ وإرسال';
                    }, 2500);
                }
                return;
            }
            const prevHtml = btn ? btn.innerHTML : '';
            try {
                if (btn) {
                    btn.disabled = true;
                    btn.classList.remove('btn-success', 'btn-danger', 'btn-warning');
                    btn.classList.add('btn-primary');
                    btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>جاري الإرسال...';
                }
                notify(`جاري إرسال ${items.length} صف إلى Google Sheets...`);
                const res = await apiPost('saveMonthlyPlan', { monthKey: mKey, coordinator: gov, items });
                if (res?.status !== 'success') throw new Error(res?.message || 'فشل الحفظ');
                const n = res.savedCount || items.length;
                notify(`✓ تم الحفظ بنجاح: ${n} صف في monthly_plans_details (المحافظة: ${gov}).`);
                if (btn) {
                    btn.classList.remove('btn-primary', 'btn-danger');
                    btn.classList.add('btn-success');
                    btn.innerHTML = '<i class="fa-solid fa-check me-1"></i>تم الحفظ';
                    setTimeout(() => {
                        btn.disabled = false;
                        btn.innerHTML = '<i class="fa-solid fa-floppy-disk me-1"></i>حفظ وإرسال';
                    }, 2000);
                }
            } catch (err) {
                notify('تعذر الحفظ: ' + (err.message || err), true);
                if (btn) {
                    btn.disabled = false;
                    btn.classList.remove('btn-primary', 'btn-success');
                    btn.classList.add('btn-danger');
                    btn.innerHTML = '<i class="fa-solid fa-triangle-exclamation me-1"></i>فشل — إعادة المحاولة';
                    setTimeout(() => {
                        btn.classList.remove('btn-danger');
                        btn.classList.add('btn-success');
                        btn.innerHTML = prevHtml || '<i class="fa-solid fa-floppy-disk me-1"></i>حفظ وإرسال';
                    }, 2800);
                }
            }
        });
        loadBtn?.addEventListener('click', () => loadFromServerOrCache());
        monthInput.addEventListener('change', () => { /* user presses load */ });
    }

    renderExcelGrid();
}

if (typeof registerView === 'function') {
    registerView('monthly-plan', handleMonthlyPlanPage);
}
