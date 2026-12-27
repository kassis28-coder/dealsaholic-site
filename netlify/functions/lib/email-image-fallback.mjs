// Amazon product links and obsolete ASIN-derived placeholders cannot be used as images.
export function isProductImageUrl(value) {
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    if (/(?:^|[\/_.-])(?:pixel|sprite|tracking|transparent|spacer|placeholder|1x1)(?:[\/_.-]|$)/i.test(u.pathname)) return false;
    if ((/(?:^|\.)amazon\.(?:com|ca|co\.uk)$/i.test(u.hostname) && !(/^images\.amazon\.com$/i.test(u.hostname) && /^\/images\/I\//i.test(u.pathname))) ||
        /(?:^|\.)amzn\.(?:to|com)$/i.test(u.hostname)) return false;
    if (/\/images\/P\/[A-Z0-9]{10}\.01\.LZZZZZZZ/i.test(u.pathname)) return false;
    return /\.(?:jpe?g|png|webp|avif|gif)$/i.test(u.pathname) ||
      (/^(?:m\.media-amazon\.com|images-na\.ssl-images-amazon\.com|images\.amazon\.com|[a-z0-9-]+\.ssl-images-amazon\.com)$/i.test(u.hostname) && /^\/images\/I\//i.test(u.pathname));
  } catch { return false; }
}

export function isAmazonCdnImage(value) {
  if (!isProductImageUrl(value)) return false;
  const u = new URL(value);
  return /^(?:m\.media-amazon\.com|images-na\.ssl-images-amazon\.com|images\.amazon\.com|[a-z0-9-]+\.ssl-images-amazon\.com)$/i.test(u.hostname) &&
    /^\/images\/I\//i.test(u.pathname);
}

// Optional operator-controlled HTTPS resolver. It must return { asin, imageUrl }
// from an authorized product data source. No email bodies are sent to it.
// An unset resolver leaves missing images pending for manual review.
export async function resolveEmailImage(asin, { fetcher = fetch, endpoint = process.env.EMAIL_IMAGE_RESOLVER_URL,
  token = process.env.EMAIL_IMAGE_RESOLVER_TOKEN } = {}) {
  if (!/^[A-Z0-9]{10}$/i.test(asin || '') || !endpoint || !token) return null;
  let url;
  try {
    url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    url.searchParams.set('asin', asin.toUpperCase());
    const response = await fetcher(url, {
      headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (String(data.asin).toUpperCase() !== asin.toUpperCase() || !isAmazonCdnImage(data.imageUrl)) return null;
    // Verify the CDN actually serves image bytes. Never follow redirects.
    const image = await fetcher(data.imageUrl, { method: 'GET', redirect: 'error',
      headers: { range: 'bytes=0-31' }, signal: AbortSignal.timeout(5000) });
    if (!image.ok || !/^image\/(?:jpeg|png|webp|avif|gif)(?:;|$)/i.test(image.headers.get('content-type') || '')) {
      await image.body?.cancel();
      return null;
    }
    await image.body?.cancel();
    return data.imageUrl;
  } catch { return null; }
}
