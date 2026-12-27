import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

// Round 3: CAS concurrency (two simultaneous writers), Admin compatibility.
// Mock store implements Netlify Blobs v10 conditional-write semantics:
// set(key, data, {onlyIfNew}) / {onlyIfMatch: etag} -> {modified, etag},
// with artificial async delays so concurrent writers truly interleave.
const tick = () => new Promise(r => setTimeout(r, Math.random() * 4));

function makeStores() {
  const stores = new Map();
  const getStore = (name) => {
    const key = typeof name === 'string' ? name : name.name;
    if (!stores.has(key)) stores.set(key, new Map()); // key -> {value, etag}
    const map = stores.get(key);
    const etagOf = (v) => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');
    return {
      _map: map,
      async get(id, options) {
        await tick();
        const entry = map.get(id);
        if (!entry) return null;
        return options?.type === 'json' && typeof entry.value === 'string' ? JSON.parse(entry.value) : entry.value;
      },
      async getWithMetadata(id, options) {
        await tick();
        const entry = map.get(id);
        if (!entry) return null;
        const data = options?.type === 'json' && typeof entry.value === 'string' ? JSON.parse(entry.value) : entry.value;
        return { data, etag: entry.etag, metadata: {} };
      },
      async set(id, value, options = {}) {
        await tick();
        const entry = map.get(id);
        if (options.onlyIfNew && entry) return { modified: false };
        if (options.onlyIfMatch && (!entry || entry.etag !== options.onlyIfMatch)) return { modified: false };
        const etag = etagOf(value) + ':' + Math.random();
        map.set(id, { value, etag });
        return { modified: true, etag };
      },
      async setJSON(id, value, options = {}) {
        return this.set(id, structuredClone(value), options);
      },
      async delete(id) { await tick(); map.delete(id); },
    };
  };
  return { stores, getStore };
}

