const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const root = path.join(__dirname, '..');
const code = fs.readFileSync(path.join(root, 'Code.gs'), 'utf8');
const start = code.indexOf('function execSlidesNormalizeHex_');
const end = code.indexOf('function generateExecutiveGoogleSlides_');
assert.ok(start >= 0 && end > start, 'Smart Slides engine source block must exist');

function makeSlidesSandbox() {
  const presentations = [];
  const noopChain = { setFontFamily(){return this;}, setFontSize(){return this;}, setForegroundColor(){return this;}, setBold(){return this;}, setParagraphAlignment(){return this;} };
  class MockShape {
    constructor(text='') { this.text = text; this.fill = {setSolidFill(){}}; this.border = {setTransparent(){}}; }
    getFill(){ return this.fill; }
    getBorder(){ return this.border; }
    getText(){
      const self = this;
      return { setText(v){self.text=String(v);}, asString(){return self.text;}, getTextStyle(){return Object.create(noopChain);}, getParagraphStyle(){return Object.create(noopChain);} };
    }
    remove(){ this.removed = true; }
  }
  class MockSlide {
    constructor(){ this.elements=[]; this.background={setSolidFill(){}}; }
    getPageElements(){ return this.elements; }
    getBackground(){ return this.background; }
    insertShape(type,x,y,w,h){ const sh=new MockShape(); sh.geometry={type,x,y,w,h}; this.elements.push(sh); return sh; }
    getShapes(){ return this.elements; }
    getTables(){ return []; }
  }
  class MockPresentation {
    constructor(name){ this.name=name; this.slides=[new MockSlide()]; this.closed=false; presentations.push(this); }
    getSlides(){ return this.slides; }
    appendSlide(){ const s=new MockSlide(); this.slides.push(s); return s; }
    saveAndClose(){ this.closed=true; }
    getId(){ return 'mock-presentation-id'; }
  }
  const sandbox = {
    SlidesApp: {
      ShapeType: { RECTANGLE:'RECTANGLE', ROUND_RECTANGLE:'ROUND_RECTANGLE', TEXT_BOX:'TEXT_BOX' },
      PredefinedLayout: { BLANK:'BLANK' },
      ParagraphAlignment: { CENTER:'CENTER', START:'START', END:'END' },
      create(name){ return new MockPresentation(name); }
    },
    DriveApp: {},
    marketingInsertAdImage_(){ return false; },
    presentations
  };
  vm.createContext(sandbox);
  vm.runInContext(code.slice(start, end), sandbox, {timeout: 5000});
  return sandbox;
}

test('normalizes safe colors and rejects invalid custom colors', () => {
  const s=makeSlidesSandbox();
  assert.equal(s.execSlidesNormalizeHex_('#12abEF','#000000'),'#12ABEF');
  assert.equal(s.execSlidesNormalizeHex_('url(javascript:bad)','#123456'),'#123456');
});

test('chunks large slide tables into stable pages', () => {
  const s=makeSlidesSandbox();
  const rows=Array.from({length:23},(_,i)=>i);
  const chunks=s.execSlidesChunkRows_(rows,10);
  assert.deepEqual(Array.from(chunks,x=>x.length),[10,10,3]);
});

test('normalizes only supported slide sections', () => {
  const s=makeSlidesSandbox();
  assert.deepEqual(Array.from(s.execSlidesNormalizeSections_(['summary','ads','geography','summary'])),['summary','geography']);
  assert.ok(s.execSlidesNormalizeSections_(null).includes('advertising'));
});

test('adaptive builder expands slides automatically for growing reports', () => {
  const s=makeSlidesSandbox();
  const geoRows=Array.from({length:23},(_,i)=>({label:'منطقة '+(i+1),value:i+1}));
  const mallRows=Array.from({length:13},(_,i)=>['1 كغ','مول '+i,'حملة','منسق','$10']);
  const fieldRows=Array.from({length:12},(_,i)=>['2 وحدة','10%','1 كغ','نقطة '+i,'حملة','منسق','$5']);
  const result=s.buildAdaptiveExecutiveSlides_({
    presentationTitle:'تقرير اختبار ديناميكي', periodLabel:'أسبوعي تجريبي', dateFrom:'2026-12-01',dateTo:'2026-12-07',
    kpiPoints:'23',kpiCash:'500 USD',kpiWeight:'130',kpiTasting:'72',
    geoRows, mallPointRows:mallRows, fieldPointRows:fieldRows,
    insights:['استنتاج أول','استنتاج ثان'],
    revenueRows:[{label:'المولات',value:300},{label:'الترويج',value:200}]
  },'weekly',{theme:'navy',density:'compact',sections:['summary','geography','revenue','mallPoints','fieldPoints','insights']},null,'');
  assert.equal(result.presentationId,'mock-presentation-id');
  assert.ok(result.slideCount >= 10, 'Expected dynamic pagination to create extra slides');
  assert.equal(result.theme,'كحلي وفيروزي');
  assert.equal(s.presentations[0].closed,true);
});

