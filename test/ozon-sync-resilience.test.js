import test from 'node:test';
import assert from 'node:assert/strict';
import { sync } from '../lib/connectors/ozon.js';
import { getDb, isoDay } from '../lib/db.js';
import { planWindows } from '../lib/ozonReports.js';
import { buildOzonMonitor } from '../lib/ozonMonitor.js';

const env = { NO_SLEEP:'1', OZON_CLIENT_ID:'test', OZON_API_KEY:'test', OZON_FROM:isoDay(new Date(new Date().getFullYear(),new Date().getMonth()-1,1)).slice(0,7) };
Object.assign(process.env,env);
const yesterday=planWindows()[0].to;
const prevStock={type:'stock',snapshotDate:'2020-01-01',loadedAt:'2020-01-01T00:00:00Z',data:{items:{1:{sku:1,available:99,avgDaily:2}}}};
const prior={days:{[yesterday]:{ordered:99,revenue:999}},sales:[{qty:99}],stocks:[{article:'old',qty:99}],reports:[prevStock]};
const ok=x=>Response.json(x);
const deny=()=>Response.json({message:'test permission'},{status:403});
const op={operation_date:yesterday,operation_type_name:'Доставка покупателю',amount:80,accruals_for_sale:100,sale_commission:-20,items:[{sku:1,name:'Test'}],services:[]};

async function run(analyticsMode,stockMode='fallback',financialMode='ok',forecastBuyouts='ok',state={}){
  const db=getDb();db.state=state;db.raw={ozon:structuredClone(prior)};db.store={ozonConfig:{tax:6,costs:{1:10}}};
  const old=globalThis.fetch, calls=[];
  globalThis.fetch=async (url,opts)=>{
    const path=new URL(url).pathname,b=JSON.parse(opts.body);calls.push({path,b});
    switch(path){
      case '/v2/analytics/stock_on_warehouses': return stockMode==='warehouse'?ok({result:{rows:[{sku:1,item_code:'test',free_to_sell_amount:8,reserved_amount:2,promised_amount:4}]}}):deny();
      case '/v4/product/info/stocks':return stockMode==='denied'?deny():ok({items:[{offer_id:'test',stocks:[{sku:1,present:10,reserved:2}]}]});
      case '/v1/analytics/data': {
        if(analyticsMode==='denied')return deny();
        if(analyticsMode==='paid'&&b.metrics.length>2)return Response.json({message:'subscription required'},{status:402});
        if(analyticsMode!=='extended'&&b.metrics.length>2)return deny();
        return ok({result:{data:[{dimensions:[{id:1,name:'Test'},{id:yesterday}],metrics:b.metrics.length>2?[100,1,12,1]:[100,1]}]}});
      }
      case '/v3/finance/transaction/list':return ['denied','fallback','malformed'].includes(financialMode)?deny():ok({result:{operations:yesterday>=b.filter.date.from.slice(0,10)&&yesterday<=b.filter.date.to.slice(0,10)?[op]:[],page_count:1}});
      case '/v1/finance/accrual/types':return ok({accrual_types:[]});
      case '/v1/finance/accrual/by-day':return financialMode==='denied'?deny():financialMode==='malformed'?ok({unexpected:true}):ok({accruals:[]});
      case '/v1/finance/products/buyout':
        if(forecastBuyouts==='malformed-all'||(forecastBuyouts==='malformed'&&b.date_to===yesterday))return ok({unexpected:true});
        if(forecastBuyouts==='malformed-row')return ok({products:[{sku:1,qty:1}]});
        if(forecastBuyouts==='populated')return ok({products:[{sku:1,quantity:2,amount:'123,45'}]});
        return ok({products:[]});
      case '/v3/finance/transaction/totals':return ok({result:{accruals_for_sale:100,sale_commission:-20}});
      default:throw Error('Unexpected request: '+path);
    }
  };
  try {const raw=await sync();db.raw.ozon=raw;db.status={ozon:{ok:true,lastOkAt:new Date().toISOString()}};return {raw,calls,monitor:buildOzonMonitor(db,['ozon'])};}
  finally {globalThis.fetch=old;}
}

