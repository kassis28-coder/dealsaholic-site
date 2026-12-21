import assert from "node:assert/strict";
import test from "node:test";
import { approvedFacebookCreative, facebookEditorialCaption } from "../netlify/functions/facebook-editorial.mjs";
const base = { title: "Sample sweater", price: "$20", discountCode: "SAVE", url: "https://example.com/sweater" };
const editorial = { approved: true, styleVersion: "luxury-lifestyle-editorial-v1", rightsConfirmed: true,
  anchorTitle: base.title, anchorPrice: base.price, anchorCode: base.discountCode,
  imageUrl: "https://example.com/outfit.jpg", approvedAt: new Date(Date.now()-1000).toISOString(),
  expiresAt: new Date(Date.now()+3600000).toISOString(), aiGenerated: true,
  items: [{ label: "Sweater", url: base.url }, { label: "Boots", url: "https://example.com/boots" }] };
test("approved exact current creative includes all outfit links and disclosures", () => {
  const deal = { ...base, facebookEditorial: editorial };
  assert.equal(approvedFacebookCreative(deal), editorial);
  for (const page of ["dealsaholic", "savings101"]) {
    const c = facebookEditorialCaption(deal, page);
    for (const item of editorial.items) assert.ok(c.includes(item.url));
    assert.match(c, /AI-generated/); assert.match(c, /commission/);
    assert.match(c, /follow me/i); assert.match(c, /SAVE/); assert.match(c, /\$20/);
  }
});
test("changes, duplicate links, missing rights and expired image reject the editorial", () => {
  for (const deal of [
    { ...base, price: "$25", facebookEditorial: editorial },
    { ...base, discountCode: "NEW", facebookEditorial: editorial },
    { ...base, facebookEditorial: {...editorial, rightsConfirmed: false} },
    { ...base, facebookEditorial: {...editorial, expiresAt: new Date(Date.now()-1).toISOString()} },
    { ...base, facebookEditorial: {...editorial, items: [editorial.items[0],editorial.items[0]]} },
    { ...base, facebookEditorial: {...editorial, items: [{label:"Boots",url:"http://example.com"}]} }
  ]) assert.equal(approvedFacebookCreative(deal), null);
});
test("fallback keeps original deal link, price, promo and CTA without exaggeration", () => {
  for (const page of ["dealsaholic", "savings101"]) {
    const c = facebookEditorialCaption(base,page);
    assert.ok(c.includes(base.title)); assert.ok(c.includes(base.url));
    assert.match(c,/\$20/); assert.match(c,/SAVE/);
    assert.match(c,/follow me/i); assert.doesNotMatch(c,/AI-generated|only \d+ left|I wore|I bought/);
  }
});
