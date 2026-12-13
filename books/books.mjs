// Pulls what the stores paid for each game, month by month, into a JSON file that GitMobile's Business screen reads:
//   node tools/books.mjs auto/sales.json
// Apple: the monthly Sales summary report (needs ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8 and the APPLE_VENDOR_NUMBER
//   variable; the key needs the Admin, Finance or Sales role). Amounts are what Apple keeps for you after its cut,
//   turned into US dollars at that month's exchange rates, so they are close to, not exactly, what Apple pays.
// Google: the monthly earnings files in Play Console's reports bucket (needs PLAY_SERVICE_ACCOUNT_JSON, with "View
//   financial data" in Play Console, and the GOOGLE_REPORTS_BUCKET variable). Amounts are in your payout currency.
// Games are matched by their short name: Apple's SKU (or the app it belongs to) and the end of Google's package name.
// Months already in the file are fetched again only for the last two months, when late changes still come in.
import { createPrivateKey, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';

const env = process.env;
const ASC = env.ASC_BASE || 'https://api.appstoreconnect.apple.com';
const GCS = env.GCS_BASE || 'https://storage.googleapis.com';
const FX = env.FX_BASE || 'https://api.frankfurter.app';
const OUT = process.argv[2] || 'auto/sales.json';
const MONTHS_BACK = +(env.BOOKS_MONTHS || 13);

const b64u = (b) => Buffer.from(b).toString('base64url');
const jwt = (header, payload, key, alg) => {
  const data = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  const sig = sign('sha256', Buffer.from(data), alg === 'ES256' ? { key: createPrivateKey(key), dsaEncoding: 'ieee-p1363' } : createPrivateKey(key));
  return `${data}.${b64u(sig)}`;
};
const round2 = (n) => Math.round(n * 100) / 100;

// the months to look at: finished months only, newest first
function months() {
  const out = [], d = new Date();
  d.setUTCDate(1);
  for (let i = 1; i <= MONTHS_BACK; i++) {
    const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1));
    out.push(`${m.getUTCFullYear()}-${String(m.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return out;
}
const old = (() => { try { return existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : {}; } catch { return {}; } })();
const needed = (store) => {
  const all = months(), have = old[store]?.months || {};
  return all.filter((m, i) => i < 2 || !(m in have));
};

// tab- or comma-separated text → rows of objects keyed by the header
function table(text, sep) {
  const rows = [];
  if (sep === '\t') {
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    const head = lines.shift()?.split('\t') || [];
    for (const l of lines) { const c = l.split('\t'); rows.push(Object.fromEntries(head.map((h, i) => [h.trim(), (c[i] ?? '').trim()]))); }
    return rows;
  }
  const cells = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; continue; }
    if (ch === '"') q = true;
    else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cur); cur = ''; if (row.some((x) => x !== '')) cells.push(row); row = []; }
    else cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); if (row.some((x) => x !== '')) cells.push(row); }
  const head = (cells.shift() || []).map((h) => h.replace(/^﻿/, '').trim());
  for (const c of cells) rows.push(Object.fromEntries(head.map((h, i) => [h, (c[i] ?? '').trim()])));
  return rows;
}
// the first file in a zip
function unzipFirst(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not a zip file');
  const cd = buf.readUInt32LE(e + 16);
  if (buf.readUInt32LE(cd) !== 0x02014b50) throw new Error('broken zip file');
  const method = buf.readUInt16LE(cd + 10), size = buf.readUInt32LE(cd + 20), local = buf.readUInt32LE(cd + 42);
  const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
  const data = buf.subarray(start, start + size);
  return method === 8 ? inflateRawSync(data) : Buffer.from(data);
}

// ---- exchange rates (per month, cached) ----
const fx = new Map();
async function toUSD(amount, cur, month) {
  if (!amount || cur === 'USD') return { usd: amount, estimated: false };
  const key = `${cur}/${month}`;
  if (!fx.has(key)) {
    let rate = null;
    try {
      const r = await fetch(`${FX}/${month}-15?from=${encodeURIComponent(cur)}&to=USD`);
      if (r.ok) rate = (await r.json()).rates?.USD ?? null;
    } catch {}
    fx.set(key, rate);
  }
  const rate = fx.get(key);
  return rate == null ? { usd: null, estimated: true } : { usd: amount * rate, estimated: true };
}

// ---- Apple ----
async function apple() {
  if (!env.ASC_KEY_ID || !env.ASC_ISSUER_ID || !env.ASC_KEY_P8) return { skipped: 'Add ASC_KEY_ID, ASC_ISSUER_ID and ASC_KEY_P8 to this repository (GitMobile → Business → Automatic earnings).' };
  if (!env.APPLE_VENDOR_NUMBER) return { skipped: 'Add the APPLE_VENDOR_NUMBER variable (GitMobile → Business → Automatic earnings).' };
  const now = Math.floor(Date.now() / 1000);
  const token = jwt({ alg: 'ES256', kid: env.ASC_KEY_ID, typ: 'JWT' }, { iss: env.ASC_ISSUER_ID, iat: now, exp: now + 1100, aud: 'appstoreconnect-v1' }, env.ASC_KEY_P8, 'ES256');
  const out = { months: { ...(old.apple?.months || {}) } }, notes = [];
  for (const m of needed('apple')) {
    let r, text = null;
    for (const version of ['1_1', '1_0']) {
      const q = new URLSearchParams({ 'filter[frequency]': 'MONTHLY', 'filter[reportType]': 'SALES', 'filter[reportSubType]': 'SUMMARY', 'filter[vendorNumber]': env.APPLE_VENDOR_NUMBER, 'filter[reportDate]': m, 'filter[version]': version });
      r = await fetch(`${ASC}/v1/salesReports?${q}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/a-gzip' } });
      if (r.ok) { text = gunzipSync(Buffer.from(await r.arrayBuffer())).toString('utf8'); break; }
      if (r.status !== 400) break;               // 400: try the older report version
    }
    if (text == null) {
      const body = (await r.text()).slice(0, 300);
      if (r.status === 404) { out.months[m] = {}; continue; }           // no sales that month (or none yet)
      if (r.status === 401 || r.status === 403) throw new Error(`App Store Connect said ${r.status}: the key needs the Admin, Finance or Sales role to read sales reports, and the vendor number must be yours. ${body}`);
      throw new Error(`App Store Connect said ${r.status} for ${m}: ${body}`);
    }
    const games = {};
    for (const row of table(text, '\t')) {
      const units = +row.Units || 0, per = +row['Developer Proceeds'] || 0, cur = row['Currency of Proceeds'] || 'USD';
      if (!per || !units) continue;                // free downloads and updates
      const game = (row['Parent Identifier'] || row.SKU || row.Title || 'unknown').trim();
      const { usd, estimated } = await toUSD(per * units, cur, m);
      const g = games[game] ||= { units: 0, amount: 0, estimated: false, title: row['Parent Identifier'] ? '' : row.Title || '' };
      g.units += units;
      if (usd == null) { g.estimated = true; notes.push(`No ${cur} exchange rate for ${m}: those sales are left out.`); continue; }
      g.amount += usd; g.estimated ||= estimated;
    }
    for (const g of Object.values(games)) g.amount = round2(g.amount);
    out.months[m] = games;
  }
  if (notes.length) out.note = [...new Set(notes)].join(' ');
  return out;
}

