import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';

// Round-2 corrections: backfill incl. processed mail, price-aware
// fingerprints, unread+pagination discovery, realistic image extraction,
// concurrency/index safety, interrupted-batch recovery. Isolated mocks only.

const SOURCE = resolve('netlify/functions/submit-email-deal.mjs');
async function loadImporter() {
  const source = await readFile(SOURCE, 'utf8');
  globalThis.__r2Mocks = { stores: new Map(), fetchCalls: [], failNextIndexWrites: 0, failNextReceiptWrite: false, onIndexWrite: null, console: { log() {}, warn() {} } };
  const transformed = source
    .replace('import { getStore } from "@netlify/blobs";', 'const getStore = globalThis.__r2Mocks.getStore;')
    .replace("import { createHash } from 'node:crypto';", "const { createHash } = await import('node:crypto');")
    .replace("import { planEmail, nextBatch, applyResults, complete } from './lib/email-queue-plan.mjs';",
      `const { planEmail, nextBatch, applyResults, complete } = await import(${JSON.stringify(pathToFileURL(resolve('netlify/functions/lib/email-queue-plan.mjs')).href)});`)
    .replace("import { updateIndex } from './lib/submissions-index.mjs';", `const { updateIndex } = await import(${JSON.stringify(pathToFileURL(resolve('netlify/functions/lib/submissions-index.mjs')).href)});`)
    .replaceAll('console.', 'globalThis.__r2Mocks.console.');
  const getStore = (name) => {
    const key = typeof name === 'string' ? name : name.name;
    if (!globalThis.__r2Mocks.stores.has(key)) globalThis.__r2Mocks.stores.set(key, new Map());
    const map = globalThis.__r2Mocks.stores.get(key);
    // Round 6: v10 conditional-write semantics (etag + onlyIfNew/onlyIfMatch).
    const etags = map.__etags || (map.__etags = new Map());
    const etagOf = (id) => etags.get(id) || 'etag-0';
    const bump = (id) => { const e = 'etag-' + (Number(etagOf(id).slice(5)) + 1); etags.set(id, e); return e; };
    const conditionOk = (id, options) => {
      if (options?.onlyIfNew && map.has(id)) return false;
      if (options?.onlyIfMatch && (!map.has(id) || etagOf(id) !== options.onlyIfMatch)) return false;
      return true;
    };
    return {
      async getWithMetadata(id, options) {
        if (!map.has(id)) return null;
        const value = map.get(id);
        return { data: options?.type === 'json' && typeof value === 'string' ? JSON.parse(value) : structuredClone(value), etag: etagOf(id) };
      },
      async get(id, options) {
        const value = map.get(id);
        if (value === undefined) return null;
        return options?.type === 'json' && typeof value === 'string' ? JSON.parse(value) : value;
      },
      async set(id, value, options) {
        if (key === 'submissions' && id === 'index' && globalThis.__r2Mocks.failNextIndexWrites > 0) {
          globalThis.__r2Mocks.failNextIndexWrites--; throw Error('simulated index write failure');
        }
        if (!conditionOk(id, options)) return { modified: false };
        map.set(id, value);
        if (key === 'submissions' && id === 'index' && globalThis.__r2Mocks.onIndexWrite) globalThis.__r2Mocks.onIndexWrite(map);
        return { modified: true, etag: bump(id) };
      },
      async setJSON(id, value) {
        if (key === 'email-import-receipts' && globalThis.__r2Mocks.failNextReceiptWrite) {
          globalThis.__r2Mocks.failNextReceiptWrite = false; throw Error('simulated receipt write failure');
        }
        map.set(id, structuredClone(value));
        return { modified: true, etag: bump(id) };
      },
      async delete(id) { map.delete(id); },
    };
  };
  globalThis.__r2Mocks.getStore = getStore;
  globalThis.fetch = async (url) => {
    const asin = String(url).match(/\/dp\/([A-Z0-9]{10})/)?.[1] || 'B000000001';
    globalThis.__r2Mocks.fetchCalls.push(asin);
    return new Response(`<span id="productTitle">Product ${Number(asin.slice(-3)) || 1} Item</span><img id="landingImage" data-old-hires="https://m.media-amazon.com/images/I/${asin}.jpg">`, { status: 200 });
  };
  const importer = await import(`data:text/javascript;base64,${Buffer.from(transformed).toString('base64')}`);
  return { importer, mocks: globalThis.__r2Mocks };
}

