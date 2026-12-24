import { getStore } from '@netlify/blobs';
import { emailStoreName } from './submit-email-deal.mjs';
import { timingSafeEqual } from 'node:crypto';
function authorized(request){
  const secret=process.env.EMAIL_IMPORT_TOKEN;
  if(typeof secret!=='string'||secret.length<32)return false;
  const a=Buffer.from(request.headers.get('authorization')||''),b=Buffer.from('Bearer '+secret);
  return a.length===b.length&&timingSafeEqual(a,b);
}
export default async function handler(request) {
  const headers = {'Content-Type':'application/json','Cache-Control':'no-store'};
  const reply = (body,status=200) => new Response(JSON.stringify(body),{status,headers});
  if (request.method !== 'GET') return reply({error:'Method not allowed'},405);
  if(!authorized(request))return reply({error:'Unauthorized'},401);
  const job = new URL(request.url).searchParams.get('job');
  if (!/^[a-f0-9]{64}$/.test(job || '')) return reply({error:'Invalid job'},400);
  const receipt = await getStore({name:emailStoreName('email-import-receipts'),consistency:'strong'}).get('job-'+job,{type:'json'});
  return receipt ? reply(receipt) : reply({state:'unknown'});
}
export const config = {path:'/api/email-import-status'};
