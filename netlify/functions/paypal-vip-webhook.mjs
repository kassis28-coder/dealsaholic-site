// VIP subscription webhook. Separate from one-time checkout.
// Stores verified membership and a durable welcome-email task, never sends mail directly.
import { getStore } from '@netlify/blobs';
const PLAN='P-67157634SV589645BNMQKNBA';
const API='https://api-m.paypal.com';
const EVENTS=new Set(['PAYMENT.SALE.COMPLETED','BILLING.SUBSCRIPTION.ACTIVATED','BILLING.SUBSCRIPTION.CANCELLED','BILLING.SUBSCRIPTION.SUSPENDED','BILLING.SUBSCRIPTION.EXPIRED','BILLING.SUBSCRIPTION.PAYMENT.FAILED']);
const validId=x=>typeof x==='string'&&/^[A-Z0-9-]{3,100}$/i.test(x);
const email=x=>String(x||'').trim().toLowerCase();
const validEmail=x=>/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(x)&&x.length<=254;
const fullPayment=a=>a&&(a.currency_code||a.currency)==='USD'&&/^(50|50\.0|50\.00)$/.test(String(a.value??a.total));
export function membershipUpdate(event,sub,prior,now=Date.now()){
  if(sub.plan_id!==PLAN)return null;
  const paid=event.event_type==='PAYMENT.SALE.COMPLETED'&&fullPayment(event.resource?.amount)&&String(event.resource?.state||'').toLowerCase()==='completed';
  const payer=email(sub.subscriber?.email_address);
  const next=Date.parse(sub.billing_info?.next_billing_time||'');
  const last=Date.parse(sub.billing_info?.last_payment?.time||'');
  const previousUntil=Date.parse(prior?.paidUntil||'')||0;
  const priorPaid=Date.parse(prior?.lastPaidAt||'')||0;
  const eventTime=Date.parse(event.resource?.create_time||event.create_time||'');
  // A stale sale event must never extend a membership to a newer unpaid cycle.
  const matchingPayment=paid&&Number.isFinite(last)&&Number.isFinite(eventTime)&&Math.abs(last-eventTime)<86400000&&fullPayment(sub.billing_info?.last_payment?.amount);
  const freshPayment=matchingPayment&&last>priorPaid&&Number.isFinite(next)&&next>last&&next>now&&next-last<35*86400000;
  const until=freshPayment?Math.max(previousUntil,next):previousUntil;
  const status=String(sub.status||'').toUpperCase();
  const eligible=until>now&&['ACTIVE','CANCELLED'].includes(status);
  return {subscriptionId:sub.id,planId:PLAN,payerEmail:payer,submissionEmail:prior?.submissionEmail||payer,paidUntil:until?new Date(until).toISOString():null,lastPaidAt:freshPayment?new Date(last).toISOString():prior?.lastPaidAt||null,status,eligible:eligible&&validEmail(payer),welcomeState:prior?.welcomeState||(eligible&&validEmail(payer)?'queued':null),updatedAt:new Date(now).toISOString()};
}
export async function receive(event,headers,{verify,lookup,store,now=Date.now()}){
  if(!validId(event?.id)||!event?.event_type)return 400;
  if(!await verify(event,headers))return 401;
  if(!EVENTS.has(event.event_type))return 200;
  const id=event.event_type==='PAYMENT.SALE.COMPLETED'?event.resource?.billing_agreement_id:event.resource?.id;
  if(!validId(id)||!id.startsWith('I-'))return 200;
  const sub=await lookup(id);
  if(sub.id!==id)throw Error('Subscription identity mismatch');
  if(sub.plan_id!==PLAN)return 200;
  const key='subscription-'+id;
  const prior=await store.get(key,{type:'json'});
  const result=membershipUpdate(event,sub,prior,now);
  if(result)await store.setJSON(key,result);
  return 200;
}
async function paypal(token,path,body){
  const res=await fetch(API+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
  if(!res.ok)throw Error('PayPal API '+res.status);
  return res.json();
}
export default async function handler(req){
  if(req.method!=='POST')return new Response(null,{status:405});
  const webhook=process.env.PAYPAL_VIP_WEBHOOK_ID;
  if(!webhook||!process.env.PAYPAL_CLIENT_ID||!process.env.PAYPAL_CLIENT_SECRET)return new Response(null,{status:503});
  try{
    const event=await req.json();
    const required=['paypal-auth-algo','paypal-cert-url','paypal-transmission-id','paypal-transmission-sig','paypal-transmission-time'];
    if(required.some(k=>!req.headers.get(k)))return new Response(null,{status:400});
    const auth=Buffer.from(process.env.PAYPAL_CLIENT_ID+':'+process.env.PAYPAL_CLIENT_SECRET).toString('base64');
    const res=await fetch(API+'/v1/oauth2/token',{method:'POST',headers:{Authorization:'Basic '+auth,'Content-Type':'application/x-www-form-urlencoded'},body:'grant_type=client_credentials'});
    if(!res.ok)throw Error('PayPal authentication failed');
    const token=(await res.json()).access_token;
    const verify=async(e,h)=>(await paypal(token,'/v1/notifications/verify-webhook-signature',{auth_algo:h.get('paypal-auth-algo'),cert_url:h.get('paypal-cert-url'),transmission_id:h.get('paypal-transmission-id'),transmission_sig:h.get('paypal-transmission-sig'),transmission_time:h.get('paypal-transmission-time'),webhook_id:webhook,webhook_event:e})).verification_status==='SUCCESS';
    const status=await receive(event,req.headers,{verify,lookup:id=>paypal(token,'/v1/billing/subscriptions/'+encodeURIComponent(id)),store:getStore({name:'vip-memberships',consistency:'strong'})});
    return new Response(null,{status});
  }catch(e){console.error('VIP webhook failed:',e.message);return new Response(null,{status:503});}
}
export const config={path:'/api/paypal-vip-webhook'};
