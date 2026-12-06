const { app, BrowserWindow, dialog, ipcMain, net, safeStorage, shell } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ShopStore } = require('./store');
const backup = require('./backup');
const { Updates } = require('./updates');
const { buildReceiptHtml, buildStatementHtml } = require('./receipt');

const ORIGIN = process.env.TEZ_ORIGIN || 'https://tezgateway.com';
const GRACE_DAYS = 7;

let mainWindow = null;
let shop = null;
let dbKey = null;
let recoveryKey = null;
let locked = false;
let updates = null;
let syncTimer = null;
let syncing = false;

const userDir = () => app.getPath('userData');
const vaultPath = () => path.join(userDir(), 'vault.json');
const backupsDir = () => path.join(userDir(), 'backups');
const shopPath = (userId) => path.join(userDir(), 'shops', `${userId}.sqlite`);

function readVault() {
  const file = vaultPath();
  if (!fs.existsSync(file)) return {};
  try {
    const raw = fs.readFileSync(file);
    const text = safeStorage.isEncryptionAvailable()
      ? safeStorage.decryptString(raw)
      : raw.toString('utf8');
    return JSON.parse(text);
  } catch (err) {
    throw Error(`Unable to read vault.json (${err?.message || 'decryption or parse failed'}).`);
  }
}

function writeVault(data) {
  fs.mkdirSync(userDir(), { recursive: true });
  const json = JSON.stringify(data);
  const bytes = safeStorage.isEncryptionAvailable()
    ? safeStorage.encryptString(json)
    : Buffer.from(json, 'utf8');
  backup.atomicWrite(vaultPath(), bytes);
}

function ensureDeviceId(vault) {
  if (!vault.deviceId) {
    vault.deviceId = crypto.randomUUID();
    writeVault(vault);
  }
  return vault.deviceId;
}

function ensureKeys(vault, userId) {
  vault.keys = vault.keys || {};
  if (!vault.keys[userId]) {
    vault.keys[userId] = {
      db: crypto.randomBytes(32).toString('base64'),
      recovery: crypto.randomBytes(32).toString('base64'),
    };
    writeVault(vault);
  }
  return {
    db: Buffer.from(vault.keys[userId].db, 'base64'),
    recovery: Buffer.from(vault.keys[userId].recovery, 'base64'),
  };
}

function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPin(pin, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(String(pin), salt, 32);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

function openShopForUser(user, overrideKeys = null) {
  if (shop) {
    try { shop.close(); } catch {}
    shop = null;
  }
  const keys = overrideKeys || ensureKeys(readVault(), String(user.id));
  dbKey = keys.db;
  recoveryKey = keys.recovery;
  fs.mkdirSync(path.dirname(shopPath(user.id)), { recursive: true });
  shop = new ShopStore(shopPath(user.id), dbKey, String(user.id));
  const settings = shop.meta('settings', {});
  locked = Boolean(settings.pinHash);
  try {
    backup.automatic(shop, path.join(backupsDir(), String(user.id)), recoveryKey, dbKey);
  } catch {}
}

async function api(route, { method = 'GET', body = null, token = null, deviceId = null } = {}) {
  const vault = readVault();
  const bearer = token ?? vault.token;
  const devId = deviceId ?? vault.deviceId;
  const headers = { Accept: 'application/json' };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (devId) headers['X-Device-Id'] = devId;
  if (body !== null) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${ORIGIN}${route}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { message: text }; }
  if (!res.ok || json.success === false || json.status === false) {
    const err = Error(json.message || `Request failed (${res.status})`);
    err.status = res.status;
    err.payload = json;
    throw err;
  }
  return json;
}

function checkGracePeriod() {
  if (!shop) return;
  const entitlement = shop.meta('entitlement');
  if (!entitlement) {
    throw Error('Plan entitlement not verified. Connect to the internet and sync to verify your plan.');
  }
  if (!entitlement.offline_until) {
    throw Error('Offline grace period expired or plan inactive. Connect to the internet and sync to verify your plan.');
  }
  const offlineUntilMs = new Date(entitlement.offline_until).getTime();
  if (Number.isNaN(offlineUntilMs) || Date.now() > offlineUntilMs) {
    throw Error('Offline grace period expired. Connect to the internet and sync to verify your plan.');
  }
  if (entitlement.expiry) {
    const expiryStr = String(entitlement.expiry);
    const expiryMs = /^\d{4}-\d{2}-\d{2}$/.test(expiryStr)
      ? new Date(`${expiryStr}T23:59:59.999Z`).getTime()
      : new Date(expiryStr).getTime();
    if (!Number.isNaN(expiryMs) && Date.now() > expiryMs) {
      throw Error('Your SmartCRM plan has expired. Renew and sync to continue.');
    }
  }
  const lastSync = shop.meta('lastSync');
  if (lastSync) {
    const ageDays = (Date.now() - new Date(lastSync).getTime()) / (1000 * 60 * 60 * 24);
    if (ageDays > GRACE_DAYS) {
      throw Error('Offline grace period (7 days) expired. Connect to the internet and sync to verify your plan.');
    }
  }
}

