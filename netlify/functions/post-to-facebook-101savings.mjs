function withSocialUtm(url){try{const u=new URL(String(url));u.searchParams.set('utm_source','facebook');u.searchParams.set('utm_medium','social');u.searchParams.set('utm_campaign','deal_feed');return u.toString()}catch{return url}}\nimport { getStore } from "@netlify/blobs";
import sharp from "sharp";
import { createFacebookFallbackImage } from "./lib/facebook-fallback-image.mjs";
import { facebookCandidatePositions } from "./lib/facebook-candidate-order.mjs";
import { resolve101SavingsDeal } from "./lib/facebook-101-deal-fields.mjs";
import { isJoyLinkRateLimit, joyLinkRetryDelayMs } from "./lib/joylink-rate-limit.mjs";

// Separate Page credentials for "101 Savings" — does not touch or share
// any state with post-to-facebook.mjs (the existing deals-aholic Page function).
const FB_PAGE_TOKEN =
  process.env.FB_PAGE_TOKEN_101SAVINGS ||
  process.env.FACEBOOK_101SAVINGS_PAGE_TOKEN;
const FB_PAGE_ID =
  process.env.FB_PAGE_ID_101SAVINGS ||
  process.env.FACEBOOK_101SAVINGS_PAGE_ID;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const FB_REQUEST_TIMEOUT_MS = 12_000;
const IMAGE_REQUEST_TIMEOUT_MS = 12_000;
const MAX_FACEBOOK_IMAGE_BYTES = 12 * 1024 * 1024;
const MIN_FACEBOOK_IMAGE_DIMENSION = 100;
const LOCK_STALE_MS = 30 * 60 * 1000;
const FAILED_DEAL_COOLDOWN_MS = 30 * 60 * 1000;
const MAX_DEAL_FAILURES = 3;
let joyLinkCooldownUntil = 0;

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

  // Facebook can acknowledge a photo upload before it finishes processing the
  // asset. Amazon/CDN responses are sometimes WebP/AVIF or contain unusual
  // color profiles; those uploads can consequently appear as blank posts even
  // though Graph returned a photo ID. Decode every source and upload one known,
  // Facebook-safe JPEG instead.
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

async function getJoyLinkUrl(amazonUrl, asin) {
  const apiKey = process.env.JOYLINK_API_KEY;
  if (!apiKey || !amazonUrl) return null;
  // JoyLink is optional. During a rate-limit window, use the deal's existing
  // affiliate URL immediately instead of wasting the Facebook run on retries.
  if (Date.now() < joyLinkCooldownUntil) return null;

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
      body: JSON.stringify({ destination: amazonUrl, trackingid: trackingId }),
    });
    const data = await res.json();
    if (res.ok && data.url) {
      await cache.setJSON(cacheKey, { url: data.url, createdAt: new Date().toISOString() }).catch(() => {});
      return data.url;
    }
    if (isJoyLinkRateLimit(res, data)) {
      const delayMs = joyLinkRetryDelayMs(res, data);
      joyLinkCooldownUntil = Date.now() + delayMs;
      console.warn(`[101-savings] JoyLink rate limited; using original affiliate URLs for ${Math.ceil(delayMs / 1000)}s`);
      return null;
    }
    console.error("[101-savings] JoyLink API error:", JSON.stringify(data));
  } catch (err) {
    console.error("[101-savings] JoyLink request failed:", err.message);
  }

  return null;
}

async function postDealToFacebook(deal) {
  if (!FB_PAGE_TOKEN || !FB_PAGE_ID) {
    throw new Error("Missing FB_PAGE_TOKEN_101SAVINGS or FB_PAGE_ID_101SAVINGS env vars");
  }

  if (isMalformedDealTitle(deal.title)) {
    throw new Error("Deal title contains raw email or JSON content");
  }

  const caption = buildCaption(deal);

  if (deal.image) {
    // Upload the actual image bytes. Passing Amazon/CDN URLs to Facebook made
    // Facebook fetch the asset itself; that intermittently produced an empty
    // image area even though Graph returned a successful photo post ID.
    let image;
    try {
      image = await downloadDealImage(deal.image);
    } catch (error) {
      console.warn(`[101-savings] Using fallback image: ${error.message}`);
      const fallbackBytes = await createFacebookFallbackImage(deal.title, {
        brand: "101 SAVINGS",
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
    form.append("access_token", FB_PAGE_TOKEN);
    form.append("published", "true");

    const res = await fetch(
      `https://graph.facebook.com/v19.0/${FB_PAGE_ID}/photos`,
      {
        method: "POST",
        signal: AbortSignal.timeout(FB_REQUEST_TIMEOUT_MS + IMAGE_REQUEST_TIMEOUT_MS),
        body: form,
      }
    );
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error?.message || "FB photo post failed");
    console.log(
      `[101-savings] Uploaded normalized image: ${image.byteLength} bytes ` +
      `(${image.width}x${image.height}, ${image.sourceContentType} -> ${image.contentType})`
    );
    return { type: "photo", id: data.id, post_id: data.post_id };
  }

  const res = await fetch(
    `https://graph.facebook.com/v19.0/${FB_PAGE_ID}/feed`,
    {
      method: "POST",
      signal: AbortSignal.timeout(FB_REQUEST_TIMEOUT_MS),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: caption,
        link: withSocialUtm(deal.url),
        access_token: FB_PAGE_TOKEN,
      }),
    }
  );
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error?.message || "FB feed post failed");
  return { type: "feed", id: data.id };
}

