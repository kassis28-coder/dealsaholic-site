import { getStore } from "@netlify/blobs";
import { updateIndex } from "./lib/submissions-index.mjs";

const CLIENT_ID = process.env.AMAZON_CLIENT_ID;
const CLIENT_SECRET = process.env.AMAZON_CLIENT_SECRET;
const PARTNER_TAG = process.env.AMAZON_PARTNER_TAG || "daholic-20";
const MARKETPLACE = process.env.AMAZON_MARKETPLACE || "www.amazon.com";
const MIN_DISCOUNT = Number(process.env.DEALS_MIN_DISCOUNT || 10);
const MAX_RESULTS = Number(process.env.DEALS_MAX_RESULTS || 3000);
// Keep a rotating seven-day catalog. Every offer is refreshed by the importer
// before its window ends, allowing the site to build a broad, current feed.
const MAX_AGE_HOURS = Number(process.env.DEALS_MAX_AGE_HOURS || 168);
const SUSPICIOUS_DISCOUNT = 85; // Flag deals with 80%+ discount for review

const TOKEN_URL = "https://api.amazon.com/auth/o2/token";
const CATALOG_URL = "https://creatorsapi.amazon/catalog/v1/searchItems";

const ALL_CATEGORIES = [
  // Core deal types
  "deal of the day",
  "lightning deals",
  "limited time deals",
  "outlet deals",
  "lowest price deals",
  "warehouse deals",
  "clearance",
  "today's deals",
  "best sellers",

  // Electronics
  "electronics",
  "electronics accessories",
  "headphones",
  "smart home devices",
  "tablets",
  "laptops deals",
  "phone accessories",

  // Home & Kitchen
  "home and kitchen",
  "kitchen gadgets",
  "small appliances",
  "kitchen appliances deals",
  "home decor",
  "wall art",
  "furniture",
  "storage organization",
  "bathroom accessories",
  "bedroom furniture",
  "bedding sheets",
  "pillows comforters",
  "living room furniture",
  "curtains blinds",
  "home improvement",

  // Beauty & Personal Care
  "beauty",
  "skincare",
  "haircare tools",
  "perfumes",
  "hair treatment",
  "makeup deals",
  "personal care",

  // Fashion
  "fashion",
  "womens clothing",
  "mens clothing",
  "shoes",
  "womens winter jackets",
  "womens boots",
  "womens shoes",
  "ankle boots",
  "sneakers women",
  "kids clothing",
  "baby clothing",

  // Seasonal
  "summer deals",
  "summer favorites",
  "outdoor summer",
  "swimwear deals",

  // Sports & Outdoors
  "sports and outdoors",
  "fitness equipment",
  "workout equipment",
  "yoga mats",
  "outdoor camping gear",

  // Baby & Kids
  "baby gear",
  "toys",
  "toys for kids",
  "board games",

  // Health & Grocery
  "vitamins supplements",
  "protein powder",

  // Household Essentials
  "toilet paper",
  "paper towels",
  "laundry detergent",
  "dish soap",
  "cleaning supplies",
  "trash bags",
  "household essentials",

  // Pet
  "pet supplies",
];

const PRIORITY_CATEGORIES = [
  "lightning deals",
  "limited time deals",
  "clearance deals",
  "deal of the day",
  "today's deals",
  "amazon coupon deals",
];
const priorityCategorySet = new Set(PRIORITY_CATEGORIES.map(category => category.toLowerCase()));
const ROTATING_CATEGORIES = ALL_CATEGORIES.filter(
  category => !priorityCategorySet.has(category.toLowerCase())
);
const BATCH_SIZE = 3;
const BATCHES = [];
for (let i = 0; i < ROTATING_CATEGORIES.length; i += BATCH_SIZE) {
  BATCHES.push(ROTATING_CATEGORIES.slice(i, i + BATCH_SIZE));
}

function normalizeAsin(value) {
  const asin = String(value || "").trim().toUpperCase();
  return /^[A-Z0-9]{10}$/.test(asin) ? asin : "";
}

