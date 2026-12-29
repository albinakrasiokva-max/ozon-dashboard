// Ozon Seller API: выручка по дням и артикулам, финансы (комиссии, логистика, к выплате), остатки.
// https://docs.ozon.ru/api/seller — заголовки Client-Id и Api-Key, все методы POST.
import { request, sleep } from '../http.js';
import { isoDay, daysAgo, normDate, getDb } from '../db.js';
import { accrualsDataset, applyBuyouts, adsFromAccruals, stockDataset, financeFromOps, monthsSince, planWindows, opsIn, comparisonWindows, comparisonFinance, comparisonFunnel, completedMonthPeriod, completedMonthAccruals } from '../ozonReports.js';

import { collectCatalogSkus, refreshCatalog, catalogDataset, catalogWindow, catalogComparison } from '../ozonCatalog.js';

const BASE = 'https://api-seller.ozon.ru';
// OZON_SYNC=0 — не ходить в Ozon (когда данные Ozon собирает отдельный сервис «Аналитика Ozon» тем же ключом)
export const enabled = () => !!(process.env.OZON_CLIENT_ID && process.env.OZON_API_KEY) && process.env.OZON_SYNC !== '0';
// В тексте ошибки — адрес метода: так видно, какой именно метод Ozon отключил или не разрешил ключу
const post = (p, body) => request(BASE + p, {
  method: 'POST', body, source: `Ozon Seller (${p})`,
  headers: { 'Client-Id': process.env.OZON_CLIENT_ID, 'Api-Key': process.env.OZON_API_KEY }
});

// Остатки в виде строк stock_on_warehouses: {sku, item_code, item_name, free_to_sell_amount, reserved_amount, promised_amount}.
// Старый метод /v2/analytics/stock_on_warehouses Ozon отключает; если его нет (404), берём /v4/product/info/stocks.
async function stockRowsAll() {
  const rows = [];
  try {
    for (let off = 0; off < 20000; off += 1000) {
      const r = await post('/v2/analytics/stock_on_warehouses', { limit: 1000, offset: off, warehouse_type: 'ALL' });
      const part = r?.result?.rows;
      if (!Array.isArray(part)) throw new Error('Ozon: некорректный ответ по остаткам');
      rows.push(...part);
      if (part.length < 1000) break;
    }
    return { rows, mode: 'warehouse' };
  } catch (e) {
    if (!/\((400|402|403|404)\)/.test(e.message)) throw e;
    rows.length = 0; // Не смешиваем частичный старый ответ с резервным методом.
  }
  // present — сколько товара на складах, reserved — из них в резерве под заказы
  let cursor = '';
  for (let page = 0; page < 50; page++) {
    if (page) await sleep(500);
    const r = await post('/v4/product/info/stocks', { filter: { visibility: 'ALL' }, cursor, limit: 1000 });
    const items = r?.items || r?.result?.items;
    if (!Array.isArray(items)) throw new Error('Ozon: некорректный ответ резервного метода остатков');
    for (const it of items) for (const st of it.stocks || []) {
      if (!(Number(st.sku) > 0)) continue;
      const q = v => v == null || v === '' || !Number.isFinite(Number(v)) || Number(v)<0 ? null : Number(v);
      const present = q(st.present), reserved = q(st.reserved);
      rows.push({ sku: Number(st.sku), item_code: it.offer_id || '', item_name: '', free_to_sell_amount: present == null || reserved == null ? null : Math.max(0, present - reserved), reserved_amount: reserved, promised_amount: null });
    }
    cursor = r?.cursor || r?.result?.cursor || '';
    if (!cursor || !items.length) break;
  }
  return { rows, mode: 'product' };
}

