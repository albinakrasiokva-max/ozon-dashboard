// Read-only diagnostic for the Ozon Performance API: all-products CPO reports.
// No campaign/price/settings requests; no database writes; no raw orders or credentials in stdout.
// Run on Railway with its existing OZON_PERF_CLIENT_ID / OZON_PERF_CLIENT_SECRET.
import { pathToFileURL } from 'node:url';
const BASE = 'https://api-performance.ozon.ru';
const sleepDefault = ms => new Promise(resolve => setTimeout(resolve, ms));
function validDay(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
}
export function bounds(from, to) {
  if (!validDay(from) || !validDay(to) || from > to || (Date.parse(to) - Date.parse(from)) / 86400000 > 30) throw Error('Specify a valid period of 1–31 days (YYYY-MM-DD).');
  return new URLSearchParams({'timeBounds.from': `${from}T00:00:00+03:00`, 'timeBounds.to': `${to}T23:59:59+03:00`});
}
function reportUrl(link, uuid) {
  const u = new URL(link || `/api/client/statistics/report?UUID=${encodeURIComponent(uuid)}`, BASE);
  if (u.origin !== BASE || u.username || u.password || u.pathname !== '/api/client/statistics/report') throw Error('Unexpected report download URL; stopped.');
  return u;
}
// Report formats are not yet verified on the seller account. List only field names and counts.
// Never output row contents (the orders report can include order numbers).
export function describeJson(json) {
  const fields = o => o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o).slice(0, 60).map(k => /^\d+$/.test(k) ? '<numeric key>' : k.slice(0, 100)) : [];
  const arrays = [];
  if (Array.isArray(json)) arrays.push({path:'$',count:json.length,fields:fields(json.find(x=>x&&typeof x==='object'))});
  else for (const [k,v] of Object.entries(json || {})) {
    if (Array.isArray(v)) arrays.push({path:k,count:v.length,fields:fields(v.find(x=>x&&typeof x==='object'))});
    else if (v && typeof v==='object') for (const [j,w] of Object.entries(v)) if (Array.isArray(w)) arrays.push({path:`${k}.${j}`,count:w.length,fields:fields(w.find(x=>x&&typeof x==='object'))});
  }
  return {root:Array.isArray(json)?'array':typeof json, fields:fields(json), arrays:arrays.slice(0,20)};
}
export async function probe({from,to,clientId,clientSecret,fetchImpl=fetch,sleep=sleepDefault,maxPolls=12}) {
  const query=bounds(from,to);
  if (!clientId || !clientSecret) throw Error('Missing Performance API environment variables.');
  async function request(url, init={}) {
    const u = new URL(url, BASE);
    if (u.origin !== BASE) throw Error('Unexpected API origin.');
    const r=await fetchImpl(u, {...init,redirect:'error',signal:AbortSignal.timeout(25000)});
    if (!r.ok) throw Error(`HTTP ${r.status} (${u.pathname})`);
    try {return await r.json();} catch {throw Error(`Non-JSON response (${u.pathname})`);}
  }
  const login=await request('/api/client/token',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({client_id:clientId,client_secret:clientSecret,grant_type:'client_credentials'})});
  if (typeof login?.access_token !== 'string' || !login.access_token) throw Error('No Performance API token returned.');
  const headers={Authorization:`Bearer ${login.access_token}`};
  const result=[];
  for (const kind of ['orders','products']) {
    try {
      const submitted=await request(`/api/client/statistics/all_sku_promo/${kind}/generate/json?${query}`,{headers});
      const uuid=submitted?.UUID;
      if (typeof uuid !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(uuid)) throw Error('Report UUID missing or invalid.');
      let ready=null;
      for(let attempt=0;attempt<maxPolls;attempt++) {
        if(attempt) await sleep(5000);
        const status=await request(`/api/client/statistics/${encodeURIComponent(uuid)}`,{headers});
        if(status?.state==='OK'){ready=status;break;}
        if(!['NOT_STARTED','IN_PROGRESS'].includes(status?.state)) throw Error('Report did not complete successfully.');
      }
      if(!ready) {result.push({kind,ok:false,error:'Report still pending after bounded polling.'});continue;}
      const json=await request(reportUrl(ready.link,uuid),{headers});
      result.push({kind,ok:true,...describeJson(json)});
    } catch(e) {result.push({kind,ok:false,error:e instanceof Error && /^(HTTP \d+ \(|Non-JSON response \(|Unexpected report download URL|Report UUID missing|Report did not complete)/.test(e.message)?e.message:'Report request failed.'});}
  }
  return {period:{from,to,timezone:'Europe/Moscow'},reports:result};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try {
    const result=await probe({from:process.argv[2],to:process.argv[3],clientId:process.env.OZON_PERF_CLIENT_ID,clientSecret:process.env.OZON_PERF_CLIENT_SECRET});
    console.log(JSON.stringify(result,null,2));
    if(result.reports.some(r=>!r.ok)) process.exitCode=1;
  }catch(e){console.error(/^(Specify a valid period|Missing Performance|HTTP \d+ \(|Non-JSON response \(|No Performance API token)/.test(e?.message)?e.message:'Diagnostic request failed.');process.exitCode=1;}
}
