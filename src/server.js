'use strict';
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { db, init } = require('./db');

const PORT = process.env.PORT || 3000;
const VENDOR_PASSWORD = process.env.VENDOR_PASSWORD || 'admin1234';
const USING_DEFAULT_PASSWORD = !process.env.VENDOR_PASSWORD;
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const COOKIE = 'cstore_session';
const SESSION_HOURS = 24 * 14;

const STATUSES = ['placed', 'confirmed', 'out_for_delivery', 'delivered', 'cancelled'];
const DEFAULT_SETTINGS = {
  store_name: 'Fresh Picks',
  tagline: 'Fresh fruits & daily needs, delivered to your door',
  delivery_fee_paise: '0',
  min_order_paise: '0',
  is_open: '1',
  contact_phone: '',
  delivery_note: 'Cash on delivery. Please keep exact change ready.',
};

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; " +
    "style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});
// Photos only travel on vendor product routes; everything else gets a small body limit
app.use('/api/vendor/products', express.json({ limit: '3mb' }));
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, '..', 'public'), {
  setHeaders: (res, file) => {
    res.setHeader('Cache-Control', file.endsWith('.html') ? 'no-cache' : 'public, max-age=3600');
  },
}));

/* ------------------------------- helpers -------------------------------- */

const str = (v, max = 300) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const text = (v, max = 2000) => String(v == null ? '' : v).trim().slice(0, max);
const now = () => new Date().toISOString();
const paise = (v) => {
  const n = Math.round(Number(v) * 100);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 100000000) : 0;
};
const intOr = (v, d = 0) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
};

function sign(value) {
  const mac = crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('hex').slice(0, 32);
  return `${value}.${mac}`;
}
function verify(signed) {
  if (typeof signed !== 'string' || !signed.includes('.')) return null;
  const i = signed.lastIndexOf('.');
  const value = signed.slice(0, i);
  const expected = sign(value);
  const a = Buffer.from(signed);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const exp = Number(value.split('|')[1]);
  if (!Number.isFinite(exp) || Date.now() > exp) return null;
  return value;
}
function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}
function isVendor(req) {
  return !!verify(readCookie(req, COOKIE));
}
function requireVendor(req, res, next) {
  if (!isVendor(req)) return res.status(401).json({ error: 'Please sign in as vendor.' });
  next();
}

const attempts = new Map();
function rateLimited(ip) {
  const rec = attempts.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.first > 10 * 60 * 1000) { attempts.delete(ip); return false; }
  return rec.count >= 10;
}
function noteAttempt(ip) {
  const rec = attempts.get(ip);
  if (!rec || Date.now() - rec.first > 10 * 60 * 1000) attempts.set(ip, { first: Date.now(), count: 1 });
  else rec.count += 1;
}

async function getSettings() {
  const rows = await db.all('SELECT key, value FROM settings');
  const out = { ...DEFAULT_SETTINGS };
  for (const r of rows) out[r.key] = r.value;
  return out;
}
async function setSetting(key, value) {
  const existing = await db.one('SELECT key FROM settings WHERE key = $1', [key]);
  if (existing) await db.run('UPDATE settings SET value = $1 WHERE key = $2', [String(value), key]);
  else await db.run('INSERT INTO settings (key, value) VALUES ($1, $2)', [key, String(value)]);
}

