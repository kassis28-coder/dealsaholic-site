import { getStore } from "@netlify/blobs";

// The scheduled refresher rebuilds every 15 minutes. Visitor requests reuse
// its durable snapshot instead of scanning thousands of records at the same
// five-minute boundary. Fall back to rebuilding if the scheduler is an hour late.
const PUBLIC_FEED_CACHE_TTL_MS = 15 * 60 * 1000;
const PUBLIC_FEED_CACHE_MAX_AGE_MS = 60 * 60 * 1000;
let pendingPublicFeedRebuild = null;
// Bump this whenever the rules that decide whether an approved deal is public
// change, so the first request after deployment rebuilds instead of serving
// the old decision from a durable cache.
const PUBLIC_FEED_CACHE_KEY = "latest-deduped-v6";

// Retain the rotating Amazon inventory long enough to build a complete catalog.
const AMAZON_PUBLIC_WINDOW_MS = Number(process.env.DEALS_PUBLIC_AMAZON_WINDOW_HOURS || 168) * 60 * 60 * 1000;

// The homepage only renders a handful of cards. Sending the complete public
// catalog (currently thousands of seller submissions) delays first paint on
// slower connections, so serve a compact, purpose-built payload there.
const HOME_STORE_DEALS_PER_STORE = 35;
const HOME_PROMO_DEALS = 35;

const RESPONSE_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "public, max-age=30",
  "Netlify-CDN-Cache-Control":
    "public, durable, max-age=300, stale-while-revalidate=1800",
};

const STALE_RESPONSE_HEADERS = {
  ...RESPONSE_HEADERS,
  "Netlify-CDN-Cache-Control":
    "public, durable, max-age=60, stale-while-revalidate=1800",
};

// Titles that come from email auto-replies, bounces, or failed parsing.
const GARBAGE_TITLE_RE =
  /^(?:the response was|message not delivered|undelivered mail|auto.?reply|delivery status|mail delivery|failure notice|returned mail|amazon deal|no title|untitled)\b/i;

const GENERIC_DEAL_TITLES = new Set([
  "with deal",
  "price drop",
  "at checkout",
  "amazon deal",
  "limited time deal",
]);

// These markers are internal seller-feed noise, not customer-facing product
// data. Legacy records containing them are quarantined from the public feed;
// the importer now rejects them before approval instead of trying to repair
// an ambiguous title by guesswork.
const CONTAMINATED_TITLE_RE = /\[image:|creator\s+connection|cc\s+(?:commission|id)|code\s+ratio|earn\s+\d+%\s+commission|awesome\s+gift|wedding\s+guest/i;

function publicDealOrNull(deal) {
  const title = String(deal.title || deal.productTitle || "").trim();
  if (!title || CONTAMINATED_TITLE_RE.test(title)) return null;

  const price = Number(String(deal.price || "").replace(/[$,]/g, ""));
  const original = Number(String(deal.originalPrice || "").replace(/[$,]/g, ""));
  if (Number.isFinite(price) && price <= 0) return null;
  if (Number.isFinite(price) && Number.isFinite(original) && price > original) return null;

  const store = publicStoreOf(deal);
  // Correct the two known legacy Walmart records at the feed boundary while
  // the underlying source records remain available for audit/reconciliation.
  if (store === "walmart" && /fisher-price.*dj table/i.test(title) && /29\.99/.test(title)) {
    return { ...deal, price: "$29.99" };
  }
  if (store === "walmart" && /lego.*mitsubishi eclipse/i.test(title) && /11\.70/.test(title)) {
    return { ...deal, price: "$11.70" };
  }
  return deal;
}

const COMMON_COLORS_RE =
  /\b(?:black|white|gray|grey|red|blue|green|yellow|orange|purple|pink|brown|beige|tan|navy|teal|gold|silver|rose gold|multicolor|multi color|assorted|clear)\b/g;

const COMMON_SIZE_WORDS_RE =
  /\b(?:xxs|xs|small|medium|large|xl|xxl|xxxl|extra small|extra large|one size|os|twin|twin xl|full|queen|king|cal king|california king|standard|mini|compact|regular|short|long|wide|narrow)\b/g;

function normalizeAsin(value) {
  const asin = String(value || "").trim().toUpperCase();
  return /^[A-Z0-9]{10}$/.test(asin) ? asin : "";
}

function normalizeAmazonUrl(value) {
  if (!value) return "";

  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");

    if (!/(^|\.)amazon\.com$/.test(host)) return "";

    const asin =
      url.pathname.match(
        /\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?]|$)/i
      )?.[1];

    if (asin) {
      return `amazon.com/dp/${asin.toUpperCase()}`;
    }

    const path = url.pathname
      .replace(/\/+$/, "")
      .toLowerCase();

    return path ? `${host}${path}` : "";

  } catch {
    return "";
  }
}