export async function sync() {
  // Остатки по складам
  const previous = getDb().raw.ozon || {};
  const stocks = {}, names = {...previous.names}, skuArt = {};
  let stockRows = [], stockError = null, stockMode = 'unavailable';
  try { const result = await stockRowsAll(); stockRows = result.rows; stockMode = result.mode; }
  catch(e) { stockError = e.message; console.error('[ozon] остатки недоступны:', stockError); }
  for (const x of stockRows) {
    const a = x.item_code || String(x.sku);
    skuArt[x.sku] = a;
    if (x.item_name) names[a] = x.item_name;
    stocks[a] ??= { article: a, qty: 0, inWay: 0 };
    stocks[a].qty += Number(x.free_to_sell_amount) || 0;
    stocks[a].inWay += Number(x.promised_amount) || 0;
  }

  // Выручка и заказанные штуки по дням и SKU за 60 дней; показы и выкупленные штуки — для сводки «Вчера»
  // (если кабинет их не отдаёт, запрос повторяется без них)
  const sales = [], compareSales = [], units28 = {}, stockDay = new Date(Date.now()+10800000).toISOString().slice(0,10), from28 = new Date(Date.parse(stockDay)-28*864e5).toISOString().slice(0,10), days = {};
  let metrics = ['revenue', 'ordered_units', 'hits_view', 'delivered_units'];
  let analyticsError = null;
  try {
  for (let off = 0; off < 100000; off += 1000) {
    if (off) await sleep(2000);
    let r;
    try {
      r = await post('/v1/analytics/data', {
        date_from: isoDay(daysAgo(60)), date_to: isoDay(new Date()),
        metrics, dimension: ['sku', 'day'], limit: 1000, offset: off
      });
    } catch (e) {
      if (metrics.length > 2 && /\((400|402|403)\)/.test(e.message)) {
        console.error('[ozon] показы и выкупы в аналитике недоступны:', e.message);
        metrics = metrics.slice(0, 2);
        // При переходе на базовые метрики начинаем с первой страницы без дублей.
        sales.length = 0; compareSales.length = 0;
        for (const k of Object.keys(days)) delete days[k];
        for (const k of Object.keys(units28)) delete units28[k];
        off = -1000; continue;
      }
      throw e;
    }
    const rows = r?.result?.data;
    if (!Array.isArray(rows)) throw new Error('Seller Analytics: отсутствует массив данных');
    for (const x of rows) {
      const sku = x.dimensions?.[0]?.id, a = skuArt[sku] || String(sku);
      if (x.dimensions?.[0]?.name) names[a] ??= x.dimensions[0].name;
      const date = normDate(x.dimensions?.[1]?.id), qty = Number(x.metrics?.[1]) || 0;
      compareSales.push({sku:Number(sku),date,name:x.dimensions?.[0]?.name,revenue:x.metrics?.[0],qty,views:x.metrics?.[2]});
      sales.push({ date, article: a, mp: 'Ozon', revenue: Number(x.metrics?.[0]) || 0, qty, payout: null });
      if (date) {
        const d = days[date] ||= { revenue: 0, ordered: 0, views: metrics.length > 2 ? 0 : null, delivered: metrics.length > 2 ? 0 : null };
        d.revenue += Number(x.metrics?.[0]) || 0; d.ordered += qty;
        if (metrics.length > 2) { d.views += Number(x.metrics?.[2]) || 0; d.delivered += Number(x.metrics?.[3]) || 0; }
      }
      if (date >= from28 && date < stockDay) units28[sku] = (units28[sku] || 0) + qty;
    }
    if (rows.length < 1000) break;
  }

  } catch (e) {
    analyticsError = e.message;
    console.error('[ozon] Seller Analytics недоступна, продолжаем начисления:', analyticsError);
  }

  // Начисления помесячно с января (OZON_FROM, по умолчанию 2026-01) — для «Аналитики Ozon» и итогов.
  // Ozon отдаёт начисления по одному дню, поэтому закрытые месяцы храним в базе и обновляем раз в сутки,
  // а текущий и прошлый — при каждой синхронизации. Ошибка здесь не ломает основной дашборд.
  const months = monthsSince(process.env.OZON_FROM || '2026-01');
  const cache = (getDb().state.ozonMonths ||= {});
  const recent = new Set(months.slice(-2).map(m => m.from.slice(0, 7)));
  const skuNames = {};
  for (const x of stockRows) skuNames[x.sku] ??= { name: x.item_name || '', article: x.item_code || '' };
  const opsOf = {};
  let reportsError = null;
  for (const m of months) {
    const ym = m.from.slice(0, 7), c = cache[ym];
    if (c && !recent.has(ym) && Date.now() - c.at < 24 * 3600e3) continue;
    try {
      const ops = await operations(m);
      const period = { from: m.from, to: m.to };
      // Выкупы пока прошлые (если были): свежие запрашиваются ниже, после всех начислений
      const ds = accrualsDataset(ops, period, skuNames, c?.buyouts || []);
      cache[ym] = { at: Date.now(), buyouts: c?.buyouts || [], buyoutsAt: c?.buyoutsAt || 0, accruals: ds, ads: adsFromAccruals(ops, period, skuNames), finance: financeFromOps(ops, ym) };
      opsOf[ym] = ops;
    } catch (e) {
      reportsError = e.message;
      console.error(`[sync] Аналитика Ozon, ${ym}:`, e.message);
      if (/\(401\)|\(403\)/.test(e.message)) break;
    }
  }
  // Полный отказ основных методов — не помечаем старые данные как успешно обновлённые.
  if (stockError && analyticsError && reportsError && !Object.keys(opsOf).length) throw new Error(reportsError);
  for (const ym of Object.keys(cache)) if (!months.some(m => m.from.startsWith(ym))) delete cache[ym];

  // Выкупы — после начислений: у метода строгий лимит запросов в секунду, общий с начислениями.
  // Свежие месяцы и те, где выкупы ещё ни разу не загрузились; при отказе остаются прошлые.
  // Каждый месяц — не чаще раза в сутки; после первого отказа (429) — до следующей синхронизации.
  await sleep(3000);
  let buyoutsBlocked = false;
  for (const m of months) {
    const ym = m.from.slice(0, 7), c = cache[ym];
    if (!c) continue;
    c.accruals.data.buyouts ||= c.buyouts || [];   // месяцы, сохранённые прежней версией
    if (!buyoutsBlocked && Date.now() - (c.buyoutsAt || 0) > 24 * 3600e3) {
      const bo = await buyouts(m);
      if (bo) { applyBuyouts(c.accruals, bo, skuNames); c.buyouts = bo; c.buyoutsAt = Date.now(); }
      else buyoutsBlocked = true;
    }
    if (opsOf[ym]) logMonth(ym, opsOf[ym], c.accruals);
  }

  // Независимый срез месяца по вчера включительно. Не меняет отчёт фактических начислений.
  // Выкупы в месячном отчёте не датированы, поэтому запрашиваем точный период отдельно,
  // не вычитаем сегодняшний день пропорционально. Не более одного успешного запроса за день.
  let forecast = {dataset:null,reason:'Нет завершённых дней текущего месяца.'};
  const closed=completedMonthPeriod(), cm=closed&&months.find(m=>m.from===closed.from&&m.to>=closed.to);
  if(closed){
    forecast.reason='Нет свежих начислений за весь интервал завершённых дней.';
    if(cm&&Object.hasOwn(opsOf,cm.from.slice(0,7))){
      const state=getDb().state, old=state.ozonForecastBuyouts||{};
      let bo=old.from===closed.from&&old.to===closed.to?old:null;
      if(!Array.isArray(bo?.rows)&&!buyoutsBlocked&&(!bo||Date.now()-bo.at>=3600e3)){
        bo={...closed,at:Date.now(),rows:await buyouts(closed)};
        state.ozonForecastBuyouts=bo;
      }
      const ds=completedMonthAccruals(opsOf[cm.from.slice(0,7)],closed,skuNames,bo?.rows);
      forecast=ds?{dataset:ds,buyoutsAt:new Date(bo.at).toISOString(),reason:null}
        :{dataset:null,reason:Array.isArray(bo?.rows)?'Начисления содержат операции без даты.':'Ожидаем выкупы маркетплейсом за точный период завершённых дней.'};
    }
  }

  // Финансы: прошлый и текущий месяц. Если /v3/finance/transaction/totals отключён (404) — из начислений.
  const finance = [], now = new Date();
  for (const k of [1, 0]) {
    const s = new Date(now.getFullYear(), now.getMonth() - k, 1);
    const e = k ? new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59) : now;
    const ym = isoDay(s).slice(0, 7);
    let r;
    try { r = await post('/v3/finance/transaction/totals', { date: { from: s.toISOString(), to: e.toISOString() }, transaction_type: 'all' }); }
    catch (err) {
      // Без итогов дашборд оценит выплаты долей от выручки — продажи и остатки всё равно обновятся
      if (opsOf[ym]) finance.push(financeFromOps(opsOf[ym], ym));
      else if (cache[ym]?.finance) finance.push(cache[ym].finance);
      else console.error('[sync] Ozon: итоги по финансам недоступны:', err.message);
      continue;
    }
    const t = r?.result || {}, f = n => Number(t[n]) || 0;
    const row = {
      month: ym, accruals: f('accruals_for_sale'), commission: f('sale_commission'),
      logistics: f('processing_and_delivery'), refunds: f('refunds_and_cancellations'), services: f('services_amount'),
      compensation: f('compensation_amount'), other: f('others_amount')
    };
    row.payout = row.accruals + row.commission + row.logistics + row.refunds + row.services + row.compensation + row.other;
    finance.push(row);
  }

  const rep = stockError ? (previous.reports || []).filter(r=>r.type==='stock') : [stockDataset(stockRows, analyticsError ? null : units28, stockDay)];
  for (const m of months) {
    const c = cache[m.from.slice(0, 7)];
    if (!c) continue;
    rep.push(c.accruals);
    if (c.ads) rep.push(c.ads);   // реклама из начислений; заменяется данными Performance, если они есть
  }
  // Окна для вкладки «План»: начисления за последние 7 дней, прошлую неделю и т.д. — из текущего и прошлого месяца
  const recentOps = months.slice(-2).flatMap(m => opsOf[m.from.slice(0, 7)] || []);
  const windows = months.slice(-2).every(m => opsOf[m.from.slice(0, 7)]) ? planWindows().map(w => {
    const ops = opsIn(recentOps, w), period = { from: w.from, to: w.to };
    const accruals = accrualsDataset(ops, period, skuNames, []);
    accruals.id = `api-win-${w.key}`;
    const ads = adsFromAccruals(ops, period, skuNames);
    if (ads) ads.id = `api-win-adsacc-${w.key}`;
    return { ...w, accruals, ads };
  }) : null;
  const compare = new Map((getDb().raw.ozon?.comparison || []).map(w=>[w.key,w]));
  const availableFrom=isoDay(daysAgo(60));
  for(const w of comparisonWindows()){
    const covered=months.filter(m=>m.from<=w.to&&m.to>=w.from);
    if(w.from<availableFrom || !covered.length || !covered.every(m=>Object.hasOwn(opsOf,m.from.slice(0,7))) || covered[0].from>w.from || covered.at(-1).to<w.to)continue;
    const period={from:w.from,to:w.to};
    compare.set(w.key,{...w,at:new Date().toISOString(),finance:comparisonFinance(opsIn(covered.flatMap(m=>opsOf[m.from.slice(0,7)]),w),period,skuNames),funnel:analyticsError ? null : comparisonFunnel(compareSales,period,skuNames,metrics.length>2)});
  }
  // Отдельный справочник по всем SKU из текущих и исторических отчётов.
  // Не меняем финансовые строки, SKU, ставки, цены и статусы карточек.
  const knownWindows=windows || previous.windows || [];
  const comparison=[...compare.values()];
  const ids=collectCatalogSkus({stockRows,sales:compareSales,reports:rep,windows:knownWindows,comparison,perfReports:getDb().raw.ozonPerf?.reports||[],previous});
  const catalog=await refreshCatalog(previous.catalog,ids,post);
  return { forecast:{...forecast,dataset:catalogDataset(forecast.dataset,catalog.items)||null}, catalog, access: { analytics: analyticsError ? 'unavailable' : metrics.length > 2 ? 'extended' : 'basic', stock: stockMode, finance: reportsError ? 'unavailable' : 'available' }, sales: analyticsError ? previous.sales || [] : sales, days: analyticsError ? previous.days || {} : days, stocks: stockError ? previous.stocks || [] : Object.values(stocks), names, finance, reports: rep.map(d=>catalogDataset(d,catalog.items)), reportsError, analyticsError, stockError, windows: knownWindows.length ? knownWindows.map(w=>catalogWindow(w,catalog.items)) : null, comparison:comparison.map(w=>catalogComparison(w,catalog.items)) };
}

