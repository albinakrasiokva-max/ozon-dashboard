import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { windowCalc } from '../lib/ozonDigest.js';
import { accrualsDataset, comparisonWindows, comparisonFinance, comparisonFunnel, adsDataset, stockDataset } from '../lib/ozonReports.js';

const html = readFileSync(new URL('../ozon.html', import.meta.url), 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
const period = { from: '2026-01-01', to: '2026-01-31' };
const ds = (type, data, p = period) => ({ type, period: p, loadedAt: '2026-02-01', data });
const item = (sku, sold = {}, fees = {}) => ({
  sku, name: 'Тест ' + sku, sold: { soldQty: 0, retQty: 0, soldAmt: 0, soldLoyal: 0, retAmt: 0, retLoyal: 0, ...sold }, fees
});
const acc = (items, data = {}) => ds('accruals', { items: Object.fromEntries(items.map(it => [it.sku, it])), hasSales: items.some(it => it.sold.soldQty), unassigned: {}, ...data });
const perf = ds('ads', { campaigns: [{ sku: 1, spend: 900, sales: 1000, impr: 1000, clicks: 50 }] });
const model = (datasets, costs = { 1: 90 }, pk = 'all') => {
  const ctx = vm.createContext({ localStorage: { getItem: () => null }, console });
  scripts.forEach((src, i) => { const script = new vm.Script(src); if (i < 3) script.runInContext(ctx); });
  ctx.input = { datasets, costs, pk };
  return vm.runInContext(`S.datasets = input.datasets; S.costs = Object.fromEntries(Object.entries(input.costs).map(([sku,v])=>[sku,{v}]));
    S.settings.rates.tax = 6; const M = buildModel(input.pk);
    ({ M, F: moneyOf(M), P: purchasePlan(M), W: windowProfit(M), U: M.byId[1] ? unitRow(M.byId[1]) : null })`, ctx);
};
test('финансовые начисления, не Performance; подписка отдельно; SKU без продаж в прибыли', () => {
  const a = acc([item(1, { soldQty: 2, soldAmt: 1000, soldLoyal: 100 }, { commission: 300, logistics: 100, ads: 100 }), item(2, {}, { storage: 30 })], { adsOther: 200, adsSub: 50 });
  const { M, F, W, U } = model([a, perf]);
  assert.equal(M.totals.ads, 300);
  assert.equal(M.adsCat.spend, 900);
  assert.equal(F.subscription, 50);
  assert.equal(M.byId[2].profit, -30);
  assert.equal(M.byId[1].profit, 1000 - 180 - 200 - 100 - 300 - 50 - 60);
  assert.equal(M.totals.profit, 80);
  assert.equal(F.profit, 80); assert.equal(W.profit, 80);
  assert.equal(F.afterTax - F.cogs, F.profit);
  assert.equal(U.price - U.cost - U.acq - U.log - U.stor - U.ads - U.comm - U.tax - U.retpen - U.other, M.byId[1].ppu);
  const telegram = windowCalc({ accruals: a }, perf, { costs: { 1: 90 }, tax: 6 });
  assert.equal(telegram.profit, 80);
});
test('нет продаж: общие удержания, подписка и реклама не теряются', () => {
  const a = acc([item(2, {}, { storage: 12 })], { unassigned: { logistics: 11, ads: 8 }, adsOther: 40, adsByCamp: { 1: 20 }, adsSub: 9 });
  const { M, F, W } = model([a, perf]);
  assert.equal(M.totals.ads, 68); assert.equal(M.totals.profit, -100);
  assert.equal(F.profit, -100); assert.equal(W.profit, -100);
  assert.equal(windowCalc({ accruals: a }, perf, { costs: {}, tax: 6 }).profit, -100);
});
test('отсутствие себестоимости помечается как частичный расчёт; возврат отражается', () => {
  const a = acc([item(1, { retQty: 1, retAmt: 300 }, { logistics: 20 }), item(2, {}, { storage: 8 }), item(3, { soldQty: 1, soldAmt: 500 }, { commission: 100 })]);
  const { M, F, W } = model([a]);
  assert.equal(M.byId[1].profit, -230);
  assert.equal(M.totals.partial, true); assert.equal(F.profit, -238); assert.equal(W.profit, -238);
});
test('расход из Performance используется только как оценка непересекающегося периода', () => {
  const a = acc([item(1, { soldQty: 1, soldAmt: 500 }, { ads: 12 })]);
  const b = ds('ads', perf.data, { from: '2026-02-01', to: '2026-02-28' });
  const { M } = model([a, perf, b]);
  assert.equal(M.totals.ads, 912); assert.match(M.adSource, /оценка/);
  assert.equal(model([a, perf], {}, '2026-01').M.totals.ads, 12);
  assert.equal(model([perf]).M.totals.ads, 900);
});
test('подписка с SKU классифицируется отдельно от рекламы', () => {
  const a = accrualsDataset([{ operation_type_name: 'Подписка Premium', amount: -50, items: [{ sku: 1 }] }], period);
  assert.equal(a.data.adsSub, 50); assert.equal(a.data.items[1].fees.ads, 0);
});

test('импорт начислений: сумма реализации, возврат, лояльность, компенсация и услуги', () => {
  const ctx = vm.createContext({ localStorage: { getItem: () => null }, console });
  scripts.slice(0, 3).forEach(src => vm.runInContext(src, ctx));
  const h = ['ID начисления','Дата начисления','Группа услуг','Тип начисления','Артикул','SKU','Название товара','Количество','Сумма итого, руб.'];
  const row = (group, type, amount, qty = 0, sku = 1234567890, id = 42) => [id, '15.01.2026', group, type, '10', sku, 'Тест', qty, amount];
  ctx.input = [{ name: 'Тест', merges: [], rows: [
    ['Период: 01.01.2026-31.01.2026'], h,
    row('Продажи','Сумма реализации', 1000, 2),
    row('Возвраты','Возврат суммы реализации', -500, 1),
    row('Продажи','Баллы за скидки', 80),
    row('Продажи','Программы партнёров', 10),
    row('Компенсации и декомпенсации','Брак по вине Ozon на складе', 25, 0, null),
    row('Услуги маркетплейса и штрафы','Вывоз товаров', -35),
    row('Продвижение и реклама','Оплата за клик', -40, 0, null, 100)
  ] }];
  const a = vm.runInContext("PARSERS.find(p=>p.type==='accruals').parse(input,{fileName:'fixture'})", ctx);
  const it = a.data.items['1234567890'];
  assert.equal(a.data.hasSales, true);
  assert.equal(it.sold.soldQty, 2);
  assert.equal(it.sold.retQty, 1);
  assert.equal(it.sold.soldAmt, 1010);
  assert.equal(it.sold.retAmt, 500);
  assert.equal(it.sold.soldLoyal, 80);
  assert.equal(it.fees.logistics, 35);
  assert.equal(it.fees.penalties, 0);
  assert.equal(a.data.income.compensation, 25);
  assert.equal(a.data.adsByCamp['100'], 40);
  const aDs = ds('accruals', a.data);
  const ad = ds('ads',{ campaigns: [{sku: 1234567890, camp: '100', spend: 80}, {sku: 1234567891, camp: '200', spend: 50}] });
  const mods = model([aDs, ad], {1234567890: 80});
  assert.equal(mods.F.afterOzon, 540);
  assert.equal(mods.M.byId['1234567890'].ads.direct, 40);
  assert.equal(mods.M.totals.ads, 40);
});
test('финансовый расход по ID кампании: одно SKU и неоднозначное соответствие', () => {
  const a = acc([item(1, { soldQty: 1, soldAmt: 1000 }),item(2, {soldQty: 1, soldAmt: 1000})], {adsByCamp: { 101: 60, 102: 40, 103: 10 }});
  const ad = ds('ads',{campaigns:[{sku:1,camp:'101',spend:900},{sku:1,camp:'102'},{sku:2,camp:'102'},{sku:3,camp:'103'}]});
  const {M} = model([a,ad],{1:80,2:80});
  assert.equal(M.byId[1].ads.direct,60);
  assert.equal(M.byId[2].ads.direct,0);
  assert.equal(M.byId[3].ads.direct,10);
  assert.equal(M.sharedAds,40);
  assert.equal(M.totals.ads,110);
  const t = windowCalc({accruals:a}, ad, {costs:{1:80,2:80},tax:6});
  assert.equal(t.rows.find(x=>x.sku===1).ads,80);
  assert.equal(t.rows.find(x=>x.sku===2).ads,20);
  assert.equal(t.rows.find(x=>x.sku===3).ads,10);
});
test('API: выплаты партнёров не баллы, доставка партнёрами не доход', () => {
  const a = accrualsDataset([
    {operation_type_name:'Продажа', amount:700, accruals_for_sale:1000, sale_commission:-300,items:[{sku:1}]},
    {operation_type_name:'Баллы за скидки',amount:100,items:[{sku:1}]},
    {operation_type_name:'Программы партнёров',amount:50,items:[{sku:1}]},
    {operation_type_name:'Доставка партнёрами',amount:-20,items:[{sku:1}]},
    {operation_type_name:'Брак по вине Ozon на складе',amount:40,items:[{sku:1}]}
  ],period);
  const it = a.data.items[1];
  assert.equal(it.sold.soldAmt,1050);
  assert.equal(it.sold.soldQty,1);
  assert.equal(it.sold.soldLoyal,100);
  assert.equal(it.fees.logistics,20);
  assert.equal(it.comp,40);
});

test('закрытие месяца: выплаты и прошлые выкупы не увеличивают продажи, брак учитывается один раз', () => {
  const a=acc([item(1,{soldQty:2,soldAmt:800},{logistics:100})],{income:{compensation:40},unassigned:{other:0},byType:{'Вывоз товара':-35}});
  const statement=ds('settlement',{lines:[
    {kind:'opening',amount:100},{kind:'work',amount:-100},{kind:'sales',amount:800},
    {kind:'comp',amount:40},{kind:'external',amount:-20},{kind:'buyout',documentDate:'2025-12-30',posted:'2026-01-02',credit:50,amount:0},
    {kind:'payment',amount:-200,posted:'2026-01-10'},{kind:'closing',amount:620}
  ]});
  const damage=ds('damageReport',{lines:[{sku:1,qty:1,loss:true,amount:40}]});
  const buy=ds('buyoutDetail',{lines:[{sku:1,qty:1,amount:200}]});
  const docs=[a,statement,damage,buy];
  for(const key of ['all','2026-01']){
    const {M,F}=model(docs,{1:100},key);
    assert.equal(M.closing[0].safe,true);
    assert.equal(M.closing[0].docIncome,1090);
    assert.equal(M.closing[0].paid,200);
    assert.equal(M.closing[0].removal,35);
    assert.equal(F.income,1040);
    assert.equal(F.cogs,400);
    assert.equal(F.afterOzon,920);
    assert.equal(M.totals.netQty,3);
  }
  assert.equal(a.data.items[1].sold.soldQty,2);
  statement.data.lines.at(-1).amount=621;
  const bad=model(docs);
  assert.equal(bad.M.closing[0].safe,false);
  assert.equal(bad.F.afterOzon,940);
});
test('сверка с API не дублирует выкуп и отклоняет частичный месяц',()=>{
  const buy=ds('buyoutDetail',{lines:[{sku:1,qty:1,amount:200}]});
  const a=accrualsDataset([],period,{},buy.data.lines);
  assert.equal(model([a,buy]).F.income,200);
  const b=ds('buyoutDetail',{lines:[{sku:2,qty:1,amount:300}]});
  const check=model([a,b]);
  assert.equal(check.F.income,200);
  assert.match(check.M.closing[0].notes.join(' '),/различаются/);
  buy.period={from:period.from,to:'2026-01-15'};
  const partial=model([acc([item(1,{soldQty:1,soldAmt:100})]),buy]);
  assert.equal(partial.F.income,100);
  assert.equal(partial.M.closing[0].buyouts,null);
});
test('снятый с поставок товар сохраняет историю и исключается из закупок',()=>{
  const ctx=vm.createContext({localStorage:{getItem:()=>null},console});
  scripts.slice(0,3).forEach(src=>vm.runInContext(src,ctx));
  ctx.input=[acc([item(1,{soldQty:5,soldAmt:600})]),{type:'stock',loadedAt:period.to,snapshotDate:period.to,data:{items:{1:{sku:1,available:0,inbound:0,avgDaily:2}}}}];
  const result=vm.runInContext("S.datasets=input;S.settings.archived=['1'];const m=buildModel('all');[m.totals.net,purchasePlan(m).qty,m.stock[0].stock.status]",ctx);
  assert.deepEqual(Array.from(result),[600,0,'archived']);
});

test('изолированное сравнение: начисления, старые заказы, общий расход, воронка', () => {
  const ctx = vm.createContext({ localStorage: { getItem: () => null }, console });
  scripts.slice(0,3).forEach(src=>vm.runInContext(src,ctx));
  const periodText='Период: 16.01.2026 – 20.01.2026';
  const fin=[{name:'Начисления',merges:[],rows:[
    [periodText],['ID начисления','Дата начисления','Группа услуг','Тип начисления','SKU','Название товара','Количество','Дата принятия заказа в обработку или оказания услуги','Сумма итого, руб.'],
    ['a','18.01.2026','Продажи','Сумма реализации',12345,'Товар',2,'14.01.2026',600],
    ['b','18.01.2026','Продажи','Программы партнёров',12345,'Товар',2,'14.01.2026',20],
    ['c','18.01.2026','Услуги маркетплейса и штрафы','Пересчёт стоимости услуг',12345,'Товар',2,'14.01.2026',100],
    ['d','18.01.2026','Услуги маркетплейса и штрафы','Логистика',12345,'Товар',2,'14.01.2026',-180],
    ['101','18.01.2026','Услуги маркетплейса и штрафы','Оплата за клик',null,'',0,null,-40],
    ['102','18.01.2026','Услуги маркетплейса и штрафы','Продвижение с оплатой за заказ',null,'',0,null,-30]
  ]}];
  const funnel=[{name:'Воронка',merges:[],rows:[
    [periodText],['Товары','SKU','Продажи','Воронка продаж'],
    [null,null,'Заказано на сумму','Показы всего','Заказано товаров','Позиция в поиске и каталоге'],
    ['Итого и среднее',null,700,1000,3,50],['Товар',12345,700,1000,3,50]
  ]}];
  const ads=[{name:'Statistics',merges:[],rows:[
    [periodText],['SKU','Название товара','Инструмент','ID кампании','Расход, ₽','Продажи в продвижении, ₽','Продано товаров, шт','Показы','Клики'],
    [12345,'Товар','Оплата за клик',101,41,600,2,500,20],
    [0,'','Оплата за заказ: все товары',0,35,500,1,100,10]
  ]}];
  ctx.inputs={fin,funnel,ads};
  const result=vm.runInContext(`const set={};for(const sh of Object.values(inputs)){const r=compareParse(sh,'fixture');set[r.kind]=r;}
    compareWindow(set,()=>80,6)`,ctx);
  assert.equal(result.net,620);
  assert.equal(result.total,470);
  assert.equal(result.prior,2);
  assert.equal(result.spend,70);
  assert.equal(result.reportSpend,76);
  assert.equal(result.shared,30);
  assert.equal(result.rows[12345].ads,40);
  assert.equal(result.rows[12345].total,500);
  assert.equal(result.profit,272.8);
  assert.equal(result.funnel.orders,3);
  assert.equal(result.funnel.position,50);
  assert.equal(result.funnelRows[12345].orders,3);
  assert.equal(vm.runInContext('compareWindow(set,()=>null,6).missing.length',ctx),1);
  assert.throws(()=>vm.runInContext("set.ads.data.period.to='2026-01-21';compareWindow(set,()=>80,6)",ctx),/Даты/);
});

test('сравнение API: только завершённые дни по Москве, фиксированные окна не пересекаются',()=>{
  const w=comparisonWindows(new Date('2026-12-25T17:00:00Z'));
  assert.equal(w.find(x=>x.key==='switch-before').from,'2026-12-17');
  assert.equal(w.find(x=>x.key==='switch-after').to,'2026-12-24');
  assert.equal(w.some(x=>x.key==='switch-after5'),false);
  assert.equal(comparisonWindows(new Date('2026-12-25T21:00:00Z')).some(x=>x.key==='switch-after5'),true);
});
test('сравнение API: начисления, неразнесённая реклама, возвраты, отсутствие даты заказа',()=>{
  const finance=comparisonFinance([
    {operation_type_name:'Продажа', amount:700, accruals_for_sale:1000, sale_commission:-300, items:[{sku:1}]},
    {operation_type_name:'Баллы за скидки',amount:100,items:[{sku:1}]},
    {operation_type_name:'Возврат',amount:-350,accruals_for_sale:-500,sale_commission:150,items:[{sku:1}]},
    {operation_type_name:'Оплата за клик',amount:-20,items:[]},
    {operation_type_name:'Оплата за заказ',amount:-30,items:[{sku:1}]},
    {operation_type_name:'Подписка Premium',amount:-5,items:[]}
  ],period);
  assert.equal(finance.total,395);assert.equal(finance.net,500);
  assert.equal(finance.cpc,20);assert.equal(finance.cpo,30);assert.equal(finance.spend,50);
  assert.equal(finance.items[1].ads,30);assert.equal(finance.campaigns[0].spend,20);
  assert.equal(finance.prior,null);assert.equal(finance.unknownDate,null);
});
test('сравнение API: воронка по выбранным датам, неизвестные метрики не нулевые',()=>{
 const rows=[{sku:1,date:'2026-01-01',qty:2,revenue:1000,views:200},{sku:1,date:'2026-02-01',qty:5,revenue:9999,views:700}];
 const f=comparisonFunnel(rows,period,{},false);
 assert.equal(f.total.orders,2);assert.equal(f.total.ordersAmount,1000);
 assert.equal(f.total.impressions,null);assert.equal(f.total.search,null);assert.equal(f.total.price,500);
 assert.equal(comparisonFunnel(rows,period,{},true).total.impressions,200);
});
test('сравнение API: отложенная продажа без показов сохраняется, тип оплаты не угадывается',()=>{
 const rows=[{id:3,orders:2,ordersMoney:500},{id:4,moneySpent:10,clicks:3}];
 const ds=adsDataset(rows,{3:{type:'SKU',skus:[1]},4:{paymentType:'CPC',skus:[1]}},period,{comparison:true});
 assert.equal(ds.data.campaigns.length,2);assert.equal(ds.data.campaigns[0].tool,'Тип не подтверждён');assert.equal(ds.data.campaigns[1].tool,'Оплата за клик');
});
test('сравнение API: выбор периода без подмешивания Excel и без ложных нулей',()=>{
 const ctx=vm.createContext({localStorage:{getItem:()=>null},console});
 scripts.slice(0,3).forEach(src=>vm.runInContext(src,ctx));
 ctx.input=[{key:'a',finance:{period},funnel:{period},ads:{period}},{key:'b',finance:{period},funnel:{period},ads:null}];
 const sets=vm.runInContext("compareApiSets(input,['a','b'])",ctx);
 assert.deepEqual(Object.keys(sets[0]).sort(), ['ads','allowMissingFunnel','finance','funnel']);
 assert.equal(sets[0].allowMissingFunnel,true);assert.equal(Object.keys(sets[1]).length,0);
});

test('сравнение API: смешанная операция не превращает логистику в рекламу',()=>{
 const a=comparisonFinance([{operation_type_name:'Логистика',amount:-60,items:[{sku:1}],services:[{name:'Логистика',price:-20},{name:'Оплата за заказ',price:-40}]}],period);
 assert.equal(a.spend,40);assert.equal(a.cpo,40);assert.equal(a.items[1].ads,40);assert.equal(a.total,-60);
});

test('сверка сравнения: Excel за широкий диапазон, проверка по SKU и отсутствие двойного списания',()=>{
 const ctx=vm.createContext({localStorage:{getItem:()=>null},console});
 scripts.slice(0,3).forEach(src=>vm.runInContext(src,ctx));
 ctx.fixture=[{name:'Начисления',rows:[
  ['Период: 16.12.2026-20.12.2026'],
  ['ID начисления','Дата начисления','Группа услуг','Тип начисления','SKU','Название товара','Количество','Дата принятия заказа','Сумма итого, руб.'],
  ['x','16.12.2026','Продажи','Сумма реализации',12345,'Товар',1,'16.12.2026',999],
  ['a','17.12.2026','Продажи','Сумма реализации',12345,'Товар',2,'16.12.2026',600],
  ['b','17.12.2026','Услуги','Логистика',12345,'Товар',0,null,-100],
  ['c','18.12.2026','Услуги','Продвижение с оплатой за заказ',null,'',0,null,-30]
 ]}];
 ctx.p={from:'2026-12-17',to:'2026-12-20'};
 const result=vm.runInContext(`
  const e=compareFinanceReport(fixture,p);
  const a={...e,source:'api',net:400,sold:1,cpo:0,otherAds:30,spend:30,byType:{'NON_ITEM → Продвижение товара':-30}};
  const ads={period:p,campaigns:[{tool:'Оплата за заказ',spend:30,orders:0,impr:100}]};
  const f={period:p,source:'api',total:{orders:3,impressions:0},items:{12345:{sku:12345,orders:3,impressions:0}}};
  const w={key:'a',finance:a,ads,funnel:f};
  const audits={[compareAuditKey(p)]:{data:e,fileName:'fixture.xlsx'}};
  const verified=compareApiSets([w],['a'],audits)[0];
  const raw=compareApiSets([w],['a'])[0];
  ({verified:compareWindow(verified,()=>80,6),raw:compareWindow(raw,()=>80,6),
    invalid:compareFinanceCheck(a,{...e,items:{12345:{total:499}}}),
    wrongTotal:compareFinanceCheck(a,{...e,total:471}),
    wrongAds:compareFinanceCheck(a,{...e,cpo:31}),
    notReclassified:compareReclassify(a,{campaigns:[{tool:'Оплата за заказ',spend:29}]}).otherAds,
    original:a.cpo,originalImpressions:f.total.impressions})
 `,ctx);
 assert.equal(result.verified.source,'verifiedExcel');
 assert.equal(result.verified.total,470);
 assert.equal(result.verified.net,600);
 assert.equal(result.verified.sold,2);
 assert.equal(result.verified.tax,36);
 assert.equal(result.verified.profit,274);
 assert.equal(result.verified.spend,30);
 assert.equal(result.verified.shared,30);
 assert.equal(result.verified.funnel.impressions,null);
 assert.equal(result.verified.funnelRows[12345].impressions,null);
 assert.equal(result.verified.partialAds,true);
 assert.equal(result.raw.cpo,30);
 assert.equal(result.raw.otherAds,0);
 assert.equal(result.raw.adsReconciled,true);
 assert.equal(result.raw.tax,24);
 assert.equal(result.original,0);
 assert.equal(result.originalImpressions,0);
 assert.match(result.invalid,/SKU/);
 assert.match(result.wrongTotal,/Итог/);
 assert.match(result.wrongAds,/рекламы/);
 assert.equal(result.notReclassified,30);
 assert.throws(()=>vm.runInContext("compareFinanceReport(fixture,{from:'2026-12-15',to:p.to})",ctx),/не покрывает/);
 assert.throws(()=>vm.runInContext("fixture[0].rows[2][1]='';compareFinanceReport(fixture,p)",ctx),/Некорректная дата/);
});

test('сравнение SKU: аналитика CPC и ОЗЗ без распределения общего расхода, отсутствующие метрики',()=>{
 const ctx=vm.createContext({localStorage:{getItem:()=>null},console});
 scripts.slice(0,3).forEach(src=>vm.runInContext(src,ctx));
 const data=vm.runInContext(`(()=>{
  const p={from:'2026-12-16',to:'2026-12-20'};
  const a={period:p,total:300,net:500,cpc:20,cpo:30,otherAds:0,
    sold:2,returned:0,items:{12345:{sku:12345,name:'Товар',sold:2,returned:0,total:350,net:500,ads:0}},
    campaigns:[{id:'1',spend:20},{id:'2',spend:30}]};
  const adv={period:p,campaigns:[{sku:12345,camp:'1',tool:'Оплата за клик',spend:20,clicks:5,orders:2,sales:500},
    {sku:0,camp:'2',tool:'Оплата за заказ: все товары',spend:35,clicks:9,orders:3,sales:1000}]};
  const f={period:p,total:{orders:2,impressions:100},items:{12345:{sku:12345,orders:2,impressions:100,visits:10,cardCarts:3,position:40}}};
  const w=compareWindow({finance:{data:a},ads:{data:adv},funnel:{data:f}},()=>80,6);
  const m=compareSkuMetrics(w,12345), missing=compareSkuMetrics(w,99999);
  return {w,m,missing,absent:compareAdBreakdown([{tool:'Оплата за клик',spend:20,clicks:null,orders:2}]).cpc};
 })()`,ctx);
 assert.equal(data.w.shared,30);
 assert.equal(data.w.spend,50);
 assert.equal(data.w.reportSpend,55);
 assert.equal(data.m.allocated,20);
 assert.equal(data.m.profit,140);
 assert.equal(data.w.profit,110);
 assert.equal(data.m.reportCpc,20);
 assert.equal(data.m.reportCpo,null);
 assert.equal(data.w.adByTool.cpo.spend,35);
 assert.equal(data.m.cpc,4);
 assert.equal(data.m.orderRate,.02);
 assert.equal(data.m.cardCartRate,.3);
 assert.equal(data.missing.orderRate,null);
 assert.equal(data.missing.allocated,undefined);
 assert.equal(data.absent.cpc,null);
 assert.equal(data.absent.drr,null);
});

test('сверенная реклама API сохраняется вместе с налоговой базой, количеством и датами Excel',()=>{
  const ctx=vm.createContext({localStorage:{getItem:()=>null},console});
  scripts.slice(0,3).forEach(src=>vm.runInContext(src,ctx));
  const result=vm.runInContext(`
    const p={from:'2026-01-01',to:'2026-01-03'};
    const raw={period:p,source:'api',total:800,net:400,sold:1,cpc:20,cpo:0,otherAds:30,spend:50,campaigns:[{id:'',spend:50}],items:{12345:{sku:12345,total:850,ads:0,net:400,sold:1,returned:0}}};
    const e={...raw,net:650,sold:2,returned:0,prior:1,unknownDate:0,cpo:30,otherAds:0,campaigns:[{id:'101',spend:20},{id:'102',spend:30}],items:{12345:{...raw.items[12345],net:650,sold:2}}};
    const enriched={...raw,cpo:30,otherAds:0,cpcAllocated:20,ozzAllocated:30,campaigns:[],items:{12345:{...raw.items[12345],total:800,ads:50}}};
    const ads={period:p,campaigns:[{tool:'Оплата за клик',sku:12345,camp:'101',spend:20},{tool:'Оплата за заказ',sku:0,camp:'102',spend:30}]};
    const funnel={period:p,total:{orders:3},items:{}};
    const w={key:'a',finance:raw,ozzFinance:enriched,ads,funnel};
    const audits={[compareAuditKey(p)]:{data:e}};
    const verified=compareApiSets([w],['a'],audits)[0];
    ({verified:compareWindow(verified,()=>80,6),original:e.items[12345].total,originalShared:e.campaigns.length,
      partial:compareAuditAllocation(raw,{...enriched,campaigns:[{id:'',spend:1}]},e).auditAllocationPending,
      wrong:compareAuditAllocation(raw,enriched,{...e,campaigns:[{id:'101',spend:49.99}]}).auditAllocationPending,
      already:compareAuditAllocation(raw,enriched,{...e,items:{12345:{...e.items[12345],ads:20}}}).auditAllocationPending})
  `,ctx);
  const v=result.verified;
  assert.equal(v.source,'verifiedExcel');assert.equal(v.net,650);assert.equal(v.sold,2);assert.equal(v.prior,1);assert.equal(v.tax,39);
  assert.equal(v.total,800);assert.equal(v.spend,50);assert.equal(v.shared,0);assert.equal(v.profit,601);
  assert.equal(v.cpcAllocated,20);assert.equal(v.ozzAllocated,30);assert.equal(v.rows[12345].ads,50);assert.equal(v.rows[12345].total,800);assert.equal(v.rows[12345].profit,601);
  assert.equal(result.original,850);assert.equal(result.originalShared,2);assert.equal(result.partial,true);assert.equal(result.wrong,true);assert.equal(result.already,true);
});

test('сверка месяца: Excel исправляет доход, продажи и возвраты, не меняя начислено и выкупы API', () => {
  const ctx=vm.createContext({localStorage:{getItem:()=>null},console});
  scripts.slice(0,3).forEach(src=>vm.runInContext(src,ctx));
  const api={...acc([item(1,{soldQty:2,retQty:1,soldAmt:400,retAmt:20,soldLoyal:120},{commission:80,logistics:50,ads:30})],
    {byType:{'POSTING':500},adsOther:0,adsSub:40,unassigned:{},income:{buyout:0,compensation:0},buyouts:[{sku:1,qty:1,amount:100}]}),source:'api',id:'api-example'};
  api.data.items[1].buyout=100;
  const excel=acc([item(1,{soldQty:2,soldAmt:400},{ads:30})],{byType:{'Продажи':500},adsSub:40,adsOther:0,income:{buyout:0,compensation:0}});
  ctx.input={api,excel};
  const result=vm.runInContext('monthAudit(input.api,input.excel)',ctx);
  assert.equal(result.verified,true);
  assert.equal(result.ds.data.items[1].sold.soldAmt,500);
  assert.equal(result.ds.data.items[1].sold.retQty,0);
  assert.equal(result.ds.data.items[1].sold.soldQty,3);
  assert.equal(result.ds.data.items[1].sold.soldLoyal,0);
  assert.equal(result.ds.data.items[1].buyout,100);
  assert.equal(api.data.items[1].sold.soldQty,2);
  assert.equal(result.ds.data.items[1].fees.ads,30);
  assert.equal(result.ds.data.adsSub,40);
  assert.equal(model([result.ds]).F.afterOzon,model([api]).F.afterOzon);
  assert.equal(model([result.ds]).F.tax,30);
  const twice=vm.runInContext('monthAudit(input.api,input.excel)',ctx);
  assert.equal(twice.ds.data.items[1].sold.soldQty,3);
  vm.runInContext('monthAudits[compareAuditKey(input.excel.period)]=input.excel;S.datasets=[input.api];S.costs={1:{v:90}};S.settings.rates.tax=6;',ctx);
  const m=vm.runInContext('buildModel("2026-01")',ctx);
  assert.equal(m.monthAudits[0].verified,true);
  assert.equal(m.totals.netQty,3);
  assert.equal(m.totals.net,500);
  assert.equal(vm.runInContext('monthAudit(input.api,{...input.excel,period:{from:"2026-01-01",to:"2026-01-30"}}).verified',ctx),undefined);
  assert.equal(vm.runInContext('monthAudit(input.api,{...input.excel,data:{...input.excel.data,adsSub:41}}).verified',ctx),undefined);
  assert.equal(vm.runInContext('monthAudit(input.api,{...input.excel,data:{...input.excel.data,byType:{other:499}}}).verified',ctx),undefined);
  assert.equal(vm.runInContext('monthAudit(input.api,{...input.excel,data:{...input.excel.data,items:{1:{...input.excel.data.items[1],sold:{...input.excel.data.items[1].sold,soldAmt:399}}}}}).verified',ctx),undefined);
});
test('Excel: аналитика Premium и подписка Premium не относятся к рекламным расходам',()=>{
  const ctx=vm.createContext({localStorage:{getItem:()=>null},console});
  scripts.slice(0,3).forEach(src=>vm.runInContext(src,ctx));
  ctx.input=[{name:'Тест',merges:[],rows:[['Период: 01.01.2026-31.01.2026'],
    ['ID начисления','Дата начисления','Группа услуг','Тип начисления','SKU','Количество','Сумма итого, руб.'],
    ['s','01.01.2026','Услуги маркетплейса и штрафы','Подписка Premium',null,0,-20],
    ['t','01.01.2026','Озон Технологии','Аналитика Premium',null,0,-100],
    ['p','01.01.2026','Продвижение и реклама','Оплата за клик',null,0,-30]
  ]}];
  const a=vm.runInContext("PARSERS.find(p=>p.type==='accruals').parse(input,{fileName:'fixture'})",ctx);
  assert.equal(a.data.adsSub,120);
  assert.equal(a.data.adsByCamp.p,30);
  assert.equal(a.data.unassigned.other,0);
});


// Данные сверки 16–20 декабря: агрегаты SKU из XLSX и диагностики by-day.
// Синтетические операции на основе сверенных итогов; не копия исходных отправлений.
test('by-day декабрь: полная реализация, количество и выплата без задвоения bonus', async () => {
  const { accrualToOps } = await import('../lib/connectors/ozon.js');
  const rows = [
    [3019824560, 3938.08, 1372.22, 15, 0],
    [3019926073, 4789.21, 1735.70, 19, 0],
    [3138641094, 12932.33, 3445.58, 45, 1],
    [4281515333, 0, 0, 5, 5],
    [4281617805, 0, 0, 4, 4],
    [4281672883, 101.72, 14.01, 1, 0]
  ];
  const p = { from: '2026-12-16', to: '2026-12-20' };
  const record = (sku, gross, bonus, quantity) => ({
    date: p.from, accrued_category: 'POSTING', total_amount: { amount: gross },
    posting: { products: [{ sku, quantity, commission: { sale_amount: { amount: gross }, bonus: { amount: bonus } } }] }
  });
  const ops = rows.flatMap(([sku, gross, bonus, sold, returned]) =>
    [record(sku, gross + returned * 100, bonus, sold),
      ...(returned ? [record(sku, -returned * 100, 0, returned)] : [])].flatMap(a => accrualToOps(a)));
  const actual = comparisonFinance(ops, p);
  assert.equal(Number(actual.net.toFixed(2)), 21761.34);
  assert.equal(actual.sold, 89);
  assert.equal(actual.returned, 10);
  assert.equal(actual.total, 21761.34);
  assert.equal(Number(ops.reduce((s,o)=>s+o.service_recalculation,0).toFixed(2)), 6567.51);
  for (const [sku, gross, , sold, returned] of rows) {
    assert.equal(Number(actual.items[sku].net.toFixed(2)), gross);
    assert.equal(actual.items[sku].sold, sold);
    assert.equal(actual.items[sku].returned, returned);
    assert.equal(Number(actual.items[sku].total.toFixed(2)), gross);
  }
  assert.equal(ops.some(o => /Баллы за скидки/.test(o.operation_type_name)), false);
});

test('by-day новая схема: знак валовой выручки, услуги без продаж, разные SKU, остаток и контейнер', async () => {
  const { accrualToOps } = await import('../lib/connectors/ozon.js');
  const types = { 1: 'Логистика', 2: 'Хранение' };
  const p = { from: '2026-12-01', to: '2026-12-31' };
  const ops = accrualToOps({ date: p.from, accrued_category: 'POSTING', total_amount: 100,
    posting: { products: [
      { sku: 1, quantity: 2, commission: { sale_amount: 250, bonus: 300, sale_commission: -25 } },
      { sku: 2, quantity: 1, commission: { seller_price: -100, bonus: -150, sale_commission: 10 } },
      { sku: 3, quantity: 1, delivery: { services: [{ type_id: 1, accrued: -10 }] } }
    ] }, container_fees: { fees: [{ type_id: 2, accrued: -5 }] } }, types);
  const ds = accrualsDataset(ops, p).data;
  assert.equal(ds.items[1].sold.soldQty, 2);
  assert.equal(ds.items[1].sold.soldAmt, 250);
  assert.equal(ds.items[2].sold.retQty, 1);
  assert.equal(ds.items[2].sold.retAmt, 100);
  assert.equal(ds.items[3].sold.soldQty, 0);
  assert.equal(ds.items[3].sold.retQty, 0);
  assert.equal(ds.items[3].fees.logistics, 10);
  assert.equal(ds.unassigned.storage, 5);
  assert.equal(ds.unassigned.other, 20);
  assert.equal(ops.reduce((s,o)=>s+o.amount,0), 100);
});

test('by-day ноябрь сохраняет раздельный учёт баллов, декабрь сохраняет выплату', async () => {
  const { accrualToOps } = await import('../lib/connectors/ozon.js');
  const a = { accrued_category: 'POSTING', total_amount: 240,
    posting: { products: [{ sku: 1, quantity: 1, commission: { sale_amount: 400, bonus: 140, sale_commission: -100 },
      delivery: { services: [{ type_id: 1, accrued: -60 }] } }] } };
  for (const date of ['2026-11-30', '2026-12-01', '2027-01-01']) {
    const ops = accrualToOps({ ...a, date }, { 1: 'Логистика' });
    const it = accrualsDataset(ops, { from: date, to: date }).data.items[1];
    assert.equal(it.sold.soldAmt, date < '2026-12-01' ? 260 : 400);
    assert.equal(it.sold.soldLoyal, date < '2026-12-01' ? 140 : 0);
    assert.equal(it.fees.commission, 100);
    assert.equal(it.fees.logistics, 60);
    assert.equal(ops.reduce((s,o)=>s+o.amount,0), 240);
  }
});

test('by-day: пересчёт услуг выделяется из подтверждённого остатка без изменения выплаты или прибыли', async () => {
  const { accrualToOps } = await import('../lib/connectors/ozon.js');
  const p={from:'2026-12-14',to:'2026-12-20'};
  const raw={date:p.from,accrued_category:'POSTING',total_amount:350,posting:{products:[{
    sku:1,quantity:1,commission:{sale_amount:500,bonus:150,sale_commission:-50},delivery:{services:[{type_id:1,accrued:-250}]}
  }]}};
  const types={1:'Логистика',2:'Пересчёт стоимости услуг'};
  const ops=accrualToOps(raw,types);
  const a=accrualsDataset(ops,p);
  assert.equal(a.data.items[1].fees.logistics,250);
  assert.equal(a.data.items[1].fees.other,-150);
  assert.equal(a.data.items[1].fees.commission,50);
  assert.equal(comparisonFinance(ops,p).items[1].total,350);
  assert.equal(model([a],{1:80}).F.profit,240);
  assert.equal(windowCalc({accruals:a},null,{costs:{1:80},tax:6}).profit,240);
  // API может включать пересчёт в services: он не добавляется второй раз.
  raw.posting.products[0].delivery.services.push({type_id:2,accrued:150});
  const explicit=accrualsDataset(accrualToOps(raw,types),p);
  assert.deepEqual(explicit.data.items[1].fees,a.data.items[1].fees);
  // Несовпадающий остаток остаётся неопознанным, даже если bonus присутствует.
  raw.posting.products[0].delivery.services.pop();
  raw.total_amount=240;
  const uncertain=accrualsDataset(accrualToOps(raw,types),p);
  assert.equal(uncertain.data.items[1].fees.logistics,250);
  assert.equal(uncertain.data.items[1].fees.other,-40);
  assert.equal(comparisonFinance(accrualToOps(raw,types),p).items[1].total,240);
  // сторно пересчёта при возврате
  raw.total_amount=-350;raw.posting.products[0].commission={sale_amount:-500,bonus:-150,sale_commission:50};
  raw.posting.products[0].delivery.services=[{type_id:1,accrued:250}];
  const reversal=accrualsDataset(accrualToOps(raw,types),p);
  assert.equal(reversal.data.items[1].fees.other,150);
  assert.equal(reversal.data.items[1].sold.retQty,1);
});

test('by-day: пересчёт нескольких SKU только при точной разбивке; прибыль по SKU сохранена', async()=>{
  const {accrualToOps}=await import('../lib/connectors/ozon.js');
  const p={from:'2026-12-14',to:'2026-12-20'};
  const a={date:p.from,accrued_category:'POSTING',total_amount:450,posting:{products:[
    {sku:1,quantity:1,commission:{sale_amount:300,bonus:50,sale_commission:-20},delivery:{services:[{type_id:1,accrued:-100}]}},
    {sku:2,quantity:1,commission:{sale_amount:250,bonus:30,sale_commission:-10},delivery:{services:[{type_id:1,accrued:-50}]}}
  ]}};
  const types={1:'Логистика'};
  const b=accrualsDataset(accrualToOps(a,types),p).data;
  assert.equal(b.items[1].fees.other,-50);
  assert.equal(b.items[2].fees.other,-30);
  assert.equal(b.items[1].fees.logistics,100);
  assert.equal(b.items[2].fees.logistics,50);
  assert.equal(comparisonFinance(accrualToOps(a,types),p).total,450);
  a.total_amount=451;
  const c=accrualsDataset(accrualToOps(a,types),p).data;
  assert.equal(c.items[1].fees.other,0);
  assert.equal(c.unassigned.other,-81);
});

test('сверка категорий удержаний только при равенстве суммы конкретного SKU',()=>{
  const ctx=vm.createContext({localStorage:{getItem:()=>null},console});
  scripts.slice(0,3).forEach(src=>vm.runInContext(src,ctx));
  const sold={soldQty:2,soldAmt:500};
  const create=(fees,fees2)=>({...acc([item(1,sold,fees),item(2,sold,fees2)],
    {byType:{'POSTING':700},adsSub:0,adsOther:0,unassigned:{},buyouts:[],income:{buyout:0,compensation:0}}),source:'api',id:'api-fees'});
  const api=create({commission:30,logistics:40,ads:10},{logistics:25,ads:10});
  const excel=create({commission:30,logistics:100,other:-60,ads:10},{logistics:24,ads:10});
  ctx.input={api,excel};
  const r=vm.runInContext('monthAudit(input.api,input.excel)',ctx);
  assert.equal(r.verified,true);
  assert.equal(r.feesVerified,false);
  assert.equal(r.ds.data.items[1].fees.logistics,100);
  assert.equal(r.ds.data.items[1].fees.other,-60);
  assert.equal(r.ds.data.items[2].fees.logistics,25);
  assert.equal(r.ds.data.items[1].fees.ads,10);
  assert.equal(model([r.ds],{1:80,2:80}).F.profit,model([api],{1:80,2:80}).F.profit);
  assert.equal(api.data.items[1].fees.logistics,40);
  assert.equal(r.feeRows.find(x=>x.sku==='2').equal,false);
  ctx.input.excel.data.items[2].fees.logistics=25;
  assert.equal(vm.runInContext('monthAudit(input.api,input.excel).feesVerified',ctx),true);
  vm.runInContext('monthAudits[compareAuditKey(input.api.period)]=input.excel;S.datasets=[input.api];S.costs={1:{v:80},2:{v:80}};S.settings.rates.tax=6;',ctx);
  const panel=vm.runInContext('monthlyAuditPanel(buildModel("2026-01"))',ctx);
  assert.match(panel,/Удержания API → Excel по SKU/);
  vm.runInContext(html.slice(html.indexOf('function calculatePriceScenario('),html.indexOf('function scenarioLimitLabel(')),ctx);
  const v=vm.runInContext('priceScenarioSeed(buildModel("2026-01").byId[1],6)',ctx);
  assert.equal(v.other,-30);
  ctx.v=v;
  assert.equal(vm.runInContext('calculatePriceScenario(v).error',ctx),undefined);
});

test('сверка рекламы: прямые начисления, условная доля и оценка Performance разделены', () => {
  const a=acc([item(1,{soldQty:1,soldAmt:100},{ads:10}),item(2,{soldQty:1,soldAmt:300},{ads:20})], {adsOther:40,adsByCamp:{100:5},adsSub:15,cpcAllocated:5,ozzAllocated:10});
  const ad=ds('ads',{campaigns:[{camp:'100',sku:1,spend:999}]});
  const next=ds('ads',{campaigns:[{camp:'101',sku:2,spend:8},{camp:'102',sku:0,spend:4}]},{from:'2026-02-01',to:'2026-02-28'});
  const {M}=model([a,ad,next],{1:1,2:1});
  assert.equal(M.adCheck.financial,75);
  assert.equal(M.adCheck.performanceEstimate,12);
  assert.equal(M.adCheck.direct,35);
  assert.equal(M.adCheck.estimatedDirect,8);
  assert.equal(M.adCheck.shared,44);
  assert.equal(M.adCheck.difference,0);
  assert.equal(M.adCheck.cpcVerified,5);
  assert.equal(M.adCheck.ozzVerified,10);
  assert.equal(M.byId[1].ads.financialDirect,15);
  assert.equal(M.byId[2].ads.estimatedDirect,8);
  assert.equal(M.totals.ads,87);
});
test('неполный период кампании не подтверждает SKU для всего финансового периода',()=>{
  const a=acc([item(1,{soldQty:1,soldAmt:100}),item(2,{soldQty:1,soldAmt:100})],{adsByCamp:{100:40}});
  const ad=ds('ads',{campaigns:[{camp:'100',sku:1,spend:20}]},{...period,to:'2026-01-15'});
  const {M}=model([a,ad],{1:1,2:1});
  assert.equal(M.adCheck.direct,0);
  assert.equal(M.adCheck.shared,40);
  assert.equal(M.adCheck.difference,0);
  assert.equal(M.byId[1].ads.total,20);
  const t=windowCalc({accruals:a},ad,{costs:{1:1,2:1}});
  assert.equal(t.rows.find(x=>x.sku===2).ads,20);
});
test('нулевые продажи: сверка учитывает общую рекламу без базы распределения',()=>{
  const {M}=model([acc([item(1,{}, {ads:7})],{adsOther:11,adsSub:10})]);
  assert.equal(M.adCheck.financial,18);
  assert.equal(M.adCheck.direct,7);
  assert.equal(M.adCheck.unallocated,11);
  assert.equal(M.adCheck.difference,0);
});

test('остатки API: неизвестный путь и неполный остаток не превращаются в ноль, скорость без округления',()=>{
  const day=new Date(Date.now()+10800000).toISOString().slice(0,10);
  const d=stockDataset([{sku:1,free_to_sell_amount:5,reserved_amount:2,promised_amount:3},{sku:1,free_to_sell_amount:2,reserved_amount:1,promised_amount:null},{sku:2,free_to_sell_amount:null,reserved_amount:0,promised_amount:0}],{1:1},day);
  assert.equal(d.data.items[1].available,7);
  assert.equal(d.data.items[1].inbound,null);
  assert.equal(d.data.items[1].avgDaily,1/28);
  assert.equal(d.data.items[1].daysLeft,196);
  assert.equal(d.data.items[2].available,null);
  assert.equal(d.data.items[2].avgDaily,0);
});
test('закупка: прибыльный SKU с актуальной скоростью и известными поставками, округление партии',()=>{
  const day=new Date(Date.now()+10800000).toISOString().slice(0,10);
  const a=acc([item(1,{soldQty:5,soldAmt:1000})]);
  const stock=stockDataset([{sku:1,free_to_sell_amount:4,reserved_amount:0,promised_amount:10}],{1:56},day);
  const {M,P}=model([a,stock]);
  assert.equal(M.byId[1].stock.days,2);
  assert.equal(M.byId[1].stock.value,360);
  assert.equal(P.must[0].need,46);
  assert.equal(P.qty,300);
  assert.equal(P.total,27000);
  assert.equal(P.incomplete,false);
});
test('закупка: старые срезы, неизвестная скорость или неизвестный путь блокируют объём и бюджет',()=>{
  const day=new Date(Date.now()+10800000).toISOString().slice(0,10);
  const a=acc([item(1,{soldQty:5,soldAmt:1000})]);
  const row={sku:1,free_to_sell_amount:4,reserved_amount:0,promised_amount:10};
  for(const stock of [stockDataset([row],{1:56},'2020-01-01'),stockDataset([row],null,day),stockDataset([{...row,promised_amount:null}],{1:56},day),stockDataset([{...row,free_to_sell_amount:null}],{1:56},day)]){
    const {P}=model([a,stock]); assert.equal(P.qty,0);assert.equal(P.blocked.length,1);assert.equal(P.incomplete,true);
  }
});
test('закупка: убыточный SKU и SKU без себестоимости только условные; достаточный путь исключает заказ',()=>{
  const day=new Date(Date.now()+10800000).toISOString().slice(0,10);
  const stock=stockDataset([{sku:1,free_to_sell_amount:4,reserved_amount:0,promised_amount:10}],{1:56},day);
  const a=acc([item(1,{soldQty:5,soldAmt:1000})]);
  for(const costs of [{1:300},{}]){
    const {P}=model([a,stock],costs);assert.equal(P.must.length,0);assert.equal(P.review.length,1);assert.equal(P.total,0);assert.equal(P.incomplete,true);
  }
  stock.data.items[1].inbound=100;
  const {P}=model([a,stock]);assert.equal(P.covered.length,1);assert.equal(P.qty,0);
});
test('избыток и нулевой спрос отличаются от отсутствующей скорости',()=>{
  const day=new Date(Date.now()+10800000).toISOString().slice(0,10);
  const stock=stockDataset([{sku:1,free_to_sell_amount:160,reserved_amount:0,promised_amount:0},{sku:2,free_to_sell_amount:10,reserved_amount:0,promised_amount:0}],{1:56},day);
  const {M,P}=model([stock]);assert.equal(M.byId[1].stock.status,'excess');assert.equal(M.byId[1].stock.excess,40);assert.equal(M.byId[2].stock.status,'nosales');assert.equal(P.qty,0);
});

test('диагностика расхождений: не подменяет начисления, неизвестные типы не равны нулю',()=>{
  const ctx=vm.createContext({localStorage:{getItem:()=>null},console});
  scripts.slice(0,3).forEach(src=>vm.runInContext(src,ctx));
  const r=vm.runInContext(`(()=>{
    const period={from:'2026-12-21',to:'2026-12-25'};
    const a={period,total:1000,spend:300,cpc:100,cpo:0,otherAds:200,
      byType:{'NON_ITEM → Оплата за клик':-100,'ITEM → Обработка':1100},
      items:{1:{total:1100}}};
    const e={period,total:1100,cpc:100,cpo:150,otherAds:0,
      byType:{'оплата за клик':-100,'реализация':1200},items:{1:{total:1200},2:{total:0}}};
    const d=financeDiagnostics(a,e);
    const w=compareApiSets([{key:'a',finance:a,ads:{campaigns:[]}}],['a'],{[compareAuditKey(period)]:{data:e}})[0];
    return {d,raw:w.finance.data,html:auditDiagnosticsPanel(d)};
  })()`,ctx);
  assert.equal(r.raw.total,1000);
  assert.match(r.raw.auditError,/не совпадает/);
  assert.equal(r.d.totals[0].excel,1100);
  assert.equal(r.d.types.find(x=>x.name==='реализация').api,null);
  assert.equal(r.d.types.find(x=>x.name==='оплата за клик').api,-100);
  assert.equal(r.d.skuRows.find(x=>x.name.startsWith('2')).api,null);
  assert.match(r.html,/API − Excel/);
  assert.match(r.html,/—/);
});

test('месячная диагностика показывает удержания при отклонении сверки без изменения API',()=>{
  const ctx=vm.createContext({localStorage:{getItem:()=>null},console});
  scripts.slice(0,3).forEach(src=>vm.runInContext(src,ctx));
  const r=vm.runInContext(`(()=>{
    const period={from:'2026-12-01',to:'2026-12-27'};
    const a={period,source:'api',data:{items:{1:{fees:{logistics:15}}},unassigned:{logistics:5},byType:{'ITEM → Продажа':100},buyouts:[]}};
    const e={period,data:{items:{1:{fees:{logistics:25}}},unassigned:{logistics:5},byType:{'Продажи → Выручка':110}}};
    const check=monthAudit(a,e);
    const d=financeDiagnostics(a.data,e.data,true);
    return {reference:check.ds===a,verified:check.verified,d};
  })()`,ctx);
  assert.equal(r.reference,true);
  assert.equal(r.verified,undefined);
  assert.equal(r.d.totals.find(x=>x.name==='Логистика (расход)').api,20);
  assert.equal(r.d.totals.find(x=>x.name==='Логистика (расход)').excel,30);
  assert.equal(r.d.skuRows.find(x=>x.name==='1 · Логистика').excel,25);
});
