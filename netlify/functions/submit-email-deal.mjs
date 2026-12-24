import core from './lib/engine/submit-email-deal.mjs';
import { timingSafeEqual } from 'node:crypto';
export { processEmailImportBatch, emailStoreName } from './lib/engine/submit-email-deal.mjs';
export default async function(req) {
 const secret=process.env.EMAIL_IMPORT_TOKEN||'';
 const actual=Buffer.from(req.headers.get('authorization')||'');
 const expected=Buffer.from('Bearer '+secret);
 if(secret.length<32||actual.length!==expected.length||!timingSafeEqual(actual,expected)) return new Response(JSON.stringify({error:'Unauthorized'}),{status:401,headers:{'Content-Type':'application/json'}});
 return core(req);
}
export const config={path:'/api/submit-email-deal'};
