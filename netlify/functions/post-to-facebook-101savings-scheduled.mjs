import { postPendingDeals } from "./post-to-facebook-101savings.mjs";

// One eligible deal every hour during New York posting hours.
export default async function handler() {
  // Netlify cron runs in UTC. Observe New York daylight saving time.
  const localHour = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23"
  }).format(new Date());
  if (Number(localHour) < 6 || Number(localHour) >= 23) return new Response(null, { status: 204 });
  try {
    // Scan the approved deals already published through the site collection.
    // This deliberately does not use the small deals/latest import batch.
    const result = await postPendingDeals(1);
    console.log("[101-savings-scheduled]", JSON.stringify(result));
  } catch (err) {
    console.error("[101-savings-scheduled] Failed:", err.message);
    throw err;
  }
}

export const config = {
  schedule: "40 0-3,10-23 * * *",
};