// Все операции за месяц. Старый /v3/finance/transaction/list Ozon отключил (404) —
// тогда берём начисления по дням из /v1/finance/accrual/by-day и приводим их к виду операций.
async function operations(m) {
  const ops = [];
  try {
    for (let page = 1, pages = 1; page <= pages && page <= 100; page++) {
      if (page > 1) await sleep(500);
      const r = await post('/v3/finance/transaction/list', {
        filter: { date: { from: m.start.toISOString(), to: m.end.toISOString() }, operation_type: [], posting_number: '', transaction_type: 'all' },
        page, page_size: 1000
      });
      if (!Array.isArray(r?.result?.operations)) throw new Error('Ozon: некорректный ответ по финансовым операциям');
      ops.push(...r.result.operations);
      pages = Number(r?.result?.page_count) || 1;
    }
    return ops;
  } catch (e) {
    if (!/\((400|402|403|404)\)/.test(e.message)) throw e;
    ops.length = 0; // Не смешиваем частично загруженные операции с начислениями по дням.
  }
  const types = await accrualTypes();
  for (let d = new Date(m.start); d <= m.end; d.setDate(d.getDate() + 1)) {
    let lastId = '';
    for (let page = 0; page < 50; page++) {
      await sleep(250);
      const r = await post('/v1/finance/accrual/by-day', lastId ? { date: isoDay(d), last_id: lastId } : { date: isoDay(d) });
      const list = r?.accruals ?? r?.result?.accruals;
      if (!Array.isArray(list)) throw new Error('Ozon: некорректный ответ по начислениям за день');
      // Один раз за запуск — образец начисления каждой категории (ITEM, POSTING, NON_ITEM…) в лог:
      // по нему сверяется разбор, в публичной документации полей нет
      for (const a of list) {
        // Отдельно — отправление с заполненной комиссией: так выглядит продажа
        const withComm = a.accrued_category === 'POSTING' && (a.posting?.products || []).some(p => p.commission);
        const key = withComm ? (money(a.total_amount) < 0 ? 'POSTING возврат' : 'POSTING с комиссией') : a.accrued_category;
        if (sampled.has(key)) continue;
        sampled.add(key);
        console.log(`[ozon] образец начисления ${key}:`, JSON.stringify(a).slice(0, 3000));
      }
      for (const a of list) ops.push(...accrualToOps(a, types));
      lastId = r?.last_id || r?.result?.last_id || '';
      if (!lastId || !list.length) break;
    }
  }
  return ops;
}

