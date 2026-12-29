// Upload-only receiver. Script properties: BACKUP_FOLDER_ID, BACKUP_SIGNING_KEY.
// Deploy only after approving the execute-as-owner web app. Never expose downloads.
function reply_(o){return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);}
function hex_(bytes){return bytes.map(b=>('0'+((b+256)%256).toString(16)).slice(-2)).join('');}
function equal_(a,b){if(typeof a!=='string'||typeof b!=='string'||a.length!==b.length)return false;var z=0;for(var i=0;i<a.length;i++)z|=a.charCodeAt(i)^b.charCodeAt(i);return z===0;}
function hash_(bytes){return hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,bytes));}
function doGet(){return reply_({ok:false});}
function doPost(e){
 var lock=null;
 try{
   var p=PropertiesService.getScriptProperties(),key=p.getProperty('BACKUP_SIGNING_KEY'),folderId=p.getProperty('BACKUP_FOLDER_ID');
   if(!/^[a-f0-9]{64}$/.test(key||'')||!folderId||!e||!e.postData||typeof e.postData.contents!=='string'||e.postData.contents.length>12*1024*1024)return reply_({ok:false});
   var x=JSON.parse(e.postData.contents);
   if(!/^ozon-db-\d{4}-\d{2}-\d{2}\.json\.gz\.enc$/.test(x.name||'')||!(/^[a-f0-9]{64}$/.test(x.hash||''))||!(/^\d{13}$/.test(x.ts||''))||Math.abs(Date.now()-Number(x.ts))>5*60000||typeof x.data!=='string'||typeof x.signature!=='string')return reply_({ok:false});
   var sig=hex_(Utilities.computeHmacSha256Signature([x.name,x.hash,x.ts].join('\n'),key,Utilities.Charset.UTF_8));
   if(!equal_(sig,x.signature))return reply_({ok:false});
   var bytes=Utilities.base64Decode(x.data);
   if(bytes.length<48||bytes.length>8*1024*1024+128||!equal_(hash_(bytes),x.hash))return reply_({ok:false});
   if(x.name!=='ozon-db-'+Utilities.formatDate(new Date(Number(x.ts)),'Europe/Moscow','yyyy-MM-dd')+'.json.gz.enc')return reply_({ok:false});
   lock=LockService.getScriptLock();
   if(!lock.tryLock(20000))return reply_({ok:false});
   var folder=DriveApp.getFolderById(folderId);
   if(folder.getSharingAccess()!==DriveApp.Access.PRIVATE)return reply_({ok:false});
   var list=folder.getFilesByName(x.name),file;
   if(list.hasNext()){file=list.next();if(list.hasNext())return reply_({ok:false});}
   else file=folder.createFile(Utilities.newBlob(bytes,'application/octet-stream',x.name));
   // Confirm the bytes actually read back from Drive, never replace an existing file.
   if(!equal_(hash_(file.getBlob().getBytes()),x.hash))return reply_({ok:false});
   return reply_({ok:true,name:x.name,sha256:x.hash});
 }catch(_){return reply_({ok:false});}
 finally{if(lock)try{lock.releaseLock();}catch(_){}}
}
