import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOzonMonitor, recordOzonMonitor } from '../lib/ozonMonitor.js';
const now=new Date('2027-01-08T07:00:00Z'),at=now.toISOString(),today='2027-01-08';
const d7={key:'d7',from:'2027-01-01',to:'2027-01-07'},p7={key:'p7',from:'2026-12-25',to:'2026-12-31'};
const fixture=()=>{
  const w=(period,net,sold,spend,total)=>({...period,at,finance:{period,net,total,sold,returned:0,spend,items:{1:{sku:1,sold,returned:0}}}});
  return {lastSync:at,state:{},store:{ozonConfig:{tax:6,costs:{1:10},goals:{drr:8},stockCrit:7}},status:{ozon:{ok:true,lastOkAt:at},ozonPerf:{ok:true,lastOkAt:at}},
    raw:{ozon:{days:{'2027-01-07':{ordered:0,revenue:0}},comparison:[w(d7,1000,20,200,700),w(p7,1200,30,100,800)],reports:[{type:'stock',snapshotDate:today,loadedAt:at,data:{items:{1:{sku:1,available:4,avgDaily:2,name:'Test'}}}}]},ozonPerf:{}}};
};
test('fresh periods, actual zero, finance and alerts',()=>{
 const r=buildOzonMonitor(fixture(),['ozon','ozonPerf'],now);
 assert.equal(r.orders,0);assert.equal(r.current.profit,440);assert.equal(r.current.drr,20);assert.equal(r.delta.ads,100);assert.equal(r.low[0].days,2);assert.equal(r.sources[0].state,'ok');assert.equal(r.losses,null);
 assert.ok(r.notices.some(n=>n.text.includes('20%')));
});
test('failed or stale Seller API blocks stale data, disabled source noted',()=>{
 const db=fixture();db.status.ozon.ok=false;
 let r=buildOzonMonitor(db,['ozon'],now);assert.equal(r.current,null);assert.equal(r.orders,null);assert.equal(r.low,null);assert.equal(r.sources[1].state,'off');
 db.status.ozon.ok=true;db.status.ozon.lastOkAt='2027-01-05T00:00:00Z';
 r=buildOzonMonitor(db,['ozon'],now);assert.equal(r.sources[0].state,'stale');assert.equal(r.current,null);
});
test('partial finance, missing costs and wrong dates never turn into zero profit',()=>{
 const db=fixture();db.raw.ozon.reportsError='403';
 let r=buildOzonMonitor(db,['ozon'],now);assert.equal(r.current,null);assert.equal(r.orders,0);assert.equal(r.sources[0].state,'partial');
 delete db.raw.ozon.reportsError;db.store.ozonConfig.costs={};r=buildOzonMonitor(db,['ozon'],now);assert.equal(r.current.profit,null);
 db.raw.ozon.comparison[0].finance.period={...d7,to:'2027-01-06'};r=buildOzonMonitor(db,['ozon'],now);assert.equal(r.current,null);
});
test('daily snapshots deduplicate by day and update on new sync; no retroactive history',()=>{
 const db=fixture();
 assert.equal(recordOzonMonitor(db,['ozon'],new Date('2027-01-08T05:00:00Z')),false);
 assert.equal(recordOzonMonitor(db,['ozon'],now),true);
 assert.equal(recordOzonMonitor(db,['ozon'],now),false);assert.equal(db.state.ozonMonitorV1.length,1);
 db.lastSync='2027-01-08T08:00:00Z';
 assert.equal(recordOzonMonitor(db,['ozon'],new Date(db.lastSync)),true);
 assert.equal(db.state.ozonMonitorV1.length,1);
 assert.equal(recordOzonMonitor(db,['ozon'],new Date('2027-01-09T07:00:00Z')),true);
 assert.equal(db.state.ozonMonitorV1.length,2);
});

test('unknown available quantity is not a zero stock or an all-clear',()=>{
  const db=fixture();db.raw.ozon.reports[0].data.items[1].available=null;
  const r=buildOzonMonitor(db,['ozon'],now);assert.equal(r.low,null);assert.ok(r.notices.some(n=>n.text.includes('срок остатка неизвестен')));
});

test('access status from stale or old snapshots is unknown, independent of subscription date',()=>{
  const db=fixture();
  db.raw.ozon.access={analytics:'basic',stock:'product',finance:'available'};
  let r=buildOzonMonitor(db,['ozon','ozonPerf'],now);
  assert.equal(r.capabilities.funnel,'limited');assert.equal(r.capabilities.stock,'limited');
  assert.equal(r.capabilities.advertising,'available');
  db.status.ozon.lastOkAt='2027-01-05T00:00:00Z';
  r=buildOzonMonitor(db,['ozon','ozonPerf'],now);
  assert.equal(r.capabilities.funnel,'unknown');assert.equal(r.capabilities.finance,'unknown');
});
