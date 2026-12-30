const DS_HTML5_QRCODE_SRC='https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js';
let dsHtml5QrcodeLoadPromise=null;
function loadDsHtml5QrcodeLibrary(){if(typeof Html5Qrcode!=='undefined')return Promise.resolve(true);if(dsHtml5QrcodeLoadPromise)return dsHtml5QrcodeLoadPromise;dsHtml5QrcodeLoadPromise=new Promise(resolve=>{const existing=document.querySelector(`script[src="${DS_HTML5_QRCODE_SRC}"]`);if(existing){existing.addEventListener('load',()=>resolve(true));existing.addEventListener('error',()=>resolve(false));return;}const script=document.createElement('script');script.src=DS_HTML5_QRCODE_SRC;script.async=true;script.onload=()=>resolve(true);script.onerror=()=>resolve(false);document.body.appendChild(script);});return dsHtml5QrcodeLoadPromise;}
/* HAMWI Direct Sales report module — spreadsheet-inspired, responsive, instant calculations. */
(() => {
  /* draft key resolved via draftKey() */
  let catalog = [];
  let receiptDateCols = [new Date().toISOString().slice(0,10)];

  let masterProductPrices = new Map();
  function dsPriceNumber(value){
    if(value===null||value===undefined||value==='')return NaN;
    const normalized=String(value).trim().replace(/[٬,]/g,'').replace(/[٫]/g,'.').replace(/[^0-9.\\-]/g,'');
    const n=Number(normalized);return Number.isFinite(n)&&n>=0?n:NaN;
  }
  function isDsTastingCategory(cat){const s=String(cat||'').trim().toLowerCase();return !s?false:/(تذوق|tast|sampl)/.test(s);}
  function isDsSaleCategory(cat){const s=String(cat||'').trim().toLowerCase();return !s?false:/(بيع|بيعه|sale|sell)/.test(s);}
  function catalogForMode(mode){
    if(mode==='tasting'){
      const tasting=catalog.filter(p=>isDsTastingCategory(p.category));
      return tasting.length?tasting:catalog.filter(p=>!isDsSaleCategory(p.category));
    }
    const sales=catalog.filter(p=>isDsSaleCategory(p.category));
    if(sales.length)return sales;
    return catalog.filter(p=>!isDsTastingCategory(p.category));
  }
  function productPrice(p){
    if(!p)return 0;
    const priceFields=['price','salePrice','sellingPrice','unitPrice','productPrice','السعر','سعر البيع','سعر المادة','السعر للمادة','Price','PRICE'];
    for(const field of priceFields){const n=dsPriceNumber(p[field]);if(Number.isFinite(n))return n;}
    const ids=[p.code,p.barcode,p.barCode,p.ean,p.ean13,p.upc,p.sku,p.productCode,p.itemCode,p.id,p['رمز المادة'],p['الباركود'],p['باركود'],p.name];
    for(const id of ids){const key=String(id||'').trim().toLowerCase();if(key&&masterProductPrices.has(key)){const n=dsPriceNumber(masterProductPrices.get(key));if(Number.isFinite(n))return n;}}
    return 0;
  }
  function indexProductPrice(p,price){
    const n=dsPriceNumber(price);if(!Number.isFinite(n)||!p)return;
    [p.code,p.barcode,p.barCode,p.ean,p.ean13,p.upc,p.sku,p.productCode,p.itemCode,p.id,p['رمز المادة'],p['الباركود'],p['باركود'],p.name]
      .forEach(id=>{const key=String(id||'').trim().toLowerCase();if(key)masterProductPrices.set(key,n);});
  }
  const $ = (id) => document.getElementById(id);
  const form = () => $('directSalesForm');

  function setCoordinatorValue(name){
    const sel=$('dsCoordinatorSelect');
    if(!sel) return;
    const v=String(name||'').trim();
    if(!v) return;
    // ensure option exists even if offline cache missed this employee
    const exists=[...sel.options].some(o=>String(o.value)===v || String(o.textContent).trim()===v);
    if(!exists){
      const opt=document.createElement('option');
      opt.value=v; opt.textContent=v;
      sel.appendChild(opt);
    }
    sel.value=v;
    try{
      if(window.jQuery && window.jQuery.fn && window.jQuery.fn.select2 && window.jQuery(sel).hasClass('select2-hidden-accessible')){
        window.jQuery(sel).val(v).trigger('change');
      } else {
        sel.dispatchEvent(new Event('change',{bubbles:true}));
      }
    }catch(e){
      try{ sel.dispatchEvent(new Event('change',{bubbles:true})); }catch(e2){}
    }
  }
  function getCoordinatorValue(){
    const sel=$('dsCoordinatorSelect');
    if(!sel) return value('coordinator');
    const v=String(sel.value||'').trim();
    if(v) return v;
    try{
      if(window.jQuery && window.jQuery.fn && window.jQuery.fn.select2 && window.jQuery(sel).hasClass('select2-hidden-accessible')){
        const jv=window.jQuery(sel).val();
        if(jv) return String(jv).trim();
      }
    }catch(e){}
    return value('coordinator');
  }
  const money = (v) => (Number(v)||0).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
  const field = (name) => form()?.elements.namedItem(name);
  const value = (name) => field(name)?.value || '';
  function enhanceProductSearch(select) {
    if (window.jQuery && window.jQuery.fn && window.jQuery.fn.select2 && !window.jQuery(select).hasClass('select2-hidden-accessible')) {
      window.jQuery(select).select2({theme:'bootstrap-5',width:'100%',placeholder:'ابحث عن المادة بالاسم أو الرمز…',allowClear:true,dir:'rtl'});
    }
  }
  function normalizeDsBarcode(raw){
    return String(raw||'').normalize('NFKC').trim().toLowerCase().replace(/[\\s\\-_.]/g,'').replace(/[^a-z0-9\\u0600-\\u06ff]/g,'');
  }
  function chooseProductByBarcode(raw) {
    const q=normalizeDsBarcode(raw);
    if(!q)return false;
    const barcodeFields=['barcode','barCode','ean','ean13','upc','sku','code','id','productCode','itemCode','رمز المادة','الباركود','باركود','باركود المادة','كود المادة'];
    const p=catalog.find(x=>barcodeFields.some(k=>normalizeDsBarcode(x?.[k])===q));
    if(!p){$('dsBarcodeStatus').textContent='لم يتم العثور على المادة. تحقق أن الباركود/رمز المادة موجود ضمن قائمة المنتجات.';return false;}
    let tr=[...$('dsSalesTable').querySelectorAll('tbody tr')].find(r=>!r.querySelector('.ds-product').value);
    if(!tr){addLine();tr=$('dsSalesTable').querySelector('tbody tr:last-child');}
    const sel=tr.querySelector('.ds-product');const productValue=String(p.code||p.id||p.name);if(![...sel.options].some(o=>String(o.value)===productValue)){const opt=document.createElement('option');opt.value=productValue;opt.textContent=p.name;sel.appendChild(opt);}sel.value=productValue;
    if(window.jQuery&&window.jQuery.fn&&window.jQuery.fn.select2)window.jQuery(sel).val(productValue).trigger('change');
    else sel.dispatchEvent(new Event('change',{bubbles:true}));
    /* اربط السعر مباشرة بالمادة التي طابقها قارئ الباركود، ولا تعتمد على إعادة البحث بالرمز فقط */
    tr.querySelector('.ds-unit').textContent=p.unit||'—';
    tr.querySelector('.ds-price').value=productPrice(p);
    calc();draftSoon();
    $('dsBarcodeStatus').textContent='تمت إضافة المادة والسعر: '+p.name;
    $('dsBarcodeInput').value='';$('dsBarcodeInput').focus();return true;
  }
  let dsHtml5QrCode=null, dsCameraScanLocked=false;
  const dsCameraModal=()=>$('dsBarcodeCameraModal');
  async function stopDsBarcodeCamera(){if(!dsHtml5QrCode)return;try{if(dsHtml5QrCode.getState?.()===2)await dsHtml5QrCode.stop();}catch(e){}try{await dsHtml5QrCode.clear();}catch(e){}dsHtml5QrCode=null;dsCameraScanLocked=false;}
  async function startCameraBarcode(){
    const status=$('dsCameraScannerStatus'), modalEl=dsCameraModal();
    if(!modalEl||!window.bootstrap?.Modal){$('dsBarcodeStatus').textContent='تعذر فتح نافذة قارئ الكاميرا.';return;}
    const modal=bootstrap.Modal.getOrCreateInstance(modalEl);
    if(typeof Html5Qrcode==='undefined'){
      if(!navigator.onLine){status.textContent='مكتبة قراءة الباركود بالكاميرا تحتاج اتصالاً لتحميلها أول مرة.';modal.show();return;}
      status.textContent='جاري تحميل مكتبة الكاميرا…';modal.show();
      const loaded=await loadDsHtml5QrcodeLibrary();
      if(!loaded||typeof Html5Qrcode==='undefined'){status.textContent='تعذر تحميل مكتبة قراءة الباركود. تحقق من الاتصال وحاول مجدداً.';return;}
    }
    if(!window.isSecureContext||!navigator.mediaDevices?.getUserMedia){status.textContent='الكاميرا تحتاج HTTPS أو localhost.';modal.show();return;}
    dsCameraScanLocked=false;status.textContent='جاري تجهيز الكاميرا للمواد البيعية…';modal.show();
    const scannerConfig={fps:10,qrbox:{width:280,height:140},formatsToSupport:[Html5QrcodeSupportedFormats.CODE_128,Html5QrcodeSupportedFormats.CODE_39,Html5QrcodeSupportedFormats.CODE_93,Html5QrcodeSupportedFormats.EAN_13,Html5QrcodeSupportedFormats.EAN_8,Html5QrcodeSupportedFormats.UPC_A,Html5QrcodeSupportedFormats.UPC_E,Html5QrcodeSupportedFormats.ITF,Html5QrcodeSupportedFormats.CODABAR]};
    try{
      const cameras=await Html5Qrcode.getCameras();if(!cameras||!cameras.length)throw new DOMException('لم يتم العثور على كاميرا متاحة.','NotFoundError');
      const normalized=cameras.map(camera=>({id:String(typeof camera==='string'?camera:(camera?.id??camera?.deviceId??camera?.cameraId??'')).trim(),label:String(typeof camera==='string'?'':camera?.label||'').trim()})).filter(camera=>camera.id);
      if(!normalized.length)throw new DOMException('لم يتمكن المتصفح من توفير معرف للكاميرا.','NotFoundError');
      const selected=normalized.find(camera=>/back|rear|environment|خلف/i.test(camera.label))||normalized[0];
      if(!selected.id.trim())throw new DOMException('معرف الكاميرا غير صالح.','NotFoundError');
      dsHtml5QrCode=new Html5Qrcode('dsBarcodeReader',{verbose:false});
      await dsHtml5QrCode.start(selected.id,scannerConfig,decoded=>{
        if(dsCameraScanLocked)return;dsCameraScanLocked=true;
        const added=chooseProductByBarcode(decoded);
        status.textContent=added?'تمت إضافة المادة. سيتم إغلاق القارئ…':'لم يتم العثور على المادة بهذا الباركود.';
        setTimeout(async()=>{await stopDsBarcodeCamera();modal.hide();dsCameraScanLocked=false;},added?350:900);
      },()=>{});
      status.textContent='وجّه الكاميرا نحو باركود المادة البيعية';
    }catch(error){
      console.error('Direct sales barcode camera:',error);let message=`تعذر تشغيل الكاميرا: ${error?.name||''} ${error?.message||error}`;
      if(error?.name==='NotAllowedError'||error?.name==='PermissionDeniedError')message='تم رفض إذن الكاميرا. اسمح للمتصفح باستخدام الكاميرا ثم أعد المحاولة.';
      else if(error?.name==='NotFoundError')message='لم يتم العثور على كاميرا متاحة على الجهاز.';
      else if(error?.name==='NotReadableError'||error?.name==='AbortError')message='الكاميرا مستخدمة من تطبيق أو صفحة أخرى. أغلقها ثم أعد المحاولة.';
      status.textContent=message;$('dsBarcodeStatus').textContent=message;await stopDsBarcodeCamera();
    }
  }
  document.addEventListener('hidden.bs.modal',e=>{if(e.target?.id==='dsBarcodeCameraModal')stopDsBarcodeCamera();});

  let pickerMode='sales';
  let pickerTableId='dsSalesTable';
  let directSalesSections=[];
  let pickerSelectedCodes = new Set();
  function ensureProductPicker(){
    if($('dsProductPickerModal'))return;
    const modal=document.createElement('div');modal.id='dsProductPickerModal';modal.className='modal fade';modal.tabIndex=-1;
    modal.innerHTML=`<div class="modal-dialog modal-lg modal-dialog-scrollable"><div class="modal-content"><div class="modal-header"><h5 class="modal-title">اختيار مواد التقرير</h5><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div><div class="modal-body"><div class="row g-2 mb-3"><div class="col-md-6"><input id="dsPickerSearch" class="form-control" placeholder="ابحث باسم المادة أو الباركود"></div><div class="col-md-3"><select id="dsPickerCompany" class="form-select"><option value="">كل الشركات</option></select></div><div class="col-md-3"><select id="dsPickerWeight" class="form-select"><option value="">كل الأوزان</option></select></div></div><div class="d-flex flex-wrap align-items-center gap-2 mb-2">
<button type="button" id="dsPickerSelectAll" class="btn btn-sm btn-outline-primary">تحديد الكل الظاهر</button>
<button type="button" id="dsPickerDeselectAll" class="btn btn-sm btn-outline-secondary">إلغاء تحديد الكل</button>
<span id="dsPickerCount" class="small text-muted ms-auto"></span></div><div class="table-responsive"><table class="table table-sm table-hover"><thead><tr><th></th><th>اسم المادة</th><th>الشركة</th><th>الوزن</th></tr></thead><tbody id="dsPickerRows"></tbody></table></div></div><div class="modal-footer"><button type="button" class="btn btn-secondary" data-bs-dismiss="modal">إلغاء</button><button type="button" id="dsPickerAdd" class="btn btn-primary">إضافة المواد المحددة</button></div></div></div>`;
    document.body.appendChild(modal);
    const apply=()=>{
      // احتفظ بالمواد المحددة حتى لو اختفت مؤقتاً بسبب البحث أو الفلترة،
      // مثل آلية نافذة اختيار المواد في صفحة إدخال التقارير.
      $('dsPickerRows').querySelectorAll('.ds-picker-check').forEach(c=>{if(c.checked)pickerSelectedCodes.add(c.value);else pickerSelectedCodes.delete(c.value);});
      const q=$('dsPickerSearch').value.trim().toLowerCase(),co=$('dsPickerCompany').value,w=$('dsPickerWeight').value;
      const list=catalog.filter(p=>(!q||`${p.name} ${p.barcode} ${p.code}`.toLowerCase().includes(q))&&(!co||p.manufacturer===co)&&(!w||String(p.weightGrams||0)===w));
      $('dsPickerRows').innerHTML=list.map(p=>`<tr><td><input type="checkbox" class="ds-picker-check" value="${escapeHtml(p.code)}" ${pickerSelectedCodes.has(String(p.code))?'checked':''}></td><td>${escapeHtml(p.name)}</td><td>${escapeHtml(p.manufacturer||'—')}</td><td>${p.weightGrams?escapeHtml(p.weightGrams)+' غ':'—'}</td></tr>`).join('');
      $('dsPickerCount').textContent=`${list.length} مادة`;
    };
    $('dsPickerSearch').addEventListener('input',apply);$('dsPickerCompany').addEventListener('change',apply);$('dsPickerWeight').addEventListener('change',apply);
    // الضغط على أي مكان في سطر المادة يبدّل تحديدها، وليس فقط مربع الاختيار.
    $('dsPickerRows').addEventListener('click',e=>{
      const row=e.target.closest('tr');if(!row)return;
      const check=row.querySelector('.ds-picker-check');if(!check)return;
      if(e.target!==check){check.checked=!check.checked;}
      if(check.checked)pickerSelectedCodes.add(check.value);else pickerSelectedCodes.delete(check.value);
      $('dsPickerCount').textContent=`${pickerSelectedCodes.size} مادة محددة`;
    });
    $('dsPickerSelectAll').addEventListener('click',()=>{
      $('dsPickerRows').querySelectorAll('.ds-picker-check').forEach(c=>{c.checked=true;pickerSelectedCodes.add(c.value);});
      $('dsPickerCount').textContent=`${pickerSelectedCodes.size} مادة محددة`;
    });
    $('dsPickerDeselectAll').addEventListener('click',()=>{
      pickerSelectedCodes.clear();
      $('dsPickerRows').querySelectorAll('.ds-picker-check').forEach(c=>c.checked=false);
      $('dsPickerCount').textContent='تم إلغاء تحديد المواد';
    });
    $('dsPickerAdd').addEventListener('click',()=>{
      $('dsPickerRows').querySelectorAll('.ds-picker-check').forEach(c=>{if(c.checked)pickerSelectedCodes.add(c.value);else pickerSelectedCodes.delete(c.value);});
      const selected=[...pickerSelectedCodes];
      selected.forEach(code=>{const item={code};if(pickerMode==='sales')addLine(item,pickerTableId);else addTastingLine(item);});
      pickerSelectedCodes.clear();
      bootstrap.Modal.getOrCreateInstance(modal).hide();draftSoon();
    });
  }
  function openProductPicker(mode, tableId='dsSalesTable'){
    pickerMode=mode;pickerTableId=tableId;ensureProductPicker();
    const list=catalogForMode(mode);
    const companies=[...new Set(list.map(p=>p.manufacturer).filter(Boolean))].sort();
    const weights=[...new Set(list.map(p=>p.weightGrams).filter(x=>x>0))].sort((a,b)=>a-b);
    $('dsPickerCompany').innerHTML='<option value="">كل الشركات</option>'+companies.map(x=>`<option>${escapeHtml(x)}</option>`).join('');
    $('dsPickerWeight').innerHTML='<option value="">كل الأوزان</option>'+weights.map(x=>`<option value="${x}">${x} غ</option>`).join('');
    pickerSelectedCodes.clear();$('dsPickerSearch').value='';$('dsPickerCompany').value='';$('dsPickerWeight').value='';
    $('dsProductPickerModal').querySelector('.modal-title').textContent=mode==='sales'?'اختيار مواد البيع (مادة بيعية)':'اختيار مواد التذوق (مادة تذوق)';
    const paint=()=>{const q=String($('dsPickerSearch').value||'').toLowerCase().trim();const co=String($('dsPickerCompany').value||'');const w=String($('dsPickerWeight').value||'');const filtered=list.filter(p=>(!q||`${p.name} ${p.barcode} ${p.code}`.toLowerCase().includes(q))&&(!co||p.manufacturer===co)&&(!w||String(p.weightGrams||0)===w));$('dsPickerRows').innerHTML=filtered.map(p=>`<tr><td><input type="checkbox" class="ds-picker-check" value="${escapeHtml(p.code)}" ${pickerSelectedCodes.has(String(p.code))?'checked':''}></td><td>${escapeHtml(p.name)}</td><td>${escapeHtml(p.manufacturer||'—')}</td><td>${p.weightGrams?escapeHtml(p.weightGrams)+' غ':'—'}</td></tr>`).join('');$('dsPickerCount').textContent=`${filtered.length} / ${list.length} مادة`;};
    $('dsPickerSearch').oninput=paint;$('dsPickerCompany').onchange=paint;$('dsPickerWeight').onchange=paint;paint();
    bootstrap.Modal.getOrCreateInstance($('dsProductPickerModal')).show();
  }
  
  function salesHeaderHtml(){
    const dateHeads=receiptDateCols.map((d,i)=>`<th class="ds-date-col text-center" style="min-width:120px"><input type="date" class="form-control form-control-sm ds-date-header-input" data-col-index="${i}" value="${escapeHtml(d||'')}" title="تعديل تاريخ السحب/الاستلام"></th>`).join('');
    return `<tr><th style="min-width:220px">اسم المادة</th><th>الوحدة</th>${dateHeads}<th class="ds-recv-sum-col">المجموع</th><th>المرتجع</th><th>الهدايا</th><th>المباع</th><th>السعر</th><th>الإجمالي</th><th></th></tr>`;
  }
  function syncSalesTableHeaders(){
    document.querySelectorAll('#dsSalesTable thead, .ds-price-section table thead').forEach(thead=>{
      thead.innerHTML=salesHeaderHtml();
    });
    document.querySelectorAll('.ds-date-header-input').forEach(inp=>{
      if(inp.dataset.bound==='1') return;
      inp.dataset.bound='1';
      inp.addEventListener('change',()=>{
        const idx=Number(inp.dataset.colIndex);
        const v=String(inp.value||'').trim();
        if(!v) return;
        if(Number.isFinite(idx) && idx>=0 && idx<receiptDateCols.length){
          receiptDateCols[idx]=v;
          // حدّث data-date على خلايا العمود
          document.querySelectorAll('#dsSalesTable tbody tr, .ds-price-section table tbody tr').forEach(tr=>{
            const days=tr.querySelectorAll('.ds-recv-day');
            if(days[idx]) days[idx].setAttribute('data-date', v);
          });
          // مزامنة باقي رؤوس الجداول
          document.querySelectorAll('.ds-date-header-input').forEach(other=>{
            if(Number(other.dataset.colIndex)===idx) other.value=v;
          });
          draftSoon();
        }
      });
    });
  }
  function sumRecvDays(tr){
    const days=[...tr.querySelectorAll('.ds-recv-day')];
    if(days.length) return days.reduce((s,el)=>s+(Number(el.value)||0),0);
    return Number(tr.querySelector('.ds-received')?.value)||0;
  }
  function receiptDayCellsHtml(item){
    const days=Array.isArray(item.receiptDays)?item.receiptDays:[];
    return receiptDateCols.map((d,i)=>{
      let val=0;
      if(days[i]!=null && days[i]!=='') val=Number(days[i])||0;
      else if(i===0 && item.received!=null && days.length===0) val=Number(item.received)||0;
      return `<td><input type="number" min="0" step="any" class="form-control form-control-sm ds-recv-day" data-date="${escapeHtml(d)}" onfocus="this.select()" value="${val}"></td>`;
    }).join('');
  }
  function addReceiptDateColumn(presetDate){
    let d=presetDate||'';
    if(!d){
      try{ d=window.prompt('أدخل تاريخ عمود الاستلام الجديد (YYYY-MM-DD)', new Date().toISOString().slice(0,10))||''; }catch(e){ d=new Date().toISOString().slice(0,10); }
    }
    d=String(d).trim();
    if(!d) return;
    if(receiptDateCols.includes(d)){ try{ showToast('هذا التاريخ موجود مسبقاً',true);}catch(e){} return; }
    receiptDateCols.push(d);
    // أضف خلية لكل صف موجود قبل عمود الاستلام
    document.querySelectorAll('#dsSalesTable tbody tr, .ds-price-section table tbody tr').forEach(tr=>{
      const recv=tr.querySelector('.ds-received');
      const td=document.createElement('td');
      td.innerHTML=`<input type="number" min="0" step="any" class="form-control form-control-sm ds-recv-day" data-date="${escapeHtml(d)}" onfocus="this.select()" value="0">`;
      if(recv&&recv.closest('td')) tr.insertBefore(td, recv.closest('td'));
      else tr.insertBefore(td, tr.children[2]||null);
      td.querySelector('input').addEventListener('input',()=>{calc();draftSoon();});
    });
    syncSalesTableHeaders();
    calc(); draftSoon();
  }

  function addLine(item={}, tableId='dsSalesTable') {
    const tr=document.createElement('tr');
    const options=catalog.map(p=>`<option value="${escapeHtml(p.code)}" ${String(item.code||'')===String(p.code)?'selected':''}>${escapeHtml(p.name)}</option>`).join('');
    tr.innerHTML=`<td><select class="form-select form-select-sm ds-product" required><option value="">اختر صنفاً…</option>${options}</select></td><td class="ds-unit">—</td>${receiptDayCellsHtml(item)}<td><input type="number" min="0" step="any" class="form-control form-control-sm ds-received" readonly tabindex="-1" value="${Number(item.received)||0}"></td><td><input type="number" min="0" step="any" class="form-control form-control-sm ds-returned" required onfocus="this.select()" value="${Number(item.returned)||0}"></td><td><input type="number" min="0" step="any" class="form-control form-control-sm ds-gifts" required onfocus="this.select()" value="${Number(item.gifts)||0}"></td><td class="ds-sold">0</td><td><input type="number" min="0" step="0.01" class="form-control form-control-sm ds-price" required onfocus="this.select()" value="${Number(item.price)>0?Number(item.price):productPrice(catalog.find(x=>String(x.code)===String(item.code)))||0}"></td><td class="ds-line-total">0.00</td><td><button type="button" class="btn btn-sm btn-outline-danger ds-remove" title="حذف الصنف"><i class="fa fa-times"></i></button></td>`;
    $(tableId).querySelector('tbody').appendChild(tr);
    const select=tr.querySelector('.ds-product');
    enhanceProductSearch(select);
    select.addEventListener('change',()=>{const p=catalog.find(x=>String(x.code)===select.value);tr.querySelector('.ds-unit').textContent=p?.unit||'—';tr.querySelector('.ds-price').value=productPrice(p);calc();draftSoon();});
    tr.querySelectorAll('input').forEach(el=>el.addEventListener('input',()=>{calc();draftSoon();}));
    tr.querySelector('.ds-remove').addEventListener('click',()=>{tr.remove();calc();draftSoon();});
    if(item.code){const p=catalog.find(x=>String(x.code)===String(item.code));tr.querySelector('.ds-unit').textContent=item.unit||p?.unit||'—';}
    calc();
  }
  async function createNextPriceSection(){
    // إعادة تحميل أسعار Products لحظياً للقسم الجديد
    try {
      if (navigator.onLine) {
        const fresh = await apiGet('getInitialData', { forceRefresh: 1, v: (typeof APP_DB_VERSION !== 'undefined' ? APP_DB_VERSION : 'ds') + '_' + Date.now() });
        if (fresh && fresh.status !== 'error' && fresh.products) {
          const sheetProducts = Object.values(fresh.products || {}).flat().filter(p => p && String(p.name || '').trim());
          const localByName = new Map((catalog || []).map(p => [String(p.name || '').trim().toLowerCase() + '\t' + String(p.category || '').trim().toLowerCase(), p]));
          const seen = new Set();
          if (sheetProducts.length) {
            catalog = sheetProducts.map(p => {
              const name = String(p.name || '').trim();
              const catRaw = String(p.category || '').trim();
              const key = name.toLowerCase() + '\t' + catRaw.toLowerCase();
              if (seen.has(key)) return null;
              seen.add(key);
              const local = localByName.get(key) || {};
              const sheetPrice = dsPriceNumber(p.price ?? p.salePrice ?? p['السعر'] ?? local.price);
              const merged = {
                ...local, ...p, name, category: catRaw,
                code: String(local.code || p.barcode || name) + (catRaw ? ('-' + catRaw.slice(0, 8)) : ''),
                unit: String(local.unit || p.unit || 'قطعة'),
                price: Number.isFinite(sheetPrice) ? sheetPrice : 0,
                barcode: String(p.barcode || local.barcode || '')
              };
              indexProductPrice(merged, merged.price);
              return merged;
            }).filter(Boolean);
            try { window.appData = fresh; } catch (_) {}
          }
        }
      }
    } catch (e) { console.warn('تعذر تحديث أسعار Products للقسم الجديد', e); }
    const count=directSalesSections.length+1;
    if(count>4){showToast('يمكن إنشاء حتى خمسة أقسام فقط.',true);return;}
    const prevTable=directSalesSections.length?directSalesSections[directSalesSections.length-1].tableId:'dsSalesTable';
    const sectionId='dsPriceSection'+count,tableId=sectionId+'Table';
    const card=document.createElement('div');card.className='card form-card mb-3 ds-price-section';card.id=sectionId;
    const bodyId=sectionId+'Body';
    card.innerHTML=`<div class="card-header ds-collapse-head d-flex justify-content-between align-items-center" role="button" tabindex="0" data-bs-toggle="collapse" data-bs-target="#${bodyId}" aria-expanded="true"><strong>القسم ${count+1} — تعديل سعر</strong><div class="d-flex gap-2 align-items-center"><span class="badge bg-info">السحب = مرتجع القسم السابق</span><i class="fa fa-chevron-down"></i></div></div><div id="${bodyId}" class="collapse show"><div class="card-body"><div class="d-flex justify-content-end mb-2"><button type="button" class="btn btn-sm btn-outline-danger ds-section-remove me-2">إلغاء هذا القسم</button><button type="button" class="btn btn-sm btn-outline-primary ds-section-add" data-table="${tableId}">إضافة مادة</button></div><div class="table-responsive"><table class="table table-sm align-middle" id="${tableId}"><thead></thead><tbody></tbody></table></div><div class="text-end fw-bold">إجمالي القسم: <span class="ds-section-total">0.00</span></div></div></div>`;
    const anchor=directSalesSections.length?$(directSalesSections[directSalesSections.length-1].sectionId):$('dsSalesTable').closest('.card');anchor.after(card);
    // نفس مواد القسم السابق: مرتجع السابق = سحب (مجموع) هذا القسم، والأسعار من Products مباشرة
    const previous = [...$(prevTable).querySelectorAll('tbody tr')].map(tr => {
      const sel = tr.querySelector('.ds-product');
      const code = sel ? String(sel.value || '') : '';
      const name = sel && sel.selectedOptions && sel.selectedOptions[0]
        ? String(sel.selectedOptions[0].textContent || '').trim()
        : '';
      const returnedQty = Number(tr.querySelector('.ds-returned')?.value) || 0;
      return { code, name, received: returnedQty, returned: 0, gifts: 0 };
    }).filter(x => x.code || x.name);

    directSalesSections.push({ tableId, sectionId });
    syncSalesTableHeaders();
    draftSoon();
    saveDraft(false);

    card.querySelector('.ds-section-remove').addEventListener('click', () => {
      const idx = directSalesSections.findIndex(x => x.sectionId === sectionId);
      if (idx < 0) return;
      directSalesSections.slice(idx).forEach(x => $(x.sectionId)?.remove());
      directSalesSections = directSalesSections.slice(0, idx);
      calc();
      draftSoon();
    });

    previous.forEach(item => {
      const p = catalog.find(x => String(x.code) === String(item.code))
        || catalog.find(x => String(x.name || '').trim().toLowerCase() === String(item.name || '').trim().toLowerCase());
      const resolvedCode = p ? String(p.code) : item.code;
      const price = p ? productPrice(p) : 0;
      const unit = (p && p.unit) ? String(p.unit) : 'قطعة';
      addLine({
        code: resolvedCode,
        name: (p && p.name) || item.name,
        received: item.received,
        returned: 0,
        gifts: 0,
        price,
        unit
      }, tableId);
    });

    card.querySelector('.ds-section-add').addEventListener('click', () => openProductPicker('sales', tableId));

    // تأكيد السعر والوحدة من الكتالوج المحدّث (Products)
    [...$(tableId).querySelectorAll('tbody tr')].forEach(tr => {
      const code = tr.querySelector('.ds-product')?.value;
      const name = tr.querySelector('.ds-product')?.selectedOptions?.[0]?.textContent?.trim() || '';
      const p = catalog.find(x => String(x.code) === String(code))
        || catalog.find(x => String(x.name || '').trim().toLowerCase() === name.toLowerCase());
      if (p) {
        if (tr.querySelector('.ds-price')) tr.querySelector('.ds-price').value = productPrice(p);
        if (tr.querySelector('.ds-unit')) tr.querySelector('.ds-unit').textContent = p.unit || 'قطعة';
        // مزامنة قيمة select إن تغيّر الرمز بعد إعادة بناء الكتالوج
        const sel = tr.querySelector('.ds-product');
        if (sel && String(sel.value) !== String(p.code)) {
          const opt = [...sel.options].find(o => o.value === String(p.code));
          if (opt) sel.value = p.code;
        }
      }
    });
    calc();
    draftSoon();
    try { showToast('تم إنشاء القسم الجديد: السحب = مرتجع السابق، والأسعار من Products', false); } catch (e) {}
  }
    function addTastingLine(item={}) {
    const tr=document.createElement('tr');
    const options=catalog.map(p=>`<option value="${escapeHtml(p.code)}" ${String(item.code||'')===String(p.code)?'selected':''}>${escapeHtml(p.name)}</option>`).join('');
    tr.innerHTML=`<td><select class="form-select form-select-sm dt-product" required><option value="">اختر مادة…</option>${options}</select></td><td><input type="number" min="0" step="any" class="form-control form-control-sm dt-withdraw" required onfocus="this.select()" value="${Number(item.withdraw)||0}"></td><td><input type="number" min="0" step="any" class="form-control form-control-sm dt-return" required onfocus="this.select()" value="${Number(item.returned)||0}"></td><td><input type="number" min="0" step="any" class="form-control form-control-sm dt-issued" required readonly onfocus="this.select()" value="${Math.max(0,(Number(item.withdraw)||0)-(Number(item.returned)||0))}"></td><td class="dt-unit">—</td><td><button type="button" class="btn btn-sm btn-outline-danger dt-remove" title="حذف المادة"><i class="fa fa-times"></i></button></td>`;
    $('dsTastingTable').querySelector('tbody').appendChild(tr);
    const sel=tr.querySelector('.dt-product');
    enhanceProductSearch(sel);
    sel.addEventListener('change',()=>{const p=catalog.find(x=>String(x.code)===sel.value);tr.querySelector('.dt-unit').textContent=p?.unit||'—';calc();draftSoon();});
    tr.querySelectorAll('input').forEach(el=>el.addEventListener('input',()=>{tr.querySelector('.dt-issued').value=Math.max(0,(Number(tr.querySelector('.dt-withdraw').value)||0)-(Number(tr.querySelector('.dt-return').value)||0));calc();draftSoon();}));
    tr.querySelector('.dt-remove').addEventListener('click',()=>{tr.remove();calc();draftSoon();});
    tr.querySelector('.dt-issued').value=Math.max(0,(Number(item.withdraw)||0)-(Number(item.returned)||0));if(item.code){const p=catalog.find(x=>String(x.code)===String(item.code));tr.querySelector('.dt-unit').textContent=item.unit||p?.unit||'—';}
  }
  function addPayment(v={}) {
    if(typeof v!=='object') v={amount:v,date:''};
    const div=document.createElement('div'); div.className='col-12 col-md-6 ds-payment border rounded-3 p-3';
    const n=$('dsPayments').children.length+1;
    div.innerHTML=`<div class="d-flex justify-content-between mb-2"><strong>الدفعة ${n}</strong><button type="button" class="btn btn-sm btn-outline-danger ds-pay-remove"><i class="fa fa-trash"></i> حذف</button></div><div class="row g-2"><div class="col-6"><label class="form-label">تاريخ التسليم</label><input type="date" class="form-control ds-pay-date" required value="${escapeHtml(v.date||'')}"></div><div class="col-6"><label class="form-label">مبلغ الدفعة</label><input type="number" min="0" step="0.01" class="form-control ds-pay-amount" required onfocus="this.select()" value="${Number(v.amount)||0}"></div><div class="col-12"><label class="form-label">ملاحظات الدفعة</label><textarea class="form-control ds-pay-notes" required rows="2" placeholder="ملاحظة أو تفاصيل التسليم…">${escapeHtml(v.notes||'')}</textarea></div></div>`;
    $('dsPayments').appendChild(div); div.querySelectorAll('input').forEach(x=>x.addEventListener('input',()=>{calc();draftSoon();}));
    div.querySelector('button').addEventListener('click',()=>{div.remove();calc();draftSoon();});
  }
  function addExpense(v={}) {
    const div=document.createElement('div'); div.className='row g-2 align-items-end ds-expense mb-2';
    div.innerHTML=`<div class="col-md-6"><label class="form-label">بند المصروف</label><input class="form-control ds-exp-name" required placeholder="مثلاً: نقل أو ضيافة" value="${escapeHtml(v.name||'')}"></div><div class="col-md-4"><label class="form-label">المبلغ</label><input type="number" min="0" step="0.01" class="form-control ds-exp-amount" required onfocus="this.select()" value="${Number(v.amount)||0}"></div><div class="col-md-2"><button type="button" class="btn btn-outline-danger w-100 ds-exp-remove"><i class="fa fa-trash"></i> حذف</button></div>`;
    $('dsExpensesLines').appendChild(div); div.querySelectorAll('input').forEach(x=>x.addEventListener('input',()=>{calc();draftSoon();}));
    div.querySelector('button').addEventListener('click',()=>{div.remove();calc();draftSoon();});
  }
  let festivalPeople=[];
  const getFestivalPeople=()=>festivalPeople.slice();
  function setFestivalPeople(names){festivalPeople=[...new Set((Array.isArray(names)?names:[]).map(x=>String(x||'').trim()).filter(Boolean))];const h=$('dsFestivalPeople');if(h)h.value=JSON.stringify(festivalPeople);const t=$('dsFestivalPeopleSummary');if(t){t.textContent=festivalPeople.length?`تم اختيار ${festivalPeople.length}: ${festivalPeople.join('، ')}`:'لم يتم اختيار أشخاص';t.classList.toggle('text-danger',!festivalPeople.length);}const b=$('dsFestivalPeopleBtn');if(b){b.classList.toggle('border-danger',!festivalPeople.length);b.removeAttribute('aria-invalid');}}
  function showFestivalPeoplePicker(){const modal=document.createElement('div');modal.className='modal fade';modal.tabIndex=-1;const list=employees.map(e=>e.name).filter(Boolean);modal.innerHTML=`<div class="modal-dialog modal-lg modal-dialog-scrollable"><div class="modal-content"><div class="modal-header"><h5 class="modal-title">الأشخاص المتواجدون ضمن المهرجان</h5><button class="btn-close" data-bs-dismiss="modal" type="button"></button></div><div class="modal-body"><input class="form-control mb-2" id="dsFestivalPeopleSearch" placeholder="بحث بالاسم"><div class="d-flex gap-2 mb-2"><button type="button" class="btn btn-sm btn-outline-primary" id="dsFestivalPeopleAll">تحديد الكل الظاهر</button><button type="button" class="btn btn-sm btn-outline-secondary" id="dsFestivalPeopleNone">إلغاء التحديد</button></div><div id="dsFestivalPeopleList" class="row g-2"></div></div><div class="modal-footer"><button type="button" class="btn btn-primary" id="dsFestivalPeopleApply">اعتماد الاختيار</button></div></div></div>`;document.body.appendChild(modal);const render=()=>{const q=modal.querySelector('#dsFestivalPeopleSearch').value.trim().toLowerCase();modal.querySelector('#dsFestivalPeopleList').innerHTML=list.filter(n=>n.toLowerCase().includes(q)).map(n=>`<label class="col-md-6"><input type="checkbox" class="form-check-input me-2 ds-festival-person" value="${escapeHtml(n)}" ${festivalPeople.includes(n)?'checked':''}>${escapeHtml(n)}</label>`).join('');};render();modal.querySelector('#dsFestivalPeopleSearch').addEventListener('input',render);modal.querySelector('#dsFestivalPeopleAll').addEventListener('click',()=>modal.querySelectorAll('.ds-festival-person').forEach(c=>c.checked=true));modal.querySelector('#dsFestivalPeopleNone').addEventListener('click',()=>modal.querySelectorAll('.ds-festival-person').forEach(c=>c.checked=false));modal.querySelector('#dsFestivalPeopleApply').addEventListener('click',()=>{setFestivalPeople([...modal.querySelectorAll('.ds-festival-person:checked')].map(c=>c.value));draftSoon();saveDraft(false);bootstrap.Modal.getOrCreateInstance(modal).hide();});modal.addEventListener('hidden.bs.modal',()=>modal.remove(),{once:true});bootstrap.Modal.getOrCreateInstance(modal).show();}
  function collect(){const items=[...$('dsSalesTable').querySelectorAll('tbody tr')].map(tr=>{const sel=tr.querySelector('.ds-product'),code=sel?.value||'',p=catalog.find(x=>String(x.code)===String(code));const opt=sel?.selectedOptions&&sel.selectedOptions[0];const received=sumRecvDays(tr);const returned=Number(tr.querySelector('.ds-returned').value)||0,gifts=Number(tr.querySelector('.ds-gifts').value)||0,sold=Math.max(0,received-returned-gifts),price=Number(tr.querySelector('.ds-price').value)||0;const receiptDays=[...tr.querySelectorAll('.ds-recv-day')].map(el=>Number(el.value)||0);return {code,name:p?.name||opt?.textContent?.trim()||'',unit:p?.unit||tr.querySelector('.ds-unit')?.textContent?.trim()||'',received,returned,gifts,sold,price,total:sold*price,receiptDays};});const tastingExpenses=[...$('dsTastingTable').querySelectorAll('tbody tr')].map(tr=>{const code=tr.querySelector('.dt-product').value,p=catalog.find(x=>String(x.code)===String(code));return {code,name:p?.name||'',unit:p?.unit||'',withdraw:Number(tr.querySelector('.dt-withdraw').value)||0,returned:Number(tr.querySelector('.dt-return').value)||0,issued:Number(tr.querySelector('.dt-issued').value)||0};});const payments=[...$('dsPayments').querySelectorAll('.ds-payment')].map(x=>({date:x.querySelector('.ds-pay-date').value,amount:Number(x.querySelector('.ds-pay-amount').value)||0,notes:x.querySelector('.ds-pay-notes').value.trim()}));const expenses=[...$('dsExpensesLines').querySelectorAll('.ds-expense')].map(x=>({name:x.querySelector('.ds-exp-name').value,amount:Number(x.querySelector('.ds-exp-amount').value)||0}));const sections=directSalesSections.map((sec,index)=>({section:index+2,items:[...$(sec.tableId).querySelectorAll('tbody tr')].map(tr=>{const sel=tr.querySelector('.ds-product'),code=sel?.value||'',p=catalog.find(x=>String(x.code)===String(code));const opt=sel?.selectedOptions&&sel.selectedOptions[0];const received=sumRecvDays(tr);const returned=Number(tr.querySelector('.ds-returned').value)||0,gifts=Number(tr.querySelector('.ds-gifts').value)||0,sold=Math.max(0,received-returned-gifts),price=Number(tr.querySelector('.ds-price').value)||0;const receiptDays=[...tr.querySelectorAll('.ds-recv-day')].map(el=>Number(el.value)||0);return {code,name:p?.name||opt?.textContent?.trim()||'',unit:p?.unit||tr.querySelector('.ds-unit')?.textContent?.trim()||'',received,returned,gifts,sold,price,total:sold*price,receiptDays};})}));const allItems=[...items,...sections.flatMap(x=>x.items)];const salesTotal=allItems.reduce((s,x)=>s+x.total,0),paymentsTotal=payments.reduce((s,x)=>s+x.amount,0),pettyExpenses=expenses.reduce((s,x)=>s+x.amount,0),balance=salesTotal-(paymentsTotal+pettyExpenses);return {festival:value('festival'),dateFrom:value('dateFrom'),dateTo:value('dateTo'),coordinator:getCoordinatorValue(),festivalPeople:getFestivalPeople(),receiptDateCols:receiptDateCols.slice(),items,sections,tastingExpenses,payments,expenses,pettyExpenses,expenseNotes:'',salesTotal,paymentsTotal,balance,balanceStatus:Math.abs(balance)<0.005?'مطابق':balance>0?'نقص':'زيادة'};}
  function calc(){if(!$('dsSalesTable'))return;const d=collect();[...$('dsSalesTable').querySelectorAll('tbody tr')].forEach((tr,i)=>{const recv=tr.querySelector('.ds-received');if(recv)recv.value=d.items[i].received;tr.querySelector('.ds-sold').textContent=d.items[i].sold;tr.querySelector('.ds-line-total').textContent=money(d.items[i].total);});directSalesSections.forEach((sec,i)=>{const total=d.sections[i]?.items.reduce((a,x)=>a+x.total,0)||0;$(sec.sectionId).querySelector('.ds-section-total').textContent=money(total);[...$(sec.tableId).querySelectorAll('tbody tr')].forEach((tr,j)=>{const it=d.sections[i].items[j];const recv=tr.querySelector('.ds-received');if(recv)recv.value=it.received;tr.querySelector('.ds-sold').textContent=it.sold;tr.querySelector('.ds-line-total').textContent=money(it.total);});});$('dsSalesTotal').textContent=money(d.salesTotal);$('dsPaymentsTotal').textContent=money(d.paymentsTotal);$('dsExpensesTotal').textContent=money(d.pettyExpenses);$('dsExpensesLinesTotal').textContent=money(d.pettyExpenses);$('dsBalance').textContent=money(d.balance);$('dsBalanceStatus').textContent=d.balanceStatus;}
  let draftTimer;
  const DRAFT_DB_NAME='hamwi-direct-sales-drafts';
  const DRAFT_DB_STORE='reports';
  const DRAFT_KEY_BASE='hamwi_direct_sales_draft_v3';
  function draftOwnerId(){
    try{
      const u = (typeof getStoredUser==='function' ? getStoredUser() : null)
        || JSON.parse(localStorage.getItem('currentUser')||sessionStorage.getItem('currentUser')||'null');
      return String((u&&(u.id||u.username||u.name))||'anon').trim().toLowerCase()||'anon';
    }catch(e){ return 'anon'; }
  }
  function draftKey(){ return DRAFT_KEY_BASE + '::' + draftOwnerId(); }
  // legacy keys migrated on load
  function legacyDraftKeys(){
    return ['hamwi_direct_sales_draft_v2', 'hamwi_direct_sales_draft_v1', DRAFT_KEY_BASE];
  }
  function openDraftDb(){
    return new Promise((resolve,reject)=>{
      try{
        if(!('indexedDB' in window)) return reject(new Error('no idb'));
        const req=indexedDB.open(DRAFT_DB_NAME,1);
        req.onupgradeneeded=()=>{ const db=req.result; if(!db.objectStoreNames.contains(DRAFT_DB_STORE)) db.createObjectStore(DRAFT_DB_STORE); };
        req.onsuccess=()=>resolve(req.result);
        req.onerror=()=>reject(req.error||new Error('idb open failed'));
      }catch(e){ reject(e); }
    });
  }
  function writeDraftToIndexedDB(snapshot){
    openDraftDb().then(db=>{
      try{
        const tx=db.transaction(DRAFT_DB_STORE,'readwrite');
        tx.objectStore(DRAFT_DB_STORE).put({...snapshot, _savedAt: Date.now(), _owner: draftOwnerId()}, draftKey());
        tx.oncomplete=()=>{ try{db.close();}catch(e){} };
        tx.onerror=()=>{ try{db.close();}catch(e){} };
      }catch(e){ try{db.close();}catch(e2){} }
    }).catch(()=>{});
  }
  function deleteIndexedDraft(){
    openDraftDb().then(db=>{
      try{
        const tx=db.transaction(DRAFT_DB_STORE,'readwrite');
        const store=tx.objectStore(DRAFT_DB_STORE);
        store.delete(draftKey());
        legacyDraftKeys().forEach(k=>{ try{ store.delete(k); }catch(e){} });
        tx.oncomplete=()=>{ try{db.close();}catch(e){} };
        tx.onerror=()=>{ try{db.close();}catch(e){} };
      }catch(e){ try{db.close();}catch(e2){} }
    }).catch(()=>{});
  }
  function readDraftFromIndexedDB(){
    return openDraftDb().then(db=>new Promise(resolve=>{
      try{
        const tx=db.transaction(DRAFT_DB_STORE,'readonly');
        const store=tx.objectStore(DRAFT_DB_STORE);
        const tryKeys=[draftKey(), ...legacyDraftKeys()];
        let i=0;
        const next=()=>{
          if(i>=tryKeys.length){ try{db.close();}catch(e){} resolve(null); return; }
          const key=tryKeys[i++];
          const req=store.get(key);
          req.onsuccess=()=>{
            const v=req.result;
            if(v && typeof v==='object'){ try{db.close();}catch(e){} resolve(v); }
            else next();
          };
          req.onerror=()=>next();
        };
        next();
      }catch(e){ try{db.close();}catch(e2){} resolve(null); }
    })).catch(()=>null);
  }
  function draftSoon(){ clearTimeout(draftTimer); draftTimer=setTimeout(()=>saveDraft(false), 60); }
  function saveDraft(forceStatus){
    try{
      if(!form()) return false;
      const snapshot=collect();
      snapshot._savedAt=Date.now();
      snapshot._owner=draftOwnerId();
      snapshot._version=3;
      const json=JSON.stringify(snapshot);
      localStorage.setItem(draftKey(), json);
      // mirror to base key for older builds
      try{ localStorage.setItem(DRAFT_KEY_BASE, json); }catch(e){}
      writeDraftToIndexedDB(snapshot);
      if(forceStatus!==false){
        const st=$('dsStatus');
        if(st) st.innerHTML='<span class="text-success">تم حفظ المسودة على هذا الجهاز (تبقى حتى إرسال التقرير).</span>';
      }
      return true;
    }catch(e){
      try{ $('dsStatus').textContent='تعذر حفظ المسودة محلياً؛ تحقق من مساحة تخزين المتصفح.'; }catch(e2){}
      return false;
    }
  }
  function clearAllDrafts(){
    try{ localStorage.removeItem(draftKey()); }catch(e){}
    try{ localStorage.removeItem(DRAFT_KEY_BASE); }catch(e){}
    legacyDraftKeys().forEach(k=>{ try{ localStorage.removeItem(k); }catch(e){} });
    deleteIndexedDraft();
  }
  function formLooksEmpty(){
    try{
      const hasItem=[...document.querySelectorAll('#dsSalesTable tbody tr')].some(tr=>tr.querySelector('.ds-product')?.value);
      const hasSection=document.querySelectorAll('.ds-price-section').length>0;
      const hasPay=$('dsPayments')?.children?.length>0;
      const festival=value('festival');
      return !hasItem && !hasSection && !festival;
    }catch(e){ return true; }
  }
  async function loadDraft(force){
    try{
      if(!force && !formLooksEmpty()) return false;
      let d=null;
      // prefer owner key, then legacy
      for(const k of [draftKey(), ...legacyDraftKeys()]){
        try{ d=JSON.parse(localStorage.getItem(k)||'null'); }catch(e){ d=null; }
        if(d && typeof d==='object') break;
      }
      if(!d) d=await readDraftFromIndexedDB();
      if(!d || typeof d!=='object') return false;

      // wipe dynamic sections before rebuild
      document.querySelectorAll('.ds-price-section').forEach(el=>el.remove());
      directSalesSections=[];

      ['festival','dateFrom','dateTo'].forEach(k=>{ if(field(k)) field(k).value=d[k]??''; }); setFestivalPeople(d.festivalPeople||[]); setCoordinatorValue(d.coordinator||d.coordinatorName||''); if(Array.isArray(d.receiptDateCols)&&d.receiptDateCols.length){receiptDateCols=d.receiptDateCols.map(String);syncSalesTableHeaders();}
      const salesBody=$('dsSalesTable')?.querySelector('tbody');
      if(salesBody){ salesBody.innerHTML=''; (d.items||[]).forEach(item=>addLine(item)); }
      (d.sections||[]).forEach(sec=>{
        createNextPriceSection();
        const target=directSalesSections[directSalesSections.length-1]?.tableId;
        if(target){
          const tb=$(target)?.querySelector('tbody');
          if(tb){ tb.innerHTML=''; (sec.items||[]).forEach(item=>addLine(item,target)); }
        }
      });
      const tBody=$('dsTastingTable')?.querySelector('tbody');
      if(tBody){ tBody.innerHTML=''; (d.tastingExpenses||[]).forEach(addTastingLine); }
      if($('dsPayments')){ $('dsPayments').innerHTML=''; (d.payments||[]).forEach(addPayment); }
      if($('dsExpensesLines')){ $('dsExpensesLines').innerHTML=''; (d.expenses||[]).forEach(addExpense); }

      // refresh select2 displays after restore
      try{
        if(window.jQuery && window.jQuery.fn && window.jQuery.fn.select2){
          document.querySelectorAll('#view-direct-sales select.ds-product, #view-direct-sales select.dt-product').forEach(sel=>{
            try{ window.jQuery(sel).trigger('change'); }catch(e){}
          });
        }
      }catch(e){}

      calc();
      const st=$('dsStatus');
      if(st) st.innerHTML='<span class="text-info">تم استرجاع المسودة والأقسام المحفوظة — تبقى حتى إرسال التقرير النهائي.</span>';
      // re-save under v3 owner key
      saveDraft(false);
      return true;
    }catch(e){ console.warn('Direct sales draft load',e); return false; }
  }
  function updateOfflineBanner(){
    let ban=$('dsOfflineBanner');
    if(!ban){
      const host=$('directSalesForm')||$('view-direct-sales');
      if(!host) return;
      ban=document.createElement('div');
      ban.id='dsOfflineBanner';
      ban.className='alert alert-warning py-2';
      ban.style.display='none';
      host.prepend(ban);
    }
    if(!navigator.onLine){
      ban.style.display='';
      ban.innerHTML='وضع دون اتصال: يمكنك تعبئة التقرير والأقسام الجديدة؛ المسودة تُحفظ على الجهاز حتى يتوفر الإنترنت لإرسال التقرير النهائي.';
    }else{
      ban.style.display='none';
    }
  }
  // persist on hide/close — localStorage is sync so data survives site close
  window.addEventListener('pagehide',()=>{ clearTimeout(draftTimer); saveDraft(false); });
  document.addEventListener('visibilitychange',()=>{ if(document.visibilityState==='hidden'){ clearTimeout(draftTimer); saveDraft(false); } });
  window.addEventListener('beforeunload',()=>{ clearTimeout(draftTimer); saveDraft(false); });
  window.addEventListener('online', updateOfflineBanner);
  window.addEventListener('offline', ()=>{ updateOfflineBanner(); saveDraft(false); });
  window.addEventListener('spaViewRevisited', (ev)=>{
    try{
      if(ev?.detail?.route==='direct-sales'){ saveDraft(false); updateOfflineBanner(); }
    }catch(e){}
  });


  function resetDirectSalesForm(){
    try{
      clearAllDrafts();
      document.querySelectorAll('.ds-price-section').forEach(el=>el.remove());
      directSalesSections=[];
      ['festival','dateFrom','dateTo'].forEach(k=>{ if(field(k)) field(k).value=''; });
      try{ setCoordinatorValue(''); }catch(e){ const s=$('dsCoordinatorSelect'); if(s){ s.value=''; try{ if(window.jQuery) window.jQuery(s).val(null).trigger('change'); }catch(e2){} } }
      const st=$('dsSalesTable')?.querySelector('tbody'); if(st) st.innerHTML='';
      const tt=$('dsTastingTable')?.querySelector('tbody'); if(tt) tt.innerHTML='';
      if($('dsPayments')) $('dsPayments').innerHTML='';
      if($('dsExpensesLines')) $('dsExpensesLines').innerHTML='';
      addLine(); addTastingLine(); addPayment({date:new Date().toISOString().slice(0,10)}); addExpense();
      calc();
    }catch(e){ console.warn('resetDirectSalesForm', e); }
  }
  function escapeHtml(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
  async function handleDirectSalesPage(){if(!$('directSalesForm'))return;const firstBoot=!$('directSalesForm').dataset.ready;if(firstBoot)$('directSalesForm').dataset.ready='1';let localCatalog=[];try{const r=await fetch('direct-sales-products.json');localCatalog=await r.json();}catch(e){localCatalog=[];}let db=null;try{db=await getDbData();}catch(e){console.warn('Direct sales cached Products lookup',e);}if(navigator.onLine){try{const fresh=await apiGet('getInitialData',{forceRefresh:1,v:(typeof APP_DB_VERSION!=='undefined'?APP_DB_VERSION:'ds')});if(fresh&&fresh.status!=='error'&&(fresh.products||fresh.locations||fresh.employees)){db=fresh;try{window.appData=fresh;}catch(_){}}}catch(e){console.warn('Direct sales Products force-refresh',e);if(!db){try{db=await apiGet('getInitialData',{v:(typeof APP_DB_VERSION!=='undefined'?APP_DB_VERSION:'ds')});if(!db||db.status==='error')db=null;}catch(e2){console.warn('Direct sales Products fallback',e2);}}}}const sheetProducts=Object.values(db?.products||{}).flat().filter(p=>p&&String(p.name||'').trim());const localByName=new Map(localCatalog.map(p=>[String(p.name||'').trim().toLowerCase(),p]));if(sheetProducts.length){const seen=new Set();catalog=sheetProducts.map(p=>{const name=String(p.name||'').trim(),catRaw=String(p.category||p.type||p['تصنيف المادة']||'').trim(),key=name.toLowerCase()+'\t'+catRaw.toLowerCase(),local=localByName.get(name.toLowerCase())||{},code=String(local.code||p.barcode||name)+ (catRaw?('-'+catRaw.slice(0,8)):'');if(seen.has(key))return null;seen.add(key);const sheetPrice=dsPriceNumber(p.price ?? p.salePrice ?? p.sellingPrice ?? p.unitPrice ?? p.productPrice ?? p['السعر'] ?? p['سعر البيع'] ?? p['سعر المادة'] ?? p['السعر للمادة'] ?? local.price ?? local.salePrice);const merged={...p,...local,code:String(local.code||p.code||p.productCode||p.itemCode||p.barcode||p.barCode||p.ean||p.ean13||p.upc||p.sku||p['رمز المادة']||p['الباركود']||p['باركود المادة']||name),name,unit:String(local.unit||p.unit||p['الوحدة']||'قطعة'),price:Number.isFinite(sheetPrice)?sheetPrice:0,barcode:String(p.barcode||p.barCode||p.ean||p.ean13||p.upc||p.sku||p.code||p.productCode||p.itemCode||p['رمز المادة']||p['الباركود']||p['باركود المادة']||local.barcode||local.code||''),category:String(p.category||p.type||p['تصنيف المادة']||''),manufacturer:String(p.manufacturer||p.company||p['الشركة المصنعة']||''),weightGrams:Number(p.weightGrams||p.weight||0)};indexProductPrice(merged,merged.price);indexProductPrice(merged,p.price ?? p.salePrice ?? p.sellingPrice ?? p.unitPrice ?? p.productPrice ?? p['السعر'] ?? p['سعر البيع'] ?? p['سعر المادة'] ?? p['السعر للمادة'] ?? local.price ?? local.salePrice);return merged;}).filter(Boolean);}else{catalog=localCatalog;console.warn('Products sheet list unavailable; using bundled catalog fallback.');}/* أزل الصف الثابت القديم وأعد إنشاء الصف الأساسي عبر addLine حتى يرتبط بجلب السعر والحفظ والمسارات نفسها */$('dsSalesTable').querySelector('tbody').innerHTML='';try{const u=await apiGet('getDirectSalesEmployees');employees=Array.isArray(u)?u:(u?.employees||u?.users||u?.data||[]);employees=employees.map(e=>({id:String(e.id||''),name:String(e.displayName||e.fullName||e.employeeName||e.name||'').trim(),username:String(e.username||e.userName||'').trim()})).filter(e=>e.name);if(!employees.length){try{const dbEmps=(db&&db.employees)||[];employees=(Array.isArray(dbEmps)?dbEmps:[]).map(e=>({id:String(e.id||''),name:String(e.name||'').trim(),username:String(e.username||'').trim()})).filter(e=>e.name);}catch(_){}} if(employees.length)localStorage.setItem('hamwi_direct_sales_employees_cache',JSON.stringify(employees));}catch(e){try{employees=JSON.parse(localStorage.getItem('hamwi_direct_sales_employees_cache')||'[]');}catch(_){employees=[];}console.warn('Direct sales Employees cached fallback',e);}const sel=$('dsCoordinatorSelect');let preservedCoordinator='';try{preservedCoordinator=getCoordinatorValue();}catch(e){}try{const raw=localStorage.getItem(typeof draftKey==='function'?draftKey():'hamwi_direct_sales_draft_v3')||localStorage.getItem('hamwi_direct_sales_draft_v3')||localStorage.getItem('hamwi_direct_sales_draft_v2');if(raw){const dd=JSON.parse(raw);if(dd&&dd.coordinator)preservedCoordinator=String(dd.coordinator);} }catch(e){}if(sel){sel.innerHTML='<option value="">اختر الموظف من Employees…</option>'+employees.filter(x=>x.name).map(x=>`<option value="${escapeHtml(x.name)}">${escapeHtml(x.name)}</option>`).join('');}if(window.jQuery&&window.jQuery.fn&&window.jQuery.fn.select2){try{if(window.jQuery(sel).hasClass('select2-hidden-accessible'))window.jQuery(sel).select2('destroy');}catch(e){}window.jQuery(sel).select2({theme:'bootstrap-5',width:'100%',placeholder:'ابحث واختر المنسق…',allowClear:true,dir:'rtl'});}if(preservedCoordinator)setCoordinatorValue(preservedCoordinator);try{$('dsCoordinatorSelect')?.addEventListener('change',()=>{draftSoon();saveDraft(false);});if(window.jQuery){window.jQuery($('dsCoordinatorSelect')).on('change.select2',()=>{draftSoon();saveDraft(false);});}}catch(e){}$('dsFestivalPeopleBtn')?.addEventListener('click',showFestivalPeoplePicker);$('dsAddLine').addEventListener('click',()=>openProductPicker('sales'));$('dsAddReceiptDateCol')?.addEventListener('click',()=>addReceiptDateColumn());
    // تحديد كامل النص داخل حقول الأرقام عند التركيز
    document.querySelector('#view-direct-sales')?.addEventListener('focusin', (e)=>{
      const t=e.target;
      if(t && t.matches && t.matches('input[type="number"], input.ds-recv-day, input.ds-price, input.ds-returned, input.ds-gifts, input.ds-received')){
        try{ setTimeout(()=>{ try{ t.select(); }catch(err){} }, 0); }catch(err){}
      }
    });
    $('dsCreatePriceSection').addEventListener('click',createNextPriceSection);syncSalesTableHeaders();$('dsBarcodeInput').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();chooseProductByBarcode(e.currentTarget.value);}});
  $('dsBarcodeInput').addEventListener('input',e=>{const input=e.currentTarget;if(input.value.length>=6){clearTimeout(input._dsBarcodeTimer);input._dsBarcodeTimer=setTimeout(()=>{if(document.activeElement===input&&input.value.length>=6)chooseProductByBarcode(input.value);},220);}});
  $('dsBarcodeInput').addEventListener('focus',e=>e.currentTarget.select());$('dsBarcodeClear')?.addEventListener('click',()=>{$('dsBarcodeInput').value='';$('dsBarcodeStatus').textContent='تم مسح حقل الباركود.';$('dsBarcodeInput').focus();});$('dsBarcodeCamera').addEventListener('click',startCameraBarcode);$('dsAddTastingLine').addEventListener('click',()=>openProductPicker('tasting'));$('dsAddPayment').addEventListener('click',()=>{addPayment();draftSoon();});$('dsAddExpense').addEventListener('click',()=>{addExpense();draftSoon();});$('dsSaveDraft').addEventListener('click',saveDraft);$('dsClear').addEventListener('click',()=>{if(!confirm('مسح جميع بيانات النموذج والمسودة؟'))return;form().reset();$('dsSalesTable').querySelector('tbody').innerHTML='';directSalesSections.forEach(sec=>$(sec.sectionId).remove());directSalesSections=[];$('dsTastingTable').querySelector('tbody').innerHTML='';$('dsPayments').innerHTML='';$('dsExpensesLines').innerHTML='';clearAllDrafts();addLine();calc();$('dsStatus').textContent='تم مسح النموذج.';});form().addEventListener('input',()=>{calc();draftSoon();});form().addEventListener('change',()=>{calc();draftSoon();});document.querySelector('#view-direct-sales')?.addEventListener('keydown',e=>{const h=e.target.closest('.ds-collapse-head');if(h&&(e.key==='Enter'||e.key===' ')){e.preventDefault();h.click();}});form().addEventListener('submit',async e=>{e.preventDefault();const d=collect();if(!festivalPeople.length){const peopleBtn=$('dsFestivalPeopleBtn');if(peopleBtn){peopleBtn.classList.add('border-danger');peopleBtn.setAttribute('aria-invalid','true');peopleBtn.focus();}const peopleSummary=$('dsFestivalPeopleSummary');if(peopleSummary){peopleSummary.textContent='مطلوب اختيار شخص واحد على الأقل ضمن المهرجان';peopleSummary.classList.add('text-danger');} $('dsStatus').innerHTML='<span class="text-danger">يرجى اختيار الأشخاص المتواجدين ضمن المهرجان قبل حفظ التقرير.</span>';return;}if(!form().checkValidity()){const invalid=form().querySelector(':invalid');const collapse=invalid?.closest('.collapse');if(collapse&&!collapse.classList.contains('show')&&window.bootstrap?.Collapse){window.bootstrap.Collapse.getOrCreateInstance(collapse).show();}form().reportValidity();$('dsStatus').innerHTML='<span class="text-danger">يرجى تعبئة جميع الحقول المطلوبة قبل الحفظ.</span>';return;}if(!d.items.length||!d.tastingExpenses.length||!d.payments.length||!d.expenses.length){$('dsStatus').innerHTML='<span class="text-danger">يجب وجود صنف بيع ومادة تذوق وبند مصروف ودفعة واحدة على الأقل، مع تعبئة حقولها.</span>';return;}if(!navigator.onLine){$('dsStatus').innerHTML='<span class="text-danger">الحفظ النهائي يحتاج اتصالاً بالإنترنت. المسودة محفوظة محلياً.</span>';return;}const btn=form().querySelector('[type="submit"]');btn.disabled=true;btn.innerHTML='<i class="fa fa-spinner fa-spin me-1"></i>جارٍ الحفظ…';try{const res=await apiPost('saveDirectSalesReport',d);if(res?.status!=='success')throw new Error(res?.message||'تعذر الحفظ');resetDirectSalesForm();$('dsStatus').innerHTML=`<div class="alert alert-success">${escapeHtml(res.message||'تم الحفظ')} <small>رقم التقرير: ${escapeHtml(String(res.id||''))}</small></div>`;}catch(err){$('dsStatus').innerHTML=`<div class="alert alert-danger">${escapeHtml(err.message||'فشل الحفظ')} — تم الاحتفاظ بالمسودة.</div>`;saveDraft();}finally{btn.disabled=false;btn.innerHTML='<i class="fa fa-check me-1"></i>حفظ التقرير النهائي';}});updateOfflineBanner();if(firstBoot){await loadDraft(true);}else{await loadDraft(false);saveDraft(false);}try{let d=null;for(const k of [typeof draftKey==='function'?draftKey():'', 'hamwi_direct_sales_draft_v3','hamwi_direct_sales_draft_v2']){if(!k)continue;try{d=JSON.parse(localStorage.getItem(k)||'null');}catch(e){d=null;}if(d&&d.coordinator)break;}if(d&&d.coordinator)setCoordinatorValue(d.coordinator);}catch(e){}if(!$('dsSalesTable').querySelector('tbody tr'))addLine();if(!$('dsTastingTable').querySelector('tbody tr'))addTastingLine();if(!$('dsPayments').children.length)addPayment({date:new Date().toISOString().slice(0,10)});if(!$('dsExpensesLines').children.length)addExpense();calc();}
  if(typeof registerView==='function')registerView('direct-sales',handleDirectSalesPage);
})();