test('403 in both analytics queries: finance and fallback stocks still refresh; orders are unknown',async()=>{
  const {raw,calls,monitor}=await run('denied');
  assert.match(raw.analyticsError,/403/);
  assert.equal(raw.reportsError,null);assert.equal(raw.stockError,null);
  assert.equal(raw.days[yesterday].ordered,99); // historical data preserved, not fresh
  assert.ok(calls.some(c=>c.path==='/v3/finance/transaction/list'));
  assert.equal(raw.comparison.find(w=>w.key==='d7').finance.net,100);
  assert.equal(raw.comparison.find(w=>w.key==='d7').funnel,null);
  const stock=raw.reports.find(r=>r.type==='stock');
  assert.equal(stock.data.items[1].available,8);assert.equal(stock.data.items[1].inbound,null);assert.equal(stock.data.items[1].avgDaily,null);
  assert.equal(stock.data.hasVelocity,false);
  assert.equal(monitor.sources[0].state,'partial');assert.equal(monitor.orders,null);
  assert.equal(monitor.current.income,100);assert.equal(monitor.stockAvailable,1);assert.equal(monitor.low,null);
  assert.deepEqual(monitor.capabilities,{finance:'available',orders:'unavailable',funnel:'unavailable',stock:'limited',advertising:'unknown'});
});

test('403 extended analytics only: retry base metrics, restore orders and velocity',async()=>{
  const {raw,monitor,calls}=await run('basic');
  assert.equal(raw.analyticsError,null);assert.equal(raw.days[yesterday].ordered,1);
  assert.equal(raw.days[yesterday].views,null);assert.equal(monitor.orders,1);
  assert.equal(raw.comparison.find(w=>w.key==='d7').funnel.total.orders,1);
  assert.equal(raw.reports.find(r=>r.type==='stock').data.hasVelocity,true);
  assert.deepEqual(calls.filter(c=>c.path==='/v1/analytics/data').map(c=>c.b.metrics.length),[4,2]);
});

test('both stock endpoints denied: preserve historical stock with original date; finance and orders refresh',async()=>{
  const {raw,monitor}=await run('basic','denied');
  assert.match(raw.stockError,/403/);assert.equal(raw.reports.find(r=>r.type==='stock').snapshotDate,'2020-01-01');
  assert.equal(monitor.stockAvailable,null);assert.equal(monitor.orders,1);assert.equal(monitor.current.income,100);
});

test('finance denied: do not expose stale finance as fresh even if other data refresh',async()=>{
  const {raw,monitor}=await run('basic','fallback','denied');
  assert.match(raw.reportsError,/403/);assert.equal(monitor.current,null);assert.equal(monitor.orders,1);
});

test('402 paid metric: basic analytics and warehouse stock are still available',async()=>{
  const {raw,monitor,calls}=await run('paid','warehouse');
  assert.deepEqual(raw.access,{analytics:'basic',stock:'warehouse',finance:'available'});
  assert.equal(monitor.capabilities.orders,'available');
  assert.equal(monitor.capabilities.funnel,'limited');
  assert.equal(monitor.capabilities.stock,'available');
  assert.equal(monitor.orders,1);
  assert.equal(calls.filter(c=>c.path==='/v1/analytics/data').length,2);
});
test('403 old finance method: daily accruals succeed without blocking analytics',async()=>{
  const {raw,monitor,calls}=await run('extended','warehouse','fallback');
  assert.ok(calls.some(c=>c.path==='/v1/finance/accrual/by-day'));
  assert.deepEqual(raw.access,{analytics:'extended',stock:'warehouse',finance:'available'});
  assert.equal(monitor.current.income,0);assert.equal(monitor.capabilities.finance,'available');
  assert.equal(monitor.capabilities.funnel,'available');
});
test('malformed daily accrual response is not a successful zero-income report',async()=>{
  const {raw,monitor}=await run('basic','fallback','malformed');
  assert.match(raw.reportsError,/некорректный ответ/);
  assert.equal(monitor.capabilities.finance,'unavailable');assert.equal(monitor.current,null);
});

