// Read-only monitoring of existing sync results. No Ozon requests or campaign writes.
import { planWindows } from './ozonReports.js';
import { windowCalc } from './ozonDigest.js';

const finite=Number.isFinite;
const day=now=>new Date(now.getTime()+3*3600000).toISOString().slice(0,10);
const same=(a,b)=>a?.from===b?.from&&a?.to===b?.to;
const recent=(at,now,maxAge)=>{const t=Date.parse(at);return finite(t)&&t<=now.getTime()&&now.getTime()-t<=maxAge;};
const round=n=>finite(n)?Math.round(n*100)/100:null;
const change=(a,b)=>finite(a)&&finite(b)&&b>0?round((a/b-1)*100):null;

export function buildOzonMonitor(db,enabled=[],now=new Date(),syncMinutes=30){
  const maxAge=Math.max(90,3*Math.max(5,Number(syncMinutes)||30))*60000;
  const today=day(now),cfg=db.store?.ozonConfig||{},raw=db.raw||{},status=db.status||{};
  const expected=planWindows(now),d7=expected.find(w=>w.key==='d7'),p7=expected.find(w=>w.key==='p7');
  const notices=[];
  const warn=(level,text)=>notices.push({level,text});
  const sources=['ozon','ozonPerf'].map(key=>{
    const s=status[key]||{},r=raw[key],on=enabled.includes(key);
    const state=!on?'off':s.ok===false?'error':s.ok!==true||!recent(s.lastOkAt,now,maxAge)||!r?'stale':(r.reportsError||r.analyticsError||r.stockError)?'partial':'ok';
    return {key,state,at:s.lastOkAt||null};
  });
  const seller=sources[0],perf=sources[1];
  for(const s of sources)if(s.state!=='ok')warn(s.state==='error'?'critical':'warning',(s.key==='ozon'?'Seller API':'Performance API')+': '+({off:'не подключён',error:'последний запрос завершился ошибкой',stale:'нет свежего успешного обновления',partial:'часть отчётов не получена'}[s.state])+'. Проверьте подключение и доступность отчётов; старые данные не считаются свежими.');
  const o=raw.ozon||{};
  if(perf.state==='ok'&&Object.values(raw.ozonPerf?.ozz||{}).some(x=>x?.error))warn('warning','Есть ошибки детального отчёта «Оплата за заказ». Распределение рекламы по SKU может быть неполным.');
  const sellerFresh=['ok','partial'].includes(seller.state);
  // Проверяем фактически полученные данные, не определяем тариф по HTTP-ошибке.
  const access=sellerFresh&&o.access?o.access:null;
  const capabilities={
    finance: access?.finance==='available'?'available':access?.finance==='unavailable'?'unavailable':'unknown',
    orders: access?.analytics==='extended'||access?.analytics==='basic'?'available':access?.analytics==='unavailable'?'unavailable':'unknown',
    funnel: access?.analytics==='extended'?'available':access?.analytics==='basic'?'limited':access?.analytics==='unavailable'?'unavailable':'unknown',
    stock: access?.stock==='warehouse'?'available':access?.stock==='product'?'limited':access?.stock==='unavailable'?'unavailable':'unknown',
    advertising: perf.state==='ok'?'available':perf.state==='error'?'unavailable':perf.state==='partial'?'limited':'unknown'
  };
  if(capabilities.stock==='limited')warn('warning','Остатки получены резервным методом: количество товара в пути не подтверждено.');
  if(capabilities.funnel==='limited')warn('warning','Доступна базовая аналитика заказов; расширенная воронка ограничена. Это не подтверждает статус подписки.');
  if(capabilities.finance==='unavailable')warn('warning','Финансовые начисления получены не полностью; проверьте доступ к Seller API.');
  const getFinance=period=>{
    if(!sellerFresh||o.reportsError)return null;
    const w=o.comparison?.find(w=>w.key===period.key&&same(w,period)&&same(w.finance?.period,period)&&recent(w.at,now,maxAge));
    const f=w?.finance;
    if(!f||![f.net,f.total,f.sold,f.returned,f.spend].every(finite))return null;
    const items=Object.values(f.items||{});
    const costs=cfg.costs||{};
    let missing=0, cost=0;
    for(const it of items){
      if(!finite(it.sold)||!finite(it.returned)){missing++;continue;}
      const qty=it.sold-it.returned;
      if(qty!==0&&(!finite(costs[it.sku])||costs[it.sku]<0)){missing++;continue;}
      cost+=qty*(costs[it.sku]||0);
    }
    const taxSet=finite(cfg.tax)&&cfg.tax>=0&&cfg.tax<=100;
    const profit=taxSet&&!missing?f.total-Math.max(0,f.net)*cfg.tax/100-cost:null;
    return {income:round(f.net),qty:f.sold-f.returned,ads:round(f.spend),profit:round(profit),drr:f.net>0?round(f.spend/f.net*100):null,missing,taxSet};
  };
  const current=getFinance(d7),previous=getFinance(p7);
  const delta=current&&previous?{income:change(current.income,previous.income),qty:change(current.qty,previous.qty),ads:change(current.ads,previous.ads),profit:finite(current.profit)&&finite(previous.profit)?round(current.profit-previous.profit):null}:null;
  if(!current)warn('warning','Нет свежих начислений за завершённые 7 дней. Продажи, расход рекламы и прибыль не оценены.');
  else{
    if(current.profit===null)warn('warning','Расчёт прибыли недоступен: проверьте себестоимость и налоговый резерв.');
    else if(current.profit<0)warn('critical','Расчётная прибыль за последние 7 дней отрицательная. Проверьте начисления, рекламу и расходы.');
    if(finite(delta?.qty)&&delta.qty<=-20)warn('warning','Реализации снизились минимум на 20% к предыдущим 7 дням. Проверьте остатки, видимость и сезонность.');
    if(finite(delta?.ads)&&delta.ads>=20)warn('warning','Расход рекламы вырос минимум на 20% к предыдущим 7 дням. Проверьте эффективность кампаний.');
    const goal=finite(cfg.goals?.drr)&&cfg.goals.drr>0?cfg.goals.drr:null;
    if(goal!==null&&current.drr!==null&&current.drr>goal)warn('warning','Доля рекламы в доходе выше заданной цели '+goal+'%. Проверьте расходы по товарам.');
  }
  const yesterday=o.days?.[d7.to];
  const orders=sellerFresh&&!o.analyticsError&&finite(yesterday?.ordered)?yesterday.ordered:null;
  const orderedAmount=sellerFresh&&!o.analyticsError&&finite(yesterday?.revenue)?round(yesterday.revenue):null;
  if(sellerFresh&&!o.analyticsError&&yesterday&&(!finite(yesterday.views)||!finite(yesterday.delivered)))warn('warning','Расширенные показатели Seller Analytics (показы или выкупы) недоступны. Воронку при необходимости фиксируйте вручную.');
  if(orders===null)warn('warning','Нет подтверждённых вчерашних заказов из Seller Analytics. Отсутствие данных не означает нулевые продажи.');
  const stock=o.reports?.find(r=>r.type==='stock'&&r.snapshotDate===today&&recent(r.loadedAt,now,maxAge));
  const stocks=sellerFresh&&!o.stockError&&stock?Object.values(stock.data?.items||{}):null;
  const archived=new Set((Array.isArray(cfg.archived)?cfg.archived:[]).map(String));
  const crit=finite(cfg.stockCrit)&&cfg.stockCrit>0?cfg.stockCrit:7;
  const activeStocks=stocks?.filter(x=>!archived.has(String(x.sku)));
  const valid=x=>finite(x.avgDaily)&&x.avgDaily>=0&&finite(x.available)&&x.available>=0&&(stock?.source!=='api'||stock.data?.velocitySource==='orders-28-complete');
  const noVelocity=activeStocks?.length>0&&activeStocks.every(x=>!valid(x));
  const low=stocks===null||noVelocity?null:stocks.filter(x=>!archived.has(String(x.sku))&&valid(x)&&x.avgDaily>0&&x.available/x.avgDaily<crit).map(x=>({sku:String(x.sku),name:x.name||String(x.sku),available:x.available,days:Math.floor(x.available/x.avgDaily)})).sort((a,b)=>a.days-b.days);
  if(stocks===null)warn('warning','Нет свежих остатков на сегодня — проверить поставки вручную.');
  else if(low?.length)warn('critical','Есть товары с запасом меньше '+crit+' дней. Проверьте остатки и поставки.');
  const missingVelocity=stocks?.some(x=>!archived.has(String(x.sku))&&!valid(x));
  if(missingVelocity)warn('warning','Для части товаров нет достоверных остатков или скорости продаж; срок остатка неизвестен.');
  let losses=null;
  const win=o.windows?.find(w=>w.key==='d7'&&same(w,d7)&&same(w.accruals?.period,d7)&&recent(w.accruals?.loadedAt,now,maxAge));
  if(current&&current.profit!==null&&win){
    const perfAds=perf.state==='ok'?raw.ozonPerf?.windows?.find(w=>w.key==='d7'&&same(w,d7)&&same(w.ads?.period,d7))?.ads:null;
    const calc=windowCalc(win,perfAds,cfg,o.names||{});
    if(calc&&calc.taxSet&&!calc.partial)losses=calc.rows.filter(r=>r.active&&finite(r.profit)&&r.profit<0).sort((a,b)=>a.profit-b.profit).map(r=>({sku:String(r.sku),name:r.name,profit:round(r.profit)}));
  }
  if(losses===null)warn('warning','Нет полной расчётной разбивки прибыли по SKU.');
  else if(losses.length)warn('warning','Есть товары с предварительно отрицательной прибылью. Проверьте распределение общих расходов.');
  return {day:today,at:now.toISOString(),syncAt:db.lastSync||null,period:{from:d7.from,to:d7.to},sources,capabilities,current,previous,delta,orders,orderedAmount,stockAvailable:stocks?.length??null,low,losses,notices};
}

