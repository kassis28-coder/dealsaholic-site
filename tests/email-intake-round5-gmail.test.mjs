import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { createHash } from 'node:crypto';

const source = await readFile('docs/email-intake-worker.gs', 'utf8');
const TOKEN = 't'.repeat(32);
const MIN = 60 * 1000;
const sha = (v) => createHash('sha256').update(String(v)).digest('hex');
const dealText = (code = 'SAVE0001', asin = 'B000000001') =>
  `#1\n50% off Code: ${code}\n10.00(Reg.20.00)\nhttps://www.amazon.com/dp/${asin}`;

function makeMessage(id, { text = dealText(), subject = 'Amazon deals', unread = true, receivedAt = 1000 } = {}) {
  const message = {
    id, unread, readCount: 0, unreadCount: 0,
    getId: () => id, isUnread: () => message.unread,
    getFrom: () => 'Seller <seller@example.com>',
    getBody: () => `<p>${text}</p>`, getPlainBody: () => text,
    getSubject: () => subject, getDate: () => new Date(receivedAt),
    markRead() { this.readCount++; this.unread = false; },
    markUnread() { this.unreadCount++; this.unread = true; },
  };
  return message;
}
function makeThread(id, messages) {
  const thread = {
    id, messages, labels: new Set(), labelAdds: {},
    getId: () => id, getMessages: () => messages,
    getLabels: () => [...thread.labels].map((name) => ({ getName: () => name })),
    addLabel(label) { thread.labelAdds[label.name] = (thread.labelAdds[label.name] || 0) + 1; thread.labels.add(label.name); },
    removeLabel(label) { thread.labels.delete(label.name); },
  };
  return thread;
}
const queueEntry = (id, threadId, receivedAt = 1000) =>
  ({ id, threadId, subject: 'Amazon deals', sender: 'seller@example.com', receivedAt, state: 'queued' });