const sampled = new Set();
let buyoutSampled = false;
// У метода выкупов строгий лимит запросов в секунду (429), общий с другими методами:
// пауза перед запросом и до 2 повторов с нарастающим ожиданием
async function buyoutPost(from, to) {
  for (let i = 0; ; i++) {
    await sleep(1500 + i * 3000);
    try { return await request(BASE + '/v1/finance/products/buyout', { method: 'POST', body: { date_from: from, date_to: to }, retries: 0, source: 'Ozon Seller (/v1/finance/products/buyout)', headers: { 'Client-Id': process.env.OZON_CLIENT_ID, 'Api-Key': process.env.OZON_API_KEY } }); }
    catch (e) { if (!/\(429\)/.test(e.message) || i >= 2) throw e; }
  }
}
// Выкупы маркетплейсом за месяц («УПД по выкупленным товарам» в документах): [{sku, qty, amount}].
// Описания полей в открытом доступе нет — один раз пишем образец ответа в лог; ошибка не ломает синхронизацию.
async function buyouts(m) {
  try {
    const r = await buyoutPost(m.from, m.to);
    const found = [r?.products, r?.result?.products, r?.items, r?.result?.items, r?.result, r].find(Array.isArray);
    if(!found)throw new Error('Некорректный ответ выкупов');
    const list = found;
    if (!buyoutSampled) {
      buyoutSampled = true;
      console.log(`[ozon] образец /v1/finance/products/buyout (${m.from.slice(0, 7)}, ${list.length} строк): ${JSON.stringify(list.length ? list.slice(0, 2) : r).slice(0, 2000)}`);
    }
    return list.map(x => {
      const qty = Number(x.quantity ?? x.qty ?? 1) || 1;
      const total = x.amount ?? x.total_amount ?? x.buyout_amount ?? x.sum ?? x.total;
      const price=x.buyout_price ?? x.price ?? x.seller_price;
      {
        const raw=total??price, value=raw&&typeof raw==='object'?raw.amount??raw.value:raw;
        const n=Number(String(value??'').replace(/^value:"?|"$|[\s\u00a0]/g,'').replace(',','.'));
        if(value==null||String(value).trim()===''||!Number.isFinite(n)||!Number.isInteger(qty)||qty<=0||(x.quantity??x.qty)!=null&&Number(x.quantity??x.qty)!==qty)
          throw new Error('Некорректная строка выкупов');
      }
      const amount = total != null ? money(total) : money(price) * qty;
      return { sku: Number(x.sku ?? x.item?.sku) || 0, qty, amount };
    }).filter(x => x.amount);
  } catch (e) {
    // null, а не [] — чтобы при отказе Ozon (например, 429) остались прошлые данные, а не ноль
    console.error('[ozon] выкупы маркетплейсом недоступны:', e.message);
    return null;
  }
}
// Итоги месяца в лог — для сверки с «Финансы → Документы» в кабинете Ozon
function logMonth(month, ops, ds) {
  const r = v => Math.round(v);
  const items = Object.values(ds.data.items), t = { soldAmt: 0, soldLoyal: 0, retAmt: 0, retLoyal: 0 }, fees = {};
  for (const it of items) {
    for (const k in t) t[k] += it.sold[k];
    for (const k in it.fees) fees[k] = (fees[k] || 0) + it.fees[k];
  }
  for (const k in ds.data.unassigned) fees[k] = (fees[k] || 0) + ds.data.unassigned[k];
  const payout = ops.reduce((x, o) => x + (Number(o.amount) || 0), 0);
  const byName = {};
  for (const o of ops) byName[o.operation_type_name] = (byName[o.operation_type_name] || 0) + (Number(o.amount) || 0);
  const comp = items.reduce((x, it) => x + (it.comp || 0), 0) + (ds.data.income?.compensation || 0);
  const buy = items.reduce((x, it) => x + (it.buyout || 0), 0) + (ds.data.income?.buyout || 0);
  const docs = t.soldAmt - t.retAmt + comp + (ds.data.income?.buyout || 0);
  console.log(`[ozon] итоги ${month}: доходы как в документах ${r(docs)} (реализация ${r(t.soldAmt - buy + (ds.data.income?.buyout || 0) - t.retAmt)}, выкупы ${r(buy)}, компенсации ${r(comp)}); операций ${ops.length}; продажи ${r(t.soldAmt)} + баллы ${r(t.soldLoyal)} − возвраты ${r(t.retAmt)} − баллы возвратов ${r(t.retLoyal)} = выручка ${r(t.soldAmt + t.soldLoyal - t.retAmt - t.retLoyal)}; ` +
    `удержания ${JSON.stringify(Object.fromEntries(Object.entries(fees).map(([k, v]) => [k, r(v)])))}; реклама ${r(ds.data.adsOther)}, подписка ${r(ds.data.adsSub)}; к выплате ${r(payout)}; ` +
    `по видам: ${Object.entries(byName).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 25).map(([k, v]) => `${k} ${r(v)}`).join('; ')}`);
}
let typesCache = null;
// Справочник видов начислений: {id: название}
async function accrualTypes() {
  if (typesCache) return typesCache;
  typesCache = {};
  try {
    const r = await post('/v1/finance/accrual/types', {});
    const list = r?.accrual_types || r?.result?.accrual_types || r?.types || [];
    for (const t of list) typesCache[t.id] = t.description || t.name || '';
    console.log(`[ozon] справочник начислений (${list.length}): ${list.map(t => `${t.id} ${t.description || t.name}`).join('; ')}`);
  } catch (e) { console.error('[ozon] справочник начислений недоступен:', e.message); }
  return typesCache;
}