// One updatable snapshot per Moscow day from 09:00, never fabricate earlier history.
export function recordOzonMonitor(db,enabled=[],now=new Date(),syncMinutes=30){
  if(new Date(now.getTime()+3*3600000).getUTCHours()<9)return false;
  const history=Array.isArray(db.state?.ozonMonitorV1)?db.state.ozonMonitorV1:[];
  const d=day(now),prev=history.find(x=>x.day===d);
  const snap={...buildOzonMonitor(db,enabled,now,syncMinutes),configAt:db.store?.ozonConfig?.at||null};
  const signature=x=>JSON.stringify([x.sources,x.capabilities,x.notices]);
  if(prev&&prev.syncAt===snap.syncAt&&prev.configAt===snap.configAt&&signature(prev)===signature(snap))return false;
  db.state ||= {};
  db.state.ozonMonitorV1=[snap,...history.filter(x=>x.day!==d)].sort((a,b)=>b.day.localeCompare(a.day)).slice(0,90);
  return true;
}

// Compare observed API capabilities, not subscription status. Use the source's
// actual successful sync timestamp, so a cached Dec 31 response cannot count as Jan 1.
export function buildAccessTransition(history,current,cutover='2027-01-01'){
  const samples=[...(Array.isArray(history)?history:[]),current].filter(Boolean);
  const keys=['finance','orders','funnel','stock','advertising'];
  const rows=keys.map(key=>{
    const observations=samples.flatMap(x=>{
      const source=x.sources?.find(s=>s.key===(key==='advertising'?'ozonPerf':'ozon'));
      const value=x.capabilities?.[key],t=Date.parse(source?.at);
      if(!['ok','partial'].includes(source?.state)||!['available','limited','unavailable'].includes(value)||!finite(t)||t>Date.parse(x.at))return [];
      return [{value,at:source.at,date:day(new Date(t))}];
    }).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));
    const before=observations.find(x=>x.date<cutover)||null;
    const after=observations.find(x=>x.date>=cutover)||null;
    return {key,before,after,comparison:!before||!after?'pending':before.value===after.value?'unchanged':'changed'};
  });
  return {cutover,rows};
}
