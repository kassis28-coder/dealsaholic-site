import { getStore } from "@netlify/blobs";
import { clearIndexSnapshot } from "./lib/submissions-index.mjs";

export default async (req) => {
  const url = new URL(req.url);
  const password = url.searchParams.get('password');
  
  if (password !== process.env.ADMIN_PASSWORD) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  }

  const queueStore = getStore("deal-queue");
  // Snapshot-scoped clear (Round 6): subtract only the entries present in
  // the snapshot; entries queued concurrently survive. Errors (including
  // conditional-write unavailability) surface instead of blind-overwriting.
  try {
    await clearIndexSnapshot(queueStore, { key: 'queue' });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500, headers: { 'Content-Type': 'application/json' }
    });
  }

  return new Response(JSON.stringify({ success: true, message: 'Queue cleared' }), {
    status: 200, headers: { 'Content-Type': 'application/json' }
  });
};

export const config = { path: '/api/clear-queue' };
