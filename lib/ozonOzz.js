// Dedicated all-products CPO reports. Persist aggregates only, never order IDs.
// Advertising statistics identify the cost recipient; Seller accruals remain the money source.
import { probe } from '../scripts/ozon-ozz-probe.mjs';

const DAY = 86400000;
const REFRESH = 3 * 3600000;
const START = '2026-12-01'; // the month of the established 21 December experiment
const iso = n => new Date(n).toISOString().slice(0, 10);
const valid = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && iso(Date.parse(s)) === s;
function dateOf(v) {
  const s = String(v ?? '');
  const ru = /^(\d{2})\.(\d{2})\.(\d{4})(?:$|[ T])/.exec(s);
  // ISO timestamp with an explicit offset represents an instant; use the Moscow day.
  const d = ru ? [ru[3],ru[2],ru[1]].join('-') : /T.*(?:Z|[+-]\d\d:\d\d)$/.test(s) && Number.isFinite(Date.parse(s)) ? iso(Date.parse(s)+10800000) : s.slice(0,10);
  if (!valid(d)) throw Error('Некорректная дата в отчёте ОЗЗ');
  return d;
}
function integer(v, decimals=0) {
  if (v === null || v === undefined || !['string','number'].includes(typeof v)) throw Error('Нет числового поля в отчёте ОЗЗ');
  const s = String(v).replace(/\s/g,'').replace(',','.');
  if (!/^-?\d+(?:\.\d+)?$/.test(s)) throw Error('Некорректное число в отчёте ОЗЗ');
  const n = Number(s) * 10**decimals;
  if (!Number.isSafeInteger(Math.round(n)) || Math.abs(n-Math.round(n))>0.00001) throw Error('Некорректная точность числа в отчёте ОЗЗ');
  return Math.round(n);
}
const money = v => integer(v,2);
const optional = (v,fn) => v==null||String(v).trim()===''?null:fn(v);
const equal = (v,cents) => typeof v==='number' && Number.isFinite(v) && Math.round(v*100)===cents;
const skuOf = v => { const s=String(v??''); if(!/^\d{1,15}$/.test(s)||Number(s)<=0)throw Error('Нет SKU в отчёте ОЗЗ'); return String(Number(s)); };
const add = (a,b) => {const n=a+b;if(!Number.isSafeInteger(n))throw Error('Слишком большая сумма ОЗЗ');return n;};

export function normalizeOzz(orders, products, period) {
  if(!valid(period.from)||!valid(period.to)||period.from>period.to||!Array.isArray(orders?.rows)||!Array.isArray(products?.rows))throw Error('Неподдерживаемая структура отчёта ОЗЗ');
  const days = {};
  const day = v => {
    const d=dateOf(v);
    if(d<period.from||d>period.to)throw Error('Дата отчёта ОЗЗ вне запрошенного периода');
    return days[d] ||= {items:{},daily:null,ambiguous:false};
  };
  for(const r of orders.rows) {
    const d=day(r.date);
    const sku=skuOf(r.sku), advSku=skuOf(r.adv_sku);
    const expense=money(r.adv_money_spent), quantity=integer(r.quantity);
    if(expense<0||quantity<0||sku!==advSku)d.ambiguous=true;
    const it=d.items[sku] ||= {cents:0,units:0,rows:0};
    it.cents=add(it.cents,expense);it.units=add(it.units,quantity);it.rows++;
  }
  for(const r of products.rows) {
    const d=day(r.date);
    if(d.daily)throw Error('Повтор даты в сводке ОЗЗ');
    // The daily report schema can vary. An absent metric is not zero.
    const expense=r.expense??r.spend??r.money_spent??r.adv_money_spent??r.cost??r.spent??r.expenses;
    d.daily={cents:money(expense),salesSearch:optional(r.sales_from_search,money),salesRecommendation:optional(r.sales_from_recommendation,money),ordersSearch:optional(r.orders_from_search,integer),ordersRecommendation:optional(r.orders_from_recommendation,integer)};
  }
  return {period:{...period},days};
}