async function isAlreadyPostedOn101Savings(deal) {
  try {
    const res = await fetch(
      `https://graph.facebook.com/v19.0/${FB_PAGE_ID}/posts?fields=message&limit=100&access_token=${FB_PAGE_TOKEN}`,
      { signal: AbortSignal.timeout(FB_REQUEST_TIMEOUT_MS) }
    );
    const data = await res.json();
    if (!res.ok || !Array.isArray(data.data)) return false;

    const title = String(deal.title || "").trim().toLowerCase();
    const url = String(withSocialUtm(deal.url) || "").trim().toLowerCase();
    return data.data.some((post) => {
      const message = String(post.message || "").toLowerCase();
      return (url && message.includes(url)) || (title && message.includes(title));
    });
  } catch (err) {
    console.warn("[101-savings] Live duplicate check failed:", err.message);
    return false;
  }
}

function buildCaption(deal) {
  const lines = [];
  lines.push(`🔥 New Deal Alert!`);
  lines.push(``);
  lines.push(deal.title);
  if (deal.price) {
    lines.push(``);
    lines.push(
      deal.originalPrice && deal.discountPercent
        ? `💰 ${deal.price} (was ${deal.originalPrice} — ${deal.discountPercent}% off!)`
        : `💰 ${deal.price}`
    );
  }
  lines.push(``);
  lines.push(`🛒 Shop now: ${withSocialUtm(deal.url)}`);
  lines.push(``);
  lines.push(`🔎 Find more deals at https://deals-aholic.com/`);
  lines.push(`⚠️ Prices and promotions can change at any time.`);
  lines.push(``);
  lines.push(`#ad #deals #101savings #sale #shopping`);
  return lines.join("\n");
}

function siteDealKey(deal) {
  return String(deal.asin || deal.id || withSocialUtm(deal.url) || deal.title || "");
}

export async function postSiteDealsTo101Savings(limit = 1) {
  const dealsStore = getStore("deals");
  const stateStore = getStore("amazon-101-savings-posts");
  const data = await dealsStore.get("latest", { type: "json" }).catch(() => null);
  const deals = Array.isArray(data?.deals) ? data.deals : [];

  if (deals.length === 0) return { posted: 0, results: [] };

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
    const posted = Array.isArray(postedKeys) ? postedKeys : [];
    const results = [];

    for (const deal of deals) {
      if (results.length >= limit) break;
      if (
        deal.needsReview ||
        isMalformedDealTitle(deal.title) ||
        !withSocialUtm(deal.url) ||
        !deal.image ||
        Number(deal.discountPercent) < 20
      ) {
        continue;
      }

      const key = siteDealKey(deal);
      if (!key || posted.includes(key)) continue;

      if (await isAlreadyPostedOn101Savings(deal)) {
        posted.push(key);
        results.push({ title: deal.title.slice(0, 50), duplicateSkipped: true });
        continue;
      }

      const joyLinkUrl = await getJoyLinkUrl(withSocialUtm(deal.url), deal.asin || null);
      const result = await postDealToFacebook({ ...deal, url: joyLinkUrl || withSocialUtm(deal.url) });
      posted.push(key);
      results.push({ title: deal.title.slice(0, 50), ...result });
    }

    await stateStore.setJSON("posted", posted);
    return { posted: results.filter(result => !result.duplicateSkipped).length, results };
  } finally {
    await stateStore.delete("posting-lock").catch(() => {});
  }
}

