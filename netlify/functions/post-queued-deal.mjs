import { getStore } from "@netlify/blobs";
import { updateIndex } from "./lib/submissions-index.mjs";

async function sha256hex(data) {
  const hashBuffer = await crypto.subtle.digest('SHA-256', typeof data === 'string' ? new TextEncoder().encode(data) : data);
  return Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmac(key, data) {
  const cryptoKey = await crypto.subtle.importKey('raw', typeof key === 'string' ? new TextEncoder().encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', cryptoKey, typeof data === 'string' ? new TextEncoder().encode(data) : data);
}

async function hmacHex(key, data) {
  const sig = await hmac(key, data);
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function getSigningKey(secret, date, region, service) {
  const kDate = await hmac('AWS4' + secret, date);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

async function uploadToR2(imageBuffer, contentType, filename) {
  try {
    const endpoint = process.env.R2_ENDPOINT;
    const bucket = process.env.R2_BUCKET_NAME;
    const accessKey = process.env.R2_ACCESS_KEY_ID;
    const secretKey = process.env.R2_SECRET_ACCESS_KEY;
    const publicUrl = process.env.R2_PUBLIC_URL;
    if (!endpoint || !bucket || !accessKey || !secretKey) return null;

    const url = `${endpoint}/${bucket}/${filename}`;
    const date = new Date();
    const dateStr = date.toISOString().replace(/[:\-]|\.\.d{3}/g, '').slice(0, 15) + 'Z';
    const dateShort = dateStr.slice(0, 8);
    const bodyHash = await sha256hex(imageBuffer);
    const canonicalHeaders = `content-type:${contentType}\nhost:${new URL(endpoint).host}\nx-amz-content-sha256:${bodyHash}\nx-amz-date:${dateStr}\n`;
    const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';
    const canonicalRequest = `PUT\n/${bucket}/${filename}\n\n${canonicalHeaders}\n${signedHeaders}\n${bodyHash}`;
    const credentialScope = `${dateShort}/auto/s3/aws4_request`;
    const stringToSign = `AWS4-HMAC-SHA256\n${dateStr}\n${credentialScope}\n${await sha256hex(new TextEncoder().encode(canonicalRequest))}`;
    const signingKey = await getSigningKey(secretKey, dateShort, 'auto', 's3');
    const signature = await hmacHex(signingKey, stringToSign);
    const authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const uploadRes = await fetch(url, {
      method: 'PUT',
      headers: {
        'Content-Type': contentType,
        'x-amz-content-sha256': bodyHash,
        'x-amz-date': dateStr,
        'Authorization': authorization,
      },
      body: imageBuffer,
    });

    if (!uploadRes.ok) return null;
    return `${publicUrl}/${filename}`;
  } catch (e) {
    console.error('R2 upload failed:', e.message);
    return null;
  }
}

async function fetchAndUploadImage(imageUrl, asin) {
  try {
    const imgRes = await fetch(imageUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Referer': 'https://www.amazon.com/',
      }
    });
    if (!imgRes.ok) return null;
    const buffer = await imgRes.arrayBuffer();
    const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
    const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
    const filename = `deals/${asin}.${ext}`;
    return await uploadToR2(buffer, contentType, filename);
  } catch (e) {
    console.error('fetchAndUploadImage failed:', e.message);
    return null;
  }
}

async function getAmazonImage(asin) {
  try {
    const res = await fetch('https://www.amazon.com/dp/' + asin, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Cache-Control': 'no-cache',
      },
      redirect: 'follow',
    });
    if (res.ok) {
      const html = await res.text();
      const title = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] || null;
      const priceMatch = html.match(/"priceAmount":([\d.]+)/) || html.match(/class=["'][^"']*a-price-whole[^"']*["'][^>]*>\s*([\d,]+)/);
      const price = priceMatch ? '$' + priceMatch[1].replace(/,/g, '') : null;
      const image = html.match(/"hiRes":"(https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/)?.[1]
        || html.match(/"large":"(https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/)?.[1]
        || html.match(/"thumb":"(https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/)?.[1]
        || html.match(/data-old-hires="(https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/)?.[1]
        || html.match(/id="landingImage"[^>]+src="(https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/)?.[1]
        || html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["'](https:\/\/m\.media-amazon\.com\/images\/I\/[^"']+)["']/i)?.[1]
        || null;
      if (image) return { title, price, image };
    }
  } catch (e) {
    console.error('Scrape failed:', e.message);
  }

  const widgetUrl = `https://ws-na.amazon-adsystem.com/widgets/q?_encoding=UTF8&ASIN=${asin}&Format=_SL250_&ID=AsinImage&MarketPlace=US&ServiceVersion=20070822&WS=1`;
  try {
    const testRes = await fetch(widgetUrl, { method: 'HEAD' });
    if (testRes.ok) return { title: null, price: null, image: widgetUrl };
  } catch (e) {}

  return null;
}

// Convert an Amazon URL to a JoyLink deeplink.
// Uses blob store cache so each ASIN only creates one link ever.
async function getJoyLinkUrl(amazonUrl, asin) {
  const apiKey = process.env.JOYLINK_API_KEY;
  if (!apiKey) return null;

  const cache = getStore('joylink-cache');
  const trackingId = process.env.AMAZON_PARTNER_TAG || 'daholic-20';
  const cacheKey = `${trackingId}:${asin || amazonUrl}`;

  try {
    const cached = await cache.get(cacheKey, { type: 'json' });
    if (cached?.url) return cached.url;
  } catch {}

  try {
    const res = await fetch('https://api.joylink.io/public/createlink', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': apiKey,
      },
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
    console.error('JoyLink API error:', JSON.stringify(data));
  } catch (e) {
    console.error('getJoyLinkUrl error:', e.message);
  }
  return null;
}

async function postToTelegram(deal) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!botToken || !chatId) return false;

  const storeIcon = deal.store === 'walmart' ? '🛒' : deal.store === 'target' ? '🎯' : '🛍️';
  const storeName = deal.store === 'walmart' ? 'Walmart.com' : deal.store === 'target' ? 'Target.com' : deal.store === 'amazon' ? 'Amazon.com' : 'Online Retailer';
  const codeLine = deal.promoCode ? '\n🏷 Code: ' + deal.promoCode : '';
  const discountLine = deal.discount ? ' (' + deal.discount + '% off)' : '';
  const caption = '🔥 New Deal Alert!\n\n' + storeIcon + ' ' + storeName + '\n\n' +
    '📦 ' + (deal.title || storeName + ' Deal') + '\n\n' +
    '💰 ' + (deal.price || 'Check link') + discountLine + codeLine + '\n\n' +
    '👉 ' + deal.url;
  const cta = '\n\n🌐 Find more live deals: https://deals-aholic.com';
  const maxBodyLength = 1024 - cta.length;
  const safeCaption = caption.length > maxBodyLength
    ? caption.substring(0, maxBodyLength - 3) + '...' + cta
    : caption + cta;

  try {
    if (deal.imageUrl) {
      const res = await fetch('https://api.telegram.org/bot' + botToken + '/sendPhoto', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, photo: deal.imageUrl, caption: safeCaption }),
      });
      const data = await res.json();
      if (!data.ok) {
        console.error('Telegram sendPhoto failed:', JSON.stringify(data));
        return false;
      }
    } else {
      console.log('No image for deal, skipping Telegram post:', deal.url);
      return false;
    }
    return true;
  } catch (e) {
    console.error('Telegram post failed:', e.message);
    return false;
  }
}

