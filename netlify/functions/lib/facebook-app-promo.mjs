// Independent daily app promotion; never reads deals, submissions or other publishers' state.
export const APP_URL = "https://deals-aholic.com/app/";

// Static portrait artwork from the official app icon; no generation or catalog fetch at runtime.
export const PROMO_IMAGE_URLS = Object.freeze([
  `${APP_URL}promo/save-more.jpg`,
  `${APP_URL}promo/on-the-go.jpg`,
]);
export function promoImage(date) {
  const day = Math.floor(Date.parse(date + "T00:00:00Z") / 86400000);
  return PROMO_IMAGE_URLS[day % PROMO_IMAGE_URLS.length];
}

const TIME_ZONE = "America/New_York";
const GRAPH_API = "https://graph.facebook.com/v22.0";
const CAPTIONS = [
  "🛍️ Your favorite deals, now in your pocket! Find fresh deals, coupons and price drops in one place with the Deals-Aholic app.",
  "Love saving money? 💛 Take Deals-Aholic with you and browse new deals whenever you're ready to shop.",
  "📱 Shop smarter, save bigger! Keep daily deals and promo codes handy with the Deals-Aholic app.",
  "Why search everywhere for deals? Discover fresh shopping finds in one convenient place with Deals-Aholic.",
  "Your daily dose of savings is just a tap away! ✨ Browse deals and discounts on the Deals-Aholic app.",
  "Ready to upgrade your shopping routine? 🛒 Find deals and promo codes on the go with Deals-Aholic.",
  "Good deals deserve a spot on your phone! 💛 Download Deals-Aholic and discover fresh finds every day.",
];

export function promoSlot(now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now).filter(p => p.type !== "literal").map(p => [p.type, p.value]));
  if (parts.hour !== "10" || Number(parts.minute) < 10 || Number(parts.minute) > 19) return null;
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function promoCaption(date) {
  const day = Math.floor(Date.parse(date + "T00:00:00Z") / 86400000);
  return `${CAPTIONS[day % CAPTIONS.length]}\n\nDownload the Deals-Aholic app for iPhone or Android 👇\n${APP_URL}`;
}

// Existing credentials, not a new Meta account/token. Honor the Page 2
// live-posting switch. Distinct configured legacy aliases are included once.
export function promoPages(env) {
  const candidates = [
    { name: "Deals-Aholic", id: env.FB_PAGE_ID || env.FACEBOOK_PAGE_ID, token: env.FB_PAGE_TOKEN || env.FACEBOOK_PAGE_TOKEN },
    { name: "Deals-Aholic (additional)", id: env.FACEBOOK_PAGE_ID, token: env.FACEBOOK_PAGE_TOKEN },
    { name: "101 Savings", id: env.FB_PAGE_ID_101SAVINGS || env.FACEBOOK_101SAVINGS_PAGE_ID, token: env.FB_PAGE_TOKEN_101SAVINGS || env.FACEBOOK_101SAVINGS_PAGE_TOKEN },
    { name: "101 Savings (additional)", id: env.FACEBOOK_101SAVINGS_PAGE_ID, token: env.FACEBOOK_101SAVINGS_PAGE_TOKEN },
    { name: "Dealsaholic2", id: env.FB_PAGE_ID_DEALSAHOLIC2, token: env.FB_PAGE_TOKEN_DEALSAHOLIC2, paused: env.FB_POSTING_ENABLED_DEALSAHOLIC2 !== "true" || env.FB_DRY_RUN_DEALSAHOLIC2 !== "false" },
    { name: "Shopforless", id: env.SHOPFORLESS_PAGE_ID || "101455682008516", token: env.SHOPFORLESS_PAGE_TOKEN || env.META_SYSTEM_TOKEN || env.FACEBOOK_PAGE_TOKEN },
  ];
  const unique = new Map();
  for (const page of candidates) {
    if (page.paused || !/^\d+$/.test(page.id || "") || !page.token) continue;
    if (!unique.has(page.id)) unique.set(page.id, page);
  }
  return [...unique.values()];
}

export async function runPromo({ now, env, store, fetchImpl = fetch }) {
  const date = promoSlot(now);
  if (!date) return { skipped: "outside_daily_slot", results: [] };
  const pages = promoPages(env);
  const message = promoCaption(date);
  const imageUrl = promoImage(date);
  // Single scheduled slot; independent page/date reservations prevent repeat
  // runs. Reserve BEFORE sending, so an ambiguous Meta response is never retried.
  const results = await Promise.all(pages.map(async page => {
    const key = `${date}/${page.id}`;
    try {
      const existing = await store.get(key, { type: "json", consistency: "strong" });
      if (existing) return { page: page.name, status: "already_attempted", previous: existing.status };
      await store.setJSON(key, { status: "reserved", at: now.toISOString() });
      let response;
      try {
        response = await fetchImpl(`${GRAPH_API}/${page.id}/photos`, {
          method: "POST",
          body: new URLSearchParams({ url: imageUrl, caption: message, published: "true", access_token: page.token }),
          signal: AbortSignal.timeout(12000),
        });
      } catch {
        // A network error may happen after Meta accepts the post. Fail closed.
        await store.setJSON(key, { status: "uncertain", at: now.toISOString() });
        return { page: page.name, status: "uncertain" };
      }
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.error || !data?.id) {
        const status = data?.error && response.status < 500 ? "rejected" : "uncertain";
        const code = data?.error?.code;
        await store.setJSON(key, { status, at: now.toISOString(), ...(Number.isInteger(code) ? { code } : {}) });
        return { page: page.name, status, ...(Number.isInteger(code) ? { code } : {}) };
      }
      const postId = data.post_id || data.id;
      await store.setJSON(key, { status: "published", at: now.toISOString(), postId });
      return { page: page.name, status: "published", postId };
    } catch {
      // No raw API responses or tokens enter logs.
      return { page: page.name, status: "storage_or_processing_error" };
    }
  }));
  return { date, configured: pages.length, results };
}
