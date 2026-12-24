import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractAllProducts,
  validateDraft,
  parseExpirationDate,
  normalizeEmailPrice,
  parseAmazonProductMeta,
  fetchAmazonMeta,
  fetchPromoAsinImage,
  fetchPromoProductImage,
  selectPromoCard,
} from '../netlify/functions/submit-email-deal.mjs';

// Round 5 parser hardening: incomplete/rollover expiration dates, malformed
// prices, explicit no-code offers, and Amazon image/ASIN verification.
// No live Amazon: every fetch below is a fixture mock.

const NOW = new Date('2026-12-24T12:00:00Z'); // late December

async function draft(lines, { now = NOW, html = '' } = {}) {
  const text = ['#1 Test Product Widget', 'https://www.amazon.com/dp/B000000001', ...lines].join('\n');
  const { drafts } = await extractAllProducts(html, text, '', { now });
  assert.equal(drafts.length, 1);
  return drafts[0];
}

// ── Expiration: missing year + rollover ─────────────────────────────────────

test('no-year end dates use the reference year and roll Dec -> Jan', () => {
  const cases = [
    ['12/31', '2026-12-31T00:00:00.000Z'],
    ['Jan 5', '2027-01-05T00:00:00.000Z'],
    ['01-05', '2027-01-05T00:00:00.000Z'],
    ['January 5th', '2027-01-05T00:00:00.000Z'],
    ['5 Jan', '2027-01-05T00:00:00.000Z'],
    ['12/25 11:59 PM PST', '2026-12-26T07:59:00.000Z'],
  ];
  for (const [raw, expected] of cases) {
    assert.deepEqual(parseExpirationDate(raw, NOW),
      { expirationDate: expected, expirationDateInvalid: false }, raw);
  }
});

test('recent-past no-year dates stay past; >~6 months past rolls a year', () => {
  // Dec 20 is 4 days before NOW: expired, not resurrected into 2027.
  assert.equal(parseExpirationDate('Dec 20', NOW).expirationDate, '2026-12-20T00:00:00.000Z');
  assert.equal(parseExpirationDate('11/30', NOW).expirationDate, '2026-11-30T00:00:00.000Z');
  // Jun 1 is ~7 months before NOW: it must mean next June.
  assert.equal(parseExpirationDate('Jun 1', NOW).expirationDate, '2027-06-01T00:00:00.000Z');
  // Explicit years never roll, past or future.
  assert.equal(parseExpirationDate('2020-01-05', NOW).expirationDate, '2020-01-05T00:00:00.000Z');
  assert.equal(parseExpirationDate('12/31/26', NOW).expirationDate, '2026-12-31T00:00:00.000Z');
  // From January, a December end date is this December.
  const jan = new Date('2027-01-10T12:00:00Z');
  assert.equal(parseExpirationDate('Dec 31', jan).expirationDate, '2027-12-31T00:00:00.000Z');
  assert.equal(parseExpirationDate('Jan 5', jan).expirationDate, '2027-01-05T00:00:00.000Z');
  // Feb 29 finds the next leap year; explicit non-leap Feb 29 is invalid.
  assert.equal(parseExpirationDate('Feb 29', NOW).expirationDate, '2028-02-29T00:00:00.000Z');
  assert.equal(parseExpirationDate('2027-02-29', NOW).expirationDateInvalid, true);
});