async function getAccessToken() {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      scope: "creatorsapi::default",
    }),
  });
  if (!res.ok) throw new Error(`Token request failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return data.access_token;
}

async function searchItems(accessToken, keywords, itemPage = 1) {
  const res = await fetch(CATALOG_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "x-marketplace": MARKETPLACE,
    },
    body: JSON.stringify({
      keywords,
      itemCount: 10,
      itemPage,
      partnerTag: PARTNER_TAG,
      partnerType: "Associates",
      marketplace: MARKETPLACE,
      resources: [
        "images.primary.large",
        "images.primary.medium",
        "images.primary.small",
        "images.variants.large",
        "images.variants.medium",
        "itemInfo.title",
        "offersV2.listings.price",
        "customerReviews.starRating",
        "customerReviews.count",
      ],
    }),
  });
  if (!res.ok) {
    console.error(`searchItems("${keywords}") failed (${res.status})`);
    return [];
  }
  const data = await res.json();
  return data.items || data.searchResult?.items || [];
}

async function scrapeRealPrice(asin) {
  try {
    const url = `https://www.amazon.com/dp/${asin}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      redirect: 'follow',
    });
    if (!res.ok) return null;
    const html = await res.text();
    const patterns = [
      /"priceAmount":([\d.]+)/,
      /class="a-price-whole">([0-9,]+)<\/span><span[^>]*class="a-price-fraction">(\d+)/,
      /"dealPrice":\{"value":([\d.]+)/,
    ];
    for (const pattern of patterns) {
      const match = html.match(pattern);
      if (match) {
        const price = pattern.toString().includes('price-whole')
          ? parseFloat(`${match[1].replace(',', '')}.${match[2]}`)
          : parseFloat(match[1].replace(',', ''));
        if (!isNaN(price) && price > 0) return price;
      }
    }
    return null;
  } catch (err) {
    return null;
  }
}

function computeDiscountPercent(item) {
  const listing = item.offersV2?.listings?.[0];
  if (!listing) return null;
  const savingsPercent = listing.price?.savings?.percentage;
  if (typeof savingsPercent === "number") return savingsPercent;
  const price = listing.price?.money?.amount;
  const savingsAmount = listing.price?.savings?.money?.amount;
  if (typeof price === "number" && typeof savingsAmount === "number") {
    const originalPrice = price + savingsAmount;
    if (originalPrice > 0) return Math.round((savingsAmount / originalPrice) * 100);
  }
  return null;
}

function normalizeDeal(item) {
  const listing = item.offersV2?.listings?.[0];
  const apiPrice = listing?.price?.money?.amount;
  const apiDisplayPrice = listing?.price?.money?.displayAmount;
  const savingsAmount = listing?.price?.savings?.money?.amount;
  const originalPriceAmount = apiPrice && savingsAmount ? apiPrice + savingsAmount : null;
  const discountPercent = computeDiscountPercent(item);

  const primaryImage = item.images?.primary || {};
  const variantImages = Array.isArray(item.images?.variants)
    ? item.images.variants
    : [];
  const image =
    primaryImage.large?.url ||
    primaryImage.medium?.url ||
    primaryImage.small?.url ||
    variantImages.find(variant => variant?.large?.url)?.large?.url ||
    variantImages.find(variant => variant?.medium?.url)?.medium?.url ||
    null;

  return {
    asin: normalizeAsin(item.asin),
    title: item.itemInfo?.title?.displayValue || "Untitled product",
    image,
    price: apiDisplayPrice || null,
    apiPrice: apiPrice || null,
    originalPrice: originalPriceAmount ? `$${originalPriceAmount.toFixed(2)}` : null,
    discountPercent,
    rating: item.customerReviews?.starRating?.value || null,
    reviewCount: item.customerReviews?.count || null,
    url: item.detailPageURL || `https://www.amazon.com/dp/${item.asin}?tag=${PARTNER_TAG}`,
    fetchedAt: new Date().toISOString(),
    // Auto-flag suspicious deals
    needsReview: discountPercent !== null && discountPercent >= SUSPICIOUS_DISCOUNT,
    flagReason: discountPercent !== null && discountPercent >= SUSPICIOUS_DISCOUNT 
      ? `High discount (${discountPercent}%) - may be a price glitch` 
      : null,
  };
}

