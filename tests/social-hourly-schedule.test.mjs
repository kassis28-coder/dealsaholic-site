import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (name) => readFileSync(new URL("../netlify/functions/" + name, import.meta.url), "utf8");
const newYork = new Intl.DateTimeFormat("en-US", {timeZone:"America/New_York", hour:"2-digit", hourCycle:"h23"});
const easternDate = new Intl.DateTimeFormat("en-CA", {timeZone:"America/New_York", year:"numeric", month:"2-digit", day:"2-digit"});
const expected = {
  "post-to-facebook.mjs": { minute: 0, cutoff: 23 },
  "post-image-deals-to-facebook-dealsaholic2.mjs": { minute: 20, cutoff: 23 },
  "post-to-facebook-101savings-scheduled.mjs": { minute: 40, cutoff: 23 },
  "post-deals-to-telegram.mjs": { minute: 7, cutoff: 24 }
};
for (const [name, { minute, cutoff }] of Object.entries(expected)) {
  test(name + " schedules only the approved Eastern posting window in winter and summer", () => {
    const src = read(name);
    const guard = src.match(/if \((Number\(localHour\).*?)\) return new Response\(null, \{ status: 204 \}\)/)?.[1];
    assert.equal(guard, cutoff === 23 ? "Number(localHour) < 6 || Number(localHour) >= 23" : "Number(localHour) < 6");
    const cron = src.match(/schedule:\s*"([^"]+)"/)[1];
    assert.equal(cron, minute + (cutoff === 23 ? " 0-3,10-23 * * *" : " 0-4,10-23 * * *"));
    const allowedUTC = new Set();
    for (const range of cron.split(" ")[1].split(",")) {
      const [first, last = first] = range.split("-").map(Number);
      for (let h = first; h <= last; h++) allowedUTC.add(h);
    }
    for (const day of ["2026-12-19", "2027-03-14", "2027-07-19", "2027-11-07"]) {
      const localHours = [];
      const midnight = new Date(day + "T00:00:00Z");
      for (let h = 0; h < 48; h++) {
        const d = new Date(midnight);
        d.setUTCHours(h, minute, 0, 0);
        if (easternDate.format(d) !== day) continue;
        const localHour = Number(newYork.format(d));
        if (allowedUTC.has(d.getUTCHours()) && localHour >= 6 && localHour < cutoff) localHours.push(localHour);
      }
      assert.deepEqual(localHours.sort((a,b)=>a-b), Array.from({length:cutoff-6}, (_,i)=>i+6));
    }
  });
}
test("existing Instagram and combined social slots remain within 6 AM–11 PM Eastern", async () => {
  const { SLOT_HOURS } = await import("../netlify/functions/instagram-plan-utils.mjs");
  assert.equal(SLOT_HOURS.length, 12);
  assert.ok(SLOT_HOURS.every(hour => Number(hour) >= 6 && Number(hour) < 23));
  const combined = read("publish-social-deals.mjs");
  const slots = JSON.parse(combined.match(/const SLOTS = new Set\((\[.*?\])\)/)[1]);
  assert.ok(slots.every(hour => Number(hour) >= 6 && Number(hour) < 23));
});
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
