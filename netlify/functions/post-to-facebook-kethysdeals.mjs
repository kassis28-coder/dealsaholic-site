import { getStore } from "@netlify/blobs";
import sharp from "sharp";
import { createFacebookFallbackImage } from "./lib/facebook-fallback-image.mjs";
import { facebookCandidatePositions } from "./lib/facebook-candidate-order.mjs";

// "Kethy's Deals" Facebook Page publisher. This is an ADDITIVE function: it
// does not touch or share state with post-to-facebook.mjs (deals_aholic),
// post-to-facebook-101savings.mjs, or the Dealsaholic2 function. All of its
// dedupe/cursor/lock/failure state lives in its own Netlify Blobs store,
// "kethysdeals-posted", and it never writes flags onto submission records.
const FB_PAGE_ID = process.env.FB_PAGE_ID_KETHYSDEALS || "112229630677930";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const FB_REQUEST_TIMEOUT_MS = 12_000;
const IMAGE_REQUEST_TIMEOUT_MS = 12_000;
const MAX_FACEBOOK_IMAGE_BYTES = 12 * 1024 * 1024;
const MIN_FACEBOOK_IMAGE_DIMENSION = 100;
const LOCK_STALE_MS = 30 * 60 * 1000;
const FAILED_DEAL_COOLDOWN_MS = 30 * 60 * 1000;
const MAX_DEAL_FAILURES = 3;
const MAX_POSTED_KEYS = 2000;
const CAPTION_MAX_CHARS = 1024;
const STATE_STORE = "kethysdeals-posted";

// Token resolution: prefer a dedicated page token env var; otherwise derive
// the Page access token at runtime from the existing META_SYSTEM_TOKEN via
// GET /{page_id}?fields=access_token. The derived token is cached in memory
// for the life of the function instance and is never logged.
let cachedPageToken = null;

export function isDryRun() {
  const value = String(process.env.FB_DRY_RUN_KETHYSDEALS || "").trim().toLowerCase();
  return value === "1" || value === "true";
}

async function resolvePageToken() {
  if (cachedPageToken) return cachedPageToken;

  const directToken = process.env.FB_PAGE_TOKEN_KETHYSDEALS;
  if (directToken) {
    cachedPageToken = directToken;
    return cachedPageToken;
  }

  const systemToken = process.env.META_SYSTEM_TOKEN;
  if (!systemToken) {
    throw new Error(
      "Missing FB_PAGE_TOKEN_KETHYSDEALS and META_SYSTEM_TOKEN env vars"
    );
  }

  const params = new URLSearchParams({
    fields: "access_token",
    access_token: systemToken,
  });
  const res = await fetch(
    `https://graph.facebook.com/v19.0/${FB_PAGE_ID}?${params}`,
    { signal: AbortSignal.timeout(FB_REQUEST_TIMEOUT_MS) }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error || !data.access_token) {
    throw new Error(
      `Could not derive Kethy's Deals page token from META_SYSTEM_TOKEN: ` +
      `${data.error?.message || `Graph API returned ${res.status}`}`
    );
  }

  cachedPageToken = data.access_token;
  return cachedPageToken;
}

// Kethy's Facebook posting window: 6:00 AM-11:59 PM America/New_York.
export function isWithinPostingWindow(date = new Date()) {
  const hour = Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "numeric",
      hourCycle: "h23",
    }).format(date)
  );
  return hour >= 6 && hour <= 23;
}

