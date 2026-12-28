import {test} from 'node:test';
import assert from 'node:assert/strict';
import {normalizeOzz,periodOzz,allocateOzzAccruals,allocateOzzComparison,allocateVerifiedAccruals,allocateVerifiedComparison,allocateCpcAccruals,allocateCpcComparison,syncOzz,ozzRanges,fetchOzz} from '../lib/ozonOzz.js';
import {accrualsDataset,comparisonFinance} from '../lib/ozonReports.js';
import {windowCalc} from '../lib/ozonDigest.js';

const p={from:'2026-12-21',to:'2026-12-25'}, sku1='1000000001',sku2='1000000002',sku3='1000000003';
// Fully synthetic fixture; no seller data.
const entries=[[sku1,2,1,'10,50'],[sku2,1,2,'13,60'],[sku3,1,1,'7,25']];
const orders={rows:entries.flatMap(([sku,n,quantity,expense])=>Array.from({length:n},()=>({date:'21.12.2026',sku,adv_sku:sku,quantity:String(quantity),adv_money_spent:expense,order_id:'not stored'})))};
const products={rows:Array.from({length:5},(_,i)=>({date:'2026-12-'+(21+i),expense:i?'0,00':'41,85',sales_from_search:'0,00',sales_from_recommendation:'0,00',orders_from_search:'0',orders_from_recommendation:'0'}))};
const cache=(o=orders,pr=products)=>({'2026-12':{report:normalizeOzz(o,pr,p),at:'2026-12-27T12:00:00Z'}});
const summary=()=>periodOzz(cache(),p);
const ops=[{type:'NON_ITEM',operation_type_name:'Продвижение товара',amount:-41.85,items:[]},
  ...[sku1,sku2,sku3].map(sku=>({type:'ITEM',operation_type_name:'Продажа',amount:1000,accruals_for_sale:1000,items:[{sku}]}))];
