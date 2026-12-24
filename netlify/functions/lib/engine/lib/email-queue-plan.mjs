// Pure queue state helpers. No network or storage side effects.
export const MAX_BATCH=50;
export function offerKey(d) {
  const code=String(d.discountCode||'').trim().toUpperCase();
  const asin=String(d.asin||'').trim().toUpperCase();
  const price=Number(String(d.dealPrice||'').replace(/[$,]/g,''));
  if (!/^[A-Z0-9]{10}$/.test(asin)||!/^[A-Z0-9]{4,20}$/.test(code)||!Number.isFinite(price)||price<=0) return null;
  return 'asin:'+asin+'|code:'+code+'|price:'+price.toFixed(2);
}
export function planEmail(drafts,confirmedKeys=[],keyForDraft=offerKey) {
  const seen=new Set(confirmedKeys);
  const items=[],duplicateKeys=[]; let duplicates=0;
  for(const draft of drafts){
    const candidate=keyForDraft(draft);
    const keys=(Array.isArray(candidate)?candidate:[candidate]).filter(Boolean);
    if(keys.some(key=>seen.has(key))){duplicates++;duplicateKeys.push(keys);continue;}
    for(const key of keys)seen.add(key);
    items.push({draft,key:keys[0]||null,keys,state:'pending',attempts:0});
  }
  return {total:drafts.length,duplicates,duplicateKeys,items};
}
export function nextBatch(queue) {
  return queue.items.map((item,index)=>({item,index})).filter(x=>x.item.state==='pending'||(x.item.state==='failed'&&Number(x.item.attempts||0)<3)).slice(0,MAX_BATCH);
}
export function applyResults(queue,results) {
  const terminal=new Set(['approved','pending-review','duplicate','rejected','blocked']);
  const used=new Set();
  for(const result of results){
    if(!Number.isInteger(result.index)||!queue.items[result.index]||used.has(result.index)||!([...terminal,'failed'].includes(result.state)))throw Error('Invalid result');
    if(!['pending','failed'].includes(queue.items[result.index].state))throw Error('Already finalized');
    used.add(result.index);
  }
  for(const result of results)queue.items[result.index].state=result.state;
  return queue;
}
export function complete(queue) {
  return queue.total===queue.items.length+queue.duplicates&&queue.items.every(x=>['approved','pending-review','duplicate','rejected','blocked'].includes(x.state)||(x.state==='failed'&&Number(x.attempts||0)>=3));
}
