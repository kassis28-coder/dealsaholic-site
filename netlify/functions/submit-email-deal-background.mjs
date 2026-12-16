import submitEmailDeal from './submit-email-deal.mjs';
import { getStore } from '@netlify/blobs';

// Optional random job capability; old callers without a job ID retain their behavior.
export default async function handler(request, context) {
  const jobId = new URL(request.url).searchParams.get('job');
  if (!jobId) {
    const response = await submitEmailDeal(request, context);
    if (!response.ok) throw new Error('Email parser failed: ' + response.status);
    console.log('[submit-email-deal-background] Completed with HTTP ' + response.status);
    return;
  }
  if (!/^[a-f0-9]{64}$/.test(jobId)) throw new Error('Invalid job identifier');
  const store = getStore({name: 'email-import-receipts', consistency: 'strong'});
  const key = 'job-' + jobId;
  const prior = await store.get(key, {type:'json'});
  if (prior) return; // Never intentionally replay an existing job ID.
  await store.setJSON(key, {state:'running', startedAt:new Date().toISOString()});
  try {
    const response = await submitEmailDeal(request, context);
    const result = await response.json();
    const s = result.summary;
    const balanced = s && s.extracted === s.saved + s.duplicates + s.rejected + s.blocked + s.failed && s.saved === s.approved + s.pending;
    const state = response.ok && balanced && s.extracted > 0 && s.failed === 0
      ? 'completed' : 'needs-review';
    await store.setJSON(key, {state, finishedAt:new Date().toISOString(), summary:s || null});
  } catch (error) {
    await store.setJSON(key, {state:'failed', finishedAt:new Date().toISOString()});
    throw error;
  }
}
export const config = {path:'/api/submit-email-deal-background'};