function products(count, price = '10.00') {
  return Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    return `#${n}\n50% off Product Item ${n}\n50% off Code: SAVE${String(n).padStart(4, '0')}\n${price}(Reg.20.00)\nhttps://www.amazon.com/dp/B${String(n).padStart(9, '0')}\nEnd Date: 2027-12-31`;
  }).join('\n\n');
}
async function drive(importer, jobId, body) {
  let result = await importer.processEmailImportBatch({ json: async () => body }, jobId, { lockSettleMs: 0 });
  for (let i = 0; i < 30 && result.continue; i++) {
    result = await importer.processEmailImportBatch({ json: async () => ({}) }, jobId, { lockSettleMs: 0 });
  }
  return result;
}

test('price is part of offer identity: updated price is not a duplicate, same price is', async () => {
  const { importer } = await loadImporter();
  const keys10 = [...importer.getDedupKeys({ asin: 'B000000001', discountCode: 'SAVE0001', dealPrice: '$10.00' })];
  const keys8 = [...importer.getDedupKeys({ asin: 'B000000001', discountCode: 'SAVE0001', dealPrice: '8' })];
  assert.ok(keys10.includes('asin:B000000001|code:SAVE0001|price:10.00'));
  assert.ok(keys8.includes('asin:B000000001|code:SAVE0001|price:8.00'));
  assert.equal(keys10.some(k => keys8.includes(k)), false);

  const first = await drive(importer, '1'.repeat(64), { textBody: products(1, '10.00') });
  assert.equal(first.summary.saved, 1);
  const updated = await drive(importer, '2'.repeat(64), { textBody: products(1, '8.00') });
  assert.equal(updated.state, 'completed');
  assert.equal(updated.summary.saved, 1, JSON.stringify(updated.summary));
  assert.equal(updated.summary.duplicates, 0);
  const repeat = await drive(importer, '3'.repeat(64), { textBody: products(1, '8.00') });
  assert.equal(repeat.summary.saved, 0);
  assert.equal(repeat.summary.duplicates, 1);
});

test('realistic image extraction: card/CDN/srcset images stay with their product, embedded/missing never borrow', async () => {
  const { importer } = await loadImporter();
  const text = [
    '#1 Alpha Widget\nDeal Price: $10.00\nCode: ALPHA001\nhttps://www.amazon.com/dp/B000000001\nEnd Date: 2027-12-31',
    '#2 Beta Gadget\nDeal Price: $12.00\nCode: BETA0002\nhttps://www.amazon.com/dp/B000000002\nEnd Date: 2027-12-31',
    '#3 Gamma Thing\nDeal Price: $14.00\nCode: GAMMA003\nhttps://www.amazon.com/dp/B000000003\nEnd Date: 2027-12-31',
    '#4 Delta Item\nDeal Price: $16.00\nCode: DELTA004\nhttps://www.amazon.com/dp/B000000004\nEnd Date: 2027-12-31',
  ].join('\n\n');
  const html = `<html><body>
    <div class="card"><a href="https://www.amazon.com/dp/B000000001"><img src="https://m.media-amazon.com/images/I/alpha-card.jpg" width="300"></a></div>
    <div class="card"><a href="https://www.amazon.com/dp/B000000002"><img src="cid:embedded-beta@seller"></a></div>
    <div class="card"><a href="https://www.amazon.com/dp/B000000004"><img data-src="https://images-na.ssl-images-amazon.com/images/I/delta-lazy.jpg" srcset="https://m.media-amazon.com/images/I/delta-srcset.jpg 2x"></a></div>
    <img src="https://m.media-amazon.com/images/I/tracking-pixel.jpg">
  </body></html>`;
  const { drafts } = await importer.extractAllProducts(html, text, '');
  assert.equal(drafts.length, 4);
  const byAsin = Object.fromEntries(drafts.map(d => [d.asin, d]));
  assert.equal(byAsin.B000000001.imageUrl, 'https://m.media-amazon.com/images/I/alpha-card.jpg');
  assert.equal(byAsin.B000000001.discountCode, 'ALPHA001');
  // Embedded cid: image cannot be published; must be empty, not a neighbour's.
  assert.equal(byAsin.B000000002.imageUrl, null);
  assert.equal(byAsin.B000000002.discountCode, 'BETA0002');
  // Missing image stays missing.
  assert.equal(byAsin.B000000003.imageUrl, null);
  assert.equal(byAsin.B000000003.discountCode, 'GAMMA003');
  // data-src card image belongs to product 4 only.
  assert.equal(byAsin.B000000004.imageUrl, 'https://images-na.ssl-images-amazon.com/images/I/delta-lazy.jpg');
  assert.equal(byAsin.B000000004.discountCode, 'DELTA004');
});

