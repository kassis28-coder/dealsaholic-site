import { followDealCTA } from "./social-caption-bank.mjs";

// No AI call or image transformation. Only explicitly approved, current
// editorial assets from an authorized source may replace a product photo.
const STYLE = "luxury-lifestyle-editorial-v1";
const normalize = value => String(value ?? "").trim();
function https(value) {
  try { return new URL(value).protocol === "https:"; } catch { return false; }
}
export function approvedFacebookCreative(deal) {
  const c = deal.facebookEditorial;
  if (!c || c.approved !== true || c.styleVersion !== STYLE ||
      c.rightsConfirmed !== true || !https(c.imageUrl) ||
      normalize(c.anchorTitle) !== normalize(deal.title) ||
      normalize(c.anchorPrice) !== normalize(deal.price) ||
      normalize(c.anchorCode) !== normalize(deal.discountCode || deal.promoCode)) return null;
  if (!Array.isArray(c.items) || c.items.length < 1 || c.items.length > 12 ||
      c.items.some(item => !normalize(item.label) || !https(item.url))) return null;
  // The approval is time-limited; do not promote stale multi-item offers.
  const approved = Date.parse(c.approvedAt);
  const expires = Date.parse(c.expiresAt);
  if (!Number.isFinite(approved) || !Number.isFinite(expires) ||
      approved > Date.now() || expires <= Date.now() ||
      expires - approved > 24 * 60 * 60 * 1000) return null;
  // Every featured item must have a separate, unique destination.
  if (new Set(c.items.map(item => item.url)).size !== c.items.length) return null;
  return c;
}
const openings = {
  dealsaholic: [
    "A little shopping inspiration for your day 🤎",
    "If you love a beautiful find without the splurge, take a look at this.",
    "A little inspiration for your next shopping list.",
    "Good style and smart spending can go together.",
    "I spotted another find worth a closer look."
  ],
  savings101: [
    "Shopping besties, take a look at this find!",
    "Here’s another find for your shopping list.",
    "If you're looking to save, this one is worth a look.",
    "A little shopping inspiration without the splurge.",
    "Here's a quick find to check before the price changes."
  ]
};
export function facebookEditorialCaption(deal, page, { expiry = "", creative = approvedFacebookCreative(deal) } = {}) {
  const title = normalize(deal.title);
  const options = openings[page] || openings.dealsaholic;
  let n = 0;
  for (const ch of title) n = (Math.imul(n, 31) + ch.codePointAt(0)) >>> 0;
  const lines = ["#ad · I may earn a commission from qualifying purchases."];
  if (creative) {
    lines.push("", "Inspired finds for your shopping list 🤎", "", title);
    if (creative.aiGenerated === true) lines.push("AI-generated styling illustration.");
    lines.push("", "Shop the featured pieces:");
    for (const item of creative.items) lines.push(`${item.label}: ${item.url}`);
  } else {
    lines.push("", options[n % options.length], "", title);
  }
  if (deal.price) lines.push("", `Current listed price: ${deal.price}`);
  const code = deal.discountCode || deal.promoCode;
  if (code && !/^(none|n\/a)$/i.test(normalize(code))) lines.push(`Promo code: ${code}`);
  if (expiry) lines.push(`Offer expires: ${expiry}`);
  lines.push("", `Shop this find: ${deal.url}`, "", followDealCTA(title));
  return lines.join("\n");
}