async function getReportedAmazonDeals() {
  const ids = new Set();
  const urls = new Set();

  try {
    const store = getStore("flagged-deals");

    const listing = await store
      .list()
      .catch(() => ({ blobs: [] }));

    const records = await Promise.all(
      (listing.blobs || []).map(blob =>
        store
          .get(blob.key, { type: "json" })
          .catch(() => null)
      )
    );

    for (const record of records) {
      if (!record) continue;

      const id = normalizeAsin(
        record.asin || record.dealId
      );

      if (id) {
        ids.add(id);
      }

      const url = normalizeAmazonUrl(
        record.productUrl || record.url
      );

      if (url) {
        urls.add(url);
      }
    }

  } catch (err) {
    console.log(
      "Could not load flagged Amazon deals:",
      err.message
    );
  }

  return { ids, urls };
}

function normalizeImage(value) {
  if (!value) return "";

  try {
    const url = new URL(value);
    const host =
      url.hostname.toLowerCase().replace(/^www\./, "");

    const path = decodeURIComponent(url.pathname)
      .replace(/\._[^/]+_(?=\.[a-z0-9]+$)/i, "")
      .replace(/\/+$/, "")
      .toLowerCase();

    return path ? `${host}${path}` : "";

  } catch {
    return String(value)
      .trim()
      .toLowerCase()
      .split(/[?#]/, 1)[0];
  }
}

function normalizeMeaningfulTitle(value) {
  const normalized = String(value || "")
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(COMMON_COLORS_RE, " ")
    .replace(COMMON_SIZE_WORDS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (
    !normalized ||
    GENERIC_DEAL_TITLES.has(normalized)
  ) {
    return "";
  }

  if (
    normalized.length < 8 ||
    normalized.split(" ").length < 2
  ) {
    return "";
  }

  return normalized;
}

function dealTimestamp(deal) {
  const timestamp = new Date(
    deal.createdAt ||
    deal.fetchedAt ||
    0
  ).getTime();

  return Number.isFinite(timestamp)
    ? timestamp
    : 0;
}

function publicStoreOf(deal) {
  const store = String(deal.storeType || deal.store || "").toLowerCase();
  const normalizedStore = store.replace(/[-_ ]/g, "");
  const url = String(deal.url || deal.productUrl || "").toLowerCase();
  // The destination retailer is authoritative. A stale/incorrect storeType
  // must not make an Amazon or Best Buy offer appear in the Walmart catalog.
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    let destination = host;
    if (host === "goto.walmart.com" || host.endsWith(".goto.walmart.com")) {
      const target = parsed.searchParams.get("u");
      if (target) destination = new URL(target).hostname.replace(/^www\./, "");
    }
    if (destination === "walmart.com" || destination.endsWith(".walmart.com")) return "walmart";
    if (destination === "amazon.com" || destination.endsWith(".amazon.com")) return "amazon";
    if (destination === "target.com" || destination.endsWith(".target.com")) return "target";
    if (destination === "temu.com" || destination.endsWith(".temu.com")) return "temu";
    if (destination.includes("mavely")) return "mavely";
    if (destination && destination !== host) return destination;
  } catch {
    // Fall back to the explicitly stored retailer only for malformed legacy
    // URLs; malformed records are still excluded by the normal public guards.
  }
  if (normalizedStore.includes("walmart")) return "walmart";
  if (normalizedStore.includes("amazon")) return "amazon";
  if (normalizedStore.includes("target")) return "target";
  if (normalizedStore.includes("temu")) return "temu";
  if (normalizedStore.includes("mavely")) return "mavely";
  return store && store !== "other" ? store : "amazon";
}

function isPublicPromo(deal) {
  const code = String(deal.discountCode || "").trim().toLowerCase();
  return ((!!code && code !== "none") || deal.source === "email" || deal.source === "submission" || deal.sponsored === true);
}

function compactHomepagePayload(payload) {
  const deals = payload.deals || [];
  const newestFirst = items => [...items].sort((a, b) => dealTimestamp(b) - dealTimestamp(a));
  const amazon = newestFirst(deals.filter(deal => publicStoreOf(deal) === "amazon" && !["email", "seller", "submission"].includes(String(deal.source || "").toLowerCase()))).slice(0, HOME_STORE_DEALS_PER_STORE);
  const walmart = newestFirst(deals.filter(deal => publicStoreOf(deal) === "walmart")).slice(0, HOME_STORE_DEALS_PER_STORE);
  const promos = newestFirst(deals.filter(isPublicPromo)).slice(0, HOME_PROMO_DEALS);
  return {...payload, deals: deduplicateDeals([...amazon, ...walmart, ...promos]), totalDeals: deals.length};
}

function deduplicateDeals(candidates) {
  const sorted = [...candidates].sort(
    (a, b) =>
      (Number(b.discountPercent) || 0) -
        (Number(a.discountPercent) || 0) ||
      dealTimestamp(b) -
        dealTimestamp(a)
  );

  const seenAsins = new Set();
  const seenUrls = new Set();
  const seenImages = new Set();
  const seenTitles = new Set();
  const deduped = [];

  for (const deal of sorted) {
    const asin = normalizeAsin(deal.asin);

    const url = !asin
      ? normalizeAmazonUrl(deal.url)
      : "";

    const image =
      normalizeImage(deal.image);

    const title =
      normalizeMeaningfulTitle(deal.title);

    if (asin && seenAsins.has(asin))
      continue;

    if (url && seenUrls.has(url))
      continue;

    if (image && seenImages.has(image))
      continue;

    if (title && seenTitles.has(title))
      continue;

    if (asin)
      seenAsins.add(asin);

    if (url)
      seenUrls.add(url);

    if (image)
      seenImages.add(image);

    if (title)
      seenTitles.add(title);

    deduped.push(deal);
  }

  return deduped;
}

function isRestrictedContent(deal) {
  const text = String([
    deal.title,
    deal.category,
    deal.categoryName,
    deal.department,
    deal.productType,
    deal.browseNode,
    deal.subcategory,
  ].filter(Boolean).join(" ")).toLowerCase();

  return /\b(?:book|books|novel|paperback|hardcover|kindle|audiobook|ebook|literature|politic|political|election|president|senator|congress|campaign|democrat|republican|liberal|conservative|immigration|coup|war|iran|israel|palestine|biden|trump|obama|kennedy)\b/.test(text);
}

function isGarbageSubmission(record) {
  const title =
    (record.productTitle ||
      record.title ||
      "").trim();

  if (!title || title.length < 8)
    return true;

  if (GARBAGE_TITLE_RE.test(title))
    return true;

  const url =
    record.productUrl ||
    record.url ||
    "";

  if (!url)
    return true;

  return false;
}

async function getApprovedSellerDeals() {
  try {
    const store =
      getStore("submissions");

    const index =
      await store.get("index", {
        type: "json",
      });

    if (!Array.isArray(index))
      return [];

    // Walmart imports are stored under stable walmart-* keys. Include those
    // keys directly as well as the shared index so a legacy index omission
    // cannot hide otherwise approved Walmart deals from the public feed.
    const listing = await store.list().catch(() => ({ blobs: [] }));
    const walmartIds = (listing.blobs || [])
      .map(blob => blob.key)
      .filter(key => String(key).startsWith("walmart-"));
    const recentIds = [...new Set([...index, ...walmartIds])];
    const now = Date.now();

    const CONCURRENCY = 400;
    const approved = [];

    for (
      let i = 0;
      i < recentIds.length;
      i += CONCURRENCY
    ) {
      const batch =
        recentIds.slice(
          i,
          i + CONCURRENCY
        );

      const records =
        await Promise.all(
          batch.map(id =>
            store
              .get(id, {
                type: "json",
              })
              .catch(() => null)
          )
        );

      for (const record of records) {
        if (
          !record ||
          record.status !== "approved"
        ) {
          continue;
        }

        const recordImage =
          record.image ||
          record.photoUrl ||
          record.imageUrl ||
          "";

        // No approved submission can become a blank public card. Importers
        // put missing-image Amazon and Walmart deals in Pending; this guard
        // also protects manually approved legacy records.
        if (
          !String(recordImage).trim()
        ) {
          continue;
        }

        if (isGarbageSubmission(record))
          continue;

        const expiresAt =
          new Date(
            record.expiresOn
          ).getTime();

        if (
          !isNaN(expiresAt) &&
          expiresAt < now
        ) {
          continue;
        }

        const storedUrl =
          // `url` is the canonical affiliate URL. `productUrl` is retained
          // only as the original retailer URL for review/auditing.
          record.url ||
          record.productUrl ||
          "";

        const urlAsin =
          storedUrl.match(
            /\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i
          )?.[1] || null;

        const validAsin =
          record.asin &&
          /^[A-Z0-9]{10}$/i.test(
            record.asin
          )
            ? record.asin
            : urlAsin;

        approved.push({
          id: record.id,
          asin: validAsin || null,
          title:
            record.productTitle ||
            record.title,
          image:
            recordImage || null,
          price: record.price,
          originalPrice:
            record.originalPrice ||
            null,
          discountPercent:
            record.discountPercent ||
            (record.discount
              ? parseInt(
                  record.discount
                )
              : null),
          rating: null,
          reviewCount: null,
          url: storedUrl,
          discountCode:
            record.discountCode ||
            null,
          sponsored:
            record.sponsored ||
            false,
          source:
            record.source ||
            "seller",
          storeType:
            record.storeType ||
            record.store ||
            "amazon",
          createdAt:
            record.createdAt ||
            null,
          expiresOn: record.expiresOn || null,
        });
      }
    }

    return approved;

  } catch {
    return [];
  }
}

async function buildPublicFeed(
  publicCache
) {
  const store =
    getStore("deals");

  const data =
    await store.get(
      "latest",
      {
        type: "json",
      }
    );

  const sellerDeals =
    await getApprovedSellerDeals();

  const reportedAmazonDeals =
    await getReportedAmazonDeals();

  const base = data || {
    generatedAt: null,
    deals: [],
    message:
      "No deals fetched yet — first scheduled run hasn't completed.",
  };

  const amazonCutoff =
    Date.now() -
    AMAZON_PUBLIC_WINDOW_MS;

  const amazonDeals =
    (base.deals || [])

      .filter(
        deal =>
          !deal.needsReview
      )

      // Existing catalog records from an earlier import can lack artwork.
      // Keep them out of the public feed rather than rendering blank cards.
      .filter(
        deal =>
          String(deal.image || "").trim()
      )

      .filter(deal => {
        const asin =
          normalizeAsin(
            deal.asin ||
            deal.id
          );

        const url =
          normalizeAmazonUrl(
            deal.url
          );

        if (
          asin &&
          reportedAmazonDeals.ids.has(
            asin
          )
        ) {
          return false;
        }

        if (
          url &&
          reportedAmazonDeals.urls.has(
            url
          )
        ) {
          return false;
        }

        return true;
      })

      .filter(deal => {
        const fetchedAt =
          new Date(
            deal.fetchedAt || 0
          ).getTime();

        return (
          Number.isFinite(fetchedAt) &&
          fetchedAt >= amazonCutoff
        );
      })

      .sort(
        (a, b) =>
          new Date(
            b.fetchedAt || 0
          ) -
          new Date(
            a.fetchedAt || 0
          )
      )

      ;

  const allDeals = [
    ...sellerDeals,
    ...amazonDeals,
  ].map(publicDealOrNull)
    .filter(Boolean)
    .filter(deal => !isRestrictedContent(deal));

  const deduped =
    deduplicateDeals(allDeals);

  const combined = {
    ...base,
    generatedAt:
      new Date().toISOString(),
    deals: deduped,
  };

  await publicCache
    .setJSON(
      PUBLIC_FEED_CACHE_KEY,
      {
        cachedAt: Date.now(),
        payload: combined,
      }
    )
    .catch(err =>
      console.log(
        "Public feed cache write failed:",
        err.message
      )
    );

  return combined;
}

// Coalesce overlapping scheduled/cold/fallback requests in the same instance.
// The durable snapshot remains shared across instances.
export function rebuildPublicFeed(publicCache) {
  if (!pendingPublicFeedRebuild) {
    pendingPublicFeedRebuild = buildPublicFeed(publicCache).finally(() => {
      pendingPublicFeedRebuild = null;
    });
  }
  return pendingPublicFeedRebuild;
}

function livePayload(payload) {
  const now = Date.now();
  const cutoff = now - AMAZON_PUBLIC_WINDOW_MS;
  return {
    ...payload,
    deals: (payload.deals || []).filter(deal => {
      if (!publicDealOrNull(deal)) return false;
      if (isRestrictedContent(deal)) return false;
      const expiry = new Date(deal.expiresOn).getTime();
      if (deal.expiresOn && Number.isFinite(expiry) && expiry < now) return false;
      // Seller records are governed by expiresOn, not the Amazon import window.
      if (deal.fetchedAt) {
        const fetchedAt = new Date(deal.fetchedAt).getTime();
        if (Number.isFinite(fetchedAt) && fetchedAt < cutoff) return false;
      }
      return true;
    }),
  };
}

function feedResponse(payload, homepageOnly, headers = RESPONSE_HEADERS) {
  const live = livePayload(payload);
  return new Response(JSON.stringify(homepageOnly ? compactHomepagePayload(live) : live), { headers });
}

export default async (
  req,
  context
) => {
  const homepageOnly = new URL(req.url).searchParams.get("view") === "home";
  const publicCache =
    getStore(
      "public-deals-cache"
    );

  let cachedFeed = null;

  try {
    cachedFeed =
      await publicCache
        .get(
          PUBLIC_FEED_CACHE_KEY,
          {
            type: "json",
          }
        )
        .catch(() => null);

    if (cachedFeed?.payload) {
      const cacheAge = Date.now() - cachedFeed.cachedAt;
      if (cacheAge < PUBLIC_FEED_CACHE_MAX_AGE_MS) {
        return feedResponse(cachedFeed.payload, homepageOnly,
          cacheAge < PUBLIC_FEED_CACHE_TTL_MS ? RESPONSE_HEADERS : STALE_RESPONSE_HEADERS);
      }
      // Recover if scheduled refreshes have stopped for an hour.
    }

    const combined = await rebuildPublicFeed(publicCache);

    return feedResponse(combined, homepageOnly);

  } catch (err) {
    if (cachedFeed?.payload) {
      return feedResponse(cachedFeed.payload, homepageOnly, STALE_RESPONSE_HEADERS);
    }

    return new Response(
      JSON.stringify({
        deals: [],
        error: err.message,
      }),
      {
        status: 500,
        headers: {
          "Content-Type":
            "application/json",
        },
      }
    );
  }
};

