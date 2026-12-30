// =====================================================================
// إدارة صلاحيات الصفحات لكل موظف — متاحة لحساب admin فقط.
// يحفظ الخادم خريطة وصول مستقلة لكل موظف:
//   { "reports": "edit", "history": "read", ... }
// مع توافق كامل للسجلات القديمة التي كانت مصفوفة صفحات فقط.
// =====================================================================
async function handlePagePermissionsPage() {
    const view = document.getElementById('view-page-permissions');
    if (!view) return;
    const user = typeof getStoredUser === 'function' ? getStoredUser() : null;
    const userRole = String(user && (user.role || user.systemRole) || '').trim().toLowerCase();
    if (!user || userRole !== 'admin') {
        if (typeof navigateHome === 'function') navigateHome();
        return;
    }
    if (view.dataset.bound === '1' && typeof view._refreshPagePermissions === 'function') {
        await view._refreshPagePermissions();
        return;
    }

    const employeeSelect = document.getElementById('pagePermEmployeeSelect');
    const employeeFilter = document.getElementById('pagePermEmployeeFilter');
    const grid = document.getElementById('pagePermGrid');
    const info = document.getElementById('pagePermTargetInfo');
    const status = document.getElementById('pagePermStatus');
    const saveBtn = document.getElementById('pagePermSaveBtn');
    const resetBtn = document.getElementById('pagePermResetBtn');
    const selectAllBtn = document.getElementById('pagePermSelectAllBtn');
    const clearBtn = document.getElementById('pagePermClearBtn');
    if (view.dataset.bound === '1') return;
    view.dataset.bound = '1';

    const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
    const groups = [
        { title: 'التقارير والتحليلات', icon: 'fa-chart-line', routes: ['reports','direct-sales','history','dashboard','exec-report','report-center','notifications'] },
        { title: 'العمليات اليومية', icon: 'fa-briefcase', routes: ['expenses','movement','attendance','salary','monthly-plan','orders'] },
        { title: 'الإعلانات والملاحظات', icon: 'fa-bullhorn', routes: ['ads','complaints','complaints-opinion','complaints-bean','complaints-site'] }
    ];
    const fallbackLabels = {
        reports:'إدخال التقارير', 'direct-sales':'تقرير البيع المباشر', history:'سجل التعديلات', dashboard:'التحليلات', 'exec-report':'التقارير التنفيذية',
        'report-center':'مركز التقارير التحليلية', notifications:'الإشعارات', expenses:'المصاريف', movement:'سحب / مرتجع مواد',
        attendance:'الدوام', salary:'السلف المالية', 'monthly-plan':'الخطة الشهرية', orders:'الطلبيات', ads:'الإعلانات',
        complaints:'الشكاوى والملاحظات', 'complaints-opinion':'تبديل رأي', 'complaints-bean':'ملاحظات البن', 'complaints-site':'ملاحظات السيتي'
    };
    let employees = [];
    let pageLabels = fallbackLabels;
    let selectedEmployee = null;
    let saving = false;
    let loadingPromise = null;

    function setStatus(message, isError) {
        if (!status) return;
        status.textContent = message || '';
        status.className = 'small mt-2 ' + (isError ? 'text-danger' : 'text-success');
    }

    function normalizeAccessMap(emp) {
        const out = Object.create(null);
        const raw = emp && emp.pageAccess;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            Object.keys(raw).forEach(page => {
                const level = String(raw[page] || '').trim().toLowerCase();
                if (level === 'read' || level === 'edit') out[page] = level;
            });
        }
        if (!Object.keys(out).length && Array.isArray(emp?.allowedPages)) {
            emp.allowedPages.forEach(p => { out[p] = 'edit'; });
        }
        return out;
    }

    function selectedPageAccess() {
        const map = Object.create(null);
        grid.querySelectorAll('select[data-page-route]').forEach(sel => {
            if (sel.disabled) return;
            const level = String(sel.value || '').trim().toLowerCase();
            if (level === 'read' || level === 'edit') map[sel.dataset.pageRoute] = level;
        });
        return map;
    }

    const employeeKey = emp => String(emp?.id || emp?.username || '');

    function employeeMatchesFilter(emp, q) {
        if (!q) return true;
        const name = String(emp.name || '').toLowerCase();
        const username = String(emp.username || '').toLowerCase();
        // يطابق أي جزء من الاسم أو اسم الدخول
        return name.includes(q) || username.includes(q);
    }

    function renderEmployeeOptions() {
        const q = String(employeeFilter?.value || '').trim().toLowerCase();
        const previous = String(employeeSelect.value || '');
        const filtered = employees.filter(emp => employeeMatchesFilter(emp, q));
        employeeSelect.innerHTML = '<option value="">اختر الموظف...</option>' + filtered.map(emp =>
            `<option value="${esc(employeeKey(emp))}" ${emp.isAdmin ? 'disabled' : ''}>${esc(emp.name || emp.username)} — ${esc(emp.username)} (${esc(emp.systemRole)})${emp.isAdmin ? ' — وصول كامل' : ''}</option>`
        ).join('');
        if (previous && filtered.some(emp => employeeKey(emp) === previous)) {
            employeeSelect.value = previous;
        } else if (filtered.length === 1 && !filtered[0].isAdmin) {
            employeeSelect.value = employeeKey(filtered[0]);
            renderPermissions(filtered[0]);
            return;
        } else if (previous && !filtered.some(emp => employeeKey(emp) === previous)) {
            renderPermissions(null);
        }
        if (employeeFilter) {
            employeeFilter.setAttribute('aria-label', 'تصفية قائمة الموظفين بالاسم');
            const hint = document.getElementById('pagePermEmployeeFilterHint');
            if (hint) {
                hint.textContent = q
                    ? `نتائج التصفية: ${filtered.length} من ${employees.length}`
                    : `عدد الموظفين: ${employees.length}`;
            }
        }
    }

    function renderPermissions(emp) {
        selectedEmployee = emp || null;
        setStatus('');
        if (!emp) {
            info.textContent = 'اختر موظفًا لعرض الصفحات المتاحة له.';
            grid.innerHTML = '<div class="col-12"><div class="card"><div class="card-body text-center text-muted">اختر موظفًا لعرض صلاحيات الصفحات.</div></div></div>';
            [saveBtn, resetBtn, selectAllBtn, clearBtn].forEach(btn => { if (btn) btn.disabled = true; });
            return;
        }
        if (emp.isAdmin) {
            info.innerHTML = `<i class="fa-solid fa-shield-halved text-success me-1"></i> ${esc(emp.name)} حساب إداري؛ لديه وصول كامل (قراءة وتعديل) ولا يمكن تقييده من هذه الصفحة.`;
            grid.innerHTML = '<div class="col-12"><div class="card border-success"><div class="card-body text-success">جميع الصفحات متاحة لحسابات admin تلقائيًا بمستوى تعديل كامل.</div></div></div>';
            [saveBtn, resetBtn, selectAllBtn, clearBtn].forEach(btn => { if (btn) btn.disabled = true; });
            return;
        }
        const access = normalizeAccessMap(emp);
        const available = new Set(Array.isArray(emp.availablePages) ? emp.availablePages : []);
        const availabilityCount = available.size;
        info.innerHTML = `<strong>${esc(emp.name)}</strong> · ${esc(emp.username)} · الدور: <b>${esc(emp.systemRole)}</b> · ${emp.explicit ? '<span class="text-primary">صلاحيات مخصصة</span>' : '<span class="text-muted">الصلاحيات الافتراضية حسب الدور</span>'}<br><span class="text-muted">اختر لكل صفحة: بدون صلاحية / قراءة فقط / قراءة وتعديل. يمكن تخصيص ${availabilityCount} صفحة لهذا الدور. الخيارات الرمادية تتطلب دورًا أعلى.</span>`;
        grid.innerHTML = groups.map(group => {
            const cards = group.routes.map(route => {
                const canAssign = available.has(route);
                const level = canAssign ? (access[route] || '') : '';
                const disabled = canAssign ? '' : 'disabled';
                const restrictedNote = canAssign ? '' : '<small class="text-muted">يتطلب دور مدير</small>';
                return `<div class="page-permission-option p-3 border rounded-3 h-100 ${canAssign ? '' : 'opacity-50'}" title="${canAssign ? 'يمكن تخصيص مستوى هذه الصفحة' : 'هذه الصفحة محكومة بالدور الأصلي للموظف'}">
                    <div class="d-flex align-items-center justify-content-between gap-2 mb-2">
                        <span class="fw-semibold">${esc(pageLabels[route] || fallbackLabels[route] || route)}</span>
                        ${restrictedNote}
                    </div>
                    <select class="form-select form-select-sm" data-page-route="${esc(route)}" ${disabled} aria-label="مستوى صلاحية ${esc(pageLabels[route] || route)}">
                        <option value="" ${!level ? 'selected' : ''}>بدون صلاحية</option>
                        <option value="read" ${level === 'read' ? 'selected' : ''}>قراءة فقط</option>
                        <option value="edit" ${level === 'edit' ? 'selected' : ''}>قراءة وتعديل</option>
                    </select>
                </div>`;
            }).join('');
            return `<div class="col-12"><div class="card shadow-sm h-100"><div class="card-header bg-white fw-bold"><i class="fa-solid ${group.icon} me-2 text-primary"></i>${esc(group.title)}</div><div class="card-body"><div class="row g-2">${group.routes.map((route, idx) => {
                // rebuild per-card to keep layout simple
                const canAssign = available.has(route);
                const level = canAssign ? (access[route] || '') : '';
                const disabled = canAssign ? '' : 'disabled';
                const restrictedNote = canAssign ? '' : '<small class="text-muted">يتطلب دور مدير</small>';
                return `<div class="col-md-6 col-xl-4"><div class="page-permission-option p-3 border rounded-3 h-100 ${canAssign ? '' : 'opacity-50'}">
                    <div class="d-flex align-items-center justify-content-between gap-2 mb-2">
                        <span class="fw-semibold">${esc(pageLabels[route] || fallbackLabels[route] || route)}</span>
                        ${restrictedNote}
                    </div>
                    <select class="form-select form-select-sm" data-page-route="${esc(route)}" ${disabled} aria-label="مستوى صلاحية ${esc(pageLabels[route] || route)}">
                        <option value="" ${!level ? 'selected' : ''}>بدون صلاحية</option>
                        <option value="read" ${level === 'read' ? 'selected' : ''}>قراءة فقط</option>
                        <option value="edit" ${level === 'edit' ? 'selected' : ''}>قراءة وتعديل</option>
                    </select>
                </div></div>`;
            }).join('')}</div></div></div></div>`;
        }).join('');
        [saveBtn, resetBtn, selectAllBtn, clearBtn].forEach(btn => { if (btn) btn.disabled = false; });
    }

    function setBusy(busy) {
        saving = busy;
        [saveBtn, resetBtn, selectAllBtn, clearBtn, employeeSelect, employeeFilter].forEach(btn => {
            if (btn) btn.disabled = busy || (!!selectedEmployee?.isAdmin && btn !== employeeSelect && btn !== employeeFilter);
        });
        if (saveBtn) saveBtn.innerHTML = busy ? '<i class="fa-solid fa-spinner fa-spin me-1"></i> جارٍ الحفظ...' : '<i class="fa-solid fa-floppy-disk me-1"></i>حفظ الصلاحيات';
    }

    async function load() {
        if (loadingPromise) return loadingPromise;
        loadingPromise = (async () => {
            employeeSelect.disabled = true;
            if (employeeFilter) employeeFilter.disabled = true;
            grid.innerHTML = '<div class="col-12 text-center text-muted py-4"><i class="fa-solid fa-spinner fa-spin me-2"></i>جاري تحميل الموظفين والصلاحيات...</div>';
            try {
                const result = await apiGet('getUserPagePermissionsAdmin', {});
                if (!result || result.status !== 'success') throw new Error(result?.message || 'تعذر تحميل الصلاحيات');
                employees = Array.isArray(result.users) ? result.users : [];
                if (result.permissionSheetName) setStatus('تم التأكد من وجود ورقة ' + result.permissionSheetName + ' وتجهيز عناوينها.');
                pageLabels = Object.assign({}, fallbackLabels, result.pageLabels || {});
                renderEmployeeOptions();
                employeeSelect.disabled = false;
                if (employeeFilter) employeeFilter.disabled = false;
                const current = employees.find(emp => employeeKey(emp) === String(employeeSelect.value));
                if (current) {
                    renderPermissions(current);
                } else {
                    const firstNonAdmin = employees.find(emp => !emp.isAdmin);
                    if (firstNonAdmin) {
                        employeeSelect.value = employeeKey(firstNonAdmin);
                        renderPermissions(firstNonAdmin);
                    } else renderPermissions(null);
                }
            } catch (error) {
                employeeSelect.disabled = false;
                if (employeeFilter) employeeFilter.disabled = false;
                grid.innerHTML = `<div class="col-12"><div class="alert alert-danger">تعذر تحميل صلاحيات الموظفين: ${esc(error.message || error)}</div></div>`;
            }
        })();
        try { return await loadingPromise; } finally { loadingPromise = null; }
    }

    view._refreshPagePermissions = load;
    if (view.dataset.revisitBound !== '1') {
        view.dataset.revisitBound = '1';
        window.addEventListener('spaViewRevisited', (event) => {
            if (event && event.detail && event.detail.route === 'page-permissions' && event.detail.allowRefresh !== false) {
                load();
            }
        });
    }

    employeeSelect.addEventListener('change', () => {
        const emp = employees.find(item => employeeKey(item) === String(employeeSelect.value));
        renderPermissions(emp || null);
    });

    if (employeeFilter) {
        employeeFilter.addEventListener('input', () => {
            renderEmployeeOptions();
            const emp = employees.find(item => employeeKey(item) === String(employeeSelect.value));
            if (emp) renderPermissions(emp);
        });
    }

    selectAllBtn.addEventListener('click', () => {
        grid.querySelectorAll('select[data-page-route]:not(:disabled)').forEach(sel => { sel.value = 'edit'; });
    });
    clearBtn.addEventListener('click', () => {
        grid.querySelectorAll('select[data-page-route]').forEach(sel => { sel.value = ''; });
    });

    saveBtn.addEventListener('click', async () => {
        if (saving || !selectedEmployee || selectedEmployee.isAdmin) return;
        const pageAccess = selectedPageAccess();
        if (!Object.keys(pageAccess).length) {
            setStatus('اختر صفحة واحدة على الأقل (قراءة أو تعديل) للموظف.', true);
            return;
        }
        setBusy(true);
        try {
            const result = await apiPost('saveUserPagePermissions', {
                targetUserId: employeeKey(selectedEmployee),
                pageAccess,
                allowedPages: Object.keys(pageAccess)
            });
            if (!result || result.status !== 'success') throw new Error(result?.message || 'فشل حفظ الصلاحيات');
            setStatus(result.message || 'تم حفظ الصلاحيات بنجاح.');
            const previousId = employeeKey(selectedEmployee);
            await load();
            employeeSelect.value = previousId;
            renderPermissions(employees.find(emp => employeeKey(emp) === previousId) || null);
            setStatus('تم حفظ الصلاحيات (قراءة/تعديل) وتفعيلها للموظف.');
        } catch (error) {
            setStatus('تعذر حفظ الصلاحيات: ' + (error.message || error), true);
        } finally {
            setBusy(false);
        }
    });

    resetBtn.addEventListener('click', async () => {
        if (saving || !selectedEmployee || selectedEmployee.isAdmin) return;
        if (!confirm(`إعادة صلاحيات «${selectedEmployee.name}» إلى الإعدادات الافتراضية حسب دوره؟`)) return;
        setBusy(true);
        try {
            const result = await apiPost('resetUserPagePermissions', { targetUserId: employeeKey(selectedEmployee) });
            if (!result || result.status !== 'success') throw new Error(result?.message || 'فشل استعادة الصلاحيات');
            const previousId = employeeKey(selectedEmployee);
            await load();
            employeeSelect.value = previousId;
            renderPermissions(employees.find(emp => employeeKey(emp) === previousId) || null);
            setStatus('تمت استعادة الصلاحيات الافتراضية.');
        } catch (error) {
            setStatus('تعذر استعادة الصلاحيات: ' + (error.message || error), true);
        } finally {
            setBusy(false);
        }
    });

    await load();
}

if (typeof registerView === 'function') registerView('page-permissions', handlePagePermissionsPage);

try { if (typeof syncSidebarRoutesByPermissions === 'function') syncSidebarRoutesByPermissions(); } catch (e) {}
