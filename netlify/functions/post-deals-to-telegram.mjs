import { getStore } from "@netlify/blobs";

const LOCK_STALE_MS = 5 * 60 * 1000;
const MAX_SCAN_PER_RUN = 250;
const TELEGRAM_SCAN_CURSOR_KEY = "_telegram-scan-cursor";


async function getJoyLinkUrl(amazonUrl, asin) {
  const apiKey = process.env.JOYLINK_API_KEY;
  if (!apiKey || !amazonUrl) return null;

  const cache = getStore("joylink-cache");
  const trackingId = process.env.AMAZON_PARTNER_TAG || "daholic-20";
  const cacheKey = `${trackingId}:${asin || amazonUrl}`;
  try {
    const cached = await cache.get(cacheKey, { type: "json" });
    if (cached?.url) return cached.url;
  } catch {}

  try {
    const res = await fetch("https://api.joylink.io/public/createlink", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
      body: JSON.stringify({
        destination: amazonUrl,
        trackingid: trackingId,
      }),
    });
    const data = await res.json();
    if (res.ok && data.url) {
      await cache.setJSON(cacheKey, { url: data.url, createdAt: new Date().toISOString() }).catch(() => {});
      return data.url;
    }
    console.error("JoyLink API error:", JSON.stringify(data));
  } catch (err) {
    console.error("JoyLink request failed:", err.message);
  }
  return null;
}

function buildCaption(deal) {
  const lines = [];
  lines.push(`🛍️ ${deal.title}`);
  lines.push(`💰 Deal Price: ${deal.price}`);
  if (deal.originalPrice) lines.push(`🏷️ Original Price: ${deal.originalPrice}`);
  if (deal.discount)      lines.push(`🔥 Save ${deal.discount}%`);
  lines.push(`🎟️ Promo Code: ${deal.discountCode || 'None'}`);
  lines.push(`🔗 ${deal.url}`);
  lines.push("#ad");

  // Keep the website CTA in every post, even when a seller title is very long.
  const cta = "\n\n🌐 Find more live deals: https://deals-aholic.com";
  const text = lines.join("\n");
  const maxBodyLength = 1024 - cta.length;
  return text.length > maxBodyLength
    ? text.substring(0, maxBodyLength - 3) + "..." + cta
    : text + cta;
}

function validateDeal(deal) {
  const errors = [];
  if (!deal.title)    errors.push("missing title");
  if (!deal.price)    errors.push("missing price");
  if (!deal.url)      errors.push("missing url");
  return errors;
}

