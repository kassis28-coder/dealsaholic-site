import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { followDealCTA, followDealPrompts } from "../netlify/functions/social-caption-bank.mjs";
test("all rotating CTAs ask people to follow and do not invent scarcity", () => {
  assert.equal(new Set(followDealPrompts).size, followDealPrompts.length);
  for (const cta of followDealPrompts) {
    assert.match(cta, /follow me/i);
    assert.doesNotMatch(cta, /only \d+ left|ends today|guaranteed/i);
  }
  assert.equal(followDealCTA("Product"), followDealCTA("Product"));
  assert.ok(new Set(["dress","boots","speaker","bag","shirt","camera","coat"].map(followDealCTA)).size > 1);
});
test("all scheduled Facebook deal captions and Instagram use the follow CTA", () => {
  for (const file of ["post-image-deals-to-facebook-dealsaholic2.mjs", "instagram-plan-utils.mjs", "publish-social-deals.mjs"]) {
    const src = readFileSync(new URL("../netlify/functions/" + file, import.meta.url), "utf8");
    assert.match(src, /followDealCTA\((?:fields|deal|slot)\.title\)/, file);
  }
});

test("both Facebook publishers delegate to the editorial caption with follow CTA", () => {
  for (const file of ["post-to-facebook.mjs", "post-to-facebook-101savings.mjs"]) {
    const src = readFileSync(new URL("../netlify/functions/" + file, import.meta.url), "utf8");
    assert.match(src, /facebookEditorialCaption\(deal,/);
  }
  const src = readFileSync(new URL("../netlify/functions/facebook-editorial.mjs", import.meta.url), "utf8");
  assert.match(src, /followDealCTA\(title\)/);
});
