// مستمعات الصفحة تُربط عند كل mount. بدون إلغاء الحزمة السابقة تتراكم المستمعات
// عبر دورات الخروج/الدخول، فيُنفَّذ submitHandler مرتين بنقرة واحدة ويُحفظ
// القرض سجلين لنفس الشخص. الحزمة تُلغي كل مستمعات الـmount السابق دفعة واحدة.
let salaryMountAbort = null;
// حارس أثناء الطلب: يمنع النقر أو Enter المزدوج من إرسال POST ثانٍ متزامن.
let salarySubmitInFlight = false;

// أقصى عدد دفعات للقرض. يجب أن يطابق max في حقل HTML و SALARY_ADVANCE_MAX_INSTALLMENTS
// في Code.gs، وكلاهما مضمون باختبار.
const SALARY_MAX_INSTALLMENTS = 10;

function salaryRequestId() {
    try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    } catch (e) { /* متصفح قديم */ }
    return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

async function handleSalaryPage() {
    const view = document.getElementById('view-salary');
    if (!view) return;

    if (salaryMountAbort) salaryMountAbort.abort();
    salaryMountAbort = new AbortController();
    const signal = salaryMountAbort.signal;

    const form = document.getElementById('salaryForm');
    const dateInput = document.getElementById('salDate');
    const employeeSelect = document.getElementById('salEmployee');
    const amountInput = document.getElementById('salAmount');
    // عند التركيز/النقر: تحديد كامل قيمة السلفة لتسهيل التعديل السريع
    if (amountInput && amountInput.dataset.selectAllBound !== '1') {
        amountInput.dataset.selectAllBound = '1';
        const selectAllAmount = () => {
            try {
                if (typeof amountInput.select === 'function') amountInput.select();
                if (typeof amountInput.setSelectionRange === 'function') {
                    const len = String(amountInput.value ?? '').length;
                    amountInput.setSelectionRange(0, len);
                }
            } catch (e) {}
        };
        amountInput.addEventListener('focus', selectAllAmount);
        amountInput.addEventListener('click', selectAllAmount);
    }
    const typeSelect = document.getElementById('salType');
    const installmentsInput = document.getElementById('salInstallments');
    const installmentsWrap = document.getElementById('salInstallmentsWrap');
    const notesInput = document.getElementById('salNotes');
    const submitBtn = form?.querySelector('[type="submit"]');
    const historyBody = document.getElementById('salHistoryBody');
    let editingAdvanceId = '';
    let editingRowIndex = 0;
    const totalBody = document.getElementById('salTotalBody');
    // لا تسمح لفشل عرض الإشعار بإيقاف بقية دورة الحفظ (تفريغ النموذج
    // وتحديث السجل). الاسم الصحيح المستخدم في بقية التطبيق هو showToast.
    const notify = (msg, isError = false) => {
        try {
            if (typeof window.showToast === 'function') {
                window.showToast(msg, isError);
                return;
            }
        } catch (toastError) {
            console.warn('تعذر عرض إشعار السلفة:', toastError);
        }
        const container = document.getElementById('toast-notification');
        const node = container?.querySelector('.toast-message');
        if (!container || !node) { console[isError ? 'error' : 'log'](msg); return; }
        node.textContent = msg;
        node.classList.toggle('error', isError);
        container.classList.add('show');
        setTimeout(() => container.classList.remove('show'), 3000);
    };

    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    const money = (n) => (typeof formatMoneyWithCurrency === 'function') ? formatMoneyWithCurrency(n, { minFrac: 0, maxFrac: 2 }) : ((Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 }) + ' ' + ((typeof getAppCurrencySymbol === 'function') ? getAppCurrencySymbol() : '$'));

    const currentUser = () => {
        try {
            if (typeof getStoredUser === 'function') return getStoredUser();
            return JSON.parse(localStorage.getItem('currentUser') || sessionStorage.getItem('currentUser') || 'null');
        } catch (e) { return null; }
    };

    const userSystemRole = () => {
        const user = currentUser() || {};
        const role = String(user.systemRole || user.role || '').trim().toLowerCase();
        return role === 'admin' || role === 'manager' ? role : 'user';
    };

    const isManagerOrAdmin = () => userSystemRole() === 'admin' || userSystemRole() === 'manager';

    // حقل «عدد الدفعات» يخصّ القرض فقط. إخفاؤه مع الأنواع الأخرى يمنع إرسال
    // قيمة لا معنى لها للخادم، ويمنع أيضاً أن يبقى الحقل مفعّلاً بلا سبب.
    function syncInstallmentsVisibility() {
        if (!installmentsWrap) return;
        const isLoan = String(typeSelect?.value || '').trim() === 'loan';
        installmentsWrap.classList.toggle('d-none', !isLoan);
        if (installmentsInput) installmentsInput.required = isLoan;
    }

    // «قرض» و«خصم» صلاحية إدارية: تُقلَّص القائمة لغير المدير/الإداري بدل تعطيل
    // الخيارين، لأن التعطيل يُبقيهما ظاهرين. الخادم يفرض نفس القيد لو استُدعي مباشرة.
    function applyTypePermissions() {
        if (!typeSelect) return;
        if (isManagerOrAdmin()) return;
        typeSelect.innerHTML = '<option value="advance">سلفة</option>';
        typeSelect.value = 'advance';
    }

    async function loadEmployees() {
        if (!employeeSelect) return;
        const canPickEmployee = isManagerOrAdmin();
        employeeSelect.disabled = !canPickEmployee;
        try {
            if (!canPickEmployee) {
                const user = currentUser() || {};
                const selfId = String(user.id || user.username || '').trim();
                const selfName = String(user.name || user.username || 'أنت').trim();
                employeeSelect.innerHTML = `<option value="${esc(selfId)}">${esc(selfName)}</option>`;
                return;
            }
            const result = await apiGet('getTeamOptions', {});
            const employees = Array.isArray(result?.options) ? result.options : [];
            if (!employees.length) {
                employeeSelect.innerHTML = '<option value="">لا يوجد موظفون في فريقك</option>';
                return;
            }
            employeeSelect.innerHTML = '<option value="">اختر الموظف...</option>' +
                employees.map(e => {
                    const value = String(e?.id || '').trim();
                    if (!value) return '';
                    return `<option value="${esc(value)}">${esc(e?.name || value)}</option>`;
                }).join('');
        } catch (e) {
            console.warn('تعذر تحميل الموظفين:', e);
            employeeSelect.innerHTML = '<option value="">تعذر تحميل الموظفين</option>';
        }
    }

    const salaryCacheKey = () => {
        const u = currentUser() || {};
        return `salaryAdvances::v2::${encodeURIComponent(String(u.id || u.username || 'anon'))}`;
    };
    const SALARY_CACHE_TTL_MS = 2 * 60 * 1000;
    let salaryLoadInFlight = null;
    async function loadHistory(force = false) {
        if (!historyBody) return [];
        const key = salaryCacheKey();
        let cached = null, timestamp = 0;
        try {
            const raw = localStorage.getItem(key);
            timestamp = Number(localStorage.getItem(key + ':ts') || 0);
            if (raw) cached = JSON.parse(raw);
        } catch (e) {}
        const hasCache = Array.isArray(cached);
        const isFresh = hasCache && timestamp > 0 && (Date.now() - timestamp) < SALARY_CACHE_TTL_MS;
        if (!force && hasCache) {
            window.__salaryAdvancesCache = cached;
            renderHistory(cached);
            if (isFresh || !navigator.onLine) return cached;
        }
        if (salaryLoadInFlight && !force) return salaryLoadInFlight;
        salaryLoadInFlight = (async () => {
            try {
                const result = await apiGet('getSalaryAdvances', {});
                if (!result || result.status !== 'success') throw new Error(result?.message || 'تعذر التحميل');
                const rows = Array.isArray(result.advances) ? result.advances : [];
                try {
                    localStorage.setItem(key, JSON.stringify(rows));
                    localStorage.setItem(key + ':ts', String(Date.now()));
                } catch (e) {}
                window.__salaryAdvancesCache = rows;
                renderHistory(rows);
                return rows;
            } catch (e) {
                if (hasCache) { renderHistory(cached); return cached; }
                historyBody.innerHTML = `<tr><td colspan="9" class="text-center text-danger">${esc(e.message || e)}</td></tr>`;
                return [];
            } finally {
                salaryLoadInFlight = null;
            }
        })();
        return salaryLoadInFlight;
    }

    function renderHistory(advances) {
        if (!historyBody) return;
        if (!advances.length) {
            historyBody.innerHTML = '<tr><td colspan="9" class="text-center text-muted py-4">لا توجد سلف مسجلة بعد.</td></tr>';
            renderTotals([]);
            return;
        }
            const canDecide = isManagerOrAdmin();
            historyBody.innerHTML = advances.map(a => {
                const isDeduction = a.type === 'deduction';
                const isLoan = a.type === 'loan';
                const badge = isDeduction
                    ? '<span class="badge bg-danger">خصم</span>'
                    : (isLoan ? '<span class="badge bg-warning text-dark">قرض</span>' : '<span class="badge bg-success">سلفة</span>');
                const installments = Number(a.installments) || 0;
                const installmentsCell = isLoan && installments > 0
                    ? `<span class="badge bg-info text-dark" dir="ltr">${installments}</span>`
                    : '<span class="text-muted">—</span>';
                const st = String(a.approvalStatus || 'approved').toLowerCase();
                let statusBadge = '<span class="badge bg-secondary">قيد المراجعة</span>';
                if (st === 'approved') statusBadge = '<span class="badge bg-success">معتمدة</span>';
                else if (st === 'rejected') statusBadge = '<span class="badge bg-danger">مرفوضة</span>';
                const reason = st === 'rejected' && a.rejectionReason
                    ? `<div class="small text-danger">سبب: ${esc(a.rejectionReason)}</div>`
                    : '';
                const idAttr = esc(a.id || '');
                const rowAttr = esc(String(a.rowIndex || ''));
                let actions = '';
                const canEditRow = canDecide || (st !== 'approved' && String(a.employeeId || '') === String((currentUser() || {}).id || ''));
                if (canEditRow) {
                    actions += `<button type="button" class="btn btn-sm btn-outline-primary sal-edit-btn" data-id="${idAttr}" data-row="${rowAttr}" title="تعديل"><i class="fa-solid fa-pen"></i></button> `;
                }
                if (canDecide && st === 'pending') {
                    actions += `
                        <button type="button" class="btn btn-sm btn-outline-success sal-approve-btn" data-id="${idAttr}" data-row="${rowAttr}" title="اعتماد"><i class="fa-solid fa-check"></i></button>
                        <button type="button" class="btn btn-sm btn-outline-warning sal-reject-btn" data-id="${idAttr}" data-row="${rowAttr}" title="رفض"><i class="fa-solid fa-xmark"></i></button>`;
                } else if (canDecide && st === 'rejected') {
                    actions += `<button type="button" class="btn btn-sm btn-outline-success sal-approve-btn" data-id="${idAttr}" data-row="${rowAttr}" title="اعتماد بعد الرفض"><i class="fa-solid fa-check"></i></button>`;
                }
                if (!actions.trim()) actions = '<span class="text-muted">—</span>';
                return `<tr>
                <td>${esc(a.date || '')}</td>
                <td>${esc(a.employeeName || '')}</td>
                <td>${badge}</td>
                <td dir="ltr">${money(a.amount)}</td>
                <td>${installmentsCell}</td>
                <td>${esc(a.notes || '')}${reason}</td>
                <td>${esc(a.createdByName || '')}${a.lastEditedBy ? `<div class="small text-muted">عدّلها: ${esc(a.lastEditedBy)}</div>` : ''}</td>
                <td>${statusBadge}</td>
                <td class="text-nowrap">${actions}</td>
            </tr>`;
            }).join('');
            bindSalaryDecisionButtons();
            // الأرصدة تعتمد فقط السجلات المعتمدة
            renderTotals(advances.filter(a => String(a.approvalStatus || 'approved').toLowerCase() === 'approved'));
    }

    
    async function approveSalaryHandler(id, rowIndex) {
        if (!confirm('اعتماد هذه السلفة؟')) return;
        try {
            const result = await apiPost('approveSalaryAdvance', {
                id,
                rowIndex: Number(rowIndex) || 0,
                approvedBy: (currentUser() || {}).name || ''
            });
            if (!result || result.status !== 'success') throw new Error(result?.message || 'تعذر الاعتماد');
            notify(result.message || 'تم الاعتماد.');
            await loadHistory();
        } catch (e) {
            notify(`تعذر الاعتماد: ${e.message || e}`, true);
        }
    }

    async function rejectSalaryHandler(id, rowIndex) {
        const reason = (window.prompt('سبب رفض السلفة:') || '').trim();
        if (!reason) { notify('يرجى كتابة سبب الرفض.', true); return; }
        try {
            const result = await apiPost('rejectSalaryAdvance', {
                id,
                rowIndex: Number(rowIndex) || 0,
                reason,
                rejectionBy: (currentUser() || {}).name || ''
            });
            if (!result || result.status !== 'success') throw new Error(result?.message || 'تعذر الرفض');
            notify(result.message || 'تم الرفض.');
            await loadHistory();
        } catch (e) {
            notify(`تعذر الرفض: ${e.message || e}`, true);
        }
    }

    function bindSalaryDecisionButtons() {
        if (!historyBody) return;
        historyBody.querySelectorAll('.sal-approve-btn').forEach(btn => {
            btn.addEventListener('click', () => approveSalaryHandler(btn.dataset.id, btn.dataset.row));
        });
        historyBody.querySelectorAll('.sal-reject-btn').forEach(btn => {
            btn.addEventListener('click', () => rejectSalaryHandler(btn.dataset.id, btn.dataset.row));
        });
        historyBody.querySelectorAll('.sal-edit-btn').forEach(btn => {
            btn.addEventListener('click', () => startEditSalary(btn.dataset.id, btn.dataset.row));
        });
    }

    function clearEditMode() {
        editingAdvanceId = '';
        editingRowIndex = 0;
        if (submitBtn) {
            submitBtn.innerHTML = '<i class="fa-solid fa-paper-plane me-1"></i> حفظ';
        }
        const cancelBtn = document.getElementById('salCancelEditBtn');
        if (cancelBtn) cancelBtn.classList.add('d-none');
    }

    async function startEditSalary(id, rowIndex) {
        const rows = Array.isArray(window.__salaryAdvancesCache) ? window.__salaryAdvancesCache : [];
        let row = rows.find(a => String(a.id || '') === String(id || ''));
        if (!row && Number(rowIndex) > 0) {
            row = rows.find(a => Number(a.rowIndex) === Number(rowIndex));
        }
        if (!row) {
            // أعد التحميل ثم حاول
            try {
                const result = await apiGet('getSalaryAdvances', {});
                const list = Array.isArray(result?.advances) ? result.advances : [];
                window.__salaryAdvancesCache = list;
                row = list.find(a => String(a.id || '') === String(id || ''));
            } catch (e) {}
        }
        if (!row) {
            notify('تعذر تحميل بيانات السلفة للتعديل.', true);
            return;
        }
        editingAdvanceId = String(row.id || id || '');
        editingRowIndex = Number(row.rowIndex || rowIndex) || 0;

        if (dateInput) dateInput.value = String(row.date || '').slice(0, 10);
        if (isManagerOrAdmin() && employeeSelect) {
            // تأكد من وجود الخيار
            const eid = String(row.employeeId || '');
            if (eid && ![...employeeSelect.options].some(o => o.value === eid)) {
                const opt = document.createElement('option');
                opt.value = eid;
                opt.textContent = row.employeeName || eid;
                employeeSelect.appendChild(opt);
            }
            employeeSelect.value = eid;
        }
        if (typeSelect) {
            typeSelect.value = row.type || 'advance';
            typeSelect.dispatchEvent(new Event('change'));
        }
        if (amountInput) amountInput.value = row.amount ?? '';
        if (notesInput) notesInput.value = row.notes || '';
        if (installmentsInput) {
            installmentsInput.value = row.type === 'loan' ? (row.installments || '') : '';
        }
        if (submitBtn) {
            submitBtn.innerHTML = '<i class="fa-solid fa-floppy-disk me-1"></i> حفظ التعديل';
        }
        let cancelBtn = document.getElementById('salCancelEditBtn');
        if (!cancelBtn && form) {
            cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.id = 'salCancelEditBtn';
            cancelBtn.className = 'btn btn-outline-secondary w-100 mt-2';
            cancelBtn.innerHTML = '<i class="fa-solid fa-xmark me-1"></i> إلغاء التعديل';
            cancelBtn.addEventListener('click', () => {
                clearEditMode();
                form.reset();
                if (!isManagerOrAdmin()) loadEmployees();
            });
            form.appendChild(cancelBtn);
        }
        if (cancelBtn) cancelBtn.classList.remove('d-none');
        form?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        notify('وضع التعديل: عدّل الحقول ثم اضغط «حفظ التعديل».');
    }

