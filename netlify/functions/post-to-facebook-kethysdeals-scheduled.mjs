import { postKethysDeals } from "./post-to-facebook-kethysdeals.mjs";

// One approved, unexpired, image-backed, non-duplicate deal per hour for
// Kethy's Deals. Additive only: this does not touch the deals_aholic,
// 101 Savings, or Dealsaholic2 schedulers or their state. The core function
// itself enforces Kethy's 6:00 AM-11:59 PM America/New_York posting window,
// so overnight runs exit quietly without posting.
export default async function handler() {
  try {
    const result = await postKethysDeals();
    console.log("[kethys-deals-scheduled]", JSON.stringify(result));
  } catch (err) {
    console.error("[kethys-deals-scheduled] Failed:", err.message);
    throw err;
  }
}

export const config = {
  schedule: "0 * * * *",
};