function environment({ properties = {}, threads = [], handler, triggers = [], lockOk = true, now = 1_700_000_000_000 } = {}) {
  const state = { now };
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [state.now])); }
    static now() { return state.now; }
  }
  const data = { EMAIL_PROCESSOR_ENABLED: 'true', EMAIL_IMPORT_TOKEN: TOKEN, ...properties };
  const props = {
    getProperty: (k) => data[k] ?? null,
    setProperty: (k, v) => { data[k] = String(v); },
    setProperties: (o, clear) => { if (clear) Object.keys(data).forEach((k) => delete data[k]); Object.keys(o).forEach((k) => { data[k] = String(o[k]); }); },
    deleteProperty: (k) => { delete data[k]; },
    getProperties: () => ({ ...data }),
  };
  const calls = [], searches = [], labelObjs = new Map();
  const triggerObjs = triggers.map((t) => ({ handler: t.handler, delay: t.delay ?? null, getHandlerFunction() { return this.handler; } }));
  const lock = { tries: 0, releases: 0, tryLock() { this.tries++; return lockOk; }, releaseLock() { this.releases++; } };
  const byThread = new Map(threads.map((t) => [t.id, t]));
  const ctx = {
    console, Logger: { log() {} }, Date: FakeDate, JSON, Math, String, Number, RegExp, Error,
    PropertiesService: { getScriptProperties: () => props },
    LockService: { getScriptLock: () => lock },
    GmailApp: {
      search: (query, offset, max) => { searches.push({ query, offset, max }); return offset === 0 ? threads.slice(0, max) : []; },
      getUserLabelByName: (n) => labelObjs.get(n) || null,
      createLabel: (n) => { const l = { name: n, getName: () => n }; labelObjs.set(n, l); return l; },
      getThreadById: (id) => byThread.get(id) || null,
    },
    UrlFetchApp: {
      fetch: (url, options) => {
        calls.push({ url, options });
        const res = handler ? handler(url, options, calls.length) : { code: 200, body: { state: 'unknown' } };
        if (res instanceof Error) throw res;
        return { getResponseCode: () => res.code ?? 200, getContentText: () => JSON.stringify(res.body ?? {}) };
      },
    },
    Utilities: {
      computeDigest: (alg, text) => [...createHash('sha256').update(String(text)).digest()].map((b) => (b > 127 ? b - 256 : b)),
      DigestAlgorithm: { SHA_256: 'SHA_256' }, Charset: { UTF_8: 'UTF_8' },
    },
    ScriptApp: {
      getProjectTriggers: () => [...triggerObjs],
      deleteTrigger: (t) => { const i = triggerObjs.indexOf(t); if (i >= 0) triggerObjs.splice(i, 1); },
      newTrigger: (handlerName) => {
        const t = { handler: handlerName, delay: null, getHandlerFunction() { return this.handler; } };
        return { timeBased() { return this; }, after(ms) { t.delay = ms; return this; },
          everyHours() { return this; }, create() { triggerObjs.push(t); return t; } };
      },
    },
    __data: data, __calls: calls, __searches: searches, __triggers: triggerObjs, __lock: lock, __state: state,
  };
  vm.createContext(ctx);
  vm.runInContext(source, ctx);
  return ctx;
}
const paths = (ctx) => ctx.__calls.map((c) => new URL(c.url).pathname.replace('/api/', ''));
const activeOf = (ctx) => JSON.parse(ctx.__data.EMAIL_IMPORT_ACTIVE_JOB || 'null');
const queueOf = (ctx) => JSON.parse(ctx.__data.EMAIL_IMPORT_QUEUED || '[]');
const reviewedOf = (ctx) => JSON.parse(ctx.__data.EMAIL_IMPORT_REVIEWED_IDS || '[]');
function presetActive(ctx, over = {}) {
  const now = ctx.__state.now;
  const active = { id: 'msg-1', threadId: 'thread-1', subject: 'Amazon deals', sender: 'seller@example.com',
    receivedAt: 1000, jobId: sha('msg-1'), phase: 'started', createdAt: now - 60 * MIN,
    deadlineAt: now + 5 * 60 * MIN, checkpoint: 0, startAttempts: 1, pollAttempts: 0,
    errorAttempts: 0, confirmAttempts: 0, intakeAttempts: 1, intakeResets: 0,
    lastCheckAt: null, nextPollAt: now - MIN, lastStartAt: now - 30 * MIN, intakeAttemptedAt: now - 31 * MIN, ...over };
  ctx.__data.EMAIL_IMPORT_ACTIVE_JOB = JSON.stringify(active);
  ctx.__data.EMAIL_IMPORT_QUEUED = JSON.stringify([queueEntry('msg-1', 'thread-1')]);
  return active;
}
const receipt = (over = {}) => ({ state: 'running', checkpoint: 0, updatedAt: new Date(1_700_000_000_000).toISOString(), ...over });

test('gate off: zero work even with an active job and queue', () => {
  const msg = makeMessage('msg-1');
  const ctx = environment({ properties: { EMAIL_PROCESSOR_ENABLED: 'false' }, threads: [makeThread('thread-1', [msg])] });
  presetActive(ctx);
  const before = { ...ctx.__data };
  ctx.processUnreadDealEmails();
  assert.equal(ctx.__calls.length, 0);
  assert.equal(ctx.__searches.length, 0);
  assert.equal(ctx.__triggers.length, 0);
  assert.deepEqual(ctx.__data, before);
  assert.equal(msg.unread, true);
});

test('empty queue: zero Netlify requests and stale continuation cleaned up', () => {
  const ctx = environment({ triggers: [{ handler: 'processUnreadDealEmailsContinuation' }] });
  ctx.processUnreadDealEmails();
  assert.equal(ctx.__calls.length, 0);
  assert.equal(ctx.__triggers.length, 0);
});

test('brand-new job skips initial status: intake then background, phase persisted, one bounded continuation', () => {
  const msg = makeMessage('msg-1');
  const ctx = environment({ threads: [makeThread('thread-1', [msg])],
    handler: () => ({ code: 200, body: {} }) });
  ctx.__data.EMAIL_IMPORT_QUEUED = JSON.stringify([queueEntry('msg-1', 'thread-1')]);
  ctx.processUnreadDealEmails();
  assert.deepEqual(paths(ctx), ['email-import-intake', 'submit-email-deal-background']);
  const active = activeOf(ctx);
  assert.equal(active.phase, 'started');
  assert.equal(active.startAttempts, 1);
  assert.equal(active.nextPollAt, ctx.__state.now + 5 * MIN);
  assert.equal(msg.unread, true);
  assert.equal(ctx.__triggers.length, 1);
  assert.ok(ctx.__triggers[0].delay >= MIN && ctx.__triggers[0].delay <= 60 * MIN);
  // Before next-poll: zero Netlify, continuation stays deduped at one.
  ctx.processUnreadDealEmails();
  assert.equal(ctx.__calls.length, 2);
  assert.equal(ctx.__triggers.length, 1);
});

