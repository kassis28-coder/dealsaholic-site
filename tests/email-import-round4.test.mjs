import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Round 4: preview isolation + payload limits.
// - Background payload cap is 256 KB (Netlify docs), so the complete email
//   must arrive via the synchronous intake endpoint (6 MB) and be stored.
// - EMAIL_IMPORT_STORE_PREFIX namespaces every email-pipeline store away
//   from production (Blobs getStore is site-scoped; previews share prod).
// - Missing/embedded images: parser leaves image empty for enrichment,
//   never borrows a neighbouring product's image.

process.env.EMAIL_IMPORT_TOKEN = 'test-token-round4-0123456789abcdef';

function makeStores() {
  const stores = new Map();
  const getStore = (name) => {
    const key = typeof name === 'string' ? name : name.name;
    if (!stores.has(key)) stores.set(key, new Map());
    const map = stores.get(key);
    return {
      async get(id, options) {
        const v = map.get(id);
        if (v === undefined) return null;
        return options?.type === 'json' && typeof v === 'string' ? JSON.parse(v) : v;
      },
      async set(id, value, options) {
        if (options?.onlyIfNew && map.has(id)) return { modified: false };
        if (options?.onlyIfMatch !== undefined) {
          const cur = map.get(id);
          const etag = cur === undefined ? null : JSON.stringify(cur).length + ':' + String(cur).slice(0, 8);
          if (options.onlyIfMatch !== etag && !(options.onlyIfMatch === null && cur === undefined)) return { modified: false };
        }
        map.set(id, value);
        return { modified: true, etag: JSON.stringify(value).length + ':' + String(value).slice(0, 8) };
      },
      async setJSON(id, value) { map.set(id, structuredClone(value)); return { modified: true }; },
      async delete(id) { map.delete(id); },
      async getWithMetadata(id, options) {
        const v = map.get(id);
        if (v === undefined) return null;
        const data = options?.type === 'json' && typeof v === 'string' ? JSON.parse(v) : v;
        return { data, etag: JSON.stringify(v).length + ':' + String(v).slice(0, 8), metadata: {} };
      },
    };
  };
  return { stores, getStore };
}

async function loadModule(file, mocks, extra = {}) {
  let source = await readFile(resolve(file), 'utf8');
  source = source
    .replace("import { isProductImageUrl, resolveEmailImage } from './lib/email-image-fallback.mjs';", `const { isProductImageUrl, resolveEmailImage } = await import(${JSON.stringify(pathToFileURL(resolve('netlify/functions/lib/email-image-fallback.mjs')).href)});`)
    .replace('import { getStore } from "@netlify/blobs";', 'const getStore = globalThis.__r4.getStore;')
    .replace("import { getStore } from '@netlify/blobs';", 'const getStore = globalThis.__r4.getStore;')
    .replace("import { createHash } from 'node:crypto';", "const { createHash } = await import('node:crypto');")
    .replace("import { timingSafeEqual } from 'node:crypto';", "const { timingSafeEqual } = await import('node:crypto');")
    .replace("import { planEmail, nextBatch, applyResults, complete } from './lib/email-queue-plan.mjs';",
      `const { planEmail, nextBatch, applyResults, complete } = await import(${JSON.stringify(pathToFileURL(resolve('netlify/functions/lib/email-queue-plan.mjs')).href)});`)
    .replace("import { emailStoreName } from './submit-email-deal.mjs';",
      'const emailStoreName = globalThis.__r4.emailStoreName;')
    .replaceAll('console.', 'globalThis.__r4.console.');
  globalThis.__r4 = { ...mocks, console: { log() {}, warn() {} }, ...extra };
  return import(`data:text/javascript;base64,${Buffer.from(source + (typeof extra === 'string' ? extra : '')).toString('base64')}#${Math.random()}`);
}