test('all US zone abbreviations and UTC/GMT convert correctly', () => {
  const expected = {
    PST: '2026-12-31T20:00:00.000Z', PDT: '2026-12-31T19:00:00.000Z',
    MST: '2026-12-31T19:00:00.000Z', MDT: '2026-12-31T18:00:00.000Z',
    CST: '2026-12-31T18:00:00.000Z', CDT: '2026-12-31T17:00:00.000Z',
    EST: '2026-12-31T17:00:00.000Z', EDT: '2026-12-31T16:00:00.000Z',
    UTC: '2026-12-31T12:00:00.000Z', GMT: '2026-12-31T12:00:00.000Z',
  };
  for (const [zone, iso] of Object.entries(expected)) {
    assert.equal(parseExpirationDate(`2026-12-31 12:00 ${zone}`, NOW).expirationDate, iso, zone);
    assert.equal(parseExpirationDate(`12/31/2026 12:00 PM (${zone})`, NOW).expirationDate, iso, zone);
  }
  // Attached zone, explicit offset, and Z forms.
  assert.equal(parseExpirationDate('2026-12-31-23:59EST', NOW).expirationDate, '2027-01-01T04:59:00.000Z');
  assert.equal(parseExpirationDate('2026-12-31T23:59:00-08:00', NOW).expirationDate, '2027-01-01T07:59:00.000Z');
  assert.equal(parseExpirationDate('2026-12-31T23:59:00Z', NOW).expirationDate, '2026-12-31T23:59:00.000Z');
  // Legacy redundant PM on 24-hour time and campaign metadata still work.
  assert.equal(parseExpirationDate('2026-12-31 23:59:00 PM PST', NOW).expirationDate, '2027-01-01T07:59:00.000Z');
  assert.equal(parseExpirationDate('2026-12-31 11:59 PM PST CCID: ABC123', NOW).expirationDate, '2027-01-01T07:59:00.000Z');
});

test('impossible expiration dates are flagged invalid, never overflowed', async () => {
  for (const raw of ['Feb 30, 2027', '13/40/2027', '2026-02-30 23:59 PST', '2026-12-31 25:00 PST', 'not a date', '']) {
    assert.deepEqual(parseExpirationDate(raw, NOW),
      { expirationDate: null, expirationDateInvalid: true }, raw);
  }
  const bad = await draft(['Discount Price: $9.99', 'Code: SAVE1234', 'End Date: Feb 30, 2027']);
  assert.equal(bad.expirationDate, null);
  assert.equal(bad.expirationDateInvalid, true);
  assert.ok(validateDraft(bad, 0, NOW).issues.includes('invalid deal expiration date'));
  const expired = await draft(['Discount Price: $9.99', 'Code: SAVE1234', 'End Date: Dec 20']);
  assert.ok(validateDraft(expired, 0, NOW).issues.includes('deal has expired'));
  const rolling = await draft(['Discount Price: $9.99', 'Code: SAVE1234', 'End Date: Jan 5']);
  assert.equal(rolling.expirationDate, '2027-01-05T00:00:00.000Z');
  assert.equal(validateDraft(rolling, 0, NOW).valid, true);
});

// ── Prices ───────────────────────────────────────────────────────────────────

test('price tokens normalize sane forms and reject ambiguous ones', () => {
  const ok = {
    '$1,299.99': '$1299.99', '$$12.99': '$12.99', '12.99$': '$12.99',
    '$12.9': '$12.90', '$12': '$12.00', '9.99': '$9.99', '$0.99': '$0.99',
  };
  for (const [raw, expected] of Object.entries(ok)) assert.equal(normalizeEmailPrice(raw), expected, raw);
  for (const raw of ['FREE', '$0', '$0.00', '$12.999', '$1.299,99', '$12,99', '-$5.99', '', null, 'abc', '$1,29,999']) {
    assert.equal(normalizeEmailPrice(raw), null, String(raw));
  }
});