async function postToTelegram(deal, botToken, chatId) {
  const base = `https://api.telegram.org/bot${botToken}`;
  const caption = buildCaption(deal);
  const imageUrl = deal.imageUrl || deal.image || null;

  if (imageUrl) {
    const res = await fetch(`${base}/sendPhoto`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, photo: imageUrl, caption, disable_notification: true }),
    });
    const data = await res.json();
    if (data.ok) {
      console.log(`[TG] sendPhoto OK | "${deal.title.substring(0, 60)}"`);
      return { ok: true };
    }
    console.warn(`[TG] sendPhoto failed (${data.error_code}): ${data.description} — falling back to text`);
    if (data.error_code === 403) return { ok: false, error: `(403) ${data.description}`, fatal: true };
  }

  const res = await fetch(`${base}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: caption, disable_notification: true }),
  });
  const data = await res.json();
  if (data.ok) {
    console.log(`[TG] sendMessage OK | "${deal.title.substring(0, 60)}"`);
    return { ok: true };
  }
  const err = `(${data.error_code}) ${data.description}`;
  console.error(`[TG] sendMessage failed: ${err}`);
  return { ok: false, error: err, fatal: data.error_code === 403 };
}

export default async (_req, _context) => {
  // New York posting window; guard against daylight saving and overnight sends.
  const localHour = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23"
  }).format(new Date());
  if (Number(localHour) < 6) return new Response(null, { status: 204 });
  const TAG = "[post-to-telegram]";
  const store = getStore("submissions");
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId   = process.env.TELEGRAM_CHAT_ID;

  if (!botToken || !chatId) {
    console.error(`${TAG} ABORT: Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID env vars`);
    return new Response(
      JSON.stringify({ success: false, error: "Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID" }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }

  let index = [];
  try { index = (await store.get("index", { type: "json" })) || []; } catch { index = []; }
  console.log(`${TAG} Index loaded. Total deals: ${index.length}`);

  if (index.length === 0) {
    return new Response(
      JSON.stringify({ success: true, message: "No deals in index" }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  let targetDeal = null;
  let targetId   = null;
  let cursor = 0;

  try {
    const savedCursor = await store.get(TELEGRAM_SCAN_CURSOR_KEY, { type: "json" });
    if (Number.isInteger(savedCursor?.position)) cursor = savedCursor.position;
  } catch {}

  cursor = ((cursor % index.length) + index.length) % index.length;
  const scanLimit = Math.min(MAX_SCAN_PER_RUN, index.length);
  let scanned = 0;

  for (let offset = 0; offset < scanLimit; offset += 1) {
    const id = index[(cursor + offset) % index.length];
    scanned += 1;

    let deal = null;
    try { deal = await store.get(id, { type: "json" }); } catch { continue; }
    if (!deal) continue;
    if (deal.status !== "approved") continue;
    if (deal.telegramPosted === true) continue;
    if (deal.telegramProcessing === true) {
      const startedAt = new Date(deal.telegramProcessingStarted || 0).getTime();
      const ageMs = Date.now() - startedAt;
      if (ageMs < LOCK_STALE_MS) {
        console.log(TAG + " Deal " + id + " skipped — locked " + Math.round(ageMs / 1000) + "s ago");
        continue;
      }
      console.warn(TAG + " Deal " + id + " — stale lock (" + Math.round(ageMs / 60000) + " min). Clearing.");
    }
    if (!deal.url) continue;
    targetDeal = deal;
    targetId   = id;
    break;
  }

  const nextCursor = (cursor + scanned) % index.length;
  try {
    await store.setJSON(TELEGRAM_SCAN_CURSOR_KEY, {
      position: nextCursor,
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.warn(TAG + " Could not save scan cursor: " + err.message);
  }
  console.log(TAG + " Scanned " + scanned + " of " + index.length + " deals (starting at " + cursor + ").");

  if (!targetDeal) {
    console.log(`${TAG} No unposted deals available.`);
    return new Response(
      JSON.stringify({ success: true, message: "No unposted deals found" }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  console.log(`${TAG} Selected: ${targetId} | ${targetDeal.title}`);
  await store.setJSON(targetId, {
    ...targetDeal,
    telegramProcessing: true,
    telegramProcessingStarted: new Date().toISOString(),
  });

  const errors = validateDeal(targetDeal);
  if (errors.length > 0) {
    console.error(`${TAG} Validation failed: ${errors.join(", ")} — skipping.`);
    await store.setJSON(targetId, {
      ...targetDeal,
      telegramPosted: true,
      telegramProcessing: false,
      telegramSkipped: true,
      telegramSkipReason: errors.join(", "),
      telegramPostedAt: new Date().toISOString(),
    });
    return new Response(
      JSON.stringify({ success: false, skipped: true, reason: errors.join(", ") }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  const isAmazon = String(targetDeal.storeType || targetDeal.store || '').toLowerCase() === 'amazon'
    || /amazon\./i.test(targetDeal.url || '');
  const joylinkUrl = isAmazon ? await getJoyLinkUrl(targetDeal.url, targetDeal.asin || null) : null;
  if (isAmazon && !joylinkUrl) {
    console.warn(`${TAG} JoyInLink unavailable for deal ${targetId}; using raw Amazon URL.`);
  }
  const postDeal = { ...targetDeal, url: joylinkUrl || targetDeal.url };

  let tgResult;
  try {
    tgResult = await postToTelegram(postDeal, botToken, chatId);
  } catch (err) {
    console.error(`${TAG} Exception posting deal ${targetId}: ${err.message}`);
    await store.setJSON(targetId, {
      ...targetDeal,
      telegramProcessing: false,
      telegramLastError: err.message,
      telegramLastAttempt: new Date().toISOString(),
    });
    return new Response(
      JSON.stringify({ success: false, error: err.message }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }

  if (tgResult.ok) {
    console.log(`${TAG} Success. Marking telegramPosted=true for ${targetId}`);
    await store.setJSON(targetId, {
      ...targetDeal,
      telegramPosted: true,
      telegramProcessing: false,
      telegramPostedAt: new Date().toISOString(),
    });
    return new Response(
      JSON.stringify({ success: true, dealId: targetId, title: targetDeal.title }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  console.error(`${TAG} Post failed: ${tgResult.error}`);
  await store.setJSON(targetId, {
    ...targetDeal,
    telegramProcessing: false,
    telegramLastError: tgResult.error,
    telegramLastAttempt: new Date().toISOString(),
  });
  return new Response(
    JSON.stringify({ success: false, error: tgResult.error }),
    { status: tgResult.fatal ? 500 : 200, headers: { "Content-Type": "application/json" } }
  );
};

// One deal per hour at :07, between Joyinlink's quarter-hour posts.
export const config = { schedule: "7 0-4,10-23 * * *" };
