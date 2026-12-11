import assert from 'node:assert/strict';
import test from 'node:test';
import { extractAllProducts, validateDraft } from '../netlify/functions/submit-email-deal.mjs';

test('a Cindy-style coded deal produces one complete draft despite a repeated URL in HTML', async () => {
  const text = `#1
50% off WIHOLL Two Piece Sets
50% off Code: ZAAKHX4C
13.99(Reg.27.99)
https://www.amazon.com/dp/B0H1WCH79Q
End Date: 2026-09-30

#2
50% off CASLY LAMIIT 2 Piece Skirt Sets
50% off Code: BN798UF4
16.99-19.49(Reg.33.99-38.99)
https://www.amazon.com/dp/B0GXFQ19DV?th=1&psc=1
End Date: 2026-09-30`;
  const html = '<a href="https://www.amazon.com/dp/B0H1WCH79Q?tag=sample">WIHOLL</a>';
  const { drafts } = await extractAllProducts(html, text, '');

  assert.equal(drafts.length, 2);
  assert.deepEqual(drafts.map(d => [d.asin, d.dealPrice, d.discountCode]), [
    ['B0H1WCH79Q', '$13.99', 'ZAAKHX4C'],
    ['B0GXFQ19DV', '$16.99', 'BN798UF4'],
  ]);
  assert.equal(drafts[0].expirationDate, '2026-09-30T00:00:00.000Z');
});

test('a URL absent from structured cards still reaches fallback once', async () => {
  const text = `#1
50% off WIHOLL Two Piece Sets
50% off Code: ZAAKHX4C
13.99(Reg.27.99)
https://www.amazon.com/dp/B0H1WCH79Q`;
  const html = '<a href="https://www.amazon.com/dp/B0GXFQ19DV">Another product</a>';
  const { drafts } = await extractAllProducts(html, text, '');

  assert.equal(drafts.length, 2);
  assert.equal(drafts[1].asin, 'B0GXFQ19DV');
  assert.equal(drafts[1].discountCode, null);
  assert.equal(validateDraft(drafts[1], 1).valid, false);
  assert.equal(validateDraft(drafts[0], 0).valid, true);
});

test('expired email offers are not reimported during replay', () => {
  const draft = { amazonUrl: 'https://www.amazon.com/dp/B0H1WCH79Q', asin: 'B0H1WCH79Q',
    dealPrice: '$13.99', discountCode: 'ZAAKHX4C', expirationDate: '2020-09-30T23:59:00Z' };
  assert.deepEqual(validateDraft(draft, 0).issues, ['deal has expired']);
});

const numberedOffer = ({number, title, name, code, asin, price, end, prefix = ''}) =>
  `${prefix}#${number} ${title}
Creator Connection ID: CAMPAIGN${number}
CC Commission Rate: 10%
Original Price: 29.99
Discount Price: ${price}
Code: ${code}
End: ${end}
Link: https://www.amazon.com/dp/${asin}
Name: ${name}`;

const offerA = {number: 16, title:'Off the Shoulder Sweatshirt', name:'LASLULU Off the Shoulder Sweatshirt', code:'EXAMPLE16', asin:'B000000016', price:'16.79', end:'2026-12-11 11:59:59 PM PST'};
const offerB = {number: 17, title:'Peplum Cinched Waist', name:'PINKMSTYLE Peplum Blouse\nLong Sleeve', code:'EXAMPLE17', asin:'B000000017', price:'15.98', end:'2026-12-9 11:59 PM PST', prefix:'[image: photo.png] [image: photo.png]'};

test('numbered offers with trailing names keep title, ASIN, coupon, prices and Pacific expiry together', async () => {
  const text = [numberedOffer(offerA), numberedOffer(offerB), '[image: tracker] footer'].join('\r\n');
  const html = '<img src="https://m.media-amazon.com/images/I/example.jpg"><a href="https://www.amazon.com/dp/B000000017">Peplum</a>';
  const { drafts } = await extractAllProducts(html, text, '');
  assert.deepEqual(drafts.map(d => [d.productName, d.asin, d.discountCode, d.dealPrice, d.originalPrice, d.expirationDate]), [
    ['LASLULU Off the Shoulder Sweatshirt', offerA.asin, offerA.code, '$16.79', '$29.99', '2026-12-12T07:59:59.000Z'],
    ['PINKMSTYLE Peplum Blouse Long Sleeve', offerB.asin, offerB.code, '$15.98', '$29.99', '2026-12-10T07:59:00.000Z'],
  ]);
  assert.ok(drafts.every(d => d.imageUrl === null && d.requireVerifiedTitle));
});

test('accepts the feed’s 24-hour time with redundant PM and attached PDT', async () => {
  const { drafts } = await extractAllProducts('', [
    numberedOffer({...offerA, end: '2026-12-31 23:59:00 PM PST'}),
    numberedOffer({...offerB, end: '2026-12-31-23:59PDT'}),
  ].join('\n'), '');
  assert.deepEqual(drafts.map(d => d.expirationDate), ['2027-01-01T07:59:00.000Z','2027-01-01T06:59:00.000Z']);
});

test('an invalid expiry or competing Amazon URL cannot produce a publishable coded offer', async () => {
  const { drafts } = await extractAllProducts('', [
    numberedOffer({...offerA, end:'2026-02-30 23:59 PST'}),
    numberedOffer(offerB) + '\nhttps://www.amazon.com/dp/B000000099',
  ].join('\n'), '');
  assert.equal(drafts.length, 3);
  assert.ok(drafts.every(d => !d.discountCode && !validateDraft(d, 0).valid));
});

test('a dollar-off code wins over eligibility prose without leaking into the title', async () => {
  const text = ['#1','43% off Softshell Jacket','$23 off Code: EXAMPLE23','29.99(Reg.52.99)','https://www.amazon.com/dp/B000000001','Code works for all','#2','50% off Canvas Bag','14.99(Reg.29.99)','https://www.amazon.com/dp/B000000002','Code works for all'].join('\n');
  const { drafts } = await extractAllProducts('', text, '');
  assert.deepEqual(drafts.map(d => [d.asin, d.productName, d.discountCode, d.dealPrice]), [
    ['B000000001','Softshell Jacket','EXAMPLE23','$29.99'],
    ['B000000002','Canvas Bag',null,'$14.99'],
  ]);
  assert.equal(validateDraft(drafts[1], 1).valid, false);
  assert.equal(validateDraft({...drafts[0],discountCode:'WORKS'},0).valid,false);
});

test('multiple actual codes in the same offer remain ambiguous', async () => {
  const text = ['#1','40% off Casual Top','$5 off Code: EXAMPLE05','Code: EXAMPLE40','14.99(Reg.25.00)','https://www.amazon.com/dp/B000000003','Code works for all'].join('\n');
  const {drafts}=await extractAllProducts('',text,'');
  assert.equal(drafts[0].discountCode,null);
  assert.equal(validateDraft(drafts[0],0).valid,false);
});