test('adaptive builder respects selected sections', () => {
  const s=makeSlidesSandbox();
  const result=s.buildAdaptiveExecutiveSlides_({presentationTitle:'ملخص',periodLabel:'يومي',kpiPoints:'1',kpiCash:'10 USD'},'daily',{sections:['summary']},null,'');
  // cover + summary + closing
  assert.equal(result.slideCount,3);
});

test('adaptive builder includes advertising performance and image appendix when requested', () => {
  const s=makeSlidesSandbox();
  const marketingData={
    summary:{adCount:25,campaignCount:4,adSpendUSD:1250,reach:8000,impressions:15000,engagement:900,clicks:350},
    adsByType:[{name:'رقمي',adCount:15},{name:'مولات',adCount:10}],
    adsRows:[],
    qualityWarnings:['تنبيه جودة تجريبي']
  };
  const result=s.buildAdaptiveExecutiveSlides_({presentationTitle:'تقرير إعلاني',periodLabel:'شهري',dateFrom:'2026-11-01',dateTo:'2026-11-30'},'monthly',{sections:['advertising','quality']},marketingData,'');
  assert.ok(result.slideCount >= 4);
  const texts=s.presentations[0].slides.flatMap(slide=>slide.elements.map(el=>String(el.text||''))).join('\n');
  assert.match(texts,/الوصول: غير مدخل/);
});

test('fixed template token mapping replaces text without fixed shape indices', () => {
  const s=makeSlidesSandbox();
  let current='نقاط {{KPI_POINTS}} | مبيعات {{KPI_CASH}}';
  const shape={getText(){return {asString(){return current;},setText(v){current=String(v);}};}};
  const slide={getShapes(){return [shape];},getTables(){return [];}};
  const deck={getSlides(){return [slide];}};
  s.execSlidesFillTemplateTokens_(deck,{kpiPoints:17,kpiCash:'250 USD'});
  assert.equal(current,'نقاط 17 | مبيعات 250 USD');
});

test('front-end defaults to adaptive mode and exposes design controls', () => {
  const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
  const js=fs.readFileSync(path.join(root,'page-exec-report.js'),'utf8');
  assert.match(html,/id="execSlidesMode"[\s\S]*?value="adaptive" selected/);
  assert.match(html,/id="execSlidesTheme"/);
  assert.match(html,/id="execSlidesAccentColor"/);
  assert.match(js,/mode:\s*slidesMode/);
  assert.match(js,/mallPointRows:/);
  assert.match(js,/fieldPointRows:/);
  assert.match(js,/campaignFilter: collectExecOptions\(\)\.campaignFilter/);
  assert.match(js,/approvalFilter: collectExecOptions\(\)\.approvalFilter/);
});

test('empty data sections are skipped instead of creating blank slides', () => {
  const s=makeSlidesSandbox();
  const result=s.buildAdaptiveExecutiveSlides_({
    presentationTitle:'تقرير بلا بيانات', periodLabel:'يومي', dateFrom:'2026-12-10', dateTo:'2026-12-10',
    kpiPoints:0, kpiCash:'0 USD', kpiWeight:0, kpiTasting:0,
    geoRows:[], revenueRows:[], weightRows:[], mallPointRows:[], fieldPointRows:[], brandRows:[], insights:[]
  },'daily',{sections:['summary','comparison','charts','geography','revenue','weights','mallPoints','fieldPoints','brands','insights','competitor','expenses','advertising','quality','annual']},
  {summary:{reportCount:0,adCount:0,competitorSalesUSD:0,competitorSalesQuantity:0},byCompetitorProduct:[],adsByType:[],adsRows:[],qualityWarnings:[],operatingExpenses:{rows:[],approvedUSD:0,draftUSD:0,rejectedUSD:0}},'');
  assert.equal(result.slideCount,2,'Only the cover and closing slide should remain when all optional sections are empty');
});