test('fresh running receipt: status only, no background re-post; continuation wrapper reschedules once', () => {
  const msg = makeMessage('msg-1');
  let checkpoint = 0;
  const ctx = environment({ threads: [makeThread('thread-1', [msg])],
    handler: () => ({ code: 200, body: receipt({ checkpoint: ++checkpoint, updatedAt: new Date(ctx.__state.now).toISOString() }) }) });
  presetActive(ctx, { phase: 'running', lastStartAt: ctx.__state.now - MIN });
  ctx.__triggers.push({ handler: 'processUnreadDealEmailsContinuation', delay: 1, getHandlerFunction() { return this.handler; } });
  ctx.processUnreadDealEmails();
  assert.deepEqual(paths(ctx), ['email-import-status']);
  assert.equal(activeOf(ctx).checkpoint, 1);
  assert.equal(activeOf(ctx).pollAttempts, 0);
  assert.equal(msg.unread, true);
  assert.equal(ctx.__triggers.length, 1);
  // Due again via the continuation wrapper: old trigger deleted, one new scheduled.
  ctx.__state.now += 6 * MIN;
  ctx.processUnreadDealEmailsContinuation();
  assert.deepEqual(paths(ctx), ['email-import-status', 'email-import-status']);
  assert.equal(ctx.__triggers.length, 1);
  assert.equal(ctx.__triggers[0].handler, 'processUnreadDealEmailsContinuation');
});

test('stale running, retrying, and unknown receipts each get exactly one resume post, no intake resend', () => {
  for (const state of ['running', 'retrying', 'unknown']) {
    const msg = makeMessage('msg-1');
    const ctx = environment({ threads: [makeThread('thread-1', [msg])],
      handler: (url) => url.includes('status')
        ? { code: 200, body: receipt({ state, lastError: 'boom', updatedAt: new Date(ctx.__state.now - 60 * MIN).toISOString() }) }
        : { code: 200, body: {} } });
    presetActive(ctx);
    ctx.processUnreadDealEmails();
    assert.deepEqual(paths(ctx), ['email-import-status', 'submit-email-deal-background'], state);
    assert.equal(activeOf(ctx).startAttempts, 2, state);
    assert.equal(msg.unread, true, state);
  }
});

test('crash/resume: intake-stored or intake-attempted phase never resends intake or status', () => {
  for (const over of [{ phase: 'intake-stored' }, { phase: 'new', intakeAttemptedAt: 1_699_999_000_000 }]) {
    const msg = makeMessage('msg-1');
    const ctx = environment({ threads: [makeThread('thread-1', [msg])], handler: () => ({ code: 200, body: {} }) });
    presetActive(ctx, over);
    ctx.processUnreadDealEmails();
    assert.deepEqual(paths(ctx), ['submit-email-deal-background']);
    assert.equal(activeOf(ctx).phase, 'started');
  }
});

test('verified balanced receipt is the only mark-read path, exactly once', () => {
  const msg = makeMessage('msg-1');
  const thread = makeThread('thread-1', [msg]);
  const ctx = environment({ threads: [thread],
    handler: () => ({ code: 200, body: receipt({ state: 'completed', completionVerified: true,
      summary: { extracted: 2, saved: 1, duplicates: 1, rejected: 0, blocked: 0, failed: 0 } }) }),
    triggers: [{ handler: 'processUnreadDealEmailsContinuation' }] });
  presetActive(ctx);
  assert.equal(msg.unread, true);
  ctx.processUnreadDealEmails();
  assert.equal(msg.readCount, 1);
  assert.equal(activeOf(ctx), null);
  assert.equal(queueOf(ctx).length, 0);
  assert.ok(thread.labels.has('Deals-Aholic/Processed'));
  ctx.processUnreadDealEmails(); // rediscovery sees a read message; no re-mark, no Netlify
  assert.equal(msg.readCount, 1);
  assert.equal(ctx.__calls.length, 1);
});

