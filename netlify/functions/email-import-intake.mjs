import { getStore } from '@netlify/blobs';
import { timingSafeEqual } from 'node:crypto';
import { emailStoreName } from './submit-email-deal.mjs';

// Synchronous intake for complete seller emails.
//
// Why this exists: Netlify background-function request payloads are capped
// at 256 KB (docs.netlify.com/build/functions/configuration), while a
// complete 500-product seller email is ~0.2-2.3 MB. The Apps Script worker
// therefore POSTs the complete email here first (synchronous buffered
// limit: 6 MB), this function stores it durably as payload-<jobId>, and
// the background function is then invoked with an empty body and loads
// the stored payload. The payload is deleted once the durable job exists.
//
// Auth: same Bearer EMAIL_IMPORT_TOKEN (>=32 chars, timing-safe) as the
// background/status endpoints. Idempotent: onlyIfNew, so a retried intake
// for the same job never overwrites the first stored payload.
const MAX_PAYLOAD_BYTES = 5_500_000; // under the 6 MB sync buffered limit

function authorized(request) {
  const secret = process.env.EMAIL_IMPORT_TOKEN;
  if (typeof secret !== 'string' || secret.length < 32) return false;
  const a = Buffer.from(request.headers.get('authorization') || '');
  const b = Buffer.from('Bearer ' + secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default async function handler(request) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers });
  if (request.method !== 'POST') return reply({ error: 'Method not allowed' }, 405);
  if (!authorized(request)) return reply({ error: 'Unauthorized' }, 401);
  const job = new URL(request.url).searchParams.get('job');
  if (!/^[a-f0-9]{64}$/.test(job || '')) return reply({ error: 'Invalid job' }, 400);
  const text = await request.text();
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_PAYLOAD_BYTES) return reply({ error: 'Payload too large', bytes, maxBytes: MAX_PAYLOAD_BYTES }, 413);
  let body;
  try { body = JSON.parse(text); } catch { return reply({ error: 'Invalid JSON' }, 400); }
  if (!body.htmlBody && !body.html && !body.textBody && !body.text && !body.emailText && !body.email) {
    return reply({ error: 'No email content received' }, 400);
  }
  const jobs = getStore({ name: emailStoreName('email-import-jobs'), consistency: 'strong' });
  const result = await jobs.set('payload-' + job, text, { onlyIfNew: true });
  return reply({ stored: true, alreadyStored: result?.modified === false, bytes });
}
export const config = { path: '/api/email-import-intake' };
