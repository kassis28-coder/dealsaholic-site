import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (name) => readFileSync(new URL("../netlify/functions/" + name, import.meta.url), "utf8");
const newYork = new Intl.DateTimeFormat("en-US", {timeZone:"America/New_York", hour:"2-digit", hourCycle:"h23"});
const expected = {
  "post-to-facebook.mjs": 0,
  "post-image-deals-to-facebook-dealsaholic2.mjs": 20,
  "post-to-facebook-101savings-scheduled.mjs": 40,
  "post-deals-to-telegram.mjs": 7
};
for (const [name, minute] of Object.entries(expected)) {
  test(name + " schedules one slot per local hour 06–23 in winter and summer", () => {
    const src = read(name);
    assert.match(src, /if \(Number\(localHour\) < 6\) return new Response\(null, \{ status: 204 \}\)/);
    const cron = src.match(/schedule:\s*"([^"]+)"/)[1];
    assert.equal(cron, minute + " 0-4,10-23 * * *");
    for (const day of ["2026-12-19", "2027-07-19"]) {
      const localHours = [];
      const allowedUTC = new Set([0,1,2,3,4,10,11,12,13,14,15,16,17,18,19,20,21,22,23]);
      const noon = new Date(day + "T12:00:00Z");
      for (let h = 0; h < 24; h++) {
        const d = new Date(noon);
        d.setUTCHours(h, minute, 0, 0);
        const localHour = Number(newYork.format(d));
        if (allowedUTC.has(h) && localHour >= 6) localHours.push(localHour);
      }
      assert.deepEqual(localHours.sort((a,b)=>a-b), Array.from({length:18}, (_,i)=>i+6));
    }
  });
}
test("legacy publishers have no schedule and default to a non-publishing response", async () => {
  for (const name of ["post-amazon-deals-to-facebook.mjs", "post-queued-deal.mjs", "retry-dealsaholic2-telegram.mjs"]) {
    const src = read(name);
    assert.doesNotMatch(src, /export const config\s*=/);
    const handler = src.slice(src.lastIndexOf("export default async function handler()"));
    assert.match(handler, /dedicated_social_schedulers_active/);
    assert.doesNotMatch(handler, /fetch\(|getStore\(/);
    const module = await import("data:text/javascript," + encodeURIComponent(handler));
    const response = await module.default();
    assert.equal((await response.json()).reason, "dedicated_social_schedulers_active");
  }
});
test("Facebook Page 2 forwarding is disabled, Telegram scheduled posts are silent", () => {
  assert.match(read("post-image-deals-to-facebook-dealsaholic2.mjs"), /const TELEGRAM_FORWARDING_ENABLED = false;/);
  const tg = read("post-deals-to-telegram.mjs");
  assert.equal((tg.match(/disable_notification: true/g) || []).length, 2);
});
