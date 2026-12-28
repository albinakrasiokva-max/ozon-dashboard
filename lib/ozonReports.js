// Отчёты для страницы «Аналитика Ozon» (ozon.html), собранные из API.
// Формы данных — те же, что страница получает из Excel-выгрузок кабинета (см. PARSERS в ozon.html):
// начисления — из /v3/finance/transaction/list, остатки — из /v2/analytics/stock_on_warehouses,
// реклама — из Ozon Performance. Поэтому все расчёты страницы работают без изменений.
import { num } from './http.js';

const r2 = v => Math.round(v * 100) / 100;
const blankFees = () => ({ commission: 0, acquiring: 0, logistics: 0, storage: 0, penalties: 0, other: 0, ads: 0 });
const blankSold = () => ({ soldQty: 0, retQty: 0, soldAmt: 0, soldLoyal: 0, retAmt: 0, retLoyal: 0 });

// Статья расходов по названию операции (operation_type_name, по-русски)
export function classifyOperation(name) {
  const t = String(name || '').toLowerCase();
  if (/подписк|premium/.test(t)) return 'adsSub';
  if (/продвиж|реклам|трафарет|за клик|за заказ|бонусы продавца/.test(t)) return 'ads';
  if (/эквайр/.test(t)) return 'acquiring';
  if (/штраф|неустой|нарушен/.test(t)) return 'penalties';
  if (/хранен|размещен/.test(t)) return 'storage';
  if (/логист|доставк|магистрал|миль|возврат|невыкуп|отмен|кросс-?док|перемещ|обработк|сборк|упаков|вывоз/.test(t)) return 'logistics';
  return 'other';
}
// Статья по коду услуги в services[] (MarketplaceServiceItemDirectFlowLogistic) или по названию вида начисления
export function classifyService(name) {
  const t = String(name || '').toLowerCase();
  if (/acquiring|эквайр/.test(t)) return 'acquiring';
  if (/storage|placement|хранен|размещен/.test(t)) return 'storage';
  if (/штраф|неустой/.test(t)) return 'penalties';
  if (/logistic|deliv|flow|pickup|dropoff|fulfillment|return|lastmile|courier|crossdock|trans|packag|логист|доставк|возврат|магистрал|миль|обработк|сборк|упаков|кросс-?док|перемещ|вывоз/.test(t)) return 'logistics';
  return 'other';
}

// Начисления за период → dataset типа accruals. ops — result.operations из /v3/finance/transaction/list.
// buyouts — выкупы маркетплейсом за период: [{sku, qty, amount}] (из /v1/finance/products/buyout).
// Доходы, как в «Финансы → Документы»: реализация + выкупы (как продажи товара) + компенсации (comp).
export function accrualsDataset(ops, period, names = {}, buyouts = []) {
  const items = {}, unassigned = blankFees(), byType = {}, income = { compensation: 0, buyout: 0 };
  let adsSub = 0, adsOther = 0;
  const adsOtherByType = {}; // только фактически общие списания, без товаров
  const item = sku => items[sku] ||= { sku: +sku, name: names[sku]?.name || '', article: names[sku]?.article || '', fees: blankFees(), sold: blankSold(), comp: 0, buyout: 0 };

  for (const op of ops) {
    const name = op.operation_type_name || op.operation_type || '';
    const amount = num(op.amount);
    const key = `${op.type || 'other'} → ${name}`;
    byType[key] = r2((byType[key] || 0) + amount);
    const list = (op.items || []).filter(x => Number(x.sku) > 0);

    // Компенсации Ozon — доход (в документах — «Отчёт о компенсациях»), а не уменьшение удержаний
    if (/компенсац|возмещен|брак по вине ozon|утрата по вине ozon/i.test(name) && amount > 0 && !num(op.accruals_for_sale)) {
      if (list.length) for (const x of list) item(x.sku).comp += amount / list.length;
      else income.compensation += amount;
      continue;
    }
    if (!list.length) {   // операция без товара: подписка, реклама, общие услуги
      const cls = classifyOperation(name);
      if (cls === 'adsSub') adsSub += -amount;
      else if (cls === 'ads') { adsOther += -amount; adsOtherByType[key] = r2((adsOtherByType[key] || 0) + amount); }
      else unassigned[cls] += -amount;
      continue;
    }
    // В items каждая проданная штука — отдельная строка; суммы операции делим поровну
    const n = list.length;
    const acc = num(op.accruals_for_sale), comm = num(op.sale_commission);
    const services = (op.services || []).map(s => ({ cls: classifyService(s.name), v: num(s.price) }));
    const rest = amount - acc - comm - services.reduce((a, s) => a + s.v, 0);
    const loyal = /балл.*скидк|скидк.*балл/i.test(name);
    const partner = /программ[аы].*партн|механик.*лояльност.*партн/i.test(name);
    for (const x of list) {
      const it = item(x.sku);
      it.name ||= x.name || '';
      if (partner) { // Выплаты по программам партнёров — доход, без дополнительных единиц.
        if (amount >= 0) it.sold.soldAmt += amount / n; else it.sold.retAmt += -amount / n;
        continue;
      }
      if (loyal) {   // Баллы за скидки уменьшают вознаграждение Ozon.
        if (amount >= 0) it.sold.soldLoyal += amount / n; else it.sold.retLoyal += -amount / n;
        continue;
      }
      if (acc > 0) { it.sold.soldAmt += acc / n; it.sold.soldQty += 1; }
      else if (acc < 0) { it.sold.retAmt += -acc / n; it.sold.retQty += 1; }
      it.fees.commission += -comm / n;
      for (const s of services) it.fees[s.cls] += -s.v / n;
      if (Math.abs(rest) > 0.005) {
        const cls = classifyOperation(name);
        if (cls === 'adsSub') adsSub += -rest / n;
        else it.fees[cls] += -rest / n;
      }
    }
  }
  for (const it of Object.values(items)) {
    for (const k in it.fees) it.fees[k] = r2(it.fees[k]);
    for (const k in it.sold) it.sold[k] = r2(it.sold[k]);
    it.comp = r2(it.comp); it.buyout = r2(it.buyout);
  }
  for (const k in income) income[k] = r2(income[k]);
  for (const k in unassigned) unassigned[k] = r2(unassigned[k]);
  const ds = {
    id: `api-accruals-${period.from.slice(0, 7)}`, type: 'accruals', source: 'api', fileName: 'Ozon API · начисления',
    loadedAt: new Date().toISOString(), period, snapshotDate: null,
    data: { items, unassigned, income, adsByCamp: {}, adsSub: r2(adsSub), adsOther: r2(adsOther), adsOtherByType, hasSales: false, byType },
    warnings: []
  };
  return applyBuyouts(ds, buyouts, names);
}