let loadSeq = 0;
async function loadModule(file, mocks, extra = '') {
  const ns = '__r3_' + (++loadSeq);
  let source = await readFile(resolve(file), 'utf8');
  source = source
    .replace("import { isProductImageUrl, resolveEmailImage } from './lib/email-image-fallback.mjs';", `const { isProductImageUrl, resolveEmailImage } = await import(${JSON.stringify(pathToFileURL(resolve('netlify/functions/lib/email-image-fallback.mjs')).href)});`)
    .replace(/import \{ getStore \} from ["']@netlify\/blobs["'];/, `const getStore = globalThis.${ns}.getStore;`)
    .replace("import { createHash } from 'node:crypto';", "const { createHash } = await import('node:crypto');")
    .replace("import { planEmail, nextBatch, applyResults, complete } from './lib/email-queue-plan.mjs';",
      `const { planEmail, nextBatch, applyResults, complete } = await import(${JSON.stringify(pathToFileURL(resolve('netlify/functions/lib/email-queue-plan.mjs')).href)});`)
    .replaceAll('console.', `globalThis.${ns}.console.`);
  globalThis[ns] = mocks;
  return import(`data:text/javascript;base64,${Buffer.from(source + extra).toString('base64')}`);
}

function products(start, count) {
  return Array.from({ length: count }, (_, i) => {
    const n = start + i;
    const asin = `B${String(n).padStart(9, '0')}`;
    return `#${i + 1}\n50% off Product Item ${n}\n50% off Code: SAVE${String(n).padStart(4, '0')}\n10.00(Reg.20.00)\nhttps://www.amazon.com/dp/${asin}\nEnd Date: 2027-12-31`;
  }).join('\n\n');
}

function setupFetch() {
  globalThis.fetch = async (url) => {
    await tick();
    const asin = String(url).match(/\/dp\/([A-Z0-9]{10})/)?.[1] || 'B000000001';
    return new Response(`<span id="productTitle">Product ${Number(asin.slice(-3)) || 1} Item</span><img id="landingImage" data-old-hires="https://m.media-amazon.com/images/I/${asin}.jpg">`, { status: 200 });
  };
}

test('two simultaneous CAS index writers with different products lose neither', async () => {
  const mocks = { ...makeStores(), console: { log() {}, warn() {} } };
  setupFetch();
  const importer = await loadModule('netlify/functions/submit-email-deal.mjs', mocks);
  const submissions = mocks.getStore('submissions');
  await submissions.set('index', JSON.stringify(['pre-existing']));
  // Force contention: both merges read the same etag before either writes.
  await Promise.all([
    importer.mergeSubmissionsIndex(submissions, ['writer-a-1', 'writer-a-2']),
    importer.mergeSubmissionsIndex(submissions, ['writer-b-1', 'writer-b-2']),
    importer.mergeSubmissionsIndex(submissions, ['writer-c-1']),
  ]);
  const index = await submissions.get('index', { type: 'json' });
  for (const id of ['pre-existing', 'writer-a-1', 'writer-a-2', 'writer-b-1', 'writer-b-2', 'writer-c-1']) {
    assert.ok(index.includes(id), `index lost ${id}: ${index}`);
  }
  assert.equal(new Set(index).size, index.length, 'no duplicate index entries');
});

test('two simultaneous email jobs with different products: neither lost from index or store', async () => {
  const mocks = { ...makeStores(), console: { log() {}, warn() {} } };
  setupFetch();
  const importer = await loadModule('netlify/functions/submit-email-deal.mjs', mocks);
  const jobA = 'a'.repeat(64), jobB = 'b'.repeat(64);
  const run = async (jobId, text) => {
    let r = await importer.processEmailImportBatch({ json: async () => ({ textBody: text }) }, jobId, { lockSettleMs: 0 });
    let guard = 0;
    while (r.continue && guard++ < 10) r = await importer.processEmailImportBatch({ json: async () => ({}) }, jobId, { now: Date.now() + guard * 13 * 60_000, lockSettleMs: 0 });
    return r;
  };
  const [ra, rb] = await Promise.all([run(jobA, products(1, 60)), run(jobB, products(1001, 60))]);
  assert.equal(ra.state, 'completed', JSON.stringify(ra.summary));
  assert.equal(rb.state, 'completed', JSON.stringify(rb.summary));
  const submissions = mocks.getStore('submissions');
  const index = await submissions.get('index', { type: 'json' });
  assert.equal(index.length, 120, `expected 120 indexed deals, got ${index.length}`);
  assert.equal(new Set(index).size, 120);
  for (const id of index) {
    const record = await submissions.get(id, { type: 'json' });
    assert.ok(record?.productTitle, `record missing for indexed ${id}`);
  }
});

test('legacy handler and batch job writing concurrently lose neither product', async () => {
  const mocks = { ...makeStores(), console: { log() {}, warn() {} } };
  setupFetch();
  const importer = await loadModule('netlify/functions/submit-email-deal.mjs', mocks);
  const jobId = 'c'.repeat(64);
  const legacyReq = { headers: { get: () => 'application/json' }, json: async () => ({ textBody: products(2001, 20) }) };
  const [legacyRes, batchRes] = await Promise.all([
    importer.default(legacyReq),
    (async () => {
      let r = await importer.processEmailImportBatch({ json: async () => ({ textBody: products(3001, 60) }) }, jobId, { lockSettleMs: 0 });
      let guard = 0;
      while (r.continue && guard++ < 10) r = await importer.processEmailImportBatch({ json: async () => ({}) }, jobId, { now: Date.now() + guard * 13 * 60_000, lockSettleMs: 0 });
      return r;
    })(),
  ]);
  assert.equal(legacyRes.status, 200);
  assert.equal(batchRes.state, 'completed');
  const submissions = mocks.getStore('submissions');
  const index = await submissions.get('index', { type: 'json' });
  assert.equal(index.length, 80, `expected 80 indexed deals, got ${index.length}`);
  assert.equal(new Set(index).size, 80);
});

test('same product from two simultaneous jobs yields one deal, no corruption', async () => {
  const mocks = { ...makeStores(), console: { log() {}, warn() {} } };
  setupFetch();
  const importer = await loadModule('netlify/functions/submit-email-deal.mjs', mocks);
  const text = products(4001, 5);
  const run = async (jobId) => {
    let r = await importer.processEmailImportBatch({ json: async () => ({ textBody: text }) }, jobId, { lockSettleMs: 0 });
    let guard = 0;
    while (r.continue && guard++ < 10) r = await importer.processEmailImportBatch({ json: async () => ({}) }, jobId, { now: Date.now() + guard * 13 * 60_000, lockSettleMs: 0 });
    return r;
  };
  await Promise.all([run('d'.repeat(64)), run('e'.repeat(64))]);
  const submissions = mocks.getStore('submissions');
  const index = await submissions.get('index', { type: 'json' });
  assert.equal(new Set(index).size, index.length, 'no duplicate index entries');
  assert.equal(index.length, 5, `expected exactly 5 deals, got ${index.length}`);
  for (const id of index) assert.ok((await submissions.get(id, { type: 'json' }))?.productTitle);
});

test('Admin workflow compatibility: email-import record lists and reviews unchanged', async () => {
  const mocks = { ...makeStores(), console: { log() {}, warn() {} } };
  setupFetch();
  const importer = await loadModule('netlify/functions/submit-email-deal.mjs', mocks);
  const jobId = 'f'.repeat(64);
  const r = await importer.processEmailImportBatch({ json: async () => ({ textBody: products(5001, 3) }) }, jobId, { lockSettleMs: 0 });
  assert.equal(r.state, 'completed', JSON.stringify(r));
  const submissions = mocks.getStore('submissions');
  const index = await submissions.get('index', { type: 'json' });
  assert.equal(index.length, 3);
  const record = await submissions.get(index[0], { type: 'json' });
  // Shape Admin (get-submissions/review-submission/edit-submission) relies on.
  for (const field of ['id', 'productTitle', 'productUrl', 'asin', 'price', 'originalPrice', 'discountPercent', 'discountCode', 'image', 'expiresOn', 'status', 'source', 'createdAt', 'submittedAt', 'reviewedAt']) {
    assert.ok(field in record, `email record missing Admin field ${field}`);
  }
  assert.equal(record.source, 'email');
  assert.ok(['approved', 'pending'].includes(record.status));

  process.env.ADMIN_PASSWORD = 'test-admin-password';
  const getSubs = await loadModule('netlify/functions/get-submissions.mjs', mocks);
  const listRes = await getSubs.default({ json: async () => ({ password: 'test-admin-password' }) });
  assert.equal(listRes.status, 200);
  const listed = (await listRes.json()).submissions;
  assert.equal(listed.length, 3, 'Admin list must include email-import records');
  assert.ok(listed.every(s => s.productTitle && s.status));

  const review = await loadModule('netlify/functions/review-submission.mjs', mocks);
  const reviewRes = await review.default({ json: async () => ({ password: 'test-admin-password', submissionId: index[0], action: 'reject' }) });
  assert.equal(reviewRes.status, 200);
  assert.equal((await submissions.get(index[0], { type: 'json' })).status, 'rejected');
  delete process.env.ADMIN_PASSWORD;
});