const legacy=[{tool:'Оплата за заказ',sku:0,spend:41.85}];
test('4 строки, 5 единиц, 41,85 руб.; сохраняются только агрегаты',()=>{
  const v=summary();
  assert.equal(v.verified,true);assert.equal(v.total,41.85);assert.equal(v.units,5);
  assert.deepEqual(v.items,{[sku1]:{spend:21,units:2,rows:2},[sku2]:{spend:13.6,units:2,rows:1},[sku3]:{spend:7.25,units:1,rows:1}});
  assert.equal(JSON.stringify(cache()).includes('not stored'),false);
  assert.equal(periodOzz(cache(),{from:'2026-12-20',to:p.to}),null);
});
test('месячная/оконная юнит-экономика: расход переносится, итог прибыли неизменен',()=>{
  const a=accrualsDataset(ops,p), b=allocateOzzAccruals(a,summary(),legacy);
  assert.equal(a.data.adsOther,41.85);assert.equal(b.data.adsOther,0);
  assert.equal(b.data.items[sku1].fees.ads,21);assert.equal(b.data.items[sku2].fees.ads,13.6);assert.equal(b.data.items[sku3].fees.ads,7.25);
  const cfg={costs:{[sku1]:80,[sku2]:80,[sku3]:80},tax:6};
  const before=windowCalc({accruals:a},null,cfg), after=windowCalc({accruals:b},null,cfg);
  assert.equal(Math.round(before.profit*100),Math.round(after.profit*100));
  assert.equal(allocateOzzAccruals(b,summary(),legacy),b);
});
test('сравнение: общая сумма начислений не меняется, расходы без SKU исчезают однократно',()=>{
  const a=comparisonFinance(ops,p), b=allocateOzzComparison(a,summary(),legacy);
  assert.equal(b.total,a.total);assert.equal(b.spend,a.spend);assert.equal(b.cpo,41.85);
  assert.equal(b.otherAds,0);assert.deepEqual(b.campaigns,[]);
  assert.equal(b.items[sku1].ads,21);assert.equal(b.items[sku1].total,979);
  assert.equal(allocateOzzComparison(b,summary(),legacy),b);
});
test('расхождение сравнения двух отчётов, нет ежедневных строк, разные SKU, неверная сумма или период — не распределяем',()=>{
  const a=accrualsDataset(ops,p);
  const copy=structuredClone(products);copy.rows[0].expense='41,86';
  assert.equal(allocateOzzAccruals(a,periodOzz(cache(orders,copy),p),legacy),a);
  copy.rows.shift();assert.equal(periodOzz(cache(orders,copy),p).verified,false);
  const o=structuredClone(orders);o.rows[0].adv_sku=sku2;assert.equal(periodOzz(cache(o),p).verified,false);
  assert.equal(allocateOzzAccruals(a,summary(),[{...legacy[0],spend:41}]),a);
  assert.equal(allocateOzzAccruals(a,summary(),[{...legacy[0],sku:Number(sku1)}]),a);
  assert.equal(allocateOzzAccruals(a,summary(),[]),a);
  const c=comparisonFinance(ops,p);c.campaigns[0].spend=40;
  assert.equal(allocateOzzComparison(c,summary(),legacy),c);
});
test('некорректные числа и даты не превращаются в нули; повтор ежедневной строки отклонён',()=>{
  const o=structuredClone(orders);o.rows[0].adv_money_spent='';
  assert.throws(()=>normalizeOzz(o,products,p));
  o.rows[0].adv_money_spent='10,50';o.rows[0].date='20.12.2026';assert.throws(()=>normalizeOzz(o,products,p));
  assert.throws(()=>normalizeOzz(orders,{rows:[...products.rows,products.rows[0]]},p));
});
test('успешный отчёт кэшируется 3 часа, новый день запускает выгрузку, при ошибке не используется старый',async()=>{
  const now=new Date('2026-12-27T12:00:00Z');let n=0;
  const load=async period=>{n++;return {period,days:{}}};
  const a=await syncOzz({},now,load);assert.equal(n,1);
  await syncOzz(a,new Date(now.getTime()+10000),load);assert.equal(n,1);
  const b=await syncOzz(a,new Date(now.getTime()+4*3600000),async()=>{throw Error('mock')});
  assert.equal(periodOzz(b,p),null);assert.ok(b['2026-12'].report);
  assert.deepEqual(ozzRanges(new Date('2027-01-01T00:00:00Z')).map(x=>x.from),['2026-12-01','2027-01-01']);
});
test('выгрузка загружает именно оба JSON отчёта, не сохраняет сырые данные',async()=>{
  const res=await fetchOzz(p,{probeImpl:async args=>{
    for(const payload of [orders,products]){const url=new URL('https://api-performance.ozon.ru/api/client/statistics/report');await args.fetchImpl(url,{});}
    return {reports:[{ok:true},{ok:true}]};
  },fetchImpl:(()=>{let i=0;return async()=>new Response(JSON.stringify([orders,products][i++]),{status:200});})()});
  assert.equal(JSON.stringify(res).includes('not stored'),false);
});

test('смешанные общие списания CPC и ОЗЗ: переносим только доказанную сумму ОЗЗ',()=>{
  const combined=[...ops,{type:'NON_ITEM',operation_type_name:'Оплата за клик',amount:-17.23,items:[]}];
  const a=accrualsDataset(combined,p), b=allocateOzzAccruals(a,summary(),legacy);
  assert.equal(a.data.adsOther,59.08);assert.equal(b.data.adsOther,17.23);
  assert.equal(b.data.ozzAllocated,41.85);assert.equal(allocateOzzAccruals(b,summary(),legacy),b);
  const f=comparisonFinance(combined,p), g=allocateOzzComparison(f,summary(),legacy);
  assert.equal(f.spend,59.08);assert.equal(g.spend,59.08);assert.equal(f.total,g.total);
  assert.equal(g.cpc,17.23);assert.equal(g.cpo,41.85);assert.equal(g.otherAds,0);
  assert.deepEqual(g.campaigns,[{id:'',spend:17.23}]);assert.equal(g.items[sku1].ads,21);
  assert.equal(allocateOzzComparison(g,summary(),legacy),g);
  const notShared=structuredClone(f);delete notShared.sharedAdsByType;
  assert.equal(allocateOzzComparison(notShared,summary(),legacy),notShared);
  const notSharedMonth=structuredClone(a);delete notSharedMonth.data.adsOtherByType;
  assert.equal(allocateOzzAccruals(notSharedMonth,summary(),legacy),notSharedMonth);
});
test('отсутствие дневной строки без заказов не мешает сверке сумм, но отмечается неполное покрытие',()=>{
  const pr={rows:products.rows.slice(0,1)};
  const v=periodOzz(cache(orders,pr),p);
  assert.equal(v.verified,true);assert.equal(v.daily.daysReturned,1);assert.equal(v.daily.daysRequested,5);
  assert.equal(v.total,41.85);
});

