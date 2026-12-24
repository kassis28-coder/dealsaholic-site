import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractAllProducts,
  validateDraft,
  parseExpirationDate,
  normalizeEmailPrice,
} from '../netlify/functions/submit-email-deal.mjs';

// Round 7 parser repair. SYNTHETIC fixtures only: the real
// "13 Good share，thanks.eml" fixture was not available in the workspace and
// the sending mailbox is not connected, so no real-email products are
// invented here. Formats model typical seller promo emails (numbered lists,
// HTML tables, multiline cards) and fix general parsing logic only.

const NOW = new Date('2026-12-24T12:00:00Z');
let seq = 0;
async function draft(lines, { html = '', now = NOW } = {}) {
  seq += 1;
  const asin = `B${String(seq).padStart(9, '0')}`;
  const text = [`#1 Synthetic Widget ${seq}`, `https://www.amazon.com/dp/${asin}`, ...lines].join('\n');
  const { drafts } = await extractAllProducts(html, text, '', { now });
  assert.equal(drafts.length, 1, lines.join(' / '));
  return drafts[0];
}
const issues = (d) => validateDraft(d, 0, NOW).issues;

// ── Product boundaries ───────────────────────────────────────────────────────

test('dot/paren numbered lists split into isolated products', async () => {
  for (const marker of ['1.', '1)', '1、']) {
    const m2 = marker.replace('1', '2');
    const text = [
      `${marker} Alpha Widget`, 'https://www.amazon.com/dp/B000000001',
      'Deal Price: $10.99', 'Original Price: $19.99', 'Code: ALPHA123', 'End Date: Jan 5, 2027',
      `${m2} Beta Gadget`, 'https://www.amazon.com/dp/B000000002',
      'Deal Price: $20.99', 'Code: BETA1234',
    ].join('\n');
    const { drafts } = await extractAllProducts('', text, '', { now: NOW });
    assert.deepEqual(drafts.map(d => [d.productName, d.asin, d.dealPrice, d.originalPrice, d.discountCode, d.expirationDate]), [
      ['Alpha Widget', 'B000000001', '$10.99', '$19.99', 'ALPHA123', '2027-01-05T00:00:00.000Z'],
      ['Beta Gadget', 'B000000002', '$20.99', null, 'BETA1234', null],
    ], marker);
  }
});

test('missing fields never bleed from the previous product', async () => {
  const text = [
    '#1 Alpha Widget', 'https://www.amazon.com/dp/B000000001',
    'Deal Price: $10.99', 'Code: ALPHA123', 'End Date: Jan 5, 2027',
    '#2 Beta Gadget', 'https://www.amazon.com/dp/B000000002',
    '#3 Gamma Gizmo', 'https://www.amazon.com/dp/B000000003', 'Deal Price: $30.99',
  ].join('\n');
  const { drafts } = await extractAllProducts('', text, '', { now: NOW });
  assert.equal(drafts.length, 3);
  assert.deepEqual([drafts[1].dealPrice, drafts[1].discountCode, drafts[1].expirationDate], [null, null, null]);
  assert.deepEqual([drafts[2].dealPrice, drafts[2].discountCode], ['$30.99', null]);
  assert.ok(issues(drafts[1]).includes('no deal price in email'));
  assert.ok(issues(drafts[1]).includes('no valid promo code in email'));
});

test('HTML table cards keep link, fields and own-card image together', async () => {
  const html = `<table>
    <tr><td><a href="https://www.amazon.com/dp/B000000001"><img src="https://m.media-amazon.com/images/I/alpha.jpg"></a></td>
        <td>Product Name: Alpha Widget<br>Deal Price: $10.99<br>Code: ALPHA123<br>End Date: Jan 5, 2027</td></tr>
    <tr><td><a href="https://www.amazon.com/dp/B000000002"><img src="https://m.media-amazon.com/images/I/beta.jpg"></a></td>
        <td>Product Name: Beta Gadget<br>Deal Price: $20.99<br>Code: BETA1234</td></tr>
  </table>`;
  const { drafts } = await extractAllProducts(html, '', '', { now: NOW });
  assert.deepEqual(drafts.map(d => [d.productName, d.asin, d.dealPrice, d.discountCode, d.imageUrl]), [
    ['Alpha Widget', 'B000000001', '$10.99', 'ALPHA123', 'https://m.media-amazon.com/images/I/alpha.jpg'],
    ['Beta Gadget', 'B000000002', '$20.99', 'BETA1234', 'https://m.media-amazon.com/images/I/beta.jpg'],
  ]);
});

