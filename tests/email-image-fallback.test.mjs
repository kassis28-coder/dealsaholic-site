import test from 'node:test';
import assert from 'node:assert/strict';
import { isProductImageUrl, isAmazonCdnImage, resolveEmailImage } from '../netlify/functions/lib/email-image-fallback.mjs';
const asin = 'B0HKWR39D9';
const imageUrl = 'https://m.media-amazon.com/images/I/81iX+5sa7vL._SL1000_.jpg';
const opts = { endpoint: 'https://resolver.example/image', token: 'test' };
test('rejects product links, placeholders and unsafe schemes', () => {
  for (const u of ['https://www.amazon.com/dp/'+asin, 'https://images-na.ssl-images-amazon.com/images/P/'+asin+'.01.LZZZZZZZ.jpg', 'data:image/png;base64,AAAA', 'https://example.com/tracking.gif']) assert.equal(isProductImageUrl(u), false);
  assert.equal(isProductImageUrl(imageUrl), true);
  assert.equal(isAmazonCdnImage('https://images.amazon.com/images/I/example.jpg'), true);
});
test('resolver requires configuration and valid ASIN', async () => {
  assert.equal(await resolveEmailImage(asin, {endpoint:'',token:''}), null);
  assert.equal(await resolveEmailImage('bad', opts), null);
});
test('resolves only matching ASIN and verified image response', async () => {
  let calls = 0;
  const fetcher = async (url, options) => {
    calls++;
    if (calls === 1) {
      assert.equal(new URL(url).searchParams.get('asin'), asin);
      assert.equal(options.redirect, 'error');
      return Response.json({asin,imageUrl});
    }
    assert.equal(url,imageUrl);
    return new Response(new Uint8Array([255,216,255]), {headers:{'content-type':'image/jpeg'}});
  };
  assert.equal(await resolveEmailImage(asin,{...opts,fetcher}), imageUrl);
  assert.equal(calls,2);
});
test('rejects mismatched products, non-image responses and network failures', async () => {
  assert.equal(await resolveEmailImage(asin,{...opts,fetcher:async()=>Response.json({asin:'B000000000',imageUrl})}),null);
  let n=0;
  assert.equal(await resolveEmailImage(asin,{...opts,fetcher:async()=>++n===1?Response.json({asin,imageUrl}):new Response('error',{headers:{'content-type':'text/html'}})}),null);
  assert.equal(await resolveEmailImage(asin,{...opts,fetcher:async()=>{throw Error('offline')}}),null);
});
