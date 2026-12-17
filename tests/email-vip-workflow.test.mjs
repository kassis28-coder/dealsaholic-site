import assert from 'node:assert/strict';
import test from 'node:test';
import { applyResults, complete, MAX_BATCH, nextBatch, offerKey, planEmail } from '../netlify/functions/lib/email-queue-plan.mjs';
import { membershipUpdate, receive } from '../netlify/functions/paypal-vip-webhook.mjs';
import { sync } from '../netlify/functions/vip-membership-sync.mjs';

const offer = (asin, price = '$12.00', code = 'SAVE20') => ({ asin, dealPrice: price, discountCode: code });

test('email planner removes known and within-message duplicates before forming bounded batches', () => {
  const drafts = [offer('B000000001'), offer('B000000002'), offer('B000000001'), ...Array.from({ length: 52 }, (_, i) => offer(`B${String(i + 3).padStart(9, '0')}`))];
  const queue = planEmail(drafts, [offerKey(offer('B000000002'))]);
  assert.equal(queue.total, 55);
  assert.equal(queue.duplicates, 2);
  assert.equal(nextBatch(queue).length, MAX_BATCH);
  const batch = nextBatch(queue);
  applyResults(queue, batch.map(({ index }) => ({ index, state: 'pending-review' })));
  assert.equal(nextBatch(queue).length, 3);
  assert.equal(complete(queue), false);
  applyResults(queue, nextBatch(queue).map(({ index }) => ({ index, state: 'approved' })));
  assert.equal(complete(queue), true);
});

test('invalid offers do not create misleading duplicate keys', () => {
  assert.equal(offerKey({ asin: 'bad', dealPrice: '$10', discountCode: 'SAVE20' }), null);
  const queue = planEmail([{ ...offer('B000000001'), dealPrice: '0' }]);
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0].key, null);
});

test('failed products remain retryable until three attempts are exhausted', () => {
  const queue = planEmail([offer('B000000001')]);
  let batch = nextBatch(queue);
  batch[0].item.attempts = 1;
  applyResults(queue, [{ index: batch[0].index, state: 'failed' }]);
  assert.equal(complete(queue), false);
  batch = nextBatch(queue);
  assert.equal(batch.length, 1);
  batch[0].item.attempts = 2;
  applyResults(queue, [{ index: batch[0].index, state: 'failed' }]);
  assert.equal(complete(queue), false);
  batch = nextBatch(queue);
  batch[0].item.attempts = 3;
  applyResults(queue, [{ index: batch[0].index, state: 'failed' }]);
  assert.equal(nextBatch(queue).length, 0);
  assert.equal(complete(queue), true);
});

test('only a matching, fresh $50 payment creates VIP access through its paid period', () => {
  const now = Date.parse('2026-12-17T12:00:00Z');
  const paidAt = new Date(now - 60_000).toISOString();
  const nextAt = new Date(now + 30 * 86400_000).toISOString();
  const event = { event_type: 'PAYMENT.SALE.COMPLETED', create_time: paidAt, resource: { create_time: paidAt, state: 'completed', amount: { currency_code: 'USD', value: '50.00' } } };
  const sub = { id: 'I-TEST123', plan_id: 'P-67157634SV589645BNMQKNBA', status: 'ACTIVE', subscriber: { email_address: 'Seller@example.com' }, billing_info: { last_payment: { time: paidAt, amount: { currency_code: 'USD', value: '50.00' } }, next_billing_time: nextAt } };
  const active = membershipUpdate(event, sub, null, now);
  assert.equal(active.eligible, true);
  assert.equal(active.payerEmail, 'seller@example.com');
  assert.equal(active.welcomeState, 'queued');
  assert.equal(membershipUpdate({ ...event, resource: { ...event.resource, amount: { currency_code: 'USD', value: '5.00' } } }, sub, null, now).eligible, false);
  const replay = membershipUpdate(event, sub, { lastPaidAt: paidAt, paidUntil: nextAt }, now);
  assert.equal(replay.eligible, true);
  assert.equal(replay.paidUntil, nextAt);
});

test('webhook rejects unverified delivery and persists only the PayPal looked-up subscription', async () => {
  const writes = [];
  const store = { get: async () => null, setJSON: async (key, value) => writes.push([key, value]) };
  const event = { id: 'WH-TEST', event_type: 'BILLING.SUBSCRIPTION.ACTIVATED', resource: { id: 'I-TEST123' } };
  assert.equal(await receive(event, new Headers(), { verify: async () => false, lookup: async () => {}, store }), 401);
  assert.equal(writes.length, 0);
  assert.equal(await receive(event, new Headers(), { verify: async () => true, lookup: async () => ({ id: 'I-TEST123', plan_id: 'P-67157634SV589645BNMQKNBA', status: 'ACTIVE', subscriber: { email_address: 'seller@example.com' } }), store }), 200);
  assert.equal(writes[0][0], 'subscription-I-TEST123');
  assert.equal(writes[0][1].eligible, false);
});

test('VIP sync returns only active paid members and keeps welcome acknowledgements separate', async () => {
  const now = Date.parse('2026-12-17T12:00:00Z');
  const records = {
    'subscription-I-ONE': { subscriptionId: 'I-ONE', planId: 'P-67157634SV589645BNMQKNBA', payerEmail: 'one@example.com', submissionEmail: 'one@example.com', paidUntil: new Date(now + 86400_000).toISOString(), eligible: true, status: 'ACTIVE', welcomeState: 'queued' },
    'subscription-I-TWO': { subscriptionId: 'I-TWO', planId: 'P-67157634SV589645BNMQKNBA', payerEmail: 'two@example.com', submissionEmail: 'two@example.com', paidUntil: new Date(now - 86400_000).toISOString(), eligible: false, status: 'EXPIRED', welcomeState: 'queued' },
  };
  const writes = [];
  const store = {
    list: async () => ({ blobs: Object.keys(records).map(key => ({ key })), pagination: {} }),
    get: async key => records[key] || (key === 'welcome-sent-I-ONE' ? null : null),
    setJSON: async (key, value) => writes.push([key, value]),
  };
  const result = await sync({ action: 'list' }, store, now);
  assert.deepEqual(result.members.map(x => x.email), ['one@example.com']);
  assert.equal(result.welcome.length, 1);
  await sync({ action: 'ack', id: 'I-ONE' }, store, now);
  assert.equal(writes[0][0], 'welcome-sent-I-ONE');
});