test('bare HTML table rows (title | link | price | code) parse per row', async () => {
  const html = `<table>
    <tr><td>Alpha Widget</td><td><a href="https://www.amazon.com/dp/B000000001">Buy</a></td><td>$10.99</td><td>ALPHA123</td></tr>
    <tr><td>Beta Gadget</td><td><a href="https://www.amazon.com/dp/B000000002">Buy</a></td><td>$20.99</td><td>BETA1234</td></tr>
  </table>`;
  const { drafts } = await extractAllProducts(html, '', '', { now: NOW });
  assert.deepEqual(drafts.map(d => [d.productName, d.asin, d.dealPrice, d.discountCode]), [
    ['Alpha Widget', 'B000000001', '$10.99', 'ALPHA123'],
    ['Beta Gadget', 'B000000002', '$20.99', 'BETA1234'],
  ]);
});

test('one product per line and multiline descriptions keep fields isolated', async () => {
  const oneLine = [
    'Alpha Widget https://www.amazon.com/dp/B000000001 $10.99 code ALPHA123',
    'Beta Gadget https://www.amazon.com/dp/B000000002 $20.99 code BETA1234',
  ].join('\n');
  let { drafts } = await extractAllProducts('', oneLine, '', { now: NOW });
  assert.deepEqual(drafts.map(d => [d.productName, d.dealPrice, d.discountCode]), [
    ['Alpha Widget', '$10.99', 'ALPHA123'],
    ['Beta Gadget', '$20.99', 'BETA1234'],
  ]);

  const multiline = [
    '#1 Alpha Widget', 'A lovely widget for the kitchen', 'that folds flat for storage',
    'https://www.amazon.com/dp/B000000001', 'Deal Price: $10.99', 'Code: ALPHA123',
    '#2 Beta Gadget', 'Description spanning', 'two more lines here',
    'https://www.amazon.com/dp/B000000002', 'Deal Price: $20.99', 'Code: BETA1234',
  ].join('\n');
  ({ drafts } = await extractAllProducts('', multiline, '', { now: NOW }));
  assert.deepEqual(drafts.map(d => [d.asin, d.dealPrice, d.discountCode]), [
    ['B000000001', '$10.99', 'ALPHA123'],
    ['B000000002', '$20.99', 'BETA1234'],
  ]);
});

test('a header end date applies to products without their own; own dates win', async () => {
  const text = [
    'Code End Date: Jan 5, 2027',
    '#1 Alpha Widget', 'https://www.amazon.com/dp/B000000001', 'Deal Price: $10.99', 'Code: ALPHA123',
    '#2 Beta Gadget', 'https://www.amazon.com/dp/B000000002', 'Deal Price: $20.99', 'Code: BETA1234',
    'End Date: Jan 10, 2027',
  ].join('\n');
  const { drafts } = await extractAllProducts('', text, '', { now: NOW });
  assert.deepEqual(drafts.map(d => d.expirationDate),
    ['2027-01-05T00:00:00.000Z', '2027-01-10T00:00:00.000Z']);
});

// ── Discount codes ───────────────────────────────────────────────────────────

test('common code phrasings are not reported missing', async () => {
  for (const line of [
    'Code: SAVE1234', 'Use code SAVE1234', 'Use code: SAVE1234',
    'Promo code SAVE1234', 'Promo code: SAVE1234', 'Coupon code SAVE1234',
    'Discount code SAVE1234', 'Code (SAVE1234)', '(Code: SAVE1234)',
    'Use code (SAVE1234)', 'Code: [SAVE1234]', 'Code: "SAVE1234"',
    "Code: 'SAVE1234'", 'Enter promo code SAVE1234 at checkout',
    'Apply code SAVE1234', 'Your code is SAVE1234', 'Code is SAVE1234',
    '50% off with code SAVE1234', 'Code: SAVE1234.',
  ]) {
    const d = await draft(['Deal Price: $12.99', line]);
    assert.equal(d.discountCode, 'SAVE1234', line);
    assert.equal(validateDraft(d, 0, NOW).valid, true, line);
  }
  // Lowercase codes normalize to upper case (existing convention).
  const lower = await draft(['Deal Price: $12.99', 'code: save1234']);
  assert.equal(lower.discountCode, 'SAVE1234');
});