function renderTotals(advances) {
        if (!totalBody) return;
        const totals = {};
        advances.forEach(a => {
            const name = a.employeeName || 'غير معروف';
            if (!totals[name]) totals[name] = { name, total: 0 };
            const amount = Number(a.amount) || 0;
            totals[name].total += a.type === 'deduction' ? -amount : amount;
        });
        const list = Object.values(totals);
        if (!list.length) {
            totalBody.innerHTML = '<tr><td colspan="2" class="text-center text-muted py-3">لا توجد بيانات.</td></tr>';
            return;
        }
        totalBody.innerHTML = list.map(t => {
            const isNeg = t.total < 0;
            return `<tr>
                <td>${esc(t.name)}</td>
                <td class="${isNeg ? 'text-danger' : 'text-success'} fw-bold" dir="ltr">${money(t.total)}</td>
            </tr>`;
        }).join('');
    }

    async function submitHandler(e) {
        e.preventDefault();
        e.stopPropagation();
        // طلب جارٍ بالفعل: نتجاهل أي submit ثانٍ حتى ينتهي الأول.
        if (salarySubmitInFlight) return;
        if (form && !form.checkValidity()) { form.classList.add('was-validated'); return; }

        const user = currentUser();
        const employeeId = isManagerOrAdmin()
            ? String(employeeSelect?.value || '').trim()
            : String(user?.id || user?.username || '').trim();
        const amount = Number(amountInput?.value);
        let type = String(typeSelect?.value || 'advance').trim();
        // القرض والخصم للمدير/الإداري. القائمة مُقلَّصة أصلاً لمن لا يملك الصلاحية،
        // لكن إعادة الفحص هنا تُبطل أي قيمة تُحقن في العنصر من خارج الصفحة.
        if (!isManagerOrAdmin() && type !== 'advance') type = 'advance';
        const notes = String(notesInput?.value || '').trim();
        const date = String(dateInput?.value || '').trim();
        // الدفعات تُرسل مع القرض فقط؛ الخادم يتجاهلها للأنواع الأخرى.
        const installments = type === 'loan' ? Number(installmentsInput?.value) || 0 : 0;

        if (!employeeId) { notify('اختر الموظف أولاً.', true); return; }
        if (!Number.isFinite(amount) || amount <= 0) { notify('أدخل مبلغاً صحيحاً أكبر من صفر.', true); return; }
        if (type === 'loan' && (!Number.isInteger(installments) || installments < 1 || installments > SALARY_MAX_INSTALLMENTS)) {
            notify(`أدخل عدد دفعات صحيحاً للقرض (من 1 إلى ${SALARY_MAX_INSTALLMENTS}).`, true); return;
        }
        if (!date) { notify('اختر التاريخ أولاً.', true); return; }

        if (submitBtn) { submitBtn.disabled = true; submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> جاري الحفظ...'; }
        salarySubmitInFlight = true;
        try {
            const clientRequestId = salaryRequestId();
            const salPayload = editingAdvanceId ? {
                id: editingAdvanceId,
                rowIndex: editingRowIndex,
                employeeId,
                amount,
                type,
                notes,
                date,
                installments,
                clientRequestId
            } : { employeeId, amount, type, notes, date, installments, requestId: clientRequestId, clientRequestId };
            if (!navigator.onLine && typeof queueAppActionOffline === 'function') {
                const offlineAction = editingAdvanceId ? 'updateSalaryAdvance' : 'saveSalaryAdvance';
                await queueAppActionOffline(offlineAction, salPayload, { summary: `سلفة ${date} (${amount})` });
                notify('🔴 بدون إنترنت — تم حفظ السلفة محلياً وستُرسل تلقائياً عند عودة الاتصال.');
                clearEditMode();
                if (form) form.reset();
                return;
            }
            let result;
            if (editingAdvanceId) {
                result = await apiPost('updateSalaryAdvance', salPayload);
            } else {
                result = await apiPost('saveSalaryAdvance', salPayload);
            }
            if (!result || result.status !== 'success') throw new Error(result?.message || 'تعذر الحفظ');
            notify(result.message || (editingAdvanceId ? 'تم تعديل السلفة بنجاح.' : 'تم حفظ السلفة بنجاح.'));
            clearEditMode();
            try {
                const key = salaryCacheKey();
                localStorage.removeItem(key);
                localStorage.removeItem(key + ':ts');
            } catch (e) { /* تجاهل فشل التخزين المحلي */ }
            window.__salaryAdvancesCache = null;

            // تفريغ نموذج السلفة بعد نجاح الإرسال أو التعديل لجميع أنواع الحسابات.
            // لا يتم التفريغ عند فشل الحفظ، حتى لا يخسر المستخدم البيانات التي أدخلها.
            if (form) {
                form.reset();
                form.classList.remove('was-validated');

                // إعادة التاريخ إلى اليوم بعد reset لأن القيمة الافتراضية في HTML فارغة.
                if (dateInput) {
                    const now = new Date();
                    dateInput.value = now.getFullYear() + '-' +
                        String(now.getMonth() + 1).padStart(2, '0') + '-' +
                        String(now.getDate()).padStart(2, '0');
                }

                // حساب الموظف العادي لا يختار موظفاً آخر؛ أعد تحديد حسابه بعد reset.
                if (!isManagerOrAdmin() && employeeSelect) {
                    const user = currentUser() || {};
                    employeeSelect.value = String(user.id || user.username || '').trim();
                }
            }
            syncInstallmentsVisibility();
            // لا نُبقي زر الحفظ معطلاً بانتظار إعادة تحميل سجل السلف؛ قد يستغرق
            // تحديث الجدول وقتاً رغم أن الخادم أكد نجاح الكتابة بالفعل.
            loadHistory(true).catch(err => console.warn('تعذر تحديث سجل السلف بعد الحفظ:', err));
        } catch (err) {
            notify(`خطأ أثناء الحفظ: ${err.message || err}`, true);
        } finally {
            salarySubmitInFlight = false;
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.innerHTML = editingAdvanceId
                    ? '<i class="fa-solid fa-floppy-disk me-1"></i> حفظ التعديل'
                    : '<i class="fa-solid fa-paper-plane me-1"></i> حفظ';
            }
        }
    }

    form?.addEventListener('submit', submitHandler, { signal });
    typeSelect?.addEventListener('change', syncInstallmentsVisibility, { signal });
    applyTypePermissions();
    syncInstallmentsVisibility();

    const today = new Date();
    if (dateInput && !dateInput.value) {
        dateInput.value = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
    }

    await loadEmployees();
    await loadHistory();

    window.addEventListener('spaViewRevisited', async (event) => {
        if (event?.detail?.route && event.detail.route !== 'salary') return;
        if (event.detail?.allowRefresh === false) return;
        await Promise.allSettled([loadEmployees(), loadHistory()]);
    }, { signal });

    // V72: زر «تحديث البيانات» وتعديل الشيت ينتهيان في نفس الكاش، ولم تكن هذه
    // الشاشة تستمع له — فكانت الصفوف المعروضة ليست بين ما يُحدَّث.
    window.addEventListener('appDataRefreshed', async () => {
        await loadHistory();
    }, { signal });
}

if (typeof registerView === 'function') registerView('salary', handleSalaryPage);


window.addEventListener('hamwiCurrencyChanged', function(ev) {
  try {
    if (typeof applyCurrencyToDom === 'function') applyCurrencyToDom(ev && ev.detail && ev.detail.symbol);
    if (typeof loadSalaryAdvances === 'function') loadSalaryAdvances();
  } catch (e) {}
});
window.addEventListener('spaViewRevisited', function(ev) {
  if (ev && ev.detail && ev.detail.route === 'salary' && ev.detail.allowRefresh !== false && typeof refreshCurrencyFromReportSettings === 'function') {
    refreshCurrencyFromReportSettings();
  }
});