async function runSync() {
  if (!shop || syncing || !net.isOnline()) return { skipped: true };
  const vault = readVault();
  if (!vault.token) return { skipped: true };
  syncing = true;
  try {
    const attempted = new Set();
    let batches = 0;
    while (batches < 10) {
      const ops = shop.operations().filter((op) => !attempted.has(op.uuid));
      if (!ops.length) break;
      batches++;
      for (const op of ops) attempted.add(op.uuid);
      const res = await api('/api/mobile/smartcrm/sync/push', { method: 'POST', body: { operations: ops } });
      const results = res.results || res.data?.results || [];
      shop.acknowledge(results);
      if (results.length < ops.length) break;
    }

    let cursor = shop.meta('cursor', null);
    let pages = 0;
    do {
      const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
      const res = await api(`/api/mobile/smartcrm/sync/pull${qs}`);
      const page = res.data || res;
      shop.apply(page);
      cursor = page.cursor;
      pages++;
      if (!page.has_more || pages >= 25) break;
    } while (true);

    shop.setMeta('lastSync', new Date().toISOString());
    return { ok: true };
  } finally {
    syncing = false;
  }
}

function currentState() {
  const vault = readVault();
  const user = vault.user || null;
  if (!user || !shop) {
    return {
      user: null,
      locked: false,
      online: net.isOnline(),
      device: { id: vault.deviceId || null, name: os.hostname() },
      update: updates?.state || { status: 'idle', version: app.getVersion() },
      settings: {},
      customers: [],
      items: [],
      invoices: [],
      ledger: [],
      drafts: [],
      queue: [],
      pending: 0,
    };
  }
  const settings = shop.meta('settings', {});
  const safeSettings = { ...settings };
  delete safeSettings.pinHash;
  safeSettings.hasPin = Boolean(settings.pinHash);

  if (locked) {
    return {
      user,
      locked: true,
      online: net.isOnline(),
      device: { id: vault.deviceId, name: os.hostname() },
      entitlement: shop.meta('entitlement', null),
      lastSync: shop.meta('lastSync', null),
      backup: shop.meta('backup', null),
      update: updates?.state || { status: 'idle', version: app.getVersion() },
      settings: safeSettings,
      billing: {},
      terms: [],
      customers: [],
      items: [],
      invoices: [],
      ledger: [],
      drafts: [],
      queue: [],
      pending: 0,
    };
  }

  const proj = shop.projection();

  return {
    ...proj,
    user,
    locked,
    online: net.isOnline(),
    device: { id: vault.deviceId, name: os.hostname() },
    entitlement: shop.meta('entitlement', null),
    lastSync: shop.meta('lastSync', null),
    backup: shop.meta('backup', null),
    update: updates?.state || { status: 'idle', version: app.getVersion() },
    settings: safeSettings,
  };
}

const ALLOWED_WHEN_LOCKED = new Set(['state', 'unlock', 'logout', 'checkUpdate', 'installUpdate']);

