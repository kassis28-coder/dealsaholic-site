// Production integration for Code.gs in the existing Deals-Aholic Apps Script project.
// Replace Code.gs with this file and leave EmailAudit.gs untouched. Feature gates default off until the Netlify
// recovery branch is deployed and EMAIL_IMPORT_TOKEN / VIP_SYNC_SECRET are set.
var EMAIL_IMPORT_BASE_ = 'https://deals-aholic.com/api';
var EMAIL_IMPORT_MAX_PER_RUN_ = 4;
var EMAIL_IMPORT_QUEUE_MAX_ = 40;
var EMAIL_IMPORT_ACTIVE_ = 'EMAIL_IMPORT_ACTIVE_JOB';
var EMAIL_IMPORT_QUEUE_ = 'EMAIL_IMPORT_QUEUED';
var EMAIL_IMPORT_LABEL_QUEUED_ = 'Deals-Aholic/Queued';
var EMAIL_IMPORT_LABEL_DONE_ = 'Deals-Aholic/Processed';
var EMAIL_IMPORT_LABEL_REVIEW_ = 'Deals-Aholic/Review';
var EMAIL_IMPORT_FP_PREFIX_ = 'EMAIL_OFFER_';
var EMAIL_IMPORT_FP_LIMIT_ = 4500;

function processUnreadDealEmails() {
  if (PropertiesService.getScriptProperties().getProperty('EMAIL_PROCESSOR_ENABLED') !== 'true') return;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    var props = PropertiesService.getScriptProperties();
    var active = emailReadJson_(props.getProperty(EMAIL_IMPORT_ACTIVE_));
    var queued = emailReadJson_(props.getProperty(EMAIL_IMPORT_QUEUE_)) || [];
    if (!active) emailDiscoverEmails_(queued);
    queued = emailReadJson_(props.getProperty(EMAIL_IMPORT_QUEUE_)) || [];
    if (!active && !queued.length) return; // zero Netlify requests for an empty deal queue

    var members = [];
    if (active || queued.length) {
      try { members = emailVipSync_() || []; }
      catch (e) { Logger.log('VIP sync unavailable; process FIFO without stale priority: ' + e.message); }
    }
    var processed = 0;
    while (processed < EMAIL_IMPORT_MAX_PER_RUN_) {
      active = emailReadJson_(props.getProperty(EMAIL_IMPORT_ACTIVE_));
      queued = emailReadJson_(props.getProperty(EMAIL_IMPORT_QUEUE_)) || [];
      if (active) {
        var result = emailAdvanceJob_(active);
        if (!result.complete) break;
        emailFinalizeJob_(active, result.receipt);
        props.deleteProperty(EMAIL_IMPORT_ACTIVE_);
        processed++;
        continue;
      }
      if (!queued.length) break;
      var next = emailChooseNext_(queued, members, Date.now());
      if (!next) break;
      active = {id:next.id,threadId:next.threadId,subject:next.subject,sender:next.sender,receivedAt:next.receivedAt,jobId:emailSha256_(next.id)};
      // Persist before the request so timeout/retry resumes the same durable job.
      props.setProperty(EMAIL_IMPORT_ACTIVE_, JSON.stringify(active));
      emailAdvanceJob_(active);
      processed++;
      break; // never start a second email while this one is unfinished
    }
  } finally { lock.releaseLock(); }
}

function emailDiscoverEmails_(queued) {
  var props = PropertiesService.getScriptProperties();
  var existing = {};
  queued.forEach(function(q){ existing[q.id]=true; });
  var doneLabel = emailLabel_(EMAIL_IMPORT_LABEL_DONE_);
  var queueLabel = emailLabel_(EMAIL_IMPORT_LABEL_QUEUED_);
  var threads = GmailApp.search('in:anywhere -label:"' + EMAIL_IMPORT_LABEL_DONE_ + '" -label:"' + EMAIL_IMPORT_LABEL_REVIEW_ + '" newer_than:45d',0,50);
  threads.forEach(function(thread){
    if (!thread.isUnread()) return;
    var messages = thread.getMessages();
    messages.forEach(function(message){
      if(queued.length>=EMAIL_IMPORT_QUEUE_MAX_)return;
      var id = message.getId();
      if (!message.isUnread() || existing[id]) return;
      var sender = emailAddress_(message.getFrom());
      var content = {htmlBody:message.getBody()||'',textBody:message.getPlainBody()||'',subject:message.getSubject()||''};
      if (!/(amazon|deal|coupon|promo|discount|sale)/i.test(content.subject+' '+content.textBody.slice(0,1500))) {
        message.markRead(); thread.addLabel(doneLabel); return;
      }
      var filtered = emailFilterKnownOffers_(content.textBody,content.htmlBody,props);
      if (!filtered.hasUnique) {
        message.markRead(); thread.addLabel(doneLabel); return;
      }
      var item = {id:id,threadId:thread.getId(),subject:content.subject,sender:sender,receivedAt:message.getDate().getTime(),state:'queued'};
      queued.push(item); existing[id]=true; thread.addLabel(queueLabel);
      if(queued.length>=EMAIL_IMPORT_QUEUE_MAX_)return;
    });
  });
  props.setProperty(EMAIL_IMPORT_QUEUE_,JSON.stringify(queued));
}