async function postToFacebook(deal) {
  const pageToken = process.env.FACEBOOK_PAGE_TOKEN;
  const pageId = process.env.FACEBOOK_PAGE_ID;
  if (!pageToken || !pageId) return false;

  const storeIcon = deal.store === 'walmart' ? '🛒' : deal.store === 'target' ? '🎯' : '🛍️';
  const storeName = deal.store === 'walmart' ? 'Walmart.com' : deal.store === 'target' ? 'Target.com' : deal.store === 'amazon' ? 'Amazon.com' : 'Online Retailer';
  const codeLine = deal.promoCode ? '\n🏷 Code: ' + deal.promoCode : '';
  const discountLine = deal.discount ? ' (' + deal.discount + '% off)' : '';
  const message = '🔥 New Deal Alert!\n\n' + storeIcon + ' ' + storeName + '\n\n' +
    '📦 ' + (deal.title || storeName + ' Deal') + '\n\n' +
    '💰 ' + (deal.price || 'Check link') + discountLine + codeLine + '\n\n' +
    '👉 ' + deal.url;

  try {
    if (deal.imageUrl) {
      const res = await fetch('https://graph.facebook.com/v19.0/' + pageId + '/photos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: deal.imageUrl, caption: message, access_token: pageToken }),
      });
      const data = await res.json();
      if (data.error) {
        await fetch('https://graph.facebook.com/v19.0/' + pageId + '/feed', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message, link: deal.url, access_token: pageToken }),
        });
      }
    } else {
      return false;
    }
    return true;
  } catch (e) {
    console.error('Facebook post failed:', e.message);
    return false;
  }
}