test('non-codes are never captured as promo codes', async () => {
  for (const lines of [
    ['Deal Price: $12.99', 'Campaign ID: CAMP1234'],
    ['Deal Price: $12.99', 'Creator Connections ID: CC123456'],
    ['Deal Price: $12.99', 'Promo code required at checkout'],
    ['Deal Price: $12.99', 'Use code at checkout'],
    ['Deal Price: $12.99', 'Commission: 20%'],
  ]) {
    const d = await draft(lines);
    assert.equal(d.discountCode, null, lines.join(' / '));
    assert.ok(issues(d).includes('no valid promo code in email'), lines.join(' / '));
  }
});

test('hyphenated/underscored codes are flagged for review, never truncated', async () => {
  for (const line of ['Code: SAVE-1234', 'Code: SAVE_1234']) {
    const d = await draft(['Deal Price: $12.99', line]);
    assert.equal(d.discountCode, null, line);
    assert.equal(d.codeNeedsReview, true, line);
    assert.ok(issues(d).includes('promo code needs manual review'), line);
    assert.equal(validateDraft(d, 0, NOW).valid, false, line);
  }
});

// ── Prices ───────────────────────────────────────────────────────────────────

test('common deal-price labels are not reported missing', async () => {
  for (const line of [
    'Deal Price: $12.99', 'Sale Price: $12.99', 'Price after code: $12.99',
    'Price after discount: $12.99', 'Price after coupon: $12.99',
    'Final price: $12.99', 'Now: $12.99', 'Now $12.99', 'Only $12.99',
    'Only: $12.99', 'Just $12.99', 'Get it for $12.99',
    'Discounted price: $12.99', 'Your price: $12.99', 'After code: $12.99',
    'After discount: $12.99', 'With code: $12.99', 'With coupon: $12.99',
    'Coupon price: $12.99', 'Promo price: $12.99', 'Deal Price $12.99',
    'Price: $12.99', 'Was $29.99, now $12.99',
  ]) {
    const d = await draft([line, 'Code: SAVE1234']);
    assert.equal(d.dealPrice, '$12.99', line);
    assert.equal(validateDraft(d, 0, NOW).valid, true, line);
  }
  const wasNow = await draft(['Was $29.99, now $12.99', 'Code: SAVE1234']);
  assert.equal(wasNow.originalPrice, '$29.99');
});

test('USD prefixes/suffixes, trailing $, ranges normalize; foreign currency flagged', async () => {
  assert.equal(normalizeEmailPrice('USD 12.99'), '$12.99');
  assert.equal(normalizeEmailPrice('US$12.99'), '$12.99');
  assert.equal(normalizeEmailPrice('USD $12.99'), '$12.99');
  assert.equal(normalizeEmailPrice('12.99 USD'), '$12.99');
  assert.equal(normalizeEmailPrice('12.99$'), '$12.99');
  for (const line of ['Price: USD 12.99', 'Price: US$12.99', 'Price: USD $12.99',
    'Deal Price: 12.99 USD', 'Price: $12.99 - $15.99', 'Price: USD 12.99 to USD 15.99']) {
    const d = await draft([line, 'Code: SAVE1234']);
    assert.equal(d.dealPrice, '$12.99', line);
  }
  for (const line of ['Price: €12.99', 'Price: £12.99', 'Price: ¥1299',
    'Price: CAD 12.99', 'Price: CA$12.99', 'Price: AUD 12.99', 'Price: EUR 12.99']) {
    const d = await draft([line, 'Code: SAVE1234']);
    assert.equal(d.dealPrice, null, line);
    assert.equal(d.unsupportedCurrency, true, line);
    assert.ok(issues(d).includes('unsupported currency in email price'), line);
    assert.equal(validateDraft(d, 0, NOW).valid, false, line);
  }
  // Foreign original price is dropped and flagged, never converted.
  const mixed = await draft(['Deal Price: $12.99', 'Original Price: €29.99', 'Code: SAVE1234']);
  assert.deepEqual([mixed.dealPrice, mixed.originalPrice, mixed.unsupportedCurrency], ['$12.99', null, true]);
  assert.equal(validateDraft(mixed, 0, NOW).valid, false);
});

