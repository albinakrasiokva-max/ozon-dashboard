// Off-site, opt-in, outbound only. No Ozon requests, no public download route.
import fs from 'node:fs';
import path from 'node:path';
import {createCipheriv,createDecipheriv,createHmac,createHash,randomBytes,randomUUID} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {dataDir,backupDb,readDailyBackup} from './db.js';

const MAX=8*1024*1024, MAGIC=Buffer.from('OZONDB1\n');
const sha=b=>createHash('sha256').update(b).digest('hex');
const validDate=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;
const day=n=>new Date(n.getTime()+3*3600000).toISOString().slice(0,10);
const hmac=(key,msg)=>createHmac('sha256',key).update(msg).digest('hex');
const validKey=k=>typeof k==='string'&&/^[0-9a-f]{64}$/i.test(k);
const keyBytes=k=>{if(!validKey(k))throw new Error('invalid key');return Buffer.from(k,'hex');};
export const signingKey=k=>hmac(keyBytes(k),'ozon-drive-upload-signing-v1');
const encryptionKey=k=>Buffer.from(hmac(keyBytes(k),'ozon-drive-archive-encryption-v1'),'hex');
const header=d=>Buffer.concat([MAGIC,Buffer.from(d+'\n')]);
function validateDb(buffer){
 const x=JSON.parse(buffer.toString('utf8'));
 const obj=o=>o&&typeof o==='object'&&!Array.isArray(o);
 if(!obj(x)||!obj(x.raw)||['status','store','state'].some(k=>k in x&&!obj(x[k])))throw new Error('invalid db');
 return buffer;
}
export function encryptBackup(buffer,date,key){
 if(!validDate(date))throw new Error('invalid date');
 if(buffer.length>128*1024*1024)throw new Error('database too large');
 const compressed=gzipSync(validateDb(buffer));
 if(compressed.length>MAX)throw new Error('archive too large');
 const iv=randomBytes(12),h=header(date),cipher=createCipheriv('aes-256-gcm',encryptionKey(key),iv);
 cipher.setAAD(h);
 const encrypted=Buffer.concat([cipher.update(compressed),cipher.final()]);
 return Buffer.concat([h,iv,cipher.getAuthTag(),encrypted]);
}
export function decryptBackup(blob,key){
 if(!Buffer.isBuffer(blob)||blob.length<48||blob.length>MAX+128||!blob.subarray(0,MAGIC.length).equals(MAGIC))throw new Error('invalid archive');
 const date=blob.subarray(MAGIC.length,MAGIC.length+10).toString('ascii');
 if(!validDate(date)||!blob.subarray(0,header(date).length).equals(header(date)))throw new Error('invalid date');
 const i=header(date).length,decipher=createDecipheriv('aes-256-gcm',encryptionKey(key),blob.subarray(i,i+12));
 decipher.setAAD(header(date));decipher.setAuthTag(blob.subarray(i+12,i+28));
 const compressed=Buffer.concat([decipher.update(blob.subarray(i+28)),decipher.final()]);
 return {date,buffer:validateDb(gunzipSync(compressed,{maxOutputLength:128*1024*1024}))};
}
function config(env){
 const key=env.OZON_DRIVE_BACKUP_KEY||'',url=env.OZON_DRIVE_BACKUP_URL||'';
 if(!key&&!url)return {state:'disabled'};
 if(!validKey(key)||!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url))return {state:'incomplete'};
 return {state:'ready',key,url,id:sha(url+'\n'+key)};
}
const stateFile=()=>path.join(dataDir(),'drive-backup-status.json');
const pendingFile=()=>path.join(dataDir(),'drive-backup-pending.enc');
function atomic(target,bytes){
 fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
 const tmp=target+'.'+randomUUID()+'.tmp';
 try{fs.writeFileSync(tmp,bytes,{flag:'wx',mode:0o600});fs.renameSync(tmp,target);}catch(e){try{fs.unlinkSync(tmp);}catch{}throw e;}
}
function stored(c){
 try{const r=JSON.parse(fs.readFileSync(stateFile(),'utf8'));return r.config===c.id?r:{};}catch{return {};}
}
function save(c,r){atomic(stateFile(),Buffer.from(JSON.stringify({...r,config:c.id})));}
let running=false, lastAttempt=0, lastConfig=null;
export function driveBackupStatus(env=process.env,now=new Date()){
 const c=config(env);
 if(c.state!=='ready')return {state:c.state,latest:null,at:null,today:false};
 const r=stored(c),latest=validDate(r.latest)?r.latest:null;
 return {state:running?'running':r.error?'error':latest?'verified':'waiting',latest,at:latest&&Number.isFinite(Date.parse(r.at))?r.at:null,today:latest===day(now)};
}
export function signedRequest(blob,date,key,now=new Date()){
 const name='ozon-db-'+date+'.json.gz.enc',hash=sha(blob),ts=String(now.getTime());
 return {name,hash,ts,data:blob.toString('base64'),signature:hmac(signingKey(key),[name,hash,ts].join('\n'))};
}
async function send(c,body,fetcher){
 const signal=AbortSignal.timeout(60000);
 let r=await fetcher(c.url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),redirect:'manual',signal});
 // ContentService serves its result using a Google-owned redirect. Never forward the POST.
 if([302,303].includes(r.status)){
   const dest=new URL(r.headers.get('location')||'',c.url);
   if(dest.origin!=='https://script.googleusercontent.com'||dest.username||dest.password)throw new Error('unexpected redirect');
   r=await fetcher(dest.href,{method:'GET',redirect:'error',signal});
 }
 if(!r.ok)throw new Error('upload HTTP error');
 const answer=await r.json();
 if(answer?.ok!==true||answer.name!==body.name||answer.sha256!==body.hash)throw new Error('remote verification failed');
}
export async function maybeDriveBackup({env=process.env,now=new Date(),fetcher=fetch}={}){
 const c=config(env);if(c.state!=='ready'||running)return false;
 const d=day(now),old=stored(c);
 if(old.latest===d&&!old.error)return false;
 if(lastConfig===c.id&&now.getTime()-lastAttempt<15*60000)return false;
 running=true;lastConfig=c.id;lastAttempt=now.getTime();
 try{
   if(!backupDb(now))throw new Error('no database');
   const buffer=readDailyBackup(d);
   let blob;
   try{blob=fs.readFileSync(pendingFile());const decoded=decryptBackup(blob,c.key);if(decoded.date!==d||!decoded.buffer.equals(buffer))blob=null;}catch{blob=null;}
   if(!blob){blob=encryptBackup(buffer,d,c.key);atomic(pendingFile(),blob);}
   await send(c,signedRequest(blob,d,c.key,now),fetcher);
   save(c,{latest:d,at:now.toISOString(),error:false});
   console.log('[drive-backup] verified '+d);
   return true;
 }catch{
   // Never expose tokens, URLs, response payloads or database contents in logs/UI.
   try{save(c,{latest:old.latest||null,at:old.at||null,error:true});}catch{}
   console.error('[drive-backup] verification failed; local snapshot retained');
   return false;
 }finally{running=false;}
}
