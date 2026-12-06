const crypto = require('node:crypto');
const Database = require('better-sqlite3');

function seal(key, bytes) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]);
}

function unseal(key, bytes) {
  const cipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
}

class ShopStore {
  constructor(filename, key, merchant) {
    this.db = new Database(filename);
    this.key = key;
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS records (kind TEXT, id TEXT, body BLOB NOT NULL, PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY, body BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (id TEXT PRIMARY KEY, body BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, kind TEXT, status TEXT, canonical TEXT, body BLOB NOT NULL);
      CREATE INDEX IF NOT EXISTS outbox_status ON outbox(status);
      CREATE TABLE IF NOT EXISTS aliases (uuid TEXT PRIMARY KEY, kind TEXT, server_id TEXT);
    `);
    const storedMerchant = this.meta('merchant');
    if (storedMerchant && String(storedMerchant) !== String(merchant)) throw Error('This backup belongs to another merchant.');
    this.setMeta('merchant', merchant);
  }
  encode(v) { return seal(this.key, Buffer.from(JSON.stringify(v))); }
  decode(v) { return JSON.parse(unseal(this.key, v).toString('utf8')); }
  meta(id, fallback = null) {
    const row = this.db.prepare('SELECT body FROM meta WHERE id=?').get(id);
    return row ? this.decode(row.body) : fallback;
  }
  setMeta(id, value) { this.db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run(id, this.encode(value)); }
  draft(id, data) {
    this.db.prepare('INSERT OR REPLACE INTO drafts VALUES (?,?)').run(id, this.encode(data));
    return {id};
  }
  deleteDraft(id) { this.db.prepare('DELETE FROM drafts WHERE id=?').run(id); }
  create(kind, payload, uuid = crypto.randomUUID()) {
    if (!['customer','invoice','ledger'].includes(kind)) throw Error('Unsupported offline entry.');
    if (kind === 'customer' && !/^\d{8,20}$/.test(String(payload.mobile || '').replace(/\D/g,''))) throw Error('Enter a valid mobile number.');
    if (kind === 'ledger' && (!(Number(payload.amount) > 0) || !payload.contact_id)) throw Error('Select a customer and enter a positive amount.');
    if (kind === 'invoice' && (!payload.items?.length || !Number.isFinite(Number(payload.expected_total)) || Number(payload.expected_total) < 0)) throw Error('Check the bill items and total.');
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO outbox VALUES (?,?,?,NULL,?)').run(uuid,kind,'pending',this.encode({payload,created_at:new Date().toISOString()}));
      if (kind === 'invoice') this.deleteDraft('active');
    })();
    return {id:uuid};
  }
  queue() {
    return this.db.prepare('SELECT * FROM outbox ORDER BY rowid').all().map(r=>({id:r.id,kind:r.kind,status:r.status,server_id:r.canonical,...this.decode(r.body)}));
  }
  operations() {
    return this.queue().filter(r=>['pending','retryable','dependency_pending'].includes(r.status)).slice(0,25).map(r=>{
      const payload = {...r.payload};
      if (payload.contact_id && !/^\d+$/.test(String(payload.contact_id))) {
        const alias = this.db.prepare('SELECT server_id FROM aliases WHERE uuid=? AND kind=?').get(String(payload.contact_id),'customer');
        if (alias) payload.contact_id = Number(alias.server_id);
        else { payload.contact_uuid = payload.contact_id; delete payload.contact_id; }
      }
      // The server validates contact ownership and derives its own customer ID.
      delete payload.customer_id;
      return {uuid:r.id,type:r.kind,payload};
    });
  }
  acknowledge(results) {
    this.db.transaction(() => {
      for (const r of results) {
        const op = this.db.prepare('SELECT * FROM outbox WHERE id=?').get(r.uuid);
        if (!op) continue;
        const body = this.decode(op.body);
        const canonical = r.id ?? r.contact_id ?? null;
        if (r.status === 'accepted' && canonical != null)
          this.db.prepare('INSERT OR REPLACE INTO aliases VALUES (?,?,?)').run(r.uuid,op.kind,String(canonical));
        this.db.prepare('UPDATE outbox SET status=?,canonical=?,body=? WHERE id=?').run(r.status,canonical==null?null:String(canonical),this.encode({...body,message:r.message || '',receipt:r}),r.uuid);
      }
    })();
  }
  apply(page) {
    this.db.transaction(() => {
      if (page.reset) this.db.prepare('DELETE FROM records').run();
      for (const ch of page.changes) {
        if (ch.deleted) this.db.prepare('DELETE FROM records WHERE kind=? AND id=?').run(ch.entity,String(ch.id));
        else this.db.prepare('INSERT OR REPLACE INTO records VALUES (?,?,?)').run(ch.entity,String(ch.id),this.encode({...ch.record,id:ch.record?.id ?? ch.id}));
        this.db.prepare("DELETE FROM outbox WHERE kind=? AND canonical=? AND status='accepted'").run(ch.entity,String(ch.id));
      }
      this.setMeta('cursor',page.cursor);
      if (page.entitlement) this.setMeta('entitlement',page.entitlement);
    })();
  }
  projection() {
    const buckets = {customer:[],invoice:[],ledger:[],item:[],terms:[],settings:[]};
    for (const r of this.db.prepare('SELECT * FROM records').iterate()) if(buckets[r.kind]) buckets[r.kind].push(this.decode(r.body));
    const queue = this.queue();
    for (const r of queue) {
      const p=r.payload;
      if (!buckets[r.kind] || buckets[r.kind].some(v=>String(v.id)===r.server_id)) continue;
      const visible={...p,id:r.server_id ?? r.id,created_at:r.created_at,local_uuid:r.id,sync_status:r.status,provisional:r.status!=='accepted'};
      if (r.kind==='invoice') Object.assign(visible,{invoice_number:r.receipt?.invoice_number || 'PC-'+r.id.slice(0,8).toUpperCase(),total_amount:Number(p.expected_total),grand_total:Number(p.expected_total),due_amount:Math.max(0,Number(p.expected_total)-Number(p.paid_amount||0))});
      buckets[r.kind].push(visible);
    }
    const drafts=this.db.prepare('SELECT * FROM drafts').all().map(r=>({id:r.id,data:this.decode(r.body)}));
    return {customers:buckets.customer,ledger:buckets.ledger,invoices:buckets.invoice,items:buckets.item,billing:buckets.settings[0] || {},terms:buckets.terms,drafts,queue,pending:queue.length};
  }
  retry(id) { this.db.prepare("UPDATE outbox SET status='pending' WHERE id=? AND status!='accepted'").run(id); }
  discard(id) {
    const row = this.db.prepare('SELECT id,kind,status FROM outbox WHERE id=?').get(id);
    if (!row) return;
    if (row.status === 'accepted') throw Error('Accepted sync items cannot be discarded.');
    if (row.kind === 'customer') {
      const pending = this.db.prepare("SELECT id,body FROM outbox WHERE status IN ('pending','retryable','dependency_pending') AND id!=?").all(id);
      for (const item of pending) {
        const body = this.decode(item.body);
        if (String(body?.payload?.contact_id) === String(id)) {
          throw Error('Cannot discard customer while pending bills or ledger entries reference it.');
        }
      }
    }
    this.db.prepare("DELETE FROM outbox WHERE id=? AND status!='accepted'").run(id);
  }
  canonical(id) {return this.db.prepare('SELECT server_id FROM aliases WHERE uuid=?').get(String(id))?.server_id ?? id;}
  close() {this.db.close();}
}

module.exports = {ShopStore,seal,unseal};