export function isMalformedDealTitle(title) {
  const value = String(title || "").trim();
  return (
    !value ||
    /^[{[]\s*["']?(?:htmlBody|textBody|subject)["']?\s*:/i.test(value) ||
    /<(?:html|body|head)(?:\s|>)/i.test(value)
  );
}

export function hasUsableFacebookDimensions(width, height) {
  return (
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width >= MIN_FACEBOOK_IMAGE_DIMENSION &&
    height >= MIN_FACEBOOK_IMAGE_DIMENSION
  );
}

// Normalize both record shapes (admin-created and email-imported), mirroring
// lib/facebook-101-deal-fields.mjs, plus the fields this Page's caption needs.
export function resolveKethysDeal(deal) {
  return {
    ...deal,
    title: deal?.title || deal?.productTitle || "",
    url: deal?.url || deal?.productUrl || "",
    image: deal?.image || deal?.imageUrl || deal?.photoUrl || "",
    price: deal?.price ?? deal?.currentPrice ?? "",
    originalPrice: deal?.originalPrice ?? deal?.wasPrice ?? "",
    discountPercent: deal?.discountPercent ?? deal?.discount ?? "",
    promoCode: deal?.promoCode || deal?.discountCode || "",
    expiresOn: deal?.expiresOn || deal?.expiresAt || null,
  };
}

export function isExpiredDeal(deal, now = Date.now()) {
  if (!deal?.expiresOn) return false;
  const expiry = new Date(deal.expiresOn).getTime();
  return Number.isFinite(expiry) && expiry < now;
}

export function dealPageLink(deal) {
  const key = deal?.id || deal?.asin;
  return key ? `https://deals-aholic.com/d/${key}` : "";
}

function dealKey(deal) {
  return String(deal.asin || deal.id || deal.url || deal.title || "");
}

function formatPrice(value) {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "number") {
    return Number.isFinite(value) ? `$${value.toFixed(2)}` : "";
  }
  const text = String(value).trim();
  if (!text) return "";
  if (text.startsWith("$")) return text;
  const numeric = Number(text.replace(/,/g, ""));
  return Number.isFinite(numeric) ? `$${numeric.toFixed(2)}` : text;
}

function numericPrice(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const numeric = Number(String(value || "").replace(/[$,]/g, ""));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

function discountPercentFor(deal) {
  const stated = parseInt(deal.discountPercent, 10);
  if (Number.isFinite(stated) && stated > 0 && stated < 100) return stated;
  const price = numericPrice(deal.price);
  const original = numericPrice(deal.originalPrice);
  if (price && original && original > price) {
    return Math.round((1 - price / original) * 100);
  }
  return null;
}

// "Walmart.com" never appears in captions; "at Walmart" is fine.
function cleanTitle(title) {
  return String(title || "")
    .replace(/walmart\.com/gi, "Walmart")
    .replace(/\s+/g, " ")
    .trim();
}

const OPENERS = [
  "🔥 Deal alert, besties!",
  "✨ You are going to love this one!",
  "🛍️ New find just dropped!",
  "💸 This price though!!",
  "👀 Run, don't walk — look at this deal!",
  "🎉 Today's must-see deal is here!",
  "💖 Spotted this and had to share!",
  "⚡ Hot deal alert!",
];

function openerFor(deal) {
  const key = dealKey(deal);
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return OPENERS[hash % OPENERS.length];
}

export function buildCaption(deal) {
  const link = dealPageLink(deal);
  const price = formatPrice(deal.price);
  const originalPrice = formatPrice(deal.originalPrice);
  const discount = discountPercentFor(deal);
  const promoCode = String(deal.promoCode || "").trim();

  const build = (title) => {
    const lines = [openerFor(deal), "", title];
    if (price) {
      lines.push("");
      lines.push(
        originalPrice && discount
          ? `💰 Now ${price} (was ${originalPrice} — ${discount}% off!)`
          : `💰 Now ${price}`
      );
    }
    if (promoCode) {
      lines.push(`🏷️ Use promo code: ${promoCode}`);
    }
    lines.push("");
    lines.push(`🛒 Shop the deal: ${link}`);
    lines.push("");
    lines.push(
      "Download the Deals-Aholic app for more deals and promo codes, or find more deals at deals-aholic.com"
    );
    lines.push("⚠️ Prices and promotions can change at any time.");
    lines.push("");
    lines.push("#ad #kethysdeals #dealsaholic #deals #sale #shopping");
    return lines.join("\n");
  };

  let title = cleanTitle(deal.title);
  let caption = build(title);
  if (caption.length > CAPTION_MAX_CHARS) {
    const overflow = caption.length - CAPTION_MAX_CHARS;
    title = `${title.slice(0, Math.max(0, title.length - overflow - 1)).trimEnd()}…`;
    caption = build(title);
  }
  return caption;
}

async function downloadDealImage(imageUrl) {
  const absoluteUrl = new URL(imageUrl, "https://deals-aholic.com").href;
  const res = await fetch(absoluteUrl, {
    signal: AbortSignal.timeout(IMAGE_REQUEST_TIMEOUT_MS),
    headers: {
      Accept: "image/avif,image/webp,image/png,image/jpeg,image/*,*/*;q=0.8",
      "User-Agent": "DealsAholic-Facebook-Publisher/1.0",
    },
  });

  if (!res.ok) throw new Error(`Deal image download failed (${res.status})`);

  const contentType = (res.headers.get("content-type") || "").split(";")[0].toLowerCase();
  if (!contentType.startsWith("image/")) {
    throw new Error(`Deal image returned ${contentType || "an unknown content type"}`);
  }

  const sourceBytes = Buffer.from(await res.arrayBuffer());
  if (sourceBytes.byteLength === 0) throw new Error("Deal image download was empty");
  if (sourceBytes.byteLength > MAX_FACEBOOK_IMAGE_BYTES) {
    throw new Error(`Deal image is too large (${sourceBytes.byteLength} bytes)`);
  }

  // Same normalization as the 101 Savings publisher: Facebook can acknowledge
  // a photo upload before finishing processing, and WebP/AVIF or unusual
  // color profiles can surface as blank posts. Upload one known-safe JPEG.
  let metadata;
  let normalizedBytes;
  try {
    const pipeline = sharp(sourceBytes, { failOn: "error" }).rotate();
    metadata = await pipeline.metadata();
    if (!hasUsableFacebookDimensions(metadata.width, metadata.height)) {
      throw new Error(
        `image is too small (${metadata.width || 0}x${metadata.height || 0}); ` +
        `likely a tracking pixel`
      );
    }
    normalizedBytes = await pipeline
      .flatten({ background: "#ffffff" })
      .resize({
        width: 1600,
        height: 1600,
        fit: "inside",
        withoutEnlargement: true,
      })
      .jpeg({ quality: 90, chromaSubsampling: "4:2:0" })
      .toBuffer();
  } catch (err) {
    throw new Error(`Deal image could not be normalized: ${err.message}`);
  }

  if (!normalizedBytes.byteLength) {
    throw new Error("Normalized deal image was empty");
  }

  return {
    blob: new Blob([normalizedBytes], { type: "image/jpeg" }),
    filename: "deal.jpg",
    contentType: "image/jpeg",
    byteLength: normalizedBytes.byteLength,
    sourceContentType: contentType,
    width: metadata.width,
    height: metadata.height,
  };
}

async function postDealToFacebook(deal, pageToken, caption) {
  let image;
  try {
    image = await downloadDealImage(deal.image);
  } catch (error) {
    console.warn(`[kethys-deals] Using fallback image: ${error.message}`);
    const fallbackBytes = await createFacebookFallbackImage(cleanTitle(deal.title), {
      brand: "KETHY'S DEALS",
    });
    image = {
      blob: new Blob([fallbackBytes], { type: "image/jpeg" }),
      filename: "deal-fallback.jpg",
      contentType: "image/jpeg",
      byteLength: fallbackBytes.byteLength,
      sourceContentType: "fallback",
      width: 1080,
      height: 1080,
    };
  }

  const form = new FormData();
  form.append("source", image.blob, image.filename);
  form.append("caption", caption);
  form.append("access_token", pageToken);
  form.append("published", "true");

  const res = await fetch(
    `https://graph.facebook.com/v19.0/${FB_PAGE_ID}/photos`,
    {
      method: "POST",
      signal: AbortSignal.timeout(FB_REQUEST_TIMEOUT_MS + IMAGE_REQUEST_TIMEOUT_MS),
      body: form,
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error?.message || "FB photo post failed");
  console.log(
    `[kethys-deals] Uploaded normalized image: ${image.byteLength} bytes ` +
    `(${image.width}x${image.height}, ${image.sourceContentType} -> ${image.contentType})`
  );
  return { type: "photo", id: data.id, post_id: data.post_id };
}

// One recent-posts scan per run (the 101 Savings publisher found a scan per
// candidate too slow for Netlify's function limit). Returns lowercased
// messages, or null if the scan failed and Blobs dedupe must stand alone.
async function fetchRecentPostMessages(pageToken) {
  try {
    const params = new URLSearchParams({
      fields: "message",
      limit: "100",
      access_token: pageToken,
    });
    const res = await fetch(
      `https://graph.facebook.com/v19.0/${FB_PAGE_ID}/posts?${params}`,
      { signal: AbortSignal.timeout(FB_REQUEST_TIMEOUT_MS) }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !Array.isArray(data.data)) return null;
    return data.data.map((post) => String(post.message || "").toLowerCase());
  } catch (err) {
    console.warn("[kethys-deals] Live duplicate check failed:", err.message);
    return null;
  }
}

function isAlreadyOnPage(deal, recentMessages) {
  if (!recentMessages) return false;
  const link = dealPageLink(deal).toLowerCase();
  const title = cleanTitle(deal.title).toLowerCase();
  return recentMessages.some(
    (message) =>
      (link && message.includes(link)) || (title && message.includes(title))
  );
}

/**
 * Post the single newest eligible deal to Kethy's Deals.
 * Eligible = approved, unexpired, image-backed, valid title/link, not in
 * this Page's own posted set, not already on the Page, not in failure
 * cooldown. Returns a small result object; never logs token values.
 */
export async function postKethysDeals() {
  if (!isWithinPostingWindow()) {
    return { posted: 0, results: [], message: "Outside posting window (6 AM-11:59 PM America/New_York)" };
  }

  const dryRun = isDryRun();

  let pageToken = null;
  try {
    pageToken = await resolvePageToken();
  } catch (err) {
    if (!dryRun) throw err;
    // Dry-run still exercises selection + caption without any token.
    console.warn(`[kethys-deals] Dry-run without page token: ${err.message}`);
  }

  const submissions = getStore("submissions");
  const stateStore = getStore(STATE_STORE);

  const lock = await stateStore.get("posting-lock", { type: "json" }).catch(() => null);
  if (
    lock?.startedAt &&
    Date.now() - new Date(lock.startedAt).getTime() < LOCK_STALE_MS
  ) {
    return { posted: 0, results: [], message: "Posting already running" };
  }
  await stateStore.setJSON("posting-lock", { startedAt: new Date().toISOString() });

  try {
    const postedKeys = await stateStore.get("posted", { type: "json" }).catch(() => []);
    const posted = new Set(Array.isArray(postedKeys) ? postedKeys : []);
    const failures = (await stateStore.get("failures", { type: "json" }).catch(() => null)) || {};

    const persistState = async () => {
      if (dryRun) return; // Dry-run must not consume the deal or move the cursor.
      await stateStore.setJSON("posted", [...posted].slice(-MAX_POSTED_KEYS));
      await stateStore.setJSON("failures", failures);
    };

    // Submissions index is newest-first; scan a bounded window that always
    // prioritizes the newest records while a saved cursor rotates through
    // older inventory (same candidate order as the other Page publishers).
    let keys = await submissions.get("index", { type: "json" }).catch(() => []);
    if (!Array.isArray(keys) || keys.length === 0) {
      const { blobs } = await submissions.list();
      keys = blobs.map((blob) => blob.key).filter((key) => key !== "index");
    }
    if (keys.length === 0) return { posted: 0, results: [], dryRun };

    const scanLimit = 400;
    const savedCursor = await stateStore.get("cursor", { type: "json" }).catch(() => null);
    const start = Number.isInteger(savedCursor?.position)
      ? savedCursor.position % keys.length
      : 0;
    const candidatePositions = facebookCandidatePositions(keys.length, start, scanLimit);
    const records = await Promise.all(
      candidatePositions.map(async (position) => ({
        key: keys[position],
        position,
        deal: await submissions.get(keys[position], { type: "json" }).catch(() => null),
      }))
    );

    const recentMessages = pageToken ? await fetchRecentPostMessages(pageToken) : null;
    const results = [];
    let lastExaminedPosition = null;

    for (const { key, deal: rawDeal, position } of records) {
      lastExaminedPosition = position;
      if (!rawDeal || rawDeal.status !== "approved") continue;

      const deal = resolveKethysDeal(rawDeal);
      if (
        isMalformedDealTitle(deal.title) ||
        !deal.url ||
        !deal.image ||
        !dealPageLink(deal) ||
        isExpiredDeal(deal)
      ) {
        continue;
      }

      const key2 = dealKey(deal);
      if (posted.has(key) || (key2 && posted.has(key2))) continue;

      const failure = failures[key];
      if (failure) {
        const lastFailureAt = new Date(failure.lastFailureAt || 0).getTime();
        if (
          Number(failure.count || 0) >= MAX_DEAL_FAILURES ||
          (Number.isFinite(lastFailureAt) && Date.now() - lastFailureAt < FAILED_DEAL_COOLDOWN_MS)
        ) {
          continue;
        }
      }

      if (isAlreadyOnPage(deal, recentMessages)) {
        posted.add(key);
        if (key2) posted.add(key2);
        results.push({ title: deal.title.slice(0, 50), duplicateSkipped: true });
        continue;
      }

      const caption = buildCaption(deal);
      const nextPosition = (position + 1) % keys.length;

      if (dryRun) {
        console.log(
          `[kethys-deals] DRY RUN — would post ${dealPageLink(deal)}\n${caption}`
        );
        return {
          posted: 0,
          dryRun: true,
          results: [
            { title: deal.title.slice(0, 50), link: dealPageLink(deal), caption },
          ],
        };
      }

      try {
        const result = await postDealToFacebook(deal, pageToken, caption);
        posted.add(key);
        if (key2) posted.add(key2);
        delete failures[key];
        await persistState();
        await stateStore.setJSON("cursor", { position: nextPosition });
        results.push({ title: deal.title.slice(0, 50), link: dealPageLink(deal), ...result });
        return { posted: 1, results };
      } catch (err) {
        failures[key] = {
          count: Number(failure?.count || 0) + 1,
          lastFailureAt: new Date().toISOString(),
          lastError: err.message,
        };
        await persistState();
        await stateStore.setJSON("cursor", { position: nextPosition });
        results.push({ title: deal.title.slice(0, 50), error: err.message });
        // End this invocation promptly; the failed deal is cooled down and
        // the next hourly run chooses another approved deal.
        return { posted: 0, results };
      }
    }

    // Nothing eligible in this window: persist any duplicate marks and
    // advance the cursor so the next run rotates further through inventory.
    await persistState();
    if (!dryRun && lastExaminedPosition !== null) {
      await stateStore.setJSON("cursor", {
        position: (lastExaminedPosition + 1) % keys.length,
      });
    }
    return {
      posted: 0,
      dryRun,
      results,
      message: "No eligible unposted deal in scan window",
    };
  } finally {
    await stateStore.delete("posting-lock").catch(() => {});
  }
}

// Manual trigger, gated by the existing ADMIN_PASSWORD like the other Page
// publishers. The scheduled wrapper calls postKethysDeals() directly.
export default async function handler(req) {
  const url = new URL(req.url);
  const password = url.searchParams.get("password");

  if (!password || password !== ADMIN_PASSWORD) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const result = await postKethysDeals();
    return new Response(JSON.stringify({ success: true, ...result }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}

export const config = {};