test('receipt balance requires extracted>0 and failed=0', () => {
  const ctx = environment();
  assert.equal(ctx.emailReceiptBalanced_({ summary: { extracted: 0, saved: 0, duplicates: 0, rejected: 0, blocked: 0, failed: 0 } }), false);
  assert.equal(ctx.emailReceiptBalanced_({ summary: { extracted: 2, saved: 1, duplicates: 0, rejected: 0, blocked: 0, failed: 1 } }), false);
  assert.equal(ctx.emailReceiptBalanced_({ summary: { extracted: 2, saved: 1, duplicates: 1, rejected: 0, blocked: 0, failed: 0 } }), true);
  assert.equal(ctx.emailReceiptBalanced_({}), false);
});

test('terminal-but-unverified receipt: bounded confirm, then Review + unread + recorded, never read', () => {
  const msg = makeMessage('msg-1');
  const thread = makeThread('thread-1', [msg]);
  const ctx = environment({ threads: [thread],
    handler: () => ({ code: 200, body: receipt({ state: 'completed', completionVerified: false,
      summary: { extracted: 2, saved: 1, duplicates: 0, rejected: 0, blocked: 0, failed: 0 } }) }) });
  presetActive(ctx);
  ctx.processUnreadDealEmails();
  assert.equal(msg.unread, true);
  assert.equal(activeOf(ctx).phase, 'confirming-terminal');
  assert.equal(activeOf(ctx).confirmAttempts, 1);
  ctx.__state.now += 5 * MIN; ctx.processUnreadDealEmails();
  assert.equal(activeOf(ctx).confirmAttempts, 2);
  ctx.__state.now += 10 * MIN; ctx.processUnreadDealEmails();
  assert.equal(activeOf(ctx), null);
  assert.equal(msg.unread, true);
  assert.equal(msg.readCount, 0);
  assert.ok(thread.labels.has('Deals-Aholic/Review'));
  assert.deepEqual(reviewedOf(ctx), ['msg-1']);
  assert.equal(paths(ctx).filter((p) => p === 'email-import-status').length, 3);
});

test('needs-review (failed>0) goes to Review unread, is recorded, and is not rediscovered', () => {
  const msg = makeMessage('msg-1');
  const thread = makeThread('thread-1', [msg]);
  const ctx = environment({ threads: [thread],
    handler: () => ({ code: 200, body: receipt({ state: 'needs-review',
      summary: { extracted: 2, saved: 1, duplicates: 0, rejected: 0, blocked: 0, failed: 1 } }) }) });
  presetActive(ctx);
  ctx.processUnreadDealEmails();
  assert.equal(msg.unread, true);
  assert.ok(thread.labels.has('Deals-Aholic/Review'));
  assert.deepEqual(reviewedOf(ctx), ['msg-1']);
  assert.equal(queueOf(ctx).length, 0);
  ctx.processUnreadDealEmails(); // discovery must skip the recorded id
  assert.equal(ctx.__calls.length, 1);
  assert.equal(queueOf(ctx).length, 0);
  assert.equal(thread.labelAdds['Deals-Aholic/Review'], 1);
});

test('non-deal email: Review + unread, zero Netlify, no rediscovery loop', () => {
  const msg = makeMessage('msg-2', { text: 'hello there', subject: 'Lunch?' });
  const thread = makeThread('thread-2', [msg]);
  const ctx = environment({ threads: [thread] });
  ctx.processUnreadDealEmails();
  ctx.processUnreadDealEmails();
  assert.equal(ctx.__calls.length, 0);
  assert.equal(msg.unread, true);
  assert.ok(thread.labels.has('Deals-Aholic/Review'));
  assert.equal(thread.labelAdds['Deals-Aholic/Review'], 1);
  assert.deepEqual(reviewedOf(ctx), ['msg-2']);
  assert.equal(queueOf(ctx).length, 0);
});