test('concurrent invocations for one job do not double-process; index merge survives concurrent overwrite', async () => {
  const { importer, mocks } = await loadImporter();
  const jobId = '4'.repeat(64);
  const body = { textBody: products(60) };
  const [a, b] = await Promise.all([
    importer.processEmailImportBatch({ json: async () => body }, jobId, { lockSettleMs: 50 }),
    importer.processEmailImportBatch({ json: async () => body }, jobId, { lockSettleMs: 50 }),
  ]);
  const states = [a.state, b.state].sort();
  assert.ok(states.includes('running') || states.includes('queued'), JSON.stringify([a, b]));
  const done = await drive(importer, jobId, {});
  assert.equal(done.state, 'completed');
  assert.equal(done.summary.saved, 60);
  assert.equal(done.summary.duplicates, 0);
  const index = await mocks.getStore('submissions').get('index', { type: 'json' });
  assert.equal(new Set(index).size, index.length, 'index must not contain duplicate ids');
  assert.equal(index.length, 60);

  // Round 6: a concurrent CAS writer lands between our read and write.
  // Our conditional write must lose (modified:false), retry on the fresh
  // etag, and union both ids — never blind-overwrite.
  const base = mocks.getStore('submissions');
  let raced = false;
  const racingStore = {
    get: (...a) => base.get(...a),
    getWithMetadata: (...a) => base.getWithMetadata(...a),
    setJSON: (...a) => base.setJSON(...a),
    delete: (...a) => base.delete(...a),
    set: async (id, value, options) => {
      if (id === 'index' && !raced) {
        raced = true;
        const current = await base.getWithMetadata('index', { type: 'json' });
        await base.set('index',
          JSON.stringify(['concurrent-writer-id', ...current.data]),
          { onlyIfMatch: current.etag });
      }
      return base.set(id, value, options);
    },
  };
  await importer.mergeSubmissionsIndex(racingStore, ['our-new-id']);
  assert.ok(raced);
  const merged = await mocks.getStore('submissions').get('index', { type: 'json' });
  assert.ok(merged.includes('our-new-id'));
  assert.ok(merged.includes('concurrent-writer-id'));
});