export async function fetchOzz(period, {probeImpl=probe,fetchImpl=fetch}={}) {
  const reports=[];
  const result=await probeImpl({...period,clientId:process.env.OZON_PERF_CLIENT_ID,clientSecret:process.env.OZON_PERF_CLIENT_SECRET,
    fetchImpl:async(u,o)=>{
      const r=await fetchImpl(u,o);
      if(r.ok&&u.pathname==='/api/client/statistics/report')reports.push(await r.clone().json());
      return r;
    }});
  if(!result?.reports?.every(r=>r.ok)||reports.length!==2)throw Error('Не получены оба отчёта ОЗЗ');
  return normalizeOzz(reports[0],reports[1],period);
}
export function ozzRanges(now=new Date()) {
  const msk=new Date(now.getTime()+10800000);
  const y=msk.getUTCFullYear(), m=msk.getUTCMonth();
  return [{from:iso(Date.UTC(y,m-1,1)),to:iso(Date.UTC(y,m,1)-DAY)},{from:iso(Date.UTC(y,m,1)),to:msk.toISOString().slice(0,10)}].filter(p=>p.from>=START);
}
export async function syncOzz(old={},now=new Date(),load=fetchOzz) {
  const cache={...old};
  for(const p of ozzRanges(now)) {
    const key=p.from.slice(0,7), prev=cache[key];
    if(prev?.requestedTo===p.to && now.getTime()-(prev.attemptAt||0)<REFRESH)continue;
    try {cache[key]={report:await load(p),requestedTo:p.to,attemptAt:now.getTime(),at:now.toISOString(),error:null};}
    catch {cache[key]={...prev,requestedTo:p.to,attemptAt:now.getTime(),error:'ОЗЗ: отчёт не получен или структура не распознана; распределение остановлено'};}
  }
  return cache;
}

// Only use a fully covered and successful set of requested dates. The two
// Performance reports must independently agree on expense before allocation.
export function periodOzz(cache,period) {
  if(!valid(period?.from)||!valid(period?.to)||period.from>period.to)return null;
  const items={}, daily={cents:0,salesSearch:0,salesRecommendation:0,ordersSearch:0,ordersRecommendation:0};
  let total=0, units=0, ambiguous=false, completeOrderDays=true, daysReturned=0, at=null;
  for(let t=Date.parse(period.from);t<=Date.parse(period.to);t+=DAY) {
    const date=iso(t), c=cache?.[date.slice(0,7)];
    if(!c?.report||c.error||c.report.period.from>date||c.report.period.to<date)return null;
    if(!at||c.at<at)at=c.at;
    const d=c.report.days[date];
    if(!d?.daily){if(Object.keys(d?.items||{}).length)completeOrderDays=false;}
    else {daysReturned++;for(const k of Object.keys(daily))daily[k]=daily[k]==null||d.daily[k]==null?null:add(daily[k],d.daily[k]);}
    if(d?.ambiguous)ambiguous=true;
    for(const [sku,v] of Object.entries(d?.items||{})) {
      const it=items[sku] ||= {cents:0,units:0,rows:0};
      for(const k of Object.keys(it))it[k]=add(it[k],v[k]);
      total=add(total,v.cents);units=add(units,v.units);
    }
  }
  return {period:{...period},at,total:total/100,units,items:Object.fromEntries(Object.entries(items).map(([k,v])=>[k,{spend:v.cents/100,units:v.units,rows:v.rows}])),
    daily:daysReturned?{daysReturned,daysRequested:Math.round((Date.parse(period.to)-Date.parse(period.from))/DAY)+1,spend:daily.cents/100,salesSearch:daily.salesSearch==null?null:daily.salesSearch/100,salesRecommendation:daily.salesRecommendation==null?null:daily.salesRecommendation/100,ordersSearch:daily.ordersSearch,ordersRecommendation:daily.ordersRecommendation}:null,
    verified:daysReturned>0&&completeOrderDays&&!ambiguous&&total===daily.cents,ambiguous};
}