test('transient timeout and 401 stay unread with backoff; 413 is permanent Review and unblocks the queue', () => {
  // Network timeout on status.
  let msg = makeMessage('msg-1');
  let ctx = environment({ threads: [makeThread('thread-1', [msg])], handler: () => new Error('timeout') });
  presetActive(ctx);
  ctx.processUnreadDealEmails();
  assert.equal(msg.unread, true);
  assert.equal(activeOf(ctx).errorAttempts, 1);
  assert.ok(activeOf(ctx).nextPollAt > ctx.__state.now);
  // 401: configuration-permanent, long backoff, job not reviewed yet.
  msg = makeMessage('msg-1');
  ctx = environment({ threads: [makeThread('thread-1', [msg])], handler: () => ({ code: 401, body: {} }) });
  presetActive(ctx);
  ctx.processUnreadDealEmails();
  assert.equal(msg.unread, true);
  assert.ok(activeOf(ctx));
  assert.ok(activeOf(ctx).nextPollAt - ctx.__state.now >= 30 * MIN);
  // 413 on intake for the first queued email; the second still starts.
  const m1 = makeMessage('msg-1'), m2 = makeMessage('msg-2', { text: dealText('SAVE0002', 'B000000002') });
  const t1 = makeThread('thread-1', [m1]), t2 = makeThread('thread-2', [m2]);
  let intakes = 0;
  ctx = environment({ threads: [t1, t2],
    handler: (url) => url.includes('intake') && ++intakes === 1 ? { code: 413, body: {} } : { code: 200, body: {} } });
  ctx.__data.EMAIL_IMPORT_QUEUED = JSON.stringify([queueEntry('msg-1', 'thread-1', 1000), queueEntry('msg-2', 'thread-2', 2000)]);
  ctx.processUnreadDealEmails();
  assert.equal(m1.unread, true);
  assert.ok(t1.labels.has('Deals-Aholic/Review'));
  assert.deepEqual(reviewedOf(ctx), ['msg-1']);
  assert.equal(activeOf(ctx).id, 'msg-2');
  assert.equal(activeOf(ctx).phase, 'started');
});

test('intake failure backoff is honored before next-poll, with no immediate retry', () => {
  const msg = makeMessage('msg-1');
  const ctx = environment({ threads: [makeThread('thread-1', [msg])],
    handler: () => ({ code: 503, body: {} }) });
  ctx.__data.EMAIL_IMPORT_QUEUED = JSON.stringify([queueEntry('msg-1', 'thread-1')]);
  ctx.processUnreadDealEmails();
  assert.deepEqual(paths(ctx), ['email-import-intake']);
  assert.equal(activeOf(ctx).phase, 'new');
  assert.equal(activeOf(ctx).errorAttempts, 1);
  assert.equal(activeOf(ctx).intakeAttemptedAt, null); // definitive failure may resend later
  ctx.processUnreadDealEmails(); // before next-poll: zero Netlify
  assert.equal(ctx.__calls.length, 1);
  assert.equal(msg.unread, true);
});

test('stuck job past deadline goes to Review unread and the next queued email starts', () => {
  const m1 = makeMessage('msg-1'), m2 = makeMessage('msg-2', { text: dealText('SAVE0002', 'B000000002') });
  const t1 = makeThread('thread-1', [m1]), t2 = makeThread('thread-2', [m2]);
  const ctx = environment({ threads: [t1, t2],
    handler: (url) => url.includes('status')
      ? { code: 200, body: receipt({ updatedAt: new Date(ctx.__state.now).toISOString() }) }
      : { code: 200, body: {} } });
  presetActive(ctx, { deadlineAt: ctx.__state.now - MIN });
  ctx.__data.EMAIL_IMPORT_QUEUED = JSON.stringify([queueEntry('msg-1', 'thread-1', 1000), queueEntry('msg-2', 'thread-2', 2000)]);
  ctx.processUnreadDealEmails();
  assert.deepEqual(paths(ctx), ['email-import-status', 'email-import-intake', 'submit-email-deal-background']);
  assert.equal(m1.unread, true);
  assert.ok(t1.labels.has('Deals-Aholic/Review'));
  assert.deepEqual(reviewedOf(ctx), ['msg-1']);
  assert.equal(activeOf(ctx).id, 'msg-2');
});