async function queueMissingImageDeals(deals) {
  if (!deals.length) return;

  const store = getStore("submissions");
  const queuedIds = [];

  for (const deal of deals) {
    const id = `amazon-missing-image-${deal.asin}`;
    const existing = await store
      .get(id, { type: "json" })
      .catch(() => null);

    // Do not overwrite a shopper's later report with an import warning.
    if (existing?.status === "needs-review" && existing.flaggedAt) {
      continue;
    }

    await store.setJSON(id, {
      ...existing,
      id,
      asin: deal.asin,
      title: deal.title,
      productTitle: deal.title,
      price: deal.price,
      originalPrice: deal.originalPrice,
      discountPercent: deal.discountPercent,
      productUrl: deal.url,
      url: deal.url,
      image: null,
      imageUrl: null,
      photoUrl: null,
      store: "amazon",
      source: "amazon-catalog",
      status: "pending",
      autoApproved: false,
      reviewReason: "missing image from Amazon catalog",
      createdAt: existing?.createdAt || new Date().toISOString(),
      expiresOn: new Date(
        Date.now() + MAX_AGE_HOURS * 60 * 60 * 1000
      ).toISOString(),
    });

    if (!queuedIds.includes(id)) queuedIds.push(id);
  }

  if (queuedIds.length) {
    // CAS union into the latest index, newest first (the old code unshifted
    // each id onto its snapshot, so the last queued deal ended up first).
    // Ids already indexed keep their position; ids added or removed
    // concurrently are respected instead of overwritten by our snapshot.
    await updateIndex(store, (latest) => [
      ...[...queuedIds].reverse().filter((id) => !latest.includes(id)),
      ...latest,
    ]);
  }
}