test('three-decimal prices are held for review, never silently rounded', async () => {
  // Documented rule: $12.999 is ambiguous (12.99 vs 13.00 vs a typo), so it
  // is NOT normalized; the draft is flagged for manual review.
  assert.equal(normalizeEmailPrice('$12.999'), null);
  const d = await draft(['Deal Price: $12.999', 'Original Price: $29.99', 'Code: SAVE1234']);
  assert.equal(d.dealPrice, null);
  assert.equal(d.priceNeedsReview, true);
  assert.ok(issues(d).includes('no deal price in email'));
  assert.ok(issues(d).includes('malformed deal price needs manual review'));
});

test('campaign IDs, commissions and budgets are ignored for price/code/expiry', async () => {
  const d = await draft([
    'Campaign ID: 12345678', 'Commission: 20%', 'Commission: $5.00',
    'Budget: $500', 'CC Commission Rate: 15%',
    'Deal Price: $12.99', 'Code: SAVE1234', 'End Date: Jan 5, 2027',
  ]);
  assert.deepEqual([d.dealPrice, d.discountCode, d.expirationDate],
    ['$12.99', 'SAVE1234', '2027-01-05T00:00:00.000Z']);
  // With no real price, commission/budget amounts must not become the price.
  const none = await draft(['Commission: $5.00', 'Budget: $500', 'Code: SAVE1234']);
  assert.equal(none.dealPrice, null);
  assert.ok(issues(none).includes('no deal price in email'));
});

test('reversed or equal prices are flagged for review, never swapped', async () => {
  const reversed = await draft(['Deal Price: $29.99', 'Original Price: $12.99', 'Code: SAVE1234']);
  assert.deepEqual([reversed.dealPrice, reversed.originalPrice], ['$29.99', '$12.99']);
  assert.ok(issues(reversed).includes('deal price is not below original price'));
  assert.equal(validateDraft(reversed, 0, NOW).valid, false);
  const equal = await draft(['Deal Price: $12.99', 'Original Price: $12.99', 'Code: SAVE1234']);
  assert.ok(issues(equal).includes('deal price is not below original price'));
  const fine = await draft(['Deal Price: $12.99', 'Original Price: $29.99', 'Code: SAVE1234']);
  assert.equal(validateDraft(fine, 0, NOW).valid, true);
});

// ── Expiration ───────────────────────────────────────────────────────────────

test('full month names and inconsistent expiry labels/formats parse', async () => {
  const expected = '2027-01-05T00:00:00.000Z';
  for (const line of [
    'End Date: January 5, 2027', 'End Date: 5 January 2027',
    'End Date: January 5th, 2027', 'End Date: 5th January 2027',
    'Ends Jan 5', 'Ends: Jan 5, 2027', 'Expires: 01/05/2027',
    'Expires 01-05-27', 'Expires on January 5, 2027',
    'Valid until: 2027-01-05', 'Valid through January 5, 2027',
    'Valid thru 1/5/2027', 'Expiration: Jan. 5, 2027',
    'Code End Date: 1/5/27', 'Ends 2027/01/05', 'Offer ends January 5th, 2027',
    'Campaign ends Jan 5, 2027', 'End date - 01/05/2027',
  ]) {
    const d = await draft(['Deal Price: $12.99', 'Code: SAVE1234', line]);
    assert.equal(d.expirationDate, expected, line);
    assert.equal(d.expirationDateInvalid, false, line);
  }
  assert.equal(parseExpirationDate('5 January 2027', NOW).expirationDate, expected);
  // Round 5 rollover preserved: no-year Jan date in late Dec means next year,
  // a recently-past explicit date stays expired.
  const expired = await draft(['Deal Price: $12.99', 'Code: SAVE1234', 'End Date: December 20, 2026']);
  assert.ok(issues(expired).includes('deal has expired'));
  const rolling = await draft(['Deal Price: $12.99', 'Code: SAVE1234', 'Ends January 5']);
  assert.equal(rolling.expirationDate, expected);
});

