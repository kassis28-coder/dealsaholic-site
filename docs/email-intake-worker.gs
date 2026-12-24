// Email-processing replacement for Code.gs in the existing Deals-Aholic Apps Script project.
// EMAIL ONLY: no VIP, PayPal, newsletter, Facebook, Instagram, Telegram, Walmart, Admin or app logic.
// Feature gate defaults OFF: nothing runs until EMAIL_PROCESSOR_ENABLED='true' is set manually
// after the Netlify side is deployed and EMAIL_IMPORT_TOKEN (32+ chars) is configured on both sides.
// Complete email bodies are sent untruncated; one email at a time; server batches 50 products;
// messages stay unread until the server receipt is verified balanced.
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
var EMAIL_IMPORT_PAGE_SIZE_ = 50;
var EMAIL_IMPORT_MAX_PAGES_ = 10; // up to 500 threads scanned per run; remainder stays unread for later runs
var EMAIL_IMPORT_REVIEWED_ = 'EMAIL_IMPORT_REVIEWED_IDS';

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
      var next = emailChooseNext_(queued);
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
  var active = emailReadJson_(props.getProperty(EMAIL_IMPORT_ACTIVE_));
  if (active && active.id) existing[active.id]=true;
  var reviewed = emailReadJson_(props.getProperty(EMAIL_IMPORT_REVIEWED_)) || [];
  var reviewedSet = {}; reviewed.forEach(function(id){ reviewedSet[id]=true; });
  var doneLabel = emailLabel_(EMAIL_IMPORT_LABEL_DONE_);
  var queueLabel = emailLabel_(EMAIL_IMPORT_LABEL_QUEUED_);
  var reviewLabel = emailLabel_(EMAIL_IMPORT_LABEL_REVIEW_);
  // Explicitly target UNREAD messages anywhere except spam/trash. No label
  // exclusions: a new unread message inside a previously processed/reviewed
  // thread must still be discovered; eligibility is decided per message.
  var query = 'is:unread in:anywhere -in:spam -in:trash newer_than:45d';
  for (var page = 0; page < EMAIL_IMPORT_MAX_PAGES_; page++) {
    if (queued.length >= EMAIL_IMPORT_QUEUE_MAX_) break;
    var threads = GmailApp.search(query, page * EMAIL_IMPORT_PAGE_SIZE_, EMAIL_IMPORT_PAGE_SIZE_);
    if (!threads.length) break;
    threads.forEach(function(thread){
      thread.getMessages().forEach(function(message){
        if (queued.length >= EMAIL_IMPORT_QUEUE_MAX_) return;
        var id = message.getId();
        if (!message.isUnread() || existing[id] || reviewedSet[id]) return;
        var sender = emailAddress_(message.getFrom());
        var content = {htmlBody:message.getBody()||'',textBody:message.getPlainBody()||'',subject:message.getSubject()||''};
        if (!/(amazon|deal|coupon|promo|discount|sale)/i.test(content.subject+' '+content.textBody)) {
          // Not a deal email: label for review, leave UNREAD, and remember the
          // message id so it is not rescanned every run. A later deal message
          // in the same thread has a different id and is still discovered.
          thread.addLabel(reviewLabel);
          reviewed.push(id); reviewedSet[id]=true;
          return;
        }
        var filtered = emailFilterKnownOffers_(content.textBody,content.htmlBody,props);
        if (!filtered.hasUnique) {
          message.markRead();
          if (!thread.getMessages().some(function(m){return m.isUnread();})) thread.addLabel(doneLabel);
          return;
        }
        queued.push({id:id,threadId:thread.getId(),subject:content.subject,sender:sender,receivedAt:message.getDate().getTime(),state:'queued'});
        existing[id]=true; thread.addLabel(queueLabel);
      });
    });
    // Persist after every page so a timeout cannot lose discovered mail.
    props.setProperty(EMAIL_IMPORT_QUEUE_,JSON.stringify(queued));
    if (threads.length < EMAIL_IMPORT_PAGE_SIZE_) break;
  }
  if (reviewed.length > 500) reviewed = reviewed.slice(reviewed.length - 500);
  props.setProperty(EMAIL_IMPORT_REVIEWED_,JSON.stringify(reviewed));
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

