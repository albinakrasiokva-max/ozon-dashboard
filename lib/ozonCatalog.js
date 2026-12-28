// Read-only product metadata, keyed ONLY by confirmed Ozon SKU.
const key = v => /^\d{1,15}$/.test(String(v)) && Number(v)>0 ? String(v) : null;
const clean = x => typeof x==='string' ? x.trim() : '';
const addRows = (set,rows) => { for(const r of Object.values(rows||{})){const id=key(r?.sku);if(id)set.add(id);} };
export function collectCatalogSkus({stockRows=[],sales=[],reports=[],windows=[],comparison=[],perfReports=[],previous={}}={}) {
  const set=new Set();
  const ds=d=>{addRows(set,d?.data?.items);addRows(set,d?.data?.campaigns);};
  const win=w=>{ds(w?.accruals);ds(w?.ads);};
  const cmp=w=>{addRows(set,w?.finance?.items);addRows(set,w?.funnel?.items);};
  addRows(set,stockRows);addRows(set,sales);
  for(const d of [...reports,...perfReports,...(previous.reports||[])])ds(d);
  for(const w of [...windows,...(previous.windows||[])])win(w);
  for(const w of [...comparison,...(previous.comparison||[])])cmp(w);
  return [...set].sort();
}
export async function refreshCatalog(previous={},skus=[],post,now=new Date()) {
  const ids=[...new Set(skus.map(key).filter(Boolean))].sort();
  const items={...previous.items};
  const last=Date.parse(previous.attemptAt);
  const attempted=new Set(previous.requested||[]);
  const due=!Number.isFinite(last)||now.getTime()-last >= (previous.error?3600000:86400000)||ids.some(id=>!attempted.has(id));
  const status=(state)=>({...state,items,known:ids.filter(id=>clean(items[id]?.name)).length,total:ids.length});
  if(!ids.length || !due)return status(previous);
  let error=null;
  for(let i=0;i<ids.length;i+=1000){
    const batch=ids.slice(i,i+1000), allowed=new Set(batch);
    try{
      const res=await post('/v3/product/info/list',{sku:batch});
      if(!Array.isArray(res?.items))throw new Error('Некорректный ответ каталога');
      const seen=new Map(), ambiguous=new Set();
      for(const row of res.items){
        const id=key(row?.sku);
        if(!id||!allowed.has(id))continue;
        const name=clean(row.name),article=clean(row.offer_id);
        if(!name||name===id||name==='SKU '+id)continue;
        const old=seen.get(id);
        if(old&&(old.name!==name||old.article!==article))ambiguous.add(id);
        else seen.set(id,{name,article});
      }
      for(const [id,row] of seen)if(!ambiguous.has(id))items[id]={...row,article:row.article||items[id]?.article||'',at:now.toISOString()};
    }catch(e){error='Справочник товаров временно недоступен; сохранены прежние названия.';break;}
  }
  return status({requested:ids,attemptAt:now.toISOString(),lastOkAt:error?previous.lastOkAt||null:now.toISOString(),error});
}
export function catalogRow(row,items={}) {
  const match=items[key(row?.sku)];
  if(!clean(match?.name))return row;
  // Оставляем исходный article в отчёте: он может участвовать в сопоставлении себестоимости.
  return {...row,name:match.name};
}
// Only identity fields change; numeric data, SKU, dates, source markers untouched.
export function catalogDataset(ds,items) {
  if(!ds?.data)return ds;
  // Campaign names label advertising campaigns, not necessarily product cards.
  if(!ds.data.items||Array.isArray(ds.data.items))return ds;
  return {...ds,data:{...ds.data,items:Object.fromEntries(Object.entries(ds.data.items).map(([k,row])=>[k,catalogRow(row,items)]))}};
}
export function catalogWindow(w,items) {
  return {...w,accruals:catalogDataset(w.accruals,items),ads:catalogDataset(w.ads,items)};
}
export function catalogComparison(w,items) {
  const part=x=>x?.items?{...x,items:Object.fromEntries(Object.entries(x.items).map(([k,row])=>[k,catalogRow(row,items)]))}:x;
  return {...w,finance:part(w.finance),funnel:part(w.funnel)};
}
