// Pure queue state helpers. No network or storage side effects.
export const MAX_BATCH=50;
export function offerKey(d) {
  const code=String(d.discountCode||'').trim().toUpperCase();
  const asin=String(d.asin||'').trim().toUpperCase();
  const price=Number(String(d.dealPrice||'').replace(/[$,]/g,''));
  if (!/^[A-Z0-9]{10}$/.test(asin)||!/^[A-Z0-9]{4,20}$/.test(code)||!Number.isFinite(price)||price<=0) return null;
  return [asin,code,price.toFixed(2)].join('|');
}
export function planEmail(drafts,confirmedKeys=[]) {
  const seen=new Set(confirmedKeys);
  const items=[]; let duplicates=0;
  for(const draft of drafts){
    const key=offerKey(draft);
    if(key&&seen.has(key)){duplicates++;continue;}
    if(key)seen.add(key);
    items.push({draft,key,state:'pending'});
  }
  return {total:drafts.length,duplicates,items};
}
export function nextBatch(queue) {
  return queue.items.map((item,index)=>({item,index})).filter(x=>x.item.state==='pending'||x.item.state==='failed').slice(0,MAX_BATCH);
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
  return queue.total===queue.items.length+queue.duplicates&&queue.items.every(x=>['approved','pending-review','duplicate','rejected','blocked'].includes(x.state));
}
