// HAMWI — صفحة الإشعارات الداخلية
(function () {
    'use strict';
    const $ = id => document.getElementById(id);
    const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
    let inFlight = null;
    let lastLoadedAt = 0;
    let lastData = { notifications: [], unreadCount: 0 };
    const icons = {
        report: 'fa-file-lines', attendance: 'fa-clock', expense: 'fa-money-bill-transfer',
        advertising: 'fa-bullhorn', salary: 'fa-hand-holding-dollar', permissions: 'fa-user-shield', info: 'fa-circle-info'
    };
    const allowedRoutes = new Set(['reports','history','expenses','attendance','salary','ads','dashboard','exec-report','report-center','page-permissions','users','monthly-plan','movement']);

    function setBadge(count) {
        const badge = $('notificationsUnreadBadge');
        if (!badge) return;
        const n = Math.max(0, Number(count) || 0);
        badge.textContent = n > 99 ? '99+' : String(n);
        badge.classList.toggle('d-none', n === 0);
        const pageCount = $('notificationsPageUnread');
        if (pageCount) pageCount.textContent = String(n);
    }
    function formatDate(value) {
        if (!value) return '—';
        const d = new Date(value);
        return Number.isNaN(d.getTime()) ? escapeHtml(value) : d.toLocaleString('ar-LB', { dateStyle: 'medium', timeStyle: 'short' });
    }
    function render(list) {
        const wrap = $('notificationsList');
        if (!wrap) return;
        const items = Array.isArray(list) ? list : [];
        if (!items.length) {
            wrap.innerHTML = '<div class="text-center text-muted py-5"><i class="fa-regular fa-bell-slash fa-2x mb-2"></i><div>لا توجد إشعارات حتى الآن.</div></div>';
            return;
        }
        wrap.innerHTML = items.map(item => {
            const isRead = !!(item.isRead || item.read);
            const icon = icons[item.type] || icons.info;
            const route = allowedRoutes.has(String(item.route || '')) ? String(item.route) : '';
            return `<article class="notification-card border rounded-3 p-3 ${isRead ? 'bg-body-tertiary' : 'border-primary-subtle bg-primary bg-opacity-10'}" data-notification-id="${escapeHtml(item.id)}">
                <div class="d-flex align-items-start gap-3">
                    <div class="rounded-circle d-flex align-items-center justify-content-center flex-shrink-0 ${isRead ? 'bg-secondary-subtle text-secondary' : 'bg-primary-subtle text-primary'}" style="width:42px;height:42px"><i class="fa-solid ${icon}"></i></div>
                    <div class="flex-grow-1 min-w-0">
                        <div class="d-flex flex-wrap justify-content-between align-items-center gap-2">
                            <strong>${escapeHtml(item.title || 'إشعار')}</strong>
                            <small class="text-muted">${formatDate(item.createdAt)}</small>
                        </div>
                        <div class="mt-1 text-body-secondary">${escapeHtml(item.message || '')}</div>
                        ${item.senderName ? `<div class="small text-muted mt-2"><i class="fa-solid fa-user-pen me-1"></i>أرسل بواسطة: <strong>${escapeHtml(item.senderName)}</strong></div>` : ''}
                        <div class="d-flex flex-wrap gap-2 align-items-center mt-3">
                            ${!isRead ? `<button type="button" class="btn btn-sm btn-outline-primary" data-mark-read="${escapeHtml(item.id)}"><i class="fa-solid fa-check me-1"></i>تمييز كمقروء</button>` : '<span class="badge bg-secondary-subtle text-secondary">مقروء</span>'}
                            ${route ? `<button type="button" class="btn btn-sm btn-link text-decoration-none" data-open-route="${route}">فتح الصفحة المرتبطة <i class="fa-solid fa-arrow-left ms-1"></i></button>` : ''}
                        </div>
                    </div>
                </div>
            </article>`;
        }).join('');
        wrap.querySelectorAll('[data-mark-read]').forEach(btn => btn.addEventListener('click', () => markOne(btn.dataset.markRead, btn)));
        wrap.querySelectorAll('[data-open-route]').forEach(btn => btn.addEventListener('click', () => {
            const route = btn.dataset.openRoute;
            if (typeof userCanAccessAppPage === 'function' && !userCanAccessAppPage(getStoredUser(), route)) {
                window.showToast ? showToast('لا تملك صلاحية فتح هذه الصفحة.', true) : null;
                return;
            }
            if (typeof navigateTo === 'function') navigateTo(route);
        }));
    }
    function notifCacheStorageKey() {
        return typeof ownerScopedKey === 'function' ? ownerScopedKey('notificationsCache_v1') : 'notificationsCache_v1';
    }
    function notifReadIdsStorageKey() {
        return typeof ownerScopedKey === 'function' ? ownerScopedKey('notificationsReadIds_v1') : 'notificationsReadIds_v1';
    }
    function readLocalReadIds() {
        try {
            const set = new Set(JSON.parse(localStorage.getItem(notifReadIdsStorageKey()) || '[]'));
            set.delete('__ALL__'); // legacy flag: it hid every future notification on this device
            return set;
        } catch (e) { return new Set(); }
    }
    function writeLocalReadIds(set) {
        try { localStorage.setItem(notifReadIdsStorageKey(), JSON.stringify(Array.from(set))); } catch (e) {}
    }
    function applyOfflineReadState(list) {
        const readSet = readLocalReadIds();
        const readAll = readSet.has('__ALL__');
        const items = (Array.isArray(list) ? list : []).map(n => {
            const id = String(n.id || n.notificationId || '');
            const serverRead = !!(n.isRead === true || n.read === true || String(n.isRead || '').toLowerCase() === 'true');
            const isRead = !!(serverRead || readAll || (id && readSet.has(id)));
            return Object.assign({}, n, { id: id || n.id, read: isRead, isRead: isRead });
        });
        const unreadCount = items.reduce((acc, n) => acc + (n.isRead ? 0 : 1), 0);
        return { notifications: items, unreadCount };
    }
    async function fetchData(force) {
        if (inFlight) return inFlight;
        if (!force && lastLoadedAt && Date.now() - lastLoadedAt < 60000) return lastData;
        inFlight = (async () => {
            try {
                const result = await apiGet('getNotifications', { limit: 150, _refresh: 1 });
                if (!result || result.status !== 'success') throw new Error(result?.message || 'تعذر تحميل الإشعارات.');
                const srvList = Array.isArray(result.notifications) ? result.notifications : [];
                const readSet = readLocalReadIds();
                if (readSet.size > 0) {
                    const remaining = new Set();
                    readSet.forEach(rid => {
                        const found = srvList.find(n => String(n.id || '') === String(rid));
                        if (!found || !(found.isRead || found.read)) remaining.add(rid);
                    });
                    writeLocalReadIds(remaining);
                }
                const merged = applyOfflineReadState(srvList);
                lastData = merged;
                lastLoadedAt = Date.now();
                try { localStorage.setItem(notifCacheStorageKey(), JSON.stringify(merged.notifications)); } catch (e) {}
                setBadge(lastData.unreadCount);
                return lastData;
            } catch (err) {
                const cachedRaw = localStorage.getItem(notifCacheStorageKey());
                if (cachedRaw) {
                    const merged = applyOfflineReadState(JSON.parse(cachedRaw));
                    lastData = merged;
                    setBadge(lastData.unreadCount);
                    return lastData;
                }
                throw err;
            }
        })();
        try { return await inFlight; } finally { inFlight = null; }
    }
    async function load(force) {
        const status = $('notificationsStatus');
        const refresh = $('notificationsRefreshBtn');
        if (refresh) refresh.disabled = true;
        if (status) { status.className = 'small text-muted mb-3'; status.textContent = 'جارٍ تحميل الإشعارات...'; }
        try {
            const data = await fetchData(!!force);
            render(data.notifications);
            if (status) status.textContent = `تم تحميل ${data.notifications.length} إشعار. غير المقروء: ${data.unreadCount}.`;
            const allBtn = $('notificationsMarkAllBtn');
            if (allBtn) allBtn.disabled = data.unreadCount === 0;
        } catch (error) {
            if (status) { status.className = 'small text-danger mb-3'; status.textContent = error.message || 'تعذر تحميل الإشعارات.'; }
        } finally { if (refresh) refresh.disabled = false; }
    }
    async function markOne(id, btn) {
        if (!id || btn?.disabled) return;
        if (btn) btn.disabled = true;
        const readSet = readLocalReadIds();
        readSet.add(String(id));
        writeLocalReadIds(readSet);
        lastData.notifications = (lastData.notifications || []).map(n => {
            if (String(n.id || n.notificationId || '') === String(id)) {
                return Object.assign({}, n, { read: true, isRead: true });
            }
            return n;
        });
        lastData = applyOfflineReadState(lastData.notifications);
        render(lastData.notifications);
        setBadge(lastData.unreadCount);
        if (!navigator.onLine && typeof queueAppActionOffline === 'function') {
            await queueAppActionOffline('markNotificationRead', { id }, { summary: `قراءة إشعار ${id}` });
            return;
        }
        try {
            const result = await apiPost('markNotificationRead', { id });
            if (result?.status !== 'success') throw new Error(result?.message || 'تعذر تحديث الإشعار.');
            lastLoadedAt = 0;
            await load(true);
            if (typeof window.refreshNotificationBadge === 'function') window.refreshNotificationBadge(true);
        } catch (error) {
            if (btn) btn.disabled = false;
            const rollback = readLocalReadIds(); rollback.delete(String(id)); writeLocalReadIds(rollback);
            lastData = applyOfflineReadState(lastData.notifications.map(n => String(n.id) === String(id) ? Object.assign({}, n, { read: false, isRead: false }) : n));
            render(lastData.notifications); setBadge(lastData.unreadCount);
            const status = $('notificationsStatus');
            if (status) { status.className = 'small text-danger mb-3'; status.textContent = error.message || 'تعذر تحديث الإشعار.'; }
        }
    }
    async function markAll() {
        const btn = $('notificationsMarkAllBtn');
        if (!btn || btn.disabled) return;
        btn.disabled = true;
        const readSet = readLocalReadIds();
        const markedIds = lastData.notifications.filter(n => !n.isRead).map(n => String(n.id || ''));
        markedIds.forEach(rid => readSet.add(rid));
        writeLocalReadIds(readSet);
        lastData = applyOfflineReadState(lastData.notifications);
        render(lastData.notifications);
        setBadge(0);
        if (!navigator.onLine && typeof queueAppActionOffline === 'function') {
            await queueAppActionOffline('markAllNotificationsRead', {}, { summary: 'تحديد كل الإشعارات كمقروءة' });
            return;
        }
        try {
            const result = await apiPost('markAllNotificationsRead', {});
            if (result?.status !== 'success') throw new Error(result?.message || 'تعذر تمييز الإشعارات كمقروءة.');
            lastLoadedAt = 0;
            await load(true);
            if (typeof window.refreshNotificationBadge === 'function') window.refreshNotificationBadge(true);
        } catch (error) {
            const status = $('notificationsStatus');
            if (status) { status.className = 'small text-danger mb-3'; status.textContent = error.message || 'تعذر تحديث الإشعارات.'; }
            btn.disabled = false;
            const rollback = readLocalReadIds(); markedIds.forEach(rid => rollback.delete(rid)); writeLocalReadIds(rollback);
            lastData = applyOfflineReadState(lastData.notifications.map(n => markedIds.includes(String(n.id || '')) ? Object.assign({}, n, { read: false, isRead: false }) : n));
            render(lastData.notifications); setBadge(lastData.unreadCount);
        }
    }
    function handlePage() {
        const refresh = $('notificationsRefreshBtn');
        const all = $('notificationsMarkAllBtn');
        if (refresh && refresh.dataset.bound !== '1') { refresh.dataset.bound = '1'; refresh.addEventListener('click', () => load(true)); }
        if (all && all.dataset.bound !== '1') { all.dataset.bound = '1'; all.addEventListener('click', markAll); }
        load(false);
    }
    window.refreshNotificationBadge = async function (force) {
        const user = typeof getStoredUser === 'function' ? getStoredUser() : null;
        if (!user || typeof apiGet !== 'function') { setBadge(0); return; }
        try {
            const data = await fetchData(!!force);
            setBadge(data.unreadCount);
        } catch (e) { /* badge update must never block the shell */ }
    };
    if (typeof registerView === 'function') registerView('notifications', handlePage);
    window.addEventListener('spaViewRevisited', event => {
        if (event.detail?.route === 'notifications' && event.detail.allowRefresh !== false) load(false);
    });
})();