// Выкупы маркетплейсом в датасет начислений: как продажи товара (с SKU) или общий доход.
// Отдельно — чтобы добавить выкупы к уже сохранённому месяцу, не загружая начисления заново.
export function applyBuyouts(ds, buyouts = [], names = {}) {
  const { items, income } = ds.data;
  const prev = ds.data.buyouts || [];   // уже учтённые — снимаем, чтобы не задвоить
  const add = (list, k) => {
    for (const b of list) {
      if (Number(b.sku) > 0) {
        const it = items[b.sku] ||= { sku: +b.sku, name: names[b.sku]?.name || '', article: names[b.sku]?.article || '', fees: blankFees(), sold: blankSold(), comp: 0, buyout: 0 };
        it.sold.soldAmt = r2(it.sold.soldAmt + k * b.amount); it.sold.soldQty += k * b.qty; it.buyout = r2((it.buyout || 0) + k * b.amount);
      } else income.buyout = r2(income.buyout + k * b.amount);
    }
  };
  add(prev, -1);
  add(buyouts, 1);
  ds.data.buyouts = buyouts;
  ds.data.hasSales = Object.values(items).some(it => it.sold.soldQty > 0);
  ds.warnings = ds.data.hasSales ? [] : ['за период нет продаж в начислениях'];
  return ds;
}

// Остатки на сегодня → dataset типа stock. rows — result.rows из /v2/analytics/stock_on_warehouses,
// units28 — заказано штук за 28 дней по SKU (для скорости продаж).
export function stockDataset(rows, units28, date) {
  const items = {};
  for (const x of rows) {
    const sku = Number(x.sku); if (!(sku > 0)) continue;
    const it = items[sku] ||= { sku, name: x.item_name || '', article: x.item_code || '', liquidity: '', daysLeft: null, avgDaily: null, daysNoSales: null, fee: 0, total: 0, available: 0, inbound: 0 };
    const quantity = v => v == null || v === '' || !Number.isFinite(Number(v)) || Number(v)<0 ? null : Number(v);
    const free = quantity(x.free_to_sell_amount), reserved = quantity(x.reserved_amount), inbound = quantity(x.promised_amount);
    it.available = it.available == null || free == null ? null : it.available + free;
    it.total = it.total == null || free == null || reserved == null ? null : it.total + free + reserved;
    it.inbound = it.inbound == null || inbound == null ? null : it.inbound + inbound;
  }
  for (const it of Object.values(items)) {
    it.avgDaily = units28 == null ? null : (units28[it.sku] || 0) / 28;
    it.daysLeft = it.avgDaily > 0 && it.available != null ? Math.floor(it.available / it.avgDaily) : null;
  }
  return {
    id: 'api-stock', type: 'stock', source: 'api', fileName: 'Ozon API · остатки',
    loadedAt: new Date().toISOString(), period: null, snapshotDate: date,
    data: { items, cost: {}, hasVelocity: units28 != null, velocitySource: 'orders-28-complete' },
    warnings: [units28 == null ? 'скорость продаж недоступна: Seller Analytics не получена' : 'скорость продаж — по заказанным штукам за 28 полных дней (Ozon API)', ...(Object.values(items).some(it=>it.inbound==null)?['количество в пути недоступно для части SKU']:[])]
  };
}

