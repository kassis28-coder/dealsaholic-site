import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';

const SOURCE = resolve('netlify/functions/submit-email-deal.mjs');
async function loadImporter() {
  const source = await readFile(SOURCE, 'utf8');
  globalThis.__emailImportMocks = { stores: new Map(), fetchCalls: [], failOnce: new Set(), failNextSubmissionWrite: false, failNextJobWrite: false, failNextReceiptWrite: false, failNextIndexWrite: false, failNextIndexWrites: 0, onIndexWrite: null, oldRecordReads: 0, console: { log(){}, warn(){} } };
  const transformed = source
    .replace('import { getStore } from "@netlify/blobs";', `const getStore = globalThis.__emailImportMocks.getStore;`)
    .replace("import { createHash } from 'node:crypto';", `const { createHash } = await import('node:crypto');`)
    .replace("import { planEmail, nextBatch, applyResults, complete } from './lib/email-queue-plan.mjs';", `const { planEmail, nextBatch, applyResults, complete } = await import(${JSON.stringify(pathToFileURL(resolve('netlify/functions/lib/email-queue-plan.mjs')).href)});`)
    .replace("import { updateIndex } from './lib/submissions-index.mjs';", `const { updateIndex } = await import(${JSON.stringify(pathToFileURL(resolve('netlify/functions/lib/submissions-index.mjs')).href)});`)
    .replaceAll('console.', 'globalThis.__emailImportMocks.console.');
  const getStore = (name) => {
    const key = typeof name === 'string' ? name : name.name;
    if (!globalThis.__emailImportMocks.stores.has(key)) globalThis.__emailImportMocks.stores.set(key, new Map());
    const map = globalThis.__emailImportMocks.stores.get(key);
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
        if (key === 'submissions' && String(id).startsWith('old-')) globalThis.__emailImportMocks.oldRecordReads++;
        const value = map.get(id);
        if (value === undefined) return null;
        return options?.type === 'json' && typeof value === 'string' ? JSON.parse(value) : value;
      },
      async set(id, value, options) {
        if(key==='submissions'&&String(id).startsWith('sub_email_')&&globalThis.__emailImportMocks.failNextSubmissionWrite){globalThis.__emailImportMocks.failNextSubmissionWrite=false;throw Error('simulated transient store failure');}
        if(key==='submissions'&&id==='index'&&globalThis.__emailImportMocks.failNextIndexWrites>0){globalThis.__emailImportMocks.failNextIndexWrites--;throw Error('simulated index write failure');}
        if (!conditionOk(id, options)) return { modified: false };
        map.set(id, value);
        if(key==='submissions'&&id==='index'&&globalThis.__emailImportMocks.onIndexWrite)globalThis.__emailImportMocks.onIndexWrite(map);
        return { modified: true, etag: bump(id) };
      },
      async setJSON(id, value) {
        if(key==='email-import-jobs'&&String(id).startsWith('job-')&&globalThis.__emailImportMocks.failNextJobWrite){globalThis.__emailImportMocks.failNextJobWrite=false;throw Error('simulated job checkpoint failure');}
        if(key==='email-import-receipts'&&globalThis.__emailImportMocks.failNextReceiptWrite){globalThis.__emailImportMocks.failNextReceiptWrite=false;throw Error('simulated receipt write failure');}
        map.set(id, structuredClone(value));
        return { modified: true, etag: bump(id) };
      },
      async delete(id) { map.delete(id); },
    };
  };
  globalThis.__emailImportMocks.getStore = getStore;
  globalThis.fetch = async (url) => {
    const asin = String(url).match(/\/dp\/([A-Z0-9]{10})/)?.[1] || 'B000000001';
    globalThis.__emailImportMocks.fetchCalls.push(asin);
    if (globalThis.__emailImportMocks.failOnce.delete(asin)) throw new Error('simulated transient Amazon failure');
    return new Response(`<span id="productTitle">Product ${Number(asin.slice(-3)) || 1} Item</span><img id="landingImage" data-old-hires="https://m.media-amazon.com/images/I/${asin}.jpg">`, { status: 200 });
  };
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(transformed).toString('base64')}`;
  return { importer: await import(moduleUrl), mocks: globalThis.__emailImportMocks };
}

function emailProducts(count) {
  return Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    const asin = `B${String(n).padStart(9, '0')}`;
    return `#${n}\n50% off Product Item ${n}\n50% off Code: SAVE${String(n).padStart(4, '0')}\n10.00(Reg.20.00)\nhttps://www.amazon.com/dp/${asin}\nEnd Date: 2027-12-31`;
  }).join('\n\n');
}

