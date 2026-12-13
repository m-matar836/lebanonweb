const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

const html = read('index.html');
const css = read('style.css');
const core = read('core.js');

test('header notification banners are gone from the page shell', () => {
  assert.doesNotMatch(html, /id="rejection-notices"/, 'rejection banner container must be removed');
  assert.doesNotMatch(html, /id="entry-feed-notices"/, 'team entry feed container must be removed');
});

test('notification checks bail out before any network request when their container is gone', () => {
  assert.match(
    core,
    /async function checkRejections\([^)]*\)\s*\{\s*\/\/[^\n]*\n\s*if \(!document\.getElementById\('rejection-notices'\)\) return;/,
    'checkRejections must exit before calling the API'
  );
  assert.match(
    core,
    /async function checkTeamEntryFeed\([^)]*\)\s*\{\s*\/\/[^\n]*\n\s*if \(!document\.getElementById\('entry-feed-notices'\)\) return;/,
    'checkTeamEntryFeed must exit before querying four sources'
  );
});

test('sidebar toggle is a styled button with two animated icons and no inline transform', () => {
  const button = html.match(/<button[^>]*id="sidebarToggle"[\s\S]*?<\/button>/);
  assert.ok(button, 'sidebarToggle button should exist');
  assert.match(button[0], /class="sidebar-toggle-btn"/);
  assert.match(button[0], /aria-expanded="false"/);
  assert.match(button[0], /aria-controls="app-sidebar"/);
  assert.match(button[0], /fa-bars/);
  assert.match(button[0], /fa-xmark/);
  assert.doesNotMatch(button[0], /style=/, 'button styling must live in style.css');
  assert.doesNotMatch(core, /sidebarToggle\.style\.transform/, 'no inline rotation is applied from JS');
});

test('logout button always renders the Arabic label inside it', () => {
  const button = html.match(/<button[^>]*id="logoutBtn"[\s\S]*?<\/button>/);
  assert.ok(button, 'logout button should exist');
  assert.match(button[0], /<span class="logout-label">تسجيل خروج<\/span>/);
});

test('mobile user controls live inside the sidebar footer', () => {
  assert.match(html, /id="welcomeMessageSidebar"/, 'sidebar welcome message should exist');
  assert.match(html, /id="darkModeToggleSidebar"/, 'sidebar dark-mode toggle should exist');
  assert.match(html, /id="logoutBtnSidebar"/, 'sidebar logout button should exist');
  assert.match(html, /class="sidebar-user-controls d-md-none"/, 'mobile-only wrapper must use d-md-none');
  assert.match(css, /\.app-topbar #welcomeMessage/, 'topbar welcome is hidden on mobile');
  assert.match(css, /\.app-topbar #logoutBtn/, 'topbar logout is hidden on mobile');
  assert.match(core, /welcomeMessageSidebar/, 'core.js must fill the sidebar welcome text');
  assert.match(core, /logoutBtnSidebar/, 'core.js must bind the sidebar logout button');
});

test('opening and closing the sidebar is class driven and accessible', () => {
  assert.match(core, /const setSidebarOpen = \(open\) => \{/);
  assert.match(core, /appSidebar\.classList\.toggle\('open', open\)/);
  assert.match(core, /sidebarToggle\.classList\.toggle\('is-open', open\)/);
  assert.match(core, /setAttribute\('aria-expanded', open \? 'true' : 'false'\)/);
  assert.match(core, /e\.key === 'Escape'/, 'Escape must close the drawer');
  assert.match(html, /id="sidebar-backdrop"/, 'click-outside backdrop must exist');
  assert.match(core, /sidebarBackdrop\.addEventListener\('click', \(\) => setSidebarOpen\(false\)\)/);
});

test('sidebar sits under the fixed topbar and does not shift the page content', () => {
  const sidebarRule = css.match(/\.app-sidebar \{[\s\S]*?\}/);
  assert.ok(sidebarRule, 'sidebar rule should exist');
  assert.match(sidebarRule[0], /top: 60px/);
  assert.match(sidebarRule[0], /height: calc\(100vh - 60px\)/);
  assert.match(css, /#view-root \{\s*margin-right: 0;/);
  assert.doesNotMatch(css, /\.app-topbar\.sidebar-open \{\s*right: 260px;/, 'topbar must stay in place');
  assert.doesNotMatch(css, /\.app-topbar\.sidebar-open \{\s*right: 100vw;/, 'topbar must not fly off-screen on mobile');
});

test('toggle button keeps the requested 38x38 / 12px primary look with a calm icon animation', () => {
  const toggle = css.match(/\.sidebar-toggle-btn \{[\s\S]*?\}/);
  assert.ok(toggle, 'toggle button rule should exist');
  assert.match(toggle[0], /width: 38px/);
  assert.match(toggle[0], /height: 38px/);
  assert.match(toggle[0], /border-radius: 12px/);
  assert.match(toggle[0], /var\(--gradient\)/);
  assert.match(css, /\.sidebar-toggle-btn\.is-open \.toggle-icon-bars \{[^}]*opacity: 0/);
  assert.match(css, /\.sidebar-toggle-btn\.is-open \.toggle-icon-close \{[^}]*opacity: 1/);
});
