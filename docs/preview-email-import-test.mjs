// Isolated preview test for the email-import repair. NOT for production.
// Default mode is fully local: generates a large synthetic email payload,
// measures its size, and (optionally) does read-only Amazon image checks.
// Sending to a Netlify preview requires BOTH --send and PREVIEW_URL +
// EMAIL_IMPORT_TOKEN env vars, and refuses production-looking hosts.
//
// Usage:
//   node docs/preview-email-import-test.mjs [--products 500]
//   node docs/preview-email-import-test.mjs --amazon B0EXAMPLE1,B0EXAMPLE2
//   PREVIEW_URL=https://<preview>--<site>.netlify.app EMAIL_IMPORT_TOKEN=... \
//     node docs/preview-email-import-test.mjs --send --products 500
//
// Pass criteria (preview): job reaches completionVerified via
// /api/email-import-status, summary balanced, saved+duplicates+rejected
// +blocked+failed == extracted, every saved record has an image or a
// reviewReason naming the missing image, index contains every saved id.
// Cleanup: WARNING — Netlify Blobs getStore() is SITE-scoped, so a Deploy
// Preview on the production site shares production stores. Only run --send
// against a SEPARATE preview site, or a preview with
// EMAIL_IMPORT_STORE_PREFIX set (see PREVIEW-TEST-PLAN.md). Never prod.
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const count = Number(opt('--products', '500'));

export function syntheticEmail(n, padKbPerProduct = 0) {
  const pad = padKbPerProduct ? `<!--${'x'.repeat(padKbPerProduct * 1024)}-->` : '';
  const cards = [];
  for (let i = 1; i <= n; i++) {
    const asin = `B${String(i).padStart(9, '0')}`;
    cards.push(pad + `<div class="card"><a href="https://www.amazon.com/dp/${asin}"><img src="https://m.media-amazon.com/images/I/preview${i}.jpg"></a>` +
      `<p>#${i} 50% off Preview Product Item ${i} with a realistic seller description line</p>` +
      `<p>50% off Code: PREV${String(i).padStart(4, '0')}</p><p>10.00 (Reg. 20.00)</p><p>End Date: 2027-12-31</p></div>`);
  }
  const htmlBody = `<html><body>${cards.join('\n')}</body></html>`;
  const textBody = cards.map((_, i) => `#${i + 1}\n50% off Preview Product Item ${i + 1}\nCode: PREV${String(i + 1).padStart(4, '0')}\n10.00(Reg.20.00)\nhttps://www.amazon.com/dp/B${String(i + 1).padStart(9, '0')}\nEnd Date: 2027-12-31`).join('\n\n');
  return { htmlBody, textBody };
}

async function amazonImageCheck(asins) {
  for (const asin of asins) {
    try {
      const res = await fetch(`https://www.amazon.com/dp/${asin}`, { headers: { 'user-agent': 'Mozilla/5.0' }, redirect: 'follow' });
      const html = await res.text();
      const img = html.match(/property="og:image" content="([^"]+)"/)?.[1]
        || html.match(/data-old-hires="([^"]+)"/)?.[1] || null;
      console.log(JSON.stringify({ asin, status: res.status, bytes: html.length, image: img, captcha: /captcha|robot check/i.test(html) }));
    } catch (e) { console.log(JSON.stringify({ asin, error: String(e.message || e) })); }
  }
}

async function main() {
  const { htmlBody, textBody } = syntheticEmail(count, Number(opt('--pad-kb', '0')));
  const payload = JSON.stringify({ htmlBody, textBody });
  console.log(JSON.stringify({
    products: count, htmlBytes: Buffer.byteLength(htmlBody), textBytes: Buffer.byteLength(textBody),
    payloadBytes: Buffer.byteLength(payload),
    limits: { appsScriptUrlFetchPayload: '50 MB (UrlFetchApp)', netlifySyncIntake: '6 MB buffered', netlifyBackground: '256 KB (empty-body continuation only)' },
    withinAppsScript: Buffer.byteLength(payload) < 50 * 1024 * 1024,
  }, null, 2));
  const asins = opt('--amazon', null);
  if (asins) await amazonImageCheck(asins.split(',').filter(Boolean));
  if (args.includes('--send')) {
    const base = process.env.PREVIEW_URL || '';
    const token = process.env.EMAIL_IMPORT_TOKEN || '';
    if (!base.includes('--') || !base.endsWith('.netlify.app')) throw Error('Refusing: PREVIEW_URL must be a Netlify preview/branch URL (contains --), never production.');
    if (token.length < 32) throw Error('EMAIL_IMPORT_TOKEN (preview value, >=32 chars) required.');
    const jobId = createHash('sha256').update('preview-' + Date.now()).digest('hex');
    // Complete email goes to the synchronous intake (6 MB); the background
    // endpoint (256 KB cap) only ever receives an empty continuation body.
    const intake = await fetch(`${base}/api/email-import-intake?job=${jobId}`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: payload,
    });
    console.log('intake status', intake.status, await intake.text());
    if (!intake.ok) throw Error('intake failed');
    const res = await fetch(`${base}/api/submit-email-deal-background?job=${jobId}`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: '{}',
    });
    console.log('submit status', res.status, 'job', jobId);
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 5000));
      const s = await fetch(`${base}/api/email-import-status?job=${jobId}`, { headers: { authorization: `Bearer ${token}` } });
      const receipt = await s.json().catch(() => ({}));
      console.log('receipt', JSON.stringify(receipt));
      if (receipt.completionVerified || receipt.state === 'needs-review') break;
    }
  }
}
if (import.meta.url === `file://${process.argv[1]}`) main();
