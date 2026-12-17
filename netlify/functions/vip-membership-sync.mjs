// Private bridge for the authorized Google Apps Script worker.
import { getStore } from '@netlify/blobs';
import { timingSafeEqual } from 'node:crypto';
const PLAN='P-67157634SV589645BNMQKNBA';
const reply=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
function authorized(header,secret){
  if(typeof secret!=='string'||secret.length<32)return false;
  const a=Buffer.from(header||''),b=Buffer.from('Bearer '+secret);
  return a.length===b.length&&timingSafeEqual(a,b);
}
function active(r,now){return r?.planId===PLAN&&r.eligible===true&&['ACTIVE','CANCELLED'].includes(r.status)&&Date.parse(r.paidUntil)>now;}
export async function sync(body,store,now=Date.now()){
  if(body.action==='list'){
    const members=[],welcome=[];
    let cursor;
    do{
      const page=await store.list({prefix:'subscription-',paginate:true,...(cursor?{cursor}:{})});
      for(const blob of page.blobs){
        const r=await store.get(blob.key,{type:'json'});
        if(!active(r,now))continue;
        members.push({email:r.submissionEmail,paidUntil:r.paidUntil});
        if(r.welcomeState==='queued')welcome.push({id:r.subscriptionId,email:r.payerEmail,submissionEmail:r.submissionEmail});
      }
      cursor=page.pagination?.next_cursor;
    }while(cursor);
    return {members,welcome};
  }
  if(body.action==='ack'){
    if(!/^I-[A-Z0-9-]{3,100}$/i.test(body.id||''))throw Error('Invalid subscription');
    // Separate delivery receipt: never overwrite concurrently updated payment state.
    await store.setJSON('welcome-sent-'+body.id,{sentAt:new Date(now).toISOString()});
    return {ok:true};
  }
  throw Error('Invalid action');
}
export default async function handler(req){
  if(req.method!=='POST')return reply({error:'Method not allowed'},405);
  if(!authorized(req.headers.get('authorization'),process.env.VIP_SYNC_SECRET))return reply({error:'Unauthorized'},401);
  try{
    const store=getStore({name:'vip-memberships',consistency:'strong'});
    const body=await req.json();
    const result=await sync(body,store);
    if(body.action==='list'){
      const pending=[];
      for(const w of result.welcome)if(!await store.get('welcome-sent-'+w.id,{type:'json'}))pending.push(w);
      result.welcome=pending;
    }
    return reply(result);
  }catch(e){console.error('VIP sync error',e.message);return reply({error:'Sync failed'},503);}
}
export const config={path:'/api/vip-membership-sync'};
