import submitEmailDeal, { processEmailImportBatch } from './submit-email-deal.mjs';
import { getStore } from '@netlify/blobs';
import { timingSafeEqual } from 'node:crypto';

function authorized(request) {
  const secret=process.env.EMAIL_IMPORT_TOKEN;
  if(typeof secret!=='string'||secret.length<32)return false;
  const a=Buffer.from(request.headers.get('authorization')||'');
  const b=Buffer.from('Bearer '+secret);
  return a.length===b.length&&timingSafeEqual(a,b);
}

// Optional random job capability; old callers without a job ID retain their behavior.
export default async function handler(request, context, {fetcher=fetch}={}) {
  const jobId = new URL(request.url).searchParams.get('job');
  if (!jobId) {
    // Compatibility path for existing manual callers without a job ID.
    const response = await submitEmailDeal(request, context);
    if (!response.ok) throw new Error('Email parser failed: ' + response.status);
    console.log('[submit-email-deal-background] Completed with HTTP ' + response.status);
    return;
  }
  if(!authorized(request))throw new Error('Unauthorized email import');
  if (!/^[a-f0-9]{64}$/.test(jobId)) throw new Error('Invalid job identifier');
  const store = getStore({name: 'email-import-receipts', consistency: 'strong'});
  const key = 'job-' + jobId;
  try {
    const result = await processEmailImportBatch(request,jobId);
    if(result.continue){
      const response=await fetcher(request.url,{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+process.env.EMAIL_IMPORT_TOKEN},body:'{}'});
      if(!response.ok)throw Error('Could not schedule the next email batch');
    }
  } catch (error) {
    const prior=await store.get(key,{type:'json'}).catch(()=>null);
    await store.setJSON(key,{state:'retrying',startedAt:prior?.startedAt||new Date().toISOString(),checkpoint:prior?.checkpoint||0,summary:prior?.summary||null});
    throw error;
  }
}
export const config = {path:'/api/submit-email-deal-background'};
