const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {ShopStore,seal,unseal} = require('./store');

function atomicWrite(file,bytes) {
  const temporary=file+'.'+crypto.randomUUID()+'.tmp';
  try { fs.writeFileSync(temporary,bytes,{flag:'wx',mode:0o600}); fs.renameSync(temporary,file); }
  finally { fs.rmSync(temporary,{force:true}); }
}
function snapshot(shop, filename, recoveryKey, databaseKey) {
  const manifest=Buffer.from(JSON.stringify({format:1,merchant:shop.meta('merchant'),databaseKey:databaseKey.toString('base64'),at:new Date().toISOString()}));
  const length=Buffer.alloc(4); length.writeUInt32BE(manifest.length);
  // SQLite's serialize API captures the active connection, including committed WAL pages.
  const bytes=Buffer.concat([length,manifest,shop.db.serialize()]);
  const encrypted=seal(recoveryKey,bytes);
  if (!unseal(recoveryKey,encrypted).equals(bytes)) throw Error('Backup integrity verification failed.');
  atomicWrite(filename,Buffer.concat([Buffer.from('TZCRM001'),encrypted]));
  const result={last_at:new Date().toISOString(),filename};
  shop.setMeta('backup',result);
  return result;
}
function readSnapshot(file,key,merchant,stage) {
  if (fs.statSync(file).size>1024*1024*1024) throw Error('This backup is larger than the supported restore limit.');
  const bytes=fs.readFileSync(file);
  if (bytes.subarray(0,8).toString()!=='TZCRM001') throw Error('Choose a SmartCRM encrypted backup.');
  let data;
  try { data=unseal(key,bytes.subarray(8)); } catch { throw Error('The recovery key is incorrect or the backup is damaged.'); }
  const n=data.readUInt32BE(0);
  if(n>8192 || n+4>=data.length) throw Error('The backup header is invalid.');
  const manifest=JSON.parse(data.subarray(4,4+n));
  if(manifest.format!==1 || String(manifest.merchant)!==String(merchant)) throw Error('The backup must belong to the signed-in merchant.');
  const dbKey=Buffer.from(manifest.databaseKey,'base64');
  atomicWrite(stage,data.subarray(4+n));
  const restored=new ShopStore(stage,dbKey,merchant);
  try {
    if(restored.db.pragma('integrity_check',{simple:true})!=='ok') throw Error('SQLite integrity check failed.');
    const count=restored.queue().length;
    restored.projection();
    return {at:manifest.at,count,dbKey};
  } finally {restored.close();}
}
function automatic(shop,folder,recoveryKey,dbKey) {
  fs.mkdirSync(folder,{recursive:true});
  const name='daily-'+new Date().toISOString().slice(0,10)+'.tezbackup';
  if(fs.existsSync(path.join(folder,name))) return;
  snapshot(shop,path.join(folder,name),recoveryKey,dbKey);
  const files=fs.readdirSync(folder).filter(n=>/^daily-\d{4}-\d{2}-\d{2}\.tezbackup$/.test(n)).sort().reverse();
  for(const old of files.slice(14)) fs.unlinkSync(path.join(folder,old));
}
module.exports={atomicWrite,snapshot,readSnapshot,automatic};