test('interrupted batch / partial writes / stale receipt recover without duplicates or loss', async () => {
  const { importer, mocks } = await loadImporter();
  const jobId = '5'.repeat(64);
  // Products save, then every index write fails: batch must not checkpoint.
  mocks.failNextIndexWrites = 99;
  await assert.rejects(
    importer.processEmailImportBatch({ json: async () => ({ textBody: products(60) }) }, jobId, { lockSettleMs: 0 }),
    /index/);
  const stranded = await mocks.getStore('email-import-jobs').get(`job-${jobId}`, { type: 'json' });
  assert.equal(stranded.batch, 0);
  // Recovery: same batch re-applies idempotently (prior records, no dup deals).
  mocks.failNextIndexWrites = 0;
  const done = await drive(importer, jobId, {});
  assert.equal(done.state, 'completed');
  assert.equal(done.summary.saved, 60);
  assert.equal(done.summary.failed, 0);
  const submissionIds = [...mocks.stores.get('submissions').keys()].filter(k => k.startsWith('sub_email_'));
  assert.equal(submissionIds.length, 60);
  const index = await mocks.getStore('submissions').get('index', { type: 'json' });
  assert.equal(index.length, 60);
  assert.equal(new Set(index).size, 60);

  // Stale receipt (running/checkpoint 0) for a completed job is repaired.
  const receipts = mocks.getStore('email-import-receipts');
  await receipts.setJSON(`job-${jobId}`, { state: 'running', checkpoint: 0, summary: null });
  const again = await importer.processEmailImportBatch({ json: async () => ({}) }, jobId, { lockSettleMs: 0 });
  assert.equal(again.state, 'completed');
  const repaired = await receipts.get(`job-${jobId}`, { type: 'json' });
  assert.equal(repaired.state, 'completed');
  assert.equal(repaired.completionVerified, true);
  assert.equal(repaired.checkpoint, 2);

  // Receipt write failure mid-job does not strand it.
  const job2 = '6'.repeat(64);
  mocks.failNextReceiptWrite = true;
  await assert.rejects(
    importer.processEmailImportBatch({ json: async () => ({ textBody: products(3) }) }, job2, { lockSettleMs: 0 }),
    /receipt/);
  const recovered = await drive(importer, job2, {});
  assert.equal(recovered.state, 'completed');
  assert.equal(recovered.summary.saved + recovered.summary.duplicates, 3);
});

test('failed continuation leaves job resumable and preserves receipt checkpoint', async () => {
  const source = await readFile(resolve('netlify/functions/submit-email-deal-background.mjs'), 'utf8');
  let calls = 0;
  const receiptMap = new Map([[`job-${'7'.repeat(64)}`, { state: 'running', checkpoint: 3, summary: { extracted: 200, saved: 150 }, startedAt: 'x' }]]);
  globalThis.__r2Bg = {
    submit: async () => new Response('{}'),
    process: async () => { calls++; return { continue: calls < 3 }; },
    getStore: () => ({
      get: async (k) => receiptMap.get(k) ?? null,
      setJSON: async (k, v) => receiptMap.set(k, v),
      delete: async () => {},
    }),
  };
  process.env.EMAIL_IMPORT_TOKEN = 't'.repeat(40);
  const transformed = source
    .replace("import submitEmailDeal, { processEmailImportBatch, emailStoreName } from './submit-email-deal.mjs';",
      'const submitEmailDeal=globalThis.__r2Bg.submit; const processEmailImportBatch=globalThis.__r2Bg.process; const emailStoreName=(n)=>n;')
    .replace("import { getStore } from '@netlify/blobs';", 'const getStore=globalThis.__r2Bg.getStore;')
    .replace("import { timingSafeEqual } from 'node:crypto';", "const { timingSafeEqual }=await import('node:crypto');");
  const { default: handler } = await import(`data:text/javascript;base64,${Buffer.from(transformed).toString('base64')}`);
  const url = `https://deals-aholic.com/api/submit-email-deal-background?job=${'7'.repeat(64)}`;
  const headers = { Authorization: `Bearer ${process.env.EMAIL_IMPORT_TOKEN}` };
  // Continuation POST fails (500): handler throws, receipt keeps checkpoint.
  await assert.rejects(handler(new Request(url, { method: 'POST', headers }), {}, {
    fetcher: async () => new Response('no', { status: 500 }),
  }), /next email batch/);
  const receipt = receiptMap.get(`job-${'7'.repeat(64)}`);
  assert.equal(receipt.state, 'retrying');
  assert.equal(receipt.checkpoint, 3);
  assert.deepEqual(receipt.summary, { extracted: 200, saved: 150 });
  // Resumable: a later invocation (Apps Script hourly re-post) continues.
  const fetcher = async (nextUrl, init) => {
    await handler(new Request(nextUrl, { method: 'POST', headers: init.headers }), {}, { fetcher });
    return new Response(null, { status: 202 });
  };
  await handler(new Request(url, { method: 'POST', headers }), {}, { fetcher });
  assert.equal(calls, 3);
});