test('CPC: точная сверка смешанных расходов, общий итог не изменяется',()=>{
  const cpc=[{type:'NON_ITEM',operation_type_name:'Оплата за клик',amount:-34.51,items:[]}];
  const campaigns=[...legacy,{tool:'Оплата за клик',paymentType:'CPC',sku:Number(sku1),spend:20.12},{tool:'Оплата за клик',paymentType:'PAYMENT_TYPE_CPC',sku:Number(sku2),spend:14.39}];
  const ads={source:'api',period:p,campaigns}, monthly={source:'api',period:p,data:{campaigns:campaigns.map(c=>({...c,paymentType:c.paymentType||'CPO'}))}};
  const f=comparisonFinance([...ops,...cpc],p),g=allocateVerifiedComparison(f,summary(),ads);
  assert.equal(g.cpcAllocated,34.51);assert.equal(g.ozzAllocated,41.85);
  assert.equal(g.spend,f.spend);assert.equal(g.total,f.total);assert.deepEqual(g.campaigns,[]);
  assert.equal(g.items[sku1].ads,41.12);assert.equal(g.items[sku1].total,958.88);
  assert.equal(allocateVerifiedComparison(g,summary(),ads),g);
  const a=accrualsDataset([...ops,...cpc],p),b=allocateVerifiedAccruals(a,summary(),monthly);
  assert.equal(b.data.cpcAllocated,34.51);assert.equal(b.data.ozzAllocated,41.85);assert.equal(b.data.adsOther,0);
  assert.equal(b.data.items[sku2].fees.ads,27.99);assert.equal(allocateVerifiedAccruals(b,summary(),monthly),b);
  const before=comparisonFinance([...ops.slice(1),...cpc],p);
  assert.equal(allocateCpcComparison(before,{...ads,campaigns:campaigns.slice(1)}).cpcAllocated,34.51);
});
test('CPC: не распределять при несовпадении периодов, сумм, SKU или типа оплаты',()=>{
  const cpc=[{type:'NON_ITEM',operation_type_name:'Оплата за клик',amount:-34.51,items:[]}];
  const f=comparisonFinance([...ops.slice(1),...cpc],p);
  const campaigns=[{tool:'Оплата за клик',paymentType:'CPC',sku:Number(sku1),spend:34.51}];
  const ads={source:'api',period:p,campaigns};
  for(const row of [{sku:0},{spend:34.5},{paymentType:'OTHER'},{spend:-34.51}])assert.equal(allocateCpcComparison(f,{...ads,campaigns:[{...campaigns[0],...row}]}),f);
  assert.equal(allocateCpcComparison(f,{...ads,period:{...p,to:p.from}}),f);
  const a=accrualsDataset([...ops.slice(1),...cpc],p);
  assert.equal(allocateCpcAccruals(a,{...ads,data:{campaigns:[{...campaigns[0],paymentType:''}]}}),a);
  const assigned=comparisonFinance([...ops.slice(1),...cpc,{type:'ITEM',operation_type_name:'Оплата за клик',amount:-2,items:[{sku:sku1}]}],p);
  assert.equal(allocateCpcComparison(assigned,ads),assigned);
});

test('ОЗЗ: общая сумма распределяемых SKU должна совпадать до копейки',()=>{
  const a=accrualsDataset(ops,p), f=comparisonFinance(ops,p);
  for(const bad of [{...summary(),items:{}},{...summary(),items:{...summary().items,[sku1]:{spend:21.01}}},{...summary(),items:{...summary().items,[sku1]:{spend:-21}}}]){
    assert.equal(allocateOzzAccruals(a,bad,legacy),a);
    assert.equal(allocateOzzComparison(f,bad,legacy),f);
  }
});
test('ОЗЗ: для общего ярлыка Продвижение товара статистика другого периода не подтверждает начисления',()=>{
  const a=accrualsDataset(ops,p), f=comparisonFinance(ops,p);
  const ads={source:'api',period:{...p,to:p.from},campaigns:legacy};
  assert.equal(allocateVerifiedComparison(f,summary(),ads),f);
  assert.equal(allocateVerifiedAccruals(a,summary(),{...ads,data:{campaigns:legacy}}),a);
  assert.equal(allocateVerifiedComparison(f,summary(),{...ads,period:p,source:'manual'}),f);
});