function publicSettings(s) {
  return {
    storeName: s.store_name,
    tagline: s.tagline,
    deliveryFee: intOr(s.delivery_fee_paise),
    minOrder: intOr(s.min_order_paise),
    isOpen: s.is_open === '1',
    contactPhone: s.contact_phone,
    deliveryNote: s.delivery_note,
  };
}
function mapProduct(p) {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    price: intOr(p.price_paise),
    unit: p.unit,
    category: p.category,
    image: p.image,
    inStock: String(p.in_stock) === '1' || p.in_stock === true,
    sortOrder: intOr(p.sort_order),
  };
}
function newOrderNumber() {
  const d = new Date();
  const ymd = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${ymd}-${rand}`;
}
const wrap = (fn) => (req, res) => fn(req, res).catch((err) => {
  console.error(err);
  if (!res.headersSent) res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

/* ------------------------------ public API ------------------------------ */

app.get('/api/store', wrap(async (req, res) => {
  const [settings, products] = await Promise.all([
    getSettings(),
    db.all('SELECT * FROM products ORDER BY sort_order ASC, id ASC'),
  ]);
  res.json({
    settings: publicSettings(settings),
    products: products.map(mapProduct).filter((p) => p.inStock),
  });
}));

const orderHits = new Map();
function orderLimited(ip) {
  const nowMs = Date.now();
  const list = (orderHits.get(ip) || []).filter((t) => nowMs - t < 60 * 60 * 1000);
  orderHits.set(ip, list);
  return list.length >= 15;
}

app.post('/api/orders', wrap(async (req, res) => {
  const ip = req.ip || 'unknown';
  if (orderLimited(ip)) return res.status(429).json({ error: 'Too many orders from this device. Please try again later.' });
  const body = req.body || {};
  const customer = {
    name: str(body.name, 80),
    phone: str(body.phone, 20).replace(/[^\d+]/g, ''),
    building: str(body.building, 80),
    floor: str(body.floor, 30),
    houseNumber: str(body.houseNumber, 40),
    landmark: str(body.landmark, 120),
    note: text(body.note, 500),
  };
  if (!customer.name) return res.status(400).json({ error: 'Please enter your name.' });
  if (customer.phone.replace(/\D/g, '').length < 10) return res.status(400).json({ error: 'Please enter a valid 10-digit phone number.' });
  if (!customer.building) return res.status(400).json({ error: 'Please enter your building.' });
  if (!customer.houseNumber) return res.status(400).json({ error: 'Please enter your flat / house number.' });

  const lines = Array.isArray(body.items) ? body.items.slice(0, 60) : [];
  if (!lines.length) return res.status(400).json({ error: 'Your cart is empty.' });

  const settings = await getSettings();
  if (settings.is_open !== '1') return res.status(400).json({ error: 'The store is closed right now. Please try again later.' });

  const ids = [...new Set(lines.map((l) => intOr(l.id, 0)).filter(Boolean))];
  if (!ids.length) return res.status(400).json({ error: 'Your cart is empty.' });
  const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');
  const found = await db.all(`SELECT * FROM products WHERE id IN (${placeholders})`, ids);
  const byId = new Map(found.map((p) => [String(p.id), p]));

  const items = [];
  for (const l of lines) {
    const p = byId.get(String(intOr(l.id, 0)));
    if (!p) continue;
    if (!(String(p.in_stock) === '1' || p.in_stock === true)) continue;
    const qty = Math.min(Math.max(intOr(l.qty, 1), 1), 99);
    const price = intOr(p.price_paise);
    items.push({
      productId: p.id, name: p.name, unit: p.unit,
      price, qty, lineTotal: price * qty,
    });
  }
  if (!items.length) return res.status(400).json({ error: 'These items are no longer available. Please refresh and try again.' });

  const itemsTotal = items.reduce((s, i) => s + i.lineTotal, 0);
  const minOrder = intOr(settings.min_order_paise);
  if (minOrder > 0 && itemsTotal < minOrder) {
    return res.status(400).json({ error: `Minimum order is Rs ${(minOrder / 100).toFixed(0)}.` });
  }
  const deliveryFee = intOr(settings.delivery_fee_paise);
  const total = itemsTotal + deliveryFee;

  const orderNumber = newOrderNumber();
  const token = crypto.randomBytes(12).toString('hex');
  const ts = now();

  const orderId = await db.tx(async (t) => {
    const row = await t.one(
      `INSERT INTO orders (order_number, token, customer_name, phone, building, floor, house_number,
        landmark, note, items_total_paise, delivery_fee_paise, total_paise, payment_method, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [orderNumber, token, customer.name, customer.phone, customer.building, customer.floor,
        customer.houseNumber, customer.landmark, customer.note, itemsTotal, deliveryFee, total,
        'Cash on delivery', 'placed', ts, ts]
    );
    const id = row.id;
    for (const i of items) {
      await t.run(
        `INSERT INTO order_items (order_id, product_id, name, unit, price_paise, qty, line_total_paise)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, i.productId, i.name, i.unit, i.price, i.qty, i.lineTotal]
      );
    }
    return id;
  });

  orderHits.get(ip).push(Date.now());
  res.status(201).json({
    orderNumber, token,
    bill: {
      orderNumber, token, status: 'placed', createdAt: ts,
      customer, items, itemsTotal, deliveryFee, total,
      paymentMethod: 'Cash on delivery',
      paymentStatus: 'unpaid',
      paidAt: '',
      storeName: settings.store_name,
      deliveryNote: settings.delivery_note,
      contactPhone: settings.contact_phone,
    },
    orderId,
  });
}));

/* --------------------------- order helpers ------------------------------ */

function mapItem(i) {
  return {
    name: i.name, unit: i.unit, price: intOr(i.price_paise),
    qty: intOr(i.qty), lineTotal: intOr(i.line_total_paise),
  };
}
async function itemsByOrderIds(ids) {
  const map = new Map();
  if (!ids.length) return map;
  const ph = ids.map((_, i) => `$${i + 1}`).join(',');
  const items = await db.all(`SELECT * FROM order_items WHERE order_id IN (${ph}) ORDER BY id ASC`, ids);
  for (const it of items) {
    const key = String(it.order_id);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(mapItem(it));
  }
  return map;
}
function mapOrder(o, items) {
  return {
    id: o.id,
    orderNumber: o.order_number,
    token: o.token,
    status: o.status,
    paymentStatus: o.payment_status === 'paid' ? 'paid' : 'unpaid',
    paidAt: o.paid_at || '',
    createdAt: o.created_at,
    updatedAt: o.updated_at,
    customer: {
      name: o.customer_name, phone: o.phone, building: o.building,
      floor: o.floor, houseNumber: o.house_number, landmark: o.landmark, note: o.note,
    },
    items: items || [],
    itemsTotal: intOr(o.items_total_paise),
    deliveryFee: intOr(o.delivery_fee_paise),
    total: intOr(o.total_paise),
    paymentMethod: o.payment_method,
  };
}

app.get('/api/orders/:orderNumber', wrap(async (req, res) => {
  const orderNumber = str(req.params.orderNumber, 30);
  const token = str(req.query.token, 60);
  const order = await db.one('SELECT * FROM orders WHERE order_number = $1', [orderNumber]);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (!isVendor(req)) {
    const a = Buffer.from(token);
    const b = Buffer.from(String(order.token));
    if (!token || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(403).json({ error: 'This bill link is not valid.' });
    }
  }
  const items = await itemsByOrderIds([order.id]);
  const settings = await getSettings();
  const bill = mapOrder(order, items.get(String(order.id)));
  delete bill.id;
  res.json({
    bill: {
      ...bill,
      storeName: settings.store_name,
      deliveryNote: settings.delivery_note,
      contactPhone: settings.contact_phone,
    },
  });
}));

/* ------------------------------ vendor API ------------------------------ */

app.post('/api/vendor/login', wrap(async (req, res) => {
  const ip = req.ip || 'unknown';
  if (rateLimited(ip)) return res.status(429).json({ error: 'Too many attempts. Please wait 10 minutes.' });
  const supplied = String((req.body || {}).password || '');
  const ok = supplied.length === VENDOR_PASSWORD.length &&
    crypto.timingSafeEqual(Buffer.from(supplied.padEnd(64, '\0')), Buffer.from(VENDOR_PASSWORD.padEnd(64, '\0')));
  if (!ok) { noteAttempt(ip); return res.status(401).json({ error: 'Wrong password.' }); }
  attempts.delete(ip);
  const value = `vendor|${Date.now() + SESSION_HOURS * 3600 * 1000}`;
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(sign(value))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`);
  res.json({ ok: true, usingDefaultPassword: USING_DEFAULT_PASSWORD });
}));

