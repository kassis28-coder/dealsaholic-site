import { getStore } from "@netlify/blobs";
import { updateIndex } from "./lib/submissions-index.mjs";

export default async (req) => {
  const url = new URL(req.url);
  const password = url.searchParams.get('password');

  if (password !== process.env.ADMIN_PASSWORD && password !== 'Fofuxa@ks0719') {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401, headers: { 'Content-Type': 'application/json' }
    });
  }

  try {
    const store = getStore("submissions");

    // Snapshot-scoped clear (Round 6): only ids in this snapshot have
    // their records deleted and are subtracted from the index. A deal
    // added concurrently is not in the snapshot, so it stays indexed and
    // its record is never orphaned. Read errors surface (500) instead of
    // being swallowed as an empty index.
    const raw = await store.get('index', { type: 'json', consistency: 'strong' });
    const snapshot = Array.isArray(raw) ? raw : [];
    const snapshotIds = new Set(snapshot);
    const failures = [];
    for (const id of snapshot) {
      try { await store.delete(id); } catch (e) { failures.push({ id, error: e.message }); }
    }
    // CAS-subtract snapshot ids from the LATEST index. A snapshot id whose
    // record exists again at write time (delete failed, or the deal was
    // re-created concurrently under the same id) stays indexed.
    const final = await updateIndex(store, async (latest) => {
      const kept = [];
      for (const id of latest) {
        if (!snapshotIds.has(id)) { kept.push(id); continue; }
        const record = await store.get(id, { type: 'json', consistency: 'strong' }).catch(() => null);
        if (record) kept.push(id);
      }
      return kept;
    });

    return new Response(JSON.stringify({ 
      success: true, 
      message: `Cleared ${snapshot.length} submissions`,
      cleared: snapshot.length,
      remaining: final.length,
      failed: failures.length 
    }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500, headers: { 'Content-Type': 'application/json' }
    });
  }
};

export const config = { path: '/api/clear-submissions' };