// ---- Apps Script worker ----------------------------------------------------
const gsSource = await readFile('docs/email-intake-worker.gs', 'utf8');
function gsEnv({ properties = {}, threads = [] } = {}) {
  const data = { ...properties }, calls = [], searches = [];
  const props = {
    getProperty: k => data[k] ?? null, setProperty: (k, v) => { data[k] = String(v); },
    setProperties: (o, clear) => { if (clear) Object.keys(data).forEach(k => delete data[k]); Object.keys(o).forEach(k => { data[k] = String(o[k]); }); },
    deleteProperty: k => { delete data[k]; }, getProperties: () => ({ ...data }),
  };
  const labels = new Map();
  const ctx = {
    console, Logger: { log() {} }, Date, JSON, Math, String, Number, RegExp, Error,
    PropertiesService: { getScriptProperties: () => props },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    GmailApp: {
      search: (q, start, max) => { searches.push({ q, start, max }); return threads.slice(start, start + max); },
      getUserLabelByName: n => labels.get(n) || null,
      createLabel: n => { const l = { name: n, getName: () => n }; labels.set(n, l); return l; },
      getThreadById: id => threads.find(t => t.getId() === id) || null,
      sendEmail() {},
    },
    UrlFetchApp: { fetch: (url, options) => { calls.push({ url, options }); return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ state: 'unknown' }) }; } },
    Utilities: { computeDigest: (a, t) => [...createHash('sha256').update(String(t)).digest()].map(b => b > 127 ? b - 256 : b), DigestAlgorithm: { SHA_256: 'SHA_256' }, Charset: { UTF_8: 'UTF_8' } },
    ScriptApp: { getProjectTriggers: () => [], newTrigger: () => ({ timeBased() { return this; }, everyHours() { return this; }, create() { return this; } }) },
    __data: data, __calls: calls, __searches: searches,
  };
  vm.createContext(ctx); vm.runInContext(gsSource, ctx); return ctx;
}
function gsMessage(id, { unread = true, text = '', subject = 'Amazon deals' } = {}) {
  return {
    getId: () => id, isUnread: () => unread, getFrom: () => 'Seller <s@example.com>',
    getBody: () => '', getPlainBody: () => text, getSubject: () => subject,
    getDate: () => new Date(), markRead() { this.read = true; },
  };
}
function gsThread(id, messages, labelNames = []) {
  return {
    getId: () => id, getMessages: () => messages, isUnread: () => messages.some(m => m.isUnread()),
    getLabels: () => labelNames.map(n => ({ getName: () => n })),
    addLabel(l) { (this.added ||= []).push(l.name); },
    removeLabel(l) { (this.removed ||= []).push(l.name); },
  };
}
const DEAL = price => `#1\n50% off Code: SAVE0001\n${price}(Reg.20.00)\nhttps://www.amazon.com/dp/B000000001`;

test('intake fingerprint includes price; updated price is unique, same price is known', () => {
  const ctx = gsEnv();
  assert.equal(ctx.emailFingerprintFromText_(DEAL('10.00')), 'asin:B000000001|code:SAVE0001|price:10.00');
  assert.equal(ctx.emailFingerprintFromText_(DEAL('8.00')), 'asin:B000000001|code:SAVE0001|price:8.00');
  const key = 'EMAIL_OFFER_' + createHash('sha256').update('asin:B000000001|code:SAVE0001|price:10.00').digest('hex');
  const ctx2 = gsEnv({ properties: { [key]: String(Date.now()) } });
  const props = ctx2.PropertiesService.getScriptProperties();
  assert.equal(ctx2.emailFilterKnownOffers_(DEAL('10.00'), '', props).hasUnique, false);
  assert.equal(ctx2.emailFilterKnownOffers_(DEAL('8.00'), '', props).hasUnique, true);
});

