import { getStore } from "@netlify/blobs";
import { promoSlot, runPromo } from "./lib/facebook-app-promo.mjs";

// Netlify schedules are UTC. Exactly one candidate is 10:10 AM Eastern,
// including DST; the other returns before creating a store or calling Meta.
export default async function handler() {
  const now = new Date();
  if (!promoSlot(now)) return new Response(null, { status: 204 });
  const store = getStore({ name: "facebook-app-promo", consistency: "strong" });
  const result = await runPromo({ now, env: process.env, store });
  console.log("[facebook-app-promo]", JSON.stringify(result));
  return Response.json(result);
}

export const config = { schedule: "10 14,15 * * *" };
