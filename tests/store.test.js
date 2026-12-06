const {test} = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {ShopStore} = require('../src/main/store');
const {snapshot,readSnapshot} = require('../src/main/backup');

test('pending contact, ledger and cart survive a restart and portable restore',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tezcrm-test-'));
  const key=crypto.randomBytes(32), rescue=crypto.randomBytes(32), db=path.join(dir,'shop.db');
  let store;
  try {
    store=new ShopStore(db,key,17);
    const contact=store.create('customer',{name:'Test party',mobile:'9999999999'});
    store.create('ledger',{contact_id:contact.id,amount:100,type:'credit',entry_date:'2026-12-06'});
    store.draft('active',{items:[{item_id:1}]});
    assert.equal(store.operations()[1].payload.contact_uuid,contact.id);
    const file=path.join(dir,'test.tezbackup');
    snapshot(store,file,rescue,key);
    assert.throws(()=>readSnapshot(file,rescue,99,path.join(dir,'invalid.db')),/merchant/);
    const stage=path.join(dir,'restored.db');
    const restored=readSnapshot(file,rescue,17,stage);
    assert.deepEqual(restored.dbKey,key);
    store.close();store=new ShopStore(stage,key,17);
    assert.equal(store.projection().drafts.length,1);
    store.acknowledge([{uuid:contact.id,status:'accepted',id:12,customer_id:23}]);
    store.apply({changes:[{entity:'customer',id:12,record:{name:'Test party',customer_id:23}}],cursor:'safe'});
    assert.equal(store.operations()[0].payload.contact_id,12);
    assert.equal(store.queue().length,1);
    assert.equal(store.projection().customers.length,1);
    assert.ok(!fs.readFileSync(file).includes(Buffer.from('Test party')));
  } finally {store?.close();fs.rmSync(dir,{recursive:true,force:true});}
});

test('discard removes non-accepted outbox items and guards referenced customers and accepted items',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tezcrm-discard-'));
  const key=crypto.randomBytes(32), db=path.join(dir,'shop.db');
  let store;
  try {
    store=new ShopStore(db,key,17);
    const contact=store.create('customer',{name:'Guard party',mobile:'9888888888'});
    const ledger=store.create('ledger',{contact_id:contact.id,amount:250,type:'credit',entry_date:'2026-12-06'});
    assert.throws(()=>store.discard(contact.id),/Cannot discard customer/);
    store.discard(ledger.id);
    assert.equal(store.queue().length,1);
    store.discard(contact.id);
    assert.equal(store.queue().length,0);
    const accepted=store.create('customer',{name:'Synced party',mobile:'9777777777'});
    store.acknowledge([{uuid:accepted.id,status:'accepted',id:55}]);
    assert.throws(()=>store.discard(accepted.id),/Accepted sync items/);
  } finally {store?.close();fs.rmSync(dir,{recursive:true,force:true});}
});