test('discovery targets unread, paginates, and finds new unread mail in processed threads', () => {
  const threads = [];
  for (let i = 0; i < 50; i++) threads.push(gsThread(`t${i}`, [gsMessage(`old-${i}`, { unread: false, text: DEAL('10.00') })]));
  const newMsg = gsMessage('new-in-processed', { unread: true, text: DEAL('9.00') });
  threads.push(gsThread('processed-thread',
    [gsMessage('already-read', { unread: false, text: DEAL('10.00') }), newMsg],
    ['Deals-Aholic/Processed', 'deal-processed']));
  const ctx = gsEnv({ properties: { EMAIL_PROCESSOR_ENABLED: 'true' }, threads });
  ctx.processUnreadDealEmails();
  assert.ok(ctx.__searches[0].q.includes('is:unread'), ctx.__searches[0].q);
  // Round 5: paging is queue-capacity aware (40) to bound Apps Script quota/credits.
  assert.deepEqual(ctx.__searches.map(s => s.start), [0, 40]);
  const queued = JSON.parse(ctx.__data.EMAIL_IMPORT_QUEUED || '[]');
  assert.deepEqual(queued.map(q => q.id), ['new-in-processed']);
});

test('backfill includes previously processed/labeled mail, stays read-only until confirmed', () => {
  const msg = gsMessage('missed-1', { unread: false, text: DEAL('7.50') });
  const thread = gsThread('t-missed', [msg], ['Deals-Aholic/Processed', 'deal-processed']);
  const ctx = gsEnv({ properties: { EMAIL_PROCESSOR_ENABLED: 'true' }, threads: [thread] });
  const report = ctx.recoverMissedDealsDryRun(45);
  assert.equal(report.candidates, 1);
  assert.equal(report.recoverable, 1);
  assert.equal(report.previouslyProcessed, 1);
  assert.equal(ctx.__calls.length, 0);
  assert.equal(msg.read, undefined);
  assert.equal(thread.added, undefined);
  assert.throws(() => ctx.recoverMissedDealsQueue(45), /not confirmed/);
  ctx.__data.EMAIL_BACKFILL_CONFIRM = 'RECOVER';
  const queuedResult = ctx.recoverMissedDealsQueue(45);
  assert.equal(queuedResult.added, 1);
  assert.equal(msg.read, undefined, 'backfill queueing must not mark mail read');
  assert.equal(thread.removed, undefined, 'backfill must not remove processed labels');
  // Round 5: confirmation auto-clears after use; re-confirm, re-run does not double-queue.
  assert.equal(ctx.__data.EMAIL_BACKFILL_CONFIRM, undefined);
  ctx.__data.EMAIL_BACKFILL_CONFIRM = 'RECOVER';
  assert.equal(ctx.recoverMissedDealsQueue(45).added, 0);
});

test('backfill skips offers already known (dedupe) even in processed mail', () => {
  const key = 'EMAIL_OFFER_' + createHash('sha256').update('asin:B000000001|code:SAVE0001|price:10.00').digest('hex');
  const msg = gsMessage('known-1', { unread: false, text: DEAL('10.00') });
  const thread = gsThread('t-known', [msg], ['Deals-Aholic/Processed']);
  const ctx = gsEnv({ properties: { EMAIL_PROCESSOR_ENABLED: 'true', EMAIL_BACKFILL_CONFIRM: 'RECOVER', [key]: String(Date.now()) }, threads: [thread] });
  const report = ctx.recoverMissedDealsDryRun(45);
  assert.equal(report.alreadyKnown, 1);
  assert.equal(report.recoverable, 0);
  assert.equal(ctx.recoverMissedDealsQueue(45).added, 0);
});