// Сумма из ответа: {"amount": "-21.75", "currency": "RUB"}, число, строка или 'value:"0.42"'
const money = v => {
  if (v && typeof v === 'object') v = v.amount ?? v.value;
  const s = String(v ?? 0).replace(/^value:"?|"$/g, '');
  return Number(s.replace(/[\s\u00a0]/g, '').replace(',', '.')) || 0;
};

// Начисление by-day → операции в форме /v3/finance/transaction/list, чтобы работали прежние расчёты.
// Формат проверен на реальном ответе: {accrual_id, date, total_amount:{amount}, accrued_category,
//   item_fees:{fees:[{sku, quantity, fees:[{type_id, accrued}]}]}, non_item_fee:{type_id, accrued}, posting, container_fees}.
// ITEM — удержания по товару (по одной операции на SKU), NON_ITEM — общие, POSTING — отправление с продажей:
// выручка по товару = итог начисления минус все удержания и комиссия.
export function accrualToOps(a, types = {}) {
  const amount = money(a.total_amount ?? a.amount);
  const tname = id => types[id] || `вид ${id}`;
  const base = { operation_id: a.accrual_id, operation_date: a.date || '', type: a.accrued_category || '' };
  const split = fees => {   // комиссия отдельно, остальное — услуги
    let comm = 0; const services = [];
    for (const f of fees) {
      const name = tname(f.type_id), v = money(f.accrued ?? f.amount);
      if (/вознагражд|комисс/i.test(name)) comm += v; else services.push({ name, price: v });
    }
    return { comm, services };
  };
  const units = (sku, qty, name = '') => Array.from({ length: Math.min(50, Math.max(1, Math.round(Math.abs(Number(qty)) || 1))) }, () => ({ sku: Number(sku), name }));

  // Без товара: подписка, реклама, хранение и прочее — по виду начисления
  if (a.non_item_fee) {
    return [{ ...base, operation_type: String(a.non_item_fee.type_id), operation_type_name: tname(a.non_item_fee.type_id), amount, accruals_for_sale: 0, sale_commission: 0, services: [], items: [] }];
  }
  const out = [];
  // Удержания по товарам: отдельная операция на каждый SKU, со своими суммами
  for (const e of a.item_fees?.fees || []) {
    const { comm, services } = split(e.fees || []);
    const sum = comm + services.reduce((x, y) => x + y.price, 0);
    if (!(Number(e.sku) > 0)) { out.push({ ...base, operation_type_name: services[0]?.name || 'Прочее', amount: sum, accruals_for_sale: 0, sale_commission: 0, services: [], items: [] }); continue; }
    out.push({ ...base, operation_type_name: services[0]?.name || (comm ? 'Вознаграждение' : ''), amount: sum, accruals_for_sale: 0, sale_commission: comm, services, items: units(e.sku, e.quantity) });
  }
  // Отправление: продажа или возврат. Формат по реальному ответу:
  // products[]: {sku, quantity, delivery:{services:[{type_id, accrued}]}, commission:null | {sale_amount (= цена продавца),
  //   sale_price (заплатил покупатель), bonus (баллы, доплатил Ozon), coinvestment, sale_commission, commission_ratio}}.
  // Пример: 689 − 296,27 (комиссия) − 74,50 (логистика) = 318,23 к выплате.
  const products = a.posting?.products || [];
  // По XLSX за 16–20.12.2026 sale_amount уже совпадает с доходом от реализации,
  // а bonus соответствует пересчёту стоимости услуг, не отдельным баллам за скидки.
  // Ноябрь и более ранние отчёты используют прежнюю схему. Новая применяется по дате начисления.
  const newRealization = /^\d{4}-\d{2}-\d{2}/.test(String(a.date || '')) && String(a.date).slice(0, 10) >= '2026-12-01';
  if (newRealization && products.length) {
    const containers = a.container_fees?.fees || a.container_fees || [];
    const own = amount - out.reduce((s, o) => s + o.amount, 0) -
      containers.filter(c => c?.type_id != null).reduce((s, c) => s + money(c.accrued), 0);
    // Суммы продажи и знак берём отдельно по каждому товару. Отсутствие commission
    // (например, услуга доставки) не означает продажу или возврат.
    const entries = products.map(p => {
      const c = p.commission;
      const gross = money(c?.sale_amount ?? c?.seller_price);
      const acc = Math.abs(gross) < 0.005 ? 0 : gross;
      const { comm: feeComm, services } = split([...(p.delivery?.services || []), ...(p.fees || [])]);
      const comm = feeComm + money(c?.sale_commission ?? c?.commission);
      const items = Number(p.sku) > 0 ? units(p.sku, p.quantity, p.name || '') : [];
      return { ...base, operation_type_name: acc < 0 ? 'Возврат' : 'Доставка покупателю',
        amount: acc + comm + services.reduce((s, sv) => s + sv.price, 0),
        accruals_for_sale: items.length ? acc : 0, sale_commission: comm, services, items,
        // Диагностика поля bonus: не добавлять к доходу или удержаниям второй раз.
        service_recalculation: money(c?.bonus) };
    });
    // bonus в декабрьском формате соответствует пересчёту стоимости услуг.
    // Не прибавляем его к выплате: выделяем только уже существующую разницу
    // между общим начислением и известными продажами, комиссией и доставкой.
    // Если пересчёт уже присутствует в services, повторно его не учитываем.
    const missing = entries.map(o => {
      const bonus=o.service_recalculation;
      const explicit=o.services.filter(s=>/пересч[её]т.*стоимости.*услуг/i.test(s.name)).reduce((v,s)=>v+s.price,0);
      // Если бонус не предоставлен или уже явно указан в услугах, не создаём сторно из предположения.
      if (Math.abs(bonus)<.005 || Math.abs(explicit)>=.005 &&
          (Math.sign(explicit)!==Math.sign(bonus)||Math.abs(explicit)>=Math.abs(bonus)-.005)) return 0;
      return bonus-explicit;
    });
    const difference = own - entries.reduce((s,o)=>s+o.amount,0);
    const missingTotal = missing.reduce((v,x)=>v+x,0);
    const sameSign = missing.every(v=>v>=-.005)||missing.every(v=>v<=.005);
    if (sameSign && Math.abs(missingTotal)>=.005 && Math.abs(difference-missingTotal)<.005 &&
        entries.every(o=>o.items.length)) {
      for (let i=0;i<entries.length;i++) if (Math.abs(missing[i])>=.005) {
        entries[i].services.push({name:'Пересчёт стоимости услуг',price:missing[i]});
        entries[i].amount+=missing[i];
      }
    }
    if (entries.length === 1) {
      entries[0].amount = own;
      // Неизвестный остаток не является подтверждённой логистикой.
      const unexplained = own - entries[0].accruals_for_sale - entries[0].sale_commission -
        entries[0].services.reduce((v,s)=>v+s.price,0);
      if (Math.abs(unexplained)>=.005 && entries[0].items.length)
        entries[0].services.push({name:'Неразнесённая часть начисления',price:unexplained});
    }
    out.push(...entries);
    // Для нескольких SKU не выдумываем распределение остатка без разбивки от API.
    const residual = own - entries.reduce((s, o) => s + o.amount, 0);
    if (Math.abs(residual) >= 0.005) out.push({ ...base, operation_type_name: 'Не распределено по SKU',
      amount: residual, accruals_for_sale: 0, sale_commission: 0, services: [], items: [] });
  } else if (products.length || a.accrued_category === 'POSTING') {
    const fees = [], items = [];
    let comm = 0, sale = 0, bonus = 0, hasSale = false;
    for (const p of products) {
      for (const sv of p.delivery?.services || []) fees.push(sv);
      for (const f of p.fees || []) fees.push(f);
      const c = p.commission;
      if (c && typeof c === 'object') {
        comm += money(c.sale_commission ?? c.commission);
        if (c.sale_amount != null || c.seller_price != null) { hasSale = true; sale += money(c.sale_amount ?? c.seller_price); bonus += money(c.bonus); }
      }
      if (Number(p.sku) > 0) items.push(...units(p.sku, p.quantity, p.name || ''));
    }
    const s2 = split(fees);
    comm += s2.comm;
    const services = s2.services, svc = services.reduce((x, y) => x + y.price, 0);
    const own = amount - out.reduce((x, o) => x + o.amount, 0);
    // Выручка по цене продавца без баллов; баллы — отдельной операцией, как «Баллы за скидки» в отчёте кабинета
    const acc = !items.length ? 0 : hasSale ? sale - bonus : own - svc - comm;
    const name = acc < 0 ? 'Возврат' : 'Доставка покупателю';
    out.push({ ...base, operation_type_name: name, amount: own - (hasSale ? bonus : 0), accruals_for_sale: Math.abs(acc) < 0.005 ? 0 : acc, sale_commission: comm, services, items });
    if (hasSale && Math.abs(bonus) >= 0.005) {
      out.push({ ...base, operation_type_name: 'Баллы за скидки', amount: bonus, accruals_for_sale: 0, sale_commission: 0, services: [], items });
    }
  }
  for (const c of a.container_fees?.fees || a.container_fees || []) if (c?.type_id != null) {
    out.push({ ...base, operation_type_name: tname(c.type_id), amount: money(c.accrued), accruals_for_sale: 0, sale_commission: 0, services: [], items: [] });
  }
  if (!out.length) out.push({ ...base, operation_type_name: a.accrued_category || 'Прочее', amount, accruals_for_sale: 0, sale_commission: 0, services: [], items: [] });
  return out;
}