async function handleAction(name, args = {}) {
  if (locked && !ALLOWED_WHEN_LOCKED.has(name)) {
    throw Error('Unlock SmartCRM first.');
  }
  switch (name) {
    case 'state':
      return currentState();

    case 'login': {
      const vault = readVault();
      const deviceId = ensureDeviceId(vault);
      let res;
      if (args.otp && args.challenge_id) {
        res = await api('/api/mobile/login/verify-otp', {
          method: 'POST',
          body: { pre_auth_token: args.challenge_id, otp: args.otp },
          deviceId,
        });
      } else {
        res = await api('/api/mobile/login', {
          method: 'POST',
          body: { mobile: args.login, password: args.password },
          deviceId,
        });
      }
      if (res.requires_otp || res.otp_required) {
        return { otp_required: true, challenge_id: res.pre_auth_token || res.challenge_id };
      }
      const token = res.token || res.data?.token;
      const user = res.user || res.data?.user;
      if (!token || !user) throw Error('Invalid login response from server.');

      const reg = await api('/api/mobile/smartcrm/desktop/register', {
        method: 'POST',
        token,
        deviceId,
        body: { device_id: deviceId, device_name: os.hostname(), app_version: app.getVersion() },
      });
      const entitlement = reg.data || reg;

      const nextVault = { ...vault, token, user, deviceId };
      writeVault(nextVault);
      openShopForUser(user);
      if (entitlement && (entitlement.offline_until || entitlement.merchant_id)) {
        shop.setMeta('entitlement', entitlement);
      }
      locked = false;
      await runSync().catch(() => {});
      return currentState();
    }

    case 'logout': {
      const vault = readVault();
      if (vault.token && net.isOnline()) {
        await api('/api/mobile/logout', { method: 'POST' }).catch(() => {});
      }
      if (shop) {
        try { shop.close(); } catch {}
        shop = null;
      }
      delete vault.token;
      delete vault.user;
      writeVault(vault);
      locked = false;
      return currentState();
    }

    case 'lock':
      if (shop && shop.meta('settings', {}).pinHash) locked = true;
      return currentState();

    case 'unlock': {
      if (!shop) throw Error('Sign in first.');
      const settings = shop.meta('settings', {});
      if (!verifyPin(args.pin, settings.pinHash)) throw Error('Incorrect PIN.');
      locked = false;
      return currentState();
    }

    case 'write': {
      if (!shop || locked) throw Error('Unlock SmartCRM first.');
      checkGracePeriod();
      const created = shop.create(args.kind, args.data);
      if (net.isOnline()) runSync().catch(() => {});
      return created;
    }

    case 'draft':
      if (!shop) throw Error('Sign in first.');
      return shop.draft(args.id, args.data);

    case 'deleteDraft':
      if (!shop) throw Error('Sign in first.');
      shop.deleteDraft(args.id);
      return { ok: true };

    case 'sync':
      return await runSync();

    case 'retry':
      if (!shop) throw Error('Sign in first.');
      shop.retry(args.id);
      if (net.isOnline()) await runSync();
      return { ok: true };

    case 'discard':
      if (!shop) throw Error('Sign in first.');
      shop.discard(args.id);
      return { ok: true };

    case 'listBackups': {
      const vault = readVault();
      if (!vault.user) throw Error('Sign in first.');
      const dir = path.join(backupsDir(), String(vault.user.id));
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir)
        .filter((f) => /^daily-.*\.tezbackup$/.test(f))
        .sort((a, b) => b.localeCompare(a))
        .map((filename) => {
          const stat = fs.statSync(path.join(dir, filename));
          const date = filename.replace(/^daily-/, '').replace(/\.tezbackup$/, '');
          return { filename, date, size: stat.size };
        });
    }

    case 'settings': {
      if (!shop) throw Error('Sign in first.');
      const current = shop.meta('settings', {});
      const values = { ...(args.values || {}) };
      if (Object.prototype.hasOwnProperty.call(values, 'pin')) {
        if (values.pin) current.pinHash = hashPin(values.pin);
        else delete current.pinHash;
        delete values.pin;
      }
      shop.setMeta('settings', { ...current, ...values });
      return currentState();
    }

    case 'printers':
      return mainWindow ? await mainWindow.webContents.getPrintersAsync() : [];

    case 'print': {
      if (!shop) throw Error('Sign in first.');
      const proj = shop.projection();
      const settings = shop.meta('settings', {});
      let html;
      if (args.kind === 'statement') {
        html = buildStatementHtml(args.customer || {}, args.entries || [], proj.billing);
      } else {
        const inv = proj.invoices.find((x) => String(x.id) === String(args.id) || String(x.local_uuid) === String(args.id));
        if (!inv) throw Error('Invoice not found.');
        const customer = inv.customer_id
          ? proj.customers.find((c) => String(c.customer_id) === String(inv.customer_id) || String(c.id) === String(inv.customer_id))
          : inv.contact_id
            ? proj.customers.find((c) => String(c.id) === String(inv.contact_id) || String(c.contact_id) === String(inv.contact_id))
            : null;
        html = buildReceiptHtml(inv, proj.billing, args.paper || settings.paper || proj.billing?.print_format || '80mm', settings, customer);
      }
      const printWin = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
      await printWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
      await new Promise((resolve, reject) => {
        printWin.webContents.print({ silent: Boolean(args.printer), deviceName: args.printer || undefined, printBackground: true }, (ok, reason) => {
          printWin.close();
          if (ok) resolve();
          else reject(Error(reason || 'Print failed.'));
        });
      });
      return { ok: true };
    }

    case 'backup': {
      if (!shop) throw Error('Sign in first.');
      const res = await dialog.showSaveDialog(mainWindow, {
        title: 'Save Encrypted SmartCRM Backup',
        defaultPath: `smartcrm-${new Date().toISOString().slice(0, 10)}.tezbackup`,
        filters: [{ name: 'SmartCRM Backup', extensions: ['tezbackup'] }],
      });
      if (res.canceled || !res.filePath) return { canceled: true };
      backup.snapshot(shop, res.filePath, recoveryKey, dbKey);
      return { recoveryKey: recoveryKey.toString('base64') };
    }

    case 'restore': {
      const vault = readVault();
      if (!vault.user) throw Error('Sign in first.');
      let filePath;
      if (args.filename) {
        const dir = path.resolve(backupsDir(), String(vault.user.id));
        const base = path.basename(String(args.filename));
        if (!base || base !== String(args.filename) || !base.endsWith('.tezbackup')) {
          throw Error('Invalid backup filename.');
        }
        filePath = path.resolve(dir, base);
        if (!filePath.startsWith(dir + path.sep) || !fs.existsSync(filePath)) {
          throw Error('Backup file not found.');
        }
      } else {
        const res = await dialog.showOpenDialog(mainWindow, {
          title: 'Restore Encrypted SmartCRM Backup',
          properties: ['openFile'],
          filters: [{ name: 'SmartCRM Backup', extensions: ['tezbackup'] }],
        });
        if (res.canceled || !res.filePaths?.[0]) return { canceled: true };
        filePath = res.filePaths[0];
      }
      const key = args.useCurrentKey
        ? recoveryKey
        : Buffer.from(String(args.recoveryKey || '').trim(), 'base64');
      if (!key || key.length !== 32) throw Error('Enter a valid recovery key.');
      const target = shopPath(vault.user.id);
      const stage = target + '.restore';
      const info = backup.readSnapshot(filePath, key, String(vault.user.id), stage);
      if (shop) { try { shop.close(); } catch {} shop = null; }
      for (const suffix of ['-wal', '-shm']) {
        fs.rmSync(target + suffix, { force: true });
        fs.rmSync(stage + suffix, { force: true });
      }
      fs.renameSync(stage, target);
      openShopForUser(vault.user, { db: info.dbKey, recovery: key });
      vault.keys = vault.keys || {};
      vault.keys[String(vault.user.id)] = { db: info.dbKey.toString('base64'), recovery: key.toString('base64') };
      writeVault(vault);
      locked = false;
      return { ok: true, count: info.count };
    }

    case 'checkUpdate':
      return await updates.check();

    case 'installUpdate':
      await updates.install();
      return { ok: true };

    case 'exportDrive':
      return await api('/api/mobile/smartcrm/drive/backup', { method: 'POST' });

    case 'online': {
      const { action, data = {} } = args;
      switch (action) {
        case 'openWeb': {
          const p = String(data.path || '/smartcrm').replace(/^\/+/, '');
          await shell.openExternal(`${ORIGIN}/${p}`);
          return { ok: true };
        }
        case 'devices':
          return await api('/api/mobile/smartcrm/desktop/devices');
        case 'unlink':
          return await api(`/api/mobile/smartcrm/desktop/devices/${Number(data.id)}`, { method: 'DELETE' });
        case 'share':
          return await api(`/api/mobile/smartcrm/invoices/${Number(data.id)}/share`, { method: 'POST' });
        case 'remindPreview':
          return await api(`/api/mobile/smartcrm/customers/${Number(data.id)}/remind/preview`);
        case 'remind':
          return await api(`/api/mobile/smartcrm/customers/${Number(data.id)}/remind`, { method: 'POST' });
        case 'addItem': {
          const out = await api('/api/mobile/smartcrm/items', { method: 'POST', body: data });
          await runSync().catch(() => {});
          return out;
        }
        case 'updateItem': {
          const out = await api(`/api/mobile/smartcrm/items/${Number(data.id)}`, { method: 'POST', body: data });
          await runSync().catch(() => {});
          return out;
        }
        case 'removeItem': {
          const out = await api(`/api/mobile/smartcrm/items/${Number(data.id)}/remove`, { method: 'POST', body: data });
          await runSync().catch(() => {});
          return out;
        }
        case 'payment': {
          const out = await api(`/api/mobile/smartcrm/invoices/${Number(data.id)}/payment`, { method: 'POST', body: data });
          await runSync().catch(() => {});
          return out;
        }
        case 'deleteInvoice': {
          const out = await api(`/api/mobile/smartcrm/invoices/${Number(data.id)}/delete`, { method: 'POST' });
          await runSync().catch(() => {});
          return out;
        }
        case 'saveInvoiceSettings': {
          const out = await api('/api/mobile/smartcrm/invoice-settings', { method: 'POST', body: data });
          await runSync().catch(() => {});
          return out;
        }
        case 'lookupCustomer':
          return await api(`/api/mobile/smartcrm/customers/lookup?mobile=${encodeURIComponent(String(data.mobile || ''))}`);
        case 'searchCatalog':
          return await api(`/api/mobile/smartcrm/items/search?q=${encodeURIComponent(String(data.q || ''))}`);
        case 'terms':
          return await api('/api/mobile/smartcrm/items/terms');
        case 'getInvoice':
          return await api(`/api/mobile/smartcrm/invoices/${Number(data.id)}`);
        case 'updateInvoice': {
          const id = Number(data.id);
          const body = data.payload ? data.payload : { ...data };
          if (!data.payload) delete body.id;
          const out = await api(`/api/mobile/smartcrm/invoices/${id}/update`, { method: 'POST', body });
          await runSync().catch(() => {});
          return out;
        }
        case 'updateCustomer': {
          const out = await api(`/api/mobile/smartcrm/customers/${Number(data.id)}/update`, { method: 'POST', body: data });
          await runSync().catch(() => {});
          return out;
        }
        case 'removeCustomer': {
          const out = await api(`/api/mobile/smartcrm/customers/${Number(data.id)}/remove`, { method: 'POST', body: data });
          await runSync().catch(() => {});
          return out;
        }
        case 'setDueDate': {
          const out = await api(`/api/mobile/smartcrm/customers/${Number(data.id)}/due-date`, { method: 'POST', body: data });
          await runSync().catch(() => {});
          return out;
        }
        case 'updateLedger': {
          const out = await api(`/api/mobile/smartcrm/ledger/${Number(data.id)}/update`, { method: 'POST', body: data });
          await runSync().catch(() => {});
          return out;
        }
        case 'removeLedger': {
          const out = await api(`/api/mobile/smartcrm/ledger/${Number(data.id)}/delete`, { method: 'POST' });
          await runSync().catch(() => {});
          return out;
        }
        case 'payLinkLedger': {
          const out = await api(`/api/mobile/smartcrm/ledger/${Number(data.id)}/pay-link`, { method: 'POST', body: data });
          await runSync().catch(() => {});
          return out;
        }
        case 'tasks':
          return await api('/api/mobile/smartcrm/tasks');
        case 'addTask':
          return await api('/api/mobile/smartcrm/tasks', { method: 'POST', body: data });
        case 'doneTask':
          return await api(`/api/mobile/smartcrm/tasks/${Number(data.id)}/done`, { method: 'POST' });
        case 'reopenTask':
          return await api(`/api/mobile/smartcrm/tasks/${Number(data.id)}/reopen`, { method: 'POST' });
        case 'removeTask':
          return await api(`/api/mobile/smartcrm/tasks/${Number(data.id)}/delete`, { method: 'POST' });
        case 'openWa': {
          const digits = String(data.phone || '').replace(/\D+/g, '');
          if (!digits) throw Error('Valid phone number required.');
          const text = String(data.text || '');
          await shell.openExternal(`https://wa.me/${digits}?text=${encodeURIComponent(text)}`);
          return { ok: true };
        }
        default:
          throw Error(`Unknown online action: ${action}`);
      }
    }

    default:
      throw Error(`Unknown action: ${name}`);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    title: 'Tez SmartCRM',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) e.preventDefault();
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  updates = new Updates(ORIGIN);
  const vault = readVault();
  ensureDeviceId(vault);
  if (vault.user && vault.token) {
    try { openShopForUser(vault.user); } catch {}
  }

  ipcMain.handle('smartcrm', async (_event, name, args) => handleAction(name, args));
  createWindow();

  syncTimer = setInterval(() => {
    if (shop && !locked && net.isOnline()) runSync().catch(() => {});
  }, 30000);

  setTimeout(() => { updates.check().catch(() => {}); }, 5000);
  setInterval(() => { updates.check().catch(() => {}); }, 4 * 60 * 60 * 1000);
});

app.on('window-all-closed', () => {
  clearInterval(syncTimer);
  if (shop) { try { shop.close(); } catch {} }
  if (process.platform !== 'darwin') app.quit();
});
