// =====================================================================
// إدارة صلاحيات الصفحات لكل موظف — متاحة لحساب admin فقط.
// يحفظ الخادم allow-list مستقلة لكل موظف في UserPagePermissions.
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
        { title: 'التقارير والتحليلات', icon: 'fa-chart-line', routes: ['reports','history','dashboard','exec-report','report-center','notifications'] },
        { title: 'العمليات اليومية', icon: 'fa-briefcase', routes: ['expenses','movement','attendance','salary','monthly-plan'] },
        { title: 'الإعلانات والملاحظات', icon: 'fa-bullhorn', routes: ['ads','complaints','complaints-opinion','complaints-bean','complaints-site'] }
    ];
    const fallbackLabels = {
        reports:'إدخال التقارير', history:'سجل التعديلات', dashboard:'التحليلات', 'exec-report':'التقارير التنفيذية',
        'report-center':'مركز التقارير التحليلية', notifications:'الإشعارات', expenses:'المصاريف', movement:'سحب / مرتجع مواد',
        attendance:'الدوام', salary:'السلف المالية', 'monthly-plan':'الخطة الشهرية', ads:'الإعلانات',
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
    function selectedPages() {
        return Array.from(grid.querySelectorAll('input[data-page-route]:checked')).map(input => input.dataset.pageRoute);
    }
    const employeeKey = emp => String(emp?.id || emp?.username || '');
    function renderEmployeeOptions() {
        employeeSelect.innerHTML = '<option value="">اختر الموظف...</option>' + employees.map(emp =>
            `<option value="${esc(employeeKey(emp))}" ${emp.isAdmin ? 'disabled' : ''}>${esc(emp.name || emp.username)} — ${esc(emp.username)} (${esc(emp.systemRole)})${emp.isAdmin ? ' — وصول كامل' : ''}</option>`
        ).join('');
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
            info.innerHTML = `<i class="fa-solid fa-shield-halved text-success me-1"></i> ${esc(emp.name)} حساب إداري؛ لديه وصول كامل ولا يمكن تقييده من هذه الصفحة.`;
            grid.innerHTML = '<div class="col-12"><div class="card border-success"><div class="card-body text-success">جميع الصفحات متاحة لحسابات admin تلقائيًا.</div></div></div>';
            [saveBtn, resetBtn, selectAllBtn, clearBtn].forEach(btn => { if (btn) btn.disabled = true; });
            return;
        }
        const pages = Array.isArray(emp.allowedPages) ? emp.allowedPages : [];
        const available = new Set(Array.isArray(emp.availablePages) ? emp.availablePages : []);
        const availabilityCount = available.size;
        info.innerHTML = `<strong>${esc(emp.name)}</strong> · ${esc(emp.username)} · الدور: <b>${esc(emp.systemRole)}</b> · ${emp.explicit ? '<span class="text-primary">صلاحيات مخصصة</span>' : '<span class="text-muted">الصلاحيات الافتراضية حسب الدور</span>'}<br><span class="text-muted">يمكن اختيار ${availabilityCount} صفحة لهذا الدور. الخيارات الرمادية تتطلب دورًا أعلى وتبقى مقيدة أمنيًا.</span>`;
        grid.innerHTML = groups.map(group => {
            const cards = group.routes.map(route => {
                const canAssign = available.has(route);
                const checked = canAssign && pages.includes(route) ? 'checked' : '';
                const disabled = canAssign ? '' : 'disabled';
                const restrictedNote = canAssign ? '' : '<small class="text-muted ms-auto">يتطلب دور مدير</small>';
                return `<label class="page-permission-option d-flex align-items-center gap-2 p-3 border rounded-3 h-100 ${canAssign ? '' : 'opacity-50'}" title="${canAssign ? 'يمكن تخصيص هذه الصفحة' : 'هذه الصفحة محكومة بالدور الأصلي للموظف'}">
                    <input class="form-check-input mt-0" type="checkbox" data-page-route="${esc(route)}" ${checked} ${disabled}>
                    <span class="flex-grow-1">${esc(pageLabels[route] || fallbackLabels[route] || route)}</span>
                    ${restrictedNote}
                    <i class="fa-solid fa-grip-lines-vertical text-muted"></i>
                </label>`;
            }).join('');
            return `<div class="col-12"><div class="card shadow-sm h-100"><div class="card-header bg-white fw-bold"><i class="fa-solid ${group.icon} me-2 text-primary"></i>${esc(group.title)}</div><div class="card-body"><div class="row g-2">${cards.split('</label>').filter(Boolean).map(x=>`<div class="col-md-6 col-xl-4">${x}</label></div>`).join('')}</div></div></div></div>`;
        }).join('');
        [saveBtn, resetBtn, selectAllBtn, clearBtn].forEach(btn => { if (btn) btn.disabled = false; });
    }
    function setBusy(busy) {
        saving = busy;
        [saveBtn, resetBtn, selectAllBtn, clearBtn, employeeSelect].forEach(btn => { if (btn) btn.disabled = busy || (!!selectedEmployee?.isAdmin); });
        if (saveBtn) saveBtn.innerHTML = busy ? '<i class="fa-solid fa-spinner fa-spin me-1"></i> جارٍ الحفظ...' : '<i class="fa-solid fa-floppy-disk me-1"></i>حفظ الصلاحيات';
    }
    async function load() {
        if (loadingPromise) return loadingPromise;
        loadingPromise = (async () => {
        employeeSelect.disabled = true;
        grid.innerHTML = '<div class="col-12 text-center text-muted py-4"><i class="fa-solid fa-spinner fa-spin me-2"></i>جاري تحميل الموظفين والصلاحيات...</div>';
        try {
            const result = await apiGet('getUserPagePermissionsAdmin', {});
            if (!result || result.status !== 'success') throw new Error(result?.message || 'تعذر تحميل الصلاحيات');
            employees = Array.isArray(result.users) ? result.users : [];
            if (result.permissionSheetName) setStatus('تم التأكد من وجود ورقة ' + result.permissionSheetName + ' وتجهيز عناوينها.');
            pageLabels = Object.assign({}, fallbackLabels, result.pageLabels || {});
            renderEmployeeOptions();
            employeeSelect.disabled = false;
            const firstNonAdmin = employees.find(emp => !emp.isAdmin);
            if (firstNonAdmin) {
                employeeSelect.value = employeeKey(firstNonAdmin);
                renderPermissions(firstNonAdmin);
            } else renderPermissions(null);
        } catch (error) {
            employeeSelect.disabled = false;
            grid.innerHTML = `<div class="col-12"><div class="alert alert-danger">تعذر تحميل صلاحيات الموظفين: ${esc(error.message || error)}</div></div>`;
        }
        })();
        try { return await loadingPromise; } finally { loadingPromise = null; }
    }

    view._refreshPagePermissions = load;
    // أعد تحميل صلاحيات الموظفين عند العودة إلى الصفحة دون تسجيل مستمع جديد كل مرة.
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
    selectAllBtn.addEventListener('click', () => grid.querySelectorAll('input[data-page-route]:not(:disabled)').forEach(input => { input.checked = true; }));
    clearBtn.addEventListener('click', () => grid.querySelectorAll('input[data-page-route]').forEach(input => { input.checked = false; }));
    saveBtn.addEventListener('click', async () => {
        if (saving || !selectedEmployee || selectedEmployee.isAdmin) return;
        const pages = selectedPages();
        if (!pages.length) { setStatus('اختر صفحة واحدة على الأقل للموظف.', true); return; }
        setBusy(true);
        try {
            const result = await apiPost('saveUserPagePermissions', { targetUserId: employeeKey(selectedEmployee), allowedPages: pages });
            if (!result || result.status !== 'success') throw new Error(result?.message || 'فشل حفظ الصلاحيات');
            setStatus(result.message || 'تم حفظ الصلاحيات بنجاح.');
            const previousId = employeeKey(selectedEmployee);
            await load();
            employeeSelect.value = previousId;
            renderPermissions(employees.find(emp => employeeKey(emp) === previousId) || null);
            setStatus('تم حفظ الصلاحيات وتفعيلها للموظف.');
        } catch (error) { setStatus('تعذر حفظ الصلاحيات: ' + (error.message || error), true); }
        finally { setBusy(false); }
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
        } catch (error) { setStatus('تعذر استعادة الصلاحيات: ' + (error.message || error), true); }
        finally { setBusy(false); }
    });

    await load();
}

if (typeof registerView === 'function') registerView('page-permissions', handlePagePermissionsPage);

// Ensure sidebar stays synchronized if permissions change
try { if (typeof syncSidebarRoutesByPermissions === 'function') syncSidebarRoutesByPermissions(); } catch (e) {}