function products(n, padKb = 0) {
  const pad = padKb ? `<!--${'x'.repeat(padKb * 1024)}-->` : '';
  return Array.from({ length: n }, (_, i) => {
    const asin = `B${String(i + 1).padStart(9, '0')}`;
    return `${pad}<div><a href="https://www.amazon.com/dp/${asin}"><img src="https://m.media-amazon.com/images/I/p${i + 1}.jpg"></a>` +
      `<p>#${i + 1} 50% off Product Item ${i + 1}</p><p>Code: SAVE${String(i + 1).padStart(4, '0')}</p>` +
      `<p>10.00 (Reg. 20.00)</p><p>End Date: 2027-12-31</p></div>`;
  }).join('\n');
}

test('intake stores a >256KB complete email; background empty body processes it; payload deleted after job creation', async () => {
  const mocks = makeStores();
  const importer = await loadModule('netlify/functions/submit-email-deal.mjs', mocks);
  mocks.emailStoreName = importer.emailStoreName;
  const intake = await loadModule('netlify/functions/email-import-intake.mjs', mocks);
  globalThis.fetch = async (url) => {
    const asin = String(url).match(/\/dp\/([A-Z0-9]{10})/)?.[1] || 'B000000001';
    return new Response(`<span id="productTitle">Product ${Number(asin.slice(-3)) || 1} Item</span><img id="landingImage" data-old-hires="https://m.media-amazon.com/images/I/${asin}.jpg">`, { status: 200 });
  };
  const jobId = 'e'.repeat(64);
  const textBody = Array.from({ length: 60 }, (_, i) => `#${i + 1}\n50% off Product Item ${i + 1}\nCode: SAVE${String(i + 1).padStart(4, '0')}\n10.00(Reg.20.00)\nhttps://www.amazon.com/dp/B${String(i + 1).padStart(9, '0')}\nEnd Date: 2027-12-31`).join('\n\n');
  const payload = JSON.stringify({ htmlBody: `<html><body>${products(60, 6)}</body></html>`, textBody });
  assert.ok(Buffer.byteLength(payload) > 256 * 1024, 'payload must exceed the 256KB background cap');
  assert.ok(Buffer.byteLength(payload) < 6 * 1024 * 1024, 'payload must fit the 6MB sync intake cap');
  const headers = { authorization: `Bearer ${process.env.EMAIL_IMPORT_TOKEN}`, 'content-type': 'application/json' };
  const url = `https://preview.example/api/email-import-intake?job=${jobId}`;

  const unauth = await intake.default(new Request(url, { method: 'POST', body: payload }));
  assert.equal(unauth.status, 401);

  const res = await intake.default(new Request(url, { method: 'POST', headers, body: payload }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).stored, true);

  // Idempotent retry: first payload wins, never overwritten.
  const again = await intake.default(new Request(url, { method: 'POST', headers, body: JSON.stringify({ textBody: 'different' }) }));
  assert.equal((await again.json()).alreadyStored, true);

  // Background invocation carries ONLY an empty body (256KB-safe).
  let result = await importer.processEmailImportBatch({ json: async () => ({}) }, jobId);
  assert.equal(mocks.stores.get('email-import-jobs').has('payload-' + jobId), false, 'payload deleted after job creation');
  while (result.continue) result = await importer.processEmailImportBatch({ json: async () => ({}) }, jobId, { now: Date.now() + (result.batch + 1) * 13 * 60_000 });
  assert.equal(result.state, 'completed');
  assert.equal(result.summary.saved, 60);
});

test('intake rejects oversized payloads with 413', async () => {
  const mocks = makeStores();
  const importer = await loadModule('netlify/functions/submit-email-deal.mjs', mocks);
  mocks.emailStoreName = importer.emailStoreName;
  const intake = await loadModule('netlify/functions/email-import-intake.mjs', mocks);
  const headers = { authorization: `Bearer ${process.env.EMAIL_IMPORT_TOKEN}`, 'content-type': 'application/json' };
  const big = JSON.stringify({ htmlBody: 'x'.repeat(5_600_000) });
  const res = await intake.default(new Request(`https://preview.example/api/email-import-intake?job=${'f'.repeat(64)}`, { method: 'POST', headers, body: big }));
  assert.equal(res.status, 413);
});