export async function postPendingDeals(limit = 5) {
  const store = getStore("submissions");
  const stateStore = getStore("automation-state");
  const results = [];
  let posted = 0;
  // Match the site's established approved-deal read batch. This lets the
  // scheduler find an eligible site deal without waiting through dozens of
  // ten-minute runs when the newest records are pending or incomplete.
  const scanLimit = 400;

  // The submissions index is already newest-first. Read it in parallel,
  // bounded batches and stop as soon as the requested number is posted. The
  // previous implementation read every Blob sequentially and timed out before
  // it ever reached Facebook.
  let keys = await store.get("index", { type: "json" }).catch(() => []);
  if (!Array.isArray(keys) || keys.length === 0) {
    const { blobs } = await store.list();
    keys = blobs.map(blob => blob.key).filter(key => key !== "index");
  }

  if (keys.length === 0) return { posted, results };

  // Resume where the previous run stopped. This prevents every scheduled run
  // from rescanning thousands of older records before reaching Facebook.
  const savedCursor = await stateStore.get("facebook-101-cursor", { type: "json" }).catch(() => null);
  const start = Number.isInteger(savedCursor?.position)
    ? savedCursor.position % keys.length
    : 0;
  const candidatePositions = facebookCandidatePositions(keys.length, start, scanLimit);
  const records = await Promise.all(candidatePositions.map(async position => ({
    key: keys[position],
    position,
    deal: await store.get(keys[position], { type: "json" }).catch(() => null),
  })));

  /* Site submissions are newest-first. The candidate order above guarantees
   * that newly approved website deals are examined on every run even while the
   * saved cursor continues rotating through older inventory. */
  for (let index = 0; index < records.length && posted < limit; index += 1) {
    const { key, deal, position } = records[index];
    const nextPosition = (position + 1) % keys.length;
    if (!deal || deal.status !== "approved") continue;
    // The website has both admin-created and email-imported records. Normalize
    // both shapes so 101 Savings sees the same approved catalog as Deals Aholic.
    const postableDeal = resolve101SavingsDeal(deal);
    // Never publish incomplete deals. The scheduled Page feed stays image-first.
    if (isMalformedDealTitle(postableDeal.title) || !withSocialUtm(postableDeal.url)) continue;
    // Independent posted-flag from the deals-aholic Page, so a deal can be
    // posted to one Page, both, or neither without the two functions
    // interfering with each other.
    if (deal.postedTo101Savings) continue;
    const lastFailureAt = new Date(deal.facebook101LastFailureAt || 0).getTime();
    if (
      Number(deal.facebook101FailureCount || 0) >= MAX_DEAL_FAILURES ||
      (Number.isFinite(lastFailureAt) && Date.now() - lastFailureAt < FAILED_DEAL_COOLDOWN_MS)
    ) continue;

    try {
      // `postedTo101Savings` is the authoritative page-specific dedup marker.
      // A live Graph API scan for every candidate took up to 12 seconds each
      // and caused the scheduled function to hit Netlify's 60-second limit.
      const joyLinkUrl = await getJoyLinkUrl(withSocialUtm(postableDeal.url), postableDeal.asin || null);
      const result = await postDealToFacebook({
        ...postableDeal,
        url: joyLinkUrl || withSocialUtm(postableDeal.url),
      });
      deal.postedTo101Savings = true;
      deal.facebookPostId101Savings = result.id;
      deal.postedAt101Savings = new Date().toISOString();
      delete deal.facebook101FailureCount;
      delete deal.facebook101LastFailureAt;
      delete deal.facebook101LastFailure;
      await store.setJSON(key, deal);
      await stateStore.setJSON("facebook-101-cursor", { position: nextPosition });
      results.push({ title: postableDeal.title.slice(0, 50), ...result });
      posted += 1;
    } catch (err) {
      results.push({ title: postableDeal.title?.slice(0, 50), error: err.message });
      deal.facebook101FailureCount = Number(deal.facebook101FailureCount || 0) + 1;
      deal.facebook101LastFailureAt = new Date().toISOString();
      deal.facebook101LastFailure = err.message;
      await store.setJSON(key, deal).catch(() => {});
      await stateStore.setJSON("facebook-101-cursor", { position: nextPosition });
      // End this invocation promptly. The failed deal is cooled down, so the
      // next scheduled run will choose another approved website deal.
      return { posted, results };
    }
  }

  await stateStore.setJSON("facebook-101-cursor", {
    position: candidatePositions.length > 0
      ? (candidatePositions[candidatePositions.length - 1] + 1) % keys.length
      : start,
  });

  return {
    posted,
    results,
  };
}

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
    let result;

    if (req.method === "POST") {
      const body = await req.json().catch(() => ({}));

      if (body.dealId) {
        const store = getStore("submissions");
        const raw = await store.get(body.dealId);
        if (!raw) {
          return new Response(JSON.stringify({ error: "Deal not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        const deal = JSON.parse(raw);
        const joyLinkUrl = await getJoyLinkUrl(withSocialUtm(deal.url), deal.asin || null);
        const fbResult = await postDealToFacebook({
          ...deal,
          url: joyLinkUrl || withSocialUtm(deal.url),
        });
        deal.postedTo101Savings = true;
        deal.facebookPostId101Savings = fbResult.id;
        deal.postedAt101Savings = new Date().toISOString();
        await store.set(body.dealId, JSON.stringify(deal));
        result = { posted: 1, results: [fbResult] };
      } else {
        const limit = parseInt(body.limit || "5", 10);
        result = await postPendingDeals(limit);
      }
    } else {
      result = await postPendingDeals(5);
    }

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
