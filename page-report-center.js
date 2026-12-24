// HAMWI Executive Reporting Center — v104
(function () {
    'use strict';
    const $id=(id)=>document.getElementById(id);
    const esc=(v)=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    let lastRange=null,lastData=null;
    const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Beirut',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
    const parseDate=s=>{const [y,m,d]=String(s||'').split('-').map(Number);return new Date(Date.UTC(y,m-1,d));};
    const keyDate=d=>d.getUTCFullYear()+'-'+String(d.getUTCMonth()+1).padStart(2,'0')+'-'+String(d.getUTCDate()).padStart(2,'0');
    function getRange(){
        const type=$id('mrcPeriod')?.value||'daily';const anchor=$id('mrcAnchorDate')?.value||today();const d=parseDate(anchor);let from,to;
        if(type==='daily'){from=to=d;}
        else if(type==='weekly'){const day=(d.getUTCDay()+6)%7;from=new Date(d);from.setUTCDate(d.getUTCDate()-day);to=new Date(from);to.setUTCDate(from.getUTCDate()+6);}
        else if(type==='monthly'){from=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),1));to=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0));}
        else {from=new Date(Date.UTC(d.getUTCFullYear(),0,1));to=new Date(Date.UTC(d.getUTCFullYear(),11,31));}
        return {periodType:type,dateFrom:keyDate(from),dateTo:keyDate(to)};
    }
    const money=n=>(typeof formatMoneyWithCurrency==='function')?formatMoneyWithCurrency(n,{minFrac:0,maxFrac:2}):(Number(n||0).toLocaleString('en-US',{maximumFractionDigits:2})+' '+((typeof getAppCurrencySymbol==='function')?getAppCurrencySymbol():'$'));
    function renderList(id,items,labelKey,valueKey,format){const el=$id(id);if(!el)return;const rows=items||[];if(!rows.length){el.innerHTML='<div class="text-muted small">لا توجد بيانات ضمن الفترة المحددة.</div>';return;}const max=Math.max(1,...rows.map(x=>Number(x[valueKey])||0));el.innerHTML=rows.slice(0,10).map(x=>{const v=Number(x[valueKey])||0;return '<div class="mb-3"><div class="d-flex justify-content-between gap-2 small"><strong>'+esc(x[labelKey]||'غير محدد')+'</strong><span>'+esc(format?format(v):v.toLocaleString('en-US'))+'</span></div><div class="progress" style="height:9px"><div class="progress-bar" role="progressbar" style="width:'+Math.max(2,Math.min(100,v/max*100))+'%"></div></div></div>';}).join('');}
    function render(data,range){
        lastData=data;lastRange=range;
        const label=$id('mrcRangeLabel');if(label)label.textContent='لبنان · '+range.dateFrom+' إلى '+range.dateTo+' · العملة '+((typeof getAppCurrencySymbol==='function')?getAppCurrencySymbol():'$');
        const s=data.summary||{};const kpis=[['التقارير الميدانية',s.reportCount||0],['النقاط الفريدة',s.pointCount||0],['المبيعات النقدية',money(s.salesUSD||0)],['المصاريف المعتمدة',money(s.approvedExpensesUSD||0)],['عدد الإعلانات',Number(s.adCount||0).toLocaleString('en-US')],['الحملات الإعلانية',s.campaignCount||0],['التذوق',Number(s.tastingQuantity||0).toLocaleString('en-US')],['العينات',Number(s.sampleQuantity||0).toLocaleString('en-US')],['الهدايا',Number(s.giftQuantity||0).toLocaleString('en-US')],['مواد عرض مستهلك',Number(s.displayQuantity||0).toLocaleString('en-US')],['مبيعات المنافس',money(s.competitorSalesUSD||0)],['الوزن المحسوب',s.totalWeightKg==null?'غير مكتمل':Number(s.totalWeightKg).toLocaleString('en-US',{maximumFractionDigits:2})+' كغ']];
        const wrap=$id('mrcKpis');if(wrap)wrap.innerHTML=kpis.map(x=>'<div class="col-6 col-lg-4 col-xxl-2"><div class="card shadow-sm h-100"><div class="card-body"><div class="small text-muted">'+esc(x[0])+'</div><div class="fs-4 fw-bold">'+esc(x[1])+'</div></div></div></div>').join('');
        renderList('mrcGovernorates',data.byGovernorate||[],'name','salesUSD',money);
        renderList('mrcSiteTypes',data.bySiteType||[],'name','salesUSD',money);
        renderList('mrcProducts',data.byProduct||[],'name','salesUSD',money);
        const cmp=$id('mrcComparisons');if(cmp){const changes=data.comparisons||{};const items=[['المبيعات',changes.salesUSD],['التقارير',changes.reportCount],['الإعلانات',changes.adCount],['مبيعات المنافس',changes.competitorSalesUSD],['المصاريف المعتمدة',changes.approvedExpensesUSD]];cmp.innerHTML=items.map(([name,value])=>{const label=value===null||value===undefined?'جديد':((Number(value)>0?'+':'')+Number(value).toLocaleString('en-US')+'%');const cls=value===null||value===undefined?'text-primary':Number(value)>0?'text-success':Number(value)<0?'text-danger':'text-muted';return '<div class="col-6 col-lg"><div class="border rounded p-2 h-100"><div class="small text-muted">'+esc(name)+'</div><strong class="'+cls+'">'+esc(label)+'</strong></div></div>';}).join('');}
        const ads=$id('mrcAds');if(ads){const types=data.adsByType||[];ads.innerHTML='<div class="row g-2 mb-3"><div class="col-md-3"><div class="border rounded p-2"><div class="small text-muted">عدد الإعلانات</div><strong class="fs-4">'+Number(s.adCount||0).toLocaleString('en-US')+'</strong></div></div><div class="col-md-3"><div class="border rounded p-2"><div class="small text-muted">الحملات</div><strong class="fs-4">'+Number(s.campaignCount||0)+'</strong></div></div><div class="col-md-3"><div class="border rounded p-2"><div class="small text-muted">الإنفاق المسجل</div><strong class="fs-4">'+money(s.adSpendUSD||0)+'</strong></div></div><div class="col-md-3"><div class="border rounded p-2"><div class="small text-muted">سجلات التنفيذ</div><strong class="fs-4">'+Number(s.adRecords||0)+'</strong></div></div><div class="col-md-3"><div class="border rounded p-2"><div class="small text-muted">الوصول</div><strong class="fs-5">'+Number(s.reach||0).toLocaleString('en-US')+'</strong></div></div><div class="col-md-3"><div class="border rounded p-2"><div class="small text-muted">المشاهدات</div><strong class="fs-5">'+Number(s.impressions||0).toLocaleString('en-US')+'</strong></div></div><div class="col-md-3"><div class="border rounded p-2"><div class="small text-muted">التفاعل</div><strong class="fs-5">'+Number(s.engagement||0).toLocaleString('en-US')+'</strong></div></div><div class="col-md-3"><div class="border rounded p-2"><div class="small text-muted">النقرات</div><strong class="fs-5">'+Number(s.clicks||0).toLocaleString('en-US')+'</strong></div></div></div>'+(types.length?'<div class="table-responsive"><table class="table table-sm"><thead><tr><th>نوع الإعلان</th><th>عدد الإعلانات</th><th>الإنفاق USD</th></tr></thead><tbody>'+types.map(x=>'<tr><td>'+esc(x.name)+'</td><td>'+Number(x.adCount||0).toLocaleString('en-US')+'</td><td>'+money(x.spendUSD||0)+'</td></tr>').join('')+'</tbody></table></div>':'<div class="text-muted small">لا توجد إعلانات مسجلة خلال الفترة.</div>');}
        const q=$id('mrcQuality');if(q){const warnings=data.qualityWarnings||[];const exp=data.operatingExpenses||{};q.innerHTML='<div class="row g-2 mb-3"><div class="col-md-4"><div class="border rounded p-2"><div class="small text-muted">مصاريف معتمدة</div><strong>'+money(exp.approvedUSD||0)+'</strong></div></div><div class="col-md-4"><div class="border rounded p-2"><div class="small text-muted">مصاريف مسودة</div><strong>'+money(exp.draftUSD||0)+'</strong></div></div><div class="col-md-4"><div class="border rounded p-2"><div class="small text-muted">مصاريف مرفوضة</div><strong>'+money(exp.rejectedUSD||0)+'</strong></div></div></div>'+(warnings.length?'<ul class="mb-0">'+warnings.map(x=>'<li>'+esc(x)+'</li>').join('')+'</ul>':'<span class="text-success">لا توجد تنبيهات في فحص جودة البيانات الأساسي.</span>');}
        $id('mrcPreview')?.classList.remove('d-none');const gen=$id('mrcGenerateBtn');if(gen)gen.disabled=false;
    }
    async function loadPreview(){const btn=$id('mrcLoadBtn');if(btn)btn.disabled=true;const status=$id('mrcStatus');if(status)status.textContent='جاري جلب البيانات وتجميع المحصلات...';try{const range=getRange();const data=await apiGet('getMarketingReportData',{dateFrom:range.dateFrom,dateTo:range.dateTo,periodType:range.periodType,_refresh:1});if(data?.status!=='success')throw new Error(data?.message||'تعذر إنشاء المحصلات');render(data,range);if(status)status.textContent='تم تحميل المحصلات بنجاح.';}catch(e){if(status)status.textContent=e.message;}finally{if(btn)btn.disabled=false;}}
    async function generate(){
        if(!lastRange){
            if(('mrcStatus')) ('mrcStatus').textContent='حمّل المحصلات أولاً ثم أنشئ التقرير.';
            return;
        }
        const btn=('mrcGenerateBtn');
        if(btn)btn.disabled=true;
        const status=('mrcStatus');
        if(status)status.textContent='جاري إنشاء Google Slides (نفس آلية التقارير التنفيذية)...';
        try{
            const res=await apiPost('generateMarketingPptx', Object.assign({}, lastRange, { exportPptx: true }));
            if(res?.status!=='success')throw new Error(res?.message||'تعذر إنشاء التقرير');
            const slidesUrl=res.presentationUrl||res.url||res.openUrl||'';
            const pptxUrl=(res.exportMode==='pptx' && res.downloadUrl && res.downloadUrl!==slidesUrl) ? res.downloadUrl : '';
            if(status){
                let html='تم إنشاء التقرير بنجاح';
                if(slidesUrl) html+=' · <a href="'+esc(slidesUrl)+'" target="_blank" rel="noopener">فتح Google Slides</a>';
                if(pptxUrl) html+=' · <a href="'+esc(pptxUrl)+'" target="_blank" rel="noopener">تحميل PPTX</a>';
                if(res.message) html+='<div class="small text-muted mt-1">'+esc(res.message)+'</div>';
                status.innerHTML=html;
            }
            if(slidesUrl) window.open(slidesUrl,'_blank','noopener');
            else if(pptxUrl) window.open(pptxUrl,'_blank','noopener');
        }catch(e){
            if(status)status.textContent=(e&&e.message)?e.message:'تعذر إنشاء التقرير';
        }finally{
            if(btn)btn.disabled=false;
        }
    }
    function bind(){const load=$id('mrcLoadBtn'),gen=$id('mrcGenerateBtn');if(load&&load.dataset.bound!=='1'){load.dataset.bound='1';load.addEventListener('click',loadPreview);}if(gen&&gen.dataset.bound!=='1'){gen.dataset.bound='1';gen.addEventListener('click',generate);}const anchor=$id('mrcAnchorDate');if(anchor&&!anchor.value)anchor.value=today();window.addEventListener('spaViewRevisited',e=>{if(e.detail?.route==='report-center'&&e.detail.allowRefresh!==false&&lastRange)loadPreview();});}
    async function handleReportCenter(){bind();if(!lastData)await loadPreview();}
    if(typeof registerView==='function')registerView('report-center',handleReportCenter);
})();