test('500-product email runs through durable sequential batches to verified completion', async () => {
  const { importer, mocks } = await loadImporter();
  const submissions = mocks.getStore('submissions');
  const existingIndex = Array.from({ length: 300 }, (_, i) => `old-${i}`);
  await submissions.set('index', JSON.stringify(existingIndex));
  for (let i = 0; i < existingIndex.length; i++) await submissions.set(existingIndex[i], JSON.stringify({ id: existingIndex[i], productUrl: `https://amazon.com/dp/B${String(i + 1).padStart(9, '0')}`, discountCode: `OLD${i}` }));

  const body = { textBody: emailProducts(500) };
  const request = { json: async () => body };
  const jobId = 'a'.repeat(64);
  const checkpoints = [];
  let result;
  for (let i = 0; i < 20; i++) {
    result = await importer.processEmailImportBatch(request, jobId, { now: Date.now() + i * 13 * 60_000 });
    checkpoints.push(result.batch);
    if (!result.continue) break;
  }
  assert.equal(result.state, 'completed');
  assert.equal(result.continue, false);
  assert.equal(result.balanced, true);
  assert.deepEqual(checkpoints, [1,2,3,4,5,6,7,8,9,10]);
  assert.equal(result.summary.extracted, 500);
  assert.equal(result.summary.saved, 500);
  assert.equal(result.summary.duplicates, 0);
  assert.equal(result.summary.failed, 0);
  assert.equal(mocks.fetchCalls.length, 500);
  const job = await mocks.getStore('email-import-jobs').get(`job-${jobId}`, { type: 'json' });
  assert.equal(job.batch, 10);
  assert.equal(job.queue.items.length, 500);
  const receipt = await mocks.getStore('email-import-receipts').get(`job-${jobId}`, { type: 'json' });
  assert.equal(receipt.completionVerified, true);
  assert.equal(receipt.outcomes.length, 500);
  assert.equal(receipt.outcomes.every(o => o.state === 'approved' && o.keys.length >= 1), true);
  // The 300 old records are scanned exactly once, when the durable job is initialized.
  assert.equal(mocks.oldRecordReads, 300);
});

test('cross-email duplicate is excluded before enrichment and a transient failure retries safely', async () => {
  const { importer, mocks } = await loadImporter();
  const submissions = mocks.getStore('submissions');
  const text = emailProducts(2);
  const jobA = 'b'.repeat(64);
  let first = await importer.processEmailImportBatch({ json: async () => ({ textBody: text }) }, jobA);
  while (first.continue) first = await importer.processEmailImportBatch({ json: async () => ({}) }, jobA, { now: Date.now() + (first.batch + 1) * 13 * 60_000 });
  const before = mocks.fetchCalls.length;
  const jobB = 'c'.repeat(64);
  const duplicate = await importer.processEmailImportBatch({ json: async () => ({ textBody: text }) }, jobB);
  assert.equal(duplicate.state, 'completed');
  assert.equal(duplicate.summary.duplicates, 2, JSON.stringify(duplicate.summary));
  assert.equal(mocks.fetchCalls.length, before);

  const retryText = emailProducts(51).replace('SAVE0001','RETR0001').replace('SAVE0002','RETR0002');
  mocks.failNextSubmissionWrite = true;
  const jobC = 'd'.repeat(64);
  let retry = await importer.processEmailImportBatch({ json: async () => ({ textBody: retryText }) }, jobC);
  assert.equal(retry.continue, true);
  const pending = await mocks.getStore('email-import-jobs').get(`job-${jobC}`, { type: 'json' });
  assert.equal(pending.queue.items.some(x => x.state === 'failed' && x.attempts === 1), true);
  retry = await importer.processEmailImportBatch({ json: async () => ({}) }, jobC, { now: Date.now() + 13 * 60_000 });
  assert.equal(retry.state, 'completed');
  assert.equal(retry.summary.saved, 51);
  assert.equal(retry.summary.failed, 0);
});