// Реклама из начислений (без ключей Ozon Performance) → dataset типа ads.
// Расход берётся из операций продвижения: с товаром — на его SKU, без товара — «на все товары» по виду операции.
// Подписка Premium сюда не входит: страница учитывает её отдельно (adsSub в начислениях).
// Показов, кликов и заказов в начислениях нет — они есть только в Ozon Performance (spendOnly).
export function adsFromAccruals(ops, period, names = {}) {
  const by = {};
  for (const op of ops) {
    const name = op.operation_type_name || op.operation_type || '';
    if (classifyOperation(name) !== 'ads') continue;
    const amount = num(op.amount);
    const list = (op.items || []).filter(x => Number(x.sku) > 0);
    const parts = list.length ? list.map(x => ({ sku: Number(x.sku), title: x.name, v: amount / list.length })) : [{ sku: 0, title: '', v: amount }];
    for (const x of parts) {
      const c = by[`${x.sku}|${name}`] ||= { sku: x.sku, name: names[x.sku]?.name || x.title || '', tool: name, place: '', camp: '', spend: 0, sales: 0, orders: 0, impr: 0, clicks: 0, carts: 0 };
      c.spend += -x.v;
    }
  }
  const campaigns = Object.values(by).filter(c => Math.abs(c.spend) > 0.005);
  for (const c of campaigns) c.spend = r2(c.spend);
  if (!campaigns.length) return null;
  return {
    id: `api-adsacc-${period.from.slice(0, 7)}`, type: 'ads', source: 'api', fileName: 'Ozon API · реклама из начислений',
    loadedAt: new Date().toISOString(), period, snapshotDate: null,
    data: { campaigns, hasCarts: false, hasOrders: false, spendOnly: true },
    warnings: ['только расход: показы, клики и заказы из рекламы есть лишь в Ozon Performance']
  };
}

const TOOLS = { SKU: 'Оплата за клик', SEARCH_PROMO: 'Оплата за заказ', BANNER: 'Баннер', VIDEO_BANNER: 'Видеобаннер', BRAND_SHELF: 'Брендовая полка' };

// Реклама за период → dataset типа ads. rows — дневная статистика Performance API,
// camps — {id: {title, type, skus}}; если в кампании ровно один товар, расход привязывается к нему,
// иначе кампания считается «на все товары» (sku 0) и делится по выручке.
export function adsDataset(rows, camps, period, { comparison = false } = {}) {
  const by = {};
  for (const r of rows) {
    const id = String(r.id);
    const c = camps[id] || {};
    const sku = c.skus?.length === 1 ? Number(c.skus[0]) || 0 : 0;
    const payment=String(c.paymentType||'').toUpperCase();
    const tool=comparison ? (/^(CPC|PAYMENT_TYPE_CPC)$/.test(payment)?'Оплата за клик':/^(CPO|PAYMENT_TYPE_CPO)$/.test(payment)?'Оплата за заказ':'Тип не подтверждён') : (TOOLS[c.type] || c.type || '');
    const x = by[id] ||= { sku, name: r.title || c.title || `Кампания ${id}`, tool, paymentType: payment, place: '', camp: id, spend: 0, sales: 0, orders: 0, impr: 0, clicks: 0, carts: 0 };
    x.spend += num(r.moneySpent); x.sales += num(r.ordersMoney); x.orders += num(r.orders);
    x.impr += num(r.views); x.clicks += num(r.clicks);
  }
  const campaigns = Object.values(by).filter(c => c.spend > 0 || c.impr > 0 || (comparison&&(c.orders!==0||c.sales!==0||c.clicks!==0||c.spend!==0)));
  for (const c of campaigns) for (const k of ['spend', 'sales']) c[k] = r2(c[k]);
  if (!campaigns.length) return null;
  return {
    id: `api-ads-${period.from.slice(0, 7)}`, type: 'ads', source: 'api', fileName: 'Ozon Performance API · реклама',
    loadedAt: new Date().toISOString(), period, snapshotDate: null,
    data: { campaigns, hasCarts: false, hasOrders: true },
    warnings: []
  };
}