test('structured prices: commas, ranges at low end, was/now, Reg fallback', async () => {
  let d = await draft(['Discount Price: $1,299.99', 'Original Price: $1,999.99', 'Code: SAVE1234']);
  assert.deepEqual([d.dealPrice, d.originalPrice], ['$1299.99', '$1999.99']);
  d = await draft(['Discount Price: $$12.99', 'Code: SAVE1234']);
  assert.equal(d.dealPrice, '$12.99');
  d = await draft(['Discount Price: 12.99$', 'Code: SAVE1234']);
  assert.equal(d.dealPrice, '$12.99');
  d = await draft(['Discount Price: $9.99-$5.99', 'Original Price: $29.99-$19.99', 'Code: SAVE1234']);
  assert.deepEqual([d.dealPrice, d.originalPrice], ['$5.99', '$19.99']);
  d = await draft(['Was: $29.99', 'Now: $12.99', 'Code: SAVE1234']);
  assert.deepEqual([d.dealPrice, d.originalPrice], ['$12.99', '$29.99']);
  d = await draft(['Now: $12.99 was $29.99', 'Code: SAVE1234']);
  assert.deepEqual([d.dealPrice, d.originalPrice], ['$12.99', '$29.99']);
  d = await draft(['$1,299.99 (Reg. $1,999.99)', 'Code: SAVE1234']);
  assert.deepEqual([d.dealPrice, d.originalPrice], ['$1299.99', '$1999.99']);
  d = await draft(['Price before discount: $29.99', 'Discount Price: $12.99', 'Code: SAVE1234']);
  assert.deepEqual([d.dealPrice, d.originalPrice], ['$12.99', '$29.99']);
});

test('missing, free, zero and malformed prices yield no deal price', async () => {
  for (const lines of [
    ['Code: SAVE1234'],
    ['Discount Price: FREE', 'Code: SAVE1234'],
    ['Discount Price: $0', 'Code: SAVE1234'],
    ['Discount Price: $12.999', 'Original Price: $29.99', 'Code: SAVE1234'],
    ['Discount Price: $1.299,99', 'Code: SAVE1234'],
  ]) {
    const d = await draft(lines);
    assert.equal(d.dealPrice, null, lines.join(' / '));
    assert.ok(validateDraft(d, 0, NOW).issues.includes('no deal price in email'));
  }
  // A malformed labeled price must not fall back to the Reg amount as deal.
  const d = await draft(['Discount Price: $12.999 (Reg. $29.99)', 'Code: SAVE1234']);
  assert.equal(d.dealPrice, null);
});

test('explicit no-code offers are preserved; coded offers still work', async () => {
  for (const line of ['Code: no code required', 'Code: no code needed', 'Code: none', 'No code required']) {
    const d = await draft(['Discount Price: $12.99', line]);
    assert.equal(d.noCodeRequired, true, line);
    assert.equal(d.discountCode, null, line);
    assert.equal(validateDraft(d, 0, NOW).valid, true, line);
  }
  const coded = await draft(['Discount Price: $12.99', 'Code: SAVE1234']);
  assert.equal(coded.discountCode, 'SAVE1234');
  assert.equal(coded.noCodeRequired, false);
  assert.equal(validateDraft(coded, 0, NOW).valid, true);
});

// ── Amazon image vs ASIN ─────────────────────────────────────────────────────

const page = (asin, title = 'Test Product Widget') => `
  <link rel="canonical" href="https://www.amazon.com/Test/dp/${asin}">
  <span id="productTitle"> ${title} </span>
  <img id="landingImage" data-old-hires="https://m.media-amazon.com/images/I/${asin}.jpg">
  <span class="a-price-whole">1,299</span><span class="a-price-fraction">99</span>`;

test('canonical meta is adopted only for the requested ASIN', () => {
  const good = parseAmazonProductMeta(page('B000000001'), { asin: 'B000000001', finalUrl: 'https://www.amazon.com/dp/B000000001' });
  assert.equal(good.verified, true);
  assert.equal(good.image, 'https://m.media-amazon.com/images/I/B000000001.jpg');
  assert.equal(good.price, '$1299.99');

  // Redirect/canonical/ASIN-field pointing at another product: all withheld.
  for (const meta of [
    parseAmazonProductMeta(page('B000000002'), { asin: 'B000000001', finalUrl: 'https://www.amazon.com/dp/B000000001' }),
    parseAmazonProductMeta(page('B000000001'), { asin: 'B000000001', finalUrl: 'https://www.amazon.com/dp/B000000002' }),
    parseAmazonProductMeta(page('B000000001'), { asin: 'B000000001', finalUrl: 'https://www.amazon.com/ap/signin' }),
    parseAmazonProductMeta('<input id="ASIN" value="B000000002">' + page('B000000001'), { asin: 'B000000001' }),
  ]) {
    assert.equal(meta.asinMismatch, true);
    assert.deepEqual([meta.title, meta.image, meta.price], [null, null, null]);
  }
  // No ASIN to verify against: parsed but never "verified".
  assert.equal(parseAmazonProductMeta(page('B000000001')).verified, false);
});

