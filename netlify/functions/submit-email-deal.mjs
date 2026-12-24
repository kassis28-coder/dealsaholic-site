import { getStore } from "@netlify/blobs";
import { createHash } from 'node:crypto';
import { planEmail, nextBatch, applyResults, complete } from './lib/email-queue-plan.mjs';
import { updateIndex } from './lib/submissions-index.mjs';

const AFFILIATE_TAG = process.env.AMAZON_PARTNER_TAG || 'daholic-20';

// Preview isolation (defense in depth): Netlify Blobs getStore() is
// SITE-scoped — a Deploy Preview on the production site reads/writes the
// SAME stores as production. When EMAIL_IMPORT_STORE_PREFIX is set (preview
// context only, e.g. "preview-"), every store this email pipeline touches
// is namespaced away from production data. Unset in production = unchanged.
export function emailStoreName(name) {
  const prefix = String(process.env.EMAIL_IMPORT_STORE_PREFIX || '').replace(/[^a-zA-Z0-9-_]/g, '');
  return prefix ? prefix + name : name;
}
function emailStore(name, options) {
  return options ? getStore({ ...options, name: emailStoreName(name) }) : getStore(emailStoreName(name));
}

// Explicit sexual/adult products are never stored. Keep this deliberately
// specific so ordinary products that merely use words such as "adult size"
// are not accidentally blocked.
const ADULT_PRODUCT_RE = /\b(?:adult\s+(?:toy|novelty|product)|sex(?:ual)?\s+(?:toy|aid|product)|vibrators?|dildos?|masturbators?|mastubators?|masturbation|male\s+enhancement|penis\s+(?:pump|ring)|cock\s+ring|butt\s+plug|anal\s+(?:plug|toy|beads)|bondage\s+(?:gear|kit|toy)|erotic\s+(?:toy|massager)|love\s+doll)\b/i;

function isAdultProduct(value) {
  return ADULT_PRODUCT_RE.test(String(value || ''));
}

function isValidPromoCode(value) {
  return /^[A-Z0-9]{4,20}$/i.test(String(value || '').trim());
}

// ── Price tokens ─────────────────────────────────────────────────────────────
// Normalize one emailed price token to "$x.xx", or null when it is missing,
// free/zero, or malformed. Ambiguous forms ("$12.999", "$1.299,99", "$12,99")
// return null so the offer is held/rejected instead of stored at a wrong
// price: a three-decimal price is never silently rounded (Round 7 rule —
// $12.999 could be $12.99, $13.00, or a typo, so it goes to manual review).
// Unambiguous shorthand is kept: "$$12.99", "12.99$", "$12.9", "$1,299.99"
// and explicit USD forms ("USD 12.99", "US$12.99", "12.99 USD") normalize
// cleanly. Other currencies return null and are flagged by the caller.
export function normalizeEmailPrice(raw) {
  let value = String(raw ?? '').trim();
  if (!value || /^free$/i.test(value)) return null;
  value = value
    .replace(/^(?:USD|US\$)\s*/i, '')
    .replace(/\s*(?:USD)$/i, '')
    .replace(/^\$+\s*/, '').replace(/\s*\$+$/, '').replace(/[.,;]+$/, '').trim();
  if (!value || value.startsWith('-') || value.startsWith('+')) return null;
  // Either plain digits, or strict thousands grouping; optional 1-2 decimals.
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(value)) return null;
  const amount = Number(value.replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return `$${amount.toFixed(2)}`;
}

function priceRangeLow(first, second) {
  const prices = [normalizeEmailPrice(first), normalizeEmailPrice(second)].filter(Boolean);
  if (!prices.length) return null;
  return prices.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))[0];
}

// ── Expiration dates ─────────────────────────────────────────────────────────
// Deterministic parser for emailed end dates. `now` is injectable so
// year-rollover behaviour is testable; production callers omit it.
// - Explicit years (incl. 2-digit) are taken as-is, even when past.
// - A missing year uses the reference year, rolling to next year only when
//   the date is already more than ~6 months past (Dec email, "Jan 5" end).
//   A recently-past no-year date stays past, so it reads as expired.
// - Zone abbreviations convert to UTC; a naive time is read as UTC so the
//   result never depends on the host timezone.
// - Impossible dates (Feb 30, 13/40, 25:00) are invalid, never rolled over
//   by Date's overflow behaviour.
const ZONE_OFFSET_MINUTES = {
  PST: 480, PDT: 420, MST: 420, MDT: 360,
  CST: 360, CDT: 300, EST: 300, EDT: 240, UTC: 0, GMT: 0,
};
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const NO_YEAR_ROLLOVER_MS = 183 * 24 * 60 * 60 * 1000; // ~6 months

export function parseExpirationDate(rawValue, now = new Date()) {
  const invalid = { expirationDate: null, expirationDateInvalid: true };
  const reference = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(reference.getTime())) return invalid;
  // Campaign metadata is not part of the expiration date.
  const value = String(rawValue ?? '')
    .replace(/\s+(?:CCID|CC|Campaign\s+ID|Creator\s+Campaign\s+ID|Creator\s+Connections?\s+ID)\s*[:：].*$/i, '')
    // Mashed table cells run fields together: "20261221CC time：20270131"
    // (fixture #4) — the CC/ACC campaign tail is not part of the date.
    .replace(/(\d)(?:CC|ACC)\b.*$/i, '$1')
    .replace(/\s+(?:CC|ACC)\b.*$/i, '')
    .trim()
    .replace(/[;]+$/, '')
    .trim();
  if (!value) return invalid;

  const zone = Object.keys(ZONE_OFFSET_MINUTES).join('|');
  // Optional "[,] [at] 11:59[:00] [PM] [(]PST[)]" / "23:59-08:00" / "23:59Z"
  // tail. A comma before the time ("December 31, 2026, 11:59 PM PST",
  // fixture #11/#13) and a stray digit after the zone ("PST2", fixture #3)
  // are seller typos that must not void the whole date.
  const tail = String.raw`(?:[ T,\-]+(?:at[ T]+)?(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(AM|PM)?)?\s*(?:\(?(${zone})\d?\)?|([+-]\d{2}:?\d{2})|(Z))?`;
  const patterns = [
    // Compact year-first: 20261221 (fixture #4 "End Day：20261221").
    { re: new RegExp(String.raw`^(\d{4})(\d{2})(\d{2})${tail}$`, 'i'), order: ['year', 'month', 'day'] },
    // ISO / year-first; legacy feeds may append separated junk after it.
    { re: new RegExp(String.raw`^(\d{4})-(\d{1,2})-(\d{1,2})${tail}(?:\s.*)?$`, 'i'), order: ['year', 'month', 'day'] },
    { re: new RegExp(String.raw`^(\d{4})[/.](\d{1,2})[/.](\d{1,2})${tail}$`, 'i'), order: ['year', 'month', 'day'] },
    // US numeric, year optional: 12/31, 01-05, 12/31/26, 12/31/2026.
    { re: new RegExp(String.raw`^(\d{1,2})[/\-.](\d{1,2})(?:[/\-.](\d{2}|\d{4}))?${tail}$`, 'i'), order: ['month', 'day', 'year'] },
    // Jan 5 / January 5th, 2027
    { re: new RegExp(String.raw`^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{2}|\d{4}))?${tail}$`, 'i'), order: ['monthName', 'day', 'year'] },
    // 5 Jan / 31 December 2026
    { re: new RegExp(String.raw`^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?(?:,?\s*(\d{2}|\d{4}))?${tail}$`, 'i'), order: ['day', 'monthName', 'year'] },
  ];

  for (const { re, order } of patterns) {
    const match = value.match(re);
    if (!match) continue;
    const fields = {};
    order.forEach((name, i) => { fields[name] = match[i + 1]; });
    const [hourRaw, minuteRaw, secondRaw, meridiem, zoneName, offsetRaw, zulu] = match.slice(4);
    const month = fields.monthName
      ? MONTHS[fields.monthName.slice(0, 3).toLowerCase()]
      : Number(fields.month);
    const day = Number(fields.day);
    if (!month || month < 1 || month > 12 || day < 1 || day > 31) return invalid;

    let hour = hourRaw === undefined ? 0 : Number(hourRaw);
    const minute = minuteRaw === undefined ? 0 : Number(minuteRaw);
    const second = secondRaw === undefined ? 0 : Number(secondRaw);
    if (hour > 23 || minute > 59 || second > 59) return invalid;
    // Feeds sometimes write 24-hour time with a redundant PM ("23:59 PM").
    if (meridiem && hour <= 12) hour = (hour % 12) + (meridiem.toUpperCase() === 'PM' ? 12 : 0);

    let offsetMinutes = 0;
    if (zoneName) offsetMinutes = ZONE_OFFSET_MINUTES[zoneName.toUpperCase()];
    else if (offsetRaw) {
      const sign = offsetRaw.startsWith('-') ? -1 : 1;
      const digits = offsetRaw.replace(/[^0-9]/g, '');
      const oh = Number(digits.slice(0, 2)), om = Number(digits.slice(2));
      if (oh > 14 || om > 59) return invalid;
      offsetMinutes = -sign * (oh * 60 + om); // UTC = local - offset
    } else if (zulu) offsetMinutes = 0;

    const build = (year) => {
      const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second) + offsetMinutes * 60_000);
      // Reject overflow (Feb 30 -> Mar 2) instead of trusting Date.
      const local = new Date(date.getTime() - offsetMinutes * 60_000);
      return local.getUTCFullYear() === year && local.getUTCMonth() === month - 1 && local.getUTCDate() === day
        ? date : null;
    };

    if (fields.year !== undefined) {
      let year = Number(fields.year);
      if (year < 100) year += 2000;
      const date = build(year);
      return date ? { expirationDate: date.toISOString(), expirationDateInvalid: false } : invalid;
    }
    // No year: earliest occurrence that is not >~6 months in the past.
    // Scanning forward also finds the next leap year for Feb 29.
    for (let year = reference.getUTCFullYear(); year <= reference.getUTCFullYear() + 4; year++) {
      const date = build(year);
      if (date && date.getTime() >= reference.getTime() - NO_YEAR_ROLLOVER_MS) {
        return { expirationDate: date.toISOString(), expirationDateInvalid: false };
      }
    }
    return invalid;
  }
  return invalid;
}

// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
// HTML / TEXT UTILITIES
// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ

function stripHtml(html) {
  return (html || '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}

function htmlToTextWithLines(html) {
  return (html || '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    // Keep link targets: in HTML table/card emails the product URL often
    // exists ONLY as an href, and stripping it orphaned the card's fields
    // from its ASIN (Round 7).
    .replace(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi, ' $1 ')
    .replace(/<\/?(?:p|div|tr|li|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<t[dh]\b[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeEmailImage(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
    .replace(/\\u0026/gi, '&').replace(/\\u003d/gi, '=').replace(/\\\//g, '/');
}

function isAmazonImage(value) {
  return /^https?:\/\/(?:m\.media-amazon\.com|images-na\.ssl-images-amazon\.com|images\.amazon\.com|ecx\.images-amazon\.com|[a-z0-9-]+\.ssl-images-amazon\.com)\/images\//i.test(value || '');
}

function extractCdnImages(html) {
  const source = decodeEmailImage(html);
  const seen = new Set();
  const images = [];
  const add = (value) => {
    const clean = decodeEmailImage(value).replace(/[\"'<>\s,]+$/, '');
    if (!isAmazonImage(clean) || /_SL75_|_SS40_|thumbnail|sprite|pixel|tracking|transparent/i.test(clean)) return;
    if (!seen.has(clean)) { seen.add(clean); images.push(clean); }
  };
  const broad = /https?:\/\/(?:m\.media-amazon\.com|images-na\.ssl-images-amazon\.com|images\.amazon\.com|ecx\.images-amazon\.com|[a-z0-9-]+\.ssl-images-amazon\.com)\/images\/[A-Za-z0-9%._,/?=&-]+/gi;
  for (const url of source.match(broad) || []) add(url);
  for (const tag of source.match(/<img\b[^>]*>/gi) || []) {
    for (const name of ['src', 'data-src', 'data-original', 'data-lazy-src']) {
      const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*[\"']([^\"']+)[\"']`, 'i'));
      if (match) add(match[1]);
    }
    const srcset = tag.match(/\bsrcset\s*=\s*[\"']([^\"']+)[\"']/i)?.[1] || '';
    for (const item of srcset.split(',')) add(item.trim().split(/\s+/)[0]);
    const dynamic = tag.match(/data-a-dynamic-image\s*=\s*[\"']([^\"']+)[\"']/i)?.[1];
    if (dynamic) { try { Object.keys(JSON.parse(dynamic)).forEach(add); } catch {} }
  }
  return images;
}

// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
// AMAZON URL / ASIN UTILITIES
// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ

function extractAmazonUrls(text) {
  const patterns = [
    /https?:\/\/(?:www\.)?amazon\.com\/[^\s"'<>)]+/gi,
    // Scheme-less product links ("Link: www.amazon.com/dp/…", fixture #7).
    /\bwww\.amazon\.com\/(?:dp|gp\/product)\/[^\s"'<>)]+/gi,
    /https?:\/\/amzn\.to\/[^\s"'<>)]+/gi,
    /https?:\/\/amzn\.com\/[^\s"'<>)]+/gi,
    /https?:\/\/a\.co\/[^\s"'<>)]+/gi,
    /https?:\/\/deals\.amazon\.com\/[^\s"'<>)]+/gi,
  ];
  const seen = new Set();
  const urls = [];
  for (const pat of patterns) {
    for (const url of (text.match(pat) || [])) {
      const clean = (/^www\./i.test(url) ? 'https://' + url : url).replace(/[)>\s'"]+$/, '');
      if (!seen.has(clean)) { seen.add(clean); urls.push(clean); }
    }
  }
  return urls;
}

function splitProductBlocks(text) {
  // Prefer numbered card headers when available. Some seller emails place a
  // trailing Name field after prices and links, which must stay in its card.
  const numbered = [...text.matchAll(/(?:^|\n)\s*#\d+\s+\S[^\n]*/g)].map(match => match.index + match[0].indexOf('#'));
  if (numbered.length) {
    return numbered.map((start, i) => text.slice(start, numbered[i + 1] ?? text.length).trim()).filter(block => block.length > 10);
  }
  // "1. Title" / "1) Title" / "1、Title" lists (Round 7: these were not
  // split at all, so every product fell back to a bare URL draft and was
  // rejected for missing price/code). Guard against numbered feature lists
  // inside one card: accept only when at least two resulting blocks each
  // carry their own Amazon URL, or a single block carries one.
  const dotNumbered = [...text.matchAll(/(?:^|\n)\s*\d{1,3}\s*[.)、]\s+\S[^\n]*/g)]
    .map(match => match.index + match[0].search(/\d/));
  if (dotNumbered.length) {
    const blocks = dotNumbered.map((start, i) =>
      text.slice(start, dotNumbered[i + 1] ?? text.length).trim()).filter(block => block.length > 10);
    const withUrl = blocks.filter(block => extractAmazonUrls(block).length > 0);
    if (withUrl.length >= 2 || (blocks.length === 1 && withUrl.length === 1)) return blocks;
  }
  const patterns = [
    /(?:^|\n)\s*#?\s*\d+\s*:\s*(?=\n|$)/g,
    /(?:^|\n)\s*#\s*\d+\s*(?:\n|$)/g,
    /(?:^|\n)\s*\d+\s+Product\s*[Nn]ame\s*:/g,
    /(?:^|\n)\s*\d+[.)]\s*(?:\n|$)/g,
    // Most seller feeds use a field label instead of a numeric heading.
    // Splitting here keeps every following field isolated to that product.
    // The colon is optional ("| Product Name keratin hair mask50%offCode:…"
    // mashed table cell, Round 7 fixture #4 — without this split its URL
    // bled into the previous product and voided that product's code).
    /(?:^|\n)[ \t|]*(?:\d+\s*[#、.)]\s*)?(?:Product\s*)?(?:Name|Title)(?:\s*[:：]|\s+\S)/gi,
    // Some feeds start each card with the discount and product name, e.g.
    // "65%OFF Scarlet Darkness Women Corset Midi Dress".
    /(?:^|\n)\s*(?:\d+\s*#\s*\n\s*)?\d{1,2}\s*%\s*off\s+(?!Code\b)[^\n]+/gi,
  ];
  const starts = new Set();
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) starts.add(match.index);
  }
  const positions = [...starts].sort((a, b) => a - b);
  if (positions.length) {
    // HTML table cards put the image/link cell BEFORE the "Product Name"
    // cell; without pulling that bare link line into the block, the link
    // lands in the previous product (or nowhere) and the ASIN/image are
    // wrong. Only a bare link line (no field label) is pulled back, so a
    // trailing "Link: …" line stays with its own product.
    const adjusted = positions.map((start) => {
      const prevNl = text.lastIndexOf('\n', start - 2);
      const prevLine = text.slice(prevNl + 1, start).trim();
      if (prevLine && extractAmazonUrls(prevLine).length
        && !/(?:Link|URL|Product|Price|Code)\s*[:：]/i.test(prevLine)
        && prevLine.includes('|')) {
        return prevNl + 1;
      }
      return start;
    });
    return adjusted.map((start, i) =>
      text.slice(start, adjusted[i + 1] ?? text.length).trim()
    ).filter(block => block.length > 10);
  }
  // Bare rows / one product per line: each line carrying its own Amazon
  // URL starts a block (HTML table rows converted to "cell | cell" lines,
  // or plain "Title url $price code CODE" lines).
  const lineStarts = [];
  let offset = 0;
  for (const line of text.split('\n')) {
    if (extractAmazonUrls(line).length) lineStarts.push(offset);
    offset += line.length + 1;
  }
  return lineStarts.map((start, i) =>
    text.slice(start, lineStarts[i + 1] ?? text.length).trim()
  ).filter(block => block.length > 10);
}

// Some seller feeds put the product name, discount, code, and price on one
// line. Keep the product-name portion only; the other fields are extracted
// independently below.
function cleanProductTitle(title) {
  return String(title || '')
    .replace(/\s*\d{1,2}\s*%\s*off[\s\S]*$/i, '')
    .replace(/\s+(?:(?:promo|discount)\s+)?code\s*[:：]\s*[A-Z0-9]{4,20}\b[\s\S]*$/i, '')
    .replace(/\s+(?:deal|final|sale|original|regular)\s+price\s*[:：][\s\S]*$/i, '')
    .replace(/\s+\$?\d+(?:\.\d{2})?(?:\s*[-–]\s*\$?\d+(?:\.\d{2})?)?\s*\(Reg\.?\s*\$?[\d.\-]+\)[\s\S]*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractStructuredProductData(block, now = new Date()) {
  // Non-breaking spaces are common in seller HTML (Round 7 fixture #3);
  // normalize so label matching sees ordinary spaces.
  block = String(block || '').replace(/\u00a0/g, ' ');
  const lines = block.split(/\r?\n/)
    .map(line => line.trim().replace(/^\|\s*/, '').replace(/\s*\|$/, '').trim())
    .filter(Boolean);
  let titleLine = lines.findIndex(line => /^(?:Product\s*)?(?:[Nn]ame|[Tt]itle)(?:\s*[:：]|\s+\S)/.test(line));
  if (titleLine < 0) titleLine = lines.findIndex(line => /^(?:#\d+|\d{1,3}\s*[.)、])\s+\S/.test(line));
  const isHeaderOnly = /^(?:Code\s+(?:End|Start)\s+Date|(?:Great\s+)?Amazon\s+promo\s+deals|\d{1,2}[./-]\d{1,2}\s+Deals)\b/i.test(lines[0] || '');
  let title = null;
  if (!isHeaderOnly && titleLine < 0) {
    // Title-first seller format: "52% off ANRABESS Midi Dresses".
    titleLine = lines.findIndex(line => /^\d{1,2}\s*%\s*off\b/i.test(line));
  }
  if (!isHeaderOnly && titleLine >= 0) {
    const titleLines = [lines[titleLine]
      .replace(/^(?:Product\s*)?(?:[Nn]ame|[Tt]itle)(?:\s*[:：])?\s*/i, '')
      .replace(/^(?:#\d+|\d{1,3}\s*[.)、])\s+/, '')
      .replace(/^\d{1,2}\s*%\s*off\s*/i, '')];
    for (let i = titleLine + 1; i < lines.length; i++) {
      const line = lines[i];
      if (/^(?:Creator\s+Connection|CC\b|ACC\b|Code\s+(?:Budget|work|Start|End)|Budget\b|Discount\b|OFF\b|%+\s*off\b|\d{1,2}\s*%\s*off\b|tracker\b|footer\b)/i.test(line)
        || /^(?:Original|Regular|Reg\.?|Deal|Final|Sale|Product|Discount|After\s+the\s+discount)\s*Price\s*[:：]|^Price\s+before\s+discount\s*[:：]|^(?:Discount|Promo|Coupon)\s*(?:Code|Ratio)\s*[:：]|^Code\s*[:：]|^Code\s+(?:Start|End|Expiration)\s+(?:Date|Time)\s*[:：]|^(?:Start|End)\s+(?:Date|Day|Time)\s*[:：]|^(?:Was|Now)\s*[:：]|^Link\s*[:：]|^URL\s*[:：]|^ASIN\s*[:：]|^\$?\d+(?:\.\d{2})?\s*\(Reg\.|^\d{1,2}\s*%\s*off\s*=/i.test(line) || /^https?:/i.test(line)) break;
      titleLines.push(line);
    }
    title = titleLines.join(' ').trim() || null;
  }
  if (title) title = title
    .replace(/^#?\d+(?:[.)]\s*|\s+)/, '')
    .replace(/^\d+%\s*off\s*/i, '')
    .replace(/\s*[|:]\s*amazon\b.*/i, '')
    .trim();
  if (title) {
    title = cleanProductTitle(title).slice(0, 200);
  }

  // ── Prices ────────────────────────────────────────────────────────────────
  // A labeled price that is present but malformed/free/zero/foreign stays
  // null; it must not fall through to some other number in the block (a
  // commission or budget amount is not a price). Ranges price at the low
  // end. Labels may be inline (mashed table cell) when distinctive.
  const priceToken = String.raw`(FREE|(?:USD|US\$)?\s*-?\$*\d[\d.,]*\d(?:\s*USD|\$)?|(?:USD|US\$)?\s*-?\$*\d(?:\s*USD|\$)?)`;
  const priceRange = String.raw`${priceToken}(?:\s*(?:[-–—]|\bto\b)\s*${priceToken})?`;
  const foreignToken = String.raw`(?:€|£|¥|₹|₽|CAD|CA\$|AUD|A\$|EUR|GBP|JPY|CHF|CNY|RMB)\s*-?\d[\d.,]*|-?\d[\d.,]*\s*(?:€|£|¥|₹|₽|EUR|GBP|CAD|AUD|JPY|CHF)`;
  const dealLabel = String.raw`(?:(?:Deal|Final|Sale|Product|Discount|Discounted|Coupon|Promo|Your)\s+Price|Price\s+after\s+(?:the\s+)?(?:code|discount|coupon)|After\s+(?:the\s+)?(?:code|discount|coupon)|With\s+(?:code|coupon)|(?<!Original\s|Regular\s|List\s|Reg\.\s)Price(?!\s+before\b)|Now|Only|Just|Get\s+it\s+for)`;
  const originalLabel = String.raw`(?:Original\s*Price|Price\s+before\s+discount|Reg\.?\s*Price|Regular\s*Price|List\s*Price|MSRP|Was)`;
  // Colon is required for bare-number values; a currency-marked value may
  // follow the label directly ("Deal Price $12.99", "Only $12.99").
  const labeled = (label) => block.match(new RegExp(
    String.raw`(?:^|[\n|])\s*${label}\s*[:：]\s*${priceRange}`, 'im'))
    || block.match(new RegExp(
      String.raw`(?:^|[\s|])${label}\s*[:：]?\s+(?=(?:USD|US\$|\$|€|£|¥))${priceRange}`, 'im'))
    || block.match(new RegExp(
      String.raw`(?:^|[\s|\d])${label}\s*[:：]\s*${priceRange}`, 'im'));
  const labeledForeign = (label) => new RegExp(
    String.raw`(?:^|[\s|])${label}\s*[:：]?\s*(?:${foreignToken})`, 'im').test(block);

  let unsupportedCurrency = false;
  let priceNeedsReview = false;
  const dealForeign = labeledForeign(dealLabel);
  const labeledDeal = dealForeign ? null : labeled(dealLabel);
  const regDeal = (labeledDeal || dealForeign) ? null
    : block.match(new RegExp(String.raw`${priceRange}\s*\(Reg\.?\s*${priceRange}`, 'i'));
  let dealPrice = labeledDeal
    ? priceRangeLow(labeledDeal[1], labeledDeal[2])
    : regDeal ? priceRangeLow(regDeal[1], regDeal[2]) : null;
  if (dealForeign) unsupportedCurrency = true;
  if (!dealPrice && labeledDeal && /\d[.,]\d{3,}\b|\d[.,]\d{2}[.,]\d/.test(labeledDeal[1] || '')) {
    // e.g. USD29.995: ambiguous, held for manual review, never rounded.
    priceNeedsReview = true;
  }

  const originalForeign = labeledForeign(originalLabel);
  const labeledOriginal = originalForeign ? null : labeled(originalLabel)
    || block.match(new RegExp(String.raw`\b(?:was|reg\.?|regular(?:ly)?|list|msrp)\s*[:：]?\s*(?=\$)${priceRange}`, 'i'));
  let originalPrice = labeledOriginal
    ? priceRangeLow(labeledOriginal[1], labeledOriginal[2])
    : regDeal ? priceRangeLow(regDeal[3], regDeal[4]) : null;
  if (originalForeign) { unsupportedCurrency = true; originalPrice = null; }

  // ── Discount code ─────────────────────────────────────────────────────────
  const invalidCodes = new Set(['RATIO', 'PRICE', 'DATE', 'END', 'START', 'DEAL',
    'CODE', 'PROMO', 'AMAZON', 'BUDGET', 'WORK', 'REQUIRED', 'NEEDED',
    'CHECKOUT', 'APPLIED', 'BELOW', 'ABOVE', 'EXPIRES', 'VALID']);
  const noCodeRequired = /(?:^|\n)[ \t|]*(?:(?:(?:Promo|Coupon|Discount)[ \t]+)?Code[ \t]*[:：][ \t]*(?:no need code|no code required|no code needed|no code|none|n\/a|not required)|no code (?:required|needed))[ \t]*(?:\r?\n|$)/i.test(block);
  // Hyphenated/underscored codes would be silently truncated by an
  // alphanumeric capture; flag them for review instead of guessing.
  const codeNeedsReview = !noCodeRequired
    && /(?:^|[\s|(])(?:(?:Promo|Coupon|Discount)\s+)?[Cc]ode\s*(?:is\s+)?[:：=\-]?\s*[\[("']?[A-Za-z0-9]{2,}[-_][A-Za-z0-9][A-Za-z0-9\-_]*/.test(block);
  const codePatterns = [
    // Mashed table cell: "50%offCode: LTUPWIC9Deal price:19.89" — stop the
    // code before the next field label instead of swallowing it.
    /code\s*[:：=]\s*([A-Z0-9]{4,20}?)(?=(?:Deal|Final|Sale|Original|Regular)\s*price\s*[:：]|End\s*(?:Day|Date)\s*[:：])/i,
    /(?:^|[\n|])\s*(?:(?:Promo|Coupon|Discount)\s+)?[Cc]ode\s*(?:is\s+)?[:：=\-]?\s*[\[("']?([A-Z0-9]{4,20})[\])"']?\b/im,
    /\b\d{1,2}\s*%\s*off\s*(?:with\s+)?code\s*[:：=\-]?\s*[\[("']?([A-Z0-9]{4,20})[\])"']?\b/i,
    /\b(?:with|use|apply|enter)\s+(?:(?:promo|coupon|discount)\s+)?code\s*(?:is\s+)?[:：=\-]?\s*[\[("']?([A-Z0-9]{4,20})[\])"']?\b/i,
    /(?:^|[\s|(])(?:(?:Promo|Coupon|Discount)\s+)?[Cc]ode\s*(?:is\s+)?[:：=\-]?\s*[\[("']?([A-Z0-9]{4,20})[\])"']?\b/im,
    /\bcode\s*(?:is\s+)?[:：=\-]?\s*[\[("']?([A-Z0-9]{4,20})[\])"']?\b/i,
  ];
  let discountCode = null;
  if (!noCodeRequired && !codeNeedsReview) {
    for (const pattern of codePatterns) {
      for (const match of block.matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'))) {
        const candidate = match[1]?.toUpperCase();
        if (candidate && !invalidCodes.has(candidate)) { discountCode = candidate; break; }
      }
      if (discountCode) break;
    }
  }

  const urls = extractAmazonUrls(block);
  // Prefer the direct product URL when a block includes both a /dp/ link and
  // a promo campaign link; it is the reliable source for its ASIN and image.
  const amazonUrl = urls.find(url => /\/(?:dp|gp\/product)\//i.test(url)) || urls[0] || null;
  const asin = amazonUrl?.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)?.[1]?.toUpperCase()
    || block.match(/\bASIN\s*[:：]\s*([A-Z0-9]{10})\b/i)?.[1]?.toUpperCase()
    || null;

  // ── Expiration ────────────────────────────────────────────────────────────
  const expiryLabel = String.raw`(?:(?:Code|Offer|Campaign)\s+)?(?:Ends?|Expires?|Expiration)(?:\s*(?:Date|Day|Time))?|Valid\s+(?:until|through|thru)|(?:Offer|Campaign)\s+ends?`;
  const expirationMatch = block.match(new RegExp(
    String.raw`(?:^|[\n|])\s*(?:${expiryLabel})(?:\s+on)?\s*[:：\-]?\s*([^\r\n|]+)`, 'im'))
    || block.match(new RegExp(
      String.raw`(?:^|[\s|\d])(?:${expiryLabel})(?:\s+on)?\s*[:：]\s*([^\r\n|]+)`, 'im'));
  let { expirationDate, expirationDateInvalid } = expirationMatch?.[1]
    ? parseExpirationDate(expirationMatch[1], now)
    : { expirationDate: null, expirationDateInvalid: false };
  // An end date before the stated start date is a seller year typo in
  // practice ("Start 2026-12-11, End 2026-1-5" means Jan 2027): roll one
  // year when that lands shortly after the start. Documented Round 7 rule.
  const startMatch = block.match(/(?:^|[\n|])\s*(?:Code\s+)?Start(?:\s*(?:Date|Day|Time))?\s*[:：]\s*([^\r\n|]+)/im);
  if (expirationDate && startMatch?.[1]) {
    const start = parseExpirationDate(startMatch[1], now).expirationDate;
    if (start && Date.parse(expirationDate) <= Date.parse(start)) {
      const rolled = new Date(expirationDate);
      rolled.setUTCFullYear(rolled.getUTCFullYear() + 1);
      if (rolled.getTime() > Date.parse(start)
        && rolled.getTime() - Date.parse(start) < 400 * 24 * 60 * 60 * 1000) {
        expirationDate = rolled.toISOString();
      }
    }
  }
  // An expiry more than a year in the past in a current seller email is
  // ambiguous (e.g. "12-31-24" may be Dec 31 at hour 24, not 2024): flag
  // for manual review instead of treating it as a plain expired offer.
  const reference = now instanceof Date ? now : new Date(now);
  const expirationNeedsReview = Boolean(expirationDate)
    && Date.parse(expirationDate) < reference.getTime() - 366 * 24 * 60 * 60 * 1000;

  // Bare row / one-line product: "Title | url | $10.99 | CODE1234" or
  // "Title url $10.99 code CODE1234" with no field labels at all.
  let isProductBlock = !isHeaderOnly && titleLine >= 0;
  if (!isProductBlock && amazonUrl) {
    const cells = block.split('|').map(cell => cell.trim()).filter(Boolean);
    if (!dealPrice && !unsupportedCurrency) {
      const bare = block.match(/(?:^|[\s|])(\$\s*\d[\d.,]*\d|\$\s*\d)(?![\d.,])/);
      if (bare && !/(?:commission|budget|save|off)\s*[:：]?\s*$/i.test(block.slice(0, bare.index))) {
        dealPrice = normalizeEmailPrice(bare[1]);
      }
    }
    if (!discountCode && !noCodeRequired && !codeNeedsReview && cells.length >= 3) {
      const codeCell = cells.find(cell => /^[A-Z0-9]{4,20}$/i.test(cell)
        && /[A-Za-z]/.test(cell) && /\d/.test(cell) && !invalidCodes.has(cell.toUpperCase()));
      if (codeCell) discountCode = codeCell.toUpperCase();
    }
    if (!title) {
      const beforeUrl = block.split(/https?:\/\/|www\.amazon\.com/i)[0]
        .replace(/\|/g, ' ').replace(/\s+/g, ' ').trim();
      const titleCell = cells.find(cell => !/amazon\.com/i.test(cell)
        && !/^\$?[\d.,]+$/.test(cell) && cell.toUpperCase() !== discountCode
        && !/^(?:buy|link|shop|view)$/i.test(cell));
      title = cleanProductTitle(titleCell && cells.length >= 3 ? titleCell : beforeUrl).slice(0, 200) || null;
    }
    isProductBlock = Boolean(title && (dealPrice || discountCode));
  }

  // Competing product links = distinct ASINs; the same product linked
  // twice in its own card (image + title) is normal.
  const linkedAsins = new Set(urls
    .map(url => url.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)?.[1]?.toUpperCase())
    .filter(Boolean));
  const ambiguousProductLinks = linkedAsins.size > 1;
  // An unreadable expiry or competing product links must not produce a
  // publishable coded offer; the draft is retained flagged for review.
  return {
    title, dealPrice, originalPrice, noCodeRequired,
    discountCode: (ambiguousProductLinks || expirationDateInvalid) ? null : discountCode,
    amazonUrl, asin, expirationDate, expirationDateInvalid,
    expirationNeedsReview, ambiguousProductLinks,
    unsupportedCurrency, priceNeedsReview, codeNeedsReview,
    requireVerifiedTitle: true, isProductBlock,
  };
}

function parseDollar(str) {
  // Strict: malformed amounts are null, never a silently mangled number.
  const normalized = normalizeEmailPrice(str);
  return normalized ? Number(normalized.slice(1)) : null;
}

function buildAffiliateUrl(asin, rawUrl) {
  if (asin) return `https://www.amazon.com/dp/${asin}?tag=${AFFILIATE_TAG}`;
  try {
    const u = new URL(rawUrl);
    u.searchParams.set('tag', AFFILIATE_TAG);
    return u.toString();
  } catch {
    return rawUrl + (rawUrl.includes('?') ? '&' : '?') + `tag=${AFFILIATE_TAG}`;
  }
}

// Amazon's old predictable /images/P/{ASIN}.01.LZZZZZZZ.jpg URL now returns a
// 1x1 placeholder for some products. Recognize only that exact legacy pattern;
// real email images, manually supplied URLs, and other Amazon CDN URLs remain
// valid candidates.
function isLegacyAsinPlaceholderImage(imageUrl) {
  return /^https:\/\/images-na\.ssl-images-amazon\.com\/images\/P\/[A-Z0-9]{10}\.01\.LZZZZZZZ\.jpg(?:\?.*)?$/i.test(imageUrl || '');
}

function canonicalAmazonUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const promoMatch = url.pathname.match(/\/promocode\/([^/?#]+)/i);
    if (promoMatch) return `promo:${promoMatch[1].toUpperCase()}`;

    const asinMatch = url.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
    if (asinMatch) return `asin:${asinMatch[1].toUpperCase()}`;

    return `${url.hostname.toLowerCase()}${url.pathname.replace(/\/$/, '')}`;
  } catch {
    return String(rawUrl || '').split('?')[0].replace(/\/$/, '');
  }
}

function normalizedPriceKey(value) {
  const n = Number(String(value ?? '').replace(/[$,]/g, ''));
  return Number.isFinite(n) && n > 0 ? n.toFixed(2) : null;
}

// Offer identity = product + promo code + deal price (when known). The same
// ASIN+code at a DIFFERENT price is a legitimate updated offer and must not
// be skipped as a duplicate; the same ASIN+code+price is a duplicate across
// emails, retries and backfill. This format is shared with the Apps Script
// intake fingerprint (docs/email-intake-worker.gs) and the queue planner
// (lib/email-queue-plan.mjs offerKey) so all three agree.
export function getDedupKeys({ asin, discountCode, amazonUrl, productUrl, dealPrice, price }) {
  const code = String(discountCode || '').trim().toUpperCase();
  const urlKey = canonicalAmazonUrl(amazonUrl || productUrl || '');
  const priceKey = normalizedPriceKey(dealPrice ?? price);
  const suffix = (code ? `|code:${code}` : '') + (priceKey ? `|price:${priceKey}` : '');
  const keys = new Set();
  if (urlKey) keys.add(`${urlKey}${suffix}`);
  if (asin) keys.add(`asin:${String(asin).toUpperCase()}${suffix}`);
  return keys;
}

function hasAnyDedupKey(keys, existingKeys) {
  return [...keys].some(key => existingKeys.has(key));
}

function toAmazonLargeImageUrl(imageUrl) {
  if (!/^https:\/\/(?:m\.media-amazon\.com|images-na\.ssl-images-amazon\.com)\/images\/I\//i.test(imageUrl || '')) return imageUrl;
  // Email templates frequently provide _SS40_, _SL75_, or padded _SR images.
  // Strip that token and request a large natural-aspect image so the product
  // fills the review thumbnail instead of sitting inside a white square.
  return imageUrl.replace(/(?:\._[^/]+)?\.(?:jpg|jpeg|png|webp)(?:\?[^#]*)?$/i, '._SL1000_.jpg');
}

function decodeAmazonImageUrl(imageUrl) {
  return imageUrl
    ? decodeHtmlAttribute(imageUrl)
        .replace(/\\u0026/gi, '&')
        .replace(/\\u003d/gi, '=')
        .replace(/\\\//g, '/')
    : null;
}

// Amazon exposes the primary product photo through several different variables
// depending on the product/variation template. Promo-code records use this
// exhaustive reader only when their landing-page card did not provide an image.
function firstAmazonProductImage(html) {
  const source = String(html || '');
  const candidates = [];
  const add = value => {
    const decoded = decodeAmazonImageUrl(value);
    if (decoded && /^https:\/\/(?:m\.media-amazon\.com|images-na\.ssl-images-amazon\.com)\/images\//i.test(decoded)) {
      candidates.push(decoded);
    }
  };

  const landingImage = source.match(/<img\b[^>]*\bid=["']landingImage["'][^>]*>/i)?.[0];
  if (landingImage) {
    add(attributeValue(landingImage, 'data-old-hires'));
    const dynamic = attributeValue(landingImage, 'data-a-dynamic-image');
    if (dynamic) {
      try { Object.keys(JSON.parse(dynamic)).forEach(add); } catch { /* Try other variables. */ }
    }
    add(attributeValue(landingImage, 'src'));
  }

  for (const pattern of [
    /["']hiRes["']\s*:\s*["'](https?(?:\\.|[^"'])+)["']/gi,
    /["']large["']\s*:\s*["'](https?(?:\\.|[^"'])+)["']/gi,
    /["']mainUrl["']\s*:\s*["'](https?(?:\\.|[^"'])+)["']/gi,
    /["']thumb["']\s*:\s*["'](https?(?:\\.|[^"'])+)["']/gi,
  ]) {
    let match;
    while ((match = pattern.exec(source)) !== null) add(match[1]);
  }

  // No bare-CDN scan: the first CDN image on a page can belong to a
  // recommendation carousel, i.e. a different product. Only the landing
  // image and the primary product-data keys above are tied to this ASIN.
  return candidates.find(url => !/(?:logo|icon|sprite|badge|banner|pixel|transparent|placeholder)/i.test(url)) || null;
}

export async function fetchPromoAsinImage(asin) {
  if (!/^[A-Z0-9]{10}$/i.test(asin || '')) return null;
  try {
    const response = await fetch(`https://www.amazon.com/dp/${asin}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return null;
    const html = await response.text();
    if (amazonPageAsinMismatch(html, response.url, asin)) {
      console.log(`[Promo image] ASIN page mismatch for ${asin}; refusing image`);
      return null;
    }
    return firstAmazonProductImage(html);
  } catch (error) {
    console.log(`[Promo image] ASIN image lookup failed for ${asin}: ${error.message}`);
    return null;
  }
}

function findFirstAsin(source) {
  const text = String(source || '');
  const patterns = [
    /\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?#&"'\s]|$)/gi,
    /\\?\/(?:dp|gp\\?\/product)\\?\/([A-Z0-9]{10})(?:[/?#&"'\\s]|$)/gi,
    /data-asin\s*=\s*["']([A-Z0-9]{10})["']/gi,
    /["']asin["']\s*[:=]\s*["']([A-Z0-9]{10})["']/gi,
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) return match[1].toUpperCase();
  }

  return null;
}

async function resolvePromoAsin(url) {
  if (!/amazon\.com\/promocode\//i.test(url || '')) return null;

  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' },
      redirect: 'follow',
      signal: AbortSignal.timeout(5000),
    });

    // A promo link can occasionally redirect directly to one product page.
    const redirectedAsin = findFirstAsin(r.url);
    if (redirectedAsin) return redirectedAsin;
    if (!r.ok) return null;

    // Promo pages can list several products. Use the first product ASIN Amazon
    // exposes, so this remains a promo-only fallback and never changes /dp/ URLs.
    return findFirstAsin(await r.text());
  } catch {
    return null;
  }
}

async function resolveAsin(url) {
  const direct = url.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)?.[1];
  if (direct) return direct;
  try {
    const r = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(4000) });
    const redirectedAsin = (r.url || url).match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)?.[1] || null;
    if (redirectedAsin) return redirectedAsin;
  } catch { /* Try the promo-page-only fallback below. */ }

  return resolvePromoAsin(url);
}

function decodeHtmlAttribute(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function attributeValue(tag, name) {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i'));
  return match ? decodeHtmlAttribute(match[2]) : null;
}

function isPromoProductImage(url, imageTag) {
  if (!/^https:\/\/(?:m\.media-amazon\.com|images-na\.ssl-images-amazon\.com)\/images\//i.test(url || '')) return false;
  if (/(?:logo|icon|sprite|badge|banner|pixel|transparent|placeholder)/i.test(url)) return false;
  const width = Number(attributeValue(imageTag, 'width'));
  const height = Number(attributeValue(imageTag, 'height'));
  return !(width && height && width < 80 && height < 80);
}

function imageFromPromoCard(cardHtml) {
  const images = cardHtml.match(/<img\b[^>]*>/gi) || [];
  for (const imageTag of images) {
    const dynamic = attributeValue(imageTag, 'data-a-dynamic-image');
    if (dynamic) {
      try {
        const url = Object.keys(JSON.parse(dynamic))[0];
        if (isPromoProductImage(url, imageTag)) return url;
      } catch { /* Continue with the remaining image attributes. */ }
    }

    const dataSrc = attributeValue(imageTag, 'data-src');
    if (isPromoProductImage(dataSrc, imageTag)) return dataSrc;

    const srcset = attributeValue(imageTag, 'srcset');
    for (const source of (srcset || '').split(',')) {
      const url = source.trim().split(/\s+/)[0];
      if (isPromoProductImage(url, imageTag)) return url;
    }

    const src = attributeValue(imageTag, 'src');
    if (isPromoProductImage(src, imageTag)) return src;
  }
  return null;
}

function normalizedTitleTokens(value) {
  return new Set(String(value || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []);
}

function titleMatchScore(targetTitle, cardTitle) {
  const target = normalizedTitleTokens(targetTitle);
  const candidate = normalizedTitleTokens(cardTitle);
  if (!target.size || !candidate.size) return 0;
  let matches = 0;
  for (const token of target) if (candidate.has(token)) matches++;
  // Email titles often add discount text, shipping claims, or emoji around
  // the product name. Score against the shorter side so those additions do
  // not incorrectly turn a clearly matching product into a pending review.
  return matches / Math.min(target.size, candidate.size);
}

// Promo landing pages are not product pages. This reads only their product-card
// anchors and images; ordinary /dp/ image handling remains unchanged.
// Pick a promo card only when it is tied to the emailed product: a clear
// title match, or the promo page's single card. Otherwise the image would
// be borrowed from a neighbouring product, so return null for review.
export function selectPromoCard(cards, parsedTitle) {
  if (!cards?.length) return null;
  if (!parsedTitle) return cards.length === 1 ? cards[0] : null;
  const best = cards.reduce((current, card) =>
    titleMatchScore(parsedTitle, card.title) > titleMatchScore(parsedTitle, current.title) ? card : current
  );
  return titleMatchScore(parsedTitle, best.title) >= 0.5 ? best : null;
}

export async function fetchPromoProductImage(promoUrl, parsedTitle) {
  try {
    const promoPath = new URL(promoUrl).pathname;
    console.log(`[Promo image] Starting lookup for ${promoPath}`);
    const response = await fetch(promoUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    });
    console.log(`[Promo image] Response status=${response.status} finalPath=${new URL(response.url).pathname}`);
    if (!response.ok || /\/errors\/404\.html/i.test(response.url)) {
      console.log('[Promo image] No usable promo page response');
      return null;
    }

    const html = await response.text();
    console.log(`[Promo image] Page length=${html.length} imageLink anchors=${(html.match(/\bimageLink\b/gi) || []).length}`);
    const cards = [];
    const anchorPattern = /<a\b([^>]*\bclass=["'][^"']*\bimageLink\b[^"']*["'][^>]*)>([\s\S]{0,2500}?)<\/a>/gi;
    let match;
    while ((match = anchorPattern.exec(html)) !== null) {
      const href = attributeValue(match[1], 'href');
      const asin = href?.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)?.[1] || null;
      const image = imageFromPromoCard(match[2]);
      if (!asin) continue;

      const rest = html.slice(match.index + match[0].length, match.index + match[0].length + 8000);
      const nextCard = rest.search(/\bimageLink\b/i);
      const afterCard = nextCard >= 0 ? rest.slice(0, nextCard) : rest;
      const title = decodeHtmlAttribute(afterCard.match(/class=["'][^"']*\btitleLink\b[^"']*["'][^>]*>[\s\S]{0,800}?class=["'][^"']*\ba-truncate-full\b[^"']*["'][^>]*>([^<]+)/i)?.[1] || '');
      cards.push({ asin, image, title });
    }
    if (!cards.length) {
      console.log('[Promo image] No valid product cards found');
      return null;
    }

    const best = selectPromoCard(cards, parsedTitle);
    if (!best) {
      console.log('[Promo image] No promo card confidently matches the emailed title');
      return null;
    }
    best.image = best.image || await fetchPromoAsinImage(best.asin);
    if (!best.image) {
      console.log(`[Promo image] Product ${best.asin} found but none of its image variables were usable`);
      return null;
    }
    console.log(`[Promo image] ${cards.length} cards; matched "${best.title || '[first card]'}" → ${best.asin}; image=${best.image}`);
    return best;
  } catch (error) {
    console.log(`[Promo image] lookup failed: ${error.message}`);
    return null;
  }
}

// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
// PER-PRODUCT CONTEXT WINDOW (+-600 chars around each URL)
// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ

function getProductContext(rawHtml, plainText, url, asin) {
  const terms = [url, ...(asin ? [asin] : [])];
  const urlPat = /https?:\/\/(?:www\.)?(?:amazon\.com|amzn\.to|amzn\.com|a\.co)[^\s"'<>)]+/gi;

  for (const source of [plainText || '', rawHtml || '']) {
    if (!source) continue;
    const urlBoundaries = [];
    let match;
    while ((match = urlPat.exec(source)) !== null) urlBoundaries.push({ pos: match.index, end: match.index + match[0].length });
    urlPat.lastIndex = 0;

    for (const term of terms) {
      const idx = source.indexOf(term);
      if (idx >= 0) {
        const prev = urlBoundaries.filter(item => item.end <= idx).slice(-1)[0];
        const next = urlBoundaries.find(item => item.pos > idx);
        const start = prev ? prev.end : Math.max(0, idx - 3000);
        const end = next ? next.pos : Math.min(source.length, idx + term.length + 3000);
        const context = source.slice(start, end);
        return source === rawHtml ? htmlToTextWithLines(context) : context;
      }
    }
  }

  // Fallback: stripped HTML or plain text
  const stripped = htmlToTextWithLines(rawHtml);
  const W = 600;
  for (const src of [stripped, plainText || '']) {
    for (const term of terms) {
      const idx = src.indexOf(term);
      if (idx >= 0) return src.slice(Math.max(0, idx - W), idx + term.length + W);
    }
  }
  return '';
}

// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
// FIELD EXTRACTORS
// Each receives only THIS product's context window.
// If a field is not found, return null.
// Never read from the full email or another product's context.
// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ

function extractTitle(context, url) {
  const urlPos = url ? context.indexOf(url) : -1;
  const region = urlPos > 0 ? context.slice(0, urlPos) : context;
  const lines = region
    .split(/[\n\r]+/)
    .map(l => l.replace(/[*_#>]+/g, ' ').trim())
    .filter(l =>
      l.length >= 15 && l.length <= 200 &&
      /[a-zA-Z]{4}/.test(l) &&
      !/^\$/.test(l) &&
      !/^https?:/.test(l) &&
      !/^\d+(\.\d+)?$/.test(l) &&
      !/^\d[\d.\-]*\s*\(Reg/i.test(l) &&
      !/^[\d.\-\s]+$/.test(l.replace(/Reg\.\d[\d.\-]*/gi,'').replace(/[()]/g,'').trim())
    );
  const title = cleanProductTitle(lines[lines.length - 1] || '');
  return title || null;
}

function extractPrice(context) {
  const patterns = [
    /\b(\d{1,4}\.\d{2})(?:\s*[-]\s*\d+\.\d{2})?\s*\(Reg\./i,
    /(?:deal|sale|now|only|get\s+it\s+for)[:\s]+\$\s*([\d,]+\.?\d*)/i,
    /price[:\s]+\$\s*([\d,]+\.?\d*)/i,
    /(?:^|\s)\$\s*([\d,]+\.\d{2})(?!\s*(?:off|discount|save|was|original|reg|before))/m,
  ];
  for (const p of patterns) {
    const m = context.match(p);
    if (m?.[1]) {
      const val = parseDollar(m[1]);
      if (val && val > 0.5 && val < 10000) return `$${val.toFixed(2)}`;
    }
  }
  return null;
}

function extractOriginalPrice(context) {
  const patterns = [
    /\(Reg\.\s*(\d+\.?\d*)(?:\s*[-]\s*\d+\.?\d*)?\)/i,
    /(?:was|original|reg(?:ular)?|list|retail|msrp|normally|before)[:\s]*\$\s*([\d,]+\.?\d*)/i,
    /\$\s*([\d,]+\.\d{2})\s*(?:->|before)/i,
  ];
  for (const p of patterns) {
    const m = context.match(p);
    if (m?.[1]) {
      const val = parseDollar(m[1]);
      if (val && val > 0.5 && val < 10000) return `$${val.toFixed(2)}`;
    }
  }
  return null;
}

function extractPromoCode(context) {
  // STRICT: only this product's context window â never the full email.
  const STOP = new Set([
    'GET', 'USE', 'THE', 'FOR', 'AND', 'WITH', 'OFF', 'CODE', 'PROMO',
    'DISCOUNT', 'COUPON', 'DEAL', 'SALE', 'SAVE', 'CLIP', 'CHECK', 'VIEW',
    'MORE', 'SHOP', 'FREE', 'FAST', 'BEST', 'CLICK', 'HERE', 'LINK',
    'ITEM', 'OFFER', 'PRICE', 'AMAZON', 'CHECKOUT',
  ]);
  const patterns = [
    /(?:code|coupon|promo|discount|voucher)[:\s=]+\[?([A-Z0-9]{4,20})\]?/i,
    /apply\s+(?:code\s+)?["']?([A-Z0-9]{5,20})["']?\s+at/i,
    /use\s+(?:code\s+)?["']?([A-Z0-9]{5,20})["']?(?:\s|$)/i,
    /enter\s+(?:code\s+)?["']?([A-Z0-9]{5,20})["']/i,
  ];
  for (const p of patterns) {
    const m = context.match(p);
    if (m?.[1] && !STOP.has(m[1].toUpperCase())) return m[1].toUpperCase();
  }
  return null;
}

function extractExpirationDate(context, now = new Date()) {
  const patterns = [
    /(?:expires?|valid\s+(?:through|until|thru)|ends?|offer\s+ends?)\s*:?\s*([A-Za-z]+\s+\d{1,2}(?:,?\s*\d{4})?|\d{1,2}[\/-]\d{1,2}(?:[\/-]\d{2,4})?)/i,
    /\b((?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:,?\s*\d{4})?)\b/i,
    /\b(\d{1,2}\/\d{1,2}\/\d{2,4})\b/,
  ];
  for (const p of patterns) {
    const m = context.match(p);
    if (m?.[1]) {
      const { expirationDate, expirationDateInvalid } = parseExpirationDate(m[1], now);
      if (!expirationDateInvalid) return expirationDate;
    }
  }
  return null;
}

function usableCardImage(value) {
  const clean = decodeEmailImage(value || '').trim();
  // Embedded cid:/data: images cannot be published as a URL; tracking pixels
  // and sprites are not product photos. Leave those empty so canonical
  // product-page enrichment can supply a real image instead.
  if (!/^https?:\/\//i.test(clean)) return null;
  if (/thumbnail|sprite|pixel|tracking|transparent|spacer|1x1/i.test(clean)) return null;
  return clean;
}

function imageFromImgTag(tag) {
  for (const name of ['src', 'data-src', 'data-original', 'data-lazy-src']) {
    const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'i'));
    const usable = match && usableCardImage(match[1]);
    if (usable) return usable;
  }
  const srcset = tag.match(/\bsrcset\s*=\s*["']([^"']+)["']/i)?.[1] || '';
  for (const item of srcset.split(',')) {
    const usable = usableCardImage(item.trim().split(/\s+/)[0]);
    if (usable) return usable;
  }
  return null;
}

// Map ASIN -> image only when the image is inside that product's own anchor
// (typical seller card: <a href=".../dp/ASIN"><img ...></a>) or explicitly
// tagged with the ASIN. This associates CDN/embedded-hosted card images with
// the correct product without ever borrowing a neighbouring card's image.
export function extractCardImages(html) {
  const source = decodeEmailImage(html || '');
  const map = new Map();
  const anchorRe = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of source.matchAll(anchorRe)) {
    const asin = match[1].match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)?.[1]?.toUpperCase();
    if (!asin || map.has(asin)) continue;
    for (const tag of match[2].match(/<img\b[^>]*>/gi) || []) {
      const image = imageFromImgTag(tag);
      if (image) { map.set(asin, image); break; }
    }
  }
  for (const tag of source.match(/<img\b[^>]*>/gi) || []) {
    const asin = tag.match(/data-asin\s*=\s*["']([A-Z0-9]{10})["']/i)?.[1]?.toUpperCase();
    if (!asin || map.has(asin)) continue;
    const image = imageFromImgTag(tag);
    if (image) map.set(asin, image);
  }
  return map;
}

function extractImageForProduct(rawHtml, cdnImages, asin, url, cardImages) {
  if (asin && cardImages?.has(String(asin).toUpperCase())) {
    return cardImages.get(String(asin).toUpperCase());
  }
  if (!cdnImages.length) return null;
  // ASIN match in the CDN URL (most reliable loose match)
  if (asin) {
    const match = cdnImages.find(img => img.includes(asin));
    if (match) return match;
  }
  // A nearby email image can belong to a different product card. Without an
  // ASIN/card match, leave the image empty for canonical enrichment.
  return null;
}

// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
// AMAZON META FETCH (fallback for missing title / image / price)
// Only called after extraction if those fields are still null.
// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ

// True when a fetched Amazon page demonstrably is NOT the requested ASIN:
// the redirect landed on another product (or a non-product page), or the
// page's canonical/og:url/ASIN field names a different ASIN. Absent
// evidence (e.g. a mocked response with no final URL) is not a mismatch;
// the request itself was for /dp/<asin>.
export function amazonPageAsinMismatch(html, finalUrl, asin) {
  if (!asin) return false;
  const wanted = String(asin).toUpperCase();
  const asinIn = (value) => String(value || '').match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)?.[1]?.toUpperCase() || null;
  if (finalUrl) {
    const landed = asinIn(finalUrl);
    if (landed !== wanted) return true;
  }
  const source = String(html || '');
  const canonical = source.match(/<link\b[^>]*\brel=["']canonical["'][^>]*>/i)?.[0];
  const ogUrl = source.match(/<meta\b[^>]*\bproperty=["']og:url["'][^>]*>/i)?.[0];
  const asinInput = source.match(/<input\b[^>]*\bid=["']ASIN["'][^>]*>/i)?.[0];
  const declared = [
    canonical && asinIn(attributeValue(canonical, 'href')),
    ogUrl && asinIn(attributeValue(ogUrl, 'content')),
    asinInput && (attributeValue(asinInput, 'value') || '').toUpperCase(),
  ].filter(Boolean);
  return declared.some(value => value !== wanted);
}

// Parse a product page only as the requested ASIN's page. On mismatch every
// field is withheld, so another product's title/image/price can never be
// adopted; the draft then stays in review with its emailed fields.
export function parseAmazonProductMeta(html, { asin = null, finalUrl = null } = {}) {
  if (amazonPageAsinMismatch(html, finalUrl, asin)) {
    return { title: null, image: null, price: null, originalPrice: null, verified: false, asinMismatch: true };
  }
  const source = String(html || '');
  const title = source.match(/<span[^>]*id="productTitle"[^>]*>\s*([^<]+?)\s*<\/span>/i)?.[1]?.trim() || null;
  const image = firstAmazonProductImage(source);
  const pw = source.match(/class="a-price-whole"[^>]*>([\d,]+)<\/span>/)?.[1];
  const pf = source.match(/class="a-price-fraction"[^>]*>(\d+)<\/span>/)?.[1];
  const price = pw ? parseDollar(`${pw}.${pf || '00'}`) : null;
  const origM = source.match(/class="a-text-price"[^>]*><span[^>]*>\$\s*([\d,.]+)<\/span>/);
  const originalPrice = origM ? parseDollar(origM[1]) : null;
  return {
    title,
    image,
    price: price ? `$${price.toFixed(2)}` : null,
    originalPrice: originalPrice ? `$${originalPrice.toFixed(2)}` : null,
    verified: Boolean(asin),
    asinMismatch: false,
  };
}

export async function fetchAmazonMeta(url, asin = null) {
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' },
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return {};
    const meta = parseAmazonProductMeta(await r.text(), { asin, finalUrl: r.url || null });
    if (meta.asinMismatch) console.log(`[Amazon meta] Page mismatch for ${asin}; refusing title/image/price`);
    return meta;
  } catch { return {}; }
}

// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
// PHASE 1 â Extract all product drafts (no DB writes)
// Each draft contains only what was found in that product's context.
// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ

export async function extractAllProducts(rawHtml, plainText, emailText, { now = new Date() } = {}) {
  const imageSource = [rawHtml, emailText, plainText].filter(Boolean).join('\n');
  const cdnImages = extractCdnImages(imageSource);
  const cardImages = extractCardImages(imageSource);
  const combined = rawHtml + '\n' + (plainText || '') + '\n' + (emailText || '');
  // Normalize explicit bold field labels before splitting, so neighboring offers stay separate.
  const structuredText = (plainText || emailText || htmlToTextWithLines(rawHtml))
    .replace(/\u00a0/g, ' ')
    .replace(/\[image:[^\]]*\]/gi, '')
    .replace(/^([ \t]*)\*\*((?:(?:Product\s*)?(?:Name|Title)|(?:After\s+the\s+discount|Original|Regular|Deal|Final|Sale|Discount|Product)\s*Price|(?:Promo|Coupon|Discount)\s+Code|Code)\s*[:：])\*\*/gim, '$1$2');
  const blocks = splitProductBlocks(structuredText);
  // A single end date in the email header (before the first product) is a
  // campaign-wide expiry: products without their own date inherit it, a
  // product's own date always wins. Forwarded-message wrapper headers carry
  // no expiry label, so they never contribute one.
  let headerExpiration = null;
  if (blocks.length) {
    const firstBlockAt = structuredText.indexOf(blocks[0].slice(0, 40));
    const header = firstBlockAt > 0 ? structuredText.slice(0, firstBlockAt) : '';
    const headerMatch = header.match(/(?:^|\n)\s*(?:(?:Code|Offer|Campaign)\s+)?(?:End|Expires?|Expiration)(?:\s*(?:Date|Day|Time))?\s*[:：]\s*([^\r\n]+)/im);
    if (headerMatch?.[1]) {
      const parsed = parseExpirationDate(headerMatch[1], now);
      if (!parsed.expirationDateInvalid) headerExpiration = parsed.expirationDate;
    }
  }
  const blockedAdultUrls = new Set();
  const drafts = [];
  const seenKeys = new Set();
  // Coded offers use product+code keys for cross-email deduplication. The
  // URL-only fallback has no code, so those keys cannot identify the same
  // product within this message. Track product identity separately here.
  const structuredProducts = new Set();
  let structuredCount = 0;

  if (blocks.length > 0) {
    for (const block of blocks) {
      if (isAdultProduct(block)) {
        console.warn('[Adult filter] Blocked explicit adult product block');
        for (const url of extractAmazonUrls(block)) blockedAdultUrls.add(canonicalAmazonUrl(url));
        continue;
      }
      const fields = extractStructuredProductData(block, now);
      if (!fields.isProductBlock || !fields.amazonUrl) continue;
      const asin = fields.asin || await resolveAsin(fields.amazonUrl);
      const dedupKeys = getDedupKeys({ ...fields, asin });
      if (hasAnyDedupKey(dedupKeys, seenKeys)) continue;
      for (const key of dedupKeys) seenKeys.add(key);
      structuredProducts.add(asin ? `asin:${asin.toUpperCase()}` : canonicalAmazonUrl(fields.amazonUrl));
      drafts.push({
        amazonUrl:      fields.amazonUrl,
        asin:           asin || null,
        productName:    fields.title || null,
        dealPrice:      fields.dealPrice || null,
        originalPrice:  fields.originalPrice || null,
        discountCode:   fields.discountCode || null,
        noCodeRequired: fields.noCodeRequired === true,
        expirationDate: fields.expirationDate
          || (!fields.expirationDateInvalid ? headerExpiration : null),
        expirationDateInvalid: fields.expirationDateInvalid || false,
        expirationNeedsReview: fields.expirationNeedsReview || false,
        ambiguousProductLinks: fields.ambiguousProductLinks || false,
        unsupportedCurrency: fields.unsupportedCurrency || false,
        priceNeedsReview: fields.priceNeedsReview || false,
        codeNeedsReview: fields.codeNeedsReview || false,
        requireVerifiedTitle: fields.requireVerifiedTitle,
        imageUrl:       extractImageForProduct(imageSource, cdnImages, asin, fields.amazonUrl, cardImages) || null,
      });
    }
    structuredCount = drafts.length;
    if (structuredCount > 0) {
      console.log(`[Phase 1] Structured blocks: ${blocks.length}, products: ${structuredCount}, CDN images: ${cdnImages.length}`);
    }
  }

  const allUrls = extractAmazonUrls(combined).filter(url => !blockedAdultUrls.has(canonicalAmazonUrl(url)));
  const urlsToProcess = allUrls;
  console.log(`[Phase 1] Fallback URLs found: ${allUrls.length}, processing unmatched URLs, CDN images: ${cdnImages.length}`);
  for (let i = 0; i < urlsToProcess.length; i++) {
    const url = urlsToProcess[i];
    const asin = await resolveAsin(url);
    if (structuredProducts.has(asin ? `asin:${asin.toUpperCase()}` : canonicalAmazonUrl(url))) continue;
    const dedupKeys = getDedupKeys({ asin, amazonUrl: url });
    if (hasAnyDedupKey(dedupKeys, seenKeys)) continue;
    for (const key of dedupKeys) seenKeys.add(key);

    const draft = {
      amazonUrl:      url,
      asin:           asin || null,
      productName:    null,
      dealPrice:      null,
      originalPrice:  null,
      discountCode:   null,
      expirationDate: null,
      imageUrl:       extractImageForProduct(imageSource, cdnImages, asin, url, cardImages) || null,
      requireVerifiedTitle: true,
    };

    console.log(`[Phase 1] Product ${i + 1}/${urlsToProcess.length}:`, JSON.stringify({
      url:            url.slice(0, 60),
      asin:           draft.asin,
      productName:    draft.productName,
      dealPrice:      draft.dealPrice,
      originalPrice:  draft.originalPrice,
      discountCode:   draft.discountCode,
      expirationDate: draft.expirationDate,
      imageUrl:       draft.imageUrl ? '[found]' : null,
      contextLen:     0,
    }));

    drafts.push(draft);
  }

  console.log(`[Phase 1] Complete extraction: ${drafts.length} products (${structuredCount} structured + ${Math.max(0, drafts.length - structuredCount)} additional URLs)`);
  return { drafts, urlsFound: allUrls.length };
}

// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
// PHASE 2 â Validate each draft independently
// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ

export function validateDraft(draft, i, now = Date.now()) {
  const issues = [];
  if (!draft.amazonUrl) issues.push('no Amazon URL');
  if (!draft.asin && !/\/dp\/|\/gp\/product\/|\/promocode\//i.test(draft.amazonUrl || '')) {
  issues.push('could not resolve ASIN and URL is not a direct product link');
}
  // A URL alone cannot reconstruct an emailed promotion. Amazon's page price
  // is often different from the coupon price, and it cannot supply the code.
  if (!parseDollar(draft.dealPrice)) issues.push('no deal price in email');
  if (!draft.noCodeRequired && !isValidPromoCode(draft.discountCode)) issues.push('no valid promo code in email');
  // Round 7 review flags: ambiguous data is held with a specific reason,
  // never auto-approved and never silently corrected.
  if (draft.unsupportedCurrency) issues.push('unsupported currency in email price');
  if (draft.priceNeedsReview) issues.push('malformed deal price needs manual review');
  if (draft.codeNeedsReview) issues.push('promo code needs manual review');
  if (draft.expirationNeedsReview) issues.push('expiration date needs manual review');
  const dealNum = parseDollar(draft.dealPrice);
  const originalNum = parseDollar(draft.originalPrice);
  if (dealNum && originalNum && dealNum >= originalNum) {
    issues.push('deal price is not below original price');
  }
  // Unreadable expiration dates are flagged for review, never publishable.
  if (draft.expirationDateInvalid) issues.push('invalid deal expiration date');
  if (draft.ambiguousProductLinks) issues.push('multiple product links in one offer block');
  if (draft.expirationDate && new Date(draft.expirationDate).getTime() <= new Date(now).getTime()) {
    issues.push('deal has expired');
  }
  if (issues.length === 0) {
    if (!draft.productName)   console.log(`[Phase 2] Product ${i + 1}: no title in context â will try Amazon page`);
    if (!draft.dealPrice)     console.log(`[Phase 2] Product ${i + 1}: no price in context â will try Amazon page`);
    if (!draft.imageUrl)      console.log(`[Phase 2] Product ${i + 1}: no image in email â will try Amazon page`);
  }
  return { valid: issues.length === 0, issues };
}

// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
// PHASE 3 â Save each validated draft (with Amazon enrichment)
// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ

async function saveDraft(draft, store, indexArr, ids, deals, existingKeys) {
  const dedupKeys = getDedupKeys(draft);
  if (hasAnyDedupKey(dedupKeys, existingKeys)) {
    console.log(`[Phase 3] Duplicate skipped: ${[...dedupKeys].join(', ')}`);
    return null;
  }
  const stableId = `sub_email_${createHash('sha256').update([...dedupKeys].sort().join('|')).digest('hex')}`;
  const priorRecord = await store.get(stableId, { type: 'json' }).catch(() => null);
  if (priorRecord) {
    if (!indexArr.includes(stableId)) indexArr.unshift(stableId);
    for (const key of dedupKeys) existingKeys.add(key);
    ids.push(stableId);
    deals.push({ id: stableId, title: priorRecord.productTitle, price: priorRecord.price, url: priorRecord.productUrl, imageUrl: priorRecord.image, discountCode: priorRecord.discountCode });
    return priorRecord;
  }
  const isPromoUrl = /amazon\.com\/promocode\//i.test(draft.amazonUrl || '');
  let { productName: title, dealPrice, originalPrice, imageUrl } = draft;
  let imageVerified = false;

  if (isAdultProduct(title)) {
    console.warn(`[Adult filter] Blocked product before enrichment: "${title}"`);
    return null;
  }

  // Some older email markup contains the same obsolete ASIN-derived URL that
  // used to be generated below. Treat it as missing before enrichment so it
  // cannot win over a real product-page image.
  if (isLegacyAsinPlaceholderImage(imageUrl)) imageUrl = null;

  if (isPromoUrl) {
    const promoProduct = await fetchPromoProductImage(draft.amazonUrl, title);
    if (promoProduct) {
      imageUrl = promoProduct.image;
      imageVerified = Boolean(promoProduct.image);
      draft.asin = draft.asin || promoProduct.asin;
    }
    // If the promo page exposed an ASIN but not a card image, fetch the first
    // usable primary/variation image from that ASIN's product page.
    if (!imageUrl && draft.asin) {
      imageUrl = await fetchPromoAsinImage(draft.asin);
      imageVerified = Boolean(imageUrl);
    }
  }

  const affiliateUrl = buildAffiliateUrl(draft.asin, draft.amazonUrl);

  // Always read the canonical product title. It is the independent signal
  // used to confirm that an email title and its selected image belong to the
  // same Amazon product before automatic approval.
  const meta = await fetchAmazonMeta(affiliateUrl, draft.asin || null);
  title         = title         || meta.title         || null;
  // Prefer Amazon's canonical product-page image when available. Unlike a
  // proximity match in an email containing many products, this image is tied
  // to the same page and ASIN as meta.title.
  // Adopt page fields only when the page was verified as this ASIN's;
  // without an ASIN the fetched page may be a different product entirely.
  if (meta.image && meta.verified) {
    imageUrl = meta.image;
    imageVerified = true;
  }
  if (meta.verified) {
    dealPrice     = dealPrice     || meta.price         || null;
    originalPrice = originalPrice || meta.originalPrice || null;
  }

  if (isAdultProduct(title) || isAdultProduct(meta.title)) {
    console.warn(`[Adult filter] Blocked product after enrichment: "${title || meta.title}"`);
    return null;
  }

  if (isLegacyAsinPlaceholderImage(imageUrl)) imageUrl = null;
  // If the regular metadata request was blocked or omitted og:image, make one
  // final focused attempt using the existing exhaustive product-image reader.
  // Do not manufacture the obsolete /images/P/ fallback: a missing image is
  // safer than storing Amazon's 1x1 placeholder as a deal photo.
  if (!imageUrl && draft.asin) {
    imageUrl = await fetchPromoAsinImage(draft.asin);
    imageVerified = Boolean(imageUrl);
  }
  // Normalize Amazon email thumbnails for every email deal. This does not
  // affect manually uploaded images or any non-Amazon URL.
  imageUrl = toAmazonLargeImageUrl(imageUrl);

  const reviewIssues = [];
  if (draft.expirationDateInvalid) reviewIssues.push('invalid deal expiration date');
  if (draft.unsupportedCurrency) reviewIssues.push('unsupported currency in email price');
  if (draft.priceNeedsReview) reviewIssues.push('malformed deal price needs manual review');
  if (draft.codeNeedsReview) reviewIssues.push('promo code needs manual review');
  if (draft.expirationNeedsReview) reviewIssues.push('expiration date needs manual review');
  const draftDealNum = parseDollar(draft.dealPrice);
  const draftOriginalNum = parseDollar(draft.originalPrice);
  if (draftDealNum && draftOriginalNum && draftDealNum >= draftOriginalNum) {
    reviewIssues.push('deal price is not below original price');
  }
  if (!title) reviewIssues.push('missing title');
  if (!imageUrl) reviewIssues.push('missing image');
  else if (!imageVerified || !meta.image) reviewIssues.push('canonical product image not verified');
  // A direct Amazon product URL/ASIN ties the extracted email image to the
  // deal even when Amazon blocks a follow-up verification fetch.
  if (!draft.noCodeRequired && !isValidPromoCode(draft.discountCode)) reviewIssues.push('missing or invalid promo code');

  // Amazon's title is tied to the same ASIN page from which the primary image
  // is verified. A meaningful token overlap prevents a nearby email image from
  // being auto-approved for the wrong product. If Amazon blocks verification,
  // the deal stays available in Pending for manual approval instead of being
  // discarded.
  const titleMatch = meta.title && title
    ? titleMatchScore(title, meta.title)
    : 0;
  if (!draft.asin || !title || !meta.title || titleMatch < 0.5) {
    reviewIssues.push('title/product match could not be verified');
  }

  const autoApproved = reviewIssues.length === 0;

  const priceNum        = parseDollar(dealPrice);
  const origNum         = parseDollar(originalPrice);
  const discountPercent = (priceNum && origNum && origNum > priceNum)
    ? Math.round((1 - priceNum / origNum) * 100) : null;

  const expiresOn = draft.expirationDateInvalid ? null : draft.expirationDate || (() => {
    const d = new Date(); d.setDate(d.getDate() + 30); return d.toISOString();
  })();

  const id = stableId;
  const record = {
    id,
    productTitle:   title || '',
    productUrl:     affiliateUrl,
    asin:           draft.asin || null,
    price:          dealPrice || '',
    originalPrice:  originalPrice || null,
    discountPercent,
    discountCode:   draft.discountCode || null,
    image:          imageUrl || null,
    expiresOn,
    status:         autoApproved ? 'approved' : 'pending',
    reviewReason:   autoApproved ? null : reviewIssues.join('; '),
    autoApproved,
    titleMatchScore: Number(titleMatch.toFixed(2)),
    source:         'email',
    createdAt:      new Date().toISOString(),
    submittedAt:    new Date().toISOString(),
    reviewedAt:     autoApproved ? new Date().toISOString() : null,
  };

  await store.set(id, JSON.stringify(record));
  indexArr.unshift(id);
  for (const key of dedupKeys) existingKeys.add(key);
  ids.push(id);
  deals.push({ id, title: record.productTitle, price: record.price, url: affiliateUrl, imageUrl: record.image, discountCode: record.discountCode });

  console.log(`[Phase 3] Saved ${id} as ${record.status}: "${record.productTitle}" ${record.price} code=${record.discountCode}`);
  return record;
}

async function loadExistingDedupKeys(store, indexArr) {
  const keys = new Set();
  const batchSize = 250;

  for (let i = 0; i < indexArr.length; i += batchSize) {
    const batch = indexArr.slice(i, i + batchSize);
    const records = await Promise.all(batch.map(async (id) => {
      try { return await store.get(id, { type: 'json' }); }
      catch { return null; }
    }));
    for (const record of records) {
      if (record?.productUrl || record?.asin) {
        for (const key of getDedupKeys(record)) keys.add(key);
      }
    }
  }

  return keys;
}

// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
// MAIN HANDLER
// âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ

function emailJobSummary(job) {
  const states=job.queue.items.reduce((counts,item)=>{counts[item.state]=(counts[item.state]||0)+1;return counts;},{});
  const summary={
    extracted:job.extracted,
    saved:(states.approved||0)+(states['pending-review']||0),
    approved:states.approved||0,
    pending:states['pending-review']||0,
    duplicates:job.queue.duplicates+(states.duplicate||0),
    rejected:job.rejected+(states.rejected||0),
    blocked:states.blocked||0,
    failed:states.failed||0,
  };
  const balanced=summary.extracted===summary.saved+summary.duplicates+summary.rejected+summary.blocked+summary.failed;
  return {summary,balanced,terminal:complete(job.queue)};
}


// ---- Concurrency: CAS job lock + CAS submissions-index merge -------------
// Round 3 (verified 2026-12-23): @netlify/blobs v10+ supports atomic
// conditional writes — set(key, data, { onlyIfNew: true }) and
// set(key, data, { onlyIfMatch: etag }) return { modified, etag } and do
// not write when the condition fails (v8, previously installed, had no
// such API; v11 requires Node >=22.12, so the site pins ^10.7.13, Node
// >=16). Both the per-job lock and the submissions index now use these
// compare-and-swap writes with bounded retry, so two concurrent writers
// can no longer silently overwrite each other: the loser of a race gets
// modified:false, re-reads, re-merges, and retries.
// Round 5 migrated every other index writer (admin, cleanup, clear-*,
// fetchers, queue) to the same CAS helper; Round 6 removed the helper's
// non-atomic fallback and made clear-all snapshot-scoped, so no writer
// blind-overwrites the index and concurrent adds cannot be erased.
const EMAIL_JOB_LEASE_MS = 12 * 60 * 1000;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Read a JSON value together with its etag for a later CAS write. Falls
// back to a plain get (etag null) on stores/mocks without getWithMetadata.
async function getJsonWithEtag(store, key) {
  if (typeof store.getWithMetadata === 'function') {
    const result = await store.getWithMetadata(key, { type: 'json', consistency: 'strong' }).catch(() => null);
    if (!result) return { value: null, etag: null };
    const value = typeof result.data === 'string' ? JSON.parse(result.data) : result.data;
    return { value, etag: result.etag || null };
  }
  const value = await store.get(key, { type: 'json', consistency: 'strong' }).catch(() => null);
  return { value, etag: null };
}

async function acquireEmailJobLock(jobs, jobId, now, settleMs) {
  const key = 'lock-' + jobId;
  const owner = createHash('sha256')
    .update(jobId + '|' + now + '|' + Math.random() + '|' + Math.random())
    .digest('hex');
  const record = { owner, leaseUntil: new Date(now + EMAIL_JOB_LEASE_MS).toISOString(), acquiredAt: new Date(now).toISOString() };
  for (let attempt = 0; attempt < 3; attempt++) {
    const { value: existing, etag } = await getJsonWithEtag(jobs, key);
    if (existing?.owner && Date.parse(existing.leaseUntil || '') > now) return null;
    // Atomic claim: create-only if no lock exists, CAS-replace if the
    // existing lock is expired. Exactly one racer can win either way.
    const condition = existing ? (etag ? { onlyIfMatch: etag } : null) : { onlyIfNew: true };
    if (condition) {
      const result = await jobs.set(key, JSON.stringify(record), condition);
      if (result?.modified) return owner;
      if (result && result.modified === false) continue; // lost the race
      // Legacy library returns void and ignored the condition: verify.
      if (settleMs > 0) await sleep(settleMs);
      const verify = await jobs.get(key, { type: 'json' }).catch(() => null);
      return verify?.owner === owner ? owner : null;
    }
    // No etag available (legacy library/mock): write-then-verify fallback.
    await jobs.setJSON(key, record);
    if (settleMs > 0) await sleep(settleMs);
    const verify = await jobs.get(key, { type: 'json' }).catch(() => null);
    return verify?.owner === owner ? owner : null;
  }
  return null;
}

async function emailJobLockHeldBy(jobs, jobId, owner) {
  const current = await jobs.get('lock-' + jobId, { type: 'json' }).catch(() => null);
  return current?.owner === owner;
}

async function releaseEmailJobLock(jobs, jobId, owner) {
  if (await emailJobLockHeldBy(jobs, jobId, owner)) {
    await jobs.delete('lock-' + jobId).catch(() => {});
  }
}

// Merge ids into the submissions index with compare-and-swap: read value
// + etag, union (new ids first), conditional write. A concurrent writer
// (another email job, the legacy handler, or any CAS writer) causes
// modified:false, never a lost update — we re-read their index, union
// again, and retry. Bounded attempts with small jittered backoff.
export async function mergeSubmissionsIndex(store, ids, attempts = 10) {
  const wanted = [...new Set((ids || []).filter(Boolean))];
  if (!wanted.length) return;
  // Round 6: delegate to the shared CAS helper. There is NO non-atomic
  // fallback: if conditional writes are unavailable this throws
  // ConditionalWriteUnavailableError and the batch/job surfaces the error
  // for retry, instead of blind-overwriting the production index.
  await updateIndex(store, (latest) => {
    if (wanted.every(id => latest.includes(id))) return latest;
    return [...wanted, ...latest.filter(id => !wanted.includes(id))];
  }, { attempts });
}

function receiptFromJob(job, stateOverride) {
  const { summary, balanced, terminal } = emailJobSummary(job);
  const done = terminal && balanced;
  const outcomes = done ? [
    ...(job.queue.duplicateKeys || []).map(keys => ({ keys, state: 'duplicate' })),
    ...job.queue.items.map(item => ({ keys: item.keys || [], state: item.state })),
  ] : undefined;
  return {
    state: stateOverride || job.state,
    startedAt: job.createdAt,
    finishedAt: job.finishedAt || null,
    checkpoint: job.batch,
    summary,
    completionVerified: done && balanced && summary.failed === 0 && job.state === 'completed',
    ...(outcomes ? { outcomes, rejectedDrafts: job.rejectedDrafts || [] } : {}),
    updatedAt: new Date().toISOString(),
  };
}

/** Initialize or advance one durable, sequential batch of at most 50 email products. */
export async function processEmailImportBatch(request,jobId,{now=Date.now(),lockSettleMs=300}={}) {
  if(!/^[a-f0-9]{64}$/.test(jobId||''))throw Error('Invalid email import job identifier');
  const jobs=emailStore('email-import-jobs',{consistency:'strong'});
  const receipts=emailStore('email-import-receipts',{consistency:'strong'});
  const submissions=emailStore('submissions');

  // Serialize invocations for this job BEFORE creating/advancing it, so a
  // duplicate submit or double continuation cannot run the same batch twice.
  const owner=await acquireEmailJobLock(jobs,jobId,now,lockSettleMs);
  let job=await jobs.get('job-'+jobId,{type:'json'});
  if(!owner){
    if(!job)return {state:'running',continue:false,complete:false,balanced:false,summary:null,batch:0};
    const snapshot=emailJobSummary(job);
    return {state:job.state==='completed'||job.state==='needs-review'?job.state:'running',continue:false,complete:snapshot.terminal,balanced:snapshot.balanced,summary:snapshot.summary,batch:job.batch};
  }
  try {
    if(!job){
      // Netlify background-function request payloads are capped at 256 KB
      // (docs.netlify.com/build/functions/configuration), far below a large
      // seller email. The complete email therefore arrives via the
      // synchronous /api/email-import-intake endpoint (6 MB buffered limit),
      // which stores it as payload-<jobId>; this invocation normally
      // carries an empty body and loads the stored payload. A non-empty
      // body is still accepted for small/legacy direct submits.
      let body={};
      try{ body=await request.json(); }catch{ body={}; }
      if(!body.htmlBody&&!body.html&&!body.textBody&&!body.text&&!body.emailText&&!body.email){
        body=await jobs.get('payload-'+jobId,{type:'json'}).catch(()=>null)||{};
      }
      const rawHtml=body.htmlBody||body.html||'';
      const plainText=body.textBody||body.text||'';
      const emailText=body.emailText||body.email||'';
      if(!rawHtml&&!plainText&&!emailText)throw Error('No email content received (intake payload missing)');
      const {drafts,urlsFound}=await extractAllProducts(rawHtml,plainText,emailText,{now});
      const validDrafts=[],rejectedDrafts=[];
      for(let i=0;i<drafts.length;i++){
        const check=validateDraft(drafts[i],i,now);
        if(check.valid)validDrafts.push(drafts[i]);
        else rejectedDrafts.push({asin:drafts[i].asin,url:drafts[i].amazonUrl,issues:check.issues});
      }
      const index=await submissions.get('index',{type:'json'}).catch(()=>null);
      const indexArr=Array.isArray(index)?index:[];
      // Scan the submissions index once for this job. Later batches use this saved key snapshot.
      const knownKeys=await loadExistingDedupKeys(submissions,indexArr);
      const queue=planEmail(validDrafts,[...knownKeys],draft=>[...getDedupKeys(draft)]);
      queue.total=validDrafts.length;
      job={version:1,jobId,state:'queued',createdAt:new Date(now).toISOString(),extracted:drafts.length,urlsFound,rejected:rejectedDrafts.length,rejectedDrafts,queue,knownKeys:[...knownKeys],savedIds:[],batch:0,leaseUntil:null};
      await jobs.setJSON('job-'+jobId,job);
      await jobs.delete('payload-'+jobId).catch(()=>{});
    }

    if(job.state==='completed'||job.state==='needs-review'){
      // Repair a stale/missing receipt from the durable job so the Apps
      // Script worker can always finalize instead of re-posting forever.
      await receipts.setJSON('job-'+jobId,receiptFromJob(job));
      const snapshot=emailJobSummary(job);
      return {state:job.state,continue:false,complete:snapshot.terminal,balanced:snapshot.balanced,summary:snapshot.summary,batch:job.batch};
    }

    job.state='running';
    job.leaseUntil=new Date(now+EMAIL_JOB_LEASE_MS).toISOString();
    await jobs.setJSON('job-'+jobId,job);
    await receipts.setJSON('job-'+jobId,receiptFromJob(job,'running'));

    const batch=nextBatch(job.queue);
    const knownKeys=new Set(job.knownKeys);
    // Credit: no per-batch index read; saveDraft only needs a local list and
    // mergeSubmissionsIndex does the authoritative CAS read below.
    const indexArr=[];
    const ids=[],deals=[],results=[];
    for(const {item,index} of batch){
      const attempts=Number(item.attempts||0)+1;
      item.attempts=attempts;
      try{
        if(hasAnyDedupKey(item.keys||getDedupKeys(item.draft),knownKeys)){
          results.push({index,state:'duplicate'});
          continue;
        }
        const record=await saveDraft(item.draft,submissions,indexArr,ids,deals,knownKeys);
        if(!record)results.push({index,state:'blocked'});
        else results.push({index,state:record.status==='approved'?'approved':'pending-review'});
      }catch(error){
        console.warn(`[email-import] Product ${index+1} failed on attempt ${attempts}: ${error.message}`);
        results.push({index,state:'failed'});
      }
    }
    applyResults(job.queue,results);
    job.knownKeys=[...knownKeys];
    job.batch++;
    // Index merge BEFORE the job checkpoint: if either write fails, the
    // batch is retried and stable IDs/prior-record checks make re-applying
    // it duplicate-free; saved products are never stranded off-index.
    job.savedIds=[...new Set([...(job.savedIds||[]),...ids])];
    // Credit: merge only this batch's ids per batch (cumulative re-merge
    // rewrote the whole index every batch); final batch re-merges all
    // savedIds once to heal any blind-writer drop during the job.
    const mergeIds=emailJobSummary(job).terminal?job.savedIds:ids;
    if(mergeIds.length)await mergeSubmissionsIndex(submissions,mergeIds);

    // If our lease expired mid-batch and another invocation took over, do
    // not overwrite its checkpoint; that invocation resumes safely.
    if(!await emailJobLockHeldBy(jobs,jobId,owner)){
      const snapshot=emailJobSummary(job);
      return {state:'running',continue:false,complete:false,balanced:snapshot.balanced,summary:snapshot.summary,batch:job.batch};
    }
    const {summary,balanced,terminal}=emailJobSummary(job);
    const done=terminal&&balanced;
    job.state=done?(summary.failed===0&&summary.extracted>0?'completed':'needs-review'):'queued';
    job.leaseUntil=null;
    job.updatedAt=new Date().toISOString();
    if(done)job.finishedAt=job.updatedAt;
    await jobs.setJSON('job-'+jobId,job);
    await receipts.setJSON('job-'+jobId,receiptFromJob(job));
    return {state:job.state,continue:!done,complete:terminal,balanced,summary,batch:job.batch};
  } finally {
    await releaseEmailJobLock(jobs,jobId,owner);
  }
}

export default async (req) => {
  try {
    let rawHtml = '', plainText = '', emailText = '';
    const ct = req.headers.get('content-type') || '';

    if (ct.includes('application/json')) {
      const b = await req.json();
      rawHtml = b.htmlBody || b.html || ''; plainText = b.textBody || b.text || ''; emailText = b.emailText || b.email || '';
    } else if (ct.includes('multipart/form-data') || ct.includes('application/x-www-form-urlencoded')) {
      const f = await req.formData();
      rawHtml = f.get('htmlBody') || f.get('html') || ''; plainText = f.get('textBody') || f.get('text') || ''; emailText = f.get('emailText') || f.get('email') || '';
    } else {
      const t = await req.text(); rawHtml = t; emailText = t;
    }

    if (!rawHtml && !plainText && !emailText) {
      return new Response(JSON.stringify({ success: false, error: 'No email content received' }), {
        status: 400, headers: { 'Content-Type': 'application/json' },
      });
    }

    // ââ PHASE 1: Extract âââââââââââââââââââââââââââââââââââ
    const { drafts, urlsFound } = await extractAllProducts(rawHtml, plainText, emailText);
    console.log(`[Phase 1] Complete: ${drafts.length} drafts from ${urlsFound} URLs`);

    // ââ PHASE 2: Validate ââââââââââââââââââââââââââââââââââ
    const validDrafts = [], rejectedDrafts = [];
    for (let i = 0; i < drafts.length; i++) {
      const { valid, issues } = validateDraft(drafts[i], i);
      if (valid) validDrafts.push(drafts[i]);
      else { rejectedDrafts.push({ asin: drafts[i].asin, url: drafts[i].amazonUrl, issues }); console.warn(`[Phase 2] Product ${i + 1} rejected:`, issues.join('; ')); }
    }
    console.log(`[Phase 2] Complete: ${validDrafts.length}/${drafts.length} valid`);

    if (validDrafts.length === 0) {
      return new Response(JSON.stringify({
        success: false, error: 'No valid Amazon products found in email',
        amazonUrlsFound: urlsFound, draftsExtracted: drafts.length,
        summary: { extracted: drafts.length, saved: 0, approved: 0, pending: 0, duplicates: 0, rejected: rejectedDrafts.length, blocked: 0, failed: 0 }, rejectedDrafts,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    // ââ PHASE 3: Save ââââââââââââââââââââââââââââââââââââââ
    const store = emailStore('submissions');
    let indexArr = [];
    try {
      const existing = await store.get('index', { type: 'json' });
      if (Array.isArray(existing)) indexArr = existing;
    } catch { /* no index yet */ }
    const existingKeys = await loadExistingDedupKeys(store, indexArr);
    console.log(`[Phase 3] Existing deal keys: ${existingKeys.size}`);

    const ids = [], deals = [], savedRecords = [];
    const failedDrafts = [];
    let duplicates = 0, blocked = 0;
    // Amazon metadata reads can take seconds each. Work in bounded groups and
    // checkpoint the index so a function timeout cannot strand saved blobs.
    for (let offset = 0; offset < validDrafts.length; offset += 8) {
      const group = validDrafts.slice(offset, offset + 8);
      const records = await Promise.all(group.map(async (draft) => {
        try {
          if (hasAnyDedupKey(getDedupKeys(draft), existingKeys)) { duplicates++; return null; }
          const record = await saveDraft(draft, store, indexArr, ids, deals, existingKeys);
          if (!record) blocked++;
          return record;
        }
        catch (err) {
          failedDrafts.push({ asin: draft.asin, url: draft.amazonUrl, error: String(err.message || err) });
          console.error(`[Phase 3] Failed to save ${draft.amazonUrl}:`, err.message);
          return null;
        }
      }));
      savedRecords.push(...records.filter(Boolean));
      if (ids.length) await mergeSubmissionsIndex(store, ids);
    }
    console.log(`[Phase 3] Complete: ${savedRecords.length} records saved`);

    const first = savedRecords[0];
    const telegramMessage = first
      ? `*${first.productTitle || 'Deal'}*\n${first.price || ''}${first.discountCode ? `\nCode: ${first.discountCode}` : ''}\n${first.productUrl}`
      : null;
    const facebookMessage = first
      ? `${first.productTitle || 'Deal'}${first.price ? ` - ${first.price}` : ''}${first.discountCode ? ` | Code: ${first.discountCode}` : ''}\n${first.productUrl}`
      : null;

    return new Response(JSON.stringify({
      success: true, count: savedRecords.length, ids, deals, amazonUrlsFound: urlsFound,
      summary: { extracted: drafts.length, saved: savedRecords.length, approved: savedRecords.filter(r => r.status === 'approved').length, pending: savedRecords.filter(r => r.status === 'pending').length, duplicates, rejected: rejectedDrafts.length, blocked, failed: failedDrafts.length },
      rejectedDrafts, failedDrafts,
      telegramMessage, facebookMessage,
      title: first?.productTitle || null, price: first?.price || null,
      originalPrice: first?.originalPrice || null, url: first?.productUrl || null, imageUrl: first?.image || null,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });

  } catch (err) {
    console.error('[submit-email-deal] Fatal:', err.message);
    return new Response(JSON.stringify({ success: false, error: err.message }), {
      status: 500, headers: { 'Content-Type': 'application/json' },
    });
  }
};

export const config = { path: '/api/submit-email-deal' };