async function fetchAndStoreDeals() {
  const store = getStore("deals");

  let batchIndex = 0;
  let priorityPage = 1;
  let batchPages = Array(BATCHES.length).fill(1);
  try {
    const stateResult = await store.get("batch-state", { type: "json" });
    if (stateResult && typeof stateResult.nextBatchIndex === "number") batchIndex = stateResult.nextBatchIndex;
    if (stateResult && Number.isInteger(stateResult.priorityPage)) priorityPage = stateResult.priorityPage;
    if (Array.isArray(stateResult?.batchPages)) {
      batchPages = BATCHES.map((_, index) => Number.isInteger(stateResult.batchPages[index]) ? stateResult.batchPages[index] : 1);
    }
  } catch { }

  const activeBatchIndex = batchIndex % BATCHES.length;
  const rotatingBatch = BATCHES[activeBatchIndex];
  const rotatingPage = batchPages[activeBatchIndex] || 1;
  const batch = [...PRIORITY_CATEGORIES, ...rotatingBatch];
  const nextBatchIndex = (activeBatchIndex + 1) % BATCHES.length;

  console.error(`Running batch ${activeBatchIndex + 1} of ${BATCHES.length}: priority page ${priorityPage}, rotating page ${rotatingPage}, ${JSON.stringify(batch)}`);

  const accessToken = await getAccessToken();

  const newItems = [];
  for (const category of PRIORITY_CATEGORIES) {
    const items = await searchItems(accessToken, category, priorityPage);
    newItems.push(...items);
    await new Promise((r) => setTimeout(r, 2500));
  }
  for (const category of rotatingBatch) {
    const items = await searchItems(accessToken, category, rotatingPage);
    newItems.push(...items);
    await new Promise((r) => setTimeout(r, 2500));
  }

  console.error(`Batch ${batchIndex + 1} fetched ${newItems.length} raw items.`);

  const normalizedByAsin = new Map();
  const missingImageByAsin = new Map();
  for (const item of newItems) {
    const deal = normalizeDeal(item);
    if (!deal.asin || deal.discountPercent === null || deal.discountPercent < MIN_DISCOUNT) continue;

    // Never publish a blank card. A qualifying product that still has no
    // usable image is placed in Admin > Pending for manual review.
    if (!deal.image) {
      missingImageByAsin.set(deal.asin, deal);
      continue;
    }

    const current = normalizedByAsin.get(deal.asin);
    if (!current || (deal.discountPercent || 0) > (current.discountPercent || 0)) {
      normalizedByAsin.set(deal.asin, deal);
    }
  }
  const normalizedNew = Array.from(normalizedByAsin.values());
  await queueMissingImageDeals(
    Array.from(missingImageByAsin.values())
  );

  console.error(`Batch ${batchIndex + 1} produced ${normalizedNew.length} qualifying deals.`);

  // Verify prices for top suspicious deals (80%+)
  const suspiciousDeals = normalizedNew.filter(d => d.needsReview).slice(0, 5);
  for (const deal of suspiciousDeals) {
    try {
      const realPrice = await scrapeRealPrice(deal.asin);
      if (realPrice !== null && deal.apiPrice) {
        const priceDiff = Math.abs(realPrice - deal.apiPrice) / deal.apiPrice;
        if (priceDiff > 0.10) {
          console.error(`Price mismatch for ${deal.asin}: API=$${deal.apiPrice}, Real=$${realPrice}`);
          deal.price = `$${realPrice.toFixed(2)}`;
          // Recalculate discount
          if (deal.originalPrice) {
            const origPrice = parseFloat(deal.originalPrice.replace('$', ''));
            if (origPrice > 0) {
              const newDiscount = Math.round(((origPrice - realPrice) / origPrice) * 100);
              deal.discountPercent = newDiscount;
              // If still high discount after real price check, keep flagged
              deal.needsReview = newDiscount >= SUSPICIOUS_DISCOUNT;
              deal.flagReason = deal.needsReview 
                ? `High discount (${newDiscount}%) verified - please confirm`
                : null;
            }
          }
        } else {
          // Price matches - it's a real deal!
          deal.needsReview = false;
          deal.flagReason = null;
          console.error(`Price verified for ${deal.asin}: Real deal at $${realPrice}`);
        }
      }
      await new Promise((r) => setTimeout(r, 1000));
    } catch (err) {
      console.error(`Price verification error: ${err.message}`);
    }
  }

  // Load existing deals
  let existingDeals = [];
  try {
    const existing = await store.get("latest", { type: "json" });
    if (existing && Array.isArray(existing.deals)) {
      existingDeals = existing.deals;
    }
  } catch { }

  const now = Date.now();
  const maxAgeCutoff = now - MAX_AGE_HOURS * 60 * 60 * 1000;

  const freshExisting = existingDeals.filter((d) => {
    // Remove if expiry date passed
    if (d.expiresOn && new Date(d.expiresOn).getTime() < now) return false;
    // Remove if older than 7 days
    if (d.fetchedAt && new Date(d.fetchedAt).getTime() < maxAgeCutoff) return false;
   return true;
  });

  // Move legacy Amazon catalog entries that were saved without an image into
  // Pending on the next importer run. get-deals already keeps them out of the
  // public feed immediately after deployment.
  const legacyMissingImageDeals = freshExisting.filter(
    deal => deal.asin && !String(deal.image || "").trim()
  );
  await queueMissingImageDeals(legacyMissingImageDeals);

  // Merge: update existing deals with fresh prices
  const merged = [...freshExisting];
  for (const deal of normalizedNew) {
    const idx = merged.findIndex((d) => normalizeAsin(d.asin) === deal.asin);
    if (idx >= 0) {
      merged[idx] = { ...merged[idx], ...deal };
    } else {
      merged.push(deal);
    }
  }

  // Remove deals that dropped below minimum discount
  const validDeals = merged.filter((d) =>
    d.discountPercent !== null && d.discountPercent >= MIN_DISCOUNT
  );

  const deals = validDeals
    .sort((a, b) => (b.discountPercent || 0) - (a.discountPercent || 0))
    .slice(0, MAX_RESULTS);

  const output = {
    generatedAt: new Date().toISOString(),
    marketplace: MARKETPLACE,
    minDiscountPercent: MIN_DISCOUNT,
    deals,
    debug: {
      lastBatchIndex: batchIndex,
      priorityCategories: PRIORITY_CATEGORIES,
      rotatingBatchCategories: rotatingBatch,
      lastBatchCategories: batch,
      priorityPage,
      rotatingPage,
      lastBatchRawItems: newItems.length,
      lastBatchQualifyingDeals: normalizedNew.length,
      totalAccumulatedDeals: deals.length,
      suspiciousFlagged: suspiciousDeals.length,
    },
  };

  await store.setJSON("latest", output);
  batchPages[activeBatchIndex] = rotatingPage >= 10 ? 1 : rotatingPage + 1;
  await store.setJSON("batch-state", {
    nextBatchIndex,
    priorityPage: priorityPage >= 10 ? 1 : priorityPage + 1,
    batchPages,
  });

  return output;
}

export default async (req) => {
  try {
    const result = await fetchAndStoreDeals();
    return new Response(
      JSON.stringify({ ok: true, count: result.deals.length, debug: result.debug }),
      { headers: { "Content-Type": "application/json" } }
    );
  } catch (err) {
    console.error("fetch-deals function failed:", err.message);
    return new Response(
      JSON.stringify({ ok: false, error: err.message }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
};

export const config = {
    schedule: "*/30 * * * *",
};