// ── Synthetic 12-product email: expected vs actual ──────────────────────────
// Models the Round 6 live pattern (12 extracted) with mixed seller formats.
// 9 are publishable; 3 must be held: genuinely expired, unsupported
// currency, reversed prices. Nothing is invented from the missing fixture.

test('synthetic 12-product email: 12 extracted, 9 valid, 3 held with reasons', async () => {
  const card = (n, lines) => [`${n}. Synthetic Product ${n}`,
    `https://www.amazon.com/dp/B${String(n).padStart(9, '0')}`, ...lines].join('\n');
  const text = [
    card(1, ['Deal Price: $10.99', 'Original Price: $19.99', 'Code: SYNTH001', 'End Date: January 5, 2027']),
    card(2, ['Price after code: USD 11.99', 'Promo code SYNTH002', 'Ends Jan 6']),
    card(3, ['Only $12.99', 'Use code (SYNTH003)', 'Valid until: 2027-01-07']),
    card(4, ['Sale Price: US$13.99', 'Coupon code: SYNTH004', 'Expires 01-08-27']),
    card(5, ['Final price: $14.99 - $16.99', 'Your code is SYNTH005']),
    card(6, ['Now $15.99', 'Was $25.99', 'Enter promo code SYNTH006 at checkout']),
    card(7, ['Campaign ID: 87654321', 'Commission: $4.00', 'Budget: $300',
      'Deal Price: $16.99', 'Code: SYNTH007', 'End Date: 5 January 2027']),
    card(8, ['Discounted price: 17.99$', 'code: synth008']),
    card(9, ['Price: $18.99', 'No code required', 'Ends January 9, 2027']),
    card(10, ['Deal Price: $19.99', 'Code: SYNTH010', 'End Date: December 20, 2026']),
    card(11, ['Price: €20.99', 'Code: SYNTH011']),
    card(12, ['Deal Price: $29.99', 'Original Price: $21.99', 'Code: SYNTH012']),
  ].join('\n');
  const { drafts } = await extractAllProducts('', text, '', { now: NOW });
  assert.equal(drafts.length, 12);
  const actual = drafts.map(d => [d.dealPrice, d.discountCode, validateDraft(d, 0, NOW).valid]);
  assert.deepEqual(actual, [
    ['$10.99', 'SYNTH001', true], ['$11.99', 'SYNTH002', true],
    ['$12.99', 'SYNTH003', true], ['$13.99', 'SYNTH004', true],
    ['$14.99', 'SYNTH005', true], ['$15.99', 'SYNTH006', true],
    ['$16.99', 'SYNTH007', true], ['$17.99', 'SYNTH008', true],
    ['$18.99', null, true],
    ['$19.99', 'SYNTH010', false], [null, 'SYNTH011', false],
    ['$29.99', 'SYNTH012', false],
  ]);
  assert.ok(issues(drafts[9]).includes('deal has expired'));
  assert.ok(issues(drafts[10]).includes('unsupported currency in email price'));
  assert.ok(issues(drafts[11]).includes('deal price is not below original price'));
});

// ── Real fixture regression (forwarded seller email, 2026-12-23) ────────────
// Product data transcribed from the forwarded "13 Good share，thanks" email;
// personal names/addresses and forwarded-wrapper headers are omitted. The
// email lists 13 numbered products, but #2 and #9 are the same offer, so
// 12 unique drafts is correct — matching the Round 6 live "12 extracted".
// Baseline (27e716c) on this email: 6 valid (one € price silently stored as
// USD), 6 rejected; live approved 5 = 6 valid minus one held at image/title
// verification. Round 7 expected: 8 valid, 4 held with specific reasons.