test('EMAIL_IMPORT_STORE_PREFIX namespaces every email-pipeline store; unset = production names', async () => {
  const mocks = makeStores();
  const importer = await loadModule('netlify/functions/submit-email-deal.mjs', mocks);
  delete process.env.EMAIL_IMPORT_STORE_PREFIX;
  assert.equal(importer.emailStoreName('submissions'), 'submissions');
  process.env.EMAIL_IMPORT_STORE_PREFIX = 'preview-';
  try {
    assert.equal(importer.emailStoreName('submissions'), 'preview-submissions');
    assert.equal(importer.emailStoreName('email-import-jobs'), 'preview-email-import-jobs');
    assert.equal(importer.emailStoreName('email-import-receipts'), 'preview-email-import-receipts');
    globalThis.fetch = async () => new Response('<span id="productTitle">Product 1 Item</span>', { status: 200 });
    const jobId = 'a'.repeat(63) + '1';
    const text = '#1\n50% off Product Item 1\nCode: SAVE0001\n10.00(Reg.20.00)\nhttps://www.amazon.com/dp/B000000001\nEnd Date: 2027-12-31';
    const result = await importer.processEmailImportBatch({ json: async () => ({ textBody: text }) }, jobId);
    assert.equal(result.state, 'completed');
    assert.ok(mocks.stores.has('preview-submissions'), 'writes went to preview store');
    assert.equal(mocks.stores.has('submissions'), false, 'production submissions store untouched');
    assert.equal(mocks.stores.has('email-import-jobs'), false, 'production jobs store untouched');
  } finally {
    delete process.env.EMAIL_IMPORT_STORE_PREFIX;
  }
});

test('missing/embedded images: parser leaves image empty, never borrows neighbour image, codes/prices intact', async () => {
  const mocks = makeStores();
  const importer = await loadModule('netlify/functions/submit-email-deal.mjs', mocks);
  // Realistic seller-card HTML: product 1 CDN image, product 2 embedded
  // cid: image (unusable), product 3 no image at all, product 4 data-src.
  const html = `<html><body>
    <div><a href="https://www.amazon.com/dp/B0AAAAAAA1"><img src="https://m.media-amazon.com/images/I/one.jpg"></a>
    <p>#1 50% off Alpha Widget</p><p>Code: ALPHA001</p><p>11.00 (Reg. 22.00)</p><p>End Date: 2027-12-31</p></div>
    <div><a href="https://www.amazon.com/dp/B0AAAAAAA2"><img src="cid:embedded-image-2"></a>
    <p>#2 40% off Beta Gadget</p><p>Code: BETA0002</p><p>12.00 (Reg. 20.00)</p><p>End Date: 2027-12-31</p></div>
    <div><a href="https://www.amazon.com/dp/B0AAAAAAA3">Gamma Tool</a>
    <p>#3 30% off Gamma Tool</p><p>Code: GAMMA003</p><p>13.00 (Reg. 19.00)</p><p>End Date: 2027-12-31</p></div>
    <div><a href="https://www.amazon.com/dp/B0AAAAAAA4"><img data-src="https://m.media-amazon.com/images/I/four.jpg" src="https://example.com/spacer.gif"></a>
    <p>#4 20% off Delta Device</p><p>Code: DELTA004</p><p>14.00 (Reg. 18.00)</p><p>End Date: 2027-12-31</p></div>
  </body></html>`;
  const cards = importer.extractCardImages(html);
  assert.equal(cards.get('B0AAAAAAA1'), 'https://m.media-amazon.com/images/I/one.jpg');
  assert.equal(cards.has('B0AAAAAAA2'), false, 'embedded cid: image rejected');
  assert.equal(cards.has('B0AAAAAAA3'), false, 'missing image stays missing');
  assert.equal(cards.get('B0AAAAAAA4'), 'https://m.media-amazon.com/images/I/four.jpg');
  const text = ['#1 50% off Alpha Widget','Code: ALPHA001','11.00(Reg.22.00)','https://www.amazon.com/dp/B0AAAAAAA1','End Date: 2027-12-31','',
    '#2 40% off Beta Gadget','Code: BETA0002','12.00(Reg.20.00)','https://www.amazon.com/dp/B0AAAAAAA2','End Date: 2027-12-31','',
    '#3 30% off Gamma Tool','Code: GAMMA003','13.00(Reg.19.00)','https://www.amazon.com/dp/B0AAAAAAA3','End Date: 2027-12-31','',
    '#4 20% off Delta Device','Code: DELTA004','14.00(Reg.18.00)','https://www.amazon.com/dp/B0AAAAAAA4','End Date: 2027-12-31'].join('\n');
  const { drafts } = await importer.extractAllProducts(html, text, '');
  const byAsin = new Map(drafts.map(d => [d.asin, d]));
  assert.equal(byAsin.size, 4, JSON.stringify(drafts.map(d => d.asin)));
  assert.match(byAsin.get('B0AAAAAAA1').imageUrl || '', /one\.jpg/);
  assert.ok(!byAsin.get('B0AAAAAAA2').imageUrl, 'no borrowed image for embedded case');
  assert.ok(!byAsin.get('B0AAAAAAA3').imageUrl, 'no borrowed image for missing case');
  assert.match(byAsin.get('B0AAAAAAA4').imageUrl || '', /four\.jpg/);
  assert.equal(byAsin.get('B0AAAAAAA2').discountCode, 'BETA0002');
  assert.equal(byAsin.get('B0AAAAAAA3').discountCode, 'GAMMA003');
});


