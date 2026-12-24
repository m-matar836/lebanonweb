const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');const root=__dirname+'/..';
test('direct sales route, page module and workbook product catalog are included in app shell',()=>{const core=fs.readFileSync(path.join(root,'core.js'),'utf8'),html=fs.readFileSync(path.join(root,'index.html'),'utf8'),sw=fs.readFileSync(path.join(root,'service-worker.js'),'utf8');assert.match(core,/'direct-sales': 'view-direct-sales'/);assert.match(html,/id="view-direct-sales"/);assert.match(html,/page-direct-sales\.js/);assert.match(sw,/page-direct-sales\.js/);assert.match(sw,/direct-sales-products\.json/);});
test('direct sales final save is authenticated and permission-gated in Apps Script',()=>{const gs=fs.readFileSync(path.join(root,'Code.gs'),'utf8');assert.match(gs,/case "saveDirectSalesReport"/);assert.match(gs,/saveDirectSalesReport:\['direct-sales'\]/);assert.match(gs,/function saveDirectSalesReport_\(payload, emp\)/);assert.match(gs,/DirectSalesReports/);});

test('direct sales supports per-payment notes and multiple itemized petty expenses',()=>{const js=fs.readFileSync(path.join(root,'page-direct-sales.js'),'utf8'),html=fs.readFileSync(path.join(root,'index.html'),'utf8');assert.match(js,/ds-pay-notes/);assert.match(js,/notes:x\.querySelector\('\.ds-pay-notes'\)/);assert.match(js,/dsExpensesLines.*ds-exp-name/s);assert.match(html,/id="dsExpensesLines"/);assert.match(html,/id="dsAddExpense"/);});
test('direct sales reads current product prices from the Products data cache',()=>{const js=fs.readFileSync(path.join(root,'page-direct-sales.js'),'utf8');assert.match(js,/await getDbData\(\)/);assert.match(js,/db\?\.products/);assert.match(js,/getInitialData',\{v:APP_DB_VERSION\}/);assert.match(js,/sheetProducts\.map/);assert.match(js,/masterProductPrices\.get/);});

test('tasting issued quantity is calculated as withdraw minus returned',()=>{const js=fs.readFileSync(path.join(root,'page-direct-sales.js'),'utf8');assert.match(js,/dt-issued[^>]*required readonly/);assert.match(js,/Math\.max\(0,\(Number\(tr\.querySelector\('\.dt-withdraw'\)\.value\)\|\|0\)-\(Number\(tr\.querySelector\('\.dt-return'\)\.value\)\|\|0\)\)/);});
test('direct promotion and direct sale event is removed from regular reports',()=>{const html=fs.readFileSync(path.join(root,'index.html'),'utf8');assert.doesNotMatch(html,/<option value="ترويج وبيع مباشر">/);assert.match(html,/id="view-direct-sales"/);});

test('direct sales dropdown catalog is built from fresh Products sheet names with workbook code/unit fallback',()=>{const js=fs.readFileSync(path.join(root,'page-direct-sales.js'),'utf8');assert.match(js,/apiGet\('getInitialData',\{v:APP_DB_VERSION\}\)/);assert.match(js,/localByName\.get\(key\)/);assert.match(js,/catalog=sheetProducts\.map/);});
test('coordinators with authenticated report-page access can add Locations; client-supplied role is not trusted',()=>{const gs=fs.readFileSync(path.join(root,'Code.gs'),'utf8');assert.match(gs,/response = addLocation\(payload, emp\)/);assert.match(gs,/function addLocation\(payload, emp\)/);assert.match(gs,/assertPagePermissionForAction_\('POST', action, emp\)/);assert.doesNotMatch(gs,/صلاحية إضافة المواقع متاحة للإداري \(admin\) فقط/);});

test('direct sales product rows support searchable selection and USB/camera barcode readers',()=>{const js=fs.readFileSync(path.join(root,'page-direct-sales.js'),'utf8'),html=fs.readFileSync(path.join(root,'index.html'),'utf8');assert.match(js,/select2\(\{theme:'bootstrap-5'/);assert.match(js,/chooseProductByBarcode/);assert.match(js,/Html5Qrcode/);assert.match(js,/dsBarcodeInput.*keydown/s);assert.match(html,/id="dsBarcodeInput"/);assert.match(html,/id="dsBarcodeCamera"/);assert.match(html,/إضافة مادة أخرى/);});
test('direct sales product loading prefers local cache and avoids forced full refresh on page open',()=>{const js=fs.readFileSync(path.join(root,'page-direct-sales.js'),'utf8');assert.match(js,/let db=null;try\{db=await getDbData\(\)/);assert.doesNotMatch(js,/getInitialData',\{forceRefresh:1/);});

test('direct sales draft persists on page close and restores created sections', () => {
  const directSales = fs.readFileSync(path.join(root, 'page-direct-sales.js'), 'utf8');
  assert.ok(directSales.includes("window.addEventListener('pagehide'"));
  assert.ok(directSales.includes("document.addEventListener('visibilitychange'"));
  assert.ok(directSales.includes('const sections=directSalesSections.map'));
  assert.ok(directSales.includes("(d.sections||[]).forEach(sec=>") && directSales.includes("createNextPriceSection()"));
});

test('base direct-sales rows are initialized after Products load and use master prices', () => {
  const directSales = fs.readFileSync(path.join(root, 'page-direct-sales.js'), 'utf8');
  assert.ok(directSales.includes('indexProductPrice(merged,merged.price)'));
  assert.ok(directSales.includes("$('dsSalesTable').querySelector('tbody').innerHTML=''"));
  assert.ok(directSales.includes("productPrice(p)"));
});


test('direct sales submission cumulatively appends tasting, promoter and report info sheets and auto-creates them', () => {
  const server = fs.readFileSync(path.join(root, 'Code.gs'), 'utf8');
  assert.ok(server.includes("ensureDirectSalesLineSheet_('DirectSales_TastingExpenses'"));
  assert.ok(server.includes("ensureDirectSalesLineSheet_('DirectSales_Promoters'"));
  assert.ok(server.includes("ensureDirectSalesLineSheet_('DirectSales_ReportInfo'"));
  assert.ok(server.includes("tastingSheet.getRange(tastingSheet.getLastRow()+1"));
  assert.ok(server.includes("promotersSheet.getRange(promotersSheet.getLastRow()+1"));
  assert.ok(server.includes("reportInfoSheet.appendRow"));
  assert.ok(server.includes("aSheet.insertSheet(name)"));
});
