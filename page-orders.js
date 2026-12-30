// ===================================================================
//   صفحة الطلبيات — محافظة + بيان + منفّذ + مواد (بيع/تذوق)
// ===================================================================
async function handleOrdersPage() {
  const view = document.getElementById('view-orders');
  if (!view) return;

  const user = JSON.parse(localStorage.getItem('currentUser') || sessionStorage.getItem('currentUser') || 'null');
  if (!user) return;

  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const role = String(user.role || user.systemRole || '').trim().toLowerCase();
  const isMgr = role === 'admin' || role === 'manager';

  const govSelect = document.getElementById('ordGovernorate');
  const statementInput = document.getElementById('ordStatement');
  const executorSelect = document.getElementById('ordExecutor');
  const itemsBody = document.getElementById('ordItemsBody');
  const addProductsBtn = document.getElementById('ordAddProductsBtn');
  const saveBtn = document.getElementById('ordSaveBtn');
  const statusEl = document.getElementById('ordStatus');
  const historyBody = document.getElementById('ordHistoryBody');
  const modalEl = document.getElementById('ordProductModal');
  const searchInput = document.getElementById('ordProductSearch');
  const modalTbody = document.querySelector('#ordProductTable tbody');
  const addSelectedBtn = document.getElementById('ordAddSelectedBtn');

  const notify = (msg, isErr) => {
    if (statusEl) {
      statusEl.textContent = msg || '';
      statusEl.className = 'small mt-2 ' + (isErr ? 'text-danger' : 'text-success');
    }
  };

  const isTasting = (cat) => /(تذوق|tast|sampl)/i.test(String(cat || ''));
  const isSale = (cat) => /(بيع|بيعه|sale|sell)/i.test(String(cat || ''));

  // ---- governorates from locations ----
  let products = [];
  try {
    const db = typeof getDbData === 'function' ? await getDbData() : (window.appData || null);
    const locs = db?.locations || [];
    const set = new Set();
    (Array.isArray(locs) ? locs : []).forEach((l) => {
      const g = String(l.gov || l.governorate || l.city || '').trim();
      if (g) set.add(g);
    });
    if (govSelect) {
      const current = govSelect.value;
      govSelect.innerHTML = '<option value="">اختر المحافظة...</option>' +
        [...set].sort((a, b) => a.localeCompare(b, 'ar')).map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join('');
      if (current) govSelect.value = current;
    }
    // products: keep name+category as distinct rows
    const seen = new Set();
    Object.values(db?.products || {}).flat().forEach((p) => {
      if (!p || !p.name) return;
      const name = String(p.name).trim();
      const category = String(p.category || '').trim();
      const key = name.toLowerCase() + '\t' + category.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      products.push({
        name,
        category,
        unit: String(p.unit || 'قطعة'),
        barcode: String(p.barcode || ''),
        price: Number(p.price) || 0
      });
    });
  } catch (e) {
    console.warn('orders load locations/products', e);
  }

  // ---- executor dropdown ----
  const fillExecutor = async () => {
    if (!executorSelect) return;
    if (!isMgr) {
      const selfId = String(user.id || '');
      const selfName = String(user.name || user.username || '');
      executorSelect.innerHTML = `<option value="${esc(selfId)}">${esc(selfName)}</option>`;
      executorSelect.value = selfId;
      executorSelect.disabled = true;
      return;
    }
    executorSelect.disabled = false;
    try {
      const res = await apiGet('getTeamOptions', {});
      const opts = Array.isArray(res?.options) ? res.options : [];
      executorSelect.innerHTML = '<option value="">اختر المنفّذ...</option>' +
        opts.map((e) => `<option value="${esc(e.id)}">${esc(e.name || e.id)}</option>`).join('');
      // default self
      if ([...executorSelect.options].some((o) => o.value === String(user.id))) {
        executorSelect.value = String(user.id);
      }
    } catch (e) {
      executorSelect.innerHTML = `<option value="${esc(user.id)}">${esc(user.name || '')}</option>`;
    }
  };
  await fillExecutor();

  // ---- items table ----
  const addItemRow = (product) => {
    if (!itemsBody) return;
    const existing = [...itemsBody.querySelectorAll('tr')].find(
      (tr) => tr.dataset.name === product.name && tr.dataset.category === (product.category || '')
    );
    if (existing) {
      const qty = existing.querySelector('.ord-qty');
      if (qty) qty.value = String((Number(qty.value) || 0) + 1);
      return;
    }
    const tr = document.createElement('tr');
    tr.dataset.name = product.name;
    tr.dataset.category = product.category || '';
    tr.innerHTML = `
      <td>${esc(product.name)}${product.category ? ` <span class="badge bg-secondary">${esc(product.category)}</span>` : ''}</td>
      <td class="ord-unit">${esc(product.unit || 'قطعة')}</td>
      <td><input type="number" min="0.01" step="any" class="form-control form-control-sm ord-qty" value="1"></td>
      <td class="text-center"><button type="button" class="btn btn-sm btn-outline-danger ord-remove"><i class="fa-solid fa-trash"></i></button></td>`;
    tr.querySelector('.ord-remove').addEventListener('click', () => tr.remove());
    itemsBody.appendChild(tr);
  };

  const readItems = () => [...(itemsBody?.querySelectorAll('tr') || [])].map((tr) => ({
    name: tr.dataset.name,
    category: tr.dataset.category || '',
    unit: tr.querySelector('.ord-unit')?.textContent?.trim() || 'قطعة',
    quantity: Number(tr.querySelector('.ord-qty')?.value) || 0
  })).filter((x) => x.name && x.quantity > 0);

  // ---- product modal (sale materials primarily, show all with category) ----
  const populateModal = () => {
    if (!modalTbody) return;
    const q = String(searchInput?.value || '').toLowerCase().trim();
    // Prefer sale products; still show tasting with badge
    const list = products.filter((p) => !q || p.name.toLowerCase().includes(q) || String(p.category).toLowerCase().includes(q));
    modalTbody.innerHTML = list.map((p) => `
      <tr>
        <td><div class="form-check"><input class="form-check-input ord-check" type="checkbox" data-name="${esc(p.name)}" data-category="${esc(p.category)}" data-unit="${esc(p.unit || 'قطعة')}" style="pointer-events:none;"></div></td>
        <td>${esc(p.name)}</td>
        <td>${esc(p.category || '—')}</td>
        <td>${esc(p.unit || 'قطعة')}</td>
      </tr>`).join('') || '<tr><td colspan="4" class="text-center text-muted">لا توجد مواد</td></tr>';
  };

  addProductsBtn?.addEventListener('click', () => {
    if (searchInput) searchInput.value = '';
    populateModal();
    if (modalEl && window.bootstrap) bootstrap.Modal.getOrCreateInstance(modalEl).show();
  });
  searchInput?.addEventListener('input', populateModal);
  modalTbody?.addEventListener('click', (e) => {
    const tr = e.target.closest('tr');
    if (!tr) return;
    const cb = tr.querySelector('.ord-check');
    if (cb) cb.checked = !cb.checked;
  });
  addSelectedBtn?.addEventListener('click', () => {
    modalTbody?.querySelectorAll('.ord-check:checked').forEach((cb) => {
      addItemRow({
        name: cb.dataset.name,
        category: cb.dataset.category || '',
        unit: cb.dataset.unit || 'قطعة'
      });
    });
    if (modalEl && window.bootstrap) bootstrap.Modal.getOrCreateInstance(modalEl).hide();
  });

  // ---- save ----
  saveBtn?.addEventListener('click', async () => {
    const governorate = String(govSelect?.value || '').trim();
    const statement = String(statementInput?.value || '').trim();
    const executorId = String(executorSelect?.value || '').trim();
    const executorName = executorSelect?.selectedOptions?.[0]?.textContent?.trim() || '';
    const items = readItems();
    if (!governorate) { notify('اختر المحافظة.', true); return; }
    if (!statement) { notify('أدخل بيان الطلبية.', true); return; }
    if (!executorId && !executorName) { notify('اختر منفّذ الطلبية.', true); return; }
    if (!items.length) { notify('أضف مادة واحدة على الأقل.', true); return; }

    saveBtn.disabled = true;
    const original = saveBtn.innerHTML;
    saveBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> جاري الحفظ...';
    try {
      const res = await apiPost('saveOrder', { governorate, statement, executorId, executorName, items });
      if (!res || res.status !== 'success') throw new Error(res?.message || 'تعذر الحفظ');
      notify(res.message || 'تم حفظ الطلبية.');
      if (statementInput) statementInput.value = '';
      if (itemsBody) itemsBody.innerHTML = '';
      await loadHistory();
    } catch (e) {
      notify(e.message || String(e), true);
    } finally {
      saveBtn.disabled = false;
      saveBtn.innerHTML = original;
    }
  });

  // ---- history ----
  function exportOrderExcel(order) {
    const rows = [
      ['رقم الطلبية', order.id || ''],
      ['التاريخ', order.createdAt || ''],
      ['المحافظة', order.governorate || ''],
      ['البيان', order.statement || ''],
      ['المنفّذ', order.executorName || ''],
      ['أُنشئت بواسطة', order.createdByName || ''],
      [],
      ['المادة', 'التصنيف', 'الوحدة', 'الكمية']
    ];
    (order.items || []).forEach((it) => {
      rows.push([it.name || '', it.category || '', it.unit || 'قطعة', it.quantity ?? '']);
    });
    const table = rows.map((r) => '<tr>' + r.map((c) => '<td>' + String(c ?? '').replace(/</g, '&lt;') + '</td>').join('') + '</tr>').join('');
    const htmlDoc = `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body dir="rtl"><table border="1">${table}</table></body></html>`;
    const blob = new Blob(['\ufeff', htmlDoc], { type: 'application/vnd.ms-excel;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `طلبية-${order.governorate || 'order'}-${(order.id || Date.now()).toString().slice(-8)}.xls`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { try { URL.revokeObjectURL(url); a.remove(); } catch (e) {} }, 500);
  }

  async function loadHistory() {
    if (!historyBody) return;
    historyBody.innerHTML = '<tr><td colspan="7" class="text-center text-muted"><i class="fa-solid fa-spinner fa-spin"></i></td></tr>';
    try {
      const res = await apiGet('getOrders', {});
      const list = Array.isArray(res?.orders) ? res.orders : [];
      if (!list.length) {
        historyBody.innerHTML = '<tr><td colspan="7" class="text-center text-muted">لا توجد طلبيات بعد</td></tr>';
        return;
      }
      // خزّن للزر تصدير
      window.__ordersHistoryCache = list;
      historyBody.innerHTML = list.map((o, idx) => {
        const itemsSummary = (o.items || []).map((it) => {
          const unit = it.unit || 'قطعة';
          return `${esc(it.name)} <span class="text-muted">(${esc(unit)})</span> × <strong>${esc(it.quantity)}</strong>`;
        }).join('<br>');
        return `<tr>
          <td dir="ltr">${esc(o.createdAt)}</td>
          <td>${esc(o.governorate)}</td>
          <td>${esc(o.statement)}</td>
          <td>${esc(o.executorName)}</td>
          <td class="small">${itemsSummary}</td>
          <td>${esc(o.createdByName)}</td>
          <td class="text-center">
            <button type="button" class="btn btn-sm btn-outline-success ord-export-btn" data-idx="${idx}" title="تصدير Excel">
              <i class="fa-solid fa-file-excel"></i>
            </button>
          </td>
        </tr>`;
      }).join('');
      historyBody.querySelectorAll('.ord-export-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const i = Number(btn.dataset.idx);
          const order = (window.__ordersHistoryCache || [])[i];
          if (order) exportOrderExcel(order);
        });
      });
    } catch (e) {
      historyBody.innerHTML = `<tr><td colspan="7" class="text-center text-danger">${esc(e.message || e)}</td></tr>`;
    }
  }
  await loadHistory();
  window.addEventListener('appDataRefreshed', () => { fillExecutor(); loadHistory(); });
}

if (typeof registerView === 'function') registerView('orders', handleOrdersPage);
