// Lev`N panel auto-update: Shopify → merge into encrypted data.enc → rebuild encrypted index.html
// Env: PANEL_PASSWORD, SHOPIFY_SHOP, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET
// Local seed (first run, no Shopify): node update.js --seed ../data.json ../password.txt
const fs = require('fs'), crypto = require('crypto'), { spawnSync } = require('child_process');
process.chdir(__dirname);
const SALT = '3069575c860b7b984c9c47a222f8e0a8'; // staticrypt salt (public by design, keeps "remember me" valid)
const seed = process.argv[2] === '--seed';
const PW = seed ? fs.readFileSync(process.argv[4], 'utf8').trim() : process.env.PANEL_PASSWORD;
if (!PW) throw new Error('PANEL_PASSWORD missing');

// ---------- data.enc (AES-256-GCM, key = scrypt(password)) ----------
function enc(obj) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(PW, salt, 32, { N: 1 << 15, maxmem: 64 * 1024 * 1024 });
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([salt, iv, c.getAuthTag(), body]).toString('base64');
}
function dec(b64) {
  const b = Buffer.from(b64, 'base64');
  const key = crypto.scryptSync(PW, b.subarray(0, 16), 32, { N: 1 << 15, maxmem: 64 * 1024 * 1024 });
  const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(16, 28));
  d.setAuthTag(b.subarray(28, 44));
  return JSON.parse(Buffer.concat([d.update(b.subarray(44)), d.final()]).toString('utf8'));
}
const hash = o => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');
const cairo = iso => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
const localPhone = p => {
  if (!p) return null;
  let d = String(p).replace(/\D/g, '');
  if (d.startsWith('0020')) d = d.slice(4); else if (d.startsWith('20') && d.length === 12) d = d.slice(2);
  if (d.length === 10 && d.startsWith('1')) d = '0' + d;
  return d || null;
};

// ---------- Shopify ----------
async function shopify() {
  if (process.env.FAKE_SHOP) return JSON.parse(fs.readFileSync(process.env.FAKE_SHOP, 'utf8'));
  const shop = process.env.SHOPIFY_SHOP;
  const t = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: process.env.SHOPIFY_CLIENT_ID, client_secret: process.env.SHOPIFY_CLIENT_SECRET }),
  });
  if (!t.ok) throw new Error('token ' + t.status + ' ' + (await t.text()).slice(0, 200));
  const token = (await t.json()).access_token;
  const gql = async (query, variables) => {
    const r = await fetch(`https://${shop}/admin/api/2026-10/graphql.json`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
      body: JSON.stringify({ query, variables }),
    });
    const j = await r.json();
    if (j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 400));
    return j.data;
  };
  const LI = 'lineItems(first:20){nodes{title variant{id} product{handle title}}}';
  const CUST = 'customer{firstName lastName defaultPhoneNumber{phoneNumber} defaultEmailAddress{emailAddress}}';
  const orders = [];
  let after = null;
  do {
    const d = await gql(`query($a:String,$q:String){orders(first:100,after:$a,query:$q,sortKey:CREATED_AT,reverse:true){pageInfo{hasNextPage endCursor}nodes{name createdAt cancelledAt email phone ${CUST} shippingAddress{firstName lastName phone} billingAddress{phone} fulfillments(first:5){createdAt} ${LI}}}}`, { a: after, q: null });
    orders.push(...d.orders.nodes);
    after = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
  } while (after);
  const ck = await gql(`{abandonedCheckouts(first:50,sortKey:CREATED_AT,reverse:true){nodes{createdAt completedAt abandonedCheckoutUrl ${CUST} billingAddress{firstName lastName phone} shippingAddress{firstName lastName phone} ${LI}}}}`);
  // every customer who ever bought (orders API only returns the last 60 days)
  const buyers = [];
  after = null;
  do {
    const d = await gql(`query($a:String){customers(first:100,after:$a,query:"orders_count:>0"){pageInfo{hasNextPage endCursor}nodes{firstName lastName defaultPhoneNumber{phoneNumber} defaultEmailAddress{emailAddress} defaultAddress{phone}}}}`, { a: after });
    buyers.push(...d.customers.nodes);
    after = d.customers.pageInfo.hasNextPage ? d.customers.pageInfo.endCursor : null;
  } while (after);
  return { orders, carts: ck.abandonedCheckouts.nodes, buyers };
}