test('no-progress poll cap ends in Review even with a fresh receipt', () => {
  const msg = makeMessage('msg-1');
  const ctx = environment({ threads: [makeThread('thread-1', [msg])],
    handler: () => ({ code: 200, body: receipt({ updatedAt: new Date(ctx.__state.now).toISOString() }) }) });
  presetActive(ctx, { pollAttempts: 15, lastStartAt: ctx.__state.now - MIN });
  ctx.processUnreadDealEmails();
  assert.equal(activeOf(ctx), null);
  assert.equal(msg.unread, true);
  assert.deepEqual(reviewedOf(ctx), ['msg-1']);
});

test('duplicate-only starting path finalizes immediately with zero Netlify for it and starts the next email', () => {
  const fingerprint = 'asin:B000000001|code:SAVE0001|price:10.00';
  const m1 = makeMessage('msg-1'), m2 = makeMessage('msg-2', { text: dealText('SAVE0002', 'B000000002') });
  const ctx = environment({ threads: [makeThread('thread-1', [m1]), makeThread('thread-2', [m2])],
    properties: { ['EMAIL_OFFER_' + sha(fingerprint)]: String(1_700_000_000_000) },
    handler: () => ({ code: 200, body: {} }) });
  ctx.__data.EMAIL_IMPORT_QUEUED = JSON.stringify([queueEntry('msg-1', 'thread-1', 1000), queueEntry('msg-2', 'thread-2', 2000)]);
  ctx.processUnreadDealEmails();
  assert.deepEqual(paths(ctx), ['email-import-intake', 'submit-email-deal-background']); // msg-2 only
  assert.equal(m1.readCount, 1);
  assert.equal(activeOf(ctx).id, 'msg-2');
});

test('finalized / terminal-review crash resume cleans up with no Netlify and no double-mark', () => {
  let msg = makeMessage('msg-1', { unread: false }); msg.readCount = 1;
  let ctx = environment({ threads: [makeThread('thread-1', [msg])] });
  presetActive(ctx, { phase: 'finalized' });
  ctx.processUnreadDealEmails();
  assert.equal(ctx.__calls.length, 0);
  assert.equal(msg.readCount, 1);
  assert.equal(activeOf(ctx), null);
  assert.equal(queueOf(ctx).length, 0);

  msg = makeMessage('msg-1');
  const thread = makeThread('thread-1', [msg]);
  thread.labels.add('Deals-Aholic/Review');
  ctx = environment({ threads: [thread] });
  presetActive(ctx, { phase: 'terminal-review' });
  ctx.processUnreadDealEmails();
  assert.equal(ctx.__calls.length, 0);
  assert.equal(msg.unread, true);
  assert.equal(msg.unreadCount, 0);
  assert.deepEqual(reviewedOf(ctx), ['msg-1']);
  assert.equal(activeOf(ctx), null);
});

test('continuation dedupe collapses duplicates; gate-off continuation cleans itself up', () => {
  const msg = makeMessage('msg-1');
  const ctx = environment({ threads: [makeThread('thread-1', [msg])],
    triggers: [{ handler: 'processUnreadDealEmailsContinuation' }, { handler: 'processUnreadDealEmailsContinuation' }] });
  presetActive(ctx, { nextPollAt: ctx.__state.now + 10 * MIN });
  ctx.processUnreadDealEmails();
  assert.equal(ctx.__calls.length, 0); // not due: zero Netlify
  assert.equal(ctx.__triggers.length, 1);

  const off = environment({ properties: { EMAIL_PROCESSOR_ENABLED: 'false' },
    triggers: [{ handler: 'processUnreadDealEmailsContinuation' }] });
  off.processUnreadDealEmailsContinuation();
  assert.equal(off.__triggers.length, 0);
  assert.equal(off.__calls.length, 0);
  assert.equal(off.__searches.length, 0);
});