function emailPriceFromText_(text) {
  var source = String(text || '');
  var m = source.match(/(?:deal|final|sale|discount|after the discount)\s*price\s*[:：]?\s*\$?([\d,]+(?:\.\d{1,2})?)/i)
    || source.match(/\$?([\d,]+(?:\.\d{1,2})?)\s*\(\s*reg\.?/i)
    || source.match(/(?:^|\n)\s*price\s*[:：]\s*\$?([\d,]+(?:\.\d{1,2})?)/i);
  if (!m) return '';
  var n = Number(String(m[1]).replace(/,/g, ''));
  return isFinite(n) && n > 0 ? n.toFixed(2) : '';
}

function emailFingerprintFromText_(text) {
  var url=String(text).match(/https?:\/\/[^\s<>"']+/i);
  var code=String(text).match(/(?:promo|coupon|discount)?\s*code\s*[:：]?\s*([A-Z0-9][A-Z0-9-]{3,19})/i);
  if(!url||!code)return '';
  var asin=url[0].match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
  if(!asin)return '';
  // Price is part of offer identity: same ASIN+code at a different price is
  // a legitimate updated offer, not a duplicate. Format matches the server
  // dedupe keys (getDedupKeys / offerKey) exactly.
  var price=emailPriceFromText_(text);
  return 'asin:'+asin[1].toUpperCase()+'|code:'+code[1].toUpperCase()+(price?'|price:'+price:'');
}

function emailChooseNext_(queue) {
  // Strict FIFO by received time; the active email is never preempted.
  return queue.filter(function(q){return q.state==='queued';}).sort(function(a,b){
    return a.receivedAt-b.receivedAt||a.id.localeCompare(b.id);
  })[0]||null;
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
  if(Object.keys(payload).length){
    // Background-function payloads are capped at 256 KB on Netlify, far
    // below a complete seller email. Send the complete email to the
    // synchronous intake endpoint first (6 MB limit; stored durably),
    // then invoke the background function with an empty body.
    emailRequest_('/email-import-intake?job='+encodeURIComponent(active.jobId),'post',payload);
  }
  emailRequest_('/submit-email-deal-background?job='+encodeURIComponent(active.jobId),'post',{});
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
  // Send the COMPLETE original html+text untruncated so product images, HTML,
  // prices and promo codes are preserved; the server dedupes per product.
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

// Run manually only after end-to-end tests and credentials are ready.
function setupTrigger(){
  ScriptApp.getProjectTriggers().forEach(function(t){if(t.getHandlerFunction()==='processUnreadDealEmails')ScriptApp.deleteTrigger(t);});
  ScriptApp.newTrigger('processUnreadDealEmails').timeBased().everyHours(1).create();
}

// ---- Missed-deal recovery (safe backfill) -----------------------------------
// recoverMissedDealsDryRun(days): READ-ONLY report of eligible deal emails from
// the last `days` days (anywhere except spam/trash, read or unread, INCLUDING
// previously processed/labeled mail the old processor may have marked done
// prematurely). Makes zero Netlify requests and changes nothing.
// recoverMissedDealsQueue(days): queues those emails for the normal verified
// pipeline ONLY if script property EMAIL_BACKFILL_CONFIRM === 'RECOVER' (set it
// manually, run once, then delete it). It never marks mail read and never
// deletes labels; dedupe (fingerprints + server stable IDs) prevents duplicates.
function emailBackfillCandidates_(days) {
  var windowDays = Math.min(Math.max(Number(days) || 45, 1), 180);
  // Include previously processed/labeled and read mail: the old processor
  // prematurely marked incomplete emails processed, so excluding them would
  // miss exactly the deals backfill exists to recover. Safety comes from the
  // dry-run + confirmation gate and from dedupe (intake fingerprints here,
  // server stable IDs/price-aware keys at save time), not from label filters.
  var query = 'in:anywhere -in:spam -in:trash newer_than:' + windowDays + 'd';
  var props = PropertiesService.getScriptProperties();
  var out = [], seen = {}, scannedThreads = 0, truncated = false;
  for (var page = 0; page < EMAIL_IMPORT_MAX_PAGES_; page++) {
    var threads = GmailApp.search(query, page * 100, 100);
    if (!threads.length) break;
    scannedThreads += threads.length;
    threads.forEach(function(thread){
      var labelNames = (thread.getLabels ? thread.getLabels() : []).map(function(l){ return l.getName(); });
      var previouslyProcessed = labelNames.indexOf(EMAIL_IMPORT_LABEL_DONE_) >= 0 || labelNames.indexOf('deal-processed') >= 0;
      thread.getMessages().forEach(function(message){
        var id = message.getId();
        if (seen[id]) return; seen[id]=true;
        var subject = message.getSubject() || '';
        var text = message.getPlainBody() || '';
        if (!/(amazon|deal|coupon|promo|discount|sale)/i.test(subject + ' ' + text)) return;
        var filtered = emailFilterKnownOffers_(text, message.getBody() || '', props);
        out.push({id:id, threadId:thread.getId(), subject:subject,
          sender:emailAddress_(message.getFrom()), receivedAt:message.getDate().getTime(),
          unread:message.isUnread(), previouslyProcessed:previouslyProcessed,
          labels:labelNames, allOffersAlreadyKnown:!filtered.hasUnique});
      });
    });
    if (threads.length < 100) break;
    if (page === EMAIL_IMPORT_MAX_PAGES_ - 1) truncated = true;
  }
  out.scannedThreads = scannedThreads;
  out.truncated = truncated;
  return out;
}

function recoverMissedDealsDryRun(days) {
  var candidates = emailBackfillCandidates_(days);
  var report = {mode:'dry-run', candidates:candidates.length,
    scannedThreads:candidates.scannedThreads||0, scanTruncated:!!candidates.truncated,
    previouslyProcessed:candidates.filter(function(c){return c.previouslyProcessed;}).length,
    recoverable:candidates.filter(function(c){return !c.allOffersAlreadyKnown;}).length,
    alreadyKnown:candidates.filter(function(c){return c.allOffersAlreadyKnown;}).length,
    items:candidates};
  Logger.log(JSON.stringify(report));
  return report;
}
function recoverMissedDealsQueue(days) {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('EMAIL_BACKFILL_CONFIRM') !== 'RECOVER') {
    throw new Error('Backfill not confirmed: set EMAIL_BACKFILL_CONFIRM=RECOVER, run once, then delete the property. Use recoverMissedDealsDryRun(days) first.');
  }
  if (props.getProperty('EMAIL_PROCESSOR_ENABLED') !== 'true') {
    throw new Error('EMAIL_PROCESSOR_ENABLED is not true; queueing would strand mail. Enable the processor first.');
  }
  var queued = emailReadJson_(props.getProperty(EMAIL_IMPORT_QUEUE_)) || [];
  var existing = {}; queued.forEach(function(q){ existing[q.id]=true; });
  var activeJob = emailReadJson_(props.getProperty(EMAIL_IMPORT_ACTIVE_));
  if (activeJob && activeJob.id) existing[activeJob.id]=true;
  var added = 0, skippedQueueFull = 0;
  emailBackfillCandidates_(days).forEach(function(c){
    if (c.allOffersAlreadyKnown || existing[c.id]) return;
    if (queued.length >= EMAIL_IMPORT_QUEUE_MAX_) { skippedQueueFull++; return; }
    queued.push({id:c.id, threadId:c.threadId, subject:c.subject, sender:c.sender, receivedAt:c.receivedAt, state:'queued'});
    existing[c.id]=true; added++;
    var thread = GmailApp.getThreadById(c.threadId);
    if (thread) thread.addLabel(emailLabel_(EMAIL_IMPORT_LABEL_QUEUED_));
  });
  props.setProperty(EMAIL_IMPORT_QUEUE_, JSON.stringify(queued));
  Logger.log('Backfill queued ' + added + ' email(s); they stay unread until verified processing completes.');
  return {mode:'queued', added:added, queueLength:queued.length, skippedQueueFull:skippedQueueFull};
}