function itemsOf(lineItems, products) {
  const keys = [];
  for (const li of lineItems.nodes) {
    const h = li.product && li.product.handle;
    if (!h) continue;
    let key = Object.keys(products).find(k => products[k].url.endsWith('/' + h));
    if (!key) { // new product → add automatically
      const title = (li.product.title || li.title || h);
      key = ((title.match(/[A-Z]{3,}/) || [])[0] || h.toUpperCase().replace(/[^A-Z0-9]+/g, '_')).slice(0, 24);
      while (products[key] && !products[key].url.endsWith('/' + h)) key += '_';
      products[key] = { name: title.replace(/\s*-\s*\d+\s*(مل|جم|ml|g)\s*$/i, ''), url: 'https://lev-n.com/products/' + h, variant: li.variant ? li.variant.id.split('/').pop() : '', bundle: /باندل|مجموعة|bundle/i.test(title) };
    }
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}
const fullName = (...xs) => { for (const x of xs) { const n = x && [x.firstName, x.lastName].filter(Boolean).join(' ').trim(); if (n) return n; } return null; };

function merge(data, s) {
  const ex = data.exclude || { phones: [], emails: [], names: [] };
  const skip = (ph, em, nm) => (ph && ex.phones.includes(ph)) || (em && (ex.emails.includes(em.toLowerCase()) || /ilovemyemail|example\.com/i.test(em))) || (nm && ex.names.some(n => nm.toLowerCase().includes(n.toLowerCase())));
  let added = 0, updated = 0;
  for (const o of s.orders) {
    const ful = o.fulfillments.length ? cairo(o.fulfillments.map(f => f.createdAt).sort()[0]) : null;
    const ex0 = data.orders.find(x => x.order.split(' + ').includes(o.name));
    if (ex0) {
      if (o.cancelledAt && !ex0.cancelled) { ex0.cancelled = true; updated++; }
      if (!ex0.fulfilled && ful) { ex0.fulfilled = ful; updated++; }
      continue;
    }
    if (o.cancelledAt) continue;
    const c = o.customer || {};
    const phone = localPhone((o.shippingAddress && o.shippingAddress.phone) || (c.defaultPhoneNumber && c.defaultPhoneNumber.phoneNumber) || o.phone || (o.billingAddress && o.billingAddress.phone));
    const email = o.email || (c.defaultEmailAddress && c.defaultEmailAddress.emailAddress) || null;
    const name = fullName(o.shippingAddress, c) || 'عميل';
    if (skip(phone, email, name)) continue;
    data.orders.push({ order: o.name, name, phone, email, items: itemsOf(o.lineItems, data.products), created: cairo(o.createdAt), fulfilled: ful, ...(Date.now() - new Date(o.createdAt) > 59 * 864e5 ? { old: true } : {}) });
    added++;
  }
  const cutoff = Date.now() - 45 * 864e5;
  for (const k of s.carts) {
    if (k.completedAt || new Date(k.createdAt) < cutoff) continue;
    const base = k.abandonedCheckoutUrl.split('?')[0];
    if (data.carts.some(x => x.url.split('?')[0] === base)) continue;
    const c = k.customer || {};
    const phone = localPhone((k.shippingAddress && k.shippingAddress.phone) || (k.billingAddress && k.billingAddress.phone) || (c.defaultPhoneNumber && c.defaultPhoneNumber.phoneNumber));
    const email = (c.defaultEmailAddress && c.defaultEmailAddress.emailAddress) || null;
    const name = fullName(k.shippingAddress, k.billingAddress, c) || 'عميل';
    if ((!phone && !email) || skip(phone, email, name)) continue;
    data.carts.push({ name, phone, email, items: itemsOf(k.lineItems, data.products), date: cairo(k.createdAt), url: k.abandonedCheckoutUrl });
    added++;
  }
  if (s.buyers) {
    const B = [];
    for (const c of s.buyers) {
      const phones = [c.defaultPhoneNumber && c.defaultPhoneNumber.phoneNumber, c.defaultAddress && c.defaultAddress.phone].map(localPhone).filter(Boolean);
      const email = (c.defaultEmailAddress && c.defaultEmailAddress.emailAddress || '').toLowerCase() || null;
      const name = fullName(c);
      if (skip(phones[0], email, name) || phones.some(p => ex.phones.includes(p))) continue;
      for (const p of new Set(phones)) B.push(p);
      if (email) B.push(email);
    }
    B.sort();
    if (JSON.stringify(B) !== JSON.stringify(data.buyers || [])) { data.buyers = B; updated++; }
  }
  data.orders.sort((a, b) => b.created.localeCompare(a.created));
  data.carts.sort((a, b) => b.date.localeCompare(a.date));
  return { added, updated };
}

(async () => {
  const data = seed ? JSON.parse(fs.readFileSync(process.argv[3], 'utf8')) : dec(fs.readFileSync('data.enc', 'utf8').trim());
  const before = hash({ o: data.orders, c: data.carts, p: data.products, b: data.buyers });
  if (!data.syncKey) data.syncKey = crypto.randomBytes(32).toString('base64');
  const TOK = process.env.PANEL_SYNC_TOKEN || '', REPO = process.env.GITHUB_REPOSITORY || 'MAMDOUH-ELSAEED/levn-panel';
  let res = { added: 0, updated: 0 };
  if (!seed) res = merge(data, await shopify());
  const tpl = fs.readFileSync('panel.html', 'utf8'), login = fs.readFileSync('login_template.html', 'utf8');
  const today = cairo(new Date().toISOString());
  const sig = hash({ o: data.orders, c: data.carts, p: data.products, b: data.buyers, t: hash(tpl + login), d: today, k: hash(TOK + data.syncKey) });
  console.log(`orders ${data.orders.length} · carts ${data.carts.length} · added ${res.added} · updated ${res.updated}`);
  if (!seed && sig === data.sig && fs.existsSync('index.html')) { console.log('no change'); return; }
  data.generated = today; data.sig = sig;
  fs.writeFileSync('data.enc', enc(data) + '\n');
  if (before === hash({ o: data.orders, c: data.carts, p: data.products, b: data.buyers }) && !seed) console.log('rebuild (template/date)');
  const pub = { generated: data.generated, products: data.products, orders: data.orders.filter(o => !o.cancelled), carts: data.carts, buyers: data.buyers || [] };
  if (TOK) pub.sync = { repo: REPO, branch: 'sync', path: 'state.enc', token: TOK, key: data.syncKey };
  fs.writeFileSync('index.src.html', tpl.replace('__DATA__', () => JSON.stringify(pub)));
  const args = ['--yes', 'staticrypt@3', 'index.src.html', '-p', PW, '--short', '-d', 'out', '--salt', SALT,
    '-t', 'login_template.html', '--template-title', 'ليفن — دخول', '--template-instructions', 'ادخل الباسورد',
    '--template-button', 'دخول', '--template-placeholder', 'الباسورد', '--template-remember', 'افتكرني على الجهاز ده',
    '--template-error', 'الباسورد غلط، جرّب تاني', '--template-toggle-show', 'إظهار', '--template-toggle-hide', 'إخفاء', '--remember', '30'];
  const q = a => '"' + String(a).replace(/"/g, '\\"') + '"';
  const r = spawnSync('npx ' + args.map(q).join(' '), { stdio: ['ignore', 'ignore', 'inherit'], shell: true });
  fs.rmSync('index.src.html', { force: true });
  if (r.status !== 0 || !fs.existsSync('out/index.src.html')) throw new Error('staticrypt failed');
  fs.renameSync('out/index.src.html', 'index.html'); fs.rmSync('out', { recursive: true, force: true });
  const outHtml = fs.readFileSync('index.html', 'utf8');
  if (data.orders.slice(0, 5).some(o => (o.phone && outHtml.includes(o.phone)) || outHtml.includes(o.name))) throw new Error('PLAINTEXT LEAK');
  console.log('built index.html');
})().catch(e => { console.error('ERROR', e.message); process.exit(1); });