// Итоги месяца по списку операций — в форме /v3/finance/transaction/totals (его Ozon отключил).
// К выплате = сумма всех операций; продажи и возвраты — по accruals_for_sale, логистика — по услугам доставки.
export function financeFromOps(ops, month) {
  const row = { month, accruals: 0, commission: 0, logistics: 0, refunds: 0, services: 0, compensation: 0, other: 0 };
  for (const op of ops) {
    const amount = num(op.amount), acc = num(op.accruals_for_sale), comm = num(op.sale_commission);
    if (acc > 0) row.accruals += acc; else row.refunds += acc;
    row.commission += comm;
    let logistics = 0;
    for (const sv of op.services || []) if (classifyService(sv.name) === 'logistics') logistics += num(sv.price);
    row.logistics += logistics;
    const rest = amount - acc - comm - logistics;
    if (op.type === 'compensation') row.compensation += rest; else row.services += rest;
  }
  for (const k of Object.keys(row)) if (k !== 'month') row[k] = r2(row[k]);
  row.payout = r2(row.accruals + row.commission + row.logistics + row.refunds + row.services + row.compensation + row.other);
  return row;
}

// Месяцы с from ('YYYY-MM') по текущий включительно: [{from, to, start, end}]
export function monthsSince(from, now = new Date()) {
  const [y, m] = from.split('-').map(Number);
  const n = (now.getFullYear() - y) * 12 + now.getMonth() - (m - 1) + 1;
  return lastMonths(Math.max(1, Math.min(n, 36)), now);
}

// Последние n месяцев, включая текущий: [{from, to, start, end}], from/to — 'YYYY-MM-DD'
export function lastMonths(n, now = new Date()) {
  const pad = v => String(v).padStart(2, '0');
  const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const res = [];
  for (let k = n - 1; k >= 0; k--) {
    const start = new Date(now.getFullYear(), now.getMonth() - k, 1);
    const end = k ? new Date(now.getFullYear(), now.getMonth() - k + 1, 0, 23, 59, 59) : now;
    res.push({ from: iso(start), to: iso(end), start, end });
  }
  return res;
}

// Окна для вкладки «План» (по московскому времени): последние 7 полных дней и 7 до них,
// прошлая полная неделя (пн–вс) и позапрошлая. [{key, label, from, to}], from/to — 'YYYY-MM-DD'
export function planWindows(now = new Date()) {
  const msk = new Date(now.getTime() + 3 * 3600e3);
  const day = n => new Date(Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth(), msk.getUTCDate() + n)).toISOString().slice(0, 10);
  const mon = -((msk.getUTCDay() + 6) % 7);   // смещение до понедельника этой недели
  return [
    { key: 'd7', label: 'последние 7 дней', from: day(-7), to: day(-1) },
    { key: 'p7', label: '7 дней до этого', from: day(-14), to: day(-8) },
    { key: 'w0', label: 'прошлая неделя', from: day(mon - 7), to: day(mon - 1) },
    { key: 'w1', label: 'позапрошлая неделя', from: day(mon - 14), to: day(mon - 8) }
  ];
}
// Отдельный срез для прогноза: только полные календарные дни Москвы.
export function completedMonthPeriod(now = new Date()) {
  const today = new Date(now.getTime()+10800000).toISOString().slice(0,10);
  const from = today.slice(0,7)+'-01';
  const to = new Date(Date.parse(today)-864e5).toISOString().slice(0,10);
  return to < from ? null : {from,to};
}
export function completedMonthAccruals(ops, period, names, buyouts) {
  if(!period || !Array.isArray(ops) || !Array.isArray(buyouts)) return null;
  // Не отбрасываем молча начисления без даты: тогда точный срез невозможен.
  if(ops.some(op=>!/^\d{4}-\d{2}-\d{2}$/.test(String(op.operation_date||'').slice(0,10)))) return null;
  const ds=accrualsDataset(opsIn(ops,period),period,names,buyouts);
  ds.id='api-forecast-'+period.from.slice(0,7);
  ds.fileName='Ozon API · завершённые дни для прогноза';
  return ds;
}

// Операции за окно (дата операции — первые 10 символов operation_date)
export const opsIn = (ops, w) => ops.filter(op => { const d = String(op.operation_date || '').slice(0, 10); return d >= w.from && d <= w.to; });

