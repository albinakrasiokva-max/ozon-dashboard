import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectCatalogSkus, refreshCatalog, catalogDataset, catalogWindow, catalogComparison } from '../lib/ozonCatalog.js';
const t=new Date('2026-12-29T00:00:00Z');
const ds=(sku,name='')=>({type:'accruals',source:'api',period:{from:'2026-12-01',to:'2026-12-29'},data:{items:{[sku]:{sku,name,article:'',sold:{soldQty:2,soldAmt:100},fees:{ads:5}}},unassigned:{ads:17}}});
test('finds exact identifiers in old and new reports, stock and advertising; skips shared ads',()=>{
 const ids=collectCatalogSkus({stockRows:[{sku:1},{sku:0}],sales:[{sku:'2'}],reports:[ds(3)],windows:[{accruals:ds(4)}],comparison:[{finance:{items:{5:{sku:5}}}}],perfReports:[{data:{campaigns:[{sku:6},{sku:0}]}}],previous:{reports:[ds(7)]}});
 assert.deepEqual(ids,['1','2','3','4','5','6','7']);
});
test('matches only requested SKU, never product id or article; refuses conflicting duplicate',async()=>{
 const c=await refreshCatalog({},[1,2,3],async(p,b)=>{
 assert.equal(p,'/v3/product/info/list');assert.deepEqual(b,{sku:['1','2','3']});
 return {items:[{sku:1,name:'Товар 1',offer_id:'art'},{id:2,name:'wrong',offer_id:'2'},{sku:9,name:'unexpected'},{sku:3,name:'A'},{sku:3,name:'B'}]};
 },t);
 assert.equal(c.known,1);assert.equal(c.total,3);assert.equal(c.items[1].article,'art');assert.equal(c.items[2],undefined);assert.equal(c.items[3],undefined);assert.equal(c.items[9],undefined);
});
test('keeps former names on failed or empty responses and does not invent missing values',async()=>{
 const prev=await refreshCatalog({},[1],async()=>({items:[{sku:1,name:'Товар',offer_id:'A'}]}),t);
 const later=new Date(+t+86400001);
 const failed=await refreshCatalog(prev,[1,2],async()=>{throw Error('403')},later);
 assert.equal(failed.items[1].name,'Товар');assert.equal(failed.known,1);assert.equal(failed.total,2);assert.equal(failed.lastOkAt,prev.lastOkAt);assert.ok(failed.error);
 const empty=await refreshCatalog(prev,[1,2],async()=>({items:[]}),later);
 assert.equal(empty.items[1].name,'Товар');assert.equal(empty.items[2],undefined);
});
test('daily cache avoids repeated requests, new SKU triggers update',async()=>{
 let calls=0;const post=async()=>{calls++;return {items:[{sku:1,name:'One'}]}};
 const a=await refreshCatalog({},[1],post,t);
 await refreshCatalog(a,[1],post,new Date(+t+1000));assert.equal(calls,1);
 await refreshCatalog(a,[1,2],post,new Date(+t+1000));assert.equal(calls,2);
});
test('batches no more than 1000 SKU per request',async()=>{
 const sizes=[];
 await refreshCatalog({},Array.from({length:1001},(_,i)=>i+1),async(_,b)=>{sizes.push(b.sku.length);return {items:[]}},t);
 assert.deepEqual(sizes,[1000,1]);
});
test('enrich metadata without changing money, quantity, original article, period or original objects',()=>{
 const source=ds(1), map={1:{name:'Название',article:'new'}};
 const result=catalogDataset(source,map);
 assert.equal(result.data.items[1].name,'Название');
 assert.equal(result.data.items[1].article,'');
 assert.equal(source.data.items[1].name,'');
 const restored=structuredClone(result);restored.data.items[1].name='';
 assert.deepEqual(restored,source);
 const window=catalogWindow({accruals:source,ads:null},map);assert.equal(window.accruals.data.items[1].name,'Название');
 const comparison=catalogComparison({finance:{items:{1:{sku:1,name:'',net:500}}}},map);
 assert.equal(comparison.finance.items[1].name,'Название');assert.equal(comparison.finance.items[1].net,500);
 const ad={data:{campaigns:[{sku:1,name:'Кампания',spend:100}]}};
 assert.deepEqual(catalogDataset(ad,map),ad);
});
