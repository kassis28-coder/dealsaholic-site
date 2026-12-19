import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { APP_URL, promoCaption, promoPages, promoSlot, runPromo } from "../netlify/functions/lib/facebook-app-promo.mjs";

const env = {
  FB_PAGE_ID: "1", FB_PAGE_TOKEN: "token1",
  FACEBOOK_PAGE_ID: "1", FACEBOOK_PAGE_TOKEN: "token1",
  FB_PAGE_ID_101SAVINGS: "2", FB_PAGE_TOKEN_101SAVINGS: "token2",
  FB_PAGE_ID_DEALSAHOLIC2: "3", FB_PAGE_TOKEN_DEALSAHOLIC2: "token3",
  FB_POSTING_ENABLED_DEALSAHOLIC2: "true", FB_DRY_RUN_DEALSAHOLIC2: "false",
  SHOPFORLESS_PAGE_ID: "4", SHOPFORLESS_PAGE_TOKEN: "token4",
};
function mockStore() {
  const values = new Map();
  return {
    get: async key => values.get(key) || null,
    setJSON: async (key, value) => { values.set(key, value); },
    values,
  };
}
const winter = new Date("2026-12-19T15:10:00Z");

test("UTC cron runs one approved Eastern slot daily across winter, summer and DST changes", () => {
  const src = readFileSync(new URL("../netlify/functions/post-facebook-app-promo.mjs", import.meta.url), "utf8");
  assert.match(src, /schedule: "10 14,15 \* \* \*"/);
  for (const date of ["2026-12-19", "2027-03-14", "2027-07-19", "2027-11-07"]) {
    const slots = [14, 15].map(h => promoSlot(new Date(date + "T" + h + ":10:00Z"))).filter(Boolean);
    assert.deepEqual(slots, [date]);
  }
  assert.equal(promoSlot(new Date("2026-12-19T04:10:00Z")), null);
});
test("captions vary and every one includes the real cross-platform download link", () => {
  const captions = Array.from({ length: 7 }, (_, i) => promoCaption("2026-12-" + (19 + i)));
  assert.equal(new Set(captions).size, 7);
  assert.ok(captions.every(c => c.includes(APP_URL) && c.includes("iPhone or Android")));
  const page = readFileSync(new URL("../public/app/index.html", import.meta.url), "utf8");
  assert.match(page, /apps\.apple\.com\/us\/app\/deals-aholic\/id6820188923/);
  assert.match(page, /play\.google\.com\/store\/apps\/details\?id=com\.dealsaholic\.app/);
});
test("targets distinct connected pages, preserves paused page safeguards and ignores missing credentials", () => {
  assert.deepEqual(promoPages(env).map(p => p.id), ["1","2","3","4"]);
  assert.deepEqual(promoPages({...env, FACEBOOK_PAGE_ID: "5", FACEBOOK_PAGE_TOKEN: "token5"}).map(p => p.id), ["1","5","2","3","4"]);
  assert.ok(!promoPages({...env, FB_DRY_RUN_DEALSAHOLIC2: "true"}).some(p => p.id === "3"));
  assert.deepEqual(promoPages({}), []);
});
test("posts once per connected page per day and uses exact app link", async () => {
  const store = mockStore();
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return Response.json({ id: "post-" + calls.length });
  };
  const first = await runPromo({ now: winter, env, store, fetchImpl });
  assert.equal(first.results.length, 4);
  assert.ok(first.results.every(r => r.status === "published"));
  assert.equal(calls.length, 4);
  for (const c of calls) {
    assert.equal(c.opts.method, "POST");
    assert.equal(c.opts.body.get("link"), APP_URL);
    assert.ok(c.opts.body.get("message").includes(APP_URL));
  }
  const repeat = await runPromo({ now: winter, env, store, fetchImpl });
  assert.ok(repeat.results.every(r => r.status === "already_attempted"));
  assert.equal(calls.length, 4);
  await runPromo({ now: new Date("2026-12-20T15:10:00Z"), env, store, fetchImpl });
  assert.equal(calls.length, 8);
});
test("an uncertain response never duplicates and a rejected page does not block the others", async () => {
  const store = mockStore();
  const calls = [];
  const fetchImpl = async url => {
    calls.push(url);
    if (url.endsWith("/1/feed")) throw Error("timeout");
    if (url.endsWith("/2/feed")) return Response.json({ error: { code: 190 } }, { status: 400 });
    return Response.json({ id: "post" });
  };
  const result = await runPromo({ now: winter, env, store, fetchImpl });
  assert.deepEqual(result.results.map(r => r.status), ["uncertain", "rejected", "published", "published"]);
  await runPromo({ now: winter, env, store, fetchImpl });
  assert.equal(calls.length, 4);
});
test("no state or network contact outside allowed schedule", async () => {
  const result = await runPromo({ now: new Date("2026-12-19T05:00:00Z"), env, store: null, fetchImpl: () => { throw Error("unexpected"); } });
  assert.equal(result.skipped, "outside_daily_slot");
});