const retiredHandler = async (req, context) => {
  const queueStore = getStore("deal-queue");
  const submissionsStore = getStore("submissions");

  let queue = [];
  try { queue = await queueStore.get('queue', { type: 'json' }) || []; } catch (e) { queue = []; }

  if (queue.length === 0) {
    return new Response(JSON.stringify({ success: true, message: 'Queue is empty' }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    });
  }

  const deal = queue.shift();

  if (deal.store === 'amazon' && deal.asin) {
    const scraped = await getAmazonImage(deal.asin);
    if (scraped) {
      deal.title = scraped.title || deal.title;
      deal.price = deal.price || scraped.price;
      if (scraped.image) {
        const r2Url = await fetchAndUploadImage(scraped.image, deal.asin);
        deal.imageUrl = r2Url || scraped.image;
      }
    }
  }

  if (!deal.imageUrl) {
    console.log('No image found for deal, requeueing:', deal.url);
    queue.unshift(deal);
    // CAS requeue (Round 6): put the deal back at the head of the LATEST
    // queue unless a concurrent writer already re-added it.
    await updateIndex(queueStore,
      (latest) => latest.some((e) => e?.id === deal.id) ? latest : [deal, ...latest],
      { key: 'queue' });
    return new Response(JSON.stringify({
      success: true,
      message: 'No image found, deal requeued',
      url: deal.url,
      queueRemaining: queue.length,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }

  // Convert Amazon URL to JoyLink deeplink for better affiliate tracking
  if (deal.store === 'amazon' && deal.url) {
    const joylinkUrl = await getJoyLinkUrl(deal.url, deal.asin || null);
    if (joylinkUrl) {
      console.log('JoyLink URL created:', joylinkUrl);
      deal.url = joylinkUrl;
    }
  }

  const telegramOk = await postToTelegram(deal);
  const facebookOk = await postToFacebook(deal);

  if (telegramOk) {
    const submission = {
      id: deal.id,
      asin: deal.asin || null,
      title: deal.title,
      price: deal.price || null,
      originalPrice: deal.originalPrice || null,
      discountPercent: deal.discount ? parseInt(deal.discount) : null,
      url: deal.url,
      image: deal.imageUrl || null,
      discountCode: deal.promoCode || null,
      source: 'email',
      store: deal.store || 'amazon',
      status: 'approved',
      sponsored: false,
      createdAt: new Date().toISOString(),
      expiresOn: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    };

    await submissionsStore.setJSON(deal.id, submission);

    await updateIndex(submissionsStore, (latest) => [deal.id, ...latest.filter((id) => id !== deal.id)]);
  }

  // CAS removal (Round 6): subtract only this deal's entry occurrence from
  // the latest queue; entries queued concurrently survive.
  const finalQueue = await updateIndex(queueStore, (latest) => {
    const idx = latest.findIndex((e) => JSON.stringify(e) === JSON.stringify(deal));
    if (idx === -1) return latest.filter((e) => e?.id !== deal.id);
    return latest.filter((_, i) => i !== idx);
  }, { key: 'queue' });

  return new Response(JSON.stringify({
    success: true,
    posted: deal.title,
    imageUrl: deal.imageUrl,
    telegramOk,
    facebookOk,
    queueRemaining: finalQueue.length,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};


// Legacy queue publishing paused; approved admin submissions remain available to the dedicated publishers. Queue data is preserved.
export default async function handler() {
  return new Response(JSON.stringify({ ok: true, reason: "dedicated_social_schedulers_active" }), {
    headers: { "Content-Type": "application/json" },
  });
}