const FIXTURE = `
1
 Product Name:Vicentorra Magic Foam Painting Kit for Kids - Unicorn 3D Puffy Art Craft
Discount: 50%
Code:MJM1219
Reg.Price:14.99
Final Price: 7.49
Start Time : 12-19-上5
Expiration Date : 12-31-24
URL: https://www.amazon.com/dp/B0FWCLCDMH
2
 Product Name: RESARE Bath Mat for Bathroom
Discount: 50%OFF
Code: CW4M5UOW
Budget for this code is:$10000
Original Price: 18.99-49.99
Deal Price: 9.49-24.99
Start Date:2026-12-21 05:10:00 PST
Expiration Date: 2026-12-31 23:59:59 PST
Product Link:https://www.amazon.com/dp/B0HG158XWW?th=1
3
 Product Name：27/36/43×15 Inch Silicone Food Warming Mat
OFF：50%
Code: PF12Y5WE
Deal Price: 16.99-24.99
Original Price: 33.99-49.99
Start Time: 2026-12-21 03:20:05 PST
End Time: 2026-12-31 23:59:59 PST2
ACC：2JT1DZ2PDW5KW
https://www.amazon.com/gp/product/B0HJ28RJZ2
4
| Product Name keratin hair mask50%offCode: LTUPWIC9Deal price:19.89Original price:9.95End Day：20261221CC time：20270131CC ID：Code Budget：Link：https://www.amazon.com/dp/B0DBHJDTYQ?th=1 |
5
 Product Name：Stand Up Weed Puller Tool with Long Handle
30%off
Code:  I1ZIWHJK
Deal price: 27.93
Original price: 39.99
End Day：2026-12-31 23:59 PST
CC time：2026-12-21 00:00 PST
CC ID：
Code Budget：6000
Link： https://www.amazon.com/dp/B0FPB3G51F
6
 Product name: 50%off Cat Litter Deodorizer
Discount: 50%OFF
Code:A8A2KANM
Deal Price : 17.99$
Original price:35.99$
Start Day:2026-12-21 00:01PDT
End Day: 2026-12-27 23:59PDT
creator connection Name:15% Commission! Say Goodbye to Litter Box Odor
creator connection ID: 3UBITGEAWLFNQ
Link：https://www.amazon.com/dp/B0GYRH7N9Y
7
 Product name:Heated Vest with Battery Pack
%off 50%
code: HTVB7CUC
Deal Price : 29.99
Original price:59.99
Start date：2026-12-21 00:00:00 PST
End Day: 2026-12-31 23:59:59 PST
Link: www.amazon.com/dp/B0BYZ95MHY
8
 Product name:Men's Linen Short Sleeve Button Down Casual Beach Shirts
50%off
code:E9JZXYL5
Deal Price : 7.49-9.99
Original price: 14.99-19.99
Start Day:2026-12-11 06:00 PDT
End Day:2026-1-5 23:59 PDT
5ca5759f-2d66-4ffb-bad8-1abe21d5e71d
https://www.amazon.com/Drazivon-Shirts/dp/B0GWGTMB7F
9
 Product Name: RESARE Bath Mat for Bathroom
Discount: 50%OFF
Code: CW4M5UOW
Budget for this code is:$10000
Original Price: 18.99-49.99
Deal Price: 9.49-24.99
Start Date:2026-12-21 05:10:00 PST
Expiration Date: 2026-12-31 23:59:59 PST
Product Link:https://www.amazon.com/dp/B0HG158XWW?th=1
10
 Product Name：SANFELA 5 Ply Clad 10 Pcs Stainless Steel Pots and Pans Set
40%off
Code: 67L4W7HQ
Deal price: 137.99€
Original price:229.99€
End Day：2026-12-31
CC time：
CC ID：
Code Budget：10000
Link：https://www.amazon.com/dp/B0F9XZ5G3C?th=1
11
 Product Name： Bird Feeder with Camera
40%off
Code: NER8VDJC
Deal price: USD29.995
Original price: USD49.99
End Day：Dec 31, 2026, 11:59:59 PM PST
CC time：
CC ID：
Code Budget：USD5000
Link：https://www.amazon.com/Hiseeu/dp/B0D4CLYWC7?th=1
12
 Product name:  JINXING Solar Motion Sensor Spotlight for Outdoor Pathways
Discount ratio:50%
Discount code: T924TQFG
Original Price:29.72$
Deal Price: 14.86$
Code work for：all
Code Start Date:  2026-12-20
Code End Date:  2026-12-30
ACC Campaign Name:  JINXING - Solar lights
ACC Campaign ID:20S4RMCMP7LDT
ACC Commission rate:10%
Link: https://www.amazon.com/dp/B0GSMLW5P1
13
 Product Name: WILNARA Natural Talalay Latex Pillow
Discount: Approx. 35% OFF (18% On-Page Discount + Extra 20% OFF Code)
Code: 1XL4HIPT
Deal Price: $52.28
Original Price: $79.99
Start Day: December 22, 2026, 6:00 AM PST
End Day: December 31, 2026, 11:59 PM PST
Link: https://www.amazon.com/gp/product/B0HJRX85G9?th=1
`;