app.post('/api/vendor/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
});

app.get('/api/vendor/me', (req, res) => {
  res.json({ signedIn: isVendor(req), usingDefaultPassword: USING_DEFAULT_PASSWORD });
});

app.get('/api/vendor/products', requireVendor, wrap(async (req, res) => {
  const rows = await db.all('SELECT * FROM products ORDER BY sort_order ASC, id ASC');
  res.json({ products: rows.map(mapProduct) });
}));

function productFields(body) {
  let image = typeof body.image === 'string' ? body.image.trim() : '';
  if (image && !/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(image)) image = '';
  if (image.length > 1200000) image = '';
  return {
    name: str(body.name, 80),
    description: text(body.description, 600),
    price_paise: paise(body.price),
    unit: str(body.unit, 30) || 'per kg',
    category: str(body.category, 40) || 'Fruits',
    image,
    in_stock: body.inStock === false ? 0 : 1,
    sort_order: intOr(body.sortOrder, 0),
  };
}

app.post('/api/vendor/products', requireVendor, wrap(async (req, res) => {
  const f = productFields(req.body || {});
  if (!f.name) return res.status(400).json({ error: 'Product name is required.' });
  if (f.price_paise <= 0) return res.status(400).json({ error: 'Please enter a price.' });
  const ts = now();
  const row = await db.one(
    `INSERT INTO products (name, description, price_paise, unit, category, image, in_stock, sort_order, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [f.name, f.description, f.price_paise, f.unit, f.category, f.image, f.in_stock, f.sort_order, ts, ts]
  );
  const created = await db.one('SELECT * FROM products WHERE id = $1', [row.id]);
  res.status(201).json({ product: mapProduct(created) });
}));

app.put('/api/vendor/products/:id', requireVendor, wrap(async (req, res) => {
  const id = intOr(req.params.id, 0);
  const existing = await db.one('SELECT * FROM products WHERE id = $1', [id]);
  if (!existing) return res.status(404).json({ error: 'Product not found.' });
  const f = productFields(req.body || {});
  if (!f.name) return res.status(400).json({ error: 'Product name is required.' });
  if (f.price_paise <= 0) return res.status(400).json({ error: 'Please enter a price.' });
  // keep the old photo when the editor did not send a new one
  const image = f.image || (req.body && req.body.image === '' ? '' : existing.image);
  await db.run(
    `UPDATE products SET name=$1, description=$2, price_paise=$3, unit=$4, category=$5, image=$6,
      in_stock=$7, sort_order=$8, updated_at=$9 WHERE id=$10`,
    [f.name, f.description, f.price_paise, f.unit, f.category, image, f.in_stock, f.sort_order, now(), id]
  );
  const updated = await db.one('SELECT * FROM products WHERE id = $1', [id]);
  res.json({ product: mapProduct(updated) });
}));

app.patch('/api/vendor/products/:id/stock', requireVendor, wrap(async (req, res) => {
  const id = intOr(req.params.id, 0);
  const inStock = (req.body || {}).inStock === false ? 0 : 1;
  await db.run('UPDATE products SET in_stock=$1, updated_at=$2 WHERE id=$3', [inStock, now(), id]);
  const updated = await db.one('SELECT * FROM products WHERE id = $1', [id]);
  if (!updated) return res.status(404).json({ error: 'Product not found.' });
  res.json({ product: mapProduct(updated) });
}));

app.delete('/api/vendor/products/:id', requireVendor, wrap(async (req, res) => {
  const id = intOr(req.params.id, 0);
  await db.run('DELETE FROM products WHERE id = $1', [id]);
  res.json({ ok: true });
}));

app.get('/api/vendor/orders', requireVendor, wrap(async (req, res) => {
  const status = str(req.query.status, 20);
  const payment = str(req.query.payment, 10);
  const where = [];
  const params = [];
  if (STATUSES.includes(status)) { params.push(status); where.push(`status = $${params.length}`); }
  if (payment === 'paid' || payment === 'unpaid') {
    params.push(payment); where.push(`payment_status = $${params.length}`);
    if (payment === 'unpaid') where.push(`status <> 'cancelled'`);
  }
  const sql = `SELECT * FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 500`;
  const rows = await db.all(sql, params);
  const items = await itemsByOrderIds(rows.map((r) => r.id));
  res.json({ orders: rows.map((o) => mapOrder(o, items.get(String(o.id)))) });
}));

app.patch('/api/vendor/orders/:id', requireVendor, wrap(async (req, res) => {
  const id = intOr(req.params.id, 0);
  const status = str((req.body || {}).status, 20);
  if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown status.' });
  const existing = await db.one('SELECT id FROM orders WHERE id = $1', [id]);
  if (!existing) return res.status(404).json({ error: 'Order not found.' });
  await db.run('UPDATE orders SET status=$1, updated_at=$2 WHERE id=$3', [status, now(), id]);
  const o = await db.one('SELECT * FROM orders WHERE id = $1', [id]);
  const items = await itemsByOrderIds([id]);
  res.json({ ok: true, order: mapOrder(o, items.get(String(id))) });
}));

app.patch('/api/vendor/orders/:id/payment', requireVendor, wrap(async (req, res) => {
  const id = intOr(req.params.id, 0);
  const body = req.body || {};
  if (typeof body.paid !== 'boolean') return res.status(400).json({ error: 'Send paid: true or false.' });
  const existing = await db.one('SELECT id FROM orders WHERE id = $1', [id]);
  if (!existing) return res.status(404).json({ error: 'Order not found.' });
  const ts = now();
  await db.run('UPDATE orders SET payment_status=$1, paid_at=$2, updated_at=$3 WHERE id=$4',
    [body.paid ? 'paid' : 'unpaid', body.paid ? ts : '', ts, id]);
  const o = await db.one('SELECT * FROM orders WHERE id = $1', [id]);
  const items = await itemsByOrderIds([id]);
  res.json({ ok: true, order: mapOrder(o, items.get(String(id))) });
}));

app.get('/api/vendor/stats', requireVendor, wrap(async (req, res) => {
  // "today" in the vendor's timezone (defaults to India)
  const tz = process.env.STORE_TIMEZONE || 'Asia/Kolkata';
  const dayOf = (iso) => new Date(iso).toLocaleDateString('en-CA', { timeZone: tz });
  const today = dayOf(new Date().toISOString());
  const all = await db.all('SELECT status, payment_status, total_paise, created_at FROM orders');
  const live = all.filter((o) => o.status !== 'cancelled');
  const sum = (rows) => rows.reduce((s, o) => s + intOr(o.total_paise), 0);
  const todays = live.filter((o) => dayOf(o.created_at) === today);
  const paid = live.filter((o) => o.payment_status === 'paid');
  const unpaid = live.filter((o) => o.payment_status !== 'paid');
  res.json({
    stats: {
      ordersToday: todays.length,
      revenueToday: sum(todays),
      pending: live.filter((o) => ['placed', 'confirmed', 'out_for_delivery'].includes(o.status)).length,
      delivered: live.filter((o) => o.status === 'delivered').length,
      ordersTotal: live.length,
      revenueTotal: sum(live),
      collected: sum(paid),
      outstanding: sum(unpaid),
      unpaidCount: unpaid.length,
      deliveredUnpaid: unpaid.filter((o) => o.status === 'delivered').length,
    },
  });
}));

app.get('/api/vendor/settings', requireVendor, wrap(async (req, res) => {
  const s = await getSettings();
  res.json({ settings: publicSettings(s) });
}));

app.put('/api/vendor/settings', requireVendor, wrap(async (req, res) => {
  const b = req.body || {};
  if (b.storeName !== undefined) await setSetting('store_name', str(b.storeName, 60) || 'Fresh Picks');
  if (b.tagline !== undefined) await setSetting('tagline', str(b.tagline, 140));
  if (b.deliveryFee !== undefined) await setSetting('delivery_fee_paise', paise(b.deliveryFee));
  if (b.minOrder !== undefined) await setSetting('min_order_paise', paise(b.minOrder));
  if (b.isOpen !== undefined) await setSetting('is_open', b.isOpen ? '1' : '0');
  if (b.contactPhone !== undefined) await setSetting('contact_phone', str(b.contactPhone, 20));
  if (b.deliveryNote !== undefined) await setSetting('delivery_note', str(b.deliveryNote, 200));
  const s = await getSettings();
  res.json({ settings: publicSettings(s) });
}));

app.get('/api/vendor/orders.csv', requireVendor, wrap(async (req, res) => {
  const rows = await db.all('SELECT * FROM orders ORDER BY id DESC');
  const items = await itemsByOrderIds(rows.map((r) => r.id));
  // Quote every cell and neutralise spreadsheet formulas (CSV injection)
  const esc = (v) => {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const head = ['Order', 'Placed at', 'Delivery status', 'Payment status', 'Paid at', 'Customer name', 'Phone',
    'Building', 'Floor', 'Flat/House', 'Landmark', 'Note', 'Items', 'Items total', 'Delivery fee', 'Total', 'Payment method'];
  const lines = [head.map(esc).join(',')];
  for (const o of rows) {
    const list = (items.get(String(o.id)) || [])
      .map((i) => `${i.qty} x ${i.name} (${i.unit}) @ ${(i.price / 100).toFixed(2)}`).join('; ');
    lines.push([
      o.order_number, o.created_at, o.status, o.payment_status || 'unpaid', o.paid_at || '',
      o.customer_name, o.phone, o.building, o.floor, o.house_number, o.landmark, o.note, list,
      (intOr(o.items_total_paise) / 100).toFixed(2),
      (intOr(o.delivery_fee_paise) / 100).toFixed(2),
      (intOr(o.total_paise) / 100).toFixed(2),
      o.payment_method,
    ].map(esc).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="orders.csv"');
  res.send('﻿' + lines.join('\n'));
}));

/* -------------------------------- pages --------------------------------- */

app.get('/vendor', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'vendor.html')));
app.get('/healthz', (req, res) => res.json({ ok: true }));
app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found.' });
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

init().then(() => {
  app.listen(PORT, () => {
    console.log(`Store running on http://localhost:${PORT}`);
    console.log(`Vendor panel:    http://localhost:${PORT}/vendor`);
    console.log(`Database:        ${db.isPg ? 'Postgres (DATABASE_URL)' : 'local SQLite file'}`);
    if (USING_DEFAULT_PASSWORD) console.log('WARNING: VENDOR_PASSWORD is not set. Using default "admin1234" - set it before sharing the link.');
    if (!process.env.SESSION_SECRET) console.log('Note: SESSION_SECRET not set, vendor sessions reset on restart.');
  });
}).catch((err) => {
  console.error('Failed to start:', err);
  process.exit(1);
});