test('a page with only recommendation images yields no image', () => {
  const html = `<span id="productTitle">Test Product Widget</span>
    <div class="recommendations"><img src="https://m.media-amazon.com/images/I/other-product.jpg"></div>`;
  const meta = parseAmazonProductMeta(html, { asin: 'B000000001', finalUrl: 'https://www.amazon.com/dp/B000000001' });
  assert.equal(meta.image, null);
});

test('mocked fetch: redirect to another ASIN refuses title/image', async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true, status: 200, url: 'https://www.amazon.com/dp/B000000002',
      text: async () => page('B000000002', 'Somebody Elses Product'),
    });
    const meta = await fetchAmazonMeta('https://www.amazon.com/dp/B000000001', 'B000000001');
    assert.equal(meta.asinMismatch, true);
    assert.equal(meta.image, null);
    assert.equal(await fetchPromoAsinImage('B000000001'), null);

    globalThis.fetch = async () => ({
      ok: true, status: 200, url: 'https://www.amazon.com/dp/B000000001',
      text: async () => page('B000000001'),
    });
    assert.equal(await fetchPromoAsinImage('B000000001'),
      'https://m.media-amazon.com/images/I/B000000001.jpg');
  } finally { globalThis.fetch = realFetch; }
});

test('promo cards must match the emailed title, not just be first', async () => {
  const cards = [
    { asin: 'B000000002', image: 'https://m.media-amazon.com/images/I/two.jpg', title: 'Completely Different Gadget' },
    { asin: 'B000000001', image: 'https://m.media-amazon.com/images/I/one.jpg', title: 'Test Product Widget' },
  ];
  assert.equal(selectPromoCard(cards, 'Test Product Widget').asin, 'B000000001');
  assert.equal(selectPromoCard(cards, 'Unrelated Kitchen Mixer'), null);
  assert.equal(selectPromoCard(cards, null), null);
  assert.equal(selectPromoCard([cards[0]], null).asin, 'B000000002');

  const cardHtml = (asin, img, title) =>
    `<a class="imageLink" href="https://www.amazon.com/dp/${asin}"><img src="${img}"></a>` +
    `<a class="titleLink" href="https://www.amazon.com/dp/${asin}"><span class="a-truncate-full">${title}</span></a>`;
  const html = cardHtml('B000000002', cards[0].image, cards[0].title) + cardHtml('B000000001', cards[1].image, cards[1].title);
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: true, status: 200, url: 'https://www.amazon.com/promocode/ABC', text: async () => html });
    const hit = await fetchPromoProductImage('https://www.amazon.com/promocode/ABC', 'Test Product Widget');
    assert.deepEqual([hit.asin, hit.image], ['B000000001', cards[1].image]);
    assert.equal(await fetchPromoProductImage('https://www.amazon.com/promocode/ABC', 'Unrelated Kitchen Mixer'), null);
  } finally { globalThis.fetch = realFetch; }
});

test('missing email image stays missing instead of borrowing a neighbour', async () => {
  const html = '<a href="https://www.amazon.com/dp/B000000002"><img src="https://m.media-amazon.com/images/I/neighbour.jpg"></a>' +
    '<img src="https://m.media-amazon.com/images/I/loose-cdn.jpg">';
  const text = '#1 Test Product Widget\nhttps://www.amazon.com/dp/B000000001\nDiscount Price: $12.99\nCode: SAVE1234';
  const { drafts } = await extractAllProducts(html, text, '', { now: NOW });
  const byAsin = new Map(drafts.map(d => [d.asin, d]));
  assert.equal(byAsin.get('B000000001').imageUrl, null);
  assert.match(byAsin.get('B000000002').imageUrl, /neighbour\.jpg/);
});