test('background handler automatically chains one continuation request until the queue is complete', async () => {
  const source = await readFile(resolve('netlify/functions/submit-email-deal-background.mjs'), 'utf8');
  let calls = 0, continuations = 0;
  globalThis.__backgroundMocks = {
    submit: async () => new Response('{}'),
    process: async () => { calls++; return { continue: calls < 10 }; },
    getStore: () => ({ get: async () => null, setJSON: async () => {}, delete: async () => {} }),
  };
  process.env.EMAIL_IMPORT_TOKEN = 'x'.repeat(40);
  const transformed = source
    .replace("import submitEmailDeal, { processEmailImportBatch, emailStoreName } from './submit-email-deal.mjs';", 'const submitEmailDeal=globalThis.__backgroundMocks.submit; const processEmailImportBatch=globalThis.__backgroundMocks.process; const emailStoreName=(n)=>n;')
    .replace("import { getStore } from '@netlify/blobs';", 'const getStore=globalThis.__backgroundMocks.getStore;')
    .replace("import { timingSafeEqual } from 'node:crypto';", "const { timingSafeEqual }=await import('node:crypto');");
  const { default: handler } = await import(`data:text/javascript;base64,${Buffer.from(transformed).toString('base64')}`);
  const fetcher = async (url, init) => {
    continuations++;
    assert.equal(init.headers.Authorization, `Bearer ${process.env.EMAIL_IMPORT_TOKEN}`);
    await handler(new Request(url, { method: 'POST', headers: { Authorization: init.headers.Authorization } }), {}, { fetcher });
    return new Response(null, { status: 202 });
  };
  await handler(new Request(`https://deals-aholic.com/api/submit-email-deal-background?job=${'e'.repeat(64)}`, { method: 'POST', headers: { Authorization: `Bearer ${process.env.EMAIL_IMPORT_TOKEN}` } }), {}, { fetcher });
  assert.equal(calls, 10);
  assert.equal(continuations, 9);
});

