// Only creates a separate restore candidate; never overwrites the production DB.
import { exportRestoreCandidate } from '../lib/db.js';
const [day,destination,...rest]=process.argv.slice(2);
if(!day || !destination || rest.length){
  console.error('Использование: node scripts/prepare-db-restore.mjs YYYY-MM-DD /новый/отдельный/каталог');
  process.exitCode=1;
}else{
  try{const result=exportRestoreCandidate(day,destination);console.log(JSON.stringify({...result,ok:true,productionChanged:false}));}
  catch(e){console.error('Не удалось подготовить копию:',e.message);process.exitCode=1;}
}