// Only use the matching NON_ITEM pool. Unknown service types, mixed financial
// buckets, negative corrections, cross-SKU models and differences stay shared.
function pool(byType) {
  let sum=0,generic=0;
  for(const [name,v] of Object.entries(byType||{})) {
    if(!/^NON_ITEM → (?:Продвижение товара|Оплата за заказ(?:.*)?)$/i.test(name))continue;
    if(typeof v!=='number'||!Number.isFinite(v)||v>0)return null;
    const c=Math.round(-v*100);sum+=c;if(/Продвижение товара$/i.test(name))generic+=c;
  }
  return {sum,generic};
}
function verifiedPool(byType,summary) {
  const p=pool(byType), cents=Math.round((summary?.total||0)*100);
  if(!summary?.verified||!p||cents<=0||p.sum!==cents)return null;
  // Never remove a financial pool unless every attributed SKU is valid and
  // the actual per-SKU amounts conserve the exact amount in kopecks.
  let detailCents=0;
  try {
    for(const [sku,v] of Object.entries(summary.items||{})){
      skuOf(sku);
      const n=money(v?.spend);
      if(n<0)return null;
      detailCents=add(detailCents,n);
    }
  } catch {return null;}
  if(detailCents!==cents)return null;
  return {...p,cents};
}
const samePeriod=(a,b)=>a?.from===b?.from&&a?.to===b?.to;
const blankItem=sku=>({sku:Number(sku),name:'',article:'',fees:{commission:0,acquiring:0,logistics:0,storage:0,penalties:0,other:0,ads:0},sold:{soldQty:0,retQty:0,soldAmt:0,soldLoyal:0,retAmt:0,retLoyal:0},comp:0,buyout:0});
function approved(summary,p,legacy) {
  // Generic financial labels require independent agreement with the existing
  // campaign-level CPO stats; don't reinterpret a random matching fee.
  if(!p.generic)return true;
  if(!Array.isArray(legacy))return false;
  const cpo=legacy.filter(c=>/оплата за заказ/i.test(c.tool||''));
  return cpo.length>0&&cpo.every(c=>!c.sku&&typeof c.spend==='number')&&equal(cpo.reduce((n,c)=>n+c.spend,0),p.cents);
}
export function allocateOzzAccruals(ds,summary,legacy) {
  if(ds?.type!=='accruals'||ds.source!=='api'||!samePeriod(ds.period,summary?.period))return ds;
  const a=ds.data,p=verifiedPool(a?.adsOtherByType,summary);
  if(a?.ozzAllocated||!p||!approved(summary,p,legacy)||!Number.isFinite(a.adsOther)||Math.round(a.adsOther*100)<p.cents)return ds;
  const copy=structuredClone(ds);
  copy.data.adsOther=(Math.round(a.adsOther*100)-p.cents)/100;
  for(const [sku,v] of Object.entries(summary.items)){
    const it=copy.data.items[sku] ||= blankItem(sku);
    it.fees.ads=(Math.round((it.fees.ads||0)*100)+Math.round(v.spend*100))/100;
  }
  copy.warnings=[...(copy.warnings||[]),'ОЗЗ «Все товары»: расходы по SKU распределены после сверки двух отчётов Performance и финансовых начислений. Общая сумма расходов не изменена.'];
  copy.data.ozzAllocated=summary.total;
  return copy;
}
export function allocateOzzComparison(finance,summary,legacy) {
  if(finance?.source!=='api'||!samePeriod(finance.period,summary?.period))return finance;
  const p=verifiedPool(finance.sharedAdsByType,summary);
  if(finance.ozzAllocated||!p||!approved(summary,p,legacy)||!Number.isFinite(finance.cpo)||!Number.isFinite(finance.otherAds)||Math.round(finance.otherAds*100)<p.generic||Math.round(finance.cpo*100)<p.cents-p.generic)return finance;
  const shared=(finance.campaigns||[]).filter(c=>!c.id);
  if(shared.length!==1||!Number.isFinite(shared[0].spend)||Math.round(shared[0].spend*100)<p.cents)return finance;
  const copy=structuredClone(finance);
  const rest=(Math.round(shared[0].spend*100)-p.cents)/100;
  copy.campaigns=copy.campaigns.flatMap(c=>c.id?[c]:rest?[{...c,spend:rest}]:[]);
  copy.otherAds=(Math.round(finance.otherAds*100)-p.generic)/100;
  copy.cpo=(Math.round(finance.cpo*100)+p.generic)/100;copy.adsReconciled=!!p.generic;copy.ozzAllocated=summary.total;
  for(const [sku,v] of Object.entries(summary.items)){
    const it=copy.items[sku] ||= {sku:Number(sku),name:'',net:0,total:0,sold:0,returned:0,ads:0};
    it.ads=(Math.round(it.ads*100)+Math.round(v.spend*100))/100;
    it.total=(Math.round(it.total*100)-Math.round(v.spend*100))/100;
  }
  return copy;
}

