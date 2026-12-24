import { getStore } from "@netlify/blobs";
import { updateIndex } from "./lib/submissions-index.mjs";

export default async (req) => {
  const url = new URL(req.url);
  const password = url.searchParams.get('password');
  
  if (password !== process.env.ADMIN_PASSWORD) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  }

  const queueStore = getStore("deal-queue");
  // Intentional clear-all, CAS-written (see clear-submissions).
  await updateIndex(queueStore, () => [], { key: 'queue' });

  return new Response(JSON.stringify({ success: true, message: 'Queue cleared' }), {
    status: 200, headers: { 'Content-Type': 'application/json' }
  });
};

export const config = { path: '/api/clear-queue' };
