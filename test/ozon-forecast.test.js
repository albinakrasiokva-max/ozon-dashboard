import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {completedMonthPeriod,completedMonthAccruals} from '../lib/ozonReports.js';

const period={from:'2026-12-01',to:'2026-12-28'};
const sale=(date,amount=100)=>({operation_date:date,operation_type_name:'Доставка покупателю',amount:amount*.8,accruals_for_sale:amount,sale_commission:-amount*.2,items:[{sku:1,name:'Test'}],services:[]});
const sub={operation_date:'2026-12-02',operation_type_name:'Подписка Premium',amount:-50,items:[]};
const scripts=[...readFileSync(new URL('../ozon.html',import.meta.url),'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
function context(input){
  const ctx=vm.createContext({localStorage:{getItem:()=>null},console,input});
  scripts.slice(0,3).forEach(s=>vm.runInContext(s,ctx));
  vm.runInContext(`S.datasets=input.datasets||[];S.api=input.api||null;S.costs=input.costs||{1:{v:10}};S.settings.rates.tax=input.tax===undefined?6:input.tax;`,ctx);
  return ctx;
}
function basis(input){
  const ctx=context(input);
  return vm.runInContext(`const full=buildModel('2026-12');const b=monthlyPlanBasis('2026-12',full,input.today||'2026-12-29');({b,p:monthlyProjection(b,31),restored:S.datasets===input.datasets,full})`,ctx);
}

test('Москва: в 00:00 включаем только вчера; новый месяц без полных дней',()=>{
  assert.deepEqual(completedMonthPeriod(new Date('2026-12-28T21:00:00Z')),period);
  assert.equal(completedMonthPeriod(new Date('2026-12-31T21:00:00Z')),null);
  assert.deepEqual(completedMonthPeriod(new Date('2027-01-01T21:00:00Z')),{from:'2027-01-01',to:'2027-01-01'});
});
test('точный срез исключает сумму и количество текущего дня; выкупы только точного периода',()=>{
  const ds=completedMonthAccruals([sale('2026-12-28',100),sale('2026-12-29',900),sub],period,{},[{sku:1,qty:1,amount:40}]);
  assert.equal(ds.data.items[1].sold.soldAmt,140);
  assert.equal(ds.data.items[1].sold.soldQty,2);
  assert.equal(ds.data.adsSub,50);
  assert.equal(completedMonthAccruals([sale('',900)],period,{},[]),null);
  assert.equal(completedMonthAccruals([],period,{},null),null);
});
test('прогноз использует отдельный срез, сохраняет данные текущего дня и не дублирует подписку',()=>{
  const ds=completedMonthAccruals([sale('2026-12-28',2800),sub],period,{},[]);
  const full=completedMonthAccruals([sale('2026-12-28',2800),sale('2026-12-29',500),sub],{...period,to:'2026-12-29'}, {},[]);
  const r=basis({datasets:[full],api:{forecast:{dataset:ds}}});
  assert.equal(r.restored,true);
  assert.equal(r.b.days,28);assert.equal(r.b.model.totals.net,2800);assert.equal(r.full.totals.net,3300);
  assert.equal(r.p.revenue,3100);assert.equal(r.p.daysLeft,3);
  assert.ok(Math.abs(r.p.profit-(r.p.actualProfit+(r.p.actualProfit+50)*3/28))<1e-8);
});
test('нет точного среза или он вчерашний — прогноз не вычисляется',()=>{
  const full=completedMonthAccruals([sale('2026-12-29')],{...period,to:'2026-12-29'}, {},[]);
  assert.equal(basis({datasets:[full]}).p,null);
  assert.equal(basis({datasets:[{...full,period}]}).p,null); // вчерашний агрегат мог быть получен до конца вчерашнего дня
  const stale=completedMonthAccruals([], {...period,to:'2026-12-27'}, {},[]);
  assert.equal(basis({datasets:[full],api:{forecast:{dataset:stale}}}).p,null);
});
test('ручной Excel с сегодняшним днём не заменяется API; точный ручной интервал допускается',()=>{
  const ds=completedMonthAccruals([sale('2026-12-28')],period,{},[]);
  const manual={...ds,source:'file',period:{...period,to:'2026-12-29'}};
  assert.equal(basis({datasets:[manual],api:{forecast:{dataset:ds}}}).p,null);
  const r=basis({datasets:[{...ds,source:'file'}]});
  assert.ok(Math.abs(r.p.revenue-100*31/28)<1e-8);
});
test('нет себестоимости или налога — прогноз выручки доступен, прибыль скрыта',()=>{
  const ds=completedMonthAccruals([sale('2026-12-28')],period,{},[]);
  assert.equal(basis({datasets:[ds],api:{forecast:{dataset:ds}},costs:{}}).p.profit,null);
  assert.equal(basis({datasets:[ds],api:{forecast:{dataset:ds}},tax:null}).p.profit,null);
});
test('проверка покрытия: пробелы, пересечения и полный исторический месяц',()=>{
  const ds=completedMonthAccruals([sale('2026-12-28')],period,{},[]);
  const ctx=context({datasets:[ds]});
  const check=(p)=>{ctx.p=p;return vm.runInContext("completedPlanCoverage(p.map(period=>({period})),'2026-12','2026-12-28')",ctx);};
  assert.equal(check([{from:'2026-12-01',to:'2026-12-14'},{from:'2026-12-15',to:'2026-12-28'}]),true);
  assert.equal(check([{from:'2026-12-01',to:'2026-12-14'},{from:'2026-12-16',to:'2026-12-28'}]),false);
  assert.equal(check([{from:'2026-12-01',to:'2026-12-14'},{from:'2026-12-14',to:'2026-12-28'}]),false);
  const complete={...ds,loadedAt:'2027-01-01T08:00:00Z',period:{...period,to:'2026-12-31'}};
  const r=basis({datasets:[complete],today:'2027-01-02'});
  assert.equal(r.p.daysLeft,0);assert.equal(r.p.revenue,r.full.totals.net);
});
test('вкладка План-факт отделяет прогноз и не изменяет исходный отчёт',()=>{
  const ds=completedMonthAccruals([sale('2026-12-28',2800),sub],period,{},[]);
  const full=completedMonthAccruals([sale('2026-12-28',2800),sale('2026-12-29',500),sub],{...period,to:'2026-12-29'}, {},[]);
  const ctx=context({datasets:[full],api:{forecast:{dataset:ds}}});
  const element={innerHTML:''};
  ctx.document={querySelector:()=>element};
  vm.runInContext(`Date.now=()=>Date.parse('2026-12-28T22:00:00Z');S.model=buildModel('2026-12');S.plan={month:'2026-12',revenue:3500,profit:1500,cats:{}};renderPlan();`,ctx);
  assert.match(element.innerHTML,/Прогноз на конец месяца/);
  assert.match(element.innerHTML,/28\.12\.2026 \(28 из 31\)/);
  assert.match(element.innerHTML,/Последний основной отчёт по 29\.12\.2026/);
  assert.match(element.innerHTML,/Прогноз выполнения/);
  assert.equal(vm.runInContext('S.datasets===input.datasets',ctx),true);
});
