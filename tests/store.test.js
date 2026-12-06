const {test} = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {ShopStore} = require('../src/main/store');
const {snapshot,readSnapshot} = require('../src/main/backup');
const {buildReceiptHtml} = require('../src/main/receipt');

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

test('buildReceiptHtml renders GST breakdown, business/customer details, discount, round-off, UPI, bank and terms',()=>{
  const inv={
    invoice_type:'sale',
    invoice_number:'INV-104',
    invoice_date:'2026-12-06',
    due_date:'2026-12-20',
    customer_gstin:'27ABCDE1234F1Z5',
    place_of_supply:'27',
    payment_method:'UPI',
    subtotal:1000,
    discount:100,
    taxable_amount:900,
    cgst:81,
    sgst:81,
    igst:0,
    round_off:0.2,
    total_amount:1062.2,
    paid_amount:500,
    due_amount:562.2,
    notes:'Deliver before 6 PM',
    items:[{item_name:'Widget <A>',hsn_sac:'8471',quantity:2,unit_name:'pcs',price:500,gst_rate:18,total:1000}],
  };
  const billing={
    business_name:'Tez Traders',
    address:'12 MG Road, Pune',
    phone:'9876543210',
    gstin:'27ZZZZZ9999Z1Z1',
    terms:'Goods once sold will not be taken back.',
  };
  const settings={
    business_email:'billing@tez.example',
    upi_id:'tez@upi',
    bank_details:'HDFC 123456 / IFSC HDFC0001',
  };
  const customer={name:'Acme Corp',phone:'9123456789',company:'Acme Pvt Ltd'};

  const html80=buildReceiptHtml(inv,billing,'80mm',settings,customer);
  for (const expected of [
    'Tax Invoice',
    'Tez Traders',
    '12 MG Road, Pune',
    '9876543210',
    'billing@tez.example',
    '27ZZZZZ9999Z1Z1',
    'Acme Corp (Acme Pvt Ltd)',
    '27ABCDE1234F1Z5',
    'CGST',
    '81.00',
    'SGST',
    'Discount',
    '100.00',
    'Round off',
    '+ ₹0.20',
    '1062.20',
    'tez@upi',
    'HDFC 123456 / IFSC HDFC0001',
    'Goods once sold will not be taken back.',
    'Widget &lt;A&gt;',
  ]) {
    assert.ok(html80.includes(expected),`Expected receipt HTML to contain ${expected}`);
  }

  const htmlA4=buildReceiptHtml({...inv,cgst:0,sgst:0,igst:162,place_of_supply:'29'},billing,'a4',settings,customer);
  assert.ok(htmlA4.includes('IGST'));
  assert.ok(htmlA4.includes('162.00'));
  assert.ok(htmlA4.includes('HSN/SAC: 8471'));
  assert.ok(htmlA4.includes('190mm'));
});

test('provisional invoice projection includes total_amount and customer/ledger extended fields survive outbox',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tezcrm-ext-'));
  const key=crypto.randomBytes(32), db=path.join(dir,'shop.db');
  let store;
  try {
    store=new ShopStore(db,key,17);
    const contact=store.create('customer',{name:'Ext Party',mobile:'9876501234',email:'ext@example.com',company:'Ext Co',notes:'VIP'});
    store.create('ledger',{contact_id:contact.id,amount:500,type:'debit',entry_date:'2026-12-06',due_date:'2026-12-15',note:'Credit sale'});
    store.create('invoice',{
      invoice_type:'sale',
      invoice_date:'2026-12-06',
      contact_id:contact.id,
      expected_total:1180,
      paid_amount:180,
      items:[{item_id:10,quantity:1,price:1000,gst_rate:18}],
    });
    const ops=store.operations();
    assert.equal(ops[0].payload.email,'ext@example.com');
    assert.equal(ops[0].payload.notes,'VIP');
    assert.equal(ops[1].payload.due_date,'2026-12-15');
    const proj=store.projection();
    assert.equal(proj.invoices.length,1);
    assert.equal(proj.invoices[0].total_amount,1180);
    assert.equal(proj.invoices[0].grand_total,1180);
    assert.equal(proj.invoices[0].due_amount,1000);
  } finally {store?.close();fs.rmSync(dir,{recursive:true,force:true});}
});