// ---- Google ----
async function google() {
  if (!env.PLAY_SERVICE_ACCOUNT_JSON) return { skipped: 'Add PLAY_SERVICE_ACCOUNT_JSON to this repository (GitMobile → Business → Automatic earnings).' };
  if (!env.GOOGLE_REPORTS_BUCKET) return { skipped: 'Add the GOOGLE_REPORTS_BUCKET variable (GitMobile → Business → Automatic earnings).' };
  const bucket = env.GOOGLE_REPORTS_BUCKET.replace(/^gs:\/\//, '').split('/')[0].trim();
  const sa = JSON.parse(env.PLAY_SERVICE_ACCOUNT_JSON);
  const now = Math.floor(Date.now() / 1000), aud = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const assertion = jwt({ alg: 'RS256', typ: 'JWT' }, { iss: sa.client_email, scope: 'https://www.googleapis.com/auth/devstorage.read_only', aud, iat: now, exp: now + 3000 }, sa.private_key, 'RS256');
  const t = await fetch(env.PLAY_TOKEN_URL || aud, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${assertion}` });
  if (!t.ok) throw new Error(`Google sign-in said ${t.status}: ${(await t.text()).slice(0, 300)}`);
  const auth = { Authorization: `Bearer ${(await t.json()).access_token}` };
  const out = { months: { ...(old.google?.months || {}) } }, notes = [];
  for (const m of needed('google')) {
    const prefix = `earnings/earnings_${m.replace('-', '')}`;
    const l = await fetch(`${GCS}/storage/v1/b/${encodeURIComponent(bucket)}/o?prefix=${encodeURIComponent(prefix)}`, { headers: auth });
    if (!l.ok) {
      const body = (await l.text()).slice(0, 300);
      if (l.status === 403 || l.status === 401) throw new Error(`Google Cloud Storage said ${l.status}: in Play Console → Users and permissions, give the service account "View financial data", and check the bucket name. ${body}`);
      throw new Error(`Google Cloud Storage said ${l.status} for ${m}: ${body}`);
    }
    const items = ((await l.json()).items || []).map((x) => x.name);
    const games = {};
    for (const name of items) {
      const f = await fetch(`${GCS}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}?alt=media`, { headers: auth });
      if (!f.ok) throw new Error(`Couldn't download ${name}: ${f.status}`);
      const buf = Buffer.from(await f.arrayBuffer());
      const csv = (name.endsWith('.zip') ? unzipFirst(buf) : buf).toString('utf8');
      for (const row of table(csv, ',')) {
        const pkg = row['Product id'] || row['Product ID'] || '';
        if (!pkg) continue;
        const game = pkg.split('.').pop();
        const g = games[game] ||= { units: 0, amount: 0, estimated: false, currency: row['Merchant Currency'] || '' };
        const amt = parseFloat(String(row['Amount (Merchant Currency)'] || '0').replace(/,/g, '')) || 0;
        g.amount += amt;
        if (row['Transaction Type'] === 'Charge') g.units += 1;
        if (row['Transaction Type'] === 'Charge refund') g.units -= 1;
        if (row['Merchant Currency'] && row['Merchant Currency'] !== 'USD') { g.estimated = true; notes.push(`Google pays you in ${row['Merchant Currency']}; amounts are in that currency.`); }
      }
    }
    for (const g of Object.values(games)) g.amount = round2(g.amount);
    // the file for a month appears a few days after it ends: keep the month open until then
    if (items.length || months().indexOf(m) > 0) out.months[m] = games;
  }
  if (notes.length) out.note = [...new Set(notes)].join(' ');
  return out;
}

const result = { checkedAt: new Date().toISOString() };
for (const [k, f] of [['apple', apple], ['google', google]]) {
  try { result[k] = await f(); } catch (e) { result[k] = { months: old[k]?.months || {}, error: e.message }; }
}
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ checkedAt: result.checkedAt, apple: result.apple.error || result.apple.skipped || `${Object.keys(result.apple.months || {}).length} months`, google: result.google.error || result.google.skipped || `${Object.keys(result.google.months || {}).length} months` }, null, 2));
