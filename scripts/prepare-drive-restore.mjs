// Recovery rehearsal only. Download the encrypted file from your private Drive.
import fs from 'node:fs';
import path from 'node:path';
import {decryptBackup} from '../lib/driveBackup.js';
try{
 const [source,dir]=process.argv.slice(2);
 if(!source||!dir||!process.env.OZON_DRIVE_BACKUP_KEY)throw new Error('Specify encrypted archive, new directory and key in environment');
 const result=decryptBackup(fs.readFileSync(source),process.env.OZON_DRIVE_BACKUP_KEY);
 const destination=path.resolve(dir);
 fs.mkdirSync(destination,{mode:0o700});
 fs.writeFileSync(path.join(destination,'db.json'),result.buffer,{flag:'wx',mode:0o600});
 console.log('Verified archive: '+result.date+'; JSON saved in new directory. Production DB unchanged.');
}catch{console.error('Restore verification failed; no production database changed.');process.exitCode=1;}