// CPC: finance supplies the amount; only confirmed single-SKU campaigns
// with the same period and exact total can identify the recipient.
const CPC_LABEL='NON_ITEM → Оплата за клик';
function cpcSplit(byType,allByType,legacy,comparison) {
  const v=byType?.[CPC_LABEL];
  if(typeof v!=='number'||!Number.isFinite(v)||v>=0||!Array.isArray(legacy))return null;
  let cents;try{cents=money(-v);}catch{return null;}
  // All explicit CPC charges must be shared, not already assigned to SKU.
  if(allByType?.[CPC_LABEL]!==v||Object.entries(allByType).some(([k,n])=>k!==CPC_LABEL&&/оплат[аы] за клик/i.test(k)&&n!==0))return null;
  const items={};let sum=0;
  for(const c of legacy){
    if(typeof c.spend!=='number'||!Number.isFinite(c.spend))return null;
    if(c.spend===0)continue;
    const payment=String(c.paymentType||'').toUpperCase();
    const cpc=/^(CPC|PAYMENT_TYPE_CPC)$/.test(payment)||(!payment&&comparison&&c.tool==='Оплата за клик');
    const cpo=/^(CPO|PAYMENT_TYPE_CPO)$/.test(payment)||(!payment&&comparison&&c.tool==='Оплата за заказ');
    if(cpo)continue;
    if(!cpc||c.spend<0||!Number.isSafeInteger(c.sku)||c.sku<=0)return null;
    let n;try{n=money(c.spend);}catch{return null;}
    items[c.sku]=(items[c.sku]||0)+n;sum+=n;
  }
  return sum===cents?{cents,items}:null;
}
export function allocateCpcAccruals(ds,ads) {
  if(ds?.type!=='accruals'||ds.source!=='api'||ads?.source!=='api'||!samePeriod(ds.period,ads.period))return ds;
  const a=ds.data,p=cpcSplit(a?.adsOtherByType,a?.byType,ads.data?.campaigns,false);
  if(a?.cpcAllocated||!p||!Number.isFinite(a.adsOther)||Math.round(a.adsOther*100)<p.cents)return ds;
  const copy=structuredClone(ds);
  copy.data.adsOther=(Math.round(a.adsOther*100)-p.cents)/100;
  for(const [sku,cents] of Object.entries(p.items)){
    const it=copy.data.items[sku] ||= blankItem(sku);
    it.fees.ads=(Math.round((it.fees.ads||0)*100)+cents)/100;
  }
  copy.data.cpcAllocated=p.cents/100;
  copy.warnings=[...(copy.warnings||[]),'Оплата за клик: расходы по SKU распределены после точной сверки начислений и статистики кампаний. Итог расходов не изменён.'];
  return copy;
}
export function allocateCpcComparison(finance,ads) {
  if(finance?.source!=='api'||ads?.source!=='api'||!samePeriod(finance.period,ads.period))return finance;
  const p=cpcSplit(finance.sharedAdsByType,finance.byType,ads.campaigns,true);
  if(finance.cpcAllocated||!p||!equal(finance.cpc,p.cents))return finance;
  const shared=(finance.campaigns||[]).filter(c=>!c.id);
  if(shared.length!==1||!Number.isFinite(shared[0].spend)||Math.round(shared[0].spend*100)<p.cents)return finance;
  const copy=structuredClone(finance),rest=(Math.round(shared[0].spend*100)-p.cents)/100;
  copy.campaigns=copy.campaigns.flatMap(c=>c.id?[c]:rest?[{...c,spend:rest}]:[]);
  for(const [sku,cents] of Object.entries(p.items)){
    const it=copy.items[sku] ||= {sku:Number(sku),name:'',net:0,total:0,sold:0,returned:0,ads:0};
    it.ads=(Math.round(it.ads*100)+cents)/100;
    it.total=(Math.round(it.total*100)-cents)/100;
  }
  copy.cpcAllocated=p.cents/100;
  return copy;
}
export function allocateVerifiedAccruals(ds,summary,ads) {
  const legacy=ads?.source==='api'&&samePeriod(ds?.period,ads.period)?ads.data?.campaigns:undefined;
  return allocateCpcAccruals(allocateOzzAccruals(ds,summary,legacy),ads);
}
export function allocateVerifiedComparison(finance,summary,ads) {
  const legacy=ads?.source==='api'&&samePeriod(finance?.period,ads.period)?ads.campaigns:undefined;
  return allocateCpcComparison(allocateOzzComparison(finance,summary,legacy),ads);
}
