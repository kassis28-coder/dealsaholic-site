import { getStore } from '@netlify/blobs';

export default async (req) => {
  try {
    const body = await req.json().catch(() => ({}));
    if (!process.env.ADMIN_PASSWORD || body.password !== process.env.ADMIN_PASSWORD) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
    }
    const store = getStore('duplicate-audit');
    const listing = await store.list().catch(() => ({ blobs: [] }));
    const now = Date.now();
    const records = (await Promise.all((listing.blobs || []).map(({ key }) =>
      store.get(key, { type: 'json' }).catch(() => null)
    ))).filter(record => record && new Date(record.expiresAt || 0).getTime() > now)
      .sort((a, b) => new Date(b.detectedAt) - new Date(a.detectedAt));
    return new Response(JSON.stringify({ duplicates: records, retentionDays: 30 }), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    return new Response(JSON.stringify({ error: error.message }), { status: 500 });
  }
};

export const config = { path: '/api/get-duplicate-audit' };
