import { getStore } from '@netlify/blobs';
export default async function handler(request) {
  const headers = {'Content-Type':'application/json','Cache-Control':'no-store'};
  const reply = (body,status=200) => new Response(JSON.stringify(body),{status,headers});
  if (request.method !== 'GET') return reply({error:'Method not allowed'},405);
  const job = new URL(request.url).searchParams.get('job');
  if (!/^[a-f0-9]{64}$/.test(job || '')) return reply({error:'Invalid job'},400);
  const receipt = await getStore({name:'email-import-receipts',consistency:'strong'}).get('job-'+job,{type:'json'});
  return receipt ? reply(receipt) : reply({state:'unknown'},404);
}
export const config = {path:'/api/email-import-status'};