test('Apps Script email intake sends one full 500-product email and marks it read only after verified completion', async () => {
  const { importer, mocks } = await loadImporter();
  const bgSource = await readFile(resolve('netlify/functions/submit-email-deal-background.mjs'),'utf8');
  process.env.EMAIL_IMPORT_TOKEN='email-token-for-integration-test-123456789';
  let actualProcessorCalls=0;
  let legacyCalls=0;
  globalThis.__backgroundMocks={submit:async()=>{legacyCalls++;return new Response('{}');},process:(request,job)=>{actualProcessorCalls++;return importer.processEmailImportBatch(request,job);},getStore:mocks.getStore};
  const bgTransformed=bgSource
    .replace("import submitEmailDeal, { processEmailImportBatch, emailStoreName } from './submit-email-deal.mjs';",'const submitEmailDeal=globalThis.__backgroundMocks.submit; const processEmailImportBatch=globalThis.__backgroundMocks.process; const emailStoreName=(n)=>n;')
    .replace("import { getStore } from '@netlify/blobs';",'const getStore=globalThis.__backgroundMocks.getStore;')
    .replace("import { timingSafeEqual } from 'node:crypto';","const { timingSafeEqual }=await import('node:crypto');");
  const {default:background}=await import(`data:text/javascript;base64,${Buffer.from(bgTransformed).toString('base64')}#end-to-end`);
  const text=emailProducts(500);
  const message={getId:()=> 'message-500',isUnread:()=>true,getFrom:()=> 'Seller <seller@example.com>',getBody:()=>'',getPlainBody:()=>text,getSubject:()=> 'Amazon deal list',getDate:()=>new Date(),markRead(){this.read=true;}};
  const labels=[];
  const thread={getId:()=> 'thread-500',getMessages:()=>[message],isUnread:()=>true,addLabel:l=>labels.push('add:'+l.name),removeLabel:l=>labels.push('remove:'+l.name),markRead(){message.read=true;}};
  const scriptProps={EMAIL_PROCESSOR_ENABLED:'true',EMAIL_IMPORT_TOKEN:process.env.EMAIL_IMPORT_TOKEN};
  const calls=[],postRequests=[];
  const response=(value,status=200)=>({getResponseCode:()=>status,getContentText:()=>JSON.stringify(value)});
  const context={console,Logger:{log(){}},Date,JSON,Math,String,Number,RegExp,Error,
    PropertiesService:{getScriptProperties:()=>({getProperty:k=>scriptProps[k]||null,setProperty:(k,v)=>{scriptProps[k]=String(v);},setProperties:(o,clear)=>{if(clear)Object.keys(scriptProps).forEach(k=>delete scriptProps[k]);Object.keys(o).forEach(k=>{scriptProps[k]=String(o[k]);});},deleteProperty:k=>delete scriptProps[k],getProperties:()=>({...scriptProps})})},
    LockService:{getScriptLock:()=>({tryLock:()=>true,releaseLock(){}})},
    GmailApp:{search:()=>[thread],getUserLabelByName:n=>({name:n}),createLabel:n=>({name:n}),getThreadById:()=>thread,getMessageById:()=>message,sendEmail(){}},
    UrlFetchApp:{fetch:(url,options)=>{
      calls.push(url);const u=new URL(url);
      if(u.pathname.endsWith('/email-import-status')){
        const receipt=mocks.getStore('email-import-receipts');
        return response(receipt&&mocks.stores.get('email-import-receipts').get('job-'+u.searchParams.get('job'))||{state:'unknown'});
      }
      if(u.pathname.endsWith('/email-import-intake')){
        // Synchronous intake (6 MB): complete email stored durably; the
        // background endpoint (256 KB cap) only gets an empty body.
        const job=u.searchParams.get('job');
        mocks.getStore('email-import-jobs').set('payload-'+job, options.payload);
        return response({stored:true,bytes:Buffer.byteLength(options.payload||'')});
      }
      if(u.pathname.endsWith('/submit-email-deal-background')){
        const job=u.searchParams.get('job');const payload=options.payload?JSON.parse(options.payload):{};
        const req=new Request(url,{method:'POST',headers:{Authorization:options.headers.Authorization,'Content-Type':'application/json'},body:JSON.stringify(payload)});
        const fetcher=async(nextUrl,init)=>{await background(new Request(nextUrl,{method:'POST',headers:init.headers,body:init.body}),{}, {fetcher});return new Response(null,{status:202});};
        postRequests.push({req,fetcher});
        return response({accepted:true},202);
      }
      throw new Error('Unexpected external URL '+url);
    }},
    Utilities:{computeDigest:(alg,value)=>[...createHash('sha256').update(String(value)).digest()].map(b=>b>127?b-256:b),DigestAlgorithm:{SHA_256:'SHA_256'},Charset:{UTF_8:'UTF_8'}},
  };
  vm.createContext(context);
  vm.runInContext(await readFile(resolve('docs/email-intake-worker.gs'),'utf8'),context);
  context.processUnreadDealEmails();
  assert.equal(postRequests.length,1);
  const active=JSON.parse(scriptProps.EMAIL_IMPORT_ACTIVE_JOB);
  assert.equal(new URL(postRequests[0].req.url).searchParams.get('job'),active.jobId);
  await background(postRequests[0].req,{}, {fetcher:postRequests[0].fetcher});
  assert.equal(message.read,undefined);
  const receiptMap=mocks.stores.get('email-import-receipts');
  const receipt=receiptMap.get('job-'+active.jobId);
  assert.ok(receipt,JSON.stringify({calls,active,actualProcessorCalls,legacyCalls,receiptKeys:[...receiptMap.keys()],jobKeys:[...(mocks.stores.get('email-import-jobs')||new Map()).keys()]}));
  assert.equal(receipt.state,'completed');
  assert.equal(receipt.completionVerified,true);
  assert.equal(receipt.summary.saved,500);
  // Round 5: simulate the scheduled continuation becoming due (poll backoff).
  const active2=JSON.parse(scriptProps.EMAIL_IMPORT_ACTIVE_JOB); active2.nextPollAt=0; scriptProps.EMAIL_IMPORT_ACTIVE_JOB=JSON.stringify(active2);
  context.processUnreadDealEmails();
  assert.equal(message.read,true);
  assert.equal(scriptProps.EMAIL_IMPORT_ACTIVE_JOB,undefined);
  assert.equal(JSON.parse(scriptProps.EMAIL_IMPORT_QUEUED).length,0);
  assert.equal(mocks.fetchCalls.length,500);
  assert.equal(calls.filter(url=>url.includes('submit-email-deal-background')).length,1);
  assert.equal(calls.filter(url=>url.includes('email-import-intake')).length,1);
  // Round 5: new-job status call skipped; only the final verification poll remains.
  assert.equal(calls.filter(url=>url.includes('email-import-status')).length,1);
});