function emailFilterKnownOffers_(text,html,props) {
  var source = String(text||'');
  var blocks = source.split(/(?=^\s*#\s*\d+\b)/m);
  if (!/^\s*#\s*\d+\b/m.test(source)) return {hasUnique:source.trim().length>0,text:source,changed:false};
  var kept=[],changed=false;
  blocks.forEach(function(block){
    if (!/^\s*#\s*\d+\b/m.test(block)) { if(block.trim())kept.push(block); return; }
    var key=emailFingerprintFromText_(block);
    if (key && props.getProperty(EMAIL_IMPORT_FP_PREFIX_+emailSha256_(key))) { changed=true; return; }
    kept.push(block);
  });
  var out=kept.join('\n').trim();
  return {hasUnique:out.length>0,text:out,changed:changed};
}

function emailFingerprintFromText_(text) {
  var url=String(text).match(/https?:\/\/[^\s<>"']+/i);
  var code=String(text).match(/(?:promo|coupon|discount)?\s*code\s*[:：]?\s*([A-Z0-9][A-Z0-9-]{3,19})/i);
  if(!url||!code)return '';
  var asin=url[0].match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
  if(!asin)return '';
  return 'asin:'+asin[1].toUpperCase()+'|code:'+code[1].toUpperCase();
}

function emailChooseNext_(queue,members,now) {
  return queue.filter(function(q){return q.state==='queued';}).sort(function(a,b){
    var av=emailIsVip_(members,a.sender,now)?1:0,bv=emailIsVip_(members,b.sender,now)?1:0;
    return bv-av||a.receivedAt-b.receivedAt||a.id.localeCompare(b.id);
  })[0]||null;
}
function emailIsVip_(members,address,now) {
  var key=emailAddress_(address);
  return members.some(function(m){return emailAddress_(m.email)===key&&Date.parse(m.paidUntil)>now;});
}

function emailAdvanceJob_(active) {
  var status=emailRequest_('/email-import-status?job='+encodeURIComponent(active.jobId),'get',null);
  if(status&&status.state==='completed'&&status.completionVerified===true&&emailReceiptBalanced_(status))return {complete:true,receipt:status};
  if(status&&status.state==='needs-review')return {complete:true,receipt:status};
  var payload={};
  if(!status||status.state==='unknown'){
    try{payload=emailLoadPayload_(active);}
    catch(e){
      if(String(e.message).indexOf('became duplicate')>=0)return {complete:true,receipt:{duplicateOnly:true}};
      throw e;
    }
  }
  emailRequest_('/submit-email-deal-background?job='+encodeURIComponent(active.jobId),'post',payload);
  return {complete:false,receipt:status};
}

function emailLoadPayload_(active) {
  var thread=GmailApp.getThreadById(active.threadId);
  if(!thread)throw new Error('Queued Gmail thread disappeared: '+active.threadId);
  var message=thread.getMessages().filter(function(m){return m.getId()===active.id;})[0];
  if(!message)throw new Error('Queued Gmail message disappeared: '+active.id);
  var content={htmlBody:message.getBody()||'',textBody:message.getPlainBody()||'',subject:message.getSubject()||''};
  var filtered=emailFilterKnownOffers_(content.textBody,content.htmlBody,PropertiesService.getScriptProperties());
  if(!filtered.hasUnique)throw new Error('Queued email became duplicate before its job started');
  content.textBody=filtered.text;
  if(filtered.changed)content.htmlBody='';
  return content;
}

function emailReceiptBalanced_(r) {
  var s=r.summary||{};
  return Number(s.extracted)===Number(s.saved)+Number(s.duplicates)+Number(s.rejected)+Number(s.blocked)+Number(s.failed)&&Number(s.failed)===0;
}

function emailFinalizeJob_(active,receipt) {
  var props=PropertiesService.getScriptProperties();
  if(receipt&&(receipt.duplicateOnly===true||receipt.completionVerified===true)) {
    emailRememberFingerprints_(receipt.outcomes||[],props);
    var queue=emailReadJson_(props.getProperty(EMAIL_IMPORT_QUEUE_))||[];
    props.setProperty(EMAIL_IMPORT_QUEUE_,JSON.stringify(queue.filter(function(q){return q.id!==active.id;})));
    var thread=GmailApp.getThreadById(active.threadId);
    if(thread){
      var message=thread.getMessages().filter(function(m){return m.getId()===active.id;})[0];
      if(message)message.markRead();
      if(!thread.getMessages().some(function(m){return m.isUnread();})){
        thread.removeLabel(emailLabel_(EMAIL_IMPORT_LABEL_QUEUED_));thread.addLabel(emailLabel_(EMAIL_IMPORT_LABEL_DONE_));
      }
    }
  } else {
    var threadReview=GmailApp.getThreadById(active.threadId);
    if(threadReview){threadReview.removeLabel(emailLabel_(EMAIL_IMPORT_LABEL_QUEUED_));threadReview.addLabel(emailLabel_(EMAIL_IMPORT_LABEL_REVIEW_));}
    var queueReview=emailReadJson_(props.getProperty(EMAIL_IMPORT_QUEUE_))||[];
    props.setProperty(EMAIL_IMPORT_QUEUE_,JSON.stringify(queueReview.filter(function(q){return q.id!==active.id;})));
  }
}

function emailRememberFingerprints_(outcomes,props) {
  var additions={},stamp=String(Date.now());
  outcomes.forEach(function(o){
    if(!['approved','pending-review','duplicate'].includes(o.state))return;
    (o.keys||[]).forEach(function(key){if(key)additions[EMAIL_IMPORT_FP_PREFIX_+emailSha256_(key)]=stamp;});
  });
  if(!Object.keys(additions).length)return;
  props.setProperties(additions,false);
  var all=props.getProperties(),entries=Object.keys(all).filter(function(x){return x.indexOf(EMAIL_IMPORT_FP_PREFIX_)===0;});
  if(entries.length>EMAIL_IMPORT_FP_LIMIT_){entries.sort(function(a,b){return Number(all[a])-Number(all[b]);});entries.slice(0,entries.length-EMAIL_IMPORT_FP_LIMIT_).forEach(function(x){props.deleteProperty(x);});}
}

function emailVipSync_() {
  var secret=PropertiesService.getScriptProperties().getProperty('VIP_SYNC_SECRET');
  if(!secret||secret.length<32)throw new Error('VIP_SYNC_SECRET not configured');
  var data=emailRequest_('/vip-membership-sync','post',{action:'list'},secret);
  if(!Array.isArray(data.members)||!Array.isArray(data.welcome))throw new Error('Invalid VIP response');
  if(PropertiesService.getScriptProperties().getProperty('VIP_WELCOME_ENABLED')!=='true')return data.members;
  data.welcome.slice(0,20).forEach(function(w){
    try{
      var subject='Welcome to Deals-Aholic VIP — '+w.id;
      var sent=GmailApp.search('in:sent subject:"'+subject+'" to:'+w.email,0,5).some(function(t){return t.getMessages().some(function(m){return m.getSubject()===subject;});});
      if(!sent)GmailApp.sendEmail(w.email,subject,'Thank you for joining Deals-Aholic VIP Seller Membership!\n\nYour verified $50 monthly membership is active.\n\nSend promotional offers to inquiresonthego@gmail.com using your registered submission email: '+w.submissionEmail+'. Eligible, validated deals receive priority processing for our website and mobile app.\n\nManage or cancel recurring payments through PayPal.\n\nKethy A. — Deals-Aholic',{name:'Deals-Aholic',replyTo:'inquiresonthego@gmail.com'});
      emailRequest_('/vip-membership-sync','post',{action:'ack',id:w.id},secret);
    }catch(e){Logger.log('VIP welcome pending retry: '+w.id);}
  });
  return data.members;
}

function emailRequest_(path,method,payload,secret) {
  var token=secret||PropertiesService.getScriptProperties().getProperty('EMAIL_IMPORT_TOKEN');
  var response=UrlFetchApp.fetch(EMAIL_IMPORT_BASE_+path,{method:method,contentType:'application/json',headers:token?{Authorization:'Bearer '+token}:{},payload:payload?JSON.stringify(payload):undefined,muteHttpExceptions:true});
  var code=response.getResponseCode();
  if(code<200||code>=300)throw new Error('Netlify HTTP '+code+' for '+path);
  var body=response.getContentText();
  return body?JSON.parse(body):{};
}
function emailLabel_(name){return GmailApp.getUserLabelByName(name)||GmailApp.createLabel(name);}
function emailReadJson_(value){try{return value?JSON.parse(value):null;}catch(e){return null;}}
function emailAddress_(value){var m=String(value||'').match(/<([^>]+)>/);return String(m?m[1]:value||'').trim().toLowerCase();}
function emailSha256_(value){var bytes=Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,String(value),Utilities.Charset.UTF_8);return bytes.map(function(b){var x=(b+256)%256;return ('0'+x.toString(16)).slice(-2);}).join('');}

function processVipMemberships(){
  if(PropertiesService.getScriptProperties().getProperty('VIP_WELCOME_ENABLED')!=='true')return;
  var lock=LockService.getScriptLock();if(!lock.tryLock(1000))return;
  try{emailVipSync_();}finally{lock.releaseLock();}
}

// Run manually only after end-to-end tests and credentials are ready.
function setupTrigger(){
  ScriptApp.getProjectTriggers().forEach(function(t){if(['processUnreadDealEmails','processVipMemberships'].indexOf(t.getHandlerFunction())>=0)ScriptApp.deleteTrigger(t);});
  ScriptApp.newTrigger('processUnreadDealEmails').timeBased().everyHours(1).create();
  ScriptApp.newTrigger('processVipMemberships').timeBased().everyHours(1).create();
}