test('same-ASIN saved image rescues a new offer when Amazon is unavailable', async () => {
  const mocks = makeStores();
  const importer = await loadModule('netlify/functions/submit-email-deal.mjs', mocks,
    '\nexport { saveDraft, loadExistingDedupKeys };');
  const store = mocks.getStore('submissions');
  const asin = 'B0HKWR39D9';
  const image = 'https://m.media-amazon.com/images/I/81iX+5sa7vL._SL1000_.jpg';
  await store.set('old', JSON.stringify({asin, image, productUrl:'https://www.amazon.com/dp/'+asin, discountCode:'OLD123'}));
  const cache = {};
  await importer.loadExistingDedupKeys(store, ['old'], cache, new Set([asin]));
  assert.equal(cache[asin], image);
  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response('Unavailable', {status:503});
  try {
    const record = await importer.saveDraft({asin, amazonUrl:'https://www.amazon.com/dp/'+asin,
      productName:'Cotton Dress', discountCode:'NEW123', imageUrl:'https://www.amazon.com/dp/'+asin},
      store, [], [], [], new Set(), cache);
    assert.ok(record.image.startsWith('https://m.media-amazon.com/images/I/'));
  } finally { globalThis.fetch = previous; }
});

test('missing or invalid product image is saved to Pending Review when Amazon is down', async () => {
  const mocks = makeStores();
  const importer = await loadModule('netlify/functions/submit-email-deal.mjs', mocks,
    '\nexport { saveDraft };');
  const store = mocks.getStore('submissions');
  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response('Unavailable', {status:503});
  try {
    const asin = 'B0HKWR39D9';
    const ids = [];
    const record = await importer.saveDraft({
      asin, amazonUrl:'https://www.amazon.com/dp/'+asin, productName:'Cotton Dress',
      discountCode:'NEW123', dealPrice:'10.00', imageUrl:'https://www.amazon.com/dp/'+asin
    }, store, [], ids, [], new Set(), {});
    assert.equal(record.status, 'pending');
    assert.equal(record.image, null);
    assert.match(record.reviewReason, /missing image/);
    assert.equal(ids.length, 1);
    assert.equal((await store.get(ids[0], {type:'json'})).status, 'pending');
  } finally { globalThis.fetch = previous; }
});