test('синхронизация отдаёт отдельный точный прогнозный срез и запрашивает выкупы по его датам',async()=>{
  const {raw,calls}=await run('extended','warehouse');
  const today=new Date(Date.now()+10800000).toISOString().slice(0,10);
  const from=today.slice(0,7)+'-01';
  if(yesterday<from){assert.equal(raw.forecast.dataset,null);return;}
  assert.deepEqual(raw.forecast.dataset.period,{from,to:yesterday});
  assert.ok(calls.some(c=>c.path==='/v1/finance/products/buyout'&&c.b.date_from===from&&c.b.date_to===yesterday));
  assert.ok(raw.reports.every(r=>!r.id?.startsWith('api-forecast')));
});

test('неизвестный формат выкупов не считается нулём в прогнозе',async()=>{
  const {raw}=await run('extended','warehouse','ok','malformed');
  assert.equal(raw.forecast.dataset,null);
  assert.ok(raw.reports.some(d=>d.type==='accruals'));
});

test('некорректные месячные выкупы не стирают сохранённые суммы и время успешной загрузки',async()=>{
  await run('extended','warehouse','ok','populated');
  const state=structuredClone(getDb().state);
  for(const c of Object.values(state.ozonMonths))c.buyoutsAt=1;
  for(const mode of ['malformed-all','malformed-row']){
    const {raw}=await run('extended','warehouse','ok',mode,structuredClone(state));
    const current=getDb().state.ozonMonths;
    for(const [month,c] of Object.entries(current)){
      assert.deepEqual(c.buyouts,[{sku:1,qty:2,amount:123.45}]);
      assert.equal(c.buyoutsAt,1);
      assert.equal(raw.reports.find(r=>r.id==='api-accruals-'+month).data.items[1].buyout,123.45);
    }
  }
  const {raw}=await run('extended','warehouse','ok','ok',structuredClone(state));
  for(const r of raw.reports.filter(r=>r.type==='accruals'))assert.deepEqual(r.data.buyouts,[], 'валидный пустой отчёт обновляется');
});

test('Performance: неполный ответ дневной статистики не является нулевым отчётом; при сбое месяца сохраняем отчёты',async()=>{
  const {sync:syncPerf}=await import('../lib/connectors/ozonPerf.js');
  const db=getDb(), old=globalThis.fetch;
  const previous={reports:[{type:'ads',period:{from:'2026-12-01',to:'2026-12-20'},data:{campaigns:[{spend:125}]}}],windows:[{key:'d7',ads:null}],comparison:[],ozz:{}};
  db.raw.ozonPerf=structuredClone(previous);
  let count=0,failFirst=true;
  globalThis.fetch=async url=>{
    const p=new URL(url).pathname;
    if(p==='/api/client/token')return ok({access_token:'test'});
    if(p==='/api/client/campaign')return ok({list:[]});
    if(p==='/api/client/statistics/daily/json'){
      count++;
      return count===1&&!failFirst?ok({rows:[]}):ok({unexpected:true});
    }
    return deny();
  };
  try{
    await assert.rejects(syncPerf(),/неполный ответ/);
    failFirst=false; count=0;
    const raw=await syncPerf();
    assert.match(raw.reportsError,/неполный ответ/);
    assert.deepEqual(raw.reports,previous.reports);
    assert.deepEqual(raw.windows,previous.windows);
    assert.deepEqual(raw.campaigns,[]);
  }finally{globalThis.fetch=old;}
});
