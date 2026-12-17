// Add as a separate .gs file in the existing deal inbox project.
// Set VIP_SYNC_SECRET in Script Properties; do not put the secret in source.
// Call syncVipMemberships() from the hourly email scanner. No standalone trigger needed.
function vipApi_(body) {
  const secret=PropertiesService.getScriptProperties().getProperty('VIP_SYNC_SECRET');
  if(!secret||secret.length<32)throw new Error('VIP_SYNC_SECRET not configured');
  const response=UrlFetchApp.fetch('https://deals-aholic.com/api/vip-membership-sync',{
    method:'post',contentType:'application/json',headers:{Authorization:'Bearer '+secret},
    payload:JSON.stringify(body),muteHttpExceptions:true
  });
  if(response.getResponseCode()!==200)throw new Error('VIP sync HTTP '+response.getResponseCode());
  return JSON.parse(response.getContentText());
}
function vipNormalizeEmail_(email){
  return String(email||'').trim().toLowerCase();
}
function vipValidEmail_(email){
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)&&email.length<=254;
}
function vipIsActive_(members,email,now){
  const key=vipNormalizeEmail_(email);
  return members.some(m=>vipNormalizeEmail_(m.email)===key&&Date.parse(m.paidUntil)>now);
}
function vipWelcomeText_(submissionEmail,id){
  return [
    'Thank you for joining Deals-Aholic VIP Seller Membership!',
    '',
    'Your verified $50 monthly membership is active.',
    '',
    'Send your promotional offers to: inquiresonthego@gmail.com',
    'Registered submission email: '+submissionEmail,
    '',
    'Use your registered email to submit the product name, Amazon product link, original and discounted prices, promo code, expiration date, and product image if available.',
    'Eligible, validated deals receive priority processing for our website and mobile app, and priority consideration for social media promotion.',
    '',
    'If you need to use a different sender address, reply to this welcome email from your PayPal email with the requested submission address. We will verify the change before enabling it.',
    '',
    'Manage or cancel recurring payments through PayPal.',
    'Thank you for partnering with Deals-Aholic!',
    'Kethy A. — Deals-Aholic',
    '',
    'Membership reference: '+id
  ].join('\n');
}
function vipDeliverWelcome_(w,deps){
  if(!/^I-[A-Z0-9-]{3,100}$/i.test(w.id||'')||!vipValidEmail_(w.email)||!vipValidEmail_(w.submissionEmail))throw new Error('Invalid welcome record');
  const subject='Welcome to Deals-Aholic VIP — '+w.id;
  const key='vip-welcome-'+w.id;
  // A Gmail Sent check recovers the case where delivery succeeded but the
  // local marker or remote acknowledgement failed. A script lock prevents
  // overlapping workers. SMTP/Gmail sending is not transactional.
  if(!deps.get(key)){
    if(!deps.wasSent(subject,w.email)){
      deps.send(w.email,subject,vipWelcomeText_(w.submissionEmail,w.id));
    }
    deps.set(key,'sent');
  }
  deps.ack(w.id);
}
function syncVipMemberships(){
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(1000))return null;
  try{
    const data=vipApi_({action:'list'});
    if(!Array.isArray(data.members)||!Array.isArray(data.welcome))throw new Error('Invalid membership response');
    const p=PropertiesService.getScriptProperties();
    // The membership snapshot is returned to the caller; don't store a large
    // roster in a single property (Apps Script property size is limited).
    // Do not grant priority using a stale snapshot after a failed sync.
    const deps={
      get:k=>p.getProperty(k),
      set:(k,v)=>p.setProperty(k,v),
      wasSent:(subject,address)=>GmailApp.search('in:sent subject:"'+subject+'" to:'+address,0,5).some(t=>t.getMessages().some(m=>m.getSubject()===subject&&m.getTo().toLowerCase().includes(address.toLowerCase()))),
      send:(to,subject,body)=>GmailApp.sendEmail(to,subject,body,{name:'Deals-Aholic',replyTo:'inquiresonthego@gmail.com'}),
      ack:id=>vipApi_({action:'ack',id})
    };
    let sent=0;
    for(const w of data.welcome.slice(0,20)){
      try{vipDeliverWelcome_(w,deps);sent++;}catch(e){Logger.log('VIP welcome pending retry: '+w.id);}
    }
    Logger.log('VIP sync: '+data.members.length+' members; '+sent+' welcome receipts confirmed');
    return data.members;
  }finally{lock.releaseLock();}
}

// Select the next email only after the current email has finished.
// Membership priority applies to waiting messages, never interrupts active work.
function vipSelectNextEmail_(queue,activeId,members,now){
  if(activeId){
    const active=queue.find(q=>q.id===activeId&&q.state!=='completed');
    if(active)return active;
    // Missing checkpoint requires review, not starting another email.
    if(!queue.some(q=>q.id===activeId&&q.state==='completed'))throw new Error('Active email checkpoint missing');
  }
  const pending=queue.filter(q=>q.state==='queued'||q.state==='in-progress');
  if(pending.some(q=>q.state==='in-progress'))throw new Error('Unclaimed active email requires reconciliation');
  return pending.sort((a,b)=>{
    const priority=q=>vipIsActive_(members,q.sender,now)?1:0;
    return priority(b)-priority(a)||Number(a.receivedAt)-Number(b.receivedAt)||String(a.id).localeCompare(String(b.id));
  })[0]||null;
}
