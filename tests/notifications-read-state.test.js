const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'page-notifications.js'), 'utf8');

function setup(serverList, stored) {
  const store = Object.assign({}, stored);
  const els = {};
  const getEl = id => els[id] || (els[id] = {
    textContent: '', hidden: null, dataset: {},
    classList: { toggle(c, on) { els[id].hidden = !!on; } },
    addEventListener() {}, querySelectorAll() { return []; }
  });
  const calls = [];
  const win = { addEventListener() {} };
  const sandbox = {
    window: win,
    document: { getElementById: getEl },
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
    navigator: { onLine: true },
    ownerScopedKey: n => n,
    getStoredUser: () => ({ id: 'u1' }),
    registerView() {},
    apiGet(action, params) { calls.push({ action, params }); return Promise.resolve({ status: 'success', notifications: serverList }); }
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { timeout: 5000 });
  return { win, getEl, calls };
}
const unread = { id: 'N1', title: 't', isRead: false };

test('a notification the server already marked read does not count as unread', async () => {
  const env = setup([{ id: 'N1', isRead: true }], {});
  await env.win.refreshNotificationBadge(true);
  assert.equal(env.getEl('notificationsUnreadBadge').textContent, '0');
});

test('a locally marked notification stays read while the server catches up', async () => {
  const env = setup([unread], { notificationsReadIds_v1: JSON.stringify(['N1']) });
  await env.win.refreshNotificationBadge(true);
  assert.equal(env.getEl('notificationsUnreadBadge').textContent, '0');
});

test('legacy __ALL__ flag does not hide new notifications forever', async () => {
  const env = setup([unread], { notificationsReadIds_v1: JSON.stringify(['__ALL__']) });
  await env.win.refreshNotificationBadge(true);
  assert.equal(env.getEl('notificationsUnreadBadge').textContent, '1');
});

test('fetching notifications bypasses the service-worker stale API cache', async () => {
  const env = setup([unread], {});
  await env.win.refreshNotificationBadge(true);
  assert.ok(env.calls.length >= 1);
  assert.ok(env.calls.every(c => c.action === 'getNotifications' && c.params._refresh));
});