test('real fixture: 13 entries -> 12 unique, 8 valid, 4 held with reasons', async () => {
  const { drafts } = await extractAllProducts('', FIXTURE, '', { now: NOW });
  assert.equal(drafts.length, 12, 'duplicate #9 must dedupe against #2');
  const byAsin = Object.fromEntries(drafts.map(d => [d.asin, d]));
  // [asin, dealPrice, originalPrice, code, valid]
  const expected = [
    ['B0FWCLCDMH', '$7.49', '$14.99', 'MJM1219', false],   // #1 expiry 12-31-24 ambiguous
    ['B0HG158XWW', '$9.49', '$18.99', 'CW4M5UOW', true],   // #2 (= #9 duplicate)
    ['B0HJ28RJZ2', '$16.99', '$33.99', 'PF12Y5WE', true],  // #3 PST2 typo, ACC ignored
    ['B0DBHJDTYQ', '$19.89', '$9.95', 'LTUPWIC9', false],  // #4 mashed cell, reversed, ended 12-21
    ['B0FPB3G51F', '$27.93', '$39.99', 'I1ZIWHJK', true],  // #5
    ['B0GYRH7N9Y', '$17.99', '$35.99', 'A8A2KANM', true],  // #6 trailing $, commission name
    ['B0BYZ95MHY', '$29.99', '$59.99', 'HTVB7CUC', true],  // #7 scheme-less www link
    ['B0GWGTMB7F', '$7.49', '$14.99', 'E9JZXYL5', true],   // #8 end 2026-1-5 -> Jan 2027
    ['B0F9XZ5G3C', null, null, '67L4W7HQ', false],         // #10 euro prices
    ['B0D4CLYWC7', null, '$49.99', 'NER8VDJC', false],     // #11 USD29.995 three-decimal
    ['B0GSMLW5P1', '$14.86', '$29.72', 'T924TQFG', true],  // #12 ACC campaign ignored
    ['B0HJRX85G9', '$52.28', '$79.99', '1XL4HIPT', true],  // #13 full-month dates
  ];
  for (const [asin, price, original, code, valid] of expected) {
    const d = byAsin[asin];
    assert.ok(d, asin);
    assert.deepEqual([d.dealPrice, d.originalPrice, d.discountCode,
      validateDraft(d, 0, NOW).valid], [price, original, code, valid], asin);
  }
  assert.ok(issues(byAsin.B0FWCLCDMH).includes('expiration date needs manual review'));
  assert.ok(issues(byAsin.B0DBHJDTYQ).includes('deal price is not below original price'));
  assert.ok(issues(byAsin.B0DBHJDTYQ).includes('deal has expired'));
  assert.ok(issues(byAsin.B0F9XZ5G3C).includes('unsupported currency in email price'));
  assert.ok(issues(byAsin.B0D4CLYWC7).includes('malformed deal price needs manual review'));
  // #8 year-typo roll and #3/#13 expirations land in the future.
  assert.equal(byAsin.B0GWGTMB7F.expirationDate, '2027-01-06T06:59:00.000Z');
  assert.equal(byAsin.B0HJ28RJZ2.expirationDate, '2027-01-01T07:59:59.000Z');
  assert.equal(byAsin.B0HJRX85G9.expirationDate, '2027-01-01T07:59:00.000Z');
  assert.equal(byAsin.B0D4CLYWC7.expirationDate, '2027-01-01T07:59:59.000Z');
});