// Закреплённый эксперимент (переход на ОЗЗ 21.12.2026) и скользящие окна.
// Только завершённые календарные дни; эта выборка не заменяет месячные отчёты.
export function comparisonWindows(now = new Date()) {
  const today = new Date(now.getTime()+3*3600e3).toISOString().slice(0,10);
  return [
    { key:'switch-before', label:'До ОЗЗ · 4 дня', from:'2026-12-17', to:'2026-12-20' },
    { key:'switch-after', label:'ОЗЗ 6% · 4 дня', from:'2026-12-21', to:'2026-12-24' },
    { key:'switch-before5', label:'До ОЗЗ · 5 дней', from:'2026-12-16', to:'2026-12-20' },
    { key:'switch-after5', label:'ОЗЗ 6% · 5 дней', from:'2026-12-21', to:'2026-12-25' },
    ...planWindows(now)
  ].filter(w=>w.to<today);
}

// Агрегированные операции Seller API: предварительная сверка, без отдельного
// отчёта о выкупах. Баллы за скидки входят в начислено, но не в резерв налога
// (как при ручном импорте). Общие удержания не распределяем по SKU.
export function comparisonFinance(ops, period, names = {}) {
  const a = accrualsDataset(ops, period, names).data;
  const total = r2(ops.reduce((v,o)=>v+num(o.amount),0));
  const out = {period, items:{}, total, net:a.income.compensation||0, sold:0, returned:0, prior:null, unknownDate:null,
    cpc:0,cpo:0,otherAds:0,campaigns:[], source:'api', byType:a.byType};
  const totalFees = o => Object.values(o||{}).reduce((v,n)=>v+num(n),0);
  for(const [sku,it] of Object.entries(a.items)) {
    const s=it.sold, net=s.soldAmt-s.retAmt+num(it.comp);
    out.items[sku]={sku:Number(sku),name:it.name,net,total:net+s.soldLoyal-s.retLoyal-totalFees(it.fees),sold:s.soldQty,returned:s.retQty,ads:0};
    out.net+=net;out.sold+=s.soldQty;out.returned+=s.retQty;
  }
  // ITEM может содержать несколько услуг: считаем рекламу по каждой услуге,
  // а не по имени первой услуги в операции. Остаток — по имени самой операции.
  let shared=0;
  const sharedAdsByType={};
  for(const op of ops){
    const items=(op.items||[]).filter(x=>Number(x.sku)>0);
    const add=(name,amount)=>{
      if(classifyOperation(name)!=='ads')return;
      const kind=/оплат[аы] за клик/i.test(name)?'cpc':/оплат[аыо] за заказ|оплатой за заказ/i.test(name)?'cpo':'otherAds';
      out[kind]-=amount;
      if(items.length)for(const x of items){if(out.items[x.sku])out.items[x.sku].ads-=amount/items.length;else shared-=amount/items.length;}
      else {shared-=amount;const k=(op.type||'other')+' → '+name;sharedAdsByType[k]=r2((sharedAdsByType[k]||0)+amount);}
    };
    const services=op.services||[];
    for(const s of services)add(s.name,num(s.price));
    const rest=num(op.amount)-num(op.accruals_for_sale)-num(op.sale_commission)-services.reduce((v,s)=>v+num(s.price),0);
    if(Math.abs(rest)>.005)add(op.operation_type_name||op.operation_type||'',rest);
  }
  for(const k of ['cpc','cpo','otherAds'])out[k]=r2(out[k]);
  out.spend=r2(out.cpc+out.cpo+out.otherAds);
  out.sharedAdsByType=sharedAdsByType;
  if(Math.abs(shared)>.005)out.campaigns.push({id:'',spend:r2(shared)});
  return out;
}

// Заказы Seller Analytics по SKU и дням. Не возвращённые API поля остаются null.
export function comparisonFunnel(rows, period, names={}, hasViews=false) {
  const blank=()=>({ordersAmount:0,orders:0,impressions:hasViews?0:null,buyouts:null,position:null,search:null,visits:null,carts:null,price:null});
  const total=blank(),items={};
  for(const r of rows) {
    if(!r.sku||r.date<period.from||r.date>period.to)continue;
    const it=items[r.sku] ||= {...blank(),sku:Number(r.sku),name:names[r.sku]?.name||r.name||''};
    for(const target of [it,total]){
      target.ordersAmount+=num(r.revenue);target.orders+=num(r.qty);
      if(hasViews)target.impressions+=num(r.views);
    }
  }
  for(const t of [total,...Object.values(items)])t.price=t.orders>0?r2(t.ordersAmount/t.orders):null;
  return {period,items,total,source:'api'};
}