test('adaptive design layouts create distinct layouts and select chart visuals', () => {
  const s=makeSlidesSandbox();
  const data={
    presentationTitle:'تحليل HAMWI',periodLabel:'شهري',dateFrom:'2026-11-01',dateTo:'2026-11-30',
    kpiPoints:8,kpiCash:'1,250 USD',kpiWeight:125,kpiTasting:45,
    revenueRows:[{label:'المولات',value:800},{label:'الترويج',value:450}],
    geoRows:[{label:'بيروت',value:5},{label:'جبل لبنان',value:3}]
  };
  const design={layout:'analytics',theme:'navy',density:'compact',sections:['charts'],includeCharts:true};
  const result=s.buildAdaptiveExecutiveSlides_(data,'monthly',design,{byProduct:[{name:'بن الحموي',salesUSD:650},{name:'سيتي كافيه',salesUSD:400}],adsByType:[{name:'رقمي',adCount:9},{name:'مولات',adCount:3}]},'');
  assert.equal(result.layout,'analytics');
  assert.ok(result.slideCount>=6,'Revenue, geography, product and ad charts should be generated');
  const text=s.presentations[0].slides.flatMap(slide=>slide.elements.map(el=>String(el.text||''))).join('\n');
  assert.match(text,/مقارنة الإيرادات حسب المسار/);
  assert.match(text,/النشاط حسب المحافظة/);
  assert.match(text,/أعلى المنتجات مبيعًا/);
  assert.match(text,/الإعلانات حسب النوع/);
});

test('custom comparison slide displays two selected periods and omits all-zero rows', () => {
  const s=makeSlidesSandbox();
  const comparison={
    labelA:'يناير 2025',labelB:'يناير 2026',
    rows:[
      {label:'المبيعات النقدية',valueA:100,valueB:150,changePct:50},
      {label:'الإعلانات',valueA:0,valueB:0,changePct:0},
      {label:'نقاط الترويج',valueA:4,valueB:6,changePct:50}
    ]
  };
  const result=s.buildAdaptiveExecutiveSlides_({presentationTitle:'مقارنة',periodLabel:'مقارنة مخصصة'},'monthly',{sections:['comparison']},null,'',comparison);
  assert.equal(result.slideCount,3);
  const text=s.presentations[0].slides.flatMap(slide=>slide.elements.map(el=>String(el.text||''))).join('\n');
  assert.match(text,/يناير 2025/);
  assert.match(text,/يناير 2026/);
  assert.match(text,/المبيعات النقدية · \+50.0%/);
});

test('custom comparison server helper compares dates and returns metric deltas', () => {
  const s=makeSlidesSandbox();
  s.marketingDateKey_ = value => /^\d{4}-\d{2}-\d{2}$/.test(String(value||'')) ? String(value) : '';
  s.getMarketingReportData_ = range => {
    const a=String(range.dateFrom).startsWith('2025');
    return {summary:a?{salesUSD:100,reportCount:4,pointCount:3,adCount:2,adSpendUSD:20,approvedExpensesUSD:10,totalWeightKg:5,tastingQuantity:8}:{salesUSD:150,reportCount:5,pointCount:4,adCount:3,adSpendUSD:30,approvedExpensesUSD:12,totalWeightKg:7,tastingQuantity:10},qualityWarnings:[]};
  };
  const helperStart=code.indexOf('function execSlidesBuildCustomComparison_');
  const helperEnd=code.indexOf('function execSlidesExportPptx_',helperStart);
  assert.ok(helperStart>=0&&helperEnd>helperStart);
  vm.runInContext(code.slice(helperStart,helperEnd),s,{timeout:5000});
  const result=s.execSlidesBuildCustomComparison_({type:'years',periodA:{dateFrom:'2025-01-01',dateTo:'2025-12-31',label:'2025'},periodB:{dateFrom:'2026-01-01',dateTo:'2026-12-31',label:'2026'}},{systemRole:'manager'},{ });
  assert.equal(result.labelA,'2025');
  assert.equal(result.labelB,'2026');
  assert.equal(result.rows[0].changePct,50);
  assert.equal(result.rows[3].changePct,50);
});

test('UI exposes four selectable designs, date/month/year comparisons and automatic charts', () => {
  const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
  const js=fs.readFileSync(path.join(root,'page-exec-report.js'),'utf8');
  assert.match(html,/data-layout="executive"/);
  assert.match(html,/data-layout="analytics"/);
  assert.match(html,/data-layout="editorial"/);
  assert.match(html,/data-layout="modern"/);
  assert.match(html,/id="execCompareMode"/);
  assert.match(html,/value="dates"/);
  assert.match(html,/value="months"/);
  assert.match(html,/value="years"/);
  assert.match(html,/id="execSlidesIncludeCharts" checked/);
  assert.match(js,/buildExecComparisonRangeFromUI/);
  assert.match(js,/comparisonRange:\s*comparisonRange/);
  assert.match(js,/includeCharts:/);
  assert.match(js,/exportPptx:/);
  assert.match(js,/slidesBtn\.click\(\)/);
});

test('PowerPoint export is created from the same generated Google Slides presentation', () => {
  assert.match(code,/function execSlidesExportPptx_\(presentationId, title, targetFolderId, emp\)/);
  assert.match(code,/if\(payload\.exportPptx===true\) pptxExport=execSlidesExportPptx_/);
  assert.match(code,/downloadUrl:pptxExport&&pptxExport\.downloadUrl/);
});
