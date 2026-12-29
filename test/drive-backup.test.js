import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {createHash,createHmac} from 'node:crypto';
import {encryptBackup,decryptBackup,signingKey,signedRequest,maybeDriveBackup,driveBackupStatus} from '../lib/driveBackup.js';
const key='1'.repeat(64),other='2'.repeat(64),date='2026-12-29';
const data=Buffer.from(JSON.stringify({raw:{test:'private'},status:{},store:{},state:{}}));
const env={OZON_DRIVE_BACKUP_KEY:key,OZON_DRIVE_BACKUP_URL:'https://script.google.com/macros/s/test/exec'};
const now=new Date('2026-12-29T10:00:00Z');
test('archive authenticated, different keys and tampering fail; no plaintext',()=>{
 const enc=encryptBackup(data,date,key);
 assert.equal(enc.includes(Buffer.from('private')),false);
 assert.deepEqual(decryptBackup(enc,key),{date,buffer:data});
 assert.throws(()=>decryptBackup(enc,other));
 const corrupt=Buffer.from(enc);corrupt[corrupt.length-1]^=1;
 assert.throws(()=>decryptBackup(corrupt,key));
 assert.throws(()=>encryptBackup(Buffer.from('{}'),date,key));
 assert.throws(()=>encryptBackup(data,'2026-02-30',key));
 assert.notDeepEqual(encryptBackup(data,date,key),enc);
});
function receiver(){
 const files=new Map();let privateFolder=true;
 const factory=fs.readFileSync(new URL('../scripts/drive-backup-receiver.gs',import.meta.url),'utf8');
 const context=vm.createContext({
  Date:class extends Date{static now(){return now.getTime();}},
  PropertiesService:{getScriptProperties:()=>({getProperty:k=>k==='BACKUP_SIGNING_KEY'?signingKey(key):'folder'})},
  ContentService:{MimeType:{JSON:'json'},createTextOutput:t=>({setMimeType:()=>JSON.parse(t)})},
  Utilities:{DigestAlgorithm:{SHA_256:'sha256'},Charset:{UTF_8:'utf8'},computeDigest:(_a,b)=>Array.from(createHash('sha256').update(Buffer.from(b)).digest()),computeHmacSha256Signature:(v,k)=>Array.from(createHmac('sha256',k).update(v).digest()),base64Decode:x=>Buffer.from(x,'base64'),formatDate:()=>date,newBlob:(b,t,n)=>({b,n})},
  LockService:{getScriptLock:()=>({tryLock:()=>true,releaseLock:()=>{}})},
  DriveApp:{Access:{PRIVATE:'PRIVATE'},getFolderById:()=>({getSharingAccess:()=>privateFolder?'PRIVATE':'ANYONE',getFilesByName:n=>{let a=files.has(n)?[files.get(n)]:[];return {hasNext:()=>a.length>0,next:()=>a.shift()};},createFile:blob=>{const f={getBlob:()=>({getBytes:()=>blob.b})};files.set(blob.n,f);return f;}})}
 });vm.runInContext(factory,context);
 return {files,makePublic:()=>privateFolder=false,post:x=>context.doPost({postData:{contents:JSON.stringify(x)}}),get:()=>context.doGet()};
}
test('Apps Script receiver rejects invalid request, shared folder, replays only identical bytes; verifies stored digest',()=>{
 const r=receiver(),blob=encryptBackup(data,date,key),req=signedRequest(blob,date,key,now);
 assert.equal(r.get().ok,false);
 assert.equal(r.post({...req,signature:'bad'}).ok,false);
 assert.equal(r.post({...req,data:'AAAA'}).ok,false);
 assert.equal(r.post({...req,ts:String(now.getTime()-6*60000)}).ok,false);
 assert.equal(r.files.size,0);
 r.makePublic();assert.equal(r.post(req).ok,false);assert.equal(r.files.size,0);
 const r2=receiver();
 assert.equal(r2.post(req).sha256,req.hash);assert.equal(r2.post(req).ok,true);assert.equal(r2.files.size,1);
 assert.equal(r2.post(signedRequest(encryptBackup(data,date,key),date,key,now)).ok,false);
 assert.equal(r2.files.size,1);
});
test('scheduler disabled by default, rejects mismatched receipt then retries same encrypted file and reports verified',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ozon-drive-'));const prev=process.env.DATA_DIR;process.env.DATA_DIR=dir;
 try{
  fs.writeFileSync(path.join(dir,'db.json'),data);
  assert.equal(driveBackupStatus({},now).state,'disabled');
  assert.equal(driveBackupStatus({OZON_DRIVE_BACKUP_KEY:key},now).state,'incomplete');
  assert.equal(await maybeDriveBackup({env:{},now,fetcher:()=>{throw Error('unexpected');}}),false);
  let request;
  const first=await maybeDriveBackup({env,now,fetcher:async(_,opts)=>{request=JSON.parse(opts.body);return {ok:true,status:200,json:async()=>({ok:true,name:request.name,sha256:'bad'})}}});
  assert.equal(first,false);assert.equal(driveBackupStatus(env,now).state,'error');
  const later=new Date(now.getTime()+16*60000);
  const r=await maybeDriveBackup({env,now:later,fetcher:async(_,opts)=>{const x=JSON.parse(opts.body);assert.equal(x.data,request.data);assert.equal(x.hash,request.hash);return {ok:true,status:200,json:async()=>({ok:true,name:x.name,sha256:x.hash})}}});
  assert.equal(r,true);assert.equal(driveBackupStatus(env,later).today,true);
  assert.equal(await maybeDriveBackup({env,now:later,fetcher:()=>{throw Error('unexpected');}}),false);
  assert.equal(driveBackupStatus({...env,OZON_DRIVE_BACKUP_KEY:other},later).state,'waiting');
  assert.equal(fs.readFileSync(path.join(dir,'db.json')).equals(data),true);
 }finally{if(prev===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=prev;fs.rmSync(dir,{recursive:true,force:true});}
});
