import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { createHash } from 'node:crypto';

const source = await readFile('docs/email-intake-worker.gs','utf8');
function environment({properties={},threads=[]}={}) {
  const data={...properties}, calls=[];
  const props={getProperty:k=>data[k]??null,setProperty:(k,v)=>{data[k]=String(v);},setProperties:(o,clear)=>{if(clear)Object.keys(data).forEach(k=>delete data[k]);Object.keys(o).forEach(k=>{data[k]=String(o[k]);});},deleteProperty:k=>{delete data[k];},getProperties:()=>({...data})};
  const labels=new Map();
  const ctx={
    console, Logger:{log(){}}, Date, JSON, Math, String, Number, RegExp, Error,
    PropertiesService:{getScriptProperties:()=>props},
    LockService:{getScriptLock:()=>({tryLock:()=>true,releaseLock(){}})},
    GmailApp:{search:()=>threads,getUserLabelByName:n=>labels.get(n)||null,createLabel:n=>{const l={name:n};labels.set(n,l);return l;},getThreadById:()=>null,sendEmail(){},},
    UrlFetchApp:{fetch:(url,options)=>{calls.push({url,options});return {getResponseCode:()=>200,getContentText:()=>JSON.stringify({state:'unknown'})};}},
    Utilities:{computeDigest:(alg,text)=>[...createHash('sha256').update(String(text)).digest()].map(b=>b>127?b-256:b),DigestAlgorithm:{SHA_256:'SHA_256'},Charset:{UTF_8:'UTF_8'}},
    ScriptApp:{getProjectTriggers:()=>[],newTrigger:()=>({timeBased(){return this;},everyHours(){return this;},create(){return this;}})},
    __data:data,__calls:calls,__labels:labels,
  };
  vm.createContext(ctx);vm.runInContext(source,ctx);return ctx;
}

test('hourly deal worker makes zero Netlify requests when the Gmail queue is empty', () => {
  const ctx=environment({properties:{EMAIL_PROCESSOR_ENABLED:'true'}});
  ctx.processUnreadDealEmails();
  assert.equal(ctx.__calls.length,0);
});

test('duplicate-only email is recognized at intake and never contacts Netlify', () => {
  const text='#1\n50% off Code: SAVE0001\n10.00(Reg.20.00)\nhttps://www.amazon.com/dp/B000000001';
  const fingerprint='asin:B000000001|code:SAVE0001|price:10.00';
  const key='EMAIL_OFFER_'+createHash('sha256').update(fingerprint).digest('hex');
  const message={getId:()=> 'msg-1',isUnread:()=>true,getFrom:()=> 'Seller <seller@example.com>',getBody:()=>'',getPlainBody:()=>text,getSubject:()=> 'Amazon deals',getDate:()=>new Date() ,markRead(){this.read=true;}};
  const thread={getMessages:()=>[message],isUnread:()=>true,addLabel(){},getId:()=> 'thread-1'};
  const ctx=environment({properties:{EMAIL_PROCESSOR_ENABLED:'true',[key]:String(Date.now())},threads:[thread]});
  assert.equal(ctx.emailFingerprintFromText_(text),fingerprint);
  ctx.processUnreadDealEmails();
  assert.equal(ctx.__calls.length,0,JSON.stringify(ctx.__calls.map(x=>x.url)));
  assert.equal(message.read,true);
  assert.equal(JSON.parse(ctx.__data.EMAIL_IMPORT_QUEUED||'[]').length,0);
});

test('queue is strict FIFO and receipt balance requires every product accounted for', () => {
  const ctx=environment();
  const queue=[{id:'newer',sender:'b@example.com',receivedAt:2,state:'queued'},{id:'older',sender:'a@example.com',receivedAt:1,state:'queued'}];
  assert.equal(ctx.emailChooseNext_(queue).id,'older');
  assert.equal(ctx.emailReceiptBalanced_({summary:{extracted:500,saved:499,duplicates:1,rejected:0,blocked:0,failed:0}}),true);
  assert.equal(ctx.emailReceiptBalanced_({summary:{extracted:500,saved:499,duplicates:0,rejected:0,blocked:0,failed:0}}),false);
});

test('backfill dry-run is read-only and queueing requires explicit confirmation', () => {
  const text=['#1','50% off Code: SAVE0001','10.00(Reg.20.00)','https://www.amazon.com/dp/B000000001'].join('\n');
  const message={getId:()=>'msg-9',isUnread:()=>false,getFrom:()=>'Seller <s@example.com>',getBody:()=>'<img src="x">',getPlainBody:()=>text,getSubject:()=>'Amazon deals',getDate:()=>new Date(),markRead(){this.read=true;}};
  const thread={getMessages:()=>[message],isUnread:()=>false,addLabel(){this.labeled=true;},getId:()=>'thread-9'};
  const ctx=environment({properties:{EMAIL_PROCESSOR_ENABLED:'true'},threads:[thread]});
  const report=ctx.recoverMissedDealsDryRun(45);
  assert.equal(report.mode,'dry-run'); assert.equal(report.recoverable,1);
  assert.equal(ctx.__calls.length,0); assert.equal(message.read,undefined); assert.equal(thread.labeled,undefined);
  assert.throws(()=>ctx.recoverMissedDealsQueue(45),/not confirmed/);
});

test('non-deal email is left unread and never contacts Netlify', () => {
  const message={getId:()=>'msg-2',isUnread:()=>true,getFrom:()=>'x@example.com',getBody:()=>'',getPlainBody:()=>'hello there',getSubject:()=>'Lunch?',getDate:()=>new Date(),markRead(){this.read=true;}};
  const thread={getMessages:()=>[message],isUnread:()=>true,addLabel(){},getId:()=>'thread-2'};
  const ctx=environment({properties:{EMAIL_PROCESSOR_ENABLED:'true'},threads:[thread]});
  ctx.processUnreadDealEmails();
  assert.equal(ctx.__calls.length,0); assert.equal(message.read,undefined);
});