test('token preflight: known Netlify work pauses before discovery; discovered deal waits unread', () => {
  const msg = makeMessage('msg-1');
  let ctx = environment({ properties: { EMAIL_IMPORT_TOKEN: 'short' }, threads: [makeThread('thread-1', [msg])] });
  presetActive(ctx);
  ctx.processUnreadDealEmails();
  assert.equal(ctx.__searches.length, 0);
  assert.equal(ctx.__calls.length, 0);
  assert.ok(activeOf(ctx));

  ctx = environment({ properties: { EMAIL_IMPORT_TOKEN: 'short' }, threads: [makeThread('thread-1', [msg])] });
  ctx.processUnreadDealEmails(); // local discovery only; no start without a valid token
  assert.equal(ctx.__calls.length, 0);
  assert.equal(queueOf(ctx).length, 1);
  assert.equal(msg.unread, true);
  assert.equal(ctx.__triggers.length, 0);
});

test('queue full skips discovery entirely', () => {
  const msg = makeMessage('msg-1');
  const ctx = environment({ threads: [makeThread('thread-1', [msg])] });
  presetActive(ctx, { nextPollAt: ctx.__state.now + 10 * MIN });
  ctx.__data.EMAIL_IMPORT_QUEUED = JSON.stringify(
    Array.from({ length: 40 }, (_, i) => queueEntry('q-' + i, 'thread-1', i)));
  ctx.processUnreadDealEmails();
  assert.equal(ctx.__searches.length, 0);
  assert.equal(ctx.__calls.length, 0);
});

test('property-size caps: reviewed ids trimmed by serialized size, queue subjects trimmed', () => {
  const ctx = environment();
  const ids = Array.from({ length: 1000 }, (_, i) => 'message-id-' + i + '-xxxxxxxxxx');
  const saved = ctx.emailSaveReviewed_(ids);
  assert.ok(JSON.stringify(saved).length <= 8000);
  assert.equal(saved[saved.length - 1], ids[ids.length - 1]);
  const queue = Array.from({ length: 40 }, (_, i) =>
    ({ id: 'q-' + i, threadId: 't-' + i, subject: 'x'.repeat(500), sender: 's'.repeat(200), receivedAt: i, state: 'queued' }));
  ctx.emailSaveQueue_(queue);
  assert.ok(ctx.__data.EMAIL_IMPORT_QUEUED.length <= 8500);
  assert.ok(queue.every((q) => q.subject.length <= 120));
});

test('backfill dry-run is read-only; queueing is locked, confirmed once, and clears the confirmation', () => {
  const msg = makeMessage('msg-9', { unread: false });
  const thread = makeThread('thread-9', [msg]);
  const ctx = environment({ threads: [thread] });
  const before = { ...ctx.__data };
  const report = ctx.recoverMissedDealsDryRun(45);
  assert.equal(report.recoverable, 1);
  assert.deepEqual(ctx.__data, before);
  assert.equal(ctx.__calls.length, 0);
  assert.equal(thread.labels.size, 0);
  assert.throws(() => ctx.recoverMissedDealsQueue(45), /not confirmed/);

  ctx.__data.EMAIL_BACKFILL_CONFIRM = 'RECOVER';
  const result = ctx.recoverMissedDealsQueue(45);
  assert.equal(result.added, 1);
  assert.equal(ctx.__data.EMAIL_BACKFILL_CONFIRM, undefined); // consumed
  assert.ok(ctx.__lock.tries >= 1 && ctx.__lock.releases >= 1);
  assert.equal(queueOf(ctx).length, 1);
  assert.equal(msg.unread, false); // never marks read/unread
  assert.ok(thread.labels.has('Deals-Aholic/Queued'));
  assert.throws(() => ctx.recoverMissedDealsQueue(45), /not confirmed/);
});

test('backfill queueing fails closed when the script lock is held, keeping the confirmation', () => {
  const msg = makeMessage('msg-9', { unread: false });
  const ctx = environment({ threads: [makeThread('thread-9', [msg])], lockOk: false,
    properties: { EMAIL_BACKFILL_CONFIRM: 'RECOVER' } });
  assert.throws(() => ctx.recoverMissedDealsQueue(45), /already running/);
  assert.equal(ctx.__data.EMAIL_BACKFILL_CONFIRM, 'RECOVER');
  assert.equal(queueOf(ctx).length, 0);
});
